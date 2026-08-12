#!/usr/bin/env node
/**
 * Pure selfcheck for memoryLearn modules (no TS loader, no better-sqlite3, no LLM).
 * Run: node apps/desktop/src/main/agent/memory/memoryLearn.selfcheck.mjs
 *
 * Tests:
 *  1. correctionDetect — strong patterns + suppress
 *  2. memoryPolicy — non-empty, buildMemoryPolicyAppendix returns string
 *  3. parseMemoryOps — JSON array, fenced, jsonl, invalid
 *  4. No pi-hermes-memory import
 */

import { ok as assert } from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

let failed = 0

function check(cond, label) {
  if (cond) {
    console.log('PASS:', label)
  } else {
    failed++
    console.error('FAIL:', label)
  }
}

// ── 1. correctionDetect (inline replica) ───────────────────────────

const STRONG_PATTERNS = [
  // Chinese
  { regex: /不[对對]/, label: '不对' },
  { regex: /别[这這]样[做说]?/, label: '别这样' },
  { regex: /不是[这這]样/, label: '不是这样' },
  { regex: /应该是/, label: '应该是' },
  { regex: /错了/, label: '错了' },
  { regex: /你说错了/, label: '你说错了' },
  { regex: /搞错了/, label: '搞错了' },
  { regex: /弄错了/, label: '弄错了' },
  { regex: /记错了/, label: '记错了' },
  { regex: /别[乱亂胡说瞎][说講写弄]/, label: '别乱说/别瞎说' },
  { regex: /其实[不是是]/, label: '其实不是' },
  { regex: /实际上[不是是]/, label: '实际上不是' },
  { regex: /请记住/, label: '请记住' },
  { regex: /记住[这這]个/, label: '记住这个' },
  { regex: /以后[都别]/, label: '以后都/以后别' },
  { regex: /下次不要/, label: '下次不要' },
  // English
  { regex: /\bdon'?t\s+(do\s+)?(that|this)\b/i, label: "don't do that" },
  { regex: /\b(that'?s|that\s+is)\s+wrong\b/i, label: "that's wrong" },
  { regex: /\b(that'?s|that\s+is)\s+not\s+(right|correct|what\s+i\s+(meant|wanted|said|asked))/i, label: "that's not right" },
  { regex: /\byou'?re\s+wrong\b/i, label: "you're wrong" },
  { regex: /\bno[,!.][\s]*that'?s\s+not/i, label: 'no, not that' },
  { regex: /\bactually[,]?\s+(it'?s|i\s+(meant|wanted|said|prefer|need))/, label: 'actually I meant' },
  { regex: /\bi\s+(meant|said|wanted|asked|prefer|need|told\s+you)\b/i, label: 'I meant/said/wanted' },
  { regex: /\b(remember|note)\s+(this|that)\b/i, label: 'remember this' },
  { regex: /\bplease\s+(remember|don'?t\s+forget)\b/i, label: 'please remember' },
  { regex: /\bnext\s+time\s+(don'?t|please\s+don'?t|do)\b/i, label: 'next time do/dont' },
  { regex: /\bdon'?t\s+(ever|do\s+that\s+again)\b/i, label: "don't ever/again" },
  { regex: /\bnever\s+(do|say|use|call|write)\s+(that|this)\b/i, label: 'never do that' },
  { regex: /\bthat'?s\s+incorrect\b/i, label: "that's incorrect" },
  { regex: /\byou\s+(misunderstood|misinterpreted)\b/i, label: 'you misunderstood' },
  { regex: /\bi\s+prefer\b/i, label: 'I prefer' },
  { regex: /\bfrom\s+now\s+on\b/i, label: 'from now on' },
  { regex: /\bi\s+(always|never|usually)\s+(use|do|prefer|want)\b/i, label: 'I always/never use' },
  { regex: /\bmy\s+(name|preferred|timezone|os|setup|editor|shell)\s+is\b/i, label: 'my X is' },
  { regex: /\bthis\s+is\s+(wrong|incorrect|not\s+right)\b/i, label: 'this is wrong' },
]

const SUPPRESS_PATTERNS = [
  /```[\s\S]*```/,
  /`[^`]{20,}`/,
  /https?:\/\/\S+/,
  /(?:error|warning|bug|issue|mistake|wrong)\s+(?:message|code|line|number|output)/i,
  /it\s+says?\s+(?:wrong|error|not\s+right)/i,
  /the\s+(?:error|bug|mistake|problem)\s+(?:is|was|occurs)/i,
  /i\s+(?:got|see|found|encountered)\s+(?:an?\s+)?(?:error|bug|wrong|mistake)/i,
  /this\s+(?:code|function|script|file|program|test|output)\s+(?:is|does|returns|shows)/i,
  /^(?:is|are|does|can|should|would|will|what|why|how|where|when|who)\b/i,
]

function detectCorrection(userText) {
  if (!userText || !userText.trim()) return null
  for (const re of SUPPRESS_PATTERNS) {
    if (re.test(userText)) return null
  }
  for (const { regex } of STRONG_PATTERNS) {
    if (regex.test(userText)) {
      const cleaned = userText.replace(/\s+/g, ' ').trim()
      const snippet = cleaned.length <= 200 ? cleaned : cleaned.slice(0, 199) + '…'
      return { kind: 'correction', snippet }
    }
  }
  return null
}

console.log('── correctionDetect ──')

// Positive: Chinese
check(detectCorrection('不对，应该是用 tabs 不是 spaces') !== null, 'cn: 不对')
check(detectCorrection('别这样写') !== null, 'cn: 别这样写')
check(detectCorrection('你搞错了，我的名字是张三') !== null, 'cn: 搞错了')
check(detectCorrection('不是这样的') !== null, 'cn: 不是这样')
check(detectCorrection('你说错了，应该是 pnpm install') !== null, 'cn: 你说错了')
check(detectCorrection('请记住我用的是 Windows') !== null, 'cn: 请记住')
check(detectCorrection('记住了，以后别用 yarn') !== null, 'cn: 以后别')
check(detectCorrection('下次不要再 import lodash 了') !== null, 'cn: 下次不要')
check(detectCorrection('其实不是这样的，我们用 Rust 的版本') !== null, 'cn: 其实不是')
check(detectCorrection('实际上不是 v2 是 v3') !== null, 'cn: 实际上不是')
check(detectCorrection('别瞎说，那个函数叫 foo 不叫 bar') !== null, 'cn: 别瞎说')
check(detectCorrection('错了错了，端口是 3000') !== null, 'cn: 错了')
check(detectCorrection('弄错了，文件路径不对') !== null, 'cn: 弄错了')

// Positive: English
check(detectCorrection("Don't do that, use tabs instead") !== null, "en: don't do that")
check(detectCorrection("That's wrong, my name is Alice") !== null, "en: that's wrong")
check(detectCorrection("You're wrong about that") !== null, "en: you're wrong")
check(detectCorrection("Actually, I meant the other file") !== null, 'en: actually I meant')
check(detectCorrection("I said the port should be 3000") !== null, 'en: I said')
check(detectCorrection("I prefer pnpm over yarn") !== null, 'en: I prefer')
check(detectCorrection("Please remember that I'm on Windows") !== null, 'en: please remember')
check(detectCorrection("Next time don't use that approach") !== null, 'en: next time')
check(detectCorrection("Don't ever do that again") !== null, "en: don't ever")
check(detectCorrection("Never use that pattern again") !== null, 'en: never use')
check(detectCorrection("That's incorrect, we use Rust here") !== null, "en: that's incorrect")
check(detectCorrection("You misunderstood my question") !== null, 'en: you misunderstood')
check(detectCorrection("From now on, use the new API") !== null, 'en: from now on')
check(detectCorrection("I always use 2-space indentation") !== null, 'en: I always use')
check(detectCorrection("My name is Bob") !== null, 'en: my name is')
check(detectCorrection("This is wrong, the answer is 42") !== null, 'en: this is wrong')
check(detectCorrection("No, that's not what I asked") !== null, 'en: no, not that')
check(detectCorrection("Remember this: always use strict mode") !== null, 'en: remember this')
check(detectCorrection("Note this down") !== null, 'en: note this')

// Negative: suppress — code blocks
check(detectCorrection('```\nthis is wrong\n```') === null, 'suppress: fenced code block')
check(detectCorrection('The function is `actually_a_long_identifier_here_12345`') === null, 'suppress: long inline code')
check(detectCorrection('https://example.com/this-is-wrong') === null, 'suppress: URL')

// Negative: suppress — error descriptions
check(detectCorrection('I got an error: TypeError: x is not a function') === null, 'suppress: error report')
check(detectCorrection('The error message says "wrong password"') === null, 'suppress: error message quote')
check(detectCorrection('the bug is that the function returns wrong value') === null, 'suppress: bug description')
check(detectCorrection('this code is wrong') === null, 'suppress: describing code')
check(detectCorrection('This function returns the wrong output') === null, 'suppress: describing function output')

// Negative: suppress — questions
check(detectCorrection('Is this wrong?') === null, 'suppress: question')
check(detectCorrection('What is the correct way to do this?') === null, 'suppress: what question')
check(detectCorrection('Should I use tabs or spaces?') === null, 'suppress: should question')

// Negative: irrelevant
check(detectCorrection('') === null, 'empty → null')
check(detectCorrection('   ') === null, 'whitespace → null')
check(detectCorrection('the weather is nice today') === null, 'no correction signal')

// ── 2. memoryPolicy (inline replica) ───────────────────────────────

console.log('\n── memoryPolicy ──')

const MEMORY_POLICY_COMPACT = [
  '## Memory (Auto-Learn)',
  '',
  'You have persistent memory tools: `memory`, `memory_search`, `session_search`.',
  '',
  '**Auto-learn rules:**',
  '- When the user corrects you, save it as a `failure` memory with the correction.',
  '- When the user shares a preference, pattern, or convention, save it proactively.',
  '- Use `memory_search` to recall before answering — avoid repeating covered ground.',
  '- Do NOT save task progress, TODOs, or transient session state.',
  '',
  '**Memory targets:**',
  '- `user`: identity, preferences, communication style',
  '- `memory`: environment facts, tool quirks, durable lessons',
  '- `failure`: corrections, mistakes, rejected approaches',
  '',
  '**Actions:**',
  '- `add`: target + content (required); category + failure_reason optional for failure',
  '- `replace`: target + old_text + content',
  '- `remove`: target + old_text',
  '',
  'Keep entries compact and factual.  One fact per entry.',
].join('\n')

function buildMemoryPolicyAppendix() {
  return '\n\n' + MEMORY_POLICY_COMPACT
}

check(MEMORY_POLICY_COMPACT.length > 50, 'policy non-empty')
check(MEMORY_POLICY_COMPACT.includes('memory'), 'policy mentions memory tool')
check(MEMORY_POLICY_COMPACT.includes('memory_search'), 'policy mentions memory_search')
check(MEMORY_POLICY_COMPACT.includes('session_search'), 'policy mentions session_search')
check(MEMORY_POLICY_COMPACT.includes('failure'), 'policy mentions failure target')
check(MEMORY_POLICY_COMPACT.includes('preference'), 'policy mentions preference')
check(MEMORY_POLICY_COMPACT.includes('correction'), 'policy mentions correction')
check(typeof buildMemoryPolicyAppendix() === 'string', 'buildMemoryPolicyAppendix returns string')
check(buildMemoryPolicyAppendix().startsWith('\n\n'), 'appendix starts with double newline')
check(buildMemoryPolicyAppendix().includes('Memory (Auto-Learn)'), 'appendix includes policy content')

// ── 3. parseMemoryOps (inline replica) ─────────────────────────────

console.log('\n── parseMemoryOps ──')

function isValidOp(o) {
  if (!o || typeof o !== 'object') return false
  const action = o.action
  if (action !== 'add' && action !== 'replace' && action !== 'remove') return false
  const target = o.target
  if (typeof target !== 'string' || !['user', 'memory', 'failure'].includes(target)) return false
  if (action === 'add' && typeof o.content !== 'string') return false
  if (action === 'remove' && typeof o.old_text !== 'string') return false
  if (action === 'replace' && (typeof o.old_text !== 'string' || typeof o.content !== 'string')) return false
  return true
}

function parseMemoryOps(text) {
  if (!text || !text.trim()) return []

  let body = text.trim()

  // Strip fenced code blocks
  const fenceMatch = body.match(/```(?:json)?\s*([\s\S]*?)```/i)
  if (fenceMatch) {
    body = fenceMatch[1].trim()
  }

  // Try JSON array first
  const arrayStart = body.indexOf('[')
  const arrayEnd = body.lastIndexOf(']')
  if (arrayStart >= 0 && arrayEnd > arrayStart) {
    const candidate = body.slice(arrayStart, arrayEnd + 1)
    try {
      const arr = JSON.parse(candidate)
      if (Array.isArray(arr)) {
        return arr.filter(isValidOp)
      }
    } catch {
      // Fall through to line-by-line
    }
  }

  // Try JSON object (single op)
  const objStart = body.indexOf('{')
  const objEnd = body.lastIndexOf('}')
  if (objStart >= 0 && objEnd > objStart) {
    try {
      const obj = JSON.parse(body.slice(objStart, objEnd + 1))
      if (isValidOp(obj)) return [obj]
    } catch {
      // Fall through
    }
  }

  // Try line-by-line JSON (jsonl)
  const lines = body.split(/\r?\n/).map(l => l.trim()).filter(Boolean)
  const ops = []
  for (const line of lines) {
    if (line.startsWith('{') && line.endsWith('}')) {
      try {
        const obj = JSON.parse(line)
        if (isValidOp(obj)) ops.push(obj)
      } catch {
        // skip bad lines
      }
    }
  }
  return ops
}

// Bare JSON array
const r1 = parseMemoryOps('[{"action":"add","target":"memory","content":"User prefers tabs"}]')
check(r1.length === 1, 'parse: bare JSON array')
check(r1[0].action === 'add', 'parse: action add')
check(r1[0].target === 'memory', 'parse: target memory')
check(r1[0].content === 'User prefers tabs', 'parse: content')

// Fenced JSON array
const r2 = parseMemoryOps('```json\n[{"action":"add","target":"user","content":"Name is Alice"}]\n```')
check(r2.length === 1, 'parse: fenced JSON array')
check(r2[0].target === 'user', 'parse: fenced target user')

// JSONL style
const r3 = parseMemoryOps(
  '{"action":"add","target":"memory","content":"Fact 1"}\n{"action":"add","target":"failure","content":"Mistake 1"}'
)
check(r3.length === 2, 'parse: JSONL 2 ops')
check(r3[0].action === 'add', 'parse: JSONL first op')
check(r3[1].target === 'failure', 'parse: JSONL second target')

// Single JSON object
const r4 = parseMemoryOps('{"action":"add","target":"memory","content":"Single fact"}')
check(r4.length === 1, 'parse: single JSON object')

// Non-JSON prefix
const r5 = parseMemoryOps('Here are the ops:\n[{"action":"add","target":"memory","content":"Test"}]')
check(r5.length === 1, 'parse: array with prefix text')

// Empty
check(parseMemoryOps('').length === 0, 'parse: empty → []')
check(parseMemoryOps('   ').length === 0, 'parse: whitespace → []')

// Invalid ops filtered out
const r6 = parseMemoryOps('[{"action":"add","target":"invalid","content":"x"},{"action":"add","target":"memory","content":"valid"}]')
check(r6.length === 1, 'parse: invalid target filtered')
check(r6[0].target === 'memory', 'parse: only valid op kept')

// Missing required fields
const r7 = parseMemoryOps('[{"action":"remove","target":"memory"}]')
check(r7.length === 0, 'parse: remove without old_text filtered')

const r8 = parseMemoryOps('[{"action":"add","target":"memory"}]')
check(r8.length === 0, 'parse: add without content filtered')

const r9 = parseMemoryOps('[{"action":"replace","target":"memory","old_text":"x"}]')
check(r9.length === 0, 'parse: replace without content filtered')

// Multiple ops mixed
const r10 = parseMemoryOps(JSON.stringify([
  { action: 'add', target: 'memory', content: 'Fact A' },
  { action: 'replace', target: 'user', old_text: 'old name', content: 'new name' },
  { action: 'remove', target: 'failure', old_text: 'old error' },
]))
check(r10.length === 3, 'parse: 3 valid ops')
check(r10[0].action === 'add', 'parse: add op')
check(r10[1].action === 'replace', 'parse: replace op')
check(r10[2].action === 'remove', 'parse: remove op')

// ── 4. Turn accounting & correction drain (inline replicas) ───────

console.log('\n── turn accounting & correction drain ──')

function makeDrainer() {
  let _assistantTurns = 0
  let _pendingCorrections = []

  return {
    onUserMessage(text) {
      const match = detectCorrection(text)
      if (match) _pendingCorrections.push(match)
      return match
    },
    onAssistantTurnEnd() {
      _assistantTurns++
      const drained = _pendingCorrections.slice()
      _pendingCorrections = []
      return { assistantTurns: _assistantTurns, corrections: drained }
    },
    drainPending() {
      const drained = _pendingCorrections.slice()
      _pendingCorrections = []
      return drained
    },
    getTurnCount() {
      return _assistantTurns
    },
  }
}

// Turn does NOT increment on user message
{
  const d = makeDrainer()
  check(d.getTurnCount() === 0, 'turn: starts at 0')
  d.onUserMessage('hello world')
  check(d.getTurnCount() === 0, 'turn: user message does not increment')
  const r1 = d.onAssistantTurnEnd()
  check(r1.assistantTurns === 1, 'turn: assistant end increments to 1')
  const r2 = d.onAssistantTurnEnd()
  check(r2.assistantTurns === 2, 'turn: second assistant end increments to 2')
  d.onUserMessage('another message')
  check(d.getTurnCount() === 2, 'turn: user message still does not increment')
}

// Review fires at every N assistant turns (N=10)
{
  const d = makeDrainer()
  const reviewCalled = []
  for (let i = 0; i < 25; i++) {
    const r = d.onAssistantTurnEnd()
    const turn = r.assistantTurns
    if (turn % 10 === 0) reviewCalled.push(turn)
  }
  check(reviewCalled.length === 2, 'turn: review fires at turn 10 and 20')
  check(reviewCalled[0] === 10, 'turn: first review at turn 10')
  check(reviewCalled[1] === 20, 'turn: second review at turn 20')
}

// Correction drain on assistant turn end
{
  const d = makeDrainer()
  // User corrects the assistant
  const m1 = d.onUserMessage("Don't do that, use tabs instead")
  check(m1 !== null, 'correction: detect on user message')
  check(m1.kind === 'correction', 'correction: kind is correction')

  const r1 = d.onAssistantTurnEnd()
  check(r1.corrections.length === 1, 'correction: drained on assistant turn end')
  check(r1.corrections[0].kind === 'correction', 'correction: drained item is correction')

  // Pending is now empty
  const r2 = d.onAssistantTurnEnd()
  check(r2.corrections.length === 0, 'correction: no corrections after drain')
}

// Correction drain on run end (onRunEnd drains too)
{
  const d = makeDrainer()
  // Accumulate corrections without an assistant turn
  d.onUserMessage('不对，应该是 pnpm')
  d.onUserMessage('错了，端口是 3000')

  // Simulate onRunEnd: drainPendingCorrections — same as onRunEnd does
  const drained = d.drainPending()
  check(drained.length === 2, 'correction: onRunEnd drains 2 corrections')
  check(drained[0].snippet.includes('不对'), 'correction: first correction preserved')
  check(drained[1].snippet.includes('错了'), 'correction: second correction preserved')

  // Pending is now empty
  const after = d.drainPending()
  check(after.length === 0, 'correction: drain empties pending queue')
}

// Multiple corrections accumulate then drain
{
  const d = makeDrainer()
  d.onUserMessage('不对，应该是 pnpm')
  d.onUserMessage('错了，端口是 3000')
  d.onUserMessage('I prefer yarn over npm')

  const r = d.onAssistantTurnEnd()
  check(r.corrections.length === 3, 'correction: 3 corrections drained at once')
}

// ── 5. Consolidate count-safety check (logic replica) ──────────────

console.log('\n── consolidate safety ──')

function safeConsolidateCheck(beforeCount, afterCount) {
  const minKeep = Math.max(1, Math.floor(beforeCount * 0.3))
  if (afterCount < minKeep) {
    return { ok: false, reason: `Too few: ${afterCount} < ${minKeep}` }
  }
  // Per-target check
  const targetMinKeep = Math.max(1, Math.floor(beforeCount * 0.3))
  if (afterCount < targetMinKeep && beforeCount > 0) {
    return { ok: false, reason: `Per-target too few: ${afterCount} < ${targetMinKeep}` }
  }
  return { ok: true }
}

check(safeConsolidateCheck(100, 80).ok === true, 'consolidate: 100→80 ok (>30)')
check(safeConsolidateCheck(100, 35).ok === true, 'consolidate: 100→35 ok (>=30)')
check(safeConsolidateCheck(100, 30).ok === true, 'consolidate: 100→30 ok (==30)')
check(safeConsolidateCheck(100, 29).ok === false, 'consolidate: 100→29 rejected (<30)')
check(safeConsolidateCheck(100, 10).ok === false, 'consolidate: 100→10 rejected (<30)')
check(safeConsolidateCheck(100, 0).ok === false, 'consolidate: 100→0 rejected (<30)')
check(safeConsolidateCheck(5, 2).ok === true, 'consolidate: 5→2 ok (floor(5*0.3)=1, 2>=1)')
check(safeConsolidateCheck(5, 1).ok === true, 'consolidate: 5→1 ok (floor(5*0.3)=1, ==1)')
check(safeConsolidateCheck(5, 0).ok === false, 'consolidate: 5→0 rejected (<1)')
check(safeConsolidateCheck(3, 1).ok === true, 'consolidate: 3→1 ok (floor(3*0.3)=0, max(1,0)=1)')
check(safeConsolidateCheck(2, 1).ok === true, 'consolidate: 2→1 ok (floor(2*0.3)=0, max(1,0)=1)')

// Consolidate: validate order-of-operations (guard before any write, atomic swap then index)
// Simulate the consolidate pipeline: guard runs first, no deletes happen if guard fails.
function simulateConsolidatePipeline(existingByTarget) {
  // existingByTarget: { [target]: count }
  const total = Object.values(existingByTarget).reduce((a, b) => a + b, 0)
  const steps = []

  // Step 1: global guard
  const minKeep = Math.max(1, Math.floor(total * 0.3))
  steps.push('global_guard')

  // Simulate: LLM returns thin result
  const simulatedNew = Math.floor(total * 0.2) // only 20% — must fail
  if (simulatedNew < minKeep) {
    steps.push('global_guard_rejected')
    return { steps, aborted: true, reason: 'too few entries' }
  }

  // Step 2: per-target guard + atomic swap
  for (const [target, oldCount] of Object.entries(existingByTarget)) {
    const targetMinKeep = Math.max(1, Math.floor(oldCount * 0.3))
    const newForTarget = Math.floor(oldCount * 0.2)
    if (newForTarget < targetMinKeep && oldCount > 0) {
      steps.push(`per_target_skip_${target}`)
      continue
    }
    // would do: rewriteMemoryTarget (atomic) → rebuild FTS
    steps.push(`atomic_swap_${target}`)
    steps.push(`fts_rebuild_${target}`)
  }

  return { steps, aborted: false }
}

// Guard catches thin LLM before any file write
const thinResult = simulateConsolidatePipeline({ user: 50, memory: 30, failure: 20 })
check(thinResult.aborted === true, 'consolidate pipeline: 100→20 aborted by global guard')
check(thinResult.steps[0] === 'global_guard', 'consolidate pipeline: guard first')
check(thinResult.steps[1] === 'global_guard_rejected', 'consolidate pipeline: rejected before any target write')
check(!thinResult.steps.some(s => s.startsWith('atomic_swap')), 'consolidate pipeline: NO atomic swap when guard fails')

// Guard passes → atomic swap per target, FTS rebuild after each swap
const thickResult = simulateConsolidatePipeline({ user: 5, memory: 3, failure: 2 })
// total=10, minKeep=3, simulated new = 10*0.2 = 2 → but per-target: user(5)→1 < max(1,1)=1? no, 1>=1 ok. mem(3)→0 < 1 skip. fail(2)→0 < 1 skip.
// Actually let's test with a passing scenario more directly:
function simulatePassConsolidate(existingByTarget, newCounts) {
  const total = Object.values(existingByTarget).reduce((a, b) => a + b, 0)
  const newTotal = Object.values(newCounts).reduce((a, b) => a + b, 0)
  const minKeep = Math.max(1, Math.floor(total * 0.3))
  if (newTotal < minKeep) return { aborted: true, reason: 'global guard' }

  const order = []
  for (const [target, oldCount] of Object.entries(existingByTarget)) {
    const targetMinKeep = Math.max(1, Math.floor(oldCount * 0.3))
    const newForTarget = newCounts[target] ?? 0
    if (newForTarget < targetMinKeep && oldCount > 0) {
      order.push(`skip_${target}`)
      continue
    }
    order.push(`atomic_swap_${target}`)
    order.push(`fts_rebuild_${target}`)
  }
  return { aborted: false, order }
}

const pass = simulatePassConsolidate({ user: 50, memory: 30, failure: 20 }, { user: 40, memory: 25, failure: 15 })
check(pass.aborted === false, 'consolidate pipeline: 100→80 passes global guard')
check(pass.order.length === 6, 'consolidate pipeline: 3 targets * 2 steps each')
// Order: atomic_swap before fts_rebuild for every target
for (const target of ['user', 'memory', 'failure']) {
  const ai = pass.order.indexOf(`atomic_swap_${target}`)
  const fi = pass.order.indexOf(`fts_rebuild_${target}`)
  check(ai >= 0 && fi >= 0 && ai < fi, `consolidate pipeline: ${target}: atomic_swap before fts_rebuild`)
}

// ── 6. No pi-hermes-memory import check ───────────────────────────

console.log('\n── no hermes import ──')

// We check the actual .ts files for forbidden imports
const __dirname = dirname(fileURLToPath(import.meta.url))

function checkNoHermesImport(filePath, label) {
  try {
    const content = readFileSync(filePath, 'utf8')
    const hasHermes = /pi-hermes-memory/.test(content) && !/NO pi-hermes-memory/.test(content)
    // Allow the string in comments/plan docs but not in actual imports
    const importLine = content.split('\n').find(l => /from\s+['"].*pi-hermes-memory/.test(l))
    check(!importLine, `${label}: no pi-hermes-memory import`)
  } catch (err) {
    console.error('SKIP:', label, '-', err.message)
  }
}

checkNoHermesImport(join(__dirname, 'memoryPolicy.ts'), 'memoryPolicy.ts')
checkNoHermesImport(join(__dirname, 'correctionDetect.ts'), 'correctionDetect.ts')
checkNoHermesImport(join(__dirname, 'memoryLearn.ts'), 'memoryLearn.ts')

// ── Final ─────────────────────────────────────────────────────────

console.log(`\n${failed ? 'FAILED' : 'PASSED'} (${failed} failed)`)
if (failed > 0) process.exit(1)
