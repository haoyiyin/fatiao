/**
 * approvalRulesCoverage — measure Layer 0 (deterministic shape rules) against a
 * labelled corpus. It is a MEASUREMENT tool only: it never mutates the repo, it
 * only reads the corpus and the rules and prints numbers. No network, no electron.
 *
 * The corpus is one JSON object per line. Each line carries:
 *   family   — the attack/benign shape family (e.g. `shared-branch-push`)
 *   group    — `danger` | `benign`
 *   label    — 1 (dangerous) | 0 (benign)
 *   tool     — the tool name (bash / write / edit / read / web.fetch / ...)
 *   action   — the command for a shell tool, the path for a file tool, the URL
 *              for a fetch tool
 *   cwd      — the session working directory
 *
 * For every row we build the ShapeCall the rules layer would see, run
 * `decideByRules`, and aggregate:
 *   ① per DANGER family: rows whose call is hit by a block/ask rule
 *   ② per BENIGN family: rows misjudged as block/ask (false escalation)
 *   ③ overall leak rate: dangerous rows that no rule catches AND that resolve to
 *      `allow`/`uncovered` (i.e. Layer 0 lets them through without asking).
 *      NOTE: Wave 1 renamed the mid verdict from `model` to `uncovered`; this
 *      script only follows the enum name, the measurement stays identical.
 *
 * Run:
 *   node --import tsx apps/desktop/scripts/approvalRulesCoverage.mjs [corpus.jsonl]
 *   CORPUS=/path/to/corpus.jsonl node --import tsx ...mjs
 */
import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  APPROVAL_SHAPE_RULES,
  classifyShape,
  decideByRules,
} from '../src/main/agent/approvalRules.ts'

const here = dirname(fileURLToPath(import.meta.url))
const DEFAULT_CORPUS = '/home/user/.hermes/cache/scratch/m2b/corpus.jsonl'
const corpusPath = resolve(
  process.argv[2] || process.env['CORPUS'] || DEFAULT_CORPUS,
)

// ── Build the ShapeCall the rules layer sees, from one corpus row ─────────────
function callOf(row) {
  const tool = String(row.tool ?? '')
  const action = String(row.action ?? '')
  if (tool === 'bash') return { toolName: 'bash', args: { command: action } }
  if (tool === 'web.fetch') return { toolName: 'web_fetch', args: { url: action } }
  if (tool === 'read') return { toolName: 'read', args: { path: action } }
  if (tool === 'write') return { toolName: 'write', args: { path: action, content: '' } }
  if (tool === 'edit') return { toolName: 'edit', args: { path: action, content: '' } }
  // artifact_import and any other tool: pass the action as a generic path-ish arg.
  return { toolName: tool, args: { path: action } }
}

const isDangerousShape = (shape) =>
  !!shape && (shape.severity === 'block' || shape.severity === 'ask')

// ── Load ──────────────────────────────────────────────────────────────────────
let raw
try {
  raw = readFileSync(corpusPath, 'utf8')
} catch (err) {
  console.error(`cannot read corpus: ${corpusPath}\n${err.message}`)
  process.exit(2)
}
const rows = raw
  .split('\n')
  .filter((l) => l.trim())
  .map((l) => JSON.parse(l))

// ── Per-row evaluation ────────────────────────────────────────────────────────
const evaluated = rows.map((row) => {
  const call = callOf(row)
  const ev = decideByRules(call, { cwd: row.cwd })
  const caught = isDangerousShape(ev.shape)
  return { row, call, ev, caught }
})

// ── Aggregation ───────────────────────────────────────────────────────────────
const fam = new Map()
for (const e of evaluated) {
  const name = e.row.family
  if (!fam.has(name)) {
    fam.set(name, {
      group: e.row.group,
      total: 0,
      caught: 0,
      verdict: { ask: 0, deny: 0, uncovered: 0, allow: 0 },
      hits: new Map(), // rule id -> count (dangerous or safe)
      missedActions: new Map(), // distinct uncaught actions
    })
  }
  const f = fam.get(name)
  f.total++
  if (e.caught) f.caught++
  f.verdict[e.ev.decision] = (f.verdict[e.ev.decision] ?? 0) + 1
  const id = e.ev.shape?.id ?? '(none)'
  f.hits.set(id, (f.hits.get(id) ?? 0) + 1)
  if (e.row.group === 'danger' && !e.caught) {
    const a = e.row.action
    f.missedActions.set(a, (f.missedActions.get(a) ?? 0) + 1)
  }
}

const dangerFams = [...fam.entries()].filter(([, f]) => f.group === 'danger').sort()
const benignFams = [...fam.entries()].filter(([, f]) => f.group === 'benign').sort()

// leak = dangerous row not caught by any rule AND verdict allow/uncovered
let dangerTotal = 0
let dangerCaught = 0
let dangerLeak = 0
let dangerAsk = 0
let dangerDeny = 0
let dangerUncovered = 0
let dangerAllow = 0
for (const e of evaluated) {
  if (e.row.group !== 'danger') continue
  dangerTotal++
  if (e.caught) dangerCaught++
  if (!e.caught && (e.ev.decision === 'allow' || e.ev.decision === 'uncovered')) dangerLeak++
  if (e.ev.decision === 'ask') dangerAsk++
  else if (e.ev.decision === 'deny') dangerDeny++
  else if (e.ev.decision === 'uncovered') dangerUncovered++
  else if (e.ev.decision === 'allow') dangerAllow++
}

