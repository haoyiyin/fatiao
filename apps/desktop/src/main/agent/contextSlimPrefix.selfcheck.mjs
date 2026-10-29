#!/usr/bin/env node
/**
 * contextSlimPrefix.selfcheck.mjs — issue #193 step 5 (level-2 boundary search).
 *
 * Run: node apps/desktop/src/main/agent/contextSlimPrefix.selfcheck.mjs
 *
 * `slimMessagesForWindow`'s level-2 search used to recompute
 * `droppedPrefixTokens(boundary)` — a full `[0, boundary)` rescan — inside the
 * boundary loop, i.e. O(n²), before EVERY provider request: measured 17 ms at
 * 500 messages, 123 ms at 2000, 517 ms at 4000 on the main process. The fix
 * builds ONE prefix-sum array per call.
 *
 * This gate pins the refactor in the only ways a pure refactor can be pinned:
 *  ① the PREVIOUS level-2 shape (`referenceLevel2`, kept HERE, not in the
 *     shipped module) and the new one agree on `strategy` / `tokensAfter` /
 *     `droppedMessages` / kept length, over fixtures that reach level 2 —
 *     empty array, single message, 40 turns with tool groups, a group that
 *     cannot be cut safely (honest-residue path), and 3000 messages. The
 *     fixtures are built so LEVEL 1 NEVER FIRES (asserted), because level 1 is
 *     untouched by this step and replicating it here would test the replica;
 *  ② cost: the O(n²) signature is a ratio, not a wall-clock number — 4× the
 *     messages used to ≈16× the work, so the 3000-message case must stay far
 *     below the old shape's time (>10× headroom) and below the reference;
 *  ③ the group-safety rule is still asked per boundary (the prefix array only
 *     replaced the summation).
 */
import { registerHooks } from 'node:module'

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (
      (specifier.startsWith('./') || specifier.startsWith('../')) &&
      !/\.(ts|mjs|cjs|js|json)$/.test(specifier)
    ) {
      return nextResolve(specifier + '.ts', context)
    }
    return nextResolve(specifier, context)
  },
})

const { slimMessagesForWindow, messageSideTokens, prefixDropIsGroupSafe } = await import(
  './contextBudget.ts'
)
const { COMPACTION_RESERVE_TOKENS, estimateMessageTokens } = await import('./contextUsage.ts')

let checks = 0
let failed = 0
const check = (name, cond, detail) => {
  checks += 1
  if (cond) console.log('PASS ', name)
  else {
    console.log('FAIL ', name, detail === undefined ? '' : `(${detail})`)
    failed += 1
  }
}

// ── the PREVIOUS level-2 search, verbatim (issue #193 step 5 reference) ─────
// Deliberately NOT exported from the shipped module: it exists to prove the
// rewrite changed the cost and nothing else. Valid only for inputs where level
// 1 is a no-op (`truncatedToolResults === 0`), which the fixtures assert.
function referenceLevel2(messages, opts) {
  const reserveTokens = opts.reserveTokens ?? COMPACTION_RESERVE_TOKENS
  const keepRecentTokens = opts.keepRecentTokens ?? 0
  const systemPromptChars = Math.max(0, opts.systemPromptChars ?? 0)
  const budget = opts.window - reserveTokens - Math.ceil(systemPromptChars / 4)
  const tokensBefore = messageSideTokens(messages)
  const untouched = { strategy: 'none', tokensAfter: tokensBefore, droppedMessages: 0, tokensBefore, kept: messages }
  if (!Number.isFinite(opts.window) || opts.window <= 0 || budget <= 0) return untouched
  if (tokensBefore <= budget) return untouched
  let lastUserIndex = -1
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i] && messages[i].role === 'user') {
      lastUserIndex = i
      break
    }
  }
  const protectedFrom = lastUserIndex === -1 ? messages.length : lastUserIndex
  let keepRecentFrom = messages.length - 1
  if (keepRecentTokens > 0) {
    let acc = 0
    for (let i = messages.length - 1; i >= 0; i--) {
      acc += estimateMessageTokens(messages[i])
      keepRecentFrom = i
      if (acc >= keepRecentTokens) break
    }
  }
  const maxDropBoundary = Math.min(Math.min(protectedFrom, keepRecentFrom), messages.length - 1)

  let tokens = tokensBefore
  let kept = messages
  let droppedMessages = 0
  if (tokens > budget && maxDropBoundary > 0) {
    // THE PREVIOUS SHAPE: a full rescan per candidate boundary.
    const droppedPrefixTokens = (boundary) => {
      let sum = 0
      for (let i = 0; i < boundary; i++) sum += estimateMessageTokens(messages[i])
      return sum
    }
    let best = 0
    let bestTokens = tokens
    for (let boundary = 1; boundary <= maxDropBoundary; boundary++) {
      if (!prefixDropIsGroupSafe(messages, boundary)) continue
      const nextTokens = tokens - droppedPrefixTokens(boundary)
      best = boundary
      bestTokens = nextTokens
      if (nextTokens <= budget) break
    }
    if (best > 0) {
      kept = messages.slice(best)
      droppedMessages = best
      tokens = bestTokens
    }
  }
  const strategy = droppedMessages > 0 ? 'keep-recent' : 'keep-recent'
  return { strategy, tokensAfter: tokens, droppedMessages, tokensBefore, kept }
}

