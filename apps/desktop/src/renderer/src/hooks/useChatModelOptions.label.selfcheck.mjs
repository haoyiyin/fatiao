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
import { fileURLToPath } from 'node:url'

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

console.log(`\n${pass} passed, ${fail} failed`)
process.exit(fail === 0 ? 0 : 1)
