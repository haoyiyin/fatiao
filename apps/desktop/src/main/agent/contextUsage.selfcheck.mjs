/**
 * Self-check for the composer context gauge helpers.
 *
 * Run: node apps/desktop/src/main/agent/contextUsage.selfcheck.mjs
 *
 * No pi / electron dependency: the module is pure and the session is a stub, so
 * this runs anywhere (and covers the fetch-from-the-worker bundle path too).
 */
import { strict as assert } from 'node:assert'
import { readFileSync } from 'node:fs'
// Sibling .ts via Node's type stripping (repo convention, see bashFailGate.selfcheck.mjs).
import {
  COMPACTION_RESERVE_TOKENS,
  estimateMessageTokens,
  estimateContextTokens,
  readContextUsage,
  exceedsWindow,
  lastAssistantModelFromEntries,
  compactBeforeWindowDrop,
  appendEstimateGapDiag,
  CONTEXT_ESTIMATE_GAP_PHASE,
} from './contextUsage.ts'

let checks = 0
let failed = 0
// Registered, then run sequentially at the bottom so async bodies are awaited
// (an un-awaited async check would let a failure escape as an unhandled
// rejection and still print "N/N passed").
const tests = []
function check(name, fn) {
  tests.push({ name, fn })
}

// ── estimateMessageTokens ────────────────────────────────────────────────
check('user text chars/4', () => {
  assert.equal(estimateMessageTokens({ role: 'user', content: 'abcd' }), 1)
  assert.equal(estimateMessageTokens({ role: 'user', content: 'abcde' }), 2)
})
check('toolResult + custom use the same text path', () => {
  assert.equal(estimateMessageTokens({ role: 'toolResult', content: 'x'.repeat(8) }), 2)
  assert.equal(estimateMessageTokens({ role: 'custom', content: 'x'.repeat(8) }), 2)
})
check('image block costs the 4800-char stand-in', () => {
  assert.equal(estimateMessageTokens({ role: 'user', content: [{ type: 'image', data: 'x' }] }), 1200)
})
check('assistant sums text + thinking + toolCall args', () => {
  const tokens = estimateMessageTokens({
    role: 'assistant',
    content: [
      { type: 'text', text: 'aaaa' },
      { type: 'thinking', thinking: 'bbbb' },
      { type: 'toolCall', name: 'read', arguments: { path: 'x' } },
    ],
  })
  // 4 + 4 + "read"(4) + JSON.stringify({path:"x"}).length (12) = 24 chars → 6
  assert.equal(tokens, Math.ceil(24 / 4))
})
check('unknown roles and junk are 0, never throw', () => {
  assert.equal(estimateMessageTokens(null), 0)
  assert.equal(estimateMessageTokens({ role: 'system', content: 'x'.repeat(40) }), 0)
  assert.equal(estimateMessageTokens({ role: 'assistant', content: 'not-an-array' }), 0)
})
check('circular toolCall args do not throw', () => {
  const args = {}
  args.self = args
  assert.doesNotThrow(() => estimateMessageTokens({ role: 'assistant', content: [{ type: 'toolCall', name: 'a', arguments: args }] }))
})

// ── estimateContextTokens ───────────────────────────────────────────────
check('last assistant usage + trailing estimate', () => {
  const msgs = [
    { role: 'user', content: 'x'.repeat(40) },
    { role: 'assistant', content: [{ type: 'text', text: 'y' }], usage: { input: 1000, output: 10, cacheRead: 5, cacheWrite: 1 } },
    { role: 'user', content: 'z'.repeat(40) },
  ]
  const est = estimateContextTokens(msgs)
  assert.equal(est.tokens, 1016 + 10)
  assert.equal(est.estimated, false)
})
check('totalTokens wins over component sum when present', () => {
  const est = estimateContextTokens([
    { role: 'assistant', content: [], usage: { totalTokens: 7777, input: 1, output: 1 } },
  ])
  assert.equal(est.tokens, 7777)
})
check('aborted / errored assistant usage is ignored', () => {
  const est = estimateContextTokens([
    { role: 'assistant', content: [], usage: { totalTokens: 999 }, stopReason: 'aborted' },
    { role: 'assistant', content: [], usage: { totalTokens: 888 }, stopReason: 'error' },
  ])
  assert.equal(est.estimated, true)
  assert.equal(est.tokens, 0)
})
check('no usage anywhere → whole context estimated, flagged', () => {
  const est = estimateContextTokens([{ role: 'user', content: 'a'.repeat(400) }])
  assert.equal(est.tokens, 100)
  assert.equal(est.estimated, true)
})

