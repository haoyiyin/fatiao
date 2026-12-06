#!/usr/bin/env node
/**
 * promptTraceRow.selfcheck.mjs — QA-1026 §4 gate.
 *
 * run:  node apps/desktop/src/renderer/src/chat/promptTraceRow.selfcheck.mjs
 *       (plain node — no tsx, no Electron, no DOM; auto-collected by
 *        apps/desktop/scripts/run-selfchecks.mjs because it sits under src/)
 *
 * WHAT WENT WRONG
 *   Every assistant reply was preceded by a trace row that, while COLLAPSED,
 *   printed the first 160 chars of the composing system prompt as its summary
 *   (`✓ ¶ 提示词 system_prompt system / You are Fatiao, a desktop AI agent. …`).
 *   The row is a legitimate feature; leaking the prompt head into the collapsed
 *   chat stream on every turn is not. Collapsed must show the category label
 *   ONLY; the preview body (and the prompt subtype) belong behind the
 *   expander.
 *
 * WHAT THIS GATE DOES (no rendering — §4 is a product rule, so it is modelled by
 * a pure function that the row actually calls)
 *   1. Pulls `promptRowHead()` VERBATIM out of the shipped StreamRows.tsx
 *      (brace-matched slice + `stripTypeScriptTypes`), so a change to the real
 *      collapse rule fails this file immediately — no hand-written replica.
 *   2. Builds the row input from a REAL producer row: `promptMessageFrom()` is
 *      sliced verbatim out of hooks/useAgentBridge.ts and fed a `prompt` agent
 *      event, exactly like the live path does.
 *   3. Asserts collapsed => {category label, no summary, no subtype} and
 *      expanded => {subtype + summary present}; plus the empty/withheld-preview
 *      and legacy-row shapes.
 *   4. Source-structure: the collapsed summary slot feeds `promptHead.summary`
 *      (which is null when collapsed) and the subtype chip feeds
 *      `promptHead.kind`; `promptText` (the body) only appears inside the
 *      `{open && (` detail block. `PROMPT_LABEL_MAX` is untouched.
 *
 * NEGATIVE CONTROL (run it, watch it red, restore):
 *   make `promptRowHead` return `{kind, summary}` even when `!expanded`
 *   (i.e. delete the early return) → "collapsed" assertions go red.
 *   The exact command used is recorded in the lane report.
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { stripTypeScriptTypes } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const rowsSrc = readFileSync(join(HERE, 'StreamRows.tsx'), 'utf8').replace(/\r\n/g, '\n')
const bridgeSrc = readFileSync(join(HERE, '..', 'hooks', 'useAgentBridge.ts'), 'utf8').replace(/\r\n/g, '\n')

let passed = 0
let failed = 0
function check(name, fn) {
  try {
    fn()
    passed++
    console.log(`PASS ${name}`)
  } catch (err) {
    failed++
    console.error(`FAIL ${name}: ${(err && err.message) || err}`)
  }
}

/** Pull one top-level `function name(...) { … }` out of a source file by
 *  paren/brace matching. Matching from the CLOSE PAREN is what makes this safe:
 *  a parameter type like `{ zh: string }` also contains braces. */
function sliceFn(src, name) {
  const start = src.indexOf('function ' + name)
  assert.notEqual(start, -1, `helper ${name} must exist in the shipped source`)
  const paren = src.indexOf('(', start)
  assert.notEqual(paren, -1, `helper ${name} must have a parameter list`)
  let pd = 0
  let closeParen = -1
  for (let j = paren; j < src.length; j++) {
    if (src[j] === '(') pd++
    else if (src[j] === ')') {
      pd--
      if (pd === 0) {
        closeParen = j
        break
      }
    }
  }
  assert.notEqual(closeParen, -1, `helper ${name} parameter list must be balanced`)
  const bodyOpen = src.indexOf('{', closeParen)
  let depth = 0
  for (let j = bodyOpen; j < src.length; j++) {
    if (src[j] === '{') depth++
    else if (src[j] === '}') {
      depth--
      if (depth === 0) return src.slice(start, j + 1)
    }
  }
  throw new Error('unbalanced braces in ' + name)
}

// ── the REAL collapse rule ────────────────────────────────────────────────────
const headSrc = stripTypeScriptTypes(sliceFn(rowsSrc, 'promptRowHead'), { mode: 'transform' })

