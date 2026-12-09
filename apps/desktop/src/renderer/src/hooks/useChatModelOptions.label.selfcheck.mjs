// Run: node apps/desktop/src/renderer/src/hooks/useChatModelOptions.label.selfcheck.mjs
//
// QA-1027 L1: the composer's model picker printed the RAW stored name —
// `Custom Models / QA Keyed` — while 设置→模型 (CustomModelsSection.tsx) showed the
// stripped `QA Keyed`. Both rows come from the same field: main stores the name WITH
// the prefix (`CUSTOM_NAME_PREFIX` = 'Custom Models / ', src/main/agent/customModels/store.ts)
// and only the settings page stripped it for display.
//
// Fix: the renderer hook strips it too (`stripCustomName`, local — the renderer must
// not import main), and an all-prefix name falls back to `modelId` so the row can
// never render as an empty label. Storage keeps the prefix.
//
// Executed, not just grepped: rules 1–2 pull the REAL helper and the REAL label
// expression out of the source and run them on sample rows, so a revert of the call
// site (`label: m.name || m.modelId`) goes red as well. Rule 3 pins that storage
// still keeps the prefix. Rule 4 proves rule 1/2 can fail.
//
// Source path is env-overridable (FATIAO_CHATOPTS_SRC) so the guard can be aimed at
// a mutated copy.

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const APPS_DESKTOP = resolve(here, '../../../..')
const SRC = process.env['FATIAO_CHATOPTS_SRC'] || join(here, 'useChatModelOptions.ts')
const STORE = process.env['FATIAO_CUSTOMMODELS_SRC'] || join(APPS_DESKTOP, 'src/main/agent/customModels/store.ts')
const PREFIX = 'Custom Models / '

let pass = 0
let fail = 0
function check(name, fn) {
  try {
    fn()
    pass++
    console.log(`  PASS ${name}`)
  } catch (e) {
    fail++
    console.log(`  FAIL ${name}`)
    console.log(`       ${e.message.split('\n').join('\n       ')}`)
  }
}

const src = readFileSync(SRC, 'utf8')

/** Pull `[start, end)` of the block whose opening brace sits at `openIdx`. */
function blockAt(text, openIdx) {
  let depth = 0
  for (let i = openIdx; i < text.length; i++) {
    if (text[i] === '{') depth++
    else if (text[i] === '}') {
      depth--
      if (depth === 0) return text.slice(openIdx, i + 1)
    }
  }
  throw new Error(`unterminated block at offset ${openIdx} in ${SRC}`)
}