// ── readContextUsage ────────────────────────────────────────────────────
check('pi usage passes through untouched', () => {
  const session = {
    getContextUsage: () => ({ tokens: 500, contextWindow: 1000, percent: 50 }),
    messages: [],
  }
  assert.deepEqual(readContextUsage(session), { tokens: 500, contextWindow: 1000, percent: 50 })
})
check('null tokens fall back to the estimate and are flagged', () => {
  const session = {
    getContextUsage: () => ({ tokens: null, contextWindow: 1000, percent: null }),
    messages: [{ role: 'user', content: 'a'.repeat(400) }],
  }
  const v = readContextUsage(session)
  assert.equal(v.tokens, 100)
  assert.equal(v.percent, 10)
  assert.equal(v.estimated, true)
})
check('null tokens with no messages stays null (unknown, not zero)', () => {
  const session = { getContextUsage: () => ({ tokens: null, contextWindow: 1000, percent: null }), messages: [] }
  const v = readContextUsage(session)
  assert.equal(v.tokens, null)
  assert.equal(v.percent, null)
})
check('unknown window → undefined (no gauge)', () => {
  assert.equal(readContextUsage({ getContextUsage: () => undefined }), undefined)
  assert.equal(readContextUsage({ getContextUsage: () => ({ tokens: 1, contextWindow: 0, percent: 0 }) }), undefined)
  assert.equal(readContextUsage(null), undefined)
})
check('throwing session cannot break the run', () => {
  assert.equal(readContextUsage({ getContextUsage: () => { throw new Error('boom') } }), undefined)
})
check('payload carries NO compacting key (issue #202 rung 4)', () => {
  // The visible compacting state is gone on purpose: the gauge must never expose
  // one, on ANY of readContextUsage's three return paths.
  const session = { getContextUsage: () => ({ tokens: 1, contextWindow: 10, percent: 10 }), messages: [] }
  const piPath = readContextUsage(session)
  assert.equal(Object.prototype.hasOwnProperty.call(piPath, 'compacting'), false)
  assert.equal('compacting' in piPath, false)
  const estimatePath = readContextUsage({
    getContextUsage: () => ({ tokens: null, contextWindow: 10, percent: null }),
    messages: [{ role: 'user', content: 'a'.repeat(40) }],
  })
  assert.equal('compacting' in estimatePath, false)
  const emptyPath = readContextUsage({
    getContextUsage: () => ({ tokens: null, contextWindow: 10, percent: null }),
    messages: [],
  })
  assert.equal('compacting' in emptyPath, false)
})

// ── exceedsWindow ───────────────────────────────────────────────────────
check('window threshold matches pi (tokens > window - reserve)', () => {
  const win = 200_000
  assert.equal(exceedsWindow(win - COMPACTION_RESERVE_TOKENS, win), false, 'exactly at the threshold still fits')
  assert.equal(exceedsWindow(win - COMPACTION_RESERVE_TOKENS + 1, win), true)
  assert.equal(exceedsWindow(999, 0), false, 'unknown window never triggers')
})

// ── lastAssistantModelFromEntries ───────────────────────────────────────
check('finds the newest assistant model, skipping non-message entries', () => {
  const entries = [
    { type: 'message', message: { role: 'assistant', provider: 'p1', model: 'm1' } },
    { type: 'compaction', summary: 's' },
    { type: 'message', message: { role: 'user', content: 'x' } },
    { type: 'message', message: { role: 'assistant', provider: 'p2', model: 'm2' } },
  ]
  assert.deepEqual(lastAssistantModelFromEntries(entries), { providerId: 'p2', modelId: 'm2' })
})
check('missing provider/model → null', () => {
  assert.equal(lastAssistantModelFromEntries([{ type: 'message', message: { role: 'assistant' } }]), null)
  assert.equal(lastAssistantModelFromEntries([]), null)
})

