#!/usr/bin/env node
/**
 * pluginHost/knowledgeIpcAlwaysRegistered selfcheck — run:
 *   node --import tsx apps/desktop/src/main/pluginHost/knowledgeIpcAlwaysRegistered.selfcheck.mjs
 *
 * Why this gate exists: knowledge:* IPC handlers used to be registered only
 * inside `if (knowledgeWanted(dataRoot))`, so with the knowledge pack disabled
 * or absent, renderer calls failed with Electron's uncaught
 * "Error: No handler registered for 'knowledge:...'". The dispatch shell is now
 * always registered once at boot and resolves the active pack per call, returning
 * structured PACK_MISSING (E_PLUGIN_DISABLED) when no pack is active. Tool
 * registration and backend startup stay gated by knowledgeWanted.
 *
 * Pure Node: electron is stubbed to a capturing ipcMain (and a fake registrar is
 * injected), so the REAL knowledgeShell.ts + ipcSender.ts gate run without Electron.
 */
import { registerHooks } from 'node:module'
import { pathToFileURL } from 'node:url'
import { join as joinPath } from 'node:path'
import { mkdtempSync, rmSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

const SHARED_INDEX = pathToFileURL(joinPath(process.cwd(), 'packages/shared/src/index.ts')).href

// knowledgeShell.ts imports `ipcMain` from electron. Stub it (and shared alias)
// so the module loads under plain node; the runtime checks inject their own
// fake registrar anyway.
const STUBS = {
  electron:
    'export const ipcMain = { handle(chan, fn) { globalThis.__kbStubHandlers ||= {}; globalThis.__kbStubHandlers[chan] = fn } };' +
    ' export const BrowserWindow = class BrowserWindow {};',
}

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (Object.prototype.hasOwnProperty.call(STUBS, specifier)) {
      return { url: 'virtual://stub/' + encodeURIComponent(specifier), shortCircuit: true }
    }
    if (specifier === '@fatiao/shared') {
      return { url: SHARED_INDEX, shortCircuit: true }
    }
    if (
      (specifier.startsWith('./') || specifier.startsWith('../')) &&
      !/\.(ts|mjs|cjs|js|json)$/.test(specifier)
    ) {
      return nextResolve(specifier + '.ts', context)
    }
    return nextResolve(specifier, context)
  },
  load(url, context, nextLoad) {
    if (url.startsWith('virtual://stub/')) {
      const key = decodeURIComponent(url.slice('virtual://stub/'.length))
      return { format: 'module', source: STUBS[key], shortCircuit: true }
    }
    return nextLoad(url, context)
  },
})

const { registerKnowledgeIpc } = await import('./knowledgeShell.ts')
const { setMainWindowGetter } = await import('../ipcSender.ts')

let failed = 0
let checks = 0
function check(name, cond) {
  checks++
  if (cond) console.log(`PASS  ${name}`)
  else {
    failed++
    console.log(`FAIL  ${name}`)
  }
}

// ── static wiring guard on index.ts ────────────────────────────────────────
const indexSrc = readFileSync(new URL('../index.ts', import.meta.url), 'utf8')

function matchingBrace(src, openIdx) {
  let depth = 0
  for (let i = openIdx; i < src.length; i++) {
    if (src[i] === '{') depth++
    else if (src[i] === '}') {
      depth--
      if (depth === 0) return i
    }
  }
  return -1
}

/** True when index offset `idx` sits inside an `if (...knowledgeWanted(dataRoot)...) { ... }` block. */
function insideKnowledgeWantedIf(src, idx) {
  const re = /if\s*\([^)]*knowledgeWanted\(dataRoot\)[^)]*\)\s*\{/g
  let m
  while ((m = re.exec(src))) {
    const open = src.indexOf('{', m.index)
    const close = matchingBrace(src, open)
    if (close > open && idx > open && idx < close) return true
  }
  return false
}

