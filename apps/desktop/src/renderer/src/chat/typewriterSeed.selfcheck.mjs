// Run: node apps/desktop/src/renderer/src/chat/typewriterSeed.selfcheck.mjs
//
// Real-streaming contract (2026-08): the fake per-char typewriter is REMOVED.
// assistant_text deltas render directly as they arrive (MdSafe); thinking pane
// streams raw text with stick-bottom; no animation, no answer-gating.

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const src = readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'MessageBubble.tsx'), 'utf8')

// 1. Fake typewriter hook is gone.
assert.equal(src.includes('useTypewriter'), false, 'useTypewriter must be removed (real streaming)')
assert.equal(src.includes('caughtUp'), false, 'no caughtUp char-catch-up state')
console.log('PASS no fake typewriter hook')

// 2. Assistant answer renders markdown directly — every path renders MdSafe with
//    no gated `shown` prefix.
const answerFn = src.slice(src.indexOf('function AssistantAnswer'), src.indexOf('function isNewestAssistant'))
assert.ok(answerFn.length > 0, 'AssistantAnswer not found')
assert.match(answerFn, /<MdSafe text=\{text\} \/>/, 'answer must render full text via MdSafe')
assert.equal(answerFn.includes('shown'), false, 'answer must not use typewriter shown')
console.log('PASS real streaming answer')