/** The real `stripCustomName` body, executed. Returns (name) => string. */
function realStrip() {
  const m = /export function stripCustomName\(name: unknown\): string \{/.exec(src)
  assert.ok(m, `stripCustomName not found in ${SRC}`)
  const openIdx = src.indexOf(m[0]) + m[0].length - 1
  // body only — the TS signature (`name: unknown`) would not parse under plain `new Function`.
  const inner = blockAt(src, openIdx).slice(1, -1)
  const body = `return function stripCustomName(name) {${inner}}`
  // eslint-disable-next-line no-new-func
  return new Function(body)()
}

/** The real custom-model label expression, executed: (m) => string. */
function realLabel() {
  const m = /label: (stripCustomName\(m\.name\) [^\n]*?),/.exec(src)
  assert.ok(m, `custom-model label expression not found in ${SRC} (expected \`label: stripCustomName(m.name) || m.modelId,\`)`)
  const expr = m[1]
  // eslint-disable-next-line no-new-func
  return new Function('stripCustomName', `return (m) => ${expr}`)(realStrip())
}

// Loaded once; a broken/mutated source must surface as a NAMED failure, not a crash.
let strip
let label
let loadErr = null
try {
  strip = realStrip()
  label = realLabel()
} catch (e) {
  loadErr = e
}
function need() {
  if (loadErr) throw loadErr
}

// ── 1. helper ────────────────────────────────────────────────────────────────
check('1 stripCustomName removes the stored prefix', () => {
  need()
  assert.equal(strip(`${PREFIX}QA Keyed`), 'QA Keyed')
  assert.equal(strip('QA Keyed'), 'QA Keyed', 'unprefixed (old / hand-edited rows) pass through')
  assert.equal(strip(`${PREFIX}QA Keyed`.replace('QA Keyed', 'Custom Models')), 'Custom Models',
    'a name that merely CONTAINS the words keeps them after one strip')
  assert.equal(strip(undefined), '', 'non-string never throws')
})

// ── 2. label call site: the thing the user actually reads ────────────────────
check('2 composer label is prefix-free and never empty', () => {
  need()
  const row = { id: 'custom_abc', modelId: 'gpt-4o-mini', name: `${PREFIX}QA Keyed` }
  assert.equal(label(row), 'QA Keyed', 'raw stored name must not reach the picker')
  assert.equal(label({ ...row, name: 'QA Keyed' }), 'QA Keyed')
  const onlyPrefix = label({ ...row, name: PREFIX })
  assert.equal(onlyPrefix, 'gpt-4o-mini', 'prefix-only name falls back to modelId, not an empty row')
  assert.equal(label({ ...row, name: '   ' }), 'gpt-4o-mini', 'blank name falls back to modelId')
  assert.equal(label({ ...row, name: undefined }), 'gpt-4o-mini', 'missing name falls back to modelId')
})

// ── 3. storage keeps the prefix (fix is display-only) ───────────────────────
check('3 main store still writes the prefix (display-only fix)', () => {
  const store = readFileSync(STORE, 'utf8')
  assert.ok(store.includes(`export const CUSTOM_NAME_PREFIX = '${PREFIX}'`),
    `CUSTOM_NAME_PREFIX missing from ${STORE}`)
  assert.ok(/return CUSTOM_NAME_PREFIX \+ stripCustomName\(raw\)\.trim\(\)/.test(store),
    'storedName() must keep writing the prefix — L1 only changes rendering')
})

// ── 4. negative control: the guard can go red ───────────────────────────────
check('4 negative control — reverted label expression is rejected', () => {
  const reverted = src.replace(/label: stripCustomName\(m\.name\) \|\| m\.modelId,/, 'label: m.name || m.modelId,')
  assert.notEqual(reverted, src, 'mutation must actually change the source, else rule 2 proves nothing')
  assert.throws(() => {
    const m = /label: (stripCustomName\(m\.name\) [^\n]*?),/.exec(reverted)
    assert.ok(m, 'label expression not found (this is the RED rule 2 produces on a revert)')
  }, /label expression not found/)
})

// ── 5. load coalescing: a mutation event mid-flight is not answered with the ──
//      stale in-flight list (it started BEFORE the write).
//
// `createSharedLoader` is the real module-level coalescer; the test drives it with a
// controllable fetch, so "event lands while a fetch is running" is deterministic.
let shared = null
let formatProviderModelLabel = null
let sharedErr = null
try {
  const mod = await import(pathToFileURL(join(here, 'useChatModelOptions.ts')).href)
  shared = mod.createSharedLoader
  formatProviderModelLabel = mod.formatProviderModelLabel
} catch (e) {
  sharedErr = e
}

/** A promise whose resolution the test controls. */
function gate() {
  let resolve = () => {}
  const promise = new Promise((r) => { resolve = r })
  return { promise, resolve }
}
const tick = () => new Promise((r) => setTimeout(r, 0))

/** fetch stub: one gate per call, values handed out in call order. */
function controlledFetch() {
  const gates = []
  const calls = []
  const fetch = () => {
    const g = gate()
    gates.push(g)
    calls.push(g)
    return g.promise
  }
  return { fetch, gates, calls }
}

await (async () => {
  if (sharedErr) {
    check('5 createSharedLoader is importable from the hook module', () => { throw sharedErr })
    return
  }

  // 5a. concurrent initial-mount callers share ONE fetch (no IPC burst).
  {
    const { fetch, gates } = controlledFetch()
    const loadShared = shared(fetch)
    const a = loadShared()
    const b = loadShared()
    check('5a concurrent loads coalesce into one fetch', () => assert.equal(gates.length, 1))
    gates[0].resolve([{ value: 'm1' }])
    const [ra, rb] = await Promise.all([a, b])
    check('5a every coalesced caller gets the same list', () => {
      assert.deepEqual(ra, [{ value: 'm1' }])
      assert.deepEqual(rb, [{ value: 'm1' }])
    })
  }

  // 5b. THE BUG: event (force) arrives while the pre-mutation fetch is in flight.
  //     The forced caller must receive the TRAILING fetch's list, not the stale one.
  {
    const { fetch, gates } = controlledFetch()
    const loadShared = shared(fetch)
    const first = loadShared()
    const forced = loadShared(true) // custom_models_changed / login_done
    check('5b forced load while in flight queues a trailing fetch (not a second parallel one)', () =>
      assert.equal(gates.length, 1))
    gates[0].resolve([{ value: 'stale' }])
    await tick()
    check('5b the trailing fetch starts once the running one settles', () =>
      assert.equal(gates.length, 2, 'no trailing fetch was started — the event was dropped'))
    gates[1].resolve([{ value: 'stale' }, { value: 'fresh' }])
    const [rFirst, rForced] = await Promise.all([first, forced])
    check('5b the forced caller resolves with the post-mutation list', () => {
      assert.deepEqual(rFirst, [{ value: 'stale' }])
      assert.deepEqual(rForced.map((o) => o.value), ['stale', 'fresh'],
        'forced caller got the pre-mutation list — the new model was dropped')
    })
    check('5b exactly one trailing fetch (no stampede)', () => assert.equal(gates.length, 2))
  }

  // 5c. two events during the same flight share ONE trailing fetch.
  {
    const { fetch, gates } = controlledFetch()
    const loadShared = shared(fetch)
    const first = loadShared()
    const f1 = loadShared(true)
    const f2 = loadShared(true)
    gates[0].resolve([{ value: 'stale' }])
    await tick()
    check('5c a second event joins the trailing fetch instead of starting a third', () =>
      assert.equal(gates.length, 2))
    gates[1].resolve([{ value: 'fresh' }])
    const [r1, r2] = await Promise.all([f1, f2])
    await first
    check('5c both forced callers get the fresh list', () => {
      assert.deepEqual(r1, [{ value: 'fresh' }])
      assert.deepEqual(r2, [{ value: 'fresh' }])
    })
  }

  // 5d. no in flight ⇒ forcing must not fetch twice.
  {
    const { fetch, gates } = controlledFetch()
    const loadShared = shared(fetch)
    const p = loadShared(true)
    check('5d idle forced load issues exactly one fetch', () => assert.equal(gates.length, 1))
    gates[0].resolve([{ value: 'x' }])
    await p
  }
})()

// ── 6. the event path and the exposed reload must actually FORCE ──
check('6 mutation events + reload() force the load', () => {
  need()
  assert.match(src, /t === 'custom_models_changed' \|\| t === 'login_done' \|\| t === 'oauth_providers_changed'\) void load\(true\)/,
    'the model-auth event handler must call load(true) — load() would coalesce onto the stale fetch')
  assert.match(src, /const reload = useCallback\(\(\) => load\(true\), \[load\]\)/,
    'reload() is an explicit refresh: it must force too')
})

