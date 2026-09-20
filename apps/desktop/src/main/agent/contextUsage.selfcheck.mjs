/**
 * Self-check for the composer context gauge helpers.
 *
 * Run: node apps/desktop/src/main/agent/contextUsage.selfcheck.mjs
 *
 * No pi / electron dependency: the module is pure and the session is a stub, so
 * this runs anywhere (and covers the fetch-from-the-worker bundle path too).
 */
import { strict as assert } from 'node:assert'
// Sibling .ts via Node's type stripping (repo convention, see bashFailGate.selfcheck.mjs).
import {
  COMPACTION_RESERVE_TOKENS,
  estimateMessageTokens,
  estimateContextTokens,
  readContextUsage,
  exceedsWindow,
  lastAssistantModelFromEntries,
  compactBeforeWindowDrop,
} from './contextUsage.ts'

let checks = 0
let failed = 0
function check(name, fn) {
  checks++
  try {
    fn()
  } catch (e) {
    failed++
    console.error(`FAIL  ${name}: ${e.message}`)
  }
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
check('compacting flag rides along', () => {
  const session = { getContextUsage: () => ({ tokens: 1, contextWindow: 10, percent: 10 }), messages: [] }
  assert.equal(readContextUsage(session, { compacting: true }).compacting, true)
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
  const calls = { compact: 0, setModel: [] }
  const session = {
    model: sessionModel,
    getContextUsage: usage === 'throw' ? () => { throw new Error('boom') } : () => usage,
    compact: async () => {
      calls.compact++
      if (opts.compactThrows) throw new Error('summarize failed')
    },
    setModel: async (m) => {
      calls.setModel.push(m.id)
      session.model = m
    },
  }
  return { session, calls }
}
const big = { provider: 'p', id: 'big', contextWindow: 200_000 }
const small = { provider: 'p', id: 'small', contextWindow: 64_000 }

check('fits target → no compaction, session untouched', async () => {
  const { session, calls } = makeStub(big, { tokens: 10_000, contextWindow: 200_000, percent: 5 })
  await compactBeforeWindowDrop(session, small, [big])
  assert.equal(calls.compact, 0)
  assert.equal(session.model, big)
})
check('shrinking window → compacts with the big model and returns to target', async () => {
  const { session, calls } = makeStub(big, { tokens: 100_000, contextWindow: 200_000, percent: 50 })
  const busy = []
  const ok = await compactBeforeWindowDrop(session, small, [big], {
    onCompactingChange: (b) => busy.push(b),
  })
  assert.equal(ok, true)
  assert.equal(calls.compact, 1)
  assert.deepEqual(calls.setModel, ['small'])
  assert.equal(session.model, small)
  assert.deepEqual(busy, [true, false])
})
check('borrows the transcript model on a cold start (session already on target)', async () => {
  const { session, calls } = makeStub(small, { tokens: 100_000, contextWindow: 64_000, percent: 156 })
  const ok = await compactBeforeWindowDrop(session, small, [big])
  assert.equal(ok, true)
  assert.deepEqual(calls.setModel, ['big', 'small'])
  assert.equal(session.model, small)
})
check('no candidate can hold the context → no compaction, still on target', async () => {
  const { session, calls } = makeStub(small, { tokens: 100_000, contextWindow: 64_000, percent: 156 })
  const ok = await compactBeforeWindowDrop(session, small, [])
  assert.equal(ok, false)
  assert.equal(calls.compact, 0)
  assert.equal(session.model, small)
})
check('null tokens (post-compaction) → nothing to do', async () => {
  const { session, calls } = makeStub(big, { tokens: null, contextWindow: 200_000, percent: null })
  assert.equal(await compactBeforeWindowDrop(session, small, [big]), false)
  assert.equal(calls.compact, 0)
})
check('compaction failure → returns false but leaves the session on target', async () => {
  const { session, calls } = makeStub(small, { tokens: 100_000, contextWindow: 64_000, percent: 156 }, { compactThrows: true })
  const ok = await compactBeforeWindowDrop(session, small, [big])
  assert.equal(ok, false)
  assert.deepEqual(calls.setModel, ['big', 'small'])
  assert.equal(session.model, small)
})
check('throwing getContextUsage → no compaction', async () => {
  const { session, calls } = makeStub(big, 'throw')
  assert.equal(await compactBeforeWindowDrop(session, small, [big]), false)
  assert.equal(calls.compact, 0)
})

console.log(`${checks - failed}/${checks} passed`)
if (failed > 0) process.exit(1)