// 3. No answer-gating: bodyBlock renders whenever there is content (no holdAnswer).
assert.equal(src.includes('holdAnswer'), false, 'holdAnswer gate must be gone')
assert.match(src, /hasContent \? \(/, 'bodyBlock must render on hasContent alone')
console.log('PASS no answer gating')

// 4. Thinking pane: raw text stick-bottom scroll, no caughtUp callbacks.
const thinkFn = src.slice(src.indexOf('function ThinkingScroll'), src.indexOf('function formatDuration'))
assert.ok(thinkFn.length > 0, 'ThinkingScroll not found')
assert.match(thinkFn, /\{text\}/, 'thinking pane must render text directly')
assert.equal(thinkFn.includes('onCaughtUp'), false, 'thinking pane must not report caughtUp')
console.log('PASS thinking pane direct render')

// 5. Stream-boundary + ask-user trace contracts (2026-08 regression guards).
//    Source-level: live user_message decides dedupe BEFORE deleting the active
//    assistant stream entry, so a duplicate turn-marked echo arriving after
//    assistant text is ignored WITHOUT deleting the live stream; ask_user_answered
//    traces an idempotent HITL row storing toolQuestion + answer text + toolName
//    'ask_user_question'.
const bridge = readFileSync(
  join(dirname(fileURLToPath(import.meta.url)), '..', 'hooks', 'useAgentBridge.ts'),
  'utf8',
)

// 5a. Turn-aware stream key: producer turnId splits same-run turns into separate rows.
assert.ok(bridge.includes('function streamKeyFor'), 'streamKeyFor helper must exist (turn-aware key)')
assert.ok(bridge.includes('const key = streamKeyFor(event)'), 'assistant thinking/text must key on streamKeyFor(event)')
assert.ok(bridge.includes('activeStreamKey(streamMsg'), 'terminal/tool events must resolve active stream key by runId (turn-aware)')
assert.ok(bridge.includes("event.turnId) return `${sid}:${event.turnId}`"), 'streamKeyFor must prefer turnId, fallback to runId')
console.log('PASS turn-aware stream key')

// 5b. Identity-based same-text dedupe: helper decides ignore / backfill / append.
assert.ok(bridge.includes('function resolveUserMessageAction'), 'resolveUserMessageAction helper must exist (shared live+replay)')
const umStart = bridge.indexOf('function resolveUserMessageAction')
const umEnd = bridge.indexOf('function ', umStart + 5)
const umBlock = bridge.slice(umStart, umEnd > umStart ? umEnd : bridge.length)
assert.ok(umBlock.includes('last.turnId === event.turnId'), 'same turnId adjacent user row must be ignored (identity)')
assert.ok(umBlock.includes('userMessages?: Message[]'), 'helper must accept full message collection (scan all user rows)')
assert.ok(
  umBlock.includes("userMessages.some((m) => m.role === 'user' && m.turnId === event.turnId)"),
  'helper must scan ALL user rows for same turnId, not just reverse-most last row',
)
assert.ok(umBlock.includes('last.turnId === undefined && last.content === event.text'), 'legacy local bubble (no turnId, matching content) must backfill turnId')
assert.ok(bridge.includes("type: 'message/update', sessionId: sid, messageId: decision.messageId, turnId: decision.turnId"), 'backfill must assign turnId via message/update (keep bubble)')
assert.ok(umBlock.includes('turnId: event.turnId'), 'appended user row must carry turnId marker (no same-text loss across markers)')
console.log('PASS identity-based same-text dedupe')

// 5e. Order contract: live path must decide dedupe BEFORE deleting the active
//    stream entry — a duplicate turn-marked event arriving after assistant text
//    must be ignored WITHOUT deleting the in-flight assistant stream, else later
//    deltas open a duplicate assistant row.
{
  const umBranchStart = bridge.indexOf("if (event.kind === 'user_message' && event.text) {")
  const umBranchEnd = bridge.indexOf("if (event.kind === 'queue_update') {", umBranchStart)
  const umBranch = bridge.slice(umBranchStart, umBranchEnd > umBranchStart ? umBranchEnd : bridge.length)
  const decideIdx = umBranch.indexOf('resolveUserMessageAction(event, last, cur?.messages)')
  const deleteIdx = umBranch.indexOf('streamMsgRef.current.delete(streamKeyFor(event))')
  assert.ok(decideIdx !== -1, 'live user_message must call resolveUserMessageAction')
  assert.ok(deleteIdx !== -1, 'live user_message must still delete stream entry on append')
  assert.ok(
    decideIdx < deleteIdx,
    'live dedupe decision must precede streamMsgRef.current.delete (ignore/backfill must not delete active stream)',
  )
}
console.log('PASS live dedupe precedes stream deletion')

// 5f. Same-run multi-turn: a NEW-turn marker must close PRIOR active assistant
//     stream entries for the same runId BEFORE the next-turn stream key is
//     deleted/opened, so earlier turns do not stay permanently running. The
//     helper finalizes with captured text/thinking + durationMs; fabricates
//     nothing. Applies to both the live and replay append branches.
assert.ok(bridge.includes('function closePriorTurnStreams'), 'closePriorTurnStreams helper must exist (prior-turn close)')
{
  const cpStart = bridge.indexOf('function closePriorTurnStreams')
  const cpEnd = bridge.indexOf('function ', cpStart + 5)
  const cpBlock = bridge.slice(cpStart, cpEnd > cpStart ? cpEnd : bridge.length)
  assert.ok(cpBlock.includes('v.text'), 'closePriorTurnStreams must finalize with captured text (no fabrication)')
  assert.ok(cpBlock.includes('durationMs'), 'closePriorTurnStreams must stamp durationMs (finished marker)')
  assert.ok(cpBlock.includes('v.runId !== runId'), 'closePriorTurnStreams must scope to same runId only')
  assert.ok(cpBlock.includes('k === exceptKey'), 'closePriorTurnStreams must skip the next-turn key')
}
{
  const umBranchStart = bridge.indexOf("if (event.kind === 'user_message' && event.text) {")
  const umBranchEnd = bridge.indexOf("if (event.kind === 'queue_update') {", umBranchStart)
  const umBranch = bridge.slice(umBranchStart, umBranchEnd > umBranchStart ? umBranchEnd : bridge.length)
  const closeIdx = umBranch.indexOf('closePriorTurnStreams(')
  const deleteIdx = umBranch.indexOf('streamMsgRef.current.delete(streamKeyFor(event))')
  assert.ok(closeIdx !== -1, 'live user_message must close prior-turn streams for same runId')
  assert.ok(deleteIdx !== -1, 'live user_message must still delete new-turn stream key')
  assert.ok(closeIdx < deleteIdx, 'prior-turn close must precede new-turn stream deletion/opening (live)')
}
{
  const replayStart = bridge.indexOf("if (ev.kind === 'user_message' && ev.text) {")
  const replayEnd = bridge.indexOf("if (ev.kind === 'ask_user_answered'", replayStart)
  const replayBranch = bridge.slice(replayStart, replayEnd > replayStart ? replayEnd : bridge.length)
  assert.ok(replayBranch.includes('closePriorTurnStreams('), 'replay user_message append must close prior-turn streams')
  assert.ok(replayBranch.includes('closePriorTurnStreams(streamMsgRef.current, dispatch, sid, ev.runId'), 'replay must pass liveKeys guard to closePriorTurnStreams')
}
console.log('PASS prior-turn close precedes new-turn open (live + replay)')

// 5c. Persisted toolRequestId + reducer semantic dedupe of ask traces.
const sessionTypesSrc = readFileSync(
  join(dirname(fileURLToPath(import.meta.url)), '..', 'types', 'session.ts'),
  'utf8',
)
const sessionCtxSrc = readFileSync(
  join(dirname(fileURLToPath(import.meta.url)), '..', 'state', 'SessionContext.tsx'),
  'utf8',
)
assert.ok(sessionTypesSrc.includes('toolRequestId?: string'), 'Message must persist toolRequestId')
assert.ok(sessionTypesSrc.includes('turnId?: string'), 'Message must persist turnId')
assert.ok(sessionCtxSrc.includes("m.toolName === 'ask_user_question' && m.toolRequestId"), 'message/append must semantic-dedupe ask trace by toolRequestId')
assert.ok(sessionCtxSrc.includes('toolRequestId === m.toolRequestId'), 'dedupe must match existing ask row by toolRequestId')
assert.ok(bridge.includes('toolRequestId: event.requestId'), 'ask_user_answered trace must store toolRequestId (idempotent across reload)')
assert.ok(
  bridge.includes('answeredAskRef.current.has(event.requestId)') &&
    bridge.includes('answeredAskRef.current.add(event.requestId)'),
  'ask_user_answered must keep requestId idempotency guard (fast path)',
)
console.log('PASS persisted toolRequestId + reducer semantic dedupe')

// 5d. Request-scoped ask trace + explicit cancel text.
const askSrc = readFileSync(
  join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'main', 'agent', 'askUserUi.ts'),
  'utf8',
)
{
  const ansIdx = askSrc.indexOf('export function answerAskUser')
  const emitPromptIdx = askSrc.indexOf('function emitPrompt')
  const ansBlock = askSrc.slice(ansIdx, emitPromptIdx > ansIdx ? emitPromptIdx : askSrc.length)
  assert.ok(ansBlock.includes('p.emit?.('), 'answerAskUser must emit trace via request-scoped p.emit (survives context delete)')
  assert.ok(!ansBlock.includes('contexts.get('), 'answerAskUser must not depend on contexts.get(sessionId) for trace')
}
{
  const endIdx = askSrc.indexOf('export function endAskUserRunContext')
  const nextIdx = askSrc.indexOf('export function ', endIdx + 5)
  const endBlock = askSrc.slice(endIdx, nextIdx > endIdx ? nextIdx : askSrc.length)
  assert.ok(endBlock.includes("kind: 'ask_user_answered'"), 'endAskUserRunContext must emit ask_user_answered trace on cancel')
  assert.ok(endBlock.includes("text: '已取消'"), 'cancel trace must use explicit text 已取消')
  assert.ok(endBlock.includes('p.emit?.('), 'cancel trace must use request-scoped emit')
}
console.log('PASS request-scoped ask trace + cancel')

// 6. Slice 4 row-integrity: assistant/tool turn identity + ask cancel ok:false.
// 6a. assistant_thinking / assistant_text new Message persists producer turnId.
//     Both branches now delegate to applyAssistantDelta (shared exact-dedupe path),
//     which carries the turnId persist inside the new-message construction.
const adIdx = bridge.indexOf('function applyAssistantDelta')
const adEnd = bridge.indexOf('function closePriorTurnStreams', adIdx)
const adSrc = bridge.slice(adIdx, adEnd > adIdx ? adEnd : bridge.length)
assert.ok(adSrc.includes("event.kind === 'assistant_thinking' ? 'thinking' : 'text'"), 'assistant_thinking/text must route into applyAssistantDelta')
assert.ok(adSrc.includes("applyAssistantDelta(event, dispatch, streamMsg, opts)"), 'both assistant branches must delegate to applyAssistantDelta')
assert.ok(adSrc.includes('...(event.turnId ? { turnId: event.turnId } : {})'), 'assistant new Message must persist turnId (thinking or text)')
console.log('PASS assistant rows persist turnId')

