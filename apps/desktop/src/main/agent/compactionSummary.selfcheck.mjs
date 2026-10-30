#!/usr/bin/env node
/**
 * compactionSummary.selfcheck.mjs — issue #193 wave 2 (steps 2 + 3).
 *
 * Run: node --import tsx apps/desktop/src/main/agent/compactionSummary.selfcheck.mjs
 *
 * THE DEFECT: pi's three compaction paths summarise ALL discarded history in ONE
 * request (`compaction.js:547-575`, no total cap) with the model that is
 * currently selected. On a long session that request overflows and the run dies;
 * on the overflow path the summariser is the model that just failed. The fix is
 * a `session_before_compact` handler that picks a model which can hold the
 * input, chunks when nothing can, and returns `undefined` (never `cancel`) when
 * it cannot do the job.
 *
 * WHAT THIS GATE PINS (the letters are the issue's own contract)
 *  (a) a 600k-token fixture produces N bounded requests, never one unbounded
 *      one: every request's input is under the budget AND the number of
 *      requests equals the number of slices;
 *  (b) the fold: slice 2's request carries slice 1's summary (marker present);
 *  (c) `pickCompactorModel` skips `exclude`, skips a model too small to hold the
 *      input, and returns null when nothing holds it;
 *  (d) `undefined` (never `{cancel:true}`) with no `ask`, with empty history,
 *      and when `ask` throws — three separate controls;
 *  (e) `{compaction:{…}}` carrying the preparation's exact `firstKeptEntryId`
 *      and `tokensBefore`, with exactly ONE diag row;
 *  (f) the falsifier: with the handler's `session_before_compact` registration
 *      removed, (e) goes red — run by the CLAIM harness below against a mutated
 *      copy of the module, never against the shipped file.
 * Plus two structural gates the port depends on:
 *  (g) `serializeForSummary` is byte-identical in LENGTH to pi's own
 *      `serializeConversation` on a fixture that covers every role pi maps
 *      (the estimate decides "does this model hold it" — an optimistic count
 *      silently re-creates the original overflow);
 *  (h) both seats register the handler (step 3), and the sandbox seat's is the
 *      SAME module (one code path, no duplicated summariser).
 */