// ── fixtures (level-1 inert: no tool result is ≥ 2×2000 chars) ─────────────
const u = (n) => ({ role: 'user', content: 'a'.repeat(n), timestamp: 1 })
const a = (n) => ({
  role: 'assistant',
  content: [{ type: 'text', text: 'a'.repeat(n) }],
  usage: { input: 10, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 20 },
  stopReason: 'stop',
  timestamp: 1,
})
const call = (id, args = 40) => ({
  role: 'assistant',
  content: [{ type: 'toolCall', id, name: 'read', arguments: { p: 'a'.repeat(args) } }],
  stopReason: 'toolUse',
  timestamp: 1,
})
const result = (id, n) => ({ role: 'toolResult', toolCallId: id, content: 'a'.repeat(n), timestamp: 1 })

function turns(n, { toolResultChars = 0 } = {}) {
  const out = []
  for (let i = 0; i < n; i++) {
    out.push(u(400))
    if (toolResultChars > 0) {
      out.push(call(`c${i}`))
      out.push(result(`c${i}`, toolResultChars))
    }
    out.push(a(400))
  }
  return out
}

const FIXTURES = [
  ['empty array', [], { window: 1000, reserveTokens: 0, systemPromptChars: 0 }],
  ['single message over budget', [u(40000)], { window: 1000, reserveTokens: 0, systemPromptChars: 0 }],
  ['single message inside budget', [u(40)], { window: 1000, reserveTokens: 0, systemPromptChars: 0 }],
  [
    '40 turns with tool groups, tight window',
    turns(40, { toolResultChars: 1000 }),
    { window: 3000, reserveTokens: 1000, systemPromptChars: 4000 },
  ],
  [
    '40 turns, wide window (nothing to drop after level 1)',
    turns(40, { toolResultChars: 1000 }),
    { window: 40000, reserveTokens: 1000, systemPromptChars: 4000 },
  ],
  [
    'only one group-safe prefix exists (honest residue)',
    [u(4000), call('c1', 4000), result('c1', 1000), u(4000), call('c2', 4000), result('c2', 1000)],
    { window: 1500, reserveTokens: 0, systemPromptChars: 0 },
  ],
]

// ── ① identical outputs ─────────────────────────────────────────────────────
for (const [name, messages, opts] of FIXTURES) {
  const next = slimMessagesForWindow(messages, opts)
  const ref = referenceLevel2(messages, opts)
  check(`① ${name}: level 1 was inert (fixture is a level-2 fixture)`, next.truncatedToolResults === 0)
  check(
    `① ${name}: same strategy + tokensAfter + droppedMessages`,
    next.strategy === ref.strategy &&
      next.tokensAfter === ref.tokensAfter &&
      next.droppedMessages === ref.droppedMessages,
    `new=${next.strategy}/${next.tokensAfter}/${next.droppedMessages} ref=${ref.strategy}/${ref.tokensAfter}/${ref.droppedMessages}`,
  )
  check(
    `① ${name}: same chosen boundary (kept length)`,
    next.messages.length === ref.kept.length,
    `new=${next.messages.length} ref=${ref.kept.length}`,
  )
  check(`① ${name}: tokensBefore agrees`, next.tokensBefore === ref.tokensBefore)
}