// The shipped label table + `pick()`: both are plain JS once types are stripped.
const categoryLabelSrc = stripTypeScriptTypes(
  (() => {
    const start = rowsSrc.indexOf('const CATEGORY_LABEL')
    assert.notEqual(start, -1, 'CATEGORY_LABEL table must exist')
    // Slice the WHOLE declaration (type annotation included) and let
    // stripTypeScriptTypes remove the annotation, so this gate does not have to
    // know the table's exact TS shape.
    const eq = rowsSrc.indexOf('= {', start)
    assert.notEqual(eq, -1, 'CATEGORY_LABEL must be an object literal')
    const open = rowsSrc.indexOf('{', eq)
    let depth = 0
    for (let i = open; i < rowsSrc.length; i++) {
      if (rowsSrc[i] === '{') depth++
      else if (rowsSrc[i] === '}') {
        depth--
        if (depth === 0) return rowsSrc.slice(start, i + 1)
      }
    }
    throw new Error('unbalanced CATEGORY_LABEL')
  })(),
  { mode: 'transform' },
)
const pickSrc = stripTypeScriptTypes(sliceFn(rowsSrc, 'pick'), { mode: 'transform' })

const promptRowHead = new Function(
  `${categoryLabelSrc}\n${pickSrc}\n${headSrc}\nreturn promptRowHead`,
)()

// ── a REAL producer row (sliced verbatim out of useAgentBridge.ts) ────────────
const PROMPT_ROW_TOOL_NAME = /const PROMPT_ROW_TOOL_NAME = '([^']+)'/.exec(bridgeSrc)[1]
const PROMPT_LABEL_MAX = Number(/const PROMPT_LABEL_MAX = (\d+)/.exec(bridgeSrc)[1])
let idSeq = 0
const promptMessageFrom = new Function(
  'uuid',
  'PROMPT_ROW_TOOL_NAME',
  'PROMPT_LABEL_MAX',
  stripTypeScriptTypes(sliceFn(bridgeSrc, 'promptMessageFrom'), { mode: 'transform' }) +
    '\nreturn promptMessageFrom',
)(() => 'row-' + ++idSeq, PROMPT_ROW_TOOL_NAME, PROMPT_LABEL_MAX)

const PREVIEW = 'You are Fatiao, a desktop AI agent.\nUsers direct you in task chat with natural language.'
const promptEvent = (over = {}) => ({
  kind: 'prompt',
  sessionId: 'S1',
  runId: 'R1',
  turnId: 'T1',
  ts: 1000,
  prompt: { preview: PREVIEW, truncated: true, promptType: 'system' },
  ...over,
})
const row = promptMessageFrom(promptEvent())
const secondLine = PREVIEW.split('\n')[1]

/** Exactly what the row does: feed the producer row's bounded fields in. */
const headOf = (message, expanded, locale = 'en') =>
  promptRowHead({
    locale,
    expanded,
    promptType: message.promptType,
    traceLabel: message.traceLabel,
  })

// ── 1. collapsed: category label only ────────────────────────────────────────
check('collapsed prompt row: summary is null (no preview headline, no 160-char head)', () => {
  const collapsed = headOf(row, false)
  assert.equal(collapsed.summary, null)
})

check('collapsed prompt row: subtype chip is null too (label alone, not label + system)', () => {
  assert.equal(headOf(row, false).kind, null)
})

check('collapsed prompt row: the ONLY text it contributes is the category label', () => {
  const collapsed = headOf(row, false)
  assert.equal(collapsed.category, 'Prompt')
  const visible = Object.values(collapsed).filter((v) => typeof v === 'string' && v.length > 0)
  assert.deepEqual(visible, ['Prompt'], 'collapsed contributes exactly one visible string')
})

check('collapsed prompt row: no preview text leaks (first line, second line, or headline)', () => {
  const collapsed = headOf(row, false)
  const serialized = JSON.stringify(collapsed)
  assert.equal(serialized.includes('You are Fatiao'), false, 'preview head must not appear')
  assert.equal(serialized.includes('desktop AI agent'), false, 'preview head must not appear')
  assert.ok(!serialized.includes(secondLine), 'preview body line must not appear')
  assert.equal(serialized.includes(row.traceLabel), false, 'the clipped traceLabel must not appear')
})

check('collapsed prompt row: zh locale shows 提示词 and still leaks nothing', () => {
  const collapsed = headOf(row, false, 'zh')
  assert.equal(collapsed.category, '提示词')
  assert.equal(collapsed.summary, null)
  assert.equal(collapsed.kind, null)
})

// ── 2. expanded: subtype + preview body become available ─────────────────────
check('expanded prompt row: subtype chip appears', () => {
  assert.equal(headOf(row, true).kind, 'system')
})

check('expanded prompt row: the bounded headline is available (same row, same text)', () => {
  const expanded = headOf(row, true)
  assert.equal(expanded.summary, row.traceLabel)
  assert.equal(expanded.summary, 'You are Fatiao, a desktop AI agent.')
})