// 6b. tool_start row stores runId (already) + optional turnId; tool_end finalizes
//     by identity (runId + turnId) so same tool name across turns is distinct.
const toolStartStart = bridge.indexOf("event.kind === 'tool_start'")
const toolEndStart = bridge.indexOf("event.kind === 'tool_end'")
const toolStartBlock = bridge.slice(toolStartStart, toolEndStart > toolStartStart ? toolEndStart : bridge.length)
assert.ok(toolStartBlock.includes("turnId: event.turnId"), 'tool_start row must persist turnId when present')
const doneStart = bridge.indexOf("event.kind === 'done'")
const toolEndBlock = bridge.slice(toolEndStart, doneStart > toolEndStart ? doneStart : bridge.length)
assert.ok(toolEndBlock.includes("type: 'message/toolFinalize'"), 'tool_end must dispatch message/toolFinalize')
assert.ok(toolEndBlock.includes('runId: event.runId'), 'toolFinalize must carry runId identity')
assert.ok(toolEndBlock.includes('turnId: event.turnId'), 'toolFinalize must carry turnId identity when present')
console.log('PASS tool rows persist identity')

// 6c. Reducer matches toolFinalize by (toolName, runId, turnId) with narrow legacy
//     fallback for marker-less events; ordinary messages untouched.
assert.ok(sessionCtxSrc.includes("case 'message/toolFinalize'"), 'toolFinalize reducer case must exist')
assert.ok(sessionCtxSrc.includes('action.runId'), 'toolFinalize must match running tool row by runId identity')
assert.ok(sessionCtxSrc.includes('action.turnId'), 'toolFinalize must match running tool row by turnId identity')
assert.ok(sessionCtxSrc.includes('hasMarkers'), 'toolFinalize must keep narrow legacy fallback when markers absent')
console.log('PASS toolFinalize identity reducer')

// 6d. Renderer ask trace row reflects event.ok (cancel → ✗); live + replay paths.
assert.ok(bridge.includes('toolOk: event.ok ?? true'), 'live ask trace row must set toolOk from event.ok')
assert.ok(bridge.includes('toolOk: ev.ok ?? true'), 'replay ask trace row must set toolOk from event.ok')
console.log('PASS ask trace row reflects event.ok')

// 6e. ask_user_answered emits ok:false on cancel (null/undefined), ok:true on
//     actual answer including boolean false; cancellation trace ok:false.
{
  const ansIdx = askSrc.indexOf('export function answerAskUser')
  const emitPromptIdx = askSrc.indexOf('function emitPrompt')
  const ansBlock = askSrc.slice(ansIdx, emitPromptIdx > ansIdx ? emitPromptIdx : askSrc.length)
  assert.ok(ansBlock.includes('const cancelled = value === null || value === undefined'), 'answerAskUser must compute cancelled flag')
  assert.ok(ansBlock.includes('ok: !cancelled'), 'answerAskUser must emit ok:false cancel / ok:true answer (incl. boolean false)')
  assert.ok(ansBlock.includes("text: cancelled ? '已取消'"), 'answerAskUser must use explicit cancel text')
}
{
  const endIdx = askSrc.indexOf('export function endAskUserRunContext')
  const nextIdx = askSrc.indexOf('export function ', endIdx + 5)
  const endBlock = askSrc.slice(endIdx, nextIdx > endIdx ? nextIdx : askSrc.length)
  assert.ok(endBlock.includes('ok: false'), 'endAskUserRunContext cancel trace must set ok:false')
}
console.log('PASS ask cancel emits ok:false')

// 7. Slice 8 reattach/replay: a same-run multi-turn ring must reconstruct an
//    uncovered follow-up turn (turn2) when an earlier turn's assistant row is
//    already persisted (turn1), WITHOUT duplicating turn1. No coarse run-level
//    shouldSkip; turn-aware per-event filtering instead.
// 7a. Coarse run-level shouldSkip must be gone — reattach inspects ordered
//     events instead of returning early on localAssistantExists.
assert.ok(!bridge.includes('const shouldSkip ='), 'coarse shouldSkip must be removed (no early run-level skip)')
assert.ok(bridge.includes('localAssistantExists'), 'localAssistantExists kept only for current-run assistant bind, not a ring skip')
assert.ok(!bridge.includes('&& !alreadyComplete'), 'follow_ups replay must NOT be gated by coarse alreadyComplete')
console.log('PASS no coarse run-level skip')

// 7b. Replay drives a mutable local message view (React dispatch is async) so
//     user_message identity checks scan ALL rows, not just reverse-most.
assert.ok(bridge.includes('replayMsgs: Message[] = msgs.slice()'), 'replay must use a mutable local message view')
assert.ok(
  bridge.includes('resolveUserMessageAction(event, last, cur?.messages)'),
  'live user_message call must pass the FULL message collection (scan all user rows)',
)
assert.ok(
  bridge.includes('resolveUserMessageAction(ev, last, replayMsgs)'),
  'replay user_message call must pass the FULL message collection (scan all user rows)',
)
assert.ok(
  umBlock.includes("userMessages.some((m) => m.role === 'user' && m.turnId === event.turnId)"),
  'same-turn duplicate arriving after assistant/tool rows must be ignored (never append twice)',
)
console.log('PASS replay local message view + full-collection scan')

// 7c. assistant_text / assistant_thinking replay filtered by turn-aware key:
//     skip deltas only for FINALIZED persisted turns (durationMs set) or live
//     turns; a PARTIAL persisted turn (durationMs === undefined) in a terminal
//     reattach instead replays its ring suffix. Uncovered turns reconstruct.
assert.ok(bridge.includes('persistedAssistantKeys'), 'replay must track persisted assistant turn keys')
assert.ok(
  bridge.includes('if (liveKeys.has(rk)) continue') && bridge.includes('if (persistedAssistantKeys.has(rk)) continue'),
  'assistant deltas must be skipped for finalized-persisted/live turns only',
)
assert.ok(
  bridge.includes('const partial = partialAssistantKeys.get(rk)'),
  'assistant replay must branch on partial (non-finalized) persisted assistant key',
)
assert.ok(
  bridge.includes("const rk = ev.turnId ? `${sid}:${ev.turnId}` : `${sid}:${ev.runId}`"),
  'assistant replay key must prefer turnId, fallback runId (turn split)',
)
console.log('PASS assistant replay filtered by turnId')

