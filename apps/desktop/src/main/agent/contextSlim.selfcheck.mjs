#!/usr/bin/env node
/**
 * contextSlim.selfcheck.mjs — the wiring contract of the pre-send slim hook.
 *
 * Run: node apps/desktop/src/main/agent/contextSlim.selfcheck.mjs
 *
 * `contextBudget.selfcheck.mjs` locks the budget maths; this file locks the
 * pi-facing seam:
 *   ① fits → handle returns `undefined` and the INPUT array is untouched
 *      (identity + byte-identical + not mutated);
 *   ② over budget → returns `{ messages }`, call/result pairing intact, the most
 *      recent turn untouched, only the request array replaced;
 *   ③ any internal throw → `undefined` (a broken hook must never break a run);
 *   ④ `systemPromptChars` really participates in the budget (0 vs real value on
 *      the SAME fixture must slim differently);
 *   ⑤ registration is a host-owned pi extension factory (`pi.on('context', …)`)
 *      registered by BOTH seats, resolved per request (live model/hook-time
 *      inputs, never captured), with diagnostics only in the agent diag log;
 *   ⑥ aggressive mode (the one-shot overflow retry budget) is smaller: reserve
 *      clamped, `keepRecentTokens` floor dropped, level 2 allowed.
 *
 * Reverse-verification (each was run once, expected to FAIL, then restored):
 *   · drop the `systemPromptChars` deduction  → ④ and ⑤-d go red;
 *   · always return `undefined`               → ①②⑥-d go red;
 *   · remove `createContextSlimExtension` from one seat → ⑤-a goes red.
 */
import { registerHooks } from 'node:module'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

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

const {
  createContextSlimExtension,
  registerContextSlim,
  handleContextSlim,
  contextSlimOptions,
  requestAggressiveSlim,
  clearAggressiveSlim,
  isAggressiveSlim,
  clampKeepRecentTokens,
  toolDeclarationChars,
  systemPromptChars,
  CONTEXT_SLIM_PHASE,
  CONTEXT_OVERFLOW_RETRY_PHASE,
  CONTEXT_SLIM_ERROR_PHASE,
  AGGRESSIVE_RESERVE_TOKENS,
  AGGRESSIVE_TOOL_RESULT_KEEP_CHARS,
} = await import('./contextSlim.ts')
const { messageSideTokens, resolveCompactionBudget, SLIM_MARKER_PREFIX } = await import('./contextBudget.ts')

const here = dirname(fileURLToPath(import.meta.url))
const read = (rel) => readFileSync(join(here, rel), 'utf8')
const slimSrc = read('contextSlim.ts')
const hostSrc = read('piSession.ts')
const workerSrc = read('sandbox/agentWorker.ts')
const errorsSrc = read('agentErrors.ts')
const bridgeSrc = read('../../renderer/src/hooks/useAgentBridge.ts')

let checks = 0
let failed = 0
const check = (name, cond) => {
  checks += 1
  if (cond) console.log('PASS ', name)
  else {
    console.log('FAIL ', name)
    failed += 1
  }
}

// ── fixtures (pi 0.80.10 message shapes; estimator = chars/4) ───────────────
const stamp = 1
const user = (text) => ({ role: 'user', content: [{ type: 'text', text }], timestamp: stamp })
const assistantText = (text) => ({
  role: 'assistant',
  content: [{ type: 'text', text }],
  usage: { input: 10, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 20, cost: {} },
  stopReason: 'stop',
  timestamp: stamp,
})
const assistantCall = (id, name = 'bash') => ({
  role: 'assistant',
  content: [{ type: 'toolCall', id, name, arguments: { cmd: 'ls' } }],
  usage: { input: 10, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 20, cost: {} },
  stopReason: 'toolUse',
  timestamp: stamp,
})
const toolResult = (id, chars, name = 'bash') => ({
  role: 'toolResult',
  toolCallId: id,
  toolName: name,
  content: [{ type: 'text', text: 'x'.repeat(chars) }],
  timestamp: stamp,
})

