#!/usr/bin/env node
// proactive/docsContract.selfcheck.mjs — the pack's README must not drift from
// the pack's real contract (#224). Four files make one promise; this gate
// compares them in both directions so no single file can quietly win:
//
//   options.json  ←→  PLUGIN.md settings table   (key set + Default cell)
//   backend.js    →   PLUGIN.md                  (every VERDICTS value is named)
//   options.json  →   backend.js                 (every option key is read)
//   tools.json    ←→  backend.js                 (every tool is registered)
//
// run (repo root): node apps/desktop/resources/plugins/proactive/docsContract.selfcheck.mjs
//
// Why this gate exists: PLUGIN.md is shipped user-facing copy AND the pack's
// operator manual. It already grew two dead rows (`watchSessions` /
// `watchArtifacts`, removed from the product in QA-1028 #3b) and a verdict list
// that lost values whenever the backend gained one. Both failure modes are
// invisible to the compiler and to every other gate in this directory: the
// settings page still renders, the backend still runs, only the documentation
// lies. So the assertions here are deliberately mechanical and printed — the
// gate echoes the key list it compared, so a parent can mutate one key and watch
// a NAMED assertion go red instead of trusting a green tick.
//
// Plain node (no tsx/electron, no deps). Read-only: no temp dirs, no writes.

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const PLUGIN_MD = join(HERE, 'PLUGIN.md')
const OPTIONS = join(HERE, 'options.json')
const TOOLS = join(HERE, 'tools.json')
const PLUGIN_JSON = join(HERE, 'plugin.json')
const BACKEND = join(HERE, 'backend.js')

let passed = 0
let failed = 0
const fails = []

function check(name, fn) {
  try {
    fn()
    passed++
  } catch (e) {
    failed++
    fails.push(`${name}: ${e instanceof Error ? e.message : String(e)}`)
  }
}

const readText = (p) => readFileSync(p, 'utf-8')
const readJson = (p) => JSON.parse(readText(p))

// ── parse the doc's settings table ───────────────────────────────────────────

/**
 * The `| 键 Key | 类型 Type | 默认 Default | 作用 Effect |` table under
 * "### 设置页 Settings page". Returns `[{key, typeCell, defaultCell}, …]` or
 * null when the table is gone (a red of its own, never a silent pass).
 */
export function parseSettingsTable(md) {
  const lines = md.split('\n')
  const start = lines.findIndex((line) => /^\|\s*键 Key\s*\|/.test(line.trim()))
  if (start < 0) return null
  const rows = []
  for (let i = start + 1; i < lines.length; i += 1) {
    const line = lines[i].trim()
    if (!line.startsWith('|')) break
    if (/^\|[\s:|-]+\|$/.test(line)) continue // markdown separator row
    const cells = line
      .replace(/^\|/, '')
      .replace(/\|$/, '')
      .split('|')
      .map((cell) => cell.trim())
    if (cells.length < 4) continue
    rows.push({ key: cells[0], typeCell: cells[1], defaultCell: cells[2], effectCell: cells[3] })
  }
  return rows
}