// 7f. Reattach current-run guard: persisted assistant collection AND stream seeding
//     must only bind assistant rows owned by the requested current runId. A legacy
//     markerless assistant from an OLDER run must never bind under the current
//     `${sid}:${runId}` fallback key; a turn-marked row may only bind when its own
//     runId matches. No current runId → no run-bound seeding.
{
  assert.ok(
    bridge.includes('if (runId && m.runId !== runId) continue'),
    'persistedAssistantKeys must skip assistant rows not owned by current runId',
  )
  assert.ok(
    bridge.includes('if (!runId || m.runId !== runId) continue'),
    'stream seeding must skip run-bound rows when no current runId or row is not current run',
  )
}
console.log('PASS reattach current-run guard on assistant seed/keys')

// 7d. tool_start replay must duplicate-guard against an already-persisted row
//     (identity = turnId/runId + toolName + stable args JSON). tool_end still
//     finalizes the exact row.
assert.ok(bridge.includes("ev.kind === 'tool_start' && ev.call"), 'replay must inspect tool_start')
assert.ok(bridge.includes('const dup = replayMsgs.some'), 'tool_start replay must duplicate-guard vs persisted rows')
assert.ok(bridge.includes('m.toolName === tname'), 'tool_start dedupe identity must include toolName')
assert.ok(bridge.includes('JSON.stringify(ev.call.args)'), 'tool_start dedupe identity must include stable args JSON')
console.log('PASS tool_start duplicate guard')

// 7e. ask_user_answered replay must always be considered (not gated by a coarse
//     skip), idempotent via answeredAskRef + reducer toolRequestId dedupe;
//     ok:false cancel preserved.
assert.ok(bridge.includes("ev.kind === 'ask_user_answered' && ev.requestId"), 'replay must consider ask_user_answered')
assert.ok(
  bridge.includes('answeredAskRef.current.add(ev.requestId)'),
  'ask replay must keep requestId idempotency guard (outside coarse skip)',
)
assert.ok(bridge.includes('toolOk: ev.ok ?? true'), 'ask replay trace must set toolOk from event.ok (cancel ok:false)')
console.log('PASS ask replay outside coarse skip')

// 8. Slice fix: terminal reattach must recover the ring suffix for a PARTIAL
//    persisted assistant (durationMs === undefined) instead of skipping all its
//    ring deltas. A FINALIZED persisted assistant (durationMs set) keeps the old
//    skip behavior. A partial row must NOT be treated as finalized merely because
//    it exists; only the terminal done/error/cancelled marker finalizes it.
assert.ok(bridge.includes('const partialAssistantKeys'), 'reattach must track partial (non-finalized) persisted assistant keys')
{
  const pStart = bridge.indexOf('const partialAssistantKeys')
  const pEnd = bridge.indexOf('const liveKeys', pStart)
  const pBlock = bridge.slice(pStart, pEnd > pStart ? pEnd : bridge.length)
  assert.ok(pBlock.includes('m.durationMs !== undefined'), 'finalized row (durationMs set) must go to persistedAssistantKeys (skip all deltas)')
  assert.ok(pBlock.includes('partialAssistantKeys.set'), 'partial row (durationMs === undefined) must go to partialAssistantKeys (replay suffix)')
}
assert.ok(
  bridge.includes('const partial = partialAssistantKeys.get(rk)') && bridge.includes('if (!isTerminal) continue'),
  'terminal reattach must replay ring suffix for partial persisted assistant; active run keeps skip',
)
assert.ok(
  bridge.includes('ev.text.slice(seedLen - consumed)'),
  'partial replay must prefix-trim ring deltas (no duplicated persisted prefix)',
)
assert.ok(
  bridge.includes('applyAgentEvent({ ...ev, text: ev.text.slice(seedLen - consumed) }'),
  'partial boundary delta must replay only its suffix (same seeded row, no second bubble)',
)
console.log('PASS partial persisted assistant suffix recovery (source)')

// 8b. Pure replica of the prefix-trimming decision (no framework/dependency).
//     Proves a terminal partial row no longer skips the ring suffix and recovers
//     the full content into the SAME row without duplicating the prefix.
function replayPartialSeeded(seedText, deltas) {
  let text = seedText
  let consumed = 0
  const seedLen = seedText.length
  for (const d of deltas) {
    const dlen = d.length
    if (consumed < seedLen && consumed + dlen > seedLen) {
      text += d.slice(seedLen - consumed) // delta straddles prefix → replay suffix only
      consumed = seedLen
    } else if (consumed + dlen <= seedLen) {
      consumed += dlen // fully within persisted prefix → skip (no dup)
    } else {
      text += d // fully beyond prefix → replay whole
      consumed += dlen
    }
  }
  return text
}
// Scenario from the fix: persisted prefix "Hello", ring has "Hello" + " world" + terminal.
assert.equal(
  replayPartialSeeded('Hello', ['Hello', ' world']),
  'Hello world',
  'terminal partial row must recover suffix " world" (no skip, no dup prefix)',
)
// When the persisted content already equals the full content, nothing duplicates.
assert.equal(
  replayPartialSeeded('Hello world', ['Hello', ' world']),
  'Hello world',
  'already-full persisted content must not duplicate the ring suffix',
)
// Mid-delta boundary: persisted "Hello", single ring delta "Hello world".
assert.equal(
  replayPartialSeeded('Hello', ['Hello world']),
  'Hello world',
  'mid-delta boundary must trim the persisted prefix, not duplicate it',
)
console.log('PASS partial replay pure replica')