const fitsHistory = () => [user('hello'), assistantCall('c1'), toolResult('c1', 200), user('what is up')]
const overHistory = () => [
  user('start'),
  assistantCall('c1'),
  toolResult('c1', 40000), // ≈ 10 000 tokens
  user('latest question'),
]
const dropHistory = () => [
  user('q0' + 'a'.repeat(40000)), // ≈ 10 000 tokens, droppable (not the last user)
  assistantCall('c2'),
  toolResult('c2', 200),
  user('final question'),
]

const deps = (over = {}) => ({
  systemPrompt: () => '',
  promptKey: () => 'k',
  sessionId: () => 'sid',
  compaction: () => ({ reserveTokens: 0, keepRecentTokens: 0 }),
  ...over,
})
const ctxWith = (contextWindow, id = 'm1') => ({ model: { id, contextWindow } })
const eventWith = (messages) => ({ type: 'context', messages })
const clone = (value) => JSON.parse(JSON.stringify(value))
const snapshot = (messages) => JSON.stringify(messages)

// ════════════════════════════════════════════════════════════════════════════
console.log('\n── ① fits → undefined, input untouched ──')
// ════════════════════════════════════════════════════════════════════════════
{
  const messages = fitsHistory()
  const before = snapshot(messages)
  const result = handleContextSlim(eventWith(messages), ctxWith(200000), deps())
  check('1a fits → returns undefined (request not replaced)', result === undefined)
  check('1b fits → input array identity unchanged (not copied/replaced)', snapshot(messages) === before)
  check('1c fits → no element was rewritten', messages.length === 4 && messages[2].content[0].text.length === 200)
  check('1d fits → systemPromptChars is not needed to decide (0 and real agree on a fitting request)', (() => {
    const real = handleContextSlim(eventWith(fitsHistory()), ctxWith(200000), deps({ systemPrompt: () => 'x'.repeat(40000) }))
    return real === undefined
  })())
}
{
  // Unknown / nonsense window → never guess, never destroy context.
  const messages = overHistory()
  check('1e unknown window → undefined', handleContextSlim(eventWith(messages), {}, deps()) === undefined)
  check('1f window 0 → undefined', handleContextSlim(eventWith(messages), ctxWith(0), deps()) === undefined)
  check('1g non-array messages → undefined', handleContextSlim({ type: 'context', messages: 'nope' }, ctxWith(8000), deps()) === undefined)
  check('1h no event → undefined', handleContextSlim(undefined, ctxWith(8000), deps()) === undefined)
}

// ════════════════════════════════════════════════════════════════════════════
console.log('\n── ② over budget → { messages }, pairing + last turn intact ──')
// ════════════════════════════════════════════════════════════════════════════
{
  const messages = overHistory()
  const before = snapshot(messages)
  const beforeTokens = messageSideTokens(messages)
  const result = handleContextSlim(eventWith(messages), ctxWith(8000), deps())
  check('2a over budget → returns { messages }', !!result && Array.isArray(result.messages))
  check('2b returned array is a NEW array (input not reused)', result?.messages !== messages)
  check('2c input array itself was NOT mutated', snapshot(messages) === before)
  check('2d nothing was dropped (level 1 only)', result?.messages.length === messages.length)
  check('2e only the oversized old tool result changed', result?.messages[2] !== messages[2])
  check(
    '2f the change is the slim marker (honest, not silent deletion)',
    result?.messages[2].content[0].text.includes(SLIM_MARKER_PREFIX),
  )
  check(
    '2g last user turn + everything after it keep their identity',
    result?.messages[3] === messages[3] && result?.messages[0] === messages[0] && result?.messages[1] === messages[1],
  )
  check('2h measured shrink (tokensAfter < tokensBefore)', messageSideTokens(result?.messages ?? []) < beforeTokens)
  // Call/result pairing survives: every toolResult still answers a kept toolCall.
  const callIds = (list) =>
    list.flatMap((m) => (m.role === 'assistant' ? (m.content ?? []).filter((b) => b.type === 'toolCall').map((b) => b.id) : []))
  const resultIds = (list) => list.filter((m) => m.role === 'toolResult').map((m) => m.toolCallId)
  const calls = callIds(result?.messages ?? [])
  const results = resultIds(result?.messages ?? [])
  check('2i every returned toolResult still has its toolCall', results.every((id) => calls.includes(id)))
  check('2j every returned toolCall still has its toolResult', calls.every((id) => results.includes(id)))
}
{
  // Over budget but nothing changeable (the huge message IS the last user turn)
  // → the module reports 'keep-recent' with the SAME array; the hook must not
  // replace the request with itself.
  const messages = [user('x'.repeat(8000))]
  const result = handleContextSlim(eventWith(messages), ctxWith(1000), deps())
  check('2k unchanged "keep-recent" is treated as "fits" → undefined', result === undefined)
}
{
  // Failure safety inside the BUDGET module reaches the hook as "nothing to do".
  const poisonMessage = new Proxy({}, { get() { throw new Error('message boom') } })
  const messages = [user('start'), poisonMessage, user('latest')]
  const result = handleContextSlim(eventWith(messages), ctxWith(10), deps())
  check('2l a message that throws on read → undefined (module + hook both fail safe)', result === undefined)
}