// ── compactBeforeWindowDrop ─────────────────────────────────────────────
function makeStub(sessionModel, usage, opts = {}) {
  const calls = { compact: 0, setModel: [], order: [] }
  let currentUsage = usage
  const session = {
    model: sessionModel,
    getContextUsage: usage === 'throw' ? () => { throw new Error('boom') } : () => currentUsage,
    messages: opts.messages,
    compact: async () => {
      calls.compact++
      calls.order.push('compact')
      if (opts.compactThrows) throw new Error('summarize failed')
      if (opts.afterMessages) {
        session.messages = opts.afterMessages
        // Real pi answers `tokens: null` again after a compaction (no assistant
        // usage past the new compaction boundary) — model that by default.
        currentUsage = opts.afterUsage ?? {
          tokens: null,
          contextWindow: (currentUsage && currentUsage.contextWindow) || 0,
          percent: null,
        }
      }
    },
    setModel: async (m) => {
      calls.setModel.push(m.id)
      calls.order.push(`setModel:${m.id}`)
      session.model = m
    },
  }
  return { session, calls }
}
/** Run `fn` with console.warn captured (the guard warns after a failed fit). */
async function captureWarns(fn) {
  const warns = []
  const orig = console.warn
  console.warn = (...args) => warns.push(args.map(String).join(' '))
  try {
    return { result: await fn(), warns }
  } finally {
    console.warn = orig
  }
}
/** One user message carrying ~`tokens` tokens (4 chars per token). */
const textOf = (tokens) => [{ role: 'user', content: 'x'.repeat(tokens * 4) }]
const big = { provider: 'p', id: 'big', contextWindow: 200_000 }
const small = { provider: 'p', id: 'small', contextWindow: 64_000 }

check('fits target → no compaction, session untouched', async () => {
  const { session, calls } = makeStub(big, { tokens: 10_000, contextWindow: 200_000, percent: 5 })
  const { result, warns } = await captureWarns(() => compactBeforeWindowDrop(session, small, [big]))
  assert.deepEqual(result, { compacted: false, fits: true })
  assert.equal(calls.compact, 0)
  assert.equal(session.model, big)
  assert.deepEqual(warns, [], 'nothing to compact → no warn')
})
check('shrinking window → compacts with the big model and returns to target', async () => {
  const { session, calls } = makeStub(big, { tokens: 100_000, contextWindow: 200_000, percent: 50 }, {
    messages: textOf(100_000),
    afterMessages: textOf(30_000),
  })
  const busy = []
  const { result } = await captureWarns(() =>
    compactBeforeWindowDrop(session, small, [big], { onCompactingChange: (b) => busy.push(b) }),
  )
  assert.equal(result.compacted, true)
  assert.equal(result.fits, true)
  assert.equal(calls.compact, 1)
  assert.deepEqual(calls.setModel, ['small'])
  assert.equal(session.model, small)
  assert.deepEqual(busy, [true, false])
})
check('borrows the transcript model on a cold start (session already on target)', async () => {
  const { session, calls } = makeStub(small, { tokens: 100_000, contextWindow: 64_000, percent: 156 })
  const { result } = await captureWarns(() => compactBeforeWindowDrop(session, small, [big]))
  assert.equal(result.compacted, true)
  assert.deepEqual(calls.setModel, ['big', 'small'])
  assert.equal(session.model, small)
})
check('no candidate can hold the context → no compaction, still on target', async () => {
  const { session, calls } = makeStub(small, { tokens: 100_000, contextWindow: 64_000, percent: 156 })
  const { result } = await captureWarns(() => compactBeforeWindowDrop(session, small, []))
  assert.deepEqual(result, { compacted: false, fits: false })
  assert.equal(calls.compact, 0)
  assert.equal(session.model, small)
})
check('null tokens (post-compaction) → nothing to do', async () => {
  const { session, calls } = makeStub(big, { tokens: null, contextWindow: 200_000, percent: null })
  const { result } = await captureWarns(() => compactBeforeWindowDrop(session, small, [big]))
  assert.deepEqual(result, { compacted: false, fits: false })
  assert.equal(calls.compact, 0)
})
check('compaction failure → no compaction, leaves the session on target', async () => {
  const { session, calls } = makeStub(small, { tokens: 100_000, contextWindow: 64_000, percent: 156 }, { compactThrows: true })
  const { result } = await captureWarns(() => compactBeforeWindowDrop(session, small, [big]))
  assert.equal(result.compacted, false)
  assert.deepEqual(calls.setModel, ['big', 'small'])
  assert.equal(session.model, small)
})
check('throwing getContextUsage → no compaction', async () => {
  const { session, calls } = makeStub(big, 'throw')
  const { result } = await captureWarns(() => compactBeforeWindowDrop(session, small, [big]))
  assert.equal(result.compacted, false)
  assert.equal(calls.compact, 0)
})