// 9. Artifact misassociation fix: same-run multi-turn artifact events must not
//    link to another turn's assistant row. When the action carries a turnId but
//    no assistant row exists for that turn yet, the artifact stays unlinked.
assert.ok(
  sessionTypesSrc.includes(
    "{ type: 'artifact/append'; artifact: Artifact; messageId?: string; runId?: string; turnId?: string; silent?: boolean }",
  ),
  'artifact/append action must carry optional turnId',
)
{
  const aaStart = sessionCtxSrc.indexOf("case 'artifact/append':")
  const aaEnd = sessionCtxSrc.indexOf("case 'artifact/update':", aaStart)
  const aaBlock = sessionCtxSrc.slice(aaStart, aaEnd > aaStart ? aaEnd : sessionCtxSrc.length)
  assert.ok(aaBlock.includes('action.turnId'), 'artifact/append reducer must branch on action.turnId')
  assert.ok(aaBlock.includes('m.turnId === action.turnId'), 'turnId resolution must match exact turnId assistant row')
  assert.ok(aaBlock.includes('m.runId === runId'), 'markerless legacy events must keep runId reverse-fallback')
}
// Bridge forwards event.turnId on the artifact.create/update dispatch and never
// borrows another turn's runId stream entry for messageId.
{
  const aStart = bridge.indexOf("type: 'artifact/append'")
  const aEnd = bridge.indexOf('artifact: {', aStart)
  const aBlock = bridge.slice(aStart, aEnd > aStart ? aEnd : bridge.length)
  assert.ok(aBlock.includes("...(event.turnId ? { turnId: event.turnId } : {})"), 'bridge artifact dispatch must forward event.turnId')
}
console.log('PASS artifact/append carries turnId + reducer turnId branch')

// 9b. Pure replica of the reducer target resolution (no framework/dependency).
//     Mirrors the `targetMsgId` ternary exactly: explicit messageId wins; if
//     action.turnId is present, reverse-find the assistant with that EXACT
//     turnId (unlinked when absent, never another same-run turn); markerless
//     events keep the runId reverse-fallback.
function resolveArtifactTarget(messages, opts) {
  const { messageId, runId, turnId } = opts
  const rev = [...messages].reverse()
  const targetMsgId =
    messageId ||
    (turnId
      ? rev.find((m) => m.role === 'assistant' && m.turnId === turnId)?.id
      : runId
        ? rev.find((m) => m.role === 'assistant' && m.runId === runId)?.id
        : undefined)
  return targetMsgId ?? undefined
}
const sameRunTurns = [
  { id: 'm1', role: 'assistant', runId: 'R', turnId: 't1' },
  { id: 'm2', role: 'assistant', runId: 'R', turnId: 't2' },
]
// Turn #2 artifact with no assistant row for turn #2 yet → unlinked (never m1).
const turn1Only = [{ id: 'm1', role: 'assistant', runId: 'R', turnId: 't1' }]
assert.equal(
  resolveArtifactTarget(turn1Only, { messageId: undefined, runId: 'R', turnId: 't2' }),
  undefined,
  'turn #2 artifact with no assistant row must stay unlinked (no fallback to turn #1)',
)
// Once turn #2 has an assistant row, it links to its own row.
const withT2Row = [...sameRunTurns, { id: 'm2b', role: 'assistant', runId: 'R', turnId: 't2' }]
assert.equal(
  resolveArtifactTarget(withT2Row, { messageId: undefined, runId: 'R', turnId: 't2' }),
  'm2b',
  'turn #2 artifact must link to turn #2 assistant row once present',
)
// Explicit messageId always wins (even across turns).
assert.equal(
  resolveArtifactTarget(sameRunTurns, { messageId: 'm1', runId: 'R', turnId: 't2' }),
  'm1',
  'explicit messageId must win over turnId/runId resolution',
)
// Legacy markerless event keeps runId reverse-fallback (last same-run assistant).
const legacy = [
  { id: 'a1', role: 'assistant', runId: 'R' },
  { id: 'a2', role: 'assistant', runId: 'R' },
]
assert.equal(
  resolveArtifactTarget(legacy, { messageId: undefined, runId: 'R' }),
  'a2',
  'markerless event must keep legacy reverse-fallback by runId',
)
console.log('PASS artifact target resolution pure replica')

// 9. Slice fix: renderer reload must preserve follow-up chips when a same-run
//    assistant is already persisted but lacks followUps. The coarse
//    `!alreadyComplete` gate is removed; the correct target assistant receives
//    the ring suggestions (turn-aware), and an already-populated row is NOT
//    overwritten or duplicated. No framework.
// 9a. Source-level guards on the reattach follow_ups replay block.
{
  const fuStart = bridge.indexOf('if (lastFollowUps && lastFollowUps.options?.length) {')
  const fuEnd = bridge.indexOf('if (isTerminal && runId)', fuStart)
  const fuBlock = bridge.slice(fuStart, fuEnd > fuStart ? fuEnd : bridge.length)
  assert.ok(fuStart !== -1, 'reattach follow_ups replay block must exist')
  assert.ok(!fuBlock.includes('&& !alreadyComplete'), 'coarse !alreadyComplete gate removed from follow_ups replay')
  assert.ok(fuBlock.includes('m.turnId === lastFollowUps.turnId'), 'turn-marked follow_ups must target the exact turnId row (never a different turn)')
  assert.ok(fuBlock.includes("m.role === 'assistant' && m.runId === lastFollowUps.runId"), 'legacy follow_ups fallback targets last same-run assistant')
  assert.ok(fuBlock.includes('(!target.followUps || target.followUps.length === 0)'), 'already-populated row must be skipped (no overwrite / no duplicate)')
}
console.log('PASS follow_ups replay source guards')

// 9b. Pure replica of the reattach follow_ups replay decision (no framework/
//     dependency). Proves a persisted same-run assistant with no followUps
//     receives the ring suggestions, and an already-populated row is not
//     overwritten or duplicated.
function replayFollowUps(seedFollowUps, ringOptions) {
  if (!ringOptions || ringOptions.length === 0) return seedFollowUps
  const cleaned = ringOptions
    .filter((o) => typeof o === 'string' && o.trim().length > 0)
    .map((o) => o.trim())
    .slice(0, 3)
  if (cleaned.length === 0) return seedFollowUps
  // Skip when the target already holds non-empty followUps (no overwrite/dup).
  if (seedFollowUps && seedFollowUps.length > 0) return seedFollowUps
  return cleaned
}
// Scenario A: persisted same-run assistant with NO followUps receives ring suggestions (capped 3).
assert.deepEqual(
  replayFollowUps(undefined, ['Try again', 'Summarize', 'Explain', 'Extra']),
  ['Try again', 'Summarize', 'Explain'],
  'persisted assistant lacking followUps must receive ring suggestions (capped 3)',
)
// Scenario B: already-populated row is NOT overwritten / duplicated.
assert.deepEqual(
  replayFollowUps(['Existing A', 'Existing B'], ['Try again', 'Summarize', 'Explain']),
  ['Existing A', 'Existing B'],
  'already-populated followUps must not be overwritten or duplicated',
)
// Scenario C: whitespace-only ring options must not fabricate chips.
assert.equal(
  replayFollowUps(undefined, ['', '   ']),
  undefined,
  'whitespace-only ring options must not fabricate chips',
)
console.log('PASS reload preserves follow-up chips (no coarse run gate)')

