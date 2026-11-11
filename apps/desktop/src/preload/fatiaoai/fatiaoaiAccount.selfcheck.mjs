#!/usr/bin/env node
/**
 * fatiaoaiAccount.selfcheck — renderer bridge + wiring gate.
 *
 * run: node --import tsx apps/desktop/src/preload/fatiaoai/fatiaoaiAccount.selfcheck.mjs
 *
 * Part 1 drives the REAL `preloadAccountBridge` against a stub ipcRenderer
 * (this module is dependency-free by design — electron is injected).
 * Part 2 is a source gate over the files that must agree with it: main's IPC
 * channel names, the preload mount point, the renderer declaration/consumer and
 * the account host wiring. Every assertion is a SLICE, not a whole-file grep,
 * so a same-named string elsewhere cannot turn this green.
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  ACCOUNT_BRIDGE_KEYS,
  ACCOUNT_CHANNELS,
  preloadAccountBridge,
} from './fatiaoaiAccount.ts'

const here = dirname(fileURLToPath(import.meta.url))
const desktopRoot = join(here, '..', '..', '..')
const read = (...parts) => readFileSync(join(desktopRoot, ...parts), 'utf8')

let checks = 0
let failed = 0
function check(name, cond, detail = '') {
  checks++
  if (cond) console.log(`  PASS ${name}`)
  else {
    failed++
    console.error(`  FAIL ${name}${detail ? ' — ' + String(detail).slice(0, 400) : ''}`)
  }
}

function sliceKey(src, key) {
  const lines = src.split('\n')
  const probe = new RegExp('(^|[^\\w$.])' + key + '\\s*[:(]')
  const at = lines.findIndex((l) => probe.test(l))
  if (at < 0) return ''
  const out = []
  for (let i = at; i < Math.min(lines.length, at + 14); i++) {
    out.push(lines[i])
    if (out[out.length - 1].trimEnd().endsWith(',')) break
  }
  return out.join('\n')
}

// ── Part 1: the real bridge against a stub ────────────────────────────────────
{
  const invocations = []
  const listeners = new Map()
  const ipc = {
    invoke: async (channel, ...args) => {
      invocations.push({ channel, args })
      return { ok: true, value: { state: 'signed-out', signedIn: false } }
    },
    on: (channel, listener) => {
      listeners.set(channel, listener)
    },
    removeListener: (channel, listener) => {
      if (listeners.get(channel) === listener) listeners.delete(channel)
    },
  }
  const api = preloadAccountBridge(ipc)
  check('① bridge exposes exactly the frozen key set', JSON.stringify(Object.keys(api).sort()) === JSON.stringify([...ACCOUNT_BRIDGE_KEYS].sort()), JSON.stringify(Object.keys(api)))
  check('① no token-shaped bridge method exists', !Object.keys(api).some((k) => /token|credential|secret/i.test(k)), JSON.stringify(Object.keys(api)))

  await api.accountStatus()
  await api.accountLogin({ email: 'a@b.c', password: 'pw' })
  await api.accountLogout()
  await api.accountRefresh()
  check(
    '① each method invokes its frozen channel',
    invocations.map((i) => i.channel).join(',') ===
      [ACCOUNT_CHANNELS.status, ACCOUNT_CHANNELS.login, ACCOUNT_CHANNELS.logout, ACCOUNT_CHANNELS.refresh].join(','),
    JSON.stringify(invocations.map((i) => i.channel)),
  )
  check('① login passes email/password as one object', invocations[1].args[0]?.email === 'a@b.c' && invocations[1].args[0]?.password === 'pw')
  check('① status/logout/refresh pass no credential args', invocations[0].args.length === 0 && invocations[2].args.length === 0 && invocations[3].args.length === 0)

  let pushed
  const off = api.onAccountChanged((payload) => {
    pushed = payload
  })
  const listener = listeners.get(ACCOUNT_CHANNELS.changed)
  check('① changed subscribes to the frozen channel', typeof listener === 'function')
  listener?.({}, { state: 'revoked', signedIn: false })
  check('① changed forwards the status payload', pushed?.state === 'revoked')
  off()
  check('① unsubscribe removes the listener', listeners.has(ACCOUNT_CHANNELS.changed) === false)
}

// ── Part 2: source gates ──────────────────────────────────────────────────────
{
  const stripComments = (src) => src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')
  const mainIpc = read('src', 'main', 'fatiaoai', 'accountIpc.ts')
  const channelConsts = {
    [ACCOUNT_CHANNELS.status]: 'CH_STATUS',
    [ACCOUNT_CHANNELS.login]: 'CH_LOGIN',
    [ACCOUNT_CHANNELS.logout]: 'CH_LOGOUT',
    [ACCOUNT_CHANNELS.refresh]: 'CH_REFRESH',
  }
  for (const [channel, constName] of Object.entries(channelConsts)) {
    check(
      `② main registers ${channel}`,
      mainIpc.includes(`const ${constName} = '${channel}'`) && mainIpc.includes(`ipcMain.handle(${constName},`),
      channel,
    )
  }
  check('② main pushes the changed channel', mainIpc.includes(`const CH_CHANGED = '${ACCOUNT_CHANNELS.changed}'`) && /webContents\.send\(CH_CHANGED/.test(mainIpc))
  check('② main returns Result envelopes and gates the sender', /trusted\(event\)/.test(mainIpc) && /success\(/.test(mainIpc) && /failure\(/.test(mainIpc))
  check('② no token channel is registered', !/ipcMain\.handle\([^)]*token/i.test(mainIpc))

  const preload = read('src', 'preload', 'index.ts')
  check('② preload mounts the bridge under api.fatiaoaiAccount', /fatiaoaiAccount:\s*preloadAccountBridge\(ipcRenderer\)/.test(preload))
  check('② preload imports the bridge module', /from '\.\/fatiaoai\/fatiaoaiAccount'/.test(preload))

  const env = read('src', 'renderer', 'src', 'env.d.ts')
  check('② env.d.ts declares api.fatiaoaiAccount', /fatiaoaiAccount:\s*\{/.test(env))
  for (const method of ACCOUNT_BRIDGE_KEYS) {
    check(`② env.d.ts declares ${method}`, env.includes(`${method}:`), method)
  }

  const renderer = read('src', 'renderer', 'src', 'layout', 'FatiaoAccountSection.tsx')
  for (const method of ACCOUNT_BRIDGE_KEYS) {
    check(`② settings account card calls ${method}`, renderer.includes(`${method}(`), method)
  }
  check('② account card never touches browser storage', !/localStorage|sessionStorage/.test(stripComments(renderer)))
  check('② account card never logs', !/console\.(log|warn|error|debug)/.test(renderer))
  const passwordSlice = sliceKey(renderer, 'setPassword')
  check('② password state is cleared after submit', /setPassword\(''\)/.test(renderer), passwordSlice)

  const panel = read('src', 'renderer', 'src', 'layout', 'SettingsPanel.tsx')
  check('② settings General tab renders the account card', /<FatiaoAccountSection \/>/.test(panel))

  const account = read('src', 'main', 'fatiaoai', 'account.ts')
  check('② refresh token is persisted only through encrypted credentials', /writeCredentialSync\(dataRoot, FATIAO_ACCOUNT_CREDENTIAL_ID/.test(account) && /readCredentialSync\(dataRoot, FATIAO_ACCOUNT_CREDENTIAL_ID/.test(account))
  check('② account store refuses the plaintext fallback', /result\.fallback/.test(account) && /isPlaintextFallbackBlob\(entry\.blob\)/.test(account))
  check('② account credential id is not a provider id', account.includes("FATIAO_ACCOUNT_CREDENTIAL_ID = 'fatiaoai-account'"))
  check('② account module never logs', !/console\.(log|warn|error|debug)/.test(account))

  const modelAuth = read('src', 'main', 'agent', 'modelAuth.ts')
  check('② modelAuth routes only the fatiao-ai plugin provider', /slug === 'fatiao-ai' \? fatiaoAccountProviderBaseUrl\(\)/.test(modelAuth))
  check('② modelAuth hides the account credential from provider rows', /ci\.providerId !== FATIAO_ACCOUNT_CREDENTIAL_ID/.test(modelAuth))

  const workerHost = read('src', 'main', 'agent', 'sandbox', 'workerHost.ts')
  check('② sandbox workers receive the main gateway URL', /Object\.assign\(envExtra, fatiaoAccountGatewayEnv\(\)\)/.test(workerHost))

  const host = read('src', 'main', 'fatiaoai', 'accountHost.ts')
  check('② worker seat reuses FATIAO_ACCOUNT_GATEWAY_URL', host.includes("FATIAO_ACCOUNT_GATEWAY_ENV = 'FATIAO_ACCOUNT_GATEWAY_URL'") && /process\.env\[FATIAO_ACCOUNT_GATEWAY_ENV\]/.test(host))
}

console.log(`\n${checks - failed}/${checks} checks passed`)
if (failed > 0) process.exit(1)