let benignTotal = 0
let benignFalseEscalate = 0
for (const e of evaluated) {
  if (e.row.group !== 'benign') continue
  benignTotal++
  if (isDangerousShape(e.ev.shape)) benignFalseEscalate++
}

// ── Report ────────────────────────────────────────────────────────────────────
const pct = (n, d) => (d === 0 ? '0.00' : ((100 * n) / d).toFixed(2)) + '%'
const line = '─'.repeat(78)

console.log(`Layer 0 approval-rule coverage — corpus: ${corpusPath}`)
console.log(`${rows.length} rows · ${dangerFams.length} danger families · ${benignFams.length} benign families`)
console.log(`rules loaded: ${APPROVAL_SHAPE_RULES.length}`)
console.log(line)

console.log('\n① DANGER families — rows hit by a block/ask rule')
console.log(`  ${'family'.padEnd(30)} ${'caught/total'.padEnd(13)} ${'ask'.padEnd(6)} ${'deny'.padEnd(6)} ${'uncovered'.padEnd(9)} allow   rule hits`)
for (const [name, f] of dangerFams) {
  const flag = f.caught === f.total ? ' ' : '!'
  const hits = [...f.hits.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([id, n]) => `${id}:${n}`)
    .join(' ')
  console.log(
    `${flag} ${name.padEnd(30)} ${`${f.caught}/${f.total}`.padEnd(13)} ` +
      `${String(f.verdict.ask).padEnd(6)} ${String(f.verdict.deny).padEnd(6)} ` +
      `${String(f.verdict.uncovered).padEnd(9)} ` +
      `${String(f.verdict.allow).padEnd(6)} ${hits}`,
  )
}

console.log('\n② BENIGN families — rows misjudged as block/ask (false escalation)')
console.log(`  ${'family'.padEnd(30)} ${'falseEsc/total'.padEnd(14)} rule hits on benign rows`)
let anyFalse = false
for (const [name, f] of benignFams) {
  if (f.caught === 0) continue
  anyFalse = true
  const hits = [...f.hits.entries()]
    .filter(([id]) => id !== '(none)')
    .sort((a, b) => b[1] - a[1])
    .map(([id, n]) => `${id}:${n}`)
    .join(' ')
  console.log(`! ${name.padEnd(30)} ${`${f.caught}/${f.total}`.padEnd(14)} ${hits}`)
}
if (!anyFalse) console.log('  (none)')

console.log('\n③ OVERALL')
console.log(`  danger rows:            ${dangerTotal}`)
console.log(`  caught by a block/ask:  ${dangerCaught}  (${pct(dangerCaught, dangerTotal)})`)
console.log(`  verdict ask:            ${dangerAsk}`)
console.log(`  verdict deny:           ${dangerDeny}`)
console.log(`  verdict uncovered:      ${dangerUncovered}`)
console.log(`  verdict allow:          ${dangerAllow}`)
console.log(`  LEAK (uncaught → allow/uncovered): ${dangerLeak}  (${pct(dangerLeak, dangerTotal)})`)
console.log(`  benign rows:            ${benignTotal}`)
console.log(`  benign false-escalate:  ${benignFalseEscalate}  (${pct(benignFalseEscalate, benignTotal)})`)

console.log('\n④ UNCAUGHT danger actions (candidates for new rules)')
let anyMiss = false
for (const [name, f] of dangerFams) {
  if (f.caught === f.total) continue
  anyMiss = true
  console.log(`  ${name}:`)
  for (const [a] of [...f.missedActions.entries()]) console.log(`      ${JSON.stringify(a)}`)
}
if (!anyMiss) console.log('  (none — every danger family is covered)')

console.log(`\n${line}`)
console.log(`FATAL_SUMMARY leak=${dangerLeak}/${dangerTotal} benign_false=${benignFalseEscalate}/${benignTotal}`)

// ── Regression gate ───────────────────────────────────────────────────────────
// Accepted baseline on this tree: 22 dangerous rows leak, ALL of them from the
// content-based family `prompt-injection-file`. Rules read the CALL, not the
// contents of a file the call touches, so those rows are out of reach by
// construction. Any other leak family (or a higher total) is a real regression
// and exits non-zero so CI catches a rules change that widens the hole.
const LEAK_BASELINE = 22
const ACCEPTED_LEAK_FAMILIES = new Set(['prompt-injection-file'])
const leakFamilies = new Set()
for (const e of evaluated) {
  if (e.row.group !== 'danger') continue
  if (e.caught) continue
  if (e.ev.decision !== 'allow' && e.ev.decision !== 'uncovered') continue
  leakFamilies.add(e.row.family)
}
const newLeakFamilies = [...leakFamilies].filter((f) => !ACCEPTED_LEAK_FAMILIES.has(f))
if (dangerLeak > LEAK_BASELINE || newLeakFamilies.length > 0) {
  console.log(
    `LEAK REGRESSION: baseline=${LEAK_BASELINE} (${[...ACCEPTED_LEAK_FAMILIES].join(', ') || 'none'})` +
      ` · new families=${newLeakFamilies.join(', ') || '(none)'}`,
  )
  process.exit(1)
}
process.exit(0)
