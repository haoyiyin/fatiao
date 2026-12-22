#!/usr/bin/env node
/**
 * #84 global seven-level thinking persistence selfcheck — run from the repo root:
 *   node apps/desktop/src/main/settings/thinkingLevel.selfcheck.mjs
 *
 * Replaces the superseded #238 per-model `thinkingLevels` map gate. Covers:
 *   * the frozen seven-rung ladder + default `medium`;
 *   * `getGlobalThinkingLevel` / `setGlobalThinkingLevel` persistence to settings.json;
 *   * the REAL IPC handlers (`modelAuth:getThinkingLevel`,
 *     `modelAuth:setThinkingLevel({level})`) through a stubbed ipcMain;
 *   * rejection of `off` / unknown / malformed external values;
 *   * the legacy per-model `thinkingLevels` map being ignored WITHOUT migration;
 *   * the REAL preload source exposing the global read/write members.
 *
 * Why a fake ipcMain instead of launching Electron: `registerModelAuthIpc` is the
 * production call site, so invoking its registered handlers exercises the same code
 * path the renderer hits, including the Zod schema before anything reaches disk.
 */
import { registerHooks } from 'node:module'
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

// ── electron stub: only `ipcMain.handle` and the window type are touched ──
const handlers = new Map()
const electronStub = `
export const ipcMain = {
  handle(channel, fn) { globalThis.__ipcHandlers.set(channel, fn) },
  on() {},
  removeHandler() {},
}
export const shell = { openExternal: async () => {} }
export const app = { getPath: () => '/tmp', getVersion: () => '0.0.0', isPackaged: false }
export const BrowserWindow = class {}
export default { ipcMain, shell, app, BrowserWindow }
`

globalThis.__ipcHandlers = handlers

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'electron') return { url: 'virtual://stub/electron', shortCircuit: true }
    if (
      (specifier.startsWith('./') || specifier.startsWith('../')) &&
      !/\.(ts|mjs|cjs|js|json)$/.test(specifier)
    ) {
      return nextResolve(specifier + '.ts', context)
    }
    return nextResolve(specifier, context)
  },
  load(url, context, nextLoad) {
    if (url === 'virtual://stub/electron') {
      return { format: 'module', source: electronStub, shortCircuit: true }
    }
    return nextLoad(url, context)
  },
})

const store = await import('./store.ts')
const ipc = await import('../agent/modelAuthIpc.ts')
ipc.registerModelAuthIpc(() => null)

const LEVELS = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra']

let failed = 0
function check(cond, label) {
  if (cond) {
    console.log('PASS:', label)
  } else {
    failed++
    console.error('FAIL:', label)
  }
}
function checkEq(actual, expected, label) {
  check(
    JSON.stringify(actual) === JSON.stringify(expected),
    `${label} (got ${JSON.stringify(actual)}, want ${JSON.stringify(expected)})`,
  )
}

const roots = []
function freshRoot(name) {
  const root = mkdtempSync(join(tmpdir(), `fatiao-thinking-${name}-`))
  roots.push(root)
  store.setSettingsDataRoot(root)
  return root
}
function readDisk(root) {
  const fp = join(root, 'settings.json')
  return existsSync(fp) ? JSON.parse(readFileSync(fp, 'utf-8')) : null
}
async function call(channel, params) {
  const fn = handlers.get(channel)
  if (!fn) throw new Error(`no handler for ${channel}`)
  return fn({}, params)
}