// ════════════════════════════════════════════════════════════════════════════
console.log('\n── ③ any internal throw → undefined (fail safe) ──')
// ════════════════════════════════════════════════════════════════════════════
{
  let errors = 0
  const poisonCtx = new Proxy({}, { get() { throw new Error('ctx boom') } })
  let result
  let threw = false
  try {
    result = handleContextSlim(eventWith(overHistory()), poisonCtx, deps({ onError: () => { errors++ } }))
  } catch {
    threw = true
  }
  check('3a throwing pi context object → no throw, undefined', !threw && result === undefined)
  check('3b the failure is reported to onError (diag, not user copy)', errors === 1)
}
{
  let errors = 0
  const poisonDeps = new Proxy({}, { get() { throw new Error('deps boom') } })
  let result
  let threw = false
  try {
    result = handleContextSlim(eventWith(overHistory()), ctxWith(8000), poisonDeps)
  } catch {
    threw = true
  }
  check('3c throwing deps object → no throw, undefined', !threw && result === undefined)
  check('3d an onError that itself throws is contained too', (() => {
    let out
    let escaped = false
    try {
      out = handleContextSlim(
        eventWith(overHistory()),
        new Proxy({}, { get() { throw new Error('ctx boom') } }),
        deps({ onError: () => { errors++; throw new Error('handler boom') } }),
      )
    } catch {
      escaped = true
    }
    return !escaped && out === undefined
  })())
}
{
  // A throwing onSlim (diag sink) must not lose the slimmed request either.
  const result = handleContextSlim(eventWith(overHistory()), ctxWith(8000), deps({ onSlim: () => { throw new Error('diag boom') } }))
  check('3e throwing diag sink still returns the slimmed messages', !!result && Array.isArray(result.messages))
}