// ── 7. formatProviderModelLabel is imported and used correctly ───────────────
check('7 formatProviderModelLabel is imported and used', () => {
  need()
  assert.ok(typeof formatProviderModelLabel === 'function', 'formatProviderModelLabel must be a function')

  // Test the helper logic with real function
  const providerNames = new Map([
    ['chatgpt-api', 'ChatGPT'],
    ['claude-oauth', 'Claude'],
    ['kimi-oauth', 'Kimi'],
    ['nous-portal', 'Nous'],
    ['grok-oauth', 'Grok'],
    ['github-copilot', 'GitHub Copilot'],
    ['blank-provider', ''],
    ['whitespace-provider', '   '],
  ])

  assert.equal(formatProviderModelLabel('chatgpt-api', 'gpt-5.4', 'GPT-5.4', providerNames), 'ChatGPT / GPT-5.4')
  assert.equal(formatProviderModelLabel('kimi-oauth', 'k2.5', 'Kimi k2.5', providerNames), 'Kimi / Kimi k2.5')
  assert.equal(formatProviderModelLabel('github-copilot', 'gpt-5.2', 'GPT-5.2', providerNames), 'GitHub Copilot / GPT-5.2')
  assert.equal(formatProviderModelLabel('unknown-provider', 'gpt-5.2', 'GPT-5.2', providerNames), 'unknown-provider / GPT-5.2')
  assert.equal(formatProviderModelLabel('blank-provider', 'gpt-5.2', 'GPT-5.2', providerNames), 'blank-provider / GPT-5.2')
  assert.equal(formatProviderModelLabel('whitespace-provider', 'gpt-5.2', 'GPT-5.2', providerNames), 'whitespace-provider / GPT-5.2')
  assert.equal(formatProviderModelLabel('chatgpt-api', 'gpt-5.4', undefined, providerNames), 'ChatGPT / gpt-5.4')
})

// ── 8. negative control: mutation breaks the call site ──────────────────────
check('8 mutation breaks the call site', () => {
  const mutated = src.replace(/formatProviderModelLabel\(m\.providerId, m\.id, m\.name, providerNames\)/, '${m.providerId} / ${m.name ?? m.id}')
  assert.notEqual(mutated, src, 'mutation must change the source')
  assert.doesNotMatch(mutated, /formatProviderModelLabel\(m\.providerId, m\.id, m\.name, providerNames\)/, 'mutated source must not contain the original call')
})

console.log(`\n${pass} passed, ${fail} failed`)
process.exit(fail === 0 ? 0 : 1)