try {
  // ── 0. frozen ladder + channel mount gate ──
  checkEq([...store.THINKING_LEVELS], LEVELS, 'store ladder is exactly the frozen seven')
  check(store.DEFAULT_THINKING_LEVEL === 'medium', 'DEFAULT_THINKING_LEVEL is medium')
  check(store.parseThinkingLevel('off') === null, 'parseThinkingLevel rejects off')
  check(store.parseThinkingLevel('unknown') === null, 'parseThinkingLevel rejects unknown')
  check(store.parseThinkingLevel(' HIGH ') === 'high', 'parseThinkingLevel trims and lowercases')
  check(typeof store.getGlobalThinkingLevel === 'function', 'store exports getGlobalThinkingLevel')
  check(typeof store.setGlobalThinkingLevel === 'function', 'store exports setGlobalThinkingLevel')
  check(handlers.has('modelAuth:getThinkingLevel'), 'registers modelAuth:getThinkingLevel')
  check(handlers.has('modelAuth:setThinkingLevel'), 'registers modelAuth:setThinkingLevel')

  // ── 1. default: missing setting reads as medium and writes nothing ──
  {
    const root = freshRoot('default')
    check(await call('modelAuth:getThinkingLevel') === 'medium', 'fresh install: global read defaults to medium')
    check(store.getGlobalThinkingLevel() === 'medium', 'getGlobalThinkingLevel defaults to medium')
    check(readDisk(root) === null, 'a pure read writes nothing to disk')
  }

  // ── 2. happy-path set({level}) → disk → cold reload ──
  {
    const root = freshRoot('roundtrip')
    const res = await call('modelAuth:setThinkingLevel', { level: 'ultra' })
    checkEq(res, { ok: true, value: { level: 'ultra' } }, 'setThinkingLevel({level}) returns {level}')
    check(await call('modelAuth:getThinkingLevel') === 'ultra', 'set → get round trip')
    checkEq(readDisk(root).thinkingLevel, 'ultra', 'the global value reached settings.json')
    check(!('thinkingLevels' in readDisk(root)), 'settings.json has no legacy thinkingLevels map')

    // Survives a cold reload (fresh module state, same dir): the file is the SoR.
    store.setSettingsDataRoot(root)
    check(await call('modelAuth:getThinkingLevel') === 'ultra', 'persisted level reloads from disk')
    check(store.getGlobalThinkingLevel() === 'ultra', 'getGlobalThinkingLevel honours the stored value')
    check(store.getThinkingLevel('openai', 'gpt-5') === 'ultra', 'legacy getThinkingLevel alias reads the global level')
  }

  // ── 3. every rung round-trips; each write replaces the one global value ──
  {
    freshRoot('ladder')
    for (const level of LEVELS) {
      const res = await call('modelAuth:setThinkingLevel', { level })
      check(res && res.ok === true && res.value.level === level, `level "${level}" is accepted verbatim`)
      check(await call('modelAuth:getThinkingLevel') === level, `getThinkingLevel returns "${level}"`)
    }
    check(await call('modelAuth:getThinkingLevel') === 'ultra', 'the last write wins (one global level, not a map)')
  }

  // ── 4. legacy {providerId, modelId, level} shape updates the same global value ──
  {
    const root = freshRoot('legacy-args')
    const res = await call('modelAuth:setThinkingLevel', {
      providerId: 'anthropic',
      modelId: 'claude-sonnet-4-5',
      level: 'high',
    })
    check(res && res.ok === true && res.value.level === 'high', 'legacy id args are tolerated and ignored')
    check(await call('modelAuth:getThinkingLevel') === 'high', 'legacy shape writes the one global level')
    checkEq(readDisk(root).thinkingLevel, 'high', 'only the global field is persisted')
  }

  // ── 5. invalid EXTERNAL values are rejected and rejected writes never land ──
  {
    const root = freshRoot('reject')
    await call('modelAuth:setThinkingLevel', { level: 'medium' })
    const before = readDisk(root)
    const bad = [
      ['off level', { level: 'off' }],
      ['unknown level string', { level: 'maximum' }],
      ['product label instead of a level', { level: '极致' }],
      ['null level', { level: null }],
      ['numeric level', { level: 3 }],
      ['missing level', {}],
      ['non-object params', 'ultra'],
      ['null params', null],
      ['array params', []],
    ]
    for (const [label, params] of bad) {
      const res = await call('modelAuth:setThinkingLevel', params)
      check(res && res.ok === false && typeof res.message === 'string' && res.message.length > 0, `rejects ${label}`)
    }
    check(await call('modelAuth:getThinkingLevel') === 'medium', 'a rejected write leaves the global level unchanged')
    checkEq(readDisk(root), before, 'a rejected write does not touch settings.json')

    // Defense in depth: the STORE refuses invalid values on its own, not only via Zod.
    for (const badLevel of ['off', 'maximum', '', null, 5]) {
      let threw = null
      try {
        store.setGlobalThinkingLevel(badLevel)
      } catch (err) {
        threw = err
      }
      check(threw instanceof Error && threw.message.length > 0, `store.setGlobalThinkingLevel itself refuses ${JSON.stringify(badLevel)}`)
    }
    check(await call('modelAuth:getThinkingLevel') === 'medium', 'store-layer refusals wrote nothing either')
  }

  // ── 6. legacy per-model thinkingLevels map is ignored WITHOUT migration ──
  {
    const root = freshRoot('legacy-map')
    writeFileSync(
      join(root, 'settings.json'),
      JSON.stringify({
        version: 2,
        agentSandbox: false,
        thinkingLevels: {
          'openai::gpt-5': 'ultra',
          'anthropic::claude': 'high',
        },
      }),
      'utf-8',
    )
    store.setSettingsDataRoot(root)
    check(await call('modelAuth:getThinkingLevel') === 'medium', 'legacy map alone reads as the medium default')
    check(store.getGlobalThinkingLevel() === 'medium', 'getGlobalThinkingLevel ignores the legacy map')
    check(store.getMainSettings().agentSandbox === false, 'the legacy map does not reset unrelated settings')
    const before = readDisk(root)
    check(!('thinkingLevel' in before), 'a pure read does not migrate the legacy map into thinkingLevel')

    // A later write persists the global field and drops the stripped legacy key.
    await call('modelAuth:setThinkingLevel', { level: 'high' })
    const after = readDisk(root)
    checkEq(after.thinkingLevel, 'high', 'a write persists the global field')
    check(!('thinkingLevels' in after), 'a write does not carry the legacy per-model map forward')
  }

  // ── 7. invalid stored thinkingLevel folds to medium, keeping the rest ──
  {
    for (const junk of ['off', 'nope', 42, null, true, ['high']]) {
      const root = freshRoot('junk')
      writeFileSync(
        join(root, 'settings.json'),
        JSON.stringify({ version: 2, agentSandbox: false, thinkingLevel: junk }),
        'utf-8',
      )
      store.setSettingsDataRoot(root)
      check(await call('modelAuth:getThinkingLevel') === 'medium', `thinkingLevel=${JSON.stringify(junk)} folds to medium`)
      check(store.getMainSettings().agentSandbox === false, `thinkingLevel=${JSON.stringify(junk)} keeps the rest of the profile`)
    }
    const root = freshRoot('case')
    writeFileSync(
      join(root, 'settings.json'),
      JSON.stringify({ version: 2, thinkingLevel: ' XHIGH ' }),
      'utf-8',
    )
    store.setSettingsDataRoot(root)
    check(await call('modelAuth:getThinkingLevel') === 'xhigh', 'stored thinkingLevel is trimmed/lowercased on load')
  }

  // ── 8. preload surface exposes the global read/write channels ──
  {
    const here = dirname(fileURLToPath(import.meta.url))
    const preload = readFileSync(join(here, '../../preload/index.ts'), 'utf-8')
    const member = (name) => {
      const at = preload.indexOf(`\n  ${name}:`)
      if (at < 0) return ''
      const rest = preload.slice(at + 1)
      const next = rest.search(/\n {2}[A-Za-z_$][\w$]*:\s/)
      return next < 0 ? rest : rest.slice(0, next + 1)
    }
    const getMem = member('modelAuthGetThinkingLevel')
    const bareGet = member('getThinkingLevel')
    const setMem = member('modelAuthSetThinkingLevel')
    const bareSet = member('setThinkingLevel')
    check(getMem.includes("ipcRenderer.invoke('modelAuth:getThinkingLevel')"), 'preload exposes modelAuthGetThinkingLevel → modelAuth:getThinkingLevel')
    check(bareGet.includes("ipcRenderer.invoke('modelAuth:getThinkingLevel')"), 'preload exposes frozen name getThinkingLevel → same channel')
    check(setMem.includes("ipcRenderer.invoke('modelAuth:setThinkingLevel'"), 'preload exposes modelAuthSetThinkingLevel → modelAuth:setThinkingLevel')
    check(bareSet.includes("ipcRenderer.invoke('modelAuth:setThinkingLevel'"), 'preload exposes frozen name setThinkingLevel → same channel')
    check(!getMem.includes("'modelAuth:getThinkingLevels'"), 'the read channel is the global one (not the deprecated map)')
    check(setMem.includes('params'), 'preload forwards the { level } params object to main')
    check((setMem.match(/ipcRenderer\.invoke\(/g) ?? []).length === 1, 'preload does not double-wrap main’s Result envelope')
  }
} finally {
  for (const root of roots) rmSync(root, { recursive: true, force: true })
}

console.log(`\n${failed ? 'FAILED' : 'PASSED'} (${failed} failed)`)
if (failed > 0) process.exit(1)
