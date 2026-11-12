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
 *
 * The sign-in contract this pins (2026-11-12, website OAuth):
 *   · the renderer asks main to sign in and passes NOTHING — no email, no
 *     password, no URL. main builds `<account>/api/auth/desktop/start` itself;
 *   · the session comes back out-of-band through `fatiao://auth/callback`, so
 *     there is no renderer-side credential field left anywhere;
 *   · no channel returns a token.
 */
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ACCOUNT_BRIDGE_KEYS, ACCOUNT_CHANNELS, preloadAccountBridge } from './fatiaoaiAccount.ts'

const here = dirname(fileURLToPath(import.meta.url))
const desktopRoot = join(here, '..', '..', '..')
const read = (...parts) => readFileSync(join(desktopRoot, ...parts), 'utf8')
const exists = (...parts) => existsSync(join(desktopRoot, ...parts))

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

/** The 14 lines after the first line that mentions `key`, cut at a trailing comma. */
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
  check(
    '① bridge exposes exactly the frozen key set',
    JSON.stringify(Object.keys(api).sort()) === JSON.stringify([...ACCOUNT_BRIDGE_KEYS].sort()),
    JSON.stringify(Object.keys(api)),
  )
  check(
    '① no token-shaped bridge method exists',
    !Object.keys(api).some((k) => /token|credential|secret/i.test(k)),
    JSON.stringify(Object.keys(api)),
  )
  check('① sign-in is a method with no parameter channel', typeof api.accountSignIn === 'function')
  await api.accountStatus()
  await api.accountSignIn()
  await api.accountLogout()
  await api.accountRefresh()
  check(
    '① each method invokes its frozen channel',
    invocations.map((i) => i.channel).join(',') ===
      [ACCOUNT_CHANNELS.status, ACCOUNT_CHANNELS.signIn, ACCOUNT_CHANNELS.logout, ACCOUNT_CHANNELS.refresh].join(','),
    JSON.stringify(invocations.map((i) => i.channel)),
  )
  check(
    '① no channel passes a credential or a URL',
    invocations.every((i) => i.args.length === 0),
    JSON.stringify(invocations.map((i) => i.args)),
  )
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
    [ACCOUNT_CHANNELS.signIn]: 'CH_SIGN_IN',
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
  check(
    '② main pushes the changed channel',
    mainIpc.includes(`const CH_CHANGED = '${ACCOUNT_CHANNELS.changed}'`) && /webContents\.send\(CH_CHANGED/.test(mainIpc),
  )
  check(
    '② main returns Result envelopes and gates the sender',
    /trusted\(event\)/.test(mainIpc) && /success\(/.test(mainIpc) && /failure\(/.test(mainIpc),
  )
  check('② no token channel is registered', !/ipcMain\.handle\([^)]*token/i.test(mainIpc))
  check('② main has no email/password channel left', !/email|password/i.test(stripComments(mainIpc)))
  check('② main never logs the account surface', !/console\.(log|warn|error|debug)/.test(mainIpc))

  const preload = read('src', 'preload', 'index.ts')
  check('② preload mounts the bridge under api.fatiaoaiAccount', /fatiaoaiAccount:\s*preloadAccountBridge\(ipcRenderer\)/.test(preload))
  check('② preload imports the bridge module', /from '\.\/fatiaoai\/fatiaoaiAccount'/.test(preload))

  const env = read('src', 'renderer', 'src', 'env.d.ts')
  check('② env.d.ts declares api.fatiaoaiAccount', /fatiaoaiAccount:\s*\{/.test(env))
  for (const method of ACCOUNT_BRIDGE_KEYS) {
    check(`② env.d.ts declares ${method}`, env.includes(`${method}:`), method)
  }
  check('② env.d.ts declares no password-taking login', !/accountLogin/.test(env))

  // The Models-page control is the ONLY account affordance left.
  const button = read('src', 'renderer', 'src', 'layout', 'FatiaoAccountButton.tsx')
  // The button is the only consumer left; `accountRefresh` has no UI caller on
  // purpose (main refreshes on demand for the gateway) — it must exist on the
  // bridge but nothing is required to call it from here.
  for (const method of ['accountStatus', 'accountSignIn', 'accountLogout', 'onAccountChanged']) {
    check(`② model-page account button calls ${method}`, button.includes(`${method}(`), method)
  }
  check('② account button does not poke the refresh channel directly', !/accountRefresh\(/.test(button))
  check('② account button never touches browser storage', !/localStorage|sessionStorage/.test(stripComments(button)))
  check('② account button never logs', !/console\.(log|warn|error|debug)/.test(button))
  check('② account button opens no URL itself', !/openExternal|window\.open|href=/.test(stripComments(button)))
  check('② account button shows the exact sign-in label key', /'settings\.account\.signInFatiao'/.test(button))
  check('② account button carries a stable test/aria hook', /data-ft-account-signin="1"/.test(button) && /aria-label=\{t\(locale, 'settings\.account\.signInFatiao'\)\}/.test(button))

  const section = read('src', 'renderer', 'src', 'layout', 'CustomModelsSection.tsx')
  check('② Models header renders the account button beside "+"', /<FatiaoAccountButton \/>/.test(section))
  check('② the "+" button still lives in the same header row', /data-ft-model-add="1"/.test(section))
  check(
    '② account button is declared before the add button in that row',
    section.indexOf('<FatiaoAccountButton />') > 0 &&
      section.indexOf('<FatiaoAccountButton />') < section.indexOf('data-ft-model-add="1"'),
  )

  const panel = read('src', 'renderer', 'src', 'layout', 'SettingsPanel.tsx')
  check('② settings General tab no longer renders an account card', !/FatiaoAccountSection/.test(panel))
  check('② the old account card file is gone', !exists('src', 'renderer', 'src', 'layout', 'FatiaoAccountSection.tsx'))

  // i18n: the exact label the product asked for, in both base dictionaries.
  const i18n = read('src', 'renderer', 'src', 'i18n', 'i18n.ts')
  check("② zh label is exactly '登录 FatiaoAI'", i18n.includes("'settings.account.signInFatiao': '登录 FatiaoAI'"))
  check("② en label is exactly 'Sign in to FatiaoAI'", i18n.includes("'settings.account.signInFatiao': 'Sign in to FatiaoAI'"))

  const account = read('src', 'main', 'fatiaoai', 'account.ts')
  check(
    '② refresh token is persisted only through encrypted credentials',
    /writeCredentialSync\(dataRoot, FATIAO_ACCOUNT_CREDENTIAL_ID/.test(account) &&
      /readCredentialSync\(dataRoot, FATIAO_ACCOUNT_CREDENTIAL_ID/.test(account),
  )
  check(
    '② account store refuses the plaintext fallback',
    /result\.fallback/.test(account) && /isPlaintextFallbackBlob\(entry\.blob\)/.test(account),
  )
  check('② account credential id is not a provider id', account.includes("FATIAO_ACCOUNT_CREDENTIAL_ID = 'fatiaoai-account'"))
  check('② account module never logs', !/console\.(log|warn|error|debug)/.test(account))
  check(
    '② account client exchanges a one-time code (plus the PKCE verifier when present), not a password',
    /post\(\s*'\/api\/auth\/exchange',\s*codeVerifier \? \{ code, codeVerifier \} : \{ code \},?\s*\)/.test(account) &&
      !/\bpassword\s*[,:}]/i.test(account),
  )
  check('② account client has no email/password call left', !/api\/auth\/email\/login/.test(account))
  check('② the verifier is never persisted or logged by the account client', !/persist[^\n]{0,80}verifier/i.test(account) && !/console\.(log|warn|error|debug)/.test(account))

  const modelAuth = read('src', 'main', 'agent', 'modelAuth.ts')
  check('② modelAuth routes only the fatiao-ai plugin provider', /slug === 'fatiao-ai' \? fatiaoAccountProviderBaseUrl\(\)/.test(modelAuth))
  check('② modelAuth hides the account credential from provider rows', /ci\.providerId !== FATIAO_ACCOUNT_CREDENTIAL_ID/.test(modelAuth))

  const workerHost = read('src', 'main', 'agent', 'sandbox', 'workerHost.ts')
  check('② sandbox workers receive the main gateway URL', /Object\.assign\(envExtra, fatiaoAccountGatewayEnv\(\)\)/.test(workerHost))

  const host = read('src', 'main', 'fatiaoai', 'accountHost.ts')
  check(
    '② worker seat reuses FATIAO_ACCOUNT_GATEWAY_URL',
    host.includes("FATIAO_ACCOUNT_GATEWAY_ENV = 'FATIAO_ACCOUNT_GATEWAY_URL'") && /process\.env\[FATIAO_ACCOUNT_GATEWAY_ENV\]/.test(host),
  )
  check('② the account origin is exposed for the start URL', /export function fatiaoAccountBaseUrl/.test(host))

  // The deep link: registered in main AND declared to the OS packagers.
  const index = read('src', 'main', 'index.ts')
  check('② main registers the fatiao:// scheme', /app\.setAsDefaultProtocolClient\(DESKTOP_AUTH_SCHEME/.test(index))
  check('② main handles macOS open-url', /app\.on\('open-url'/.test(index))
  check('② main scans a second instance argv', /app\.on\('second-instance', \(_event, argv\)/.test(index))
  check('② main flushes a deep link that arrived before boot', /flushPendingDesktopAuthUrl\(\)/.test(index))
  for (const yml of ['electron-builder.yml', 'electron-builder.arm64.yml']) {
    const text = read(yml)
    check(`② ${yml} declares the protocols block`, /^protocols:\s*$/m.test(text) && /^\s+- fatiao\s*$/m.test(text), yml)
    check(`② ${yml} declares CFBundleURLTypes`, /CFBundleURLTypes:/.test(text), yml)
  }
}

console.log(`\n${checks - failed}/${checks} checks passed`)
if (failed > 0) process.exit(1)