// 10. Slice fix: replay/live double-delivery on a shared StreamMap must not
//     duplicate assistant text. A live assistant turn may open after the reattach
//     snapshot (or a seeded partial assistant entry is also fed by live); replay
//     and onAgentLog then deliver the SAME ordered ring deltas for one turn.
//     applyAgentEvent reconciles each delta against the current entry text, keeping
//     only the non-overlapping remainder. Bounded: no event cursor exists, so this
//     is ordered-delta reconstruction (a delta identical to the trailing text may
//     collapse; true live streaming stays naive).
// 10a. Source-level: reconcile helper wired into the streaming append path.
assert.ok(bridge.includes('function reconcileStreamDelta'), 'reconcileStreamDelta helper must exist (overlap reconcile)')
{
  const adIdx = bridge.indexOf('function applyAssistantDelta')
  const adEnd = bridge.indexOf('function closePriorTurnStreams', adIdx)
  const adSrc = bridge.slice(adIdx, adEnd > adIdx ? adEnd : bridge.length)
  assert.ok(adSrc.includes('const next = opts?.reconcile'), 'assistant append must branch on reconcile opt')
  assert.ok(adSrc.includes('reconcileStreamDelta(curField, event.text!)'), 'assistant append must reconcile delta vs entry (thinking + text share path)')
}
assert.ok(
  bridge.includes('reconcile: true }') || bridge.includes('reconcile: true,'),
  'replay partial apply must enable reconcile (shared entry dedupe for legacy delta-less events)',
)
console.log('PASS overlap reconcile wired into streaming append')

// 10b. Pure replica of the reconcile decision (no framework/dependency). Proves a
//     seeded/replay entry plus a subsequent duplicate live prefix/overlap does not
//     duplicate, while a genuine new suffix remains intact.
function reconcileStreamDelta(current, delta) {
  if (!delta) return current
  if (!current) return delta
  let p = 0
  const max = Math.min(delta.length, current.length)
  for (let i = 1; i <= max; i++) {
    if (current.endsWith(delta.slice(0, i))) p = i
  }
  return current + delta.slice(p)
}
// Exact duplicate delta (live re-sends what replay already appended) → no dup.
assert.equal(reconcileStreamDelta('Hello', 'Hello'), 'Hello', 'exact duplicate delta must not duplicate')
// New suffix: live sends a continuation → appended, original preserved.
assert.equal(reconcileStreamDelta('Hello', ' world'), 'Hello world', 'new suffix must remain intact')
// Straddle overlap: delta starts with the trailing seed → only remainder added.
assert.equal(reconcileStreamDelta('Hello', 'Hello world'), 'Hello world', 'straddle overlap must trim represented prefix')
// Partial suffix overlap: seed ends mid-delta → only the missing tail added.
assert.equal(reconcileStreamDelta('Hello wor', ' world'), 'Hello world', 'partial suffix overlap must append only missing tail')
// Genuine new chunk with no overlap → appended whole (true streaming preserved).
assert.equal(reconcileStreamDelta('Hello', 'there'), 'Hellothere', 'disjoint chunk must append whole (no fabrication)')
console.log('PASS overlap reconcile pure replica')

// 11. Slice 1b: exact per-turn delta identity (new producer `deltaSeq`).
//     Renderer dedupe uses the producer's 1-based deltaSeq, NOT text overlap, so a
//     legitimate repeated chunk (a,b,b) stays abb and a delta delivered replay+live
//     is applied exactly once. The StreamEntry carries a persisted watermark
//     (deltaBase, seeded from Message.deltaSeq) plus a runtime set (deltaSeqs) that
//     spans both thinking and text (producer counter is common within a turn).
// 11a. Source-level wiring.
assert.ok(bridge.includes('type StreamEntry = {'), 'StreamEntry type must exist')
assert.ok(bridge.includes('deltaBase?: number'), 'StreamEntry must carry persisted watermark deltaBase')
assert.ok(bridge.includes('deltaSeqs?: Set<number>'), 'StreamEntry must carry runtime applied-seq set deltaSeqs')
assert.ok(bridge.includes('function deltaApplied'), 'deltaApplied guard must exist (seq vs watermark/set)')
assert.ok(bridge.includes('function markDelta'), 'markDelta must exist (runtime set)')
assert.ok(bridge.includes('function applyAssistantDelta'), 'applyAssistantDelta must exist (exact path)')
{
  const adStart = bridge.indexOf('function applyAssistantDelta')
  const adEnd = bridge.indexOf('function closePriorTurnStreams', adStart)
  const adBlock = bridge.slice(adStart, adEnd > adStart ? adEnd : bridge.length)
  assert.ok(adBlock.includes('if (prev && seq != null && deltaApplied(prev, seq)) return'), 'exact path must ignore a delta seq already applied')
  assert.ok(adBlock.includes('...(seq != null ? { deltaSeq: entry.deltaBase } : {})'), 'assistant append/update must persist contiguous deltaBase (never raw seq)')
  assert.ok(adBlock.includes('deltaSeqs: new Set<number>([seq])'), 'new entry seeds runtime set with its seq')
  assert.ok(adBlock.includes('if (seq != null) markDelta(entry, seq)'), 'update must mark the delta seq in the runtime set')
}
assert.ok(sessionTypesSrc.includes("{ type: 'message/update'; sessionId: string; messageId: string;"), 'message/update action defined in types')
assert.ok(sessionTypesSrc.includes("deltaSeq?: number"), 'message/update action must carry optional deltaSeq')
assert.ok(sessionCtxSrc.includes("if (action.deltaSeq !== undefined) patch.deltaSeq = action.deltaSeq"), 'reducer must persist deltaSeq on message/update')
{
  const seedStart = bridge.indexOf('// Seed streamMsgRef for every persisted assistant row')
  const seedEnd = bridge.indexOf('// Mutable replay view', seedStart)
  const seedBlock = bridge.slice(seedStart, seedEnd > seedStart ? seedEnd : bridge.length)
  assert.ok(seedBlock.includes('...(m.deltaSeq !== undefined ? { deltaBase: m.deltaSeq } : {})'), 'seeding must seed watermark from Message.deltaSeq')
  assert.ok(seedBlock.includes('deltaSeqs: new Set<number>()'), 'seeding must start runtime set empty')
}
assert.ok(bridge.includes('if (ev.deltaSeq != null) {'), 'replay must route deltaSeq events through the exact path')
assert.ok(bridge.includes('applyAgentEvent(ev, dispatch, streamMsgRef.current, localeRef.current, { skipIfReplay: true, silent: true })'), 'replay exact path must call applyAgentEvent with skipIfReplay (plain append/skip)')
console.log('PASS exact delta identity wiring (source)')