function knowledgeIpcUnconditionalWiringOk(src) {
  const callRe = /registerKnowledgeIpc\(dataRoot\)/g
  const calls = [...src.matchAll(callRe)]
  if (calls.length !== 1) return false
  const callIdx = calls[0].index
  if (insideKnowledgeWantedIf(src, callIdx)) return false
  return /let\s+knowledgeIpcRegistered\s*=\s*false[\s\S]{0,500}?if\s*\(\s*!knowledgeIpcRegistered\s*\)\s*\{[\s\S]{0,160}?knowledgeIpcRegistered\s*=\s*true[\s\S]{0,160}?registerKnowledgeIpc\(dataRoot\)/.test(src)
}

function knowledgeSetDataRootGatedOk(src) {
  return /if\s*\(\s*knowledgeWanted\(dataRoot\)\s*\)\s*\{\s*await\s+invokePluginService\(\s*['"]knowledge['"]\s*,\s*['"]setDataRoot['"]/.test(src)
}

check('index.ts registers registerKnowledgeIpc(dataRoot) unconditionally once at boot',
  knowledgeIpcUnconditionalWiringOk(indexSrc))
check('index.ts keeps knowledge setDataRoot gated on knowledgeWanted(dataRoot)',
  knowledgeSetDataRootGatedOk(indexSrc))

// Every registerKnowledgeTools() call stays inside a knowledgeWanted gate.
{
  const calls = [...indexSrc.matchAll(/registerKnowledgeTools\(\)/g)]
  check('registerKnowledgeTools calls exist and all stay gated on knowledgeWanted',
    calls.length > 0 && calls.every((m) => insideKnowledgeWantedIf(indexSrc, m.index)))
}

// Negative controls: the old gated wiring and an unguarded duplicate call must
// both be rejected by the same static predicate.
const OLD_GATED_SRC = `let knowledgeRegistered = false
if (knowledgeWanted(dataRoot)) {
  knowledgeRegistered = true
  registerKnowledgeTools()
  registerKnowledgeIpc(dataRoot)
}`
check('negative control: old knowledgeWanted-gated registration is rejected',
  knowledgeIpcUnconditionalWiringOk(OLD_GATED_SRC) === false)
check('negative control: bare unguarded registration (not idempotent) is rejected',
  knowledgeIpcUnconditionalWiringOk('registerKnowledgeIpc(dataRoot)') === false)
check('negative control: old ungated setDataRoot wiring is rejected',
  knowledgeSetDataRootGatedOk(`await invokePluginService('knowledge', 'setDataRoot', { root: dataRoot })`) === false)

// ── runtime dispatcher with no active knowledge pack ───────────────────────
const dataRoot = mkdtempSync(join(tmpdir(), 'fatiao-kb-ipc-'))
try {
  const handlers = {}
  const fakeIpc = {
    handle(chan, fn) {
      if (handlers[chan]) throw new Error(`duplicate handler: ${chan}`)
      handlers[chan] = fn
    },
  }

  function invoke(channel, event, payload) {
    const fn = handlers[channel]
    if (!fn) throw new Error(`No handler registered for '${channel}'`)
    return fn(event, payload)
  }

  // Negative control for the original bug: before registration, a renderer
  // invoke throws "No handler registered" instead of returning a Result.
  let missingBefore = false
  try {
    await invoke('knowledge:list', {}, undefined)
  } catch (err) {
    missingBefore = /No handler registered/.test(err instanceof Error ? err.message : String(err))
  }
  check('negative control: without registration knowledge:list throws No handler registered',
    missingBefore)

  registerKnowledgeIpc(dataRoot, fakeIpc)
  check('registerKnowledgeIpc re-registration is idempotent per registrar', (() => {
    let threw = false
    try {
      registerKnowledgeIpc(dataRoot, fakeIpc)
    } catch {
      threw = true
    }
    return !threw
  })())

  const expectedChannels = [
    'knowledge:list',
    'knowledge:create',
    'knowledge:rename',
    'knowledge:remove',
    'knowledge:pickFiles',
    'knowledge:commitFiles',
    'knowledge:dropPicks',
    'knowledge:status',
  ]
  check('all knowledge:* channels are registered', expectedChannels.every((ch) => typeof handlers[ch] === 'function'))

  const trustedWc = { id: 1, isDestroyed: () => false, send() {} }
  const untrustedWc = { id: 2, isDestroyed: () => false, send() {} }
  setMainWindowGetter(() => ({ webContents: trustedWc }))
  const trustedEvent = { sender: trustedWc }
  const untrustedEvent = { sender: untrustedWc }

  // No knowledge pack exists in this temp dataRoot → structured PACK_MISSING
  // for every knowledge:* channel instead of an unhandled rejection.
  const missingPayloads = {
    'knowledge:list': undefined,
    'knowledge:status': undefined,
    'knowledge:create': { name: 'KB' },
  }
  for (const [channel, payload] of Object.entries(missingPayloads)) {
    let result
    let threw = ''
    try {
      result = await invoke(channel, trustedEvent, payload)
    } catch (err) {
      threw = err instanceof Error ? err.message : String(err)
    }
    check(`${channel} with no active pack returns structured PACK_MISSING`,
      threw === '' &&
        result?.ok === false &&
        result?.fatiaoCode === 'E_PLUGIN_DISABLED' &&
        result?.message === '知识库后端未加载')
  }

  for (const channel of expectedChannels) {
    const result = await invoke(channel, trustedEvent, undefined)
    check(`${channel} all-channel fallback is E_PLUGIN_DISABLED`,
      result?.ok === false && result?.fatiaoCode === 'E_PLUGIN_DISABLED')
  }

  // Untrusted sender is rejected before the pack lookup.
  for (const channel of ['knowledge:list', 'knowledge:status', 'knowledge:create']) {
    const result = await invoke(channel, untrustedEvent, channel === 'knowledge:create' ? { name: 'x' } : undefined)
    check(`${channel} untrusted sender returns E_UNTRUSTED_SENDER`,
      result?.ok === false && result?.fatiaoCode === 'E_UNTRUSTED_SENDER')
  }
} finally {
  setMainWindowGetter(null)
  rmSync(dataRoot, { recursive: true, force: true })
}

console.log(failed === 0 ? `\nPASSED (${checks} checks)` : `\n${failed} failed out of ${checks} checks`)
if (failed) process.exit(1)