import { readFileSync, writeFileSync, mkdtempSync, copyFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { registerHooks } from 'node:module'

registerHooks({
  resolve(specifier, context, nextResolve) {
    try {
      return nextResolve(specifier, context)
    } catch (err) {
      if (
        (specifier.startsWith('./') || specifier.startsWith('../')) &&
        !/\.(ts|mjs|cjs|js|json)$/.test(specifier)
      ) {
        return nextResolve(specifier + '.ts', context)
      }
      throw err
    }
  },
})

const HERE = dirname(fileURLToPath(import.meta.url))
const PI = '../../../../../node_modules/@earendil-works/pi-coding-agent/dist'

const {
  COMPACTION_SUMMARY_PHASE,
  MIN_SLICE_BUDGET_TOKENS,
  PREVIOUS_SUMMARY_MARKER,
  SUMMARIZER_PROMPT_RESERVE_TOKENS,
  canonicalCompactorModels,
  chunkMessages,
  createCompactionSummaryExtension,
  discardedHistory,
  estimateSummarizationInput,
  handleSessionBeforeCompact,
  largestCompactorModel,
  modelKey,
  normalizeCompactorModel,
  pickCompactorModel,
  registerCompactionSummary,
  serializeForSummary,
  sliceBudget,
  summarizeInSlices,
} = await import('./compactionSummary.ts')
const { tokenCost, textTokenCost } = await import('./contextUsage.ts')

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

// ── fixtures ────────────────────────────────────────────────────────────────
// chars/4 ASCII, so one "token" below is exactly 4 chars and every budget
// assertion is arithmetic, not a measurement.
const text = (tokens) => 'x'.repeat(Math.max(1, Math.round(tokens * 4)))
const user = (tokens) => ({ role: 'user', content: text(tokens), timestamp: 1 })
const assistant = (tokens) => ({
  role: 'assistant',
  content: [{ type: 'text', text: text(tokens) }],
  stopReason: 'stop',
  timestamp: 1,
})
const toolCall = (id, tokens) => ({
  role: 'assistant',
  content: [{ type: 'toolCall', id, name: 'read', arguments: { p: text(tokens) } }],
  stopReason: 'toolUse',
  timestamp: 1,
})
const toolResult = (id, tokens) => ({
  role: 'toolResult',
  toolCallId: id,
  content: [{ type: 'text', text: text(tokens) }],
  timestamp: 1,
})

/** A conversation of `turns` user/assistant pairs with a tool group each, sized
 *  to roughly `turns * 800` tokens (the shape the issue measured). */
function conversation(turns) {
  const out = []
  for (let i = 0; i < turns; i++) {
    out.push(user(200))
    out.push(toolCall(`c${i}`, 200))
    out.push(toolResult(`c${i}`, 200))
    out.push(assistant(200))
  }
  return out
}

const prep = (messages, extra = {}) => ({
  firstKeptEntryId: 'entry-42',
  tokensBefore: 612345,
  messagesToSummarize: messages,
  turnPrefixMessages: [],
  isSplitTurn: false,
  previousSummary: undefined,
  fileOps: { read: new Set(), written: new Set(), edited: new Set() },
  settings: { enabled: true, reserveTokens: 16384, keepRecentTokens: 20000 },
  ...extra,
})

/**
 * Drive a module's handler the way pi does: through an extension api, dispatched
 * by EVENT NAME (`ExtensionRunner.emit` iterates the handlers registered for
 * `event.type`; the last non-undefined `session_before_*` result wins). Every
 * assertion below that asserts a compaction result therefore depends on the
 * registration itself — which is what makes the (f) falsifier bite.
 */
async function dispatchCompact(mod, event, deps) {
  const registry = new Map()
  const pi = { on: (name, fn) => registry.set(name, [...(registry.get(name) ?? []), fn]) }
  mod.registerCompactionSummary(pi, deps)
  let result
  for (const handler of registry.get('session_before_compact') ?? []) {
    const r = await handler({ ...event, type: 'session_before_compact' })
    if (r) result = r
  }
  return result
}

// ── (g) the serialization port matches pi's own function ───────────────────
{
  const piUtils = await import(`${PI}/core/compaction/utils.js`)
  const portFixture = [
    user(3),
    assistant(2),
    toolCall('c1', 2),
    toolResult('c1', 3),
    { role: 'user', content: [{ type: 'text', text: 'zz' }, { type: 'image', data: 'x' }], timestamp: 1 },
    { role: 'bashExecution', command: 'ls -la', output: 'a b c', exitCode: 0, timestamp: 1 },
    { role: 'custom', customType: 'note', content: 'a custom note', display: true, timestamp: 1 },
    { role: 'compactionSummary', summary: 'old summary', tokensBefore: 10, timestamp: 1 },
    { role: 'branchSummary', summary: 'branch summary', fromId: 'x', timestamp: 1 },
    // a tool result big enough to hit pi's 2000-char cap
    toolResult('c2', 2000),
  ]
  // pi's own pipeline, verbatim: convertToLlm (custom roles → user) then serialize.
  const { convertToLlm } = await import(`${PI}/core/messages.js`)
  const piSerialized = piUtils.serializeConversation(convertToLlm(portFixture))
  const ours = serializeForSummary(portFixture)
  check(
    '(g) serializeForSummary length === pi serializeConversation length',
    ours.length === piSerialized.length,
    `ours=${ours.length} pi=${piSerialized.length}`,
  )
  check('(g) serializeForSummary is byte-identical to pi', ours === piSerialized)
  check(
    '(g) the tool-result cap is applied (2000 chars, pi utils.js:74)',
    ours.includes('more characters truncated'),
  )
}

// ── (a) 600k-token fixture → N bounded requests ────────────────────────────
{
  const messages = conversation(750) // ~600k tokens
  const preparation = prep(messages)
  const est = estimateSummarizationInput(preparation)
  check(
    '(a) fixture is ≥600k tokens of discarded history',
    est.tokens >= 600_000,
    `${est.tokens} tokens`,
  )

  const model = { provider: 'p', id: 'small', contextWindow: 200_000 }
  const budget = sliceBudget(model.contextWindow, 16_384)
  check('(a) budget = window − reserve − 2000, floored at 2000', budget === 200_000 - 16_384 - 2000, `${budget}`)
  check('(a) budget floor holds for a nonsense window', sliceBudget(0) === MIN_SLICE_BUDGET_TOKENS)

  const slices = chunkMessages(messages, budget)
  const seen = []
  const ask = async (system, userText) => {
    seen.push({ system, userText })
    return `summary ${seen.length}`
  }
  const result = await summarizeInSlices({ messages, model, ask, budgetTokens: budget })
  check('(a) the number of requests equals the number of slices', seen.length === slices.length, `${seen.length} vs ${slices.length}`)
  check('(a) more than one request was made (never ONE unbounded request)', seen.length > 1, `${seen.length}`)
  // A request = the conversation budget PLUS the summariser's own system prompt,
  // and both of those live inside window − reserve (that is what sliceBudget
  // subtracts). Asserting against the conversation budget alone would fail on
  // the ~150-token system prompt, which is not a defect.
  check(
    '(a) every request input is under the window minus pi reserve',
    result.requests.every((r) => r.inputTokens < 200_000 - 16_384),
    `max=${Math.max(...result.requests.map((r) => r.inputTokens))} usable=${200_000 - 16_384}`,
  )
  check(
    '(a) every request input is under budget + the prompt room',
    result.requests.every((r) => r.inputTokens < budget + SUMMARIZER_PROMPT_RESERVE_TOKENS),
    `max=${Math.max(...result.requests.map((r) => r.inputTokens))} bound=${budget + SUMMARIZER_PROMPT_RESERVE_TOKENS}`,
  )
  check(
    '(a) the raw serialized history alone would NOT fit one request',
    estimateSummarizationInput(preparation).tokens > budget,
  )
  check('(a) every slice is under the budget (or is one lone message)', slices.every((s) => {
    const tokens = textTokenCost(serializeForSummary(s))
    return tokens <= budget || s.length === 1
  }))
  check(
    '(a) every slice boundary is a legal one (user/assistant, no toolCall carrier)',
    slices.slice(1).every((s) => {
      const first = s[0]
      return first.role === 'user' || first.role === 'assistant'
    }),
  )
  check(
    '(a) a tool call and its result never straddle a boundary',
    (() => {
      for (let i = 1; i < slices.length; i++) {
        const first = slices[i][0]
        if (first.role === 'toolResult') return false
        const last = slices[i - 1][slices[i - 1].length - 1]
        if (last.role === 'assistant' && (last.content || []).some((b) => b.type === 'toolCall')) return false
      }
      return true
    })(),
  )
  check('(a) chunkMessages never loses or duplicates a message', slices.reduce((n, s) => n + s.length, 0) === messages.length)
  check(
    '(a) every request also fits the MODEL window (window − reserve), not just the slice budget',
    result.requests.every((r) => r.inputTokens < 200_000 - 16_384),
    `max=${Math.max(...result.requests.map((r) => r.inputTokens))} usable=${200_000 - 16_384}`,
  )
  check(
    '(a) the slices really are the ones sent (one slice per request, in order)',
    result.slices.length === result.requests.length &&
      result.slices.every((s, i) => s.length === result.requests[i].messages),
  )
  check('(a) chunks count reported to the diag equals the requests', result.chunks === seen.length)
}

// the fold cannot push a later request past the window either: a run of
// slices whose summaries are LONG still produces bounded requests.
// The summary a model returns can be as big as it likes; it rides on EVERY later
// request, so an uncharged fold re-creates the original defect one slice later.
// The window here is deliberately tight so the fold dominates the budget.
{
  const messages = conversation(40)
  const WINDOW = 24_000
  const RESERVE = 16_384
  const model = { provider: 'p', id: 'small', contextWindow: WINDOW }
  const budget = sliceBudget(WINDOW, RESERVE) // 5616
  let n = 0
  const result = await summarizeInSlices({
    messages,
    model,
    ask: async () => {
      n += 1
      // ~5000 tokens of summary against a 5616-token conversation budget.
      return `SUMMARY-${n} ` + 'z'.repeat(20_000)
    },
    budgetTokens: budget,
  })
  check('(a) a long fold forces more slices (not a bigger request)', result.chunks > 1, `${result.chunks}`)
  check(
    '(a) with a long fold every request STILL fits the model window',
    result.requests.every((r) => r.inputTokens < WINDOW - RESERVE),
    `max=${Math.max(...result.requests.map((r) => r.inputTokens))} usable=${WINDOW - RESERVE}`,
  )
}

// one lone oversized message passes through alone (pi's own truncation applies)
{
  const huge = assistant(50_000)
  const slices = chunkMessages([user(10), huge, user(10)], 1000)
  check(
    '(a) a single message over the budget is passed through alone',
    slices.some((s) => s.length === 1 && s[0] === huge),
    slices.map((s) => s.length).join(','),
  )
}

// ── (b) the fold ───────────────────────────────────────────────────────────
{
  const messages = [user(3000), assistant(3000), user(3000), assistant(3000)]
  const requests = []
  const ask = async (system, userText) => {
    requests.push({ system, userText })
    return requests.length === 1 ? 'FIRST-SUMMARY-MARKER' : 'SECOND-SUMMARY'
  }
  const result = await summarizeInSlices({
    messages,
    model: { provider: 'p', id: 'm', contextWindow: 100_000 },
    ask,
    budgetTokens: 4000,
  })
  check('(b) the fixture produced at least two slices', requests.length >= 2, `${requests.length}`)
  const second = requests[1]?.userText ?? ''
  check(
    '(b) slice 2 carries slice 1 as "## Previous summary"',
    second.includes(PREVIOUS_SUMMARY_MARKER) && second.includes('FIRST-SUMMARY-MARKER'),
  )
  check(
    '(b) slice 2 uses the UPDATE instruction, slice 1 the initial one',
    second.includes('NEW conversation messages to incorporate') &&
      !(requests[0]?.userText ?? '').includes(PREVIOUS_SUMMARY_MARKER),
  )
  check('(b) the result is ONE summary (the last fold), not N stapled', result.summary === 'SECOND-SUMMARY')
  check(
    '(b) the result carries no marker plumbing',
    !result.summary.includes(PREVIOUS_SUMMARY_MARKER) && result.summary === 'SECOND-SUMMARY',
  )
  check(
    '(b) the same system prompt (pi summarizer) on every slice',
    requests.length > 0 && requests.every((r) => r.system === requests[0].system),
  )
  check('(b) an incoming previousSummary is folded into slice 1', await (async () => {
    const first = []
    await summarizeInSlices({
      messages: [user(10)],
      model: { provider: 'p', id: 'm', contextWindow: 100_000 },
      ask: async (_s, userText) => {
        first.push(userText)
        return 'x'
      },
      budgetTokens: 4000,
      previousSummary: 'CARRIED-IN',
    })
    return (first[0] ?? '').includes(PREVIOUS_SUMMARY_MARKER) && (first[0] ?? '').includes('CARRIED-IN')
  })())
}

// ── (c) pickCompactorModel ─────────────────────────────────────────────────
{
  const preparation = prep(conversation(50), { tokensBefore: 40000 })
  const needed = estimateSummarizationInput(preparation).tokens
  const small = { provider: 'p', id: 'tiny', contextWindow: 8000 }
  const big = { provider: 'p', id: 'big', contextWindow: 200_000 }
  const key = (m) => (m ? `${m.provider}/${m.id}` : 'null')
  check('(c) fixture input is bigger than the small model window', needed > 8000, `${needed}`)
  check('(c) skips a model too small to hold the input', key(pickCompactorModel([small, big], preparation)) === 'p/big')
  check(
    '(c) skips the EXCLUDED model even when it holds the input',
    key(pickCompactorModel([big, { provider: 'q', id: 'other', contextWindow: 200_000 }], preparation, 'p/big')) === 'q/other',
  )
  check('(c) returns null when NOTHING holds it', pickCompactorModel([small], preparation) === null)
  check('(c) returns null for an empty candidate list', pickCompactorModel([], preparation) === null)
  check('(c) returns null for null/undefined candidates', pickCompactorModel(null, preparation) === null && pickCompactorModel(undefined, preparation) === null)
  check('(c) a model with no contextWindow never holds it', pickCompactorModel([{ provider: 'p', id: 'w', contextWindow: 0 }], preparation) === null)
  check(
    '(c) host ORDER is honoured (first holder wins)',
    key(pickCompactorModel([big, { provider: 'z', id: 'z', contextWindow: 500_000 }], preparation)) === 'p/big',
  )
  check(
    '(c) exclusion matches on provider/id, not on id alone',
    key(pickCompactorModel([big], preparation, 'other/big')) === 'p/big',
  )
  check('(c) largest fallback picks the widest usable window', key(largestCompactorModel([small, big])) === 'p/big')
  check('(c) largest fallback honours exclude', key(largestCompactorModel([big, small], 'p/big')) === 'p/tiny')
  check('(c) the CJK input is counted with the shared classifier', (() => {
    const han = prep([{ role: 'user', content: '汉'.repeat(1000), timestamp: 1 }])
    const est = estimateSummarizationInput(han)
    // 1000 Han chars must cost ≥1000 tokens (never chars/4 = 250).
    return est.tokens >= 1000 && tokenCost({ ascii: 0, wide: 1000 }) === 1000
  })())
}

// ── (d) the three "return undefined, never cancel" controls ───────────────
{
  const preparation = prep(conversation(4))
  const event = { preparation, reason: 'overflow', willRetry: true, branchEntries: [], signal: undefined }

  const noAsk = await handleSessionBeforeCompact(event, {})
  check('(d1) no ask → undefined', noAsk === undefined)
  check('(d1) no ask → not a cancel result', !(noAsk && noAsk.cancel))

  const empty = await handleSessionBeforeCompact(
    { ...event, preparation: prep([]) },
    { ask: async () => 'x', candidates: () => [{ provider: 'p', id: 'm', contextWindow: 200_000 }] },
  )
  check('(d2) empty history → undefined', empty === undefined)
  check('(d2) empty history → not a cancel result', !(empty && empty.cancel))

  let threw = false
  const boom = await handleSessionBeforeCompact(event, {
    ask: async () => {
      threw = true
      throw new Error('provider exploded')
    },
    candidates: () => [{ provider: 'p', id: 'm', contextWindow: 200_000 }],
  })
  check('(d3) ask throws → the ask really ran', threw)
  check('(d3) ask throws → undefined', boom === undefined)
  check('(d3) ask throws → not a cancel result', !(boom && boom.cancel))

  // and the failure is visible: a failed run must not look like "pi did it".
  const rows = []
  await handleSessionBeforeCompact(event, { onDiag: (r) => rows.push(r) })
  check('(d4) a fallback still appends exactly one diag row', rows.length === 1)
  check(
    '(d4) the fallback row says ok:false and why',
    rows[0]?.ok === false && rows[0]?.error === 'no_ask',
    JSON.stringify(rows[0]),
  )

  const noModel = await handleSessionBeforeCompact(event, {
    ask: async () => 'x',
    candidates: () => [],
  })
  check('(d5) no usable model → undefined', noModel === undefined)
}

// ── (e) success shape + exactly one diag row ───────────────────────────────
{
  const rows = []
  const preparation = prep(conversation(200), {
    firstKeptEntryId: 'entry-kept-exactly-this-one',
    tokensBefore: 917_233,
  })
  // Dispatch by EVENT NAME (pi's own path), so (e) depends on the registration.
  const result = await dispatchCompact(
    { registerCompactionSummary },
    { preparation, reason: 'threshold', willRetry: false, branchEntries: [], signal: undefined },
    {
      ask: async () => 'THE-ONE-SUMMARY',
      candidates: () => [{ provider: 'p', id: 'big', contextWindow: 1_000_000 }],
      sessionId: 'sess-1',
      runId: 'run-1',
      onDiag: (r) => rows.push(r),
    },
  )
  check(
    '(e) returns {compaction:{…}} with the exact firstKeptEntryId',
    result?.compaction?.firstKeptEntryId === 'entry-kept-exactly-this-one',
    JSON.stringify(result?.compaction?.firstKeptEntryId),
  )
  check(
    '(e) carries the exact tokensBefore from the preparation',
    result?.compaction?.tokensBefore === 917_233,
    `${result?.compaction?.tokensBefore}`,
  )
  check('(e) carries the summary', result?.compaction?.summary === 'THE-ONE-SUMMARY')
  check('(e) is NOT a cancel result', !(result && result.cancel))
  check('(e) exactly ONE diag row', rows.length === 1, `${rows.length}`)
  check('(e) the diag row has the documented fields', (() => {
    const r = rows[0] ?? {}
    return (
      !!r &&
      r.phase === COMPACTION_SUMMARY_PHASE &&
      r.reason === 'threshold' &&
      r.willRetry === false &&
      r.model === 'p/big' &&
      typeof r.chunks === 'number' &&
      typeof r.inputTokens === 'number' &&
      r.ok === true &&
      r.error === undefined
    )
  })(), JSON.stringify(rows[0]))
  check('(e) the true reason/willRetry are labelled, behaviour identical', rows[0]?.reason === 'threshold')

  // ── file bookkeeping survives, like pi's own compact() ──────────────────
  // pi appends `<read-files>`/`<modified-files>` AND stores both lists in
  // `details`, where the NEXT compaction reads them back. A summary without
  // them silently forgets which files the session touched.
  {
    const rows2 = []
    const withOps = prep(conversation(3), {
      fileOps: {
        read: new Set(['/w/b.md', '/w/a.md', '/w/edited.ts']),
        written: new Set(['/w/new.ts']),
        edited: new Set(['/w/edited.ts']),
      },
    })
    const r = await handleSessionBeforeCompact(
      { preparation: withOps, reason: 'manual', willRetry: false, branchEntries: [], signal: undefined },
      {
        ask: async () => 'SUMMARY',
        candidates: () => [{ provider: 'p', id: 'big', contextWindow: 1_000_000 }],
        onDiag: (row) => rows2.push(row),
      },
    )
    const summary = r?.compaction?.summary ?? ''
    check('(e6) the summary carries <read-files>', /<read-files>\n\/w\/a\.md\n\/w\/b\.md\n<\/read-files>/.test(summary), summary)
    check('(e7) the summary carries <modified-files>', /<modified-files>\n\/w\/edited\.ts\n\/w\/new\.ts\n<\/modified-files>/.test(summary), summary)
    check('(e8) a read file that was later edited is NOT listed as read-only', !/<read-files>[\s\S]*\/w\/edited\.ts[\s\S]*<\/read-files>/.test(summary))
    check('(e9) details carries the same lists for the next compaction',
      JSON.stringify(r?.compaction?.details) ===
        JSON.stringify({ readFiles: ['/w/a.md', '/w/b.md'], modifiedFiles: ['/w/edited.ts', '/w/new.ts'] }),
      JSON.stringify(r?.compaction?.details))
    const none = await handleSessionBeforeCompact(
      { preparation: prep(conversation(3)), reason: 'manual', willRetry: false, branchEntries: [], signal: undefined },
      {
        ask: async () => 'PLAIN',
        candidates: () => [{ provider: 'p', id: 'big', contextWindow: 1_000_000 }],
      },
    )
    check('(e10) empty fileOps → no trailer, empty details lists',
      none?.compaction?.summary === 'PLAIN' &&
        JSON.stringify(none?.compaction?.details) === JSON.stringify({ readFiles: [], modifiedFiles: [] }),
      JSON.stringify(none?.compaction))
  }

  // identical behaviour for all three reasons + willRetry variants
  for (const reason of ['manual', 'threshold', 'overflow']) {
    for (const willRetry of [true, false]) {
      const seen = []
      const r = await handleSessionBeforeCompact(
        { preparation, reason, willRetry, branchEntries: [], signal: undefined },
        {
          ask: async () => 'S',
          candidates: () => [{ provider: 'p', id: 'big', contextWindow: 1_000_000 }],
          onDiag: (x) => seen.push(x),
        },
      )
      check(
        `(e) ${reason}/willRetry=${willRetry}: same compaction shape, one row labelled ${reason}`,
        r?.compaction?.firstKeptEntryId === 'entry-kept-exactly-this-one' &&
          seen.length === 1 &&
          seen[0]?.reason === reason &&
          seen[0]?.willRetry === willRetry,
      )
    }
  }

  // split turn: the turn-prefix messages are part of the discarded history
  const split = prep(conversation(3), {
    isSplitTurn: true,
    turnPrefixMessages: [user(200), assistant(200)],
  })
  check(
    '(a) turnPrefixMessages are part of the summarised history',
    discardedHistory(split).length === discardedHistory(prep(conversation(3))).length + 2,
  )
  const splitRows = []
  const splitResult = await handleSessionBeforeCompact(
    { preparation: split, reason: 'threshold', willRetry: false },
    {
      ask: async (_s, u) => (u.includes('turn') ? 'S' : 'S'),
      candidates: () => [{ provider: 'p', id: 'big', contextWindow: 1_000_000 }],
      onDiag: (r) => splitRows.push(r),
    },
  )
  check('(a) the split-turn history is summarised, one diag row', splitResult !== undefined && splitRows.length === 1)
}

// ── the pi seam: registration is by event name, and the factory is it ─────
{
  const handlers = new Map()
  const fakePi = { on: (name, fn) => handlers.set(name, fn) }
  registerCompactionSummary(fakePi, { ask: async () => 'x' })
  check('(f-pre) registerCompactionSummary registers session_before_compact', handlers.has('session_before_compact'))
  const handlers2 = new Map()
  createCompactionSummaryExtension({ ask: async () => 'x' })({ on: (n, f) => handlers2.set(n, f) })
  check('(f-pre) the extension factory registers the same event', handlers2.has('session_before_compact'))
  check('(f-pre) a pi without .on does not throw', (() => {
    try {
      registerCompactionSummary({}, {})
      registerCompactionSummary(null, {})
      return true
    } catch {
      return false
    }
  })())
}

// ── (f) FALSIFIER: remove the registration → (e) goes red ──────────────────
// The mutation is applied to a COPY of the real module inside a temp dir (the
// shipped file is never touched by the gate; the same one-line revert is also
// run against the real file by hand and quoted in the report), and the copy is
// driven through the SAME dispatch + SAME (e) assertions.
{
  const dir = mkdtempSync(join(tmpdir(), 'issue193-wave2-'))
  let mutatedResult
  let shippedResult
  let mutationApplied = false
  try {
    const realPath = join(HERE, 'compactionSummary.ts')
    const copyPath = join(dir, 'compactionSummary.ts')
    const real = readFileSync(realPath, 'utf8')
    copyFileSync(realPath, copyPath)
    // The copy is driven exactly as shipped, so its runtime dependency comes
    // along (`./types` is a type-only import and tsx erases it).
    copyFileSync(join(HERE, 'contextUsage.ts'), join(dir, 'contextUsage.ts'))
    // ONE-LINE REVERT: the event name the handler registers under, so pi never
    // dispatches it and pi's own single-request summarisation runs instead.
    const mutated = real.replace(
      "    'session_before_compact',\n",
      "    'session_before_compact_NO_LONGER_REGISTERED',\n",
    )
    mutationApplied = mutated !== real
    check('(f) the one-line revert exists in the real module', mutationApplied, 'registration line not matched')
    if (mutationApplied) {
      writeFileSync(copyPath, mutated, 'utf8')
      const mutatedModule = await import(copyPath)
      const prepForF = prep(conversation(4), {
        firstKeptEntryId: 'entry-kept-exactly-this-one',
        tokensBefore: 917_233,
      })
      const deps = {
        ask: async () => 'THE-ONE-SUMMARY',
        candidates: () => [{ provider: 'p', id: 'big', contextWindow: 1_000_000 }],
        onDiag: () => {},
      }
      const event = {
        preparation: prepForF,
        reason: 'threshold',
        willRetry: false,
        branchEntries: [],
        signal: undefined,
      }
      mutatedResult = await dispatchCompact(mutatedModule, event, deps)
      shippedResult = await dispatchCompact({ registerCompactionSummary }, event, deps)
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
  check(
    '(f) RED: with the session_before_compact registration removed, (e) yields no compaction',
    mutationApplied && mutatedResult === undefined,
    `mutated=${JSON.stringify(mutatedResult)}`,
  )
  check(
    '(f) GREEN: the shipped module yields {compaction:{…}} through the same dispatch',
    shippedResult?.compaction?.firstKeptEntryId === 'entry-kept-exactly-this-one' &&
      shippedResult?.compaction?.tokensBefore === 917_233 &&
      shippedResult?.compaction?.summary === 'THE-ONE-SUMMARY',
    JSON.stringify(shippedResult),
  )
}

// ── (h) both seats register the handler (step 3) ──────────────────────────
{
  const read = (p) => readFileSync(join(HERE, p), 'utf8')
  const host = read('piSession.ts')
  const worker = read('sandbox/agentWorker.ts')
  const child = read('childSession.ts')
  // The registration is an UNCONDITIONAL `factories.push(createCompactionSummaryExtension({…}))`
  // — asserted as that exact statement shape, so the one-line revert
  // `factories.push(` → `void (` (extension built, never registered) reds here
  // even though every identifier is still present in the file.
  const PUSH_HOST = /\n  factories\.push\(\n    createCompactionSummaryExtension\(/
  check(
    '(h) piSession.ts imports the shared module',
    /from '\.\/compactionSummary'/.test(host) && PUSH_HOST.test(host),
  )
  check(
    '(h) piSession.ts registers it in the SAME factories list, AFTER the slim extension',
    PUSH_HOST.test(host) &&
      host.indexOf('createContextSlimExtension(') < host.indexOf('    createCompactionSummaryExtension({'),
  )
  check(
    '(h) agentWorker.ts imports the SAME module (one code path, not a copy)',
    /from '\.\.\/compactionSummary'/.test(worker) && PUSH_HOST.test(worker),
  )
  check(
    '(h) agentWorker.ts registers it AFTER the slim extension',
    PUSH_HOST.test(worker) &&
      worker.indexOf('createContextSlimExtension(') < worker.indexOf('    createCompactionSummaryExtension({'),
  )
  check(
    '(h) neither seat implements its own summariser (no local generateSummary/serializeConversation)',
    !/function serializeConversation/.test(host) && !/function serializeConversation/.test(worker),
  )
  check(
    '(h) both seats resolve the transcript model so its window is real (never a bare id)',
    // the transcript stores only {providerId, modelId}; a candidate without a
    // contextWindow can never "hold" the input, which would silently demote
    // every in-process compaction to the chunking fallback.
    /const prev = lastAssistantModelFromEntries\(sessionManager\.getBranch\(\)\)\n\s+if \(prev\) raw\.push\(resolveModel\(modelRuntime, prev\.providerId, prev\.modelId\)\)/.test(
      host,
    ) &&
      /const prev = lastAssistantModelFromEntries\(sessionManager\.getBranch\(\)\)\n\s+if \(prev\) raw\.push\(resolveModel\(modelRuntime, prev\.providerId, prev\.modelId\)\)/.test(
        worker,
      ),
  )
  check(
    '(h) both seats supply the host-ordered candidate list at HOOK time',
    /candidates: \(\) => compactorCandidates\(\),/.test(host) &&
      /candidates: \(\) => compactorCandidates\(\),/.test(worker),
  )
  check(
    '(h) both seats exclude the model the switch heads TO (pendingCompactorExclude = modelKey(target))',
    /pendingCompactorExclude = modelKey\(target\)/.test(host) &&
      /pendingCompactorExclude = modelKey\(target\)/.test(worker) &&
      /exclude: \(\) => pendingCompactorExclude/.test(host) &&
      /exclude: \(\) => pendingCompactorExclude/.test(worker),
  )
  check(
    '(h) both seats build the ask on their OWN runtime (no host refineOnceLlm in the worker)',
    /makeRuntimeAsk\(modelRuntime/.test(host) &&
      /makeRuntimeAsk\(modelRuntime/.test(worker) &&
      !/from '(\.\.\/)+refineOnceLlm'/.test(worker),
  )
  check(
    '(h) both seats pass reserveTokens from pi live compaction settings',
    /reserveTokens: \(\) => settingsManager\.getCompactionSettings\(\)\.reserveTokens/.test(host) &&
      /reserveTokens: \(\) => settingsManager\.getCompactionSettings\(\)\.reserveTokens/.test(worker),
  )
  check(
    '(h) both seats append the diag row to their own seat sink',
    /onDiag: \(row\) => appendDiag\(dataRoot/.test(host) &&
      /onDiag: \(row\) => workerAppendDiag\(/.test(worker),
  )
  check('(h) childSession.ts installs no compaction handler (documented skip)', !child.includes('createCompactionSummaryExtension'))
}

// ── canonicalCompactorModels (host list order) ────────────────────────────
{
  const current = { provider: 'p', id: 'current', contextWindow: 128_000 }
  const fromTranscript = { provider: 'p', id: 'prev', contextWindow: 1_000_000 }
  const largest = { provider: 'q', id: 'huge', contextWindow: 2_000_000 }
  const list = canonicalCompactorModels([current, null, fromTranscript, current, largest])
  check('(c) canonical list keeps host ORDER', list.map(modelKey).join('|') === 'p/current|p/prev|q/huge', list.map(modelKey).join('|'))
  check('(c) canonical list drops null/duplicate entries', list.length === 3)
  check('(c) normalizeCompactorModel rejects an unidentified model', normalizeCompactorModel({ id: 'x' }) === null)
  check('(c) normalizeCompactorModel keeps a real model', normalizeCompactorModel(current)?.contextWindow === 128_000)
}

console.log(
  failed === 0
    ? `\ncompactionSummary.selfcheck: OK: ${checks} assertions, 0 failure(s)`
    : `\ncompactionSummary.selfcheck: ${failed} of ${checks} assertion(s) FAILED`,
)
process.exit(failed === 0 ? 0 : 1)