// 11b. Pure replica of the exact-dedupe streaming logic (no framework/dependency).
//     Mirrors deltaApplied / markDelta / applyAssistantDelta exactly for text+thinking.
function streamKeyFor(event) {
  const sid = event.sessionId
  if (event.turnId) return `${sid}:${event.turnId}`
  return `${sid}:${event.runId}`
}
function deltaApplied(entry, seq) {
  if (entry.deltaBase !== undefined && seq <= entry.deltaBase) return true
  return entry.deltaSeqs ? entry.deltaSeqs.has(seq) : false
}
function markDelta(entry, seq) {
  if (!entry.deltaSeqs) entry.deltaSeqs = new Set()
  entry.deltaSeqs.add(seq)
  // Advance the contiguous-prefix watermark; out-of-order seqs beyond the prefix
  // stay in the runtime set until the prefix catches up.
  let base = entry.deltaBase ?? 0
  while (entry.deltaSeqs.has(base + 1)) {
    entry.deltaSeqs.delete(base + 1)
    base += 1
  }
  entry.deltaBase = base
}
function applyDelta(event, streamMap) {
  const kind = event.kind === 'assistant_thinking' ? 'thinking' : 'text'
  const key = streamKeyFor(event)
  const prev = streamMap.get(key)
  const seq = event.deltaSeq
  if (prev && seq != null && deltaApplied(prev, seq)) return
  const text = event.text || ''
  if (!prev) {
    const entry = {
      messageId: 'm:' + key,
      text: kind === 'text' ? text : '',
      thinking: kind === 'thinking' ? text : '',
      firstTextTs: event.ts || 0,
      runId: event.runId,
      ...(seq != null ? { deltaSeqs: new Set([seq]) } : {}),
    }
    if (seq != null) markDelta(entry, seq)
    streamMap.set(key, entry)
    return
  }
  const cur = kind === 'thinking' ? prev.thinking : prev.text
  const next = cur + text
  const entry = { ...prev }
  if (kind === 'thinking') entry.thinking = next
  else entry.text = next
  if (seq != null) markDelta(entry, seq)
  streamMap.set(key, entry)
}

// S1. Seed watermark seq2 (content 'ab' = deltas 1,2) + replay seq1/2/3 → only seq3 appends.
{
  const sm = new Map()
  const key = 's:t1'
  sm.set(key, { messageId: 'seed', text: 'ab', thinking: '', firstTextTs: 0, runId: 'r', deltaBase: 2, deltaSeqs: new Set() })
  applyDelta({ sessionId: 's', runId: 'r', turnId: 't1', kind: 'assistant_text', text: 'a', deltaSeq: 1 }, sm)
  applyDelta({ sessionId: 's', runId: 'r', turnId: 't1', kind: 'assistant_text', text: 'b', deltaSeq: 2 }, sm)
  applyDelta({ sessionId: 's', runId: 'r', turnId: 't1', kind: 'assistant_text', text: 'c', deltaSeq: 3 }, sm)
  const e = sm.get(key)
  assert.equal(e.text, 'abc', 'seed watermark seq2 + replay seq1/2/3 → only seq3 appends (abc)')
  assert.equal(deltaApplied(e, 3), true, 'seq3 reported applied (advanced watermark to 3)')
  assert.equal(deltaApplied(e, 1), true, 'seq1 still reported applied (<= watermark)')
  assert.equal(deltaApplied(e, 2), true, 'seq2 still reported applied (<= watermark)')
}
console.log('PASS seed watermark + replay suffix')

// S2. Repeated delta text (a,b,b) => abb; repeated chunk at seq3/4 both append.
{
  const sm = new Map()
  for (const [seq, t] of [[1, 'a'], [2, 'b'], [3, 'b']]) {
    applyDelta({ sessionId: 's', runId: 'r', turnId: 't', kind: 'assistant_text', text: t, deltaSeq: seq }, sm)
  }
  assert.equal(sm.get('s:t').text, 'abb', 'legitimate repeated delta (a,b,b) stays abb, not collapsed')
}
{
  const sm = new Map()
  for (const [seq, t] of [[1, 'a'], [2, 'b'], [3, 'b'], [4, 'b']]) {
    applyDelta({ sessionId: 's', runId: 'r', turnId: 't', kind: 'assistant_text', text: t, deltaSeq: seq }, sm)
  }
  assert.equal(sm.get('s:t').text, 'abbb', 'repeated chunk at seq3/4 both append (abbb)')
}
console.log('PASS repeated delta text preserved')

// S3. thinking/text share the SAME sequence set (producer counter spans both).
{
  const sm = new Map()
  applyDelta({ sessionId: 's', runId: 'r', turnId: 't', kind: 'assistant_thinking', text: 'th', deltaSeq: 1 }, sm)
  applyDelta({ sessionId: 's', runId: 'r', turnId: 't', kind: 'assistant_text', text: 'tx', deltaSeq: 2 }, sm)
  applyDelta({ sessionId: 's', runId: 'r', turnId: 't', kind: 'assistant_thinking', text: 'X', deltaSeq: 3 }, sm)
  const e = sm.get('s:t')
  assert.equal(e.thinking, 'thX', 'thinking accumulates th+X')
  assert.equal(e.text, 'tx', 'text accumulates tx')
  // A thinking delta reusing text seq2 (shared set) must be ignored.
  applyDelta({ sessionId: 's', runId: 'r', turnId: 't', kind: 'assistant_thinking', text: 'ignoreme', deltaSeq: 2 }, sm)
  assert.equal(sm.get('s:t').thinking, 'thX', 'duplicate of text seq2 (shared set) ignored in thinking')
}
console.log('PASS thinking/text share sequence set')