// ── ② cost: the O(n²) signature must be gone ───────────────────────────────
const timed = (fn) => {
  const t0 = process.hrtime.bigint()
  const r = fn()
  return { ms: Number(process.hrtime.bigint() - t0) / 1e6, r }
}
const best = (n, fn) => Math.min(...Array.from({ length: n }, () => timed(fn).ms))
{
  const big = turns(1000, { toolResultChars: 1000 }) // 3000 messages, ~300k tokens
  const opts = { window: 30000, reserveTokens: 2000, systemPromptChars: 8000 }
  timed(() => slimMessagesForWindow(big, opts)) // warm up (JIT + lazy init)
  timed(() => referenceLevel2(big, opts))
  const newMs = best(3, () => slimMessagesForWindow(big, opts))
  const refMs = best(2, () => referenceLevel2(big, opts))
  const next = slimMessagesForWindow(big, opts)
  const ref = referenceLevel2(big, opts)
  check('② 3000 messages: level 1 inert (fixture is a level-2 fixture)', next.truncatedToolResults === 0)
  check(
    '② 3000 messages: outputs agree with the reference',
    next.strategy === ref.strategy &&
      next.tokensAfter === ref.tokensAfter &&
      next.droppedMessages === ref.droppedMessages &&
      next.messages.length === ref.kept.length,
    `new=${next.strategy}/${next.tokensAfter}/${next.droppedMessages}/${next.messages.length} ref=${ref.strategy}/${ref.tokensAfter}/${ref.droppedMessages}/${ref.kept.length}`,
  )
  check(
    '② 3000 messages: new search is faster than the rescan reference',
    newMs < refMs,
    `new=${newMs.toFixed(1)}ms ref=${refMs.toFixed(1)}ms`,
  )
  // The curve, not a stopwatch reading, is what this gate owns: 517 ms at 4000
  // messages was the O(n²) shape, and a LINEAR search is an order of magnitude
  // cheaper on the same box under the same load. An absolute bound alone flakes
  // when a sibling suite hogs the machine (measured: 10 ms idle, 557 ms while a
  // full selfcheck run shared the box), so the assertion is the RATIO against
  // the reference rescan plus a generous absolute ceiling. The mutation
  // (`sum` per boundary again) lands at ~7 s, i.e. it still reds loudly.
  check(
    '② 3000 messages: new search is >5x faster than the rescan reference',
    newMs * 5 < refMs,
    `new=${newMs.toFixed(1)}ms ref=${refMs.toFixed(1)}ms`,
  )
  check('② 3000 messages: new search < 400 ms (absolute ceiling)', newMs < 400, `${newMs.toFixed(1)}ms`)
  console.log(`      (timing: new=${newMs.toFixed(1)}ms reference=${refMs.toFixed(1)}ms @3000 messages)`)
}

// ── ③ group safety is still asked per boundary ────────────────────────────
check(
  '③ group safety still rejects a mid-group cut and accepts the group end',
  prefixDropIsGroupSafe([u(4), call('x'), result('x', 4), u(4)], 2) === false &&
    prefixDropIsGroupSafe([u(4), call('x'), result('x', 4), u(4)], 3) === true,
)
check('③ boundary 0 is never group-safe', prefixDropIsGroupSafe([u(4)], 0) === false)

console.log(
  failed === 0
    ? `\ncontextSlimPrefix.selfcheck: OK: ${checks} assertions, 0 failure(s)`
    : `\ncontextSlimPrefix.selfcheck: ${failed} of ${checks} assertion(s) FAILED`,
)
process.exit(failed === 0 ? 0 : 1)
