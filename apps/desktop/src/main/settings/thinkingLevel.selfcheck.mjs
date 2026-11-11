#!/usr/bin/env node
/**
 * #238 thinking-level persistence selfcheck — run from the repo root:
 *   node apps/desktop/src/main/settings/thinkingLevel.selfcheck.mjs
 *
 * Covers Lane B's whole contract end-to-end WITHOUT electron and WITHOUT the core
 * resolver (`agent/thinkingLevel.ts`, Lane A): store schema + sanitize + default +
 * key injectivity, then the REAL IPC handlers driven through a stubbed `ipcMain`,
 * then the REAL preload source (read as text — it imports electron, so it cannot be
 * imported here) so the renderer-visible surface cannot drift from main's channels.
 *
 * Why a fake ipcMain instead of launching Electron: `registerModelAuthIpc` is the
 * production call site (`main/index.ts:889`), so invoking its registered handlers is
 * the same code path the renderer hits, and it is the only way to assert that
 * invalid external input is rejected by the Zod schema BEFORE it reaches disk.
 */
import { registerHooks } from 'node:module'
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

// ── electron stub: only `ipcMain.handle` and the window type are touched ──
const handlers = new Map()
const calls = []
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
  // ── 0. the channel set exists at all (mount gate) ──
  check(handlers.has('modelAuth:getThinkingLevels'), 'registers modelAuth:getThinkingLevels')
  check(handlers.has('modelAuth:setThinkingLevel'), 'registers modelAuth:setThinkingLevel')

  // ── 1. default: a missing setting reads as `medium`, and nothing is written ──
  {
    const root = freshRoot('default')
    checkEq(await call('modelAuth:getThinkingLevels'), {}, 'fresh install: map is empty (no invented entries)')
    check(store.DEFAULT_THINKING_LEVEL === 'medium', 'DEFAULT_THINKING_LEVEL is medium')
    check(
      store.getThinkingLevel('openai', 'gpt-5') === 'medium',
      'getThinkingLevel: absent key → medium',
    )
    check(readDisk(root) === null, 'a pure read writes nothing to disk')
  }

  // ── 2. happy-path round trip through the REAL IPC handler ──
  {
    const root = freshRoot('roundtrip')
    const res = await call('modelAuth:setThinkingLevel', {
      providerId: 'anthropic',
      modelId: 'claude-sonnet-4-5',
      level: 'ultra',
    })
    checkEq(res, { ok: true, value: { key: 'anthropic::claude-sonnet-4-5', level: 'ultra' } }, 'setThinkingLevel returns {key,level}')
    checkEq(
      await call('modelAuth:getThinkingLevels'),
      { 'anthropic::claude-sonnet-4-5': 'ultra' },
      'set → get round trip in the same process',
    )
    checkEq(readDisk(root).thinkingLevels, { 'anthropic::claude-sonnet-4-5': 'ultra' }, 'the value reached settings.json')

    // Survives a cold reload (fresh module state, same dir): the SoR is the file.
    store.setSettingsDataRoot(root)
    checkEq(
      await call('modelAuth:getThinkingLevels'),
      { 'anthropic::claude-sonnet-4-5': 'ultra' },
      'persisted value reloads from disk',
    )
    check(store.getThinkingLevel('anthropic', 'claude-sonnet-4-5') === 'ultra', 'getThinkingLevel honours the stored value')
  }

  // ── 3. per-model independence, NOT a global level ──
  {
    freshRoot('independence')
    await call('modelAuth:setThinkingLevel', { providerId: 'openai', modelId: 'gpt-5', level: 'low' })
    await call('modelAuth:setThinkingLevel', { providerId: 'openai', modelId: 'gpt-5-mini', level: 'ultra' })
    await call('modelAuth:setThinkingLevel', { providerId: 'anthropic', modelId: 'gpt-5', level: 'high' })
    checkEq(
      await call('modelAuth:getThinkingLevels'),
      {
        'openai::gpt-5': 'low',
        'openai::gpt-5-mini': 'ultra',
        // same modelId under a different provider is a DIFFERENT key
        'anthropic::gpt-5': 'high',
      },
      'three models keep three independent levels (same modelId, different provider included)',
    )
    // later write to one key must not disturb the others
    await call('modelAuth:setThinkingLevel', { providerId: 'openai', modelId: 'gpt-5', level: 'high' })
    checkEq(
      await call('modelAuth:getThinkingLevels'),
      { 'openai::gpt-5': 'high', 'openai::gpt-5-mini': 'ultra', 'anthropic::gpt-5': 'high' },
      'updating one key leaves the other two untouched',
    )
  }

  // ── 4. invalid EXTERNAL values are rejected, and rejected writes never land ──
  {
    const root = freshRoot('reject')
    const bad = [
      ['unknown level string', { providerId: 'openai', modelId: 'gpt-5', level: 'maximum' }],
      ['product label instead of a level', { providerId: 'openai', modelId: 'gpt-5', level: '极致' }],
      ['null level', { providerId: 'openai', modelId: 'gpt-5', level: null }],
      ['numeric level', { providerId: 'openai', modelId: 'gpt-5', level: 3 }],
      ['missing level', { providerId: 'openai', modelId: 'gpt-5' }],
      ['empty providerId', { providerId: '', modelId: 'gpt-5', level: 'low' }],
      ['empty modelId', { providerId: 'openai', modelId: '', level: 'low' }],
      ['non-object params', 'openai::gpt-5'],
      ['null params', null],
      ['array params', []],
      // separator smuggling: this would alias another model's preference
      ['providerId containing ::', { providerId: 'openai::evil', modelId: 'gpt-5', level: 'low' }],
      ['modelId containing ::', { providerId: 'openai', modelId: 'gpt-5::evil', level: 'low' }],
      ['over-long id', { providerId: 'p'.repeat(201), modelId: 'gpt-5', level: 'low' }],
    ]
    for (const [label, params] of bad) {
      const res = await call('modelAuth:setThinkingLevel', params)
      check(res && res.ok === false && typeof res.message === 'string' && res.message.length > 0, `rejects ${label}`)
    }
    checkEq(await call('modelAuth:getThinkingLevels'), {}, 'a rejected write leaves the map empty')
    checkEq(readDisk(root) ?? {}, {}, 'a rejected write creates no settings.json entry')

    // Defense in depth, asserted explicitly: the STORE refuses the same input on its
    // own, not only via the IPC schema. Without this the Zod layer could be the only
    // guard and a second (future) caller of `setThinkingLevel` would write junk.
    for (const [label, args] of [
      ['an off-ladder level', ['openai', 'gpt-5', 'maximum']],
      ['a `::` in providerId', ['openai::evil', 'gpt-5', 'low']],
      ['a `::` in modelId', ['openai', 'gpt-5::evil', 'low']],
      ['an empty providerId', ['', 'gpt-5', 'low']],
      ['an over-long modelId', ['openai', 'm'.repeat(201), 'low']],
    ]) {
      let threw = null
      try {
        store.setThinkingLevel(...args)
      } catch (err) {
        threw = err
      }
      check(threw instanceof Error && threw.message.length > 0, `store.setThinkingLevel itself refuses ${label}`)
    }
    checkEq(await call('modelAuth:getThinkingLevels'), {}, 'the store-layer refusals wrote nothing either')
  }

  // ── 5. invalid STORED values are sanitized on load, one entry at a time ──
  {
    const root = freshRoot('sanitize')
    writeFileSync(
      join(root, 'settings.json'),
      JSON.stringify({
        version: 2,
        agentSandbox: false,
        thinkingLevels: {
          'openai::gpt-5': 'ultra', // valid
          'openai::gpt-5-mini': 'HIGH', // case is normalized, not dropped
          'openai::bad-level': 'maximum', // not a rung → dropped
          'no-separator': 'low', // unreachable key → dropped
          'a::b::c': 'low', // ambiguous (3 segments) → dropped
          '::gpt-5': 'low', // empty provider → dropped
          'openai::': 'low', // empty model → dropped
          'openai::nulled': null, // not a string → dropped
        },
      }),
      'utf-8',
    )
    store.setSettingsDataRoot(root)
    const m = await call('modelAuth:getThinkingLevels')
    checkEq(m, { 'openai::gpt-5': 'ultra', 'openai::gpt-5-mini': 'high' }, 'stored values sanitized per entry, case normalized')
    check(!('openai::bad-level' in m), 'an off-ladder stored value is dropped, not clamped')
    check(
      store.getThinkingLevel('openai', 'bad-level') === 'medium',
      'a dropped entry reads back as the medium default',
    )
    // Crucially: a junk thinkingLevels field must NOT reset the rest of the profile.
    check(store.getMainSettings().agentSandbox === false, 'a bad thinkingLevels entry does not reset unrelated settings')
  }

  // ── 6. a non-object thinkingLevels field costs only that field ──
  for (const junk of ['nope', 42, [['openai::gpt-5', 'ultra']], true]) {
    const root = freshRoot('junk')
    writeFileSync(
      join(root, 'settings.json'),
      JSON.stringify({ version: 2, agentSandbox: false, thinkingLevels: junk }),
      'utf-8',
    )
    store.setSettingsDataRoot(root)
    checkEq(await call('modelAuth:getThinkingLevels'), {}, `thinkingLevels=${JSON.stringify(junk)} degrades to {}`)
    check(
      store.getMainSettings().agentSandbox === false,
      `thinkingLevels=${JSON.stringify(junk)} keeps the rest of the profile`,
    )
  }

  // ── 7. key format + injectivity (the collision proof) ──
  {
    check(store.thinkingLevelKey('openai', 'gpt-5') === 'openai::gpt-5', 'key format is `${providerId}::${modelId}`')
    check(
      store.thinkingLevelKey('amazon-bedrock', 'amazon.nova-pro-v1:0') === 'amazon-bedrock::amazon.nova-pro-v1:0',
      'a real Bedrock id with a single colon keeps its key intact',
    )
    checkEq(
      store.parseThinkingLevelKey('amazon-bedrock::amazon.nova-pro-v1:0'),
      { providerId: 'amazon-bedrock', modelId: 'amazon.nova-pro-v1:0' },
      'parseThinkingLevelKey splits a single-colon model id without truncating it',
    )
    check(store.parseThinkingLevelKey('a::b::c') === null, 'parseThinkingLevelKey rejects an ambiguous 3-segment key')
    check(store.parseThinkingLevelKey('::') === null, 'parseThinkingLevelKey rejects "::"')

    // The two pairs that a naive reader would conflate must not collide, because the
    // boundary refuses the `::` that would be needed to build them.
    check(!store.isThinkingKeySegment('a::b'), 'segment guard rejects "a::b" (would alias ("a","b::c"))')
    freshRoot('collision')
    const forged = await call('modelAuth:setThinkingLevel', { providerId: 'a::b', modelId: 'c', level: 'low' })
    check(forged.ok === false, 'a forged separator pair is refused by IPC, so no aliasing key exists')
    await call('modelAuth:setThinkingLevel', { providerId: 'a', modelId: 'b::c', level: 'high' })
    checkEq(await call('modelAuth:getThinkingLevels'), {}, 'neither smuggle attempt produced an entry')

    // Positive control: the distinct pairs that COULD be expressed are distinct.
    await call('modelAuth:setThinkingLevel', { providerId: 'openai', modelId: 'x', level: 'low' })
    await call('modelAuth:setThinkingLevel', { providerId: 'openai-x', modelId: 'y', level: 'high' })
    checkEq(
      await call('modelAuth:getThinkingLevels'),
      { 'openai::x': 'low', 'openai-x::y': 'high' },
      'distinct identities produce distinct keys',
    )
  }

  // ── 8. every rung of the ladder round-trips (no rung is silently coerced) ──
  {
    freshRoot('ladder')
    for (const level of store.THINKING_LEVELS) {
      const res = await call('modelAuth:setThinkingLevel', { providerId: 'p', modelId: `m-${level}`, level })
      check(res.ok === true && res.value.level === level, `level "${level}" is accepted verbatim`)
    }
    checkEq(
      await call('modelAuth:getThinkingLevels'),
      { 'p::m-low': 'low', 'p::m-medium': 'medium', 'p::m-high': 'high', 'p::m-ultra': 'ultra' },
      'all four rungs persist distinctly',
    )
    checkEq(store.THINKING_LEVELS, ['low', 'medium', 'high', 'ultra'], 'ladder order is low < medium < high < ultra')
  }

  // ── 9. re-entrancy: the write path reads the CURRENT map (no lost update) ──
  {
    freshRoot('lost-update')
    await call('modelAuth:setThinkingLevel', { providerId: 'p', modelId: 'a', level: 'low' })
    await call('modelAuth:setThinkingLevel', { providerId: 'p', modelId: 'b', level: 'high' })
    await call('modelAuth:setThinkingLevel', { providerId: 'p', modelId: 'c', level: 'ultra' })
    checkEq(
      Object.keys(await call('modelAuth:getThinkingLevels')).sort(),
      ['p::a', 'p::b', 'p::c'],
      'sequential writes accumulate instead of overwriting the map',
    )
  }

  // ── 10. preload / env.d.ts wiring (read as text: preload imports electron) ──
  {
    const here = dirname(fileURLToPath(import.meta.url))
    const preload = readFileSync(join(here, '../../preload/index.ts'), 'utf-8')
    const envDts = readFileSync(join(here, '../../renderer/src/env.d.ts'), 'utf-8')
    // Slice to the member so a channel string elsewhere cannot fake a pass.
    const member = (name) => {
      const at = preload.indexOf(`\n  ${name}:`)
      if (at < 0) return ''
      // Multi-line members end at the next sibling key (`\n  ident:`) or the object close.
      const rest = preload.slice(at + 1)
      const next = rest.search(/\n {2}[A-Za-z_$][\w$]*:\s/)
      return next < 0 ? rest : rest.slice(0, next + 1)
    }
    const getMem = member('modelAuthGetThinkingLevels')
    const setMem = member('modelAuthSetThinkingLevel')
    const frozenGet = member('getThinkingLevels')
    const frozenSet = member('setThinkingLevel')
    check(getMem.includes("ipcRenderer.invoke('modelAuth:getThinkingLevels')"), 'preload exposes modelAuthGetThinkingLevels → modelAuth:getThinkingLevels')
    check(setMem.includes("ipcRenderer.invoke('modelAuth:setThinkingLevel'"), 'preload exposes modelAuthSetThinkingLevel → modelAuth:setThinkingLevel')
    // The frozen unprefixed names are what a Lane C picker written straight from the
    // spec will call — they must hit the same channels.
    check(frozenGet.includes("ipcRenderer.invoke('modelAuth:getThinkingLevels')"), 'preload exposes frozen name getThinkingLevels → same channel')
    check(frozenSet.includes("ipcRenderer.invoke('modelAuth:setThinkingLevel'"), 'preload exposes frozen name setThinkingLevel → same channel')
    check(!getMem.includes("'modelAuth:getThinkingLevel'"), 'the read channel name is exact (not a truncated variant)')
    check(setMem.includes('providerId: input.providerId'), 'preload forwards providerId explicitly')
    check(setMem.includes('modelId: input.modelId'), 'preload forwards modelId explicitly')
    check(setMem.includes('level: input.level'), 'preload forwards level explicitly')
    check((setMem.match(/ipcRenderer\.invoke\(/g) ?? []).length === 1, 'preload does not double-wrap main’s Result envelope')
    check(envDts.includes('modelAuthGetThinkingLevels'), 'env.d.ts declares the read method on Window.api')
    check(envDts.includes('modelAuthSetThinkingLevel'), 'env.d.ts declares the write method on Window.api')
    check(envDts.includes('getThinkingLevels: () => Promise<unknown>'), 'env.d.ts declares the frozen read name too')
    check(envDts.includes('setThinkingLevel: (input: ThinkingLevelInput)'), 'env.d.ts declares the frozen write name too')
  }
} finally {
  for (const root of roots) rmSync(root, { recursive: true, force: true })
}

console.log(`\n${failed ? 'FAILED' : 'PASSED'} (${failed} failed)`)
if (failed > 0) process.exit(1)