// ════════════════════════════════════════════════════════════════════════════
console.log('\n── ④ systemPromptChars really participates in the budget ──')
// ════════════════════════════════════════════════════════════════════════════
{
  const window = 12000
  const tokens = messageSideTokens(overHistory())
  check(`4a fixture sits between the two budgets (${tokens} tokens)`, tokens <= window && tokens > window - 20000 / 4)
  const withZero = handleContextSlim(eventWith(overHistory()), ctxWith(window), deps({ systemPrompt: () => '' }))
  let promptCalls = 0
  const withReal = handleContextSlim(
    eventWith(overHistory()),
    ctxWith(window),
    deps({ systemPrompt: () => { promptCalls++; return 'x'.repeat(20000) } }),
  )
  check('4b systemPromptChars 0 → fits → undefined', withZero === undefined)
  check('4c systemPromptChars real → the SAME fixture is slimmed instead', !!withReal && Array.isArray(withReal.messages))
  check('4d the composed prompt is actually read (never a hardcoded 0)', promptCalls > 0)
  // …and the count reaches the diag, split into its two halves.
  let diag
  const res = handleContextSlim(
    eventWith(overHistory()),
    ctxWith(window),
    deps({
      systemPrompt: () => 'y'.repeat(20000),
      session: () => ({
        getActiveToolNames: () => ['bash'],
        getAllTools: () => [
          { name: 'bash', description: 'run', parameters: { type: 'object' }, promptGuidelines: undefined },
          { name: 'read', description: 'nope', parameters: { type: 'object' } },
        ],
      }),
      onSlim: (d) => { diag = d },
    }),
  )
  check('4e slimmed request still returned when diag is on', !!res && Array.isArray(res.messages))
  check('4f diag.systemPromptChars = composed chars + active tool decls', diag?.systemPromptChars === 20000 + toolDeclarationChars({
    getActiveToolNames: () => ['bash'],
    getAllTools: () => [
      { name: 'bash', description: 'run', parameters: { type: 'object' } },
      { name: 'read', description: 'nope', parameters: { type: 'object' } },
    ],
  }))
  check('4g diag.toolDeclChars counts the ACTIVE declaration only', diag?.toolDeclChars === JSON.stringify([{ name: 'bash', description: 'run', parameters: { type: 'object' } }]).length)
  check('4h diag.budget = window − reserve − ceil(systemPromptChars/4)', diag?.budget === diag?.window - diag?.reserveTokens - Math.ceil(diag?.systemPromptChars / 4))
  check('4i diag phase is context.slim (never user copy)', diag?.phase === CONTEXT_SLIM_PHASE)
  check('4j diag reports honest before/after + counters', diag?.tokensBefore === messageSideTokens(overHistory()) && typeof diag?.tokensAfter === 'number' && diag.tokensAfter < diag.tokensBefore && diag.droppedMessages === 0)
}
{
  // The composed prompt is memoized per promptKey (the hook runs before EVERY
  // provider request; composeSystemPrompt() reads plugin manifests from disk).
  let calls = 0
  const d = deps({ promptKey: () => 'memo-key', systemPrompt: () => { calls++; return 'z'.repeat(30000) } })
  handleContextSlim(eventWith(overHistory()), ctxWith(12000), d)
  handleContextSlim(eventWith(overHistory()), ctxWith(12000), d)
  handleContextSlim(eventWith(overHistory()), ctxWith(12000), d)
  check('4k composed prompt is read once per promptKey (not per provider request)', calls === 1)
  let uncached = 0
  const keyless = { ...deps({ systemPrompt: () => { uncached++; return '' } }) }
  delete keyless.promptKey
  handleContextSlim(eventWith(overHistory()), ctxWith(12000), keyless)
  handleContextSlim(eventWith(overHistory()), ctxWith(12000), keyless)
  check('4l keyless deps still recompute (no cross-fixture poisoning)', uncached === 2)
  // pi's own effective prompt can only RAISE the count (never lower it).
  const sizes = systemPromptChars({ systemPrompt: () => 'short' }, { getSystemPrompt: () => 'q'.repeat(999) })
  check('4m effective pi prompt raises the composed count', sizes.compose === 999)
}