/** `session:<id>` style key column → bare key (`watchSessions`). */
function bareKey(cell) {
  return cell.replace(/`/g, '').trim()
}

/**
 * The `| 分组 Kind | 含义 Meaning |` table under "### 提案 Proposals" (#228).
 * Returns the kind names in document order, or null when the table is gone (a
 * red of its own, never a silent pass — see check ②b).
 *
 * #228: the old `| 动作 Action |` table listed a closed ACTION vocabulary that no
 * longer exists. The table stays, its subject moved: `kind` is the one closed
 * list left, and the doc must name every member of it.
 */
export function parseProposalKindTable(md) {
  const lines = md.split('\n')
  const start = lines.findIndex((line) => /^\|\s*分组 Kind\s*\|/.test(line.trim()))
  if (start < 0) return null
  const rows = []
  for (let i = start + 1; i < lines.length; i += 1) {
    const line = lines[i].trim()
    if (!line.startsWith('|')) break
    if (/^\|[\s:|-]+\|$/.test(line)) continue // markdown separator row
    const cells = line
      .replace(/^\|/, '')
      .replace(/\|$/, '')
      .split('|')
      .map((cell) => cell.trim())
    if (cells.length < 2) continue
    rows.push(bareKey(cells[0]))
  }
  return rows
}

/**
 * The Default cell as the option's own `default` value: tolerates backticks and
 * the doc's habit of annotating a default (`"60"（分钟 minutes）`), so the first
 * code span wins and its quotes are peeled off. A bare cell is used verbatim.
 */
export function parseDefaultCell(cell) {
  const span = cell.match(/`([^`]*)`/)
  let value = span ? span[1] : cell
  value = value.replace(/`/g, '').trim()
  if (value.length >= 2 && ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'")))) {
    value = value.slice(1, -1)
  }
  return value
}

/** `export const VERDICTS = ['a', 'b']` → `['a','b']`, or null when absent. */
export function parseVerdicts(src) {
  const block = /export const VERDICTS = \[([\s\S]*?)\n\]/.exec(src)
  if (!block) return null
  const values = []
  for (const m of block[1].matchAll(/'([^']+)'/g)) values.push(m[1])
  return values
}

/**
 * `export const PROPOSAL_KINDS = ['a', 'b']` → `['a','b']`, or null when absent
 * (#228). DERIVED from backend.js on purpose: the doc gate must never hold its
 * own copy of the vocabulary, or a fourth kind could be added to the backend
 * while the gate happily keeps comparing the stale list.
 *
 * #228 replaced the closed ACTION list (`PROPOSAL_ACTIONS`, deleted — `action`
 * is free text the judge writes) with this closed GROUPING list. Same parse, new
 * subject: the guarantee this gate makes is unchanged ("the one closed list the
 * backend exports is exactly the one the docs name"), only its noun moved.
 */
export function parseProposalKinds(src) {
  const block = /export const PROPOSAL_KINDS = \[([\s\S]*?)\n\]/.exec(src)
  if (!block) return null
  const values = []
  // Strip `// …` comments first: an apostrophe inside a comment must not be read
  // as a quoted value, or a fourth kind could slip past this gate behind a
  // misleading parse.
  for (const line of block[1].split('\n')) {
    const code = line.replace(/\/\/.*$/, '')
    for (const m of code.matchAll(/'([^']+)'/g)) values.push(m[1])
  }
  return values
}

/** Every `bridge.registerTool('<name>'` / `registerTool('<name>'` literal. */
export function parseRegisteredTools(src) {
  const names = []
  for (const m of src.matchAll(/registerTool\(\s*'([^']+)'/g)) names.push(m[1])
  return names
}

// ── the four files ───────────────────────────────────────────────────────────

const md = readText(PLUGIN_MD)
const options = readJson(OPTIONS).options ?? []
const tools = readJson(TOOLS).tools ?? []
const manifest = readJson(PLUGIN_JSON)
const backendSrc = readText(BACKEND)

const table = parseSettingsTable(md)
const optionKeys = options.map((o) => o.key)
const optionByKey = new Map(options.map((o) => [o.key, o]))
const docKeys = table ? table.map((row) => bareKey(row.key)) : []
const verdicts = parseVerdicts(backendSrc)
const proposalKinds = parseProposalKinds(backendSrc)
const registeredTools = parseRegisteredTools(backendSrc)
const declaredTools = tools.map((t) => t.name)

// Falsifiability: echo what was compared. A parent mutating one key must be able
// to see WHICH list moved, not just that something went red.
console.log(`settings table keys : ${JSON.stringify(docKeys)}`)
console.log(`options.json keys   : ${JSON.stringify(optionKeys)}`)
console.log(`tools.json tools    : ${JSON.stringify(declaredTools)}`)
console.log(`backend.js tools    : ${JSON.stringify(registeredTools)}`)
console.log(`VERDICTS            : ${verdicts === null ? '(not exported yet)' : JSON.stringify(verdicts)}`)
console.log(`PROPOSAL_KINDS      : ${proposalKinds === null ? '(not exported yet)' : JSON.stringify(proposalKinds)}`)

// ── 1. settings table ↔ options.json (key set, both directions) ──────────────

check('① PLUGIN.md settings table exists with a key column', () => {
  assert.ok(table !== null, 'PLUGIN.md has no `| 键 Key | 类型 Type | 默认 Default | 作用 Effect |` settings table')
  assert.ok(table.length >= 3, `settings table documents only ${table.length} row(s)`)
})

check('① settings table key column = options.json key set (a documented key that is not an option is RED)', () => {
  const extra = docKeys.filter((key) => !optionByKey.has(key))
  assert.deepEqual(
    extra,
    [],
    `PLUGIN.md documents ${JSON.stringify(extra)} but options.json has no such option (dead row — shipped but not real)`,
  )
})

check('① settings table key column = options.json key set (an option that is not documented is RED)', () => {
  const missing = optionKeys.filter((key) => !docKeys.includes(key))
  assert.deepEqual(
    missing,
    [],
    `options.json ships ${JSON.stringify(missing)} but PLUGIN.md never documents it (an option nobody can find)`,
  )
})

check('① settings table key column has no duplicate rows', () => {
  const dupes = docKeys.filter((key, i) => docKeys.indexOf(key) !== i)
  assert.deepEqual(dupes, [], `PLUGIN.md documents ${JSON.stringify(dupes)} more than once`)
})

check('① every documented row states the option\'s own default (string-compared)', () => {
  for (const row of table ?? []) {
    const key = bareKey(row.key)
    const option = optionByKey.get(key)
    assert.ok(option, `row "${key}" has no options.json entry`)
    const documented = parseDefaultCell(row.defaultCell)
    const expected = String(option.default ?? '')
    assert.equal(documented, expected, `PLUGIN.md says ${key}'s default is ${JSON.stringify(documented)}, options.json says ${JSON.stringify(expected)}`)
  }
})

check('① every documented row states a type that matches the option', () => {
  for (const row of table ?? []) {
    const key = bareKey(row.key)
    const option = optionByKey.get(key)
    if (!option) continue // the key-set checks above already reported it
    assert.ok(
      row.typeCell.includes(option.type),
      `PLUGIN.md says ${key} is ${JSON.stringify(row.typeCell)}, options.json says type ${JSON.stringify(option.type)}`,
    )
    if (option.type === 'select') {
      for (const choice of option.choices ?? []) {
        assert.ok(row.typeCell.includes(choice), `PLUGIN.md does not name ${key}'s choice "${choice}": ${row.typeCell}`)
      }
    }
  }
})

// ── 2. every VERDICTS value is named in PLUGIN.md ────────────────────────────

check('② backend.js exports VERDICTS (the vocabulary the doc must name)', () => {
  assert.ok(verdicts !== null, 'backend.js does not export `VERDICTS` — the doc has nothing to be pinned against')
  assert.ok(verdicts.length > 0, 'VERDICTS is empty')
})

check('② every VERDICTS value is named in PLUGIN.md', () => {
  assert.ok(verdicts !== null, 'VERDICTS missing from backend.js')
  const unnamed = verdicts.filter((v) => !md.includes(v))
  assert.deepEqual(unnamed, [], `PLUGIN.md never names the verdict(s) ${JSON.stringify(unnamed)} — the verdict list drifted`)
})

check('② PLUGIN.md names no verdict-looking value outside VERDICTS', () => {
  assert.ok(verdicts !== null, 'VERDICTS missing from backend.js')
  // The doc's own verdict list is the bullet block of `- \`name\` — …` lines.
  const listed = [...md.matchAll(/^- `([a-z][a-z-]+)` — /gm)].map((m) => m[1])
  assert.ok(listed.length > 0, 'PLUGIN.md has no `- `verdict` — …` list')
  const invented = listed.filter((v) => !verdicts.includes(v))
  assert.deepEqual(invented, [], `PLUGIN.md documents verdict(s) ${JSON.stringify(invented)} that VERDICTS does not contain`)
  const missing = verdicts.filter((v) => !listed.includes(v))
  assert.deepEqual(missing, [], `PLUGIN.md's verdict list omits ${JSON.stringify(missing)}`)
})

// ── 2b. #228: every PROPOSAL_KINDS value is named in PLUGIN.md (derived) ─────
//
// The list is DERIVED from `backend.js`'s export, never re-typed here: adding a
// kind to the backend therefore reds these checks until the doc names it (and the
// doc's own table may not invent one either). `action` is FREE TEXT since #228,
// so there is deliberately nothing to compare it against — that is the point of
// the open vocabulary, and the doc says so instead of pinning a phantom list.

check('②b backend.js exports PROPOSAL_KINDS (the one closed list the doc must name)', () => {
  assert.ok(proposalKinds !== null, 'backend.js does not export `PROPOSAL_KINDS` — the proposal docs have nothing to be pinned against')
  assert.ok(proposalKinds.length > 0, 'PROPOSAL_KINDS is empty')
  assert.equal(new Set(proposalKinds).size, proposalKinds.length, `PROPOSAL_KINDS has duplicates: ${JSON.stringify(proposalKinds)}`)
  // The old closed ACTION list must be GONE, not merely unused: a second list
  // still exported would be a second vocabulary the docs could drift against.
  assert.ok(!/export const PROPOSAL_ACTIONS\s*=/.test(backendSrc), 'backend.js still exports PROPOSAL_ACTIONS — #228 deleted the closed action list')
})

check('②b every PROPOSAL_KINDS value is named in PLUGIN.md', () => {
  assert.ok(proposalKinds !== null, 'PROPOSAL_KINDS missing from backend.js')
  const unnamed = proposalKinds.filter((a) => !md.includes(a))
  assert.deepEqual(unnamed, [], `PLUGIN.md never names the proposal kind(s) ${JSON.stringify(unnamed)} — the vocabulary drifted`)
})

check('②b PLUGIN.md proposal-kind table = PROPOSAL_KINDS (both directions)', () => {
  assert.ok(proposalKinds !== null, 'PROPOSAL_KINDS missing from backend.js')
  const documented = parseProposalKindTable(md)
  assert.ok(documented !== null, 'PLUGIN.md has no `| 分组 Kind | 含义 Meaning |` proposal-kind table — a closed list nobody documents')
  const invented = documented.filter((a) => !proposalKinds.includes(a))
  assert.deepEqual(invented, [], `PLUGIN.md documents proposal kind(s) ${JSON.stringify(invented)} that PROPOSAL_KINDS does not contain`)
  const missing = proposalKinds.filter((a) => !documented.includes(a))
  assert.deepEqual(missing, [], `PLUGIN.md's proposal-kind table omits ${JSON.stringify(missing)} — a new PROPOSAL_KINDS value must be documented`)
})

check('②b PLUGIN.md says the action is FREE TEXT and the kind is GROUPING only', () => {
  // The one sentence that keeps a future author from re-closing the vocabulary:
  // the docs must state the open/closed split in so many words.
  assert.ok(/free[- ]text/i.test(md), 'PLUGIN.md must say a proposal\'s `action` is free text')
  assert.ok(/grouping/i.test(md), 'PLUGIN.md must say `kind` is a grouping label (and not a permission)')
  assert.ok(md.includes('proposals.jsonl'), 'PLUGIN.md must document the proposals.jsonl file')
  assert.ok(/never a path/i.test(md), 'PLUGIN.md must say why a proposal target is never a path')
  assert.ok(md.includes('mode:observe'), 'PLUGIN.md must document the only grant value this wave writes')
  // #228's user decisions, stated as product copy rather than inferred: `auto`
  // acts, `observe` records and does not, and a stale intent is refused.
  assert.ok(/auto/i.test(md) && /acts?\b/i.test(md), 'PLUGIN.md must say auto mode ACTS')
  assert.ok(/stale/i.test(md), 'PLUGIN.md must name the `stale` refusal')
})

check('②c buildGoal carries the three #228 invariants (the pack acts, and SILENT means no action)', () => {
  // These are the byte-stable sentences the spec pins. Asserting them HERE as
  // well as in backend.selfcheck.mjs is deliberate: that gate owns behaviour,
  // this one owns the promise the docs are allowed to make about it, and a
  // rewrite that quietly drops "an action without a message is half a beat"
  // would otherwise pass every other gate.
  const goalSrc = /export function buildGoal\(([\s\S]*?)\n\}/.exec(backendSrc)
  assert.ok(goalSrc !== null, 'backend.js has no buildGoal — the goal contract cannot be pinned')
  const body = goalSrc[1]
  for (const [label, needle] of [
    ['the act-with-the-message rule', 'If and only if the delta is worth interrupting: write the 1-3 sentence message AND carry out the action above, using whatever tools fit.'],
    ['the open-tools clause', 'You are not limited to a fixed list - do what the action says.'],
    ['the SILENT-means-no-action rule', 'If you carry out the action you MUST also write the message. ${SILENT} means you did nothing at all: no message and no action.'],
    ['the no-substitution rule', 'If the action cannot be carried out safely or the target no longer matches what the block describes, do nothing and reply ${SILENT} - do not substitute a different action.'],
  ]) {
    assert.ok(body.includes(needle), `buildGoal lost ${label}`)
  }
  // The block itself is rendered by goalActionBlock and spliced in by buildGoal:
  // the header, the three keys and the fact that buildGoal actually uses it.
  assert.ok(body.includes('goalActionBlock('), 'buildGoal no longer renders the action block')
  const blockSrc = /export function goalActionBlock\(([\s\S]*?)\n\}/.exec(backendSrc)
  assert.ok(blockSrc !== null, 'backend.js has no goalActionBlock — the block shape cannot be pinned')
  assert.ok(blockSrc[1].includes('WHAT YOU MAY DO THIS RUN'), 'goalActionBlock lost the WHAT YOU MAY DO THIS RUN header')
  for (const key of [`action: `, `target: `, `why:    `]) {
    assert.ok(blockSrc[1].includes(key), `goalActionBlock lost the "${key.trim()}" line`)
  }
  // observe must NOT carry the block: the judge prompt is a different builder,
  // and it must not have grown it.
  const judgeSrc = /export function buildJudgePrompt\(([\s\S]*?)\n\}/.exec(backendSrc)
  assert.ok(judgeSrc !== null, 'backend.js has no buildJudgePrompt')
  assert.equal(/WHAT YOU MAY DO/.test(judgeSrc[1]), false, 'buildJudgePrompt gained the auto action block — observe executes nothing')
})


check('②b status tool copy names the proposal block (the status shape grew a key)', () => {
  const status = tools.find((t) => t.name === 'status')
  assert.ok(status, 'tools.json has no status tool')
  assert.ok(status.description.includes('proposals'), 'status description never mentions "proposals" — the status tool grew a key its own description hides')
})


for (const key of optionKeys) {
  check(`③ option "${key}" is read by backend.js (literal present in source)`, () => {
    assert.ok(backendSrc.includes(key), `backend.js never mentions "${key}" — decorative option`)
  })
}

// ── 4. tools.json ↔ backend.js registerTool (both directions) ────────────────

check('④ every tool declared in tools.json is registered by backend.js', () => {
  const missing = declaredTools.filter((name) => !registeredTools.includes(name))
  assert.deepEqual(
    missing,
    [],
    `tools.json declares ${JSON.stringify(missing)} but backend.js never calls registerTool('<name>') for it — the host would list a tool that cannot run`,
  )
})

check('④ every tool registered by backend.js is declared in tools.json', () => {
  const undeclared = registeredTools.filter((name) => !declaredTools.includes(name))
  assert.deepEqual(
    undeclared,
    [],
    `backend.js registers ${JSON.stringify(undeclared)} but tools.json never declares it — the host never exposes it`,
  )
})

check('④ registerTool is called exactly once per declared tool (no duplicate registration)', () => {
  const dupes = registeredTools.filter((name, i) => registeredTools.indexOf(name) !== i)
  assert.deepEqual(dupes, [], `backend.js registers ${JSON.stringify(dupes)} more than once`)
})

check('④ every declared tool carries a zh + en description (one language per sentence)', () => {
  for (const tool of tools) {
    const text = tool.description
    assert.equal(typeof text, 'string', `${tool.name} has no description`)
    assert.ok(/[\u4e00-\u9fff]/.test(text), `${tool.name} description has no Chinese half: ${JSON.stringify(text)}`)
    assert.ok(/[A-Za-z]{4}/.test(text), `${tool.name} description has no English half: ${JSON.stringify(text)}`)
    assert.ok(text.includes(' / '), `${tool.name} does not separate the two languages with " / " (the status entry's style)`)
  }
})

check('④ every declared parameter is a flat schema property with a zh + en description', () => {
  for (const tool of tools) {
    assert.equal(tool.kind, 'native', `${tool.name}: this pack ships native tools only (got ${JSON.stringify(tool.kind)})`)
    assert.equal(tool.seat, undefined, `${tool.name}: kind:'native' without seat:'agent' must stay flat; do not set a seat`)
    assert.equal(tool.parameters.type, 'object', `${tool.name}: parameters must be a JSON Schema object`)
    for (const [name, prop] of Object.entries(tool.parameters.properties ?? {})) {
      assert.ok(['string', 'number', 'integer', 'boolean'].includes(prop.type), `${tool.name}.${name}: type ${JSON.stringify(prop.type)} is not flat`)
      assert.equal(typeof prop.description, 'string', `${tool.name}.${name} has no description`)
      assert.ok(prop.description.trim().length > 0, `${tool.name}.${name} description is empty`)
      assert.ok(/[\u4e00-\u9fff]/.test(prop.description), `${tool.name}.${name} description has no Chinese half`)
      assert.ok(/[A-Za-z]{4}/.test(prop.description), `${tool.name}.${name} description has no English half`)
      assert.ok(prop.description.includes(' / '), `${tool.name}.${name} does not separate the two languages with " / "`)
    }
  }
})

check('④ status reports mode, muted, lastRunId and the full 12-value verdict vocabulary', () => {
  const status = tools.find((t) => t.name === 'status')
  assert.ok(status, 'tools.json has no status tool')
  for (const word of ['mode', 'muted', 'lastRunId']) {
    assert.ok(status.description.includes(word), `status description never mentions "${word}"`)
  }
  assert.ok(verdicts !== null, 'VERDICTS missing from backend.js')
  // #228: the count is part of the promise — the description has to name every
  // value, and the vocabulary now has 12 (`stale` joined).
  assert.equal(verdicts.length, 12, `VERDICTS has ${verdicts.length} values; the status copy is written for 12`)
  assert.ok(verdicts.includes('stale'), 'VERDICTS lost `stale`')
  const unnamed = verdicts.filter((v) => !status.description.includes(v))
  assert.deepEqual(unnamed, [], `status description never names the verdict(s) ${JSON.stringify(unnamed)}`)
})

check('④ the mute tool declares key / note / permanent, unmute declares key only', () => {
  const mute = tools.find((t) => t.name === 'mute')
  const unmute = tools.find((t) => t.name === 'unmute')
  assert.ok(mute, 'tools.json has no mute tool (§3c)')
  assert.ok(unmute, 'tools.json has no unmute tool (§3c)')
  assert.deepEqual(Object.keys(mute.parameters.properties).sort(), ['key', 'note', 'permanent'])
  assert.deepEqual(Object.keys(unmute.parameters.properties), ['key'])
  assert.equal(mute.parameters.properties.permanent.type, 'boolean')
})

// ── 5. the doc still says what the pack IS, and lists this gate ──────────────

check('⑤ PLUGIN.md and plugin.json agree on the version', () => {
  const fm = /^---\n([\s\S]*?)\n---/.exec(md)
  assert.ok(fm, 'PLUGIN.md front-matter block missing')
  const version = (fm[1].match(/^version:\s*(.*)$/m) || [])[1] || ''
  assert.equal(version.trim(), manifest.version, `PLUGIN.md says version ${version.trim()}, plugin.json says ${manifest.version}`)
})

check('⑤ PLUGIN.md gates block lists this gate', () => {
  assert.ok(
    md.includes('node apps/desktop/resources/plugins/proactive/docsContract.selfcheck.mjs'),
    'PLUGIN.md does not list docsContract.selfcheck.mjs in its gates block — the next author will not run it',
  )
})

// ── report ──────────────────────────────────────────────────────────────────

if (fails.length > 0) {
  console.error('\nFAILURES:')
  for (const line of fails) console.error(`  ✗ ${line}`)
}
console.log(`\n${passed} passed, ${failed} failed`)
process.exitCode = failed === 0 ? 0 : 1