// ── compactBeforeWindowDrop: post-compaction `tokens: null` (issue #13 ①) ──
check('(a) pi reports tokens:null but messages carry the context → still compacts', async () => {
  // The natural path: a compaction just ran, so pi answers `tokens: null`; the
  // user now switches to a smaller window. The chars/4 estimate must drive the
  // guard, summarize with a model that holds it, then land on the target.
  const { session, calls } = makeStub(small, { tokens: null, contextWindow: 64_000, percent: null }, {
    messages: textOf(100_000),
    afterMessages: textOf(30_000),
  })
  const busy = []
  const { result, warns } = await captureWarns(() =>
    compactBeforeWindowDrop(session, small, [big], { onCompactingChange: (b) => busy.push(b) }),
  )
  assert.deepEqual(result, { compacted: true, fits: true })
  assert.deepEqual(calls.order, ['setModel:big', 'compact', 'setModel:small'])
  assert.deepEqual(calls.setModel, ['big', 'small'])
  assert.equal(session.model, small)
  assert.deepEqual(busy, [true, false])
  assert.deepEqual(warns, [])
})
check('(b) tokens:null and no messages → no compaction (safe no-op)', async () => {
  const { session, calls } = makeStub(small, { tokens: null, contextWindow: 64_000, percent: null })
  const { result, warns } = await captureWarns(() => compactBeforeWindowDrop(session, small, [big]))
  assert.deepEqual(result, { compacted: false, fits: false })
  assert.equal(calls.compact, 0)
  assert.deepEqual(calls.setModel, [])
  assert.equal(session.model, small)
  assert.deepEqual(warns, [], 'no count → never guess, and never warn')
})
check('(c) compaction shrank it but still over the target window → fits:false + one warning', async () => {
  const { session, calls } = makeStub(big, { tokens: null, contextWindow: 200_000, percent: null }, {
    messages: textOf(100_000),
    afterMessages: textOf(70_000), // did shrink, but not below the 64k window
  })
  const { result, warns } = await captureWarns(() => compactBeforeWindowDrop(session, small, [big]))
  assert.deepEqual(result, { compacted: true, fits: false })
  assert.equal(calls.compact, 1)
  assert.deepEqual(calls.setModel, ['small'])
  assert.equal(warns.length, 1)
  assert.match(warns[0], /compaction before window drop/)
  assert.match(warns[0], /~70000 tokens \(was ~100000\)/)
  assert.match(warns[0], /p\/small/)
  assert.match(warns[0], /64000 window/)
})
check('(e) unchanged post-compaction estimate → fits:false but NO warning (no evidence of failure)', async () => {
  // Real-machine replay: a compaction that DID append its entry still measures
  // the same, because the chars/4 estimate keeps counting the retained assistant
  // usage from before the compaction boundary. Warning there fired on every
  // successful pre-switch compaction, so an unchanged estimate stays silent.
  const { session, calls } = makeStub(big, { tokens: null, contextWindow: 200_000, percent: null }, {
    messages: textOf(100_000),
    afterMessages: textOf(100_000),
  })
  const { result, warns } = await captureWarns(() => compactBeforeWindowDrop(session, small, [big]))
  assert.deepEqual(result, { compacted: true, fits: false })
  assert.equal(calls.compact, 1)
  assert.deepEqual(warns, [], 'an unchanged estimate is not evidence of a failed compaction')
})
check('(d) compaction result fits the target window → fits:true, no warning', async () => {
  const { session } = makeStub(big, { tokens: null, contextWindow: 200_000, percent: null }, {
    messages: textOf(120_000),
    afterMessages: textOf(30_000),
  })
  const { result, warns } = await captureWarns(() => compactBeforeWindowDrop(session, small, [big]))
  assert.deepEqual(result, { compacted: true, fits: true })
  assert.deepEqual(warns, [])
})