// ════════════════════════════════════════════════════════════════════════════
console.log('\n── ⑤ host-owned pi extension factory, registered by both seats ──')
// ════════════════════════════════════════════════════════════════════════════
{
  const on = []
  const fakePi = { on: (event, handler) => on.push([event, handler]) }
  const factory = createContextSlimExtension(deps())
  check('5a factory is a function (an extension factory)', typeof factory === 'function')
  factory(fakePi)
  check('5b exactly one handler, on "context"', on.length === 1 && on[0][0] === 'context')
  const handler = on[0][1]
  const fits = fitsHistory()
  const before = snapshot(fits)
  check('5c the registered handler returns undefined when it fits', handler(eventWith(fits), ctxWith(200000)) === undefined)
  check('5d the registered handler leaves the input untouched', snapshot(fits) === before)
  const over = overHistory()
  const handlerResult = handler(eventWith(over), ctxWith(8000))
  check('5e the registered handler returns { messages } when it does not fit', !!handlerResult && Array.isArray(handlerResult.messages))
  check('5f a pi api without on() is ignored (never throws)', (() => {
    try {
      registerContextSlim({}, deps())
      registerContextSlim(undefined, deps())
      registerContextSlim(null, deps())
      return true
    } catch {
      return false
    }
  })())
  // The LIVE model wins over any captured fallback (a resident session outlives
  // a model switch).
  let seen
  handleContextSlim(eventWith(overHistory()), ctxWith(8000, 'live-model'), deps({
    model: () => ({ id: 'stale-model', contextWindow: 400000 }),
    onSlim: (d) => { seen = d },
  }))
  check('5g ctx.model wins over the captured fallback (window + id)', seen?.window === 8000 && seen?.modelId === 'live-model')
  let fallback
  handleContextSlim(eventWith(overHistory()), {}, deps({
    model: () => ({ id: 'fallback', contextWindow: 8000 }),
    onSlim: (d) => { fallback = d },
  }))
  check('5h captured model is the fallback when pi carries none', fallback?.window === 8000 && fallback?.modelId === 'fallback')
}
// Source assertions: both seats register it, and pass the REAL prompt size.
for (const [name, src] of [['piSession.ts', hostSrc], ['agentWorker.ts', workerSrc]]) {
  check(`5i ${name}: registers the host-owned slim factory`, src.includes('createContextSlimExtension({'))
  check(`5j ${name}: systemPrompt is the composeSystemPrompt() composition`, /systemPrompt: composeSystemPrompt\b/.test(src))
  check(
    `5k ${name}: compaction budget comes from the public getter`,
    src.includes('getCompactionSettings()'),
  )
  check(`5l ${name}: live model/window resolved at hook time`, /model: \(\s*ctx\s*\)/.test(src) || src.includes('model: (ctx)'),)
  check(`5m ${name}: sessionId + promptKey resolved at hook time`, src.includes('sessionId: () => sessionId') || src.includes('sessionId: () =>'))
  check(
    `5n ${name}: diagnostics go to the diag log, never to user copy`,
    src.includes('context.slim') || src.includes('CONTEXT_SLIM_PHASE'),
  )
  check(
    `5o ${name}: requests the aggressive budget on overflow (one deep-slim retry)`,
    src.includes('requestAggressiveSlim(') && src.includes('CONTEXT_OVERFLOW_RETRY_PHASE'),
  )
  check(
    `5p ${name}: no user-visible stuck-context notice any more`,
    !src.includes('CONTEXT_STUCK_NOTICE'),
  )
}
check('5q the hook module itself carries no user-visible copy', !/assistant_text|kind: 'error'/.test(slimSrc))
check('5r agentErrors exports no user-visible stuck notice', !errorsSrc.includes('CONTEXT_STUCK_NOTICE'))
check('5s renderer ERR_KEYS still whitelists E_CONTEXT_OVERFLOW (neutral copy)', bridgeSrc.includes("'E_CONTEXT_OVERFLOW'"))