// S4. Legacy delta-less events stay valid (no false dedupe, watermark/set untouched).
{
  const sm = new Map()
  applyDelta({ sessionId: 's', runId: 'r', turnId: 't', kind: 'assistant_text', text: 'a' }, sm)
  applyDelta({ sessionId: 's', runId: 'r', turnId: 't', kind: 'assistant_text', text: 'b' }, sm)
  const e = sm.get('s:t')
  assert.equal(e.text, 'ab', 'legacy delta-less events still append normally')
  assert.equal(e.deltaSeqs, undefined, 'legacy path leaves deltaSeqs unset')
  applyDelta({ sessionId: 's', runId: 'r', turnId: 't', kind: 'assistant_text', text: 'c' }, sm)
  assert.equal(sm.get('s:t').text, 'abc', 'legacy events keep appending (no false dedupe)')
}
console.log('PASS legacy no-delta still valid')

// S5. Same delta delivered replay + live → applied exactly once.
{
  const sm = new Map()
  for (const [seq, t] of [[1, 'a'], [2, 'b'], [3, 'c']]) {
    applyDelta({ sessionId: 's', runId: 'r', turnId: 't', kind: 'assistant_text', text: t, deltaSeq: seq }, sm)
  }
  // Live re-delivers seq2 (already applied) → ignored.
  applyDelta({ sessionId: 's', runId: 'r', turnId: 't', kind: 'assistant_text', text: 'b', deltaSeq: 2 }, sm)
  assert.equal(sm.get('s:t').text, 'abc', 'same delta delivered replay+live only once')
}
console.log('PASS replay+live double-delivery dedupe')

// R1. Reviewer repro: out-of-order intra-turn delivery must not let a later
//     reload skip a delayed in-order seq. seed seq1 (watermark 1); receive seq3
//     out of order (contiguous watermark stays 1, seq3 buffered in runtime set);
//     persist the CONTIGUOUS watermark and reload BEFORE seq2 arrives → seq2 must
//     not be skipped.
{
  const sm = new Map()
  applyDelta({ sessionId: 's', runId: 'r', turnId: 't1', kind: 'assistant_text', text: 'a', deltaSeq: 1 }, sm)
  // seq3 arrives out of order BEFORE seq2.
  applyDelta({ sessionId: 's', runId: 'r', turnId: 't1', kind: 'assistant_text', text: 'c', deltaSeq: 3 }, sm)
  const mid = sm.get('s:t1')
  // Core invariant: the persisted watermark is the CONTIGUOUS applied prefix,
  // never the non-contiguous highest seen seq (old bug persisted 3 → seq2 dropped).
  assert.equal(mid.deltaBase, 1, 'after seq1+seq3 (seq2 missing), persisted watermark stays contiguous 1 (not 3)')
  assert.equal(mid.text, 'ac', 'seq1+seq3 content applied (a,c)')
  // Persist the contiguous watermark and reload BEFORE seq2 arrives.
  const reload = new Map()
  reload.set('s:t1', { messageId: 'seed', text: mid.text, thinking: '', firstTextTs: 0, runId: 'r', deltaBase: mid.deltaBase, deltaSeqs: new Set() })
  // Delayed seq2 finally arrives post-reload → must NOT be skipped.
  applyDelta({ sessionId: 's', runId: 'r', turnId: 't1', kind: 'assistant_text', text: 'b', deltaSeq: 2 }, reload)
  const rr = reload.get('s:t1')
  assert.equal(rr.text, 'acb', 'reload must NOT skip delayed seq2 (zero-loss)')
  assert.equal(deltaApplied(rr, 2), true, 'seq2 reported applied after reload')
}
console.log('PASS reviewer repro: out-of-order seq1,seq3 then delayed seq2 never skipped')

// R2. replay/live duplicate seq3 applies exactly once (zero-dup).
{
  const sm = new Map()
  applyDelta({ sessionId: 's', runId: 'r', turnId: 't', kind: 'assistant_text', text: 'a', deltaSeq: 1 }, sm)
  applyDelta({ sessionId: 's', runId: 'r', turnId: 't', kind: 'assistant_text', text: 'b', deltaSeq: 2 }, sm)
  applyDelta({ sessionId: 's', runId: 'r', turnId: 't', kind: 'assistant_text', text: 'c', deltaSeq: 3 }, sm)
  applyDelta({ sessionId: 's', runId: 'r', turnId: 't', kind: 'assistant_text', text: 'c', deltaSeq: 3 }, sm)
  applyDelta({ sessionId: 's', runId: 'r', turnId: 't', kind: 'assistant_text', text: 'c', deltaSeq: 3 }, sm)
  assert.equal(sm.get('s:t').text, 'abc', 'duplicate seq3 (replay+live) applies exactly once')
  assert.equal(sm.get('s:t').deltaBase, 3, 'watermark settles at contiguous 3')
}
console.log('PASS replay/live duplicate seq3 applies once')

// R3. repeated text at seq3/seq4 both append (no text-dedup of deltaSeq events).
{
  const sm = new Map()
  for (const [seq, t] of [[1, 'a'], [2, 'b'], [3, 'x'], [4, 'x']]) {
    applyDelta({ sessionId: 's', runId: 'r', turnId: 't', kind: 'assistant_text', text: t, deltaSeq: seq }, sm)
  }
  assert.equal(sm.get('s:t').text, 'abxx', 'repeated text at seq3/seq4 both append (abxx)')
}
console.log('PASS repeated text at seq3/seq4 both append')

// R4. ordered seq1,seq2,seq3 unchanged (zero-dup, zero-loss, correct order).
{
  const sm = new Map()
  for (const [seq, t] of [[1, 'a'], [2, 'b'], [3, 'c']]) {
    applyDelta({ sessionId: 's', runId: 'r', turnId: 't', kind: 'assistant_text', text: t, deltaSeq: seq }, sm)
  }
  assert.equal(sm.get('s:t').text, 'abc', 'ordered seq1/2/3 → abc (unchanged)')
  assert.equal(sm.get('s:t').deltaBase, 3, 'ordered delivery watermark at 3')
}
console.log('PASS ordered seq1/2/3 unchanged')

console.log('PASSED')