// ── issue #193 step 0: the context.estimate_gap diag row ──────────────────
// The function existing is not the fix: the seat must CALL it, once per run, with
// the labeler that writes agent-diag.jsonl. A source assertion keeps the wiring
// from being dropped in a later refactor (this is the step that produces the
// evidence step 4 is judged on).
check('estimate_gap: the inproc seat wires the row (source)', () => {
  const src = readFileSync(new URL('./piSession.ts', import.meta.url), 'utf8')
  assert.match(src, /appendEstimateGapDiag\(\(entry\) => appendDiag\(dataRoot, entry\), session, \{ sessionId, runId \}\)/)
})

check('estimate_gap: one row, provider prompt vs our estimate on the SAME prefix', () => {
  const rows = []
  const session = {
    messages: [
      { role: 'user', content: '会'.repeat(400) },
      {
        role: 'assistant',
        content: [{ type: 'text', text: '好' }],
        usage: { input: 468, output: 9, cacheRead: 0, cacheWrite: 0 },
        stopReason: 'stop',
      },
    ],
  }
  appendEstimateGapDiag((entry) => rows.push(entry), session, { sessionId: 's1', runId: 'r1' })
  assert.equal(rows.length, 1)
  assert.equal(rows[0].phase, CONTEXT_ESTIMATE_GAP_PHASE)
  assert.equal(rows[0].phase, 'context.estimate_gap')
  assert.equal(rows[0].sessionId, 's1')
  assert.equal(rows[0].runId, 'r1')
  assert.equal(rows[0].providerPromptTokens, 468, 'output is NOT prompt')
  assert.equal(rows[0].messageSideTokens, 400, 'the CJK-weighted prefix estimate')
  assert.equal(rows[0].gapRatio, 1.17)
  assert.equal(rows[0].wideCharShare, 1)
  assert.ok(Number.isFinite(rows[0].ts))
})
check('estimate_gap: it is diag-only (no user copy, no decision input)', () => {
  const rows = []
  appendEstimateGapDiag((e) => rows.push(e), { messages: [{ role: 'user', content: 'hi' }] }, { sessionId: 's', runId: 'r' })
  assert.deepEqual(rows, [], 'no assistant usage → nothing to compare → no row')
  appendEstimateGapDiag((e) => rows.push(e), undefined, { sessionId: 's', runId: 'r' })
  appendEstimateGapDiag((e) => rows.push(e), { messages: [] }, { sessionId: 's', runId: 'r' })
  assert.deepEqual(rows, [], 'no session/messages → silently nothing')
  // A throwing sink must not escape (diag never breaks a run).
  assert.doesNotThrow(() =>
    appendEstimateGapDiag(() => { throw new Error('diag boom') }, { messages: [
      { role: 'user', content: 'x' },
      { role: 'assistant', content: 'y', usage: { input: 10 }, stopReason: 'stop' },
    ] }, { sessionId: 's', runId: 'r' }),
  )
})

for (const t of tests) {
  checks++
  try {
    await t.fn()
  } catch (e) {
    failed++
    console.error(`FAIL  ${t.name}: ${e.message}`)
  }
}
console.log(`${checks - failed}/${checks} passed`)
if (failed > 0) process.exit(1)