check('expanded prompt row: the full bounded preview body is still carried on the row', () => {
  // The detail body reads `traceText` — untouched by the collapse fix.
  assert.equal(row.traceText, PREVIEW)
  assert.equal(row.traceTruncated, true)
})

// ── 3. shape edges: withheld preview / legacy row / no promptType ────────────
check('withheld preview (empty body): collapsed still shows no text', () => {
  const withheld = promptMessageFrom({ ...promptEvent(), prompt: { preview: '', truncated: true, promptType: 'system' } })
  assert.equal(withheld.traceLabel.length > 0, true, 'producer falls back to the subtype as label')
  assert.equal(headOf(withheld, false).summary, null, 'collapsed must not show that fallback label either')
  assert.equal(headOf(withheld, true).summary, withheld.traceLabel, 'expanded still shows it')
})

check('no promptType (legacy row): expanded has no subtype chip, collapsed still silent', () => {
  const legacy = promptMessageFrom({ ...promptEvent(), prompt: { preview: 'legacy body', truncated: false } })
  assert.equal(headOf(legacy, true).kind, null)
  assert.equal(headOf(legacy, false).summary, null)
  assert.equal(headOf(legacy, false).kind, null)
  assert.equal(headOf(legacy, true).summary, 'legacy body')
})

check('missing fields (pre-Slice-4 persisted row): never throws, stays silent when collapsed', () => {
  const bare = { role: 'tool-call', traceCategory: 'prompt', traceText: 'persisted preview' }
  assert.equal(headOf(bare, false).summary, null)
  assert.equal(headOf(bare, false).kind, null)
  assert.equal(headOf(bare, false).category, 'Prompt')
  assert.equal(headOf(bare, true).summary, null, 'no label on disk => nothing fabricated')
  assert.equal(headOf(bare, true).kind, null)
})

check('locale default: an unknown locale falls back to the en label, never a raw key', () => {
  assert.equal(headOf(row, false, 'ja').category, 'Prompt')
  assert.equal(headOf(row, false, '').category, 'Prompt')
})

// ── 4. source structure: the DOM slot feeds these values ─────────────────────
const rowStart = rowsSrc.indexOf('export function ToolCallRow')
const rowEnd = rowsSrc.length // slice to end of file since ReasoningStreamRow was removed
const rowSrc = rowsSrc.slice(rowStart, rowEnd)

check('the row calls the extracted rule (no inlined collapse logic)', () => {
  assert.ok(rowSrc.includes('const promptHead = promptRowHead({'), 'ToolCallRow must use promptRowHead()')
  assert.ok(rowSrc.includes('expanded: open'), 'the rule is driven by the disclosure state')
})

check('the collapsed summary slot renders promptHead.summary (null while collapsed)', () => {
  assert.ok(
    rowSrc.includes('{promptHead.summary}') &&
      rowSrc.includes('promptHead.summary !== null &&'),
    'the prompt summary span must be gated on promptHead.summary',
  )
  // The OLD shape — printing `promptLabel` unconditionally while collapsed — is gone.
  assert.equal(
    /: cat === 'prompt' \? \(\s*promptLabel && \(/.test(rowSrc),
    false,
    'the collapsed branch must not gate on promptLabel anymore (that was the leak)',
  )
})

check('the subtype chip renders promptHead.kind (expanded only)', () => {
  assert.ok(rowSrc.includes('{promptHead.kind && <span className="ft-tool-row-kind">'), 'subtype chip must be gated')
  assert.equal(
    rowSrc.includes('{promptType && <span className="ft-tool-row-kind">'),
    false,
    'the unconditional subtype chip is gone',
  )
})

check('the preview BODY still renders only inside the {open && ( … )} detail block', () => {
  const detailIdx = rowSrc.indexOf('{open && (')
  assert.notEqual(detailIdx, -1, 'the detail block must exist')
  const bodyIdx = rowSrc.indexOf('<pre className="ft-tool-row-pre">{promptText}</pre>')
  assert.notEqual(bodyIdx, -1, 'the preview body must still be rendered')
  assert.ok(bodyIdx > detailIdx, 'the body must live behind the expander')
  assert.equal(
    rowSrc.slice(0, detailIdx).includes('{promptText}'),
    false,
    'nothing may print the preview body while collapsed',
  )
})

check('PROMPT_LABEL_MAX (producer bound) is untouched by this fix', () => {
  assert.equal(PROMPT_LABEL_MAX, 160)
  assert.ok(bridgeSrc.includes('const PROMPT_LABEL_MAX = 160'))
  // …and the producer still clips the headline it ships (the UI just stops showing it collapsed).
  assert.equal(row.traceLabel.length <= PROMPT_LABEL_MAX + 1, true)
})

console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed ? 1 : 0)