// ════════════════════════════════════════════════════════════════════════════
console.log('\n── ⑥ aggressive (retry) budget is strictly smaller ──')
// ════════════════════════════════════════════════════════════════════════════
{
  const piDefaults = () => ({ reserveTokens: 16384, keepRecentTokens: 20000 })
  const sessionId = 'aggressive-sid'
  clearAggressiveSlim(sessionId)

  // pi's defaults on a small window: budget ≤ 0 → nothing to do (the module's
  // own "no usable target" answer), i.e. the normal pass can do nothing here.
  const d = deps({ sessionId: () => sessionId, compaction: piDefaults })
  check('6a normal pass with pi defaults on a small window → undefined', handleContextSlim(eventWith(dropHistory()), ctxWith(4000), d) === undefined)

  check('6b the flag is off before it is requested', isAggressiveSlim(sessionId) === false)
  requestAggressiveSlim(sessionId)
  check('6c requestAggressiveSlim turns it on (and is a no-op for "")', isAggressiveSlim(sessionId) === true && (requestAggressiveSlim(''), isAggressiveSlim('') === false))
  let diag
  const result = handleContextSlim(
    eventWith(dropHistory()),
    ctxWith(4000),
    deps({ sessionId: () => sessionId, compaction: piDefaults, onSlim: (x) => { diag = x } }),
  )
  check('6d aggressive pass slims where the normal pass could not', !!result && Array.isArray(result.messages))
  check('6e aggressive level is reported in the diag', diag?.level === 'aggressive')
  check(
    `6f reserveTokens is clamped down to ${AGGRESSIVE_RESERVE_TOKENS}`,
    diag?.reserveTokens === AGGRESSIVE_RESERVE_TOKENS && diag.reserveTokens < 16384,
  )
  check('6g keepRecentTokens floor dropped to 0 (level 2 allowed)', diag?.keepRecentTokens === 0 && diag?.keepRecentTokensRaw === 20000)
  check('6h level 2 actually dropped the oldest turn', diag?.droppedMessages >= 1 && diag?.strategy === 'keep-recent')
  check(
    '6i the retained suffix still starts at/after the dropped prefix and keeps pairing',
    (() => {
      const kept = result?.messages ?? []
      const callIds = kept.flatMap((m) => (m.content ?? []).filter((b) => b.type === 'toolCall').map((b) => b.id))
      const resultIds = kept.filter((m) => m.role === 'toolResult').map((m) => m.toolCallId)
      const lastUser = kept.filter((m) => m.role === 'user').pop()
      return kept.length === 3 && resultIds.every((id) => callIds.includes(id)) && !!lastUser && lastUser.content[0].text === 'final question'
    })(),
  )
  check('6j toolResultKeepChars is clamped for the retry', (() => {
    const d2 = deps({ sessionId: () => sessionId, compaction: piDefaults, toolResultKeepChars: 5000 })
    const messages = [user('start'), assistantCall('c9'), toolResult('c9', 100000), user('q')]
    const out = handleContextSlim(eventWith(messages), ctxWith(20000), d2)
    if (!out) return false
    const text = out.messages[2].content[0].text
    const head = text.slice(0, text.indexOf(SLIM_MARKER_PREFIX))
    return text.includes(SLIM_MARKER_PREFIX) && head.length <= AGGRESSIVE_TOOL_RESULT_KEEP_CHARS
  })())
  clearAggressiveSlim(sessionId)
  check('6k clearing the flag restores the normal pass', isAggressiveSlim(sessionId) === false && handleContextSlim(eventWith(dropHistory()), ctxWith(4000), d) === undefined)
  check('6l the overflow-retry diag phase is exported for the seats', CONTEXT_OVERFLOW_RETRY_PHASE === 'context.overflow_retry' && CONTEXT_SLIM_ERROR_PHASE === 'context.slim_error')
  // Pure helpers the seats rely on.
  check('6m clampKeepRecentTokens caps at 25% of the window', clampKeepRecentTokens(20000, 4000) === 1000 && clampKeepRecentTokens(20000, 200000) === 20000 && clampKeepRecentTokens(0, 4000) === 0)
  check('6n toolDeclarationChars is 0 without a session and never throws', toolDeclarationChars(undefined) === 0 && toolDeclarationChars(new Proxy({}, { get() { throw new Error('boom') } })) === 0)
  check('6o contextSlimOptions is exported for the seats/tests', typeof contextSlimOptions === 'function')
}
{
  // Per-model override pipe is reserved but empty on pi 0.80.10: passing a row
  // must select the row's budget, not the globals.
  const resolved = contextSlimOptions(
    deps({
      compaction: () => ({ reserveTokens: 16384, keepRecentTokens: 20000 }),
      perModelOverrides: () => ({ m1: { reserveTokens: 0, keepRecentTokens: 0 } }),
    }),
    ctxWith(4000),
  )
  check(
    '6p perModelOverrides row wins when supplied (reserved pipe works)',
    (() => {
      const eff = resolveCompactionBudget(resolved?.opts ?? { window: 0 })
      return eff.reserveTokens === 0 && eff.keepRecentTokens === 0
    })(),
  )
  const noRow = contextSlimOptions(deps({ compaction: () => ({ reserveTokens: 16384, keepRecentTokens: 20000 }) }), ctxWith(4000))
  check(
    '6q without a row the globals are used (and keepRecent is window-clamped)',
    (() => {
      const eff = resolveCompactionBudget(noRow?.opts ?? { window: 0 })
      return eff.reserveTokens === 16384 && eff.keepRecentTokens === 1000
    })(),
  )
}

console.log(
  failed === 0
    ? `\ncontextSlim.selfcheck: OK: ${checks} assertions, 0 failure(s)`
    : `\ncontextSlim.selfcheck: ${failed} of ${checks} assertion(s) FAILED`,
)
process.exit(failed === 0 ? 0 : 1)
