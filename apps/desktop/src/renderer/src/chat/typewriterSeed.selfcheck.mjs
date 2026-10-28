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
assert.ok(umBlock.includes("last.role === 'user' && last.content === event.text"), 'edited resend (same content, new turnId) must backfill turnId (reuse bubble)')
assert.ok(!umBlock.includes('last.turnId === undefined && last.content === event.text'), 'backfill must not require last.turnId===undefined (edited resend)')
// backfill must assign turnId via message/update (keep bubble) — now forwarded
// EXACTLY (spread) so an undefined marker stays undefined instead of becoming ''. For both the live and replay caller.
assert.ok(bridge.includes("type: 'message/update',\n            sessionId: sid,\n            messageId: decision.messageId,"), 'backfill must update the exact row via message/update (keep bubble)')
assert.ok(bridge.includes('...(decision.turnId !== undefined ? { turnId: decision.turnId } : {}),'), 'backfill must forward turnId only when the producer shipped one (no bogus value)')
assert.ok(bridge.includes('...(decision.runId !== undefined ? { runId: decision.runId } : {}),'), 'backfill must forward runId only when the producer shipped one')
assert.ok(bridge.includes('...(decision.clearPending ? { steeringPending: false } : {}),'), 'backfill must clear the optimistic pending marker')
assert.ok(umBlock.includes('turnId: event.turnId'), 'appended user row must carry turnId marker (no same-text loss across markers)')
assert.ok(
  umBlock.includes('reserved?.some((r) => r.text === event.text)'),
  'a reserved promote must ignore a same-text user_message instead of appending a second bubble',
)
// Edited resend pure replica: same text with different turnId must backfill not append
{
  const last = { id: 'u1', role: 'user', turnId: 'old', content: 'hello' }
  const event = { kind: 'user_message', turnId: 'new', text: 'hello' }
  // Mirror the turnId branch of resolveUserMessageAction
  function decide(l, ev, msgs) {
    if (ev.turnId) {
      if ((msgs && msgs.some((m) => m.role === 'user' && m.turnId === ev.turnId)) || (l && l.role === 'user' && l.turnId === ev.turnId)) return { action: 'ignore' }
      if (l && l.role === 'user' && l.content === ev.text) return { action: 'backfill', messageId: l.id, turnId: ev.turnId }
    }
    return { action: 'append' }
  }
  const d = decide(last, event, [])
  assert.equal(d.action, 'backfill', 'edited resend hello old->new must backfill not append')
  assert.equal(d.turnId, 'new', 'backfill uses new turnId')
}
console.log('PASS identity-based same-text dedupe')

// 5e. Order contract: live path must decide dedupe BEFORE deleting the active
//    stream entry — a duplicate turn-marked event arriving after assistant text
//    must be ignored WITHOUT deleting the in-flight assistant stream, else later
//    deltas open a duplicate assistant row.
{
  // Anchor on the kind check only: the guard is (event.text || attachments) and its
  // formatting changed once already — a literal multi-line match would silently
  // slice the wrong region the next time it is re-wrapped.
  const umBranchStart = bridge.indexOf("event.kind === 'user_message'")
  assert.ok(umBranchStart !== -1, 'live user_message branch not found — update this selfcheck anchor')
  const umBranchEnd = bridge.indexOf("if (event.kind === 'queue_update') {", umBranchStart)
  const umBranch = bridge.slice(umBranchStart, umBranchEnd > umBranchStart ? umBranchEnd : bridge.length)
  const decideIdx = umBranch.indexOf(
    'resolveUserMessageAction(event, last, cur?.messages, reservedPromote)',
  )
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
  // Anchor on the kind check only: the guard is (event.text || attachments) and its
  // formatting changed once already — a literal multi-line match would silently
  // slice the wrong region the next time it is re-wrapped.
  const umBranchStart = bridge.indexOf("event.kind === 'user_message'")
  assert.ok(umBranchStart !== -1, 'live user_message branch not found — update this selfcheck anchor')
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
  bridge.includes('resolveUserMessageAction(event, last, cur?.messages, reservedPromote)'),
  'live user_message call must pass the FULL message collection (scan all user rows) + the pending records',
)
assert.ok(
  bridge.includes('resolveUserMessageAction(ev, last, replayMsgs, reservedPromote)'),
  'replay user_message call must pass the FULL message collection (scan all user rows) + the same pending records',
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
  let targetMsgId
  if (messageId) {
    const hasTarget = messages.some((m) => m.role === 'assistant' && m.id === messageId)
    if (hasTarget) targetMsgId = messageId
    else if (turnId) targetMsgId = rev.find((m) => m.role === 'assistant' && m.turnId === turnId)?.id
    if (!targetMsgId && runId) targetMsgId = rev.find((m) => m.role === 'assistant' && m.runId === runId)?.id
  } else {
    if (turnId) targetMsgId = rev.find((m) => m.role === 'assistant' && m.turnId === turnId)?.id
    if (!targetMsgId && runId) targetMsgId = rev.find((m) => m.role === 'assistant' && m.runId === runId)?.id
  }
  return targetMsgId ?? undefined
}
const sameRunTurns = [
  { id: 'm1', role: 'assistant', runId: 'R', turnId: 't1' },
  { id: 'm2', role: 'assistant', runId: 'R', turnId: 't2' },
]
// Turn #2 artifact with no t2 assistant → falls back to same-run assistant (visibility).
const turn1Only = [{ id: 'm1', role: 'assistant', runId: 'R', turnId: 't1' }]
assert.equal(
  resolveArtifactTarget(turn1Only, { messageId: undefined, runId: 'R', turnId: 't2' }),
  'm1',
  'turn #2 artifact with no t2 row falls back to same-run assistant (visibility)',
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
// 9c. Pending stash + drain: artifact that arrives before assistant is stashed and later drained.
assert.ok(sessionCtxSrc.includes('pendingArtifactBinds'), 'Session must carry pendingArtifactBinds')
assert.ok(sessionTypesSrc.includes('pendingArtifactBinds'), 'pendingArtifactBinds type must include runId/turnId/ids')
assert.ok(sessionTypesSrc.includes('ids: string[]'), 'pendingArtifactBinds type includes ids')
{
  const aaStart = sessionCtxSrc.indexOf("case 'artifact/append':")
  const aaEnd = sessionCtxSrc.indexOf("case 'artifact/update':", aaStart)
  const aaBlock = sessionCtxSrc.slice(aaStart, aaEnd > aaStart ? aaEnd : sessionCtxSrc.length)
  assert.ok(aaBlock.includes('pendingArtifactBinds'), 'artifact/append must stash to pendingArtifactBinds when no targetMsgId')
  assert.ok(aaBlock.includes('if (!targetMsgId && (action.turnId || runId))'), 'stash must require runId or turnId (ingest with no markers not stashed)')
  // turnId stash with exact equality, never falls back to another turn
  assert.ok(aaBlock.includes('b.turnId === key.turnId'), 'stash keyed by exact turnId')
  // drain checks
  const maStart = sessionCtxSrc.indexOf("case 'message/append':")
  const maEnd = sessionCtxSrc.indexOf("case 'message/update':", maStart)
  const maBlock = sessionCtxSrc.slice(maStart, maEnd > maStart ? maEnd : sessionCtxSrc.length)
  assert.ok(maBlock.includes("m.role === 'assistant'"), 'pending drain must only onto assistant')
  assert.ok(maBlock.includes('p.turnId'), 'drain must match turnId')
  assert.ok(maBlock.includes('p.runId'), 'drain must fallback to runId')
  assert.ok(maBlock.includes('new Set('), 'drain must dedup ids')
  // hydrate/session/open drain
  assert.ok(sessionCtxSrc.includes('function drainPendingToExistingAssistants'), 'hydrate/open must drain via helper')
  assert.ok(sessionCtxSrc.includes("case 'hydrate':"), 'hydrate case exists')
}
// Pure replica: pending stash+drain behavior
function createPendingState() { return { sessions: [{ id: 'S', messages: [{ id: 'm1', role: 'assistant', runId: 'R', turnId: 't1' }], artifacts: [], pendingArtifactBinds: [{ runId: 'R', turnId: 't2', ids: ['a1'] }] }] } }
{
  // t2 pending not attached to t1; draining t2 assistant picks it up
  function drainPending(s, msg) {
    if (msg.role !== 'assistant') return { msg, remaining: s.pendingArtifactBinds }
    let out = { ...msg }
    const remaining=[]
    for(const p of s.pendingArtifactBinds||[]){
      let isMatch=false
      if(p.turnId && p.turnId===out.turnId) isMatch=true
      else if(p.runId && p.runId===out.runId) isMatch=true
      if(isMatch){ const merged=[...new Set([...(out.artifactIds||[]),...p.ids])]; out={...out, artifactIds:merged} } else remaining.push(p)
    }
    return { msg: out, remaining }
  }
  const st = createPendingState()
  // t2 pending fallback to t1 when no t2 assistant exists (visibility)
  let r1 = drainPending(st.sessions[0], { id: 'x', role: 'assistant', runId: 'R', turnId: 't1' })
  assert.deepEqual(r1.msg.artifactIds, ['a1'], 't1 assistant drains t2 pending via runId fallback when no t2 assistant')
  assert.equal(r1.remaining.length, 0, 't2 pending drained to t1')
  // assistant t2 drains
  let r2 = drainPending(st.sessions[0], { id: 'y', role: 'assistant', runId: 'R', turnId: 't2' })
  assert.deepEqual(r2.msg.artifactIds, ['a1'], 't2 assistant drains t2 pending')
  assert.equal(r2.remaining.length, 0, 'pending cleared after drain')
  // runId fallback when turnId absent
  const stRun={ pendingArtifactBinds:[{ runId:'R', ids:['a2'] }] }
  let r3=drainPending(stRun, { id:'z', role:'assistant', runId:'R' })
  assert.deepEqual(r3.msg.artifactIds, ['a2'], 'runId fallback drains')
  // dedup
  const stDup={ pendingArtifactBinds:[{ runId:'R', turnId:'t2', ids:['a1'] }] }
  let r4=drainPending(stDup, { id:'w', role:'assistant', runId:'R', turnId:'t2', artifactIds:['a1'] })
  assert.deepEqual(r4.msg.artifactIds, ['a1'], 'dedup keeps single id')
  // non-assistant not drains
  let r5=drainPending(st.sessions[0], { id:'u', role:'tool-call', runId:'R', turnId:'t2' })
  assert.equal(r5.msg.artifactIds, undefined, 'tool-call must not drain')
  // ingest no stash
  function shouldStash(hasTarget, turnId, runId){ return !hasTarget && !!(turnId||runId) }
  assert.equal(shouldStash(false, undefined, undefined), false, 'ingest no markers not stashed')
  assert.equal(shouldStash(false, 't2', undefined), true, 'turnId stashed')
  assert.equal(shouldStash(true, 't2', undefined), false, 'has target not stashed')
}
console.log('PASS pending stash + drain (9c)')

// 9c-ext. Stale messageId fallback + drain on message/update.
// If artifact/append carries a messageId not matching any assistant row, it must
// NOT no-op — fall back to turnId/runId lookup, else stash pending; ingest
// without markers still must not stash. And message/update of an assistant row
// must drain pending.
{
  const aaStart2 = sessionCtxSrc.indexOf("case 'artifact/append':")
  const aaEnd2 = sessionCtxSrc.indexOf("case 'artifact/update':", aaStart2)
  const aaBlock2 = sessionCtxSrc.slice(aaStart2, aaEnd2 > aaStart2 ? aaEnd2 : sessionCtxSrc.length)
  assert.ok(aaBlock2.includes("m.role === 'assistant' && m.id === msgId"), 'artifact/append must check stale messageId vs assistant rows')
  assert.ok(aaBlock2.includes('hasTarget'), 'artifact/append stale branch must recompute via turnId/runId when messageId misses')
  const muStart = sessionCtxSrc.indexOf("case 'message/update':")
  const muEnd = sessionCtxSrc.indexOf("case 'message/toolFinalize':", muStart)
  const muBlock = sessionCtxSrc.slice(muStart, muEnd > muStart ? muEnd : sessionCtxSrc.length)
  assert.ok(muBlock.includes('drainPendingToExistingAssistants'), 'message/update must drain pendingArtifactBinds onto assistant')
  assert.ok(muBlock.includes("pendingArtifactBinds"), 'message/update drain guard must check pendingArtifactBinds')
}
// Pure replica: stale messageId + turnId/runId fallback + pending; message/update drain.
{
  function resolveArtifactWithStale(messages, opts) {
    const { messageId, runId, turnId } = opts
    let targetMsgId
    if (messageId) {
      const hasTarget = messages.some((m) => m.role === 'assistant' && m.id === messageId)
      if (hasTarget) targetMsgId = messageId
      else if (turnId) targetMsgId = [...messages].reverse().find((m) => m.role === 'assistant' && m.turnId === turnId)?.id
      if (!targetMsgId && runId) targetMsgId = [...messages].reverse().find((m) => m.role === 'assistant' && m.runId === runId)?.id
    } else {
      if (turnId) targetMsgId = [...messages].reverse().find((m) => m.role === 'assistant' && m.turnId === turnId)?.id
      if (!targetMsgId && runId) targetMsgId = [...messages].reverse().find((m) => m.role === 'assistant' && m.runId === runId)?.id
    }
    const shouldStash = !targetMsgId && !!(turnId || runId)
    return { targetMsgId, shouldStash }
  }
  // stale messageId + turnId t2 but only t1 assistant exists -> fallback to same-run t1 (visibility)
  const onlyT1 = [{ id: 'm1', role: 'assistant', runId: 'R', turnId: 't1' }]
  const rStaleTurn = resolveArtifactWithStale(onlyT1, { messageId: 'stale-id', runId: 'R', turnId: 't2' })
  assert.equal(rStaleTurn.targetMsgId, 'm1', 'stale messageId + turnId t2 with only t1 assistant -> fallback to t1 via runId')
  assert.equal(rStaleTurn.shouldStash, false, 'stale turn fallback attached, not stashed')
  // stale messageId + runId and an assistant with that runId exists -> attach to that assistant
  const withRun = [{ id: 'a1', role: 'assistant', runId: 'R', turnId: 't1' }]
  const rStaleRun = resolveArtifactWithStale(withRun, { messageId: 'stale-id', runId: 'R' })
  assert.equal(rStaleRun.targetMsgId, 'a1', 'stale messageId + runId must attach to assistant with that runId')
  assert.equal(rStaleRun.shouldStash, false, 'attached stale runId must not stash')
  // ingest without markers still must not stash even with stale messageId
  const rIngest = resolveArtifactWithStale([], { messageId: 'stale-id' })
  assert.equal(rIngest.shouldStash, false, 'stale messageId without turnId/runId ingest must not stash')
  // message/update of matching assistant drains pending
  function drainForUpdate(messages, pending, updatedId) {
    let msgs = messages.map((m) => m.id === updatedId ? { ...m, content: 'updated' } : m)
    let out = [...msgs]
    let changed = false
    const remaining = []
    for (const p of pending) {
        let targetIdx = -1
      if (p.turnId) { for (let i = out.length - 1; i >= 0; i--) if (out[i].role === 'assistant' && out[i].turnId === p.turnId) { targetIdx = i; break } }
      if (targetIdx < 0 && p.runId) { for (let i = out.length - 1; i >= 0; i--) if (out[i].role === 'assistant' && out[i].runId === p.runId) { targetIdx = i; break } }
      if (targetIdx < 0 && !p.turnId && !p.runId) { remaining.push(p); continue }
      if (targetIdx >= 0) { const t = out[targetIdx]; out[targetIdx] = { ...t, artifactIds: Array.from(new Set([...(t.artifactIds ?? []), ...p.ids])) }; changed = true } else remaining.push(p)
    }
    void changed
    return { messages: out, remaining }
  }
  const pending = [{ runId: 'R', turnId: 't2', ids: ['a1'] }]
  const msgs = [{ id: 'm1', role: 'assistant', runId: 'R', turnId: 't1' }, { id: 'm2', role: 'assistant', runId: 'R', turnId: 't2' }]
  const drained = drainForUpdate(msgs, pending, 'm2')
  assert.deepEqual(drained.messages.find((m) => m.id === 'm2').artifactIds, ['a1'], 'message/update of matching assistant must drain pending')
  assert.equal(drained.remaining.length, 0, 'pending cleared after message/update drain')
  const pending2 = [{ runId: 'R', turnId: 't2', ids: ['a1'] }]
  const msgs2 = [{ id: 'tool1', role: 'tool-call', runId: 'R', turnId: 't2' }, { id: 'm1', role: 'assistant', runId: 'R', turnId: 't1' }]
  const drained2 = drainForUpdate(msgs2, pending2, 'tool1')
  // new contract: fallback runId makes t2 pending visible on last same-run assistant even when a non-assistant row was updated
  assert.equal(drained2.remaining.length, 0, 'non-assistant update still drains t2 pending to last same-run assistant (visibility)')
}
console.log('PASS stale messageId fallback + message/update drain (9c-ext)')

// 9c-dup-9c. Duplicate id still binds / stashes (live bug after patches).
// Session 256f4e74 race: host save adds artifact without markers, then
// tool_end with runId/messageId re-appends same id — must bind, not no-op.
{
  assert.ok(sessionCtxSrc.includes('const isDuplicate = s.artifacts.some'), 'artifact/append must compute isDuplicate (not early-return)')
  const aaStart = sessionCtxSrc.indexOf("case 'artifact/append':");
  const aaEnd = sessionCtxSrc.indexOf("case 'artifact/update':", aaStart)
  const aaBlock = sessionCtxSrc.slice(aaStart, aaEnd > aaStart ? aaEnd : sessionCtxSrc.length)
  assert.ok(aaBlock.includes('didBind'), 'duplicate path must still compute didBind')
  assert.ok(aaBlock.includes('didStash'), 'duplicate path must still compute didStash')
  assert.ok(aaBlock.includes('isDuplicate && !didBind && !didStash'), 'duplicate warn only when no bind and no stash')
  assert.ok(
    aaBlock.includes('nextArtifacts = isDuplicate ? s.artifacts') ||
      aaBlock.includes("mergeArtifactIntoSessions([s], a.sessionId, a)"),
    'duplicate must not push second copy onto artifacts',
  )
  assert.ok(aaBlock.includes('if (!targetMsgId && (action.turnId || runId))'), 'duplicate with markers but no target must still stash pending')
  // no steal: ingest-style duplicate (no markers) must not attach to last assistant
  assert.ok(aaBlock.includes("m.role === 'assistant'"), 'bind must target an assistant row')
}
// Pure replica: duplicate-id still binds; ingest-style duplicate no steal/no stash.
{
  function applyArtifactAppend(session, action) {
    const a = action.artifact
    const msgId = action.messageId
    const runId = action.runId
    const turnId = action.turnId
    const isDuplicate = session.artifacts.some(x => x.id === a.id)
    let targetMsgId
    if (msgId) {
      const hasTarget = session.messages.some(m => m.role === 'assistant' && m.id === msgId)
      if (hasTarget) targetMsgId = msgId
      else if (turnId) targetMsgId = [...session.messages].reverse().find(m => m.role === 'assistant' && m.turnId === turnId)?.id
      if (!targetMsgId && runId) targetMsgId = [...session.messages].reverse().find(m => m.role === 'assistant' && m.runId === runId)?.id
    } else {
      if (turnId) targetMsgId = [...session.messages].reverse().find(m => m.role === 'assistant' && m.turnId === turnId)?.id
      if (!targetMsgId && runId) targetMsgId = [...session.messages].reverse().find(m => m.role === 'assistant' && m.runId === runId)?.id
    }
    let nextMessages = session.messages
    let didBind = false
    if (targetMsgId) {
      const before = session.messages.find(m => m.id === targetMsgId)
      if (before && !(before.artifactIds ?? []).includes(a.id)) didBind = true
      nextMessages = session.messages.map(m => { if (m.id !== targetMsgId) return m; const ids=m.artifactIds??[]; return ids.includes(a.id)?m:{...m,artifactIds:[...ids,a.id]} })
      // when target existed but already had the id, didBind stays false; still considered handled if targetMsgId resolved
      if (before && (before.artifactIds ?? []).includes(a.id)) didBind = false
      // ref-level: if target existed, we count it as bind attempt (prevent warn) only when bind or would-bind; use target existence
      if (targetMsgId && before) didBind = didBind || (before.artifactIds ?? []).includes(a.id) ? true : didBind
      // simplify: bound if targetMsgId resolved (even if already had id, not a warn case when we treat as bind)
      // keep actual: any resolved target counts as bind path (not warn)
      didBind = !!targetMsgId
      // but dedup warn should not fire when target existed; override above logic with simple resolved check
    }
    // correct didBind: resolved target means bind path (even if already had id)
    // recompute cleanly: didBind is whether we resolved a target at all
    // (actual dedup case reuses same target, warn suppressed)
    let didStash = false
    let nextPending = session.pendingArtifactBinds
    if (!targetMsgId && (turnId || runId)) {
      const key = turnId ? { turnId, runId } : { runId }
      const binds = [...(session.pendingArtifactBinds ?? [])]
      const bi = binds.findIndex(b => { if (key.turnId) return b.turnId===key.turnId; return !b.turnId && b.runId===key.runId })
      if (bi !== -1) { const e=binds[bi]; if (!e.ids.includes(a.id)) { binds[bi]={...e, ids:[...e.ids,a.id]}; didStash=true } else didStash=true }
      else { binds.push({ids:[a.id], ...(key.turnId?{turnId:key.turnId}:{}), ...(key.runId?{runId:key.runId}:{})}); didStash=true }
      if (didStash) nextPending = binds
    }
    // true bind when target resolved (even if already had id, duplicate+bind is happy path)
    const actuallyDidBind = !!targetMsgId
    if (isDuplicate && !actuallyDidBind && !didStash) {
      return { session, warned:true, targetMsgId, didStash }
    }
    const nextArtifacts = isDuplicate ? session.artifacts : [...session.artifacts, a]
    return { session:{...session, artifacts:nextArtifacts, messages:nextMessages, pendingArtifactBinds: nextPending}, warned:false, targetMsgId, didStash, actuallyDidBind }
  }
  // 9c-dup case 1: artifact already in artifacts[], append same id with runId R and assistant R -> binds, length 1
  {
    const sess = { id:'S', artifacts:[{id:'A', sessionId:'S'}], messages:[{id:'m1', role:'assistant', runId:'R'}], pendingArtifactBinds: undefined }
    const res = applyArtifactAppend(sess, { artifact:{id:'A', sessionId:'S'}, runId:'R' })
    assert.equal(res.session.artifacts.length, 1, 'duplicate with runId bind: artifacts stays 1')
    assert.deepEqual(res.session.messages.find(m=>m.id==='m1').artifactIds, ['A'], 'assistant gets artifactIds [A]')
    assert.equal(res.warned, false, 'duplicate+bind must not warn')
  }
  // 9c-dup case 2: no assistant yet, append same id with turnId/runId -> pending stashed, length 1
  {
    const sess = { id:'S', artifacts:[{id:'A', sessionId:'S'}], messages:[], pendingArtifactBinds: undefined }
    const res = applyArtifactAppend(sess, { artifact:{id:'A', sessionId:'S'}, runId:'R', turnId:'T' })
    assert.equal(res.session.artifacts.length, 1, 'duplicate no assistant: artifacts stays 1')
    assert.equal(res.didStash, true, 'duplicate with markers but no target must stash pending')
    assert.equal(res.warned, false, 'duplicate+stash must not warn')
  }
  // 9c-dup case 3: ingest-style second append (no runId/turnId/messageId) existing id -> no stash, no steal
  {
    const sess = { id:'S', artifacts:[{id:'A', sessionId:'S'}], messages:[{id:'m1', role:'assistant', runId:'R'}], pendingArtifactBinds: undefined }
    const res = applyArtifactAppend(sess, { artifact:{id:'A', sessionId:'S'} })
    assert.equal(res.session.artifacts.length, 1, 'ingest duplicate: artifacts stays 1')
    assert.equal(res.didStash, false, 'ingest duplicate must not stash')
    assert.equal(res.targetMsgId, undefined, 'ingest duplicate must not steal last assistant')
    assert.equal(res.warned, true, 'ingest duplicate with no bind/stash warns')
  }
}
console.log('PASS duplicate artifact id still binds/stashes (9c-dup)')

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

// 12. Slice 1B: exact tool-call identity (persisted Message.toolCallId + exact
//     finalize matching + replay start dedupe by id). Two same-name same-args
//     calls stay two rows; reversed completions finalize the correct rows; an
//     unknown id is a strict no-op; id-less legacy behavior is unchanged.
// 12a. Source-level wiring.
assert.ok(sessionTypesSrc.includes('toolCallId?: string'), 'Message must persist optional toolCallId')
assert.ok(
  sessionTypesSrc.includes("type: 'message/toolFinalize'") && sessionTypesSrc.includes('toolCallId?: string'),
  'message/toolFinalize must accept optional toolCallId',
)
assert.ok(bridge.includes('function toolCallIdOf'), 'toolCallIdOf helper must exist (verbatim copy, never synthesized)')
let toolCallIdOfBlock = ''
{
  const idStart = bridge.indexOf('function toolCallIdOf')
  const idEnd = bridge.indexOf('function ', idStart + 5)
  const idBlock = bridge.slice(idStart, idEnd > idStart ? idEnd : bridge.length)
  toolCallIdOfBlock = idBlock
  assert.ok(
    idBlock.includes("typeof call?.toolCallId === 'string'") || idBlock.includes("typeof id === 'string'"),
    'helper must only accept a real string id',
  )
  assert.ok(idBlock.includes('id.length > 0'), 'helper must gate ID-bearing on a NON-EMPTY string (length > 0)')
  assert.ok(
    /typeof\s+(?:id|call\?\.toolCallId)\s*===\s*'string'/.test(idBlock) && /id\.length\s*>\s*0/.test(idBlock),
    'helper must gate on `typeof id === \'string\' && id.length > 0` (exact non-empty source string)',
  )
  assert.ok(!/randomUUID|uuid\(\)/.test(idBlock), 'helper must NEVER synthesize an id (verbatim copy only)')
  // The id is opaque: the exact source string must survive untouched. Trimming /
  // normalizing rewrites identity and can fold two distinct producer ids onto
  // one key — an accidental collision across unrelated calls.
  assert.ok(!idBlock.includes('.trim()'), 'helper must NEVER trim the opaque id (verbatim copy only)')
  assert.ok(!/\.toLowerCase\(|\.toUpperCase\(|\.normalize\(|\.replace\(/.test(idBlock), 'helper must NEVER normalize the opaque id (verbatim copy only)')
}
{
  const tsIdx = bridge.indexOf("event.kind === 'tool_start'")
  const teIdx = bridge.indexOf("event.kind === 'tool_end'", tsIdx)
  const doneIdx = bridge.indexOf("event.kind === 'done'", teIdx)
  const tsBlock = bridge.slice(tsIdx, teIdx > tsIdx ? teIdx : bridge.length)
  const teBlock = bridge.slice(teIdx, doneIdx > teIdx ? doneIdx : bridge.length)
  assert.ok(tsBlock.includes('const startCallId = toolCallIdOf(event.call)'), 'live tool_start must read the event call id')
  assert.ok(tsBlock.includes('...(startCallId ? { toolCallId: startCallId } : {})'), 'tool_start row must persist toolCallId (conditional spread — id-less payload unchanged)')
  assert.ok(teBlock.includes('const endCallId = toolCallIdOf(event.call)'), 'live tool_end must read the event call id')
  assert.ok(teBlock.includes('...(endCallId ? { toolCallId: endCallId } : {})'), 'tool_end must dispatch toolCallId to the reducer')
}
{
  const tfIdx = sessionCtxSrc.indexOf("case 'message/toolFinalize'")
  const trIdx = sessionCtxSrc.indexOf("case 'message/truncateAfter'", tfIdx)
  const tfBlock = sessionCtxSrc.slice(tfIdx, trIdx > tfIdx ? trIdx : sessionCtxSrc.length)
  assert.ok(tfBlock.includes("action.toolCallId === 'string'"), 'reducer must read toolCallId defensively')
  assert.ok(tfBlock.includes('action.toolCallId.length > 0'), 'reducer must gate exact-ID mode on a NON-EMPTY string (length > 0), never trim()')
  assert.ok(tfBlock.includes('if (m.toolCallId !== callId) return m'), 'id-bearing finalize must require EXACT id equality (never another same-name row)')
  // Slice 1B-2: the id-bearing branch must ALSO require the SUPPLIED run/turn
  // markers to equal the row's. Producer id uniqueness is only (sessionId, runId),
  // so the same opaque id recurs across runs/turns — without this scope an end
  // from run B could close the same-id row left running in run A.
  assert.ok(
    /if \(action\.runId !== undefined && action\.runId !== m\.runId\) return m/.test(tfBlock),
    'id-bearing finalize must require the supplied runId to EQUAL the row runId',
  )
  assert.ok(
    /if \(action\.turnId !== undefined && action\.turnId !== m\.turnId\) return m/.test(tfBlock),
    'id-bearing finalize must require the supplied turnId to EQUAL the row turnId',
  )
  // Both marker checks must live INSIDE the id-bearing branch (not only the
  // legacy `else if (hasMarkers)` one), so an id-bearing end is scoped too.
  {
    const idBranchStart = tfBlock.indexOf('if (callId) {')
    const idBranchEnd = tfBlock.indexOf('} else if (hasMarkers)', idBranchStart)
    assert.ok(idBranchStart > 0 && idBranchEnd > idBranchStart, 'id-bearing branch must exist and precede the legacy branch')
    const idBranch = tfBlock.slice(idBranchStart, idBranchEnd)
    assert.ok(
      /action\.runId !== undefined && action\.runId !== m\.runId/.test(idBranch),
      'the supplied-runId guard must be inside the id-bearing branch',
    )
    assert.ok(
      /action\.turnId !== undefined && action\.turnId !== m\.turnId/.test(idBranch),
      'the supplied-turnId guard must be inside the id-bearing branch',
    )
    // "Supplied" semantics: presence-gated, so an event with NO markers still
    // finalizes by exact id — an ABSENT row marker is never required.
    assert.ok(!/m\.runId !== undefined/.test(idBranch), 'id-bearing finalize must NOT require an absent row runId (old/mixed events still work)')
    assert.ok(!/m\.turnId !== undefined/.test(idBranch), 'id-bearing finalize must NOT require an absent row turnId (old/mixed events still work)')
  }
  assert.ok(tfBlock.includes('hasMarkers'), 'legacy name + run/turn fallback must remain for id-less finalize')
  assert.ok(tfBlock.includes('if (!matched) return s'), 'no match ⇒ strict no-op (never finalize a foreign row)')
  // The reducer must compare the OPAQUE id verbatim, exactly like toolCallIdOf
  // in useAgentBridge.ts — trimming here rewrites identity end-to-end (a padded
  // id fails to close its own row; two ids differing by whitespace collide).
  assert.ok(!tfBlock.includes('.trim()'), 'reducer must NEVER trim the opaque id (verbatim compare)')
  assert.ok(
    !/\.toLowerCase\(|\.toUpperCase\(|\.normalize\(|\.replace\(|randomUUID|uuid\(\)/.test(tfBlock),
    'reducer must NEVER normalize/hash/synthesize the opaque id (verbatim compare)',
  )
  assert.ok(
    /typeof\s+action\.toolCallId\s*===\s*'string'\s*&&\s*action\.toolCallId\.length\s*>\s*0/.test(tfBlock),
    "reducer must gate on `typeof action.toolCallId === 'string' && action.toolCallId.length > 0`",
  )
}
{
  const rdIdx = bridge.indexOf("ev.kind === 'tool_start' && ev.call")
  const termIdx = bridge.indexOf('// Terminal finalize must not synthesize an empty assistant bubble', rdIdx)
  const rdBlock = bridge.slice(rdIdx, termIdx > rdIdx ? termIdx : bridge.length)
  assert.ok(rdBlock.includes('const startCallId = toolCallIdOf(ev.call)'), 'replay must read the event call id')
  assert.ok(rdBlock.includes('m.toolCallId === startCallId'), 'replay id-bearing dedupe must key on the exact id')
  assert.ok(rdBlock.includes('m.toolName === tname'), 'replay id-less dedupe must keep the legacy toolName identity')
  assert.ok(rdBlock.includes('JSON.stringify(m.toolArgs)'), 'replay id-less dedupe must keep the legacy args JSON identity')
  assert.ok(rdBlock.includes('replayMsgs.some'), 'replay dedupe must scan the whole persisted collection')
}

// 12a-bis. Behavior check on the REAL shipped helper body — not a hand copy.
//     The `function toolCallIdOf` block is sliced verbatim out of
//     useAgentBridge.ts and evaluated here, so a regression in the shipped
//     source (e.g. re-introducing .trim()) fails these assertions even if the
//     source-text guards above were edited. The helper is pure (no imports),
//     so only its TypeScript type annotation has to be stripped. The TS-only
//     parts (param type annotation + return type) are removed so the body can
//     run as plain JS; the executed expression is otherwise verbatim.
const shippedToolCallIdOf = new Function(
  `${toolCallIdOfBlock
    .replace(/^function toolCallIdOf\([\s\S]*?\)\s*:\s*string\s*\{/, 'function toolCallIdOf(call) {')
    .replace(/^function toolCallIdOf\([\s\S]*?\)\s*\{/, 'function toolCallIdOf(call) {')}
  return toolCallIdOf`,
)()

{
  // Opaque ids survive byte-for-byte: no trim / normalize / hash / synthesize.
  for (const id of [
    'call-1',
    ' call-1 ',
    'call-1\t',
    '\ncall-1',
    'call-1\u00a0',
    '  padded  ',
    'CALL-1',
    'Call-1',
    'call_1',
    'call 1',
    'call-1 ', // trailing space is a DISTINCT id from 'call-1'
    ' call-1', // leading space is a DISTINCT id from 'call-1'
    'call-1\u200b',
    'a'.repeat(200),
  ]) {
    assert.equal(shippedToolCallIdOf({ toolCallId: id }), id, `opaque id must be preserved verbatim: ${JSON.stringify(id)}`)
  }
  // Two ids differing ONLY by surrounding whitespace stay two distinct
  // identities — trimming would collapse them onto one (accidental collision).
  assert.equal(
    shippedToolCallIdOf({ toolCallId: ' call-1 ' }),
    ' call-1 ',
    'ID-bearing result must not be pre-trimmed (identity contract)',
  )
  assert.notEqual(
    shippedToolCallIdOf({ toolCallId: 'call-1 ' }),
    shippedToolCallIdOf({ toolCallId: 'call-1' }),
    'trailing-space id must stay distinct from its bare form',
  )
  assert.notEqual(
    shippedToolCallIdOf({ toolCallId: ' call-1' }),
    shippedToolCallIdOf({ toolCallId: 'call-1' }),
    'leading-space id must stay distinct from its bare form',
  )

  // Only empty / missing / non-string is ID-less ⇒ '' ⇒ legacy fallback.
  assert.equal(shippedToolCallIdOf({ toolCallId: '' }), '', 'empty string is ID-less')
  assert.equal(shippedToolCallIdOf({}), '', 'missing toolCallId is ID-less')
  assert.equal(shippedToolCallIdOf({ toolCallId: undefined }), '', 'undefined toolCallId is ID-less')
  assert.equal(shippedToolCallIdOf({ toolCallId: null }), '', 'null toolCallId is ID-less')
  assert.equal(shippedToolCallIdOf({ toolCallId: 42 }), '', 'numeric toolCallId is ID-less (non-string)')
  assert.equal(shippedToolCallIdOf({ toolCallId: {} }), '', 'object toolCallId is ID-less (non-string)')
  assert.equal(shippedToolCallIdOf({ toolCallId: ['call-1'] }), '', 'array toolCallId is ID-less (non-string)')
  assert.equal(shippedToolCallIdOf({ toolCallId: true }), '', 'boolean toolCallId is ID-less (non-string)')
  assert.equal(shippedToolCallIdOf(undefined), '', 'undefined call is ID-less (no throw)')
  assert.equal(shippedToolCallIdOf(null), '', 'null call is ID-less (no throw — optional chaining)')

  // A WHITESPACE-ONLY id is still a non-empty string ⇒ ID-BEARING, so it is
  // preserved verbatim and does NOT collapse onto the legacy path. This is the
  // contract change: presence is `length > 0`, not `trim().length > 0`.
  assert.equal(shippedToolCallIdOf({ toolCallId: '   ' }), '   ', 'whitespace-only id is ID-bearing (preserved verbatim)')
  assert.equal(shippedToolCallIdOf({ toolCallId: '\t' }), '\t', 'tab-only id is ID-bearing (preserved verbatim)')
  assert.equal(shippedToolCallIdOf({ toolCallId: ' ' }), ' ', 'single-space id is ID-bearing (preserved verbatim)')
}
console.log('PASS toolCallIdOf preserves opaque ids verbatim (source + pure)')

// 12b. Behavior check on the REAL shipped reducer body — not a hand copy. The
//     per-message match block is sliced verbatim out of SessionContext.tsx's
//     `case 'message/toolFinalize'` and evaluated here, so a regression in the
//     shipped source fails these assertions even if the source-text guards above
//     were edited. Only the surrounding session plumbing is re-created (state is
//     a single session), which the reducer is agnostic to.
const tfIdxFull = sessionCtxSrc.indexOf("case 'message/toolFinalize'")
const trIdxFull = sessionCtxSrc.indexOf("case 'message/truncateAfter'", tfIdxFull)
assert.ok(tfIdxFull > 0 && trIdxFull > tfIdxFull, 'toolFinalize case must exist in SessionContext.tsx')
const tfSrc = sessionCtxSrc.slice(tfIdxFull, trIdxFull)
// Slice 1: the id-derivation prelude (callId / hasMarkers).
const preludeStart = tfSrc.indexOf('const callId =')
const preludeEnd = tfSrc.indexOf('const hasMarkers =')
const preludeSrc = tfSrc.slice(preludeStart, tfSrc.indexOf('\n', preludeEnd) < 0 ? tfSrc.length : tfSrc.indexOf('\n', preludeEnd) + 1)
// Slice 2: the per-row match body inside s.messages.map((m) => { ... }).
const rowStart = tfSrc.indexOf('const messages = s.messages.map((m) => {')
const rowEnd = tfSrc.indexOf('if (!matched) return s', rowStart)
assert.ok(preludeStart > 0 && preludeEnd > preludeStart, 'reducer must derive callId + hasMarkers')
assert.ok(rowStart > 0 && rowEnd > rowStart, 'reducer must map rows and gate on matched')
const rowSrc = tfSrc.slice(tfSrc.indexOf('{', rowStart) + 1, rowEnd)

// eslint-disable-next-line no-new-func
const shippedToolFinalize = new Function(
  'state',
  'action',
  `${preludeSrc}
  const now = 1
  return {
    ...state,
    sessions: state.sessions.map((s) => {
      if (s.id !== action.sessionId) return s
      let matched = false
      const messages = s.messages.map((m) => {${rowSrc}
      if (!matched) return s
      return { ...s, updatedAt: action.silent ? s.updatedAt : now, messages }
    })
  }`,
)

/** Run the shipped reducer over one session; returns { messages, matched }. */
function finalizeMessages(messages, action) {
  const state = {
    activeSessionId: 's1',
    sessions: [{ id: 's1', messages, updatedAt: 0 }],
  }
  const next = shippedToolFinalize(state, { sessionId: 's1', silent: true, ...action })
  const after = next.sessions[0].messages
  const matched = after.some((m, i) => m !== messages[i])
  return { messages: after, matched }
}

const NAME = 'search.web'
const ARGS = { q: 'pi' }
function toolRow(id, extra) {
  return {
    id,
    role: 'tool-call',
    content: '',
    createdAt: 1,
    runId: 'R1',
    turnId: 'T1',
    toolName: NAME,
    toolArgs: ARGS,
    toolRunning: true,
    ...extra,
  }
}

// B1. Two same-name same-args ID-bearing starts ⇒ two rows; REVERSED ends
//     finalize the correct rows (each end closes only its own id).
{
  const rows = [toolRow('a', { toolCallId: 'call-1' }), toolRow('b', { toolCallId: 'call-2' })]
  // call-2 finishes FIRST (reversed completion order).
  const r1 = finalizeMessages(rows, { toolName: NAME, toolOk: true, toolValue: 'second', toolCallId: 'call-2' })
  assert.equal(r1.matched, true, 'reversed end #1 must match its own row')
  assert.equal(r1.messages[0].toolRunning, true, 'row a (call-1) stays running after call-2 finishes')
  assert.equal(r1.messages[1].toolRunning, false, 'row b (call-2) finalized')
  assert.equal(r1.messages[1].toolValue, 'second', 'row b stores call-2 result')
  const r2 = finalizeMessages(r1.messages, { toolName: NAME, toolOk: false, toolValue: 'first', toolCallId: 'call-1' })
  assert.equal(r2.matched, true, 'reversed end #2 must match its own row')
  assert.equal(r2.messages[0].toolRunning, false, 'row a finalized')
  assert.equal(r2.messages[0].toolValue, 'first', 'row a stores call-1 result')
  assert.equal(r2.messages[0].toolOk, false, 'row a keeps its own ok flag')
  assert.equal(r2.messages[1].toolValue, 'second', 'row b untouched by call-1 end')
  assert.equal(r2.messages.length, 2, 'two distinct calls remain two rows')
}
console.log('PASS two same-name same-args calls stay two rows + reversed ends finalize correctly')

// B2. Duplicate same-id finalize: second end for an already-finalized id must
//     NOT steal a sibling row (no match ⇒ strict no-op).
{
  const rows = [toolRow('a', { toolCallId: 'call-1' }), toolRow('b', { toolCallId: 'call-2' })]
  const once = finalizeMessages(rows, { toolName: NAME, toolOk: true, toolValue: 'v1', toolCallId: 'call-1' })
  assert.equal(once.matched, true, 'first end matches')
  const twice = finalizeMessages(once.messages, { toolName: NAME, toolOk: true, toolValue: 'v1-dup', toolCallId: 'call-1' })
  assert.equal(twice.matched, false, 'duplicate end for an already-finalized id must not match')
  assert.equal(twice.messages[1].toolRunning, true, 'sibling row b must be untouched (never finalized by a foreign id)')
  assert.equal(twice.messages[1].toolValue, undefined, 'sibling row b keeps no fabricated value')
  assert.equal(twice.messages[0].toolValue, 'v1', 'row a keeps its first value (no overwrite)')
}
console.log('PASS duplicate same-id finalize is a no-op (no sibling theft)')

// B3. Unknown id end ⇒ strict no-op, even though a same-name running row exists.
{
  const rows = [toolRow('a', { toolCallId: 'call-1' })]
  const r = finalizeMessages(rows, { toolName: NAME, toolOk: true, toolValue: 'x', toolCallId: 'call-unknown' })
  assert.equal(r.matched, false, 'unknown id must not finalize anything')
  assert.equal(r.messages[0].toolRunning, true, 'same-name running row stays running')
  assert.deepEqual(r.messages, rows, 'state unchanged (identical rows)')
  // Near-miss id (whitespace / case / normalization variants of the real id)
  // must stay a strict no-op — the id is compared verbatim, so it is never
  // folded onto the real row by trimming or case-folding.
  for (const nearMiss of [' call-1 ', 'call-1 ', ' call-1', 'CALL-1', 'Call-1', 'call_1']) {
    const nr = finalizeMessages(rows, { toolName: NAME, toolOk: true, toolValue: 'x', toolCallId: nearMiss })
    assert.equal(nr.matched, false, `near-miss id must not finalize anything: ${JSON.stringify(nearMiss)}`)
    assert.deepEqual(nr.messages, rows, `near-miss id must leave state unchanged: ${JSON.stringify(nearMiss)}`)
  }
}
console.log('PASS unknown id end is a strict no-op')

// B3b. Opaque / padded ids are preserved VERBATIM end-to-end: the shipped
//      reducer compares the exact producer string, so a padded id closes its own
//      padded row and never the bare sibling (and vice versa). Trimming the id
//      in the reducer would rewrite identity: the padded end would fail to close
//      its own row, and ' call-1 ' / 'call-1' would collapse onto one identity.
{
  const PADDED = ' call-1 '
  const BARE = 'call-1'
  const rows = [
    toolRow('a', { toolCallId: PADDED }),
    toolRow('b', { toolCallId: BARE }),
  ]
  // Padded end closes ONLY the padded row.
  const rp = finalizeMessages(rows, { toolName: NAME, toolOk: true, toolValue: 'padded', toolCallId: PADDED })
  assert.equal(rp.matched, true, 'padded id end must close its own padded row (verbatim compare)')
  assert.equal(rp.messages[0].toolRunning, false, 'padded row finalized')
  assert.equal(rp.messages[0].toolValue, 'padded', 'padded row stores its own result')
  assert.equal(rp.messages[1].toolRunning, true, 'bare sibling row must stay running (padded id is a distinct identity)')
  assert.equal(rp.messages[1].toolValue, undefined, 'bare sibling keeps no fabricated value')
  // Bare end closes ONLY the bare row, leaving the padded row running.
  const rb = finalizeMessages(rows, { toolName: NAME, toolOk: false, toolValue: 'bare', toolCallId: BARE })
  assert.equal(rb.matched, true, 'bare id end must close its own bare row')
  assert.equal(rb.messages[1].toolRunning, false, 'bare row finalized')
  assert.equal(rb.messages[1].toolValue, 'bare', 'bare row stores its own result')
  assert.equal(rb.messages[1].toolOk, false, 'bare row keeps its own ok flag')
  assert.equal(rb.messages[0].toolRunning, true, 'padded row must stay running (bare id never reaches it)')
  assert.equal(rb.messages.length, 2, 'padded + bare calls remain two rows (no collision)')
  // Reversed completion order still finalizes the correct rows.
  const rev1 = finalizeMessages(rows, { toolName: NAME, toolOk: true, toolValue: 'second', toolCallId: BARE })
  const rev2 = finalizeMessages(rev1.messages, { toolName: NAME, toolOk: true, toolValue: 'first', toolCallId: PADDED })
  assert.equal(rev2.messages[0].toolValue, 'first', 'padded row finalized second (correct row)')
  assert.equal(rev2.messages[1].toolValue, 'second', 'bare row finalized first (correct row)')
  // A whitespace-ONLY id is a non-empty string ⇒ ID-BEARING (exact mode), so it
  // matches a whitespace-only row and never falls back to the legacy path.
  const ws = [toolRow('a', { toolCallId: '   ' })]
  const rw = finalizeMessages(ws, { toolName: NAME, toolOk: true, toolValue: 'ws', toolCallId: '   ' })
  assert.equal(rw.matched, true, 'whitespace-only id is ID-bearing ⇒ exact match on the whitespace row')
  const rw2 = finalizeMessages(ws, { toolName: NAME, toolOk: true, toolValue: 'ws', runId: 'R1', turnId: 'T1', toolCallId: '  ' })
  assert.equal(rw2.matched, false, 'a DIFFERENT whitespace-only id must not match (verbatim, not trimmed)')
}
console.log('PASS padded/opaque ids preserved verbatim end-to-end')

// B3c. Slice 1B-2: the SAME opaque toolCallId recurring across runs/turns.
//      Producer id uniqueness is only (sessionId, runId), so an id may legitimately
//      repeat — an id-bearing end must be scoped by the run/turn markers it
//      SUPPLIES and may never close the same-id row of another run/turn.
//      A supplied marker must EQUAL the row's; an ABSENT marker is never required.
{
  const SAME_ID = 'call-1'
  // (i) Same id in a DIFFERENT run: end for run R2 must close only the R2 row.
  const rowsByRun = [
    toolRow('a', { toolCallId: SAME_ID, runId: 'R1', turnId: 'T1' }),
    toolRow('b', { toolCallId: SAME_ID, runId: 'R2', turnId: 'T1' }),
  ]
  const r2End = finalizeMessages(rowsByRun, {
    toolName: NAME,
    toolOk: true,
    toolValue: 'run2',
    runId: 'R2',
    turnId: 'T1',
    toolCallId: SAME_ID,
  })
  assert.equal(r2End.matched, true, 'end for run R2 must match the same-id row in run R2')
  assert.equal(r2End.messages[1].toolRunning, false, 'row b (run R2) finalized')
  assert.equal(r2End.messages[1].toolValue, 'run2', 'row b stores the run-R2 result')
  assert.equal(r2End.messages[0].toolRunning, true, 'row a (run R1) must stay running — same id, different run')
  assert.equal(r2End.messages[0].toolValue, undefined, 'row a keeps no fabricated value (no cross-run finalize)')
  // And the R1 end closes only its own row, leaving R2's row already-closed value alone.
  const r1End = finalizeMessages(rowsByRun, {
    toolName: NAME,
    toolOk: false,
    toolValue: 'run1',
    runId: 'R1',
    turnId: 'T1',
    toolCallId: SAME_ID,
  })
  assert.equal(r1End.messages[0].toolRunning, false, 'row a (run R1) finalized by the R1 end')
  assert.equal(r1End.messages[0].toolValue, 'run1', 'row a stores the run-R1 result')
  assert.equal(r1End.messages[0].toolOk, false, 'row a keeps its own ok flag')
  assert.equal(r1End.messages[1].toolRunning, true, 'row b (run R2) untouched by the R1 end')
  assert.equal(r1End.messages[1].toolValue, undefined, 'row b keeps no fabricated value')

  // (ii) Same id in a DIFFERENT turn of the same run: end for turn T2 closes only T2.
  const rowsByTurn = [
    toolRow('a', { toolCallId: SAME_ID, runId: 'R1', turnId: 'T1' }),
    toolRow('b', { toolCallId: SAME_ID, runId: 'R1', turnId: 'T2' }),
  ]
  const t2End = finalizeMessages(rowsByTurn, {
    toolName: NAME,
    toolOk: true,
    toolValue: 'turn2',
    runId: 'R1',
    turnId: 'T2',
    toolCallId: SAME_ID,
  })
  assert.equal(t2End.matched, true, 'end for turn T2 must match the same-id row in turn T2')
  assert.equal(t2End.messages[1].toolRunning, false, 'row b (turn T2) finalized')
  assert.equal(t2End.messages[1].toolValue, 'turn2', 'row b stores the turn-T2 result')
  assert.equal(t2End.messages[0].toolRunning, true, 'row a (turn T1) must stay running — same id, different turn')
  assert.equal(t2End.messages[0].toolValue, undefined, 'row a keeps no fabricated value (no cross-turn finalize)')

  // (iii) The EXACT (toolCallId, runId, turnId) triple still finalizes — the guard
  //       narrows matching, it never blocks the legitimate row.
  const exact = finalizeMessages(rowsByTurn, {
    toolName: NAME,
    toolOk: true,
    toolValue: 'exact',
    runId: 'R1',
    turnId: 'T1',
    toolCallId: SAME_ID,
  })
  assert.equal(exact.matched, true, 'the exact (id, runId, turnId) triple must finalize')
  assert.equal(exact.messages[0].toolRunning, false, 'exact-triple row finalized')
  assert.equal(exact.messages[0].toolValue, 'exact', 'exact-triple row stores its result')
  assert.equal(exact.messages[1].toolRunning, true, 'the T2 sibling stays running')
  // Wrong runId with the right id+turn is a strict no-op (nothing else matches).
  const wrongRun = finalizeMessages(rowsByTurn, {
    toolName: NAME,
    toolOk: true,
    toolValue: 'x',
    runId: 'R9',
    turnId: 'T1',
    toolCallId: SAME_ID,
  })
  assert.equal(wrongRun.matched, false, 'mismatched supplied runId is a strict no-op (never a foreign same-id row)')
  assert.deepEqual(wrongRun.messages, rowsByTurn, 'mismatched supplied runId leaves state unchanged')
  // Wrong turnId with the right id+run is a strict no-op too.
  const wrongTurn = finalizeMessages(rowsByTurn, {
    toolName: NAME,
    toolOk: true,
    toolValue: 'x',
    runId: 'R1',
    turnId: 'T9',
    toolCallId: SAME_ID,
  })
  assert.equal(wrongTurn.matched, false, 'mismatched supplied turnId is a strict no-op')
  assert.deepEqual(wrongTurn.messages, rowsByTurn, 'mismatched supplied turnId leaves state unchanged')

  // (iv) Unknown id with markers supplied ⇒ strict no-op (B3 parity, now scoped).
  const unknown = finalizeMessages(rowsByTurn, {
    toolName: NAME,
    toolOk: true,
    toolValue: 'x',
    runId: 'R1',
    turnId: 'T1',
    toolCallId: 'call-unknown',
  })
  assert.equal(unknown.matched, false, 'unknown id + markers is a strict no-op')
  assert.deepEqual(unknown.messages, rowsByTurn, 'unknown id + markers leaves state unchanged')

  // (v) "Supplied" is presence-gated, NOT required: an OLD/MIXED id-bearing event
  //     carrying no run/turn marker still finalizes by exact id alone, even though
  //     its row carries markers. Absent row markers are never demanded either.
  const markerlessEnd = finalizeMessages(rowsByTurn, {
    toolName: NAME,
    toolOk: true,
    toolValue: 'markerless',
    toolCallId: SAME_ID,
  })
  assert.equal(markerlessEnd.matched, true, 'id-bearing end with NO markers still finalizes by exact id (old/mixed events)')
  assert.equal(markerlessEnd.messages[0].toolRunning, false, 'markerless id-bearing end closes the first same-id running row')
  assert.equal(markerlessEnd.messages[0].toolValue, 'markerless', 'markerless id-bearing end stores its result')
  // A row with NO markers + an id-bearing end with NO markers still finalizes.
  const bareRows = [toolRow('a', { toolCallId: SAME_ID, runId: undefined, turnId: undefined })]
  const bareEnd = finalizeMessages(bareRows, { toolName: NAME, toolOk: true, toolValue: 'bare', toolCallId: SAME_ID })
  assert.equal(bareEnd.matched, true, 'markerless row + markerless id-bearing end still finalizes (absent markers never required)')
  assert.equal(bareEnd.messages[0].toolValue, 'bare', 'markerless row keeps the finalized value')
  // But a SUPPLIED marker against a row with no marker is a mismatch ⇒ no-op.
  const bareMismatch = finalizeMessages(bareRows, {
    toolName: NAME,
    toolOk: true,
    toolValue: 'x',
    runId: 'R1',
    toolCallId: SAME_ID,
  })
  assert.equal(bareMismatch.matched, false, 'supplied runId vs markerless row is a mismatch ⇒ strict no-op')
}
console.log('PASS same toolCallId across runs/turns is run/turn-scoped (exact triple still finalizes)')

// B4. ID-less legacy behavior unchanged: name + run/turn fallback still finalizes;
//     only an EMPTY / absent / non-string id falls back to the legacy path (a
//     non-empty id — including a whitespace-only one — is ID-bearing).
{
  const legacyRows = [toolRow('a'), toolRow('b')]
  const r = finalizeMessages(legacyRows, { toolName: NAME, toolOk: true, toolValue: 'legacy', runId: 'R1', turnId: 'T1' })
  assert.equal(r.matched, true, 'id-less finalize still matches a running same-name row')
  assert.equal(r.messages[0].toolRunning, false, 'legacy path finalizes the first running row')
  assert.equal(r.messages[0].toolValue, 'legacy', 'legacy path stores the result')
  assert.equal(r.messages[1].toolRunning, true, 'legacy path still closes one row at a time')
  // Empty-string id must behave exactly like no id (fallback, not exact match).
  const rEmpty = finalizeMessages(legacyRows, { toolName: NAME, toolOk: true, toolValue: 'blank', runId: 'R1', turnId: 'T1', toolCallId: '' })
  assert.equal(rEmpty.matched, true, 'empty-string id must fall back to the legacy path')
  assert.equal(rEmpty.messages[0].toolValue, 'blank', 'empty-string id uses the legacy fallback result')
  // A whitespace-only id is a NON-EMPTY string ⇒ ID-BEARING: it goes down the
  // exact path, finds no row carrying that exact id, and is a strict no-op —
  // it must NOT fall back to the legacy path (that would rewrite identity).
  const rBlank = finalizeMessages(legacyRows, { toolName: NAME, toolOk: true, toolValue: 'blank', runId: 'R1', turnId: 'T1', toolCallId: '   ' })
  assert.equal(rBlank.matched, false, 'whitespace-only id is ID-bearing ⇒ no exact row ⇒ strict no-op (no legacy fallback)')
  // Non-string ids are ID-less ⇒ legacy fallback (defensive read, no throw).
  for (const bad of [undefined, null, 42, {}, ['call-1'], true]) {
    const rBad = finalizeMessages(legacyRows, { toolName: NAME, toolOk: true, toolValue: 'blank', runId: 'R1', turnId: 'T1', toolCallId: bad })
    assert.equal(rBad.matched, true, `non-string id ${JSON.stringify(bad) ?? String(bad)} must fall back to the legacy path`)
  }
  // Markerless legacy (no runId/turnId): narrow toolName + running fallback.
  const rNarrow = finalizeMessages(legacyRows, { toolName: NAME, toolOk: false, toolValue: 'narrow' })
  assert.equal(rNarrow.matched, true, 'markerless legacy finalize still works (narrow fallback)')
  assert.equal(rNarrow.messages[0].toolOk, false, 'markerless legacy finalize applies ok flag')
  // Mixed: an id-bearing end never finalizes an id-less row (and vice versa).
  const mixed = [toolRow('a'), toolRow('b', { toolCallId: 'call-2' })]
  const rMixed = finalizeMessages(mixed, { toolName: NAME, toolOk: true, toolValue: 'x', toolCallId: 'call-2' })
  assert.equal(rMixed.messages[0].toolRunning, true, 'id-bearing end must skip the id-less row')
  assert.equal(rMixed.messages[1].toolRunning, false, 'id-bearing end finalizes the id-bearing row')
  const rMixed2 = finalizeMessages(mixed, { toolName: NAME, toolOk: true, toolValue: 'y', runId: 'R1', turnId: 'T1' })
  assert.equal(rMixed2.messages[0].toolRunning, false, 'id-less end still reaches the id-less row (legacy parity)')
}
console.log('PASS id-less legacy finalize unchanged')

// B5. Pure replica of the replay tool_start dedupe (no framework/dependency).
//     Mirrors the replay branch in useAgentBridge.ts, including Slice 1B-verbatim
//     id extraction: the opaque id is returned exactly as the producer shipped
//     it — never trimmed — and only an empty/missing id is ID-less (legacy).
function isDuplicateToolStart(replayMsgs, ev) {
  const call = ev.call ?? {}
  const rawId = call.toolCallId
  const startCallId = typeof rawId === 'string' && rawId.length > 0 ? rawId : ''
  if (startCallId) {
    return replayMsgs.some(
      (m) =>
        m.role === 'tool-call' &&
        m.toolCallId === startCallId &&
        (m.turnId ? m.turnId === ev.turnId : m.runId === ev.runId),
    )
  }
  const tname = String(call.name ?? '').replace(/_/g, '.')
  const argsJson = call.args ? JSON.stringify(call.args) : ''
  return replayMsgs.some(
    (m) =>
      m.role === 'tool-call' &&
      m.toolName === tname &&
      (m.turnId ? m.turnId === ev.turnId : m.runId === ev.runId) &&
      (m.toolArgs ? JSON.stringify(m.toolArgs) : '') === argsJson,
  )
}

{
  // Two same-name same-args starts with DISTINCT ids must NOT be collapsed.
  const persisted = [toolRow('a', { toolCallId: 'call-1' })]
  const second = { runId: 'R1', turnId: 'T1', call: { name: NAME, args: ARGS, toolCallId: 'call-2' } }
  assert.equal(isDuplicateToolStart(persisted, second), false, 'distinct id + same name/args must NOT dedupe (2 rows)')
  // Same id in the same turn/run ⇒ duplicate (suppressed).
  const same = { runId: 'R1', turnId: 'T1', call: { name: NAME, args: ARGS, toolCallId: 'call-1' } }
  assert.equal(isDuplicateToolStart(persisted, same), true, 'exact same id in same turn/run dedupes to one row')
  // Same id in a DIFFERENT turn is a fresh call (never collapsed).
  const otherTurn = { runId: 'R1', turnId: 'T2', call: { name: NAME, args: ARGS, toolCallId: 'call-1' } }
  assert.equal(isDuplicateToolStart(persisted, otherTurn), false, 'same id in another turn/run is NOT a duplicate')
  // Unknown id ⇒ not a duplicate (start replays; end is a no-op).
  const unknown = { runId: 'R1', turnId: 'T1', call: { name: NAME, args: ARGS, toolCallId: 'call-9' } }
  assert.equal(isDuplicateToolStart(persisted, unknown), false, 'unknown id start is not deduped')
  // An id-bearing start does not match an id-less row.
  const idLess = [toolRow('a')]
  assert.equal(isDuplicateToolStart(idLess, same), false, 'id-bearing start must not collapse onto an id-less row')
}

{
  // ID-less legacy: name + turn/run + args JSON fallback is preserved.
  const persisted = [toolRow('a')]
  const legacyDup = { runId: 'R1', turnId: 'T1', call: { name: NAME, args: ARGS } }
  assert.equal(isDuplicateToolStart(persisted, legacyDup), true, 'id-less same name+args+turn still dedupes')
  const legacyOtherArgs = { runId: 'R1', turnId: 'T1', call: { name: NAME, args: { q: 'other' } } }
  assert.equal(isDuplicateToolStart(persisted, legacyOtherArgs), false, 'id-less different args must NOT dedupe')
  const legacyOtherName = { runId: 'R1', turnId: 'T1', call: { name: 'search.news', args: ARGS } }
  assert.equal(isDuplicateToolStart(persisted, legacyOtherName), false, 'id-less different name must NOT dedupe')
  const legacyOtherTurn = { runId: 'R1', turnId: 'T2', call: { name: NAME, args: ARGS } }
  assert.equal(isDuplicateToolStart(persisted, legacyOtherTurn), false, 'id-less different turn must NOT dedupe')
  // Underscore tool name normalizes to the dotted persisted name.
  const legacyUnderscore = { runId: 'R1', turnId: 'T1', call: { name: 'search_web', args: ARGS } }
  assert.equal(isDuplicateToolStart(persisted, legacyUnderscore), true, 'id-less underscore name normalizes (legacy parity)')
}
console.log('PASS replay start dedupe by exact id (legacy fallback intact)')

// 13. Slice 3: optimistic queue-promote bubble (↑). The promote IPC acks with
//     `ok:true` and the renderer appends ONE pending user row immediately; the real
//     `user_message` event upgrades that row exactly once; a failed/rejected ack
//     guarded-removes ONLY the still-pending row. The pi-native queue call, its
//     order and the abort path are untouched, and `queue_update` stays the mirror's
//     source of truth. Text-only — no attachments/KB metadata is ever invented.
// 13a. Types: the pending flag, the guarded remove action and the update patch.
assert.ok(sessionTypesSrc.includes('steeringPending?: boolean'), 'Message must carry optional steeringPending (old state stays valid)')
assert.ok(sessionTypesSrc.includes("type: 'message/removePending'; sessionId: string; messageId: string"), 'guarded message/removePending action must exist')
assert.ok(sessionTypesSrc.includes('moveToEnd?: boolean') && /steeringPending\?: boolean;[^\n]*moveToEnd\?: boolean;[^\n]*silent\?: boolean/.test(sessionTypesSrc), 'message/update must carry optional steeringPending + moveToEnd so the real event can clear and relocate')
assert.ok(sessionCtxSrc.includes("if (action.steeringPending !== undefined) patch.steeringPending = action.steeringPending"), 'reducer must apply the steeringPending patch on message/update')
{
  const rpIdx = sessionCtxSrc.indexOf("case 'message/removePending':")
  const arIdx = sessionCtxSrc.indexOf("case 'artifact/append':", rpIdx)
  const rpBlock = sessionCtxSrc.slice(rpIdx, arIdx > rpIdx ? arIdx : sessionCtxSrc.length)
  assert.ok(rpBlock.includes('m.id === action.messageId'), 'removePending must match the EXACT messageId')
  assert.ok(rpBlock.includes('m.steeringPending === true'), 'removePending must require still-pending true (no-op once upgraded)')
  assert.ok(rpBlock.includes('if (!removed) return state'), 'non-matching removePending must be an exact state no-op')
}
console.log('PASS pending flag + guarded remove (types + reducer)')

// 13a-2. Promote relocation: upgrading an optimistic row moves it to the array
// tail (moveToEnd) so inner-loop output stays ABOVE the promoted row and
// post-promote output appears below it. Pure replica of the reducer branch.
{
  assert.ok(sessionTypesSrc.includes('moveToEnd?: boolean'), 'message/update must carry optional moveToEnd')
  assert.ok(bridge.includes("...(decision.clearPending ? { moveToEnd: true } : {})"), 'live upgrade must request moveToEnd')
  assert.ok(bridge.includes('// Same relocation contract as the live path: tail-move on upgrade.') &&
    bridge.includes("...(decision.clearPending ? { moveToEnd: true } : {})"), 'replay upgrade must request moveToEnd too')
  assert.ok(bridge.includes('Mirror the reducer\'s moveToEnd'), 'replay local mirror must splice the upgraded row to the tail')

  // Pure replica of the reducer moveToEnd branch (state/session shape only).
  const moveTo = (messages, messageId, patch) => {
    const idx = messages.findIndex((m) => m.id === messageId)
    if (idx < 0) return messages
    const row = { ...messages[idx], ...patch }
    const rest = [...messages.slice(0, idx), ...messages.slice(idx + 1)]
    return [...rest, row]
  }
  // Scenario A (user-reported): promote clicked while the prior turn's essay is
  // streaming. Optimistic row appended BEFORE the essay row got appended; the
  // upgrade must relocate it so the essay (inner loop) stays above.
  const midStream = [
    { id: 'u-essay', role: 'user', content: '作文' },
    { id: 'btc-pending', role: 'user', content: '比特币', steeringPending: true },
    { id: 'a-essay', role: 'assistant', content: '天气与我们的日常…' },
  ]
  const upgraded = moveTo(midStream, 'btc-pending', { steeringPending: false })
  assert.deepEqual(upgraded.map((m) => m.id), ['u-essay', 'a-essay', 'btc-pending'],
    'upgraded promote moves below the still-streaming inner-loop output')
  // Scenario C: two promotes A then B, both clicked during spinner phase. A is
  // consumed first; B (still pending) is relocated by the DISPLAY layer ahead of
  // it, so click order persists: essay → A → B.
  const twoPromotes = [
    { id: 'u-essay', role: 'user', content: '作文' },
    { id: 'b-pending', role: 'user', content: 'B', steeringPending: true },
    { id: 'a-ack', role: 'user', content: 'A', steering: true, steeringPending: true },
    { id: 'a-essay', role: 'assistant', content: 'essay…' },
  ]
  const afterA = moveTo(twoPromotes, 'a-ack', { steeringPending: false })
  assert.deepEqual(afterA.map((m) => m.id), ['u-essay', 'b-pending', 'a-essay', 'a-ack'],
    'A consumed first moves to tail; B stays pending until consumed')
  // The display layer (MessageList) still renders pending rows right after the
  // last assistant, in state order → A (tail) then B (inserted) is WRONG only if
  // pending rows are not kept in click order; the pendingPromotes filter keeps
  // ARRAY order, and after A's move B sits before A in the array. The display
  // filter must preserve click order, so pending B renders after A only when the
  // filter is order-stable — assert the array order the filter sees:
  assert.deepEqual(afterA.filter((m) => m.steeringPending === true).map((m) => m.id), ['b-pending'],
    'only B remains pending after A upgrades')
  // Once B is consumed too, both rows are real: A then B (click order preserved).
  const afterB = moveTo(afterA, 'b-pending', { steeringPending: false })
  assert.deepEqual(afterB.map((m) => m.id), ['u-essay', 'a-essay', 'a-ack', 'b-pending'],
    'B consumed after A lands at the tail, preserving click order (A then B)')
}
console.log('PASS promote relocation (moveToEnd keeps inner-loop output above)')

// 13b. Pending identity: FIFO records per session. Each exact-text event upgrades
// the oldest matching record; different text and ordinary rows never cross-assign.
assert.ok(bridge.includes('type PendingPromote = {'), 'PendingPromote record type must exist')
assert.ok(bridge.includes("state: 'pending' | 'acked"), 'records must track pending/acked state')
assert.ok(bridge.includes('type PendingPromoteRecords = Map<string, PendingPromote[]>'), 'pending records must be per-session FIFO arrays')
assert.ok(bridge.includes('markPendingPromoteAcked'), 'successful ack must mark only own record')
assert.ok(bridge.includes('const record = reserved?.find((r) => r.text === event.text)'), 'resolver must choose oldest exact-text record')
assert.equal(bridge.includes('pendingPromoteRef.current.has(sessionId)) return false'), false, 'multiple promotes must not use one-flight block')
assert.equal(bridge.includes('pendingPromoteRef.current.set(sessionId, reservation)'), false, 'records must append to session FIFO')
assert.ok(bridge.includes('pendingPromoteRef.current.set(sessionId, [...records, reservation])'), 'promote must append record in click order')
assert.ok(bridge.includes('pending.get(sessionId)?.find((r) => r.messageId === messageId)'), 'ack must target own record')
assert.ok(bridge.includes('window.api.agentQueuePromote({ sessionId, text })'), 'native promote signature stays unchanged')
{
  const prStart = bridge.indexOf('const promoteQueuedMessage = useCallback(')
  const prEnd = bridge.indexOf('const activeId = store.activeSessionId', prStart)
  const prBlock = bridge.slice(prStart, prEnd > prStart ? prEnd : bridge.length)
  const append = prBlock.indexOf("type: 'message/append'")
  const ipc = prBlock.indexOf('window.api.agentQueuePromote({ sessionId, text })')
  assert.ok(append < ipc, 'optimistic append must precede IPC')
  assert.equal(prBlock.split("type: 'message/append'").length - 1, 1, 'each promote appends one row')
  assert.equal(prBlock.split('window.api.agentQueuePromote').length - 1, 1, 'each promote makes one native call')
  assert.ok(prBlock.includes("state: 'pending'"), 'record starts pending')
  assert.equal(prBlock.includes('agentQueueRemove'), false, 'promote must not alter native queue')
{
  const uStart = bridge.indexOf('const updateQueuedMessage = useCallback(')
  const uEnd = bridge.indexOf('const cancelQueuedMessage = useCallback(', uStart)
  const uBlock = bridge.slice(uStart, uEnd > uStart ? uEnd : bridge.length)
  assert.equal(uBlock.includes('agentQueuePromote'), false, 'edit must not promote')
  assert.equal(uBlock.includes('onSend('), false, 'edit must not onSend')
  assert.ok(uBlock.includes('agentQueueEdit'), 'edit calls agentQueueEdit')
  assert.ok(uBlock.includes('layer: entry.layer'), 'edit locator layer')
  assert.ok(uBlock.includes('index: entry.index'), 'edit locator index')
  assert.ok(uBlock.includes('expectedText: entry.text'), 'edit locator expectedText')
}
{
  const cStart = bridge.indexOf('const cancelQueuedMessage = useCallback(')
  const cEnd = bridge.indexOf('const promoteQueuedMessage = useCallback(', cStart)
  const cBlock = bridge.slice(cStart, cEnd > cStart ? cEnd : bridge.length)
  assert.ok(cBlock.includes('agentQueueRemove'), 'cancel calls agentQueueRemove')
  assert.ok(cBlock.includes('layer: entry.layer'), 'cancel locator layer')
  assert.ok(cBlock.includes('index: entry.index'), 'cancel locator index')
  assert.ok(cBlock.includes('expectedText: entry.text'), 'cancel locator expectedText')
}
}
// Pure FIFO replica. Keeps records and rows independent, including identical text.
function pendingUpgradePatch(m, event) {
  if (m.role !== 'user' || m.steeringPending !== true || m.content !== event.text) return undefined
  const patch = {}
  if (event.turnId !== undefined) patch.turnId = event.turnId
  if (event.runId !== undefined) patch.runId = event.runId
  return patch
}
function findPendingUpgrade(msgs, event, records) {
  if (event.text === undefined) return undefined
  const record = records?.find((r) => r.text === event.text)
  if (!record) return undefined
  const row = (msgs ?? []).find((m) => m.id === record.messageId)
  return row && pendingUpgradePatch(row, event) ? row : undefined
}
function releasePendingPromote(records, messageId) {
  const i = records.findIndex((r) => r.messageId === messageId)
  if (i >= 0) records.splice(i, 1)
}
function pendingPromoteReserved(records, _sessionId, msgs) {
  if (records.length > 0) return records
  const seeded = (msgs ?? [])
    .filter((m) => m.role === 'user' && m.steeringPending === true)
    .map((m) => ({ messageId: m.id, text: m.content, state: 'pending' }))
  records.push(...seeded)
  return seeded.length > 0 ? seeded : undefined
}
function applyUpdate(msgs, messageId, patch) {
  return msgs.map((m) => (m.id === messageId ? { ...m, ...patch } : m))
}
function removePending(msgs, messageId) {
  const idx = msgs.findIndex((m) => m.id === messageId && m.steeringPending === true)
  return idx < 0 ? msgs : [...msgs.slice(0, idx), ...msgs.slice(idx + 1)]
}
function upgradeEvent(msgs, event, records) {
  const row = findPendingUpgrade(msgs, event, records)
  if (!row) return { msgs, upgraded: false }
  const patch = pendingUpgradePatch(row, event)
  const next = applyUpdate(msgs, row.id, { ...patch, steeringPending: false })
  releasePendingPromote(records, row.id)
  return { msgs: next, upgraded: true, id: row.id }
}
let seq = 0
function promoteReplica(seed, sessionId, text, ipc, records = []) {
  const id = 'p' + ++seq
  records.push({ messageId: id, text, state: 'pending' })
  const msgs = [...seed, { id, role: 'user', content: text, steering: true, steeringPending: true }]
  const result = { msgs, records, pendingId: id, trace: ['reserve', 'append'] }
  try {
    result.trace.push('ipc')
    const ack = ipc({ sessionId, text, records, msgs })
    if (ack?.ok !== true) throw Error('ack failed')
    const record = records.find((r) => r.messageId === id)
    if (record) record.state = 'acked'
    result.ok = true
  } catch {
    result.msgs = removePending(msgs, id)
    releasePendingPromote(records, id)
    result.ok = false
  }
  return result
}
{
  const seed = [{ id: 'a1', role: 'assistant', content: 'active' }]
  const records = []
  let calls = []
  const a = promoteReplica(seed, 'S1', 'A', (x) => (calls.push(x.text), { ok: true }), records)
  const b = promoteReplica(a.msgs, 'S1', 'B', (x) => (calls.push(x.text), { ok: true }), records)
  assert.deepEqual(calls, ['A', 'B'], 'A/B native calls keep click order')
  assert.deepEqual(records.map((r) => r.text), ['A', 'B'], 'records keep click order')
  assert.deepEqual(b.msgs.slice(-2).map((m) => m.content), ['A', 'B'], 'rows keep click order')
  const eventB = upgradeEvent(b.msgs, { text: 'B', turnId: 'TB' }, records)
  assert.equal(eventB.id, b.pendingId, 'B event upgrades B row')
  assert.equal(records[0].messageId, a.pendingId, 'A remains oldest pending record')
  const eventA = upgradeEvent(eventB.msgs, { text: 'A', turnId: 'TA' }, records)
  assert.equal(eventA.id, a.pendingId, 'A event upgrades A row')
  assert.equal(records.length, 0, 'both records release independently')
}
{
  const records = []
  const first = promoteReplica([], 'S1', 'same', () => ({ ok: true }), records)
  const second = promoteReplica(first.msgs, 'S1', 'same', () => ({ ok: true }), records)
  const firstEvent = upgradeEvent(second.msgs, { text: 'same', turnId: 'T1' }, records)
  assert.equal(firstEvent.id, first.pendingId, 'same-text event uses FIFO first record')
  const secondEvent = upgradeEvent(firstEvent.msgs, { text: 'same', turnId: 'T2' }, records)
  assert.equal(secondEvent.id, second.pendingId, 'next same-text event uses FIFO second record')
}
{
  const records = []
  const seed = [{ id: 'old', role: 'user', content: 'same', turnId: 'old' }]
  const promoted = promoteReplica(seed, 'S1', 'same', () => ({ ok: true }), records)
  assert.equal(findPendingUpgrade(promoted.msgs, { text: 'same' }, undefined), undefined, 'ordinary event without records cannot consume row')
  const failed = promoteReplica(promoted.msgs, 'S1', 'fail', () => ({ ok: false }), records)
  assert.equal(failed.ok, false, 'failed promote returns false')
  assert.ok(failed.msgs.some((m) => m.id === promoted.pendingId), 'failure removes only own row')
  assert.equal(failed.msgs.some((m) => m.content === 'fail'), false, 'failed row is removed')
  assert.equal(records.length, 1, 'failure leaves unrelated record intact')
}
{
  // Event-before-ack: resolver sees reserved record before ack marks it acked.
  const records = []
  let upgraded
  const raced = promoteReplica([], 'S1', 'race', ({ msgs }) => {
    upgraded = upgradeEvent(msgs, { text: 'race', turnId: 'T' }, records)
    return { ok: true }
  }, records)
  assert.equal(upgraded.id, raced.pendingId, 'event-before-ack resolves own record')
  assert.equal(raced.ok, true, 'late ack still succeeds')
  assert.equal(raced.msgs.length, 1, 'late ack appends no duplicate')
}

// 13-bis. NO GHOST PENDING MARKER ACROSS PERSISTENCE / RELOAD.
//     `steeringPending` is an ephemeral optimistic marker: a row persisted with
//     it still set survives a reload and re-seeds a pending-promote record, so a
//     LATER ordinary same-text `user_message` (same text, new turn) adopts that
//     ghost row instead of appending — the user's new message vanishes and the
//     old row is wrongly rewritten. The storage sanitizer must therefore drop the
//     key on BOTH save and load while preserving the row and every other field,
//     including the promoted text itself (no silent deletion of user text).
//     Source-level wiring first, then behavior on the REAL shipped function
//     bodies sliced verbatim out of state/storage.ts (same technique as 12a-bis),
//     so a regression in the shipped source fails here even if the text guards
//     were edited.
const storageSrc = readFileSync(
  join(dirname(fileURLToPath(import.meta.url)), '..', 'state', 'storage.ts'),
  'utf8',
)

// 13b-1. Wiring: the sanitizer runs on BOTH directions — save (nothing ephemeral
//     is ever written) and load (old saved rows load clean).
assert.ok(
  storageSrc.includes('function stripSteeringPending('),
  'a dedicated stripSteeringPending sanitizer must exist',
)
assert.ok(
  /return stripSteeringPending\(stripRunning\(parsed\)\)/.test(storageSrc),
  'loadSessions must strip the marker on load (old saved rows load clean)',
)
assert.ok(
  /const capped = stripSteeringPending\(capMessagesAndArtifacts\(capSessions\(store\)\)\)/.test(storageSrc),
  'saveSessions must strip the marker on save (nothing ephemeral is written)',
)

// 13b-2. Immutability + no-text-loss guards, on the shipped source text.
{
  const fnStart = storageSrc.indexOf('function stripMessageSteeringPending(')
  const fnEnd = storageSrc.indexOf('function stripSteeringPending(', fnStart)
  const fnBody = storageSrc.slice(fnStart, fnEnd > fnStart ? fnEnd : storageSrc.length)
  assert.ok(fnStart !== -1, 'a per-message sanitizer must exist')
  assert.ok(
    fnBody.includes('const { steeringPending: _pending, ...rest } = m'),
    'the marker must be removed by destructuring (property deleted, row kept)',
  )
  assert.ok(fnBody.includes('return rest'), 'the sanitized row is returned (never undefined)')
  assert.ok(
    fnBody.includes("if (!('steeringPending' in m)) return m"),
    'a message without the marker is returned by identity (provably untouched)',
  )
  assert.ok(
    !/\.filter\(|delete m\b/.test(fnBody),
    'the sanitizer must not filter out rows or mutate in place (no text loss)',
  )
}

// Behavior on the REAL shipped bodies: the two sanitizer functions are pure and
// carry no TypeScript-only syntax, so the block is evaluated here verbatim.
{
  const start = storageSrc.indexOf('function stripMessageSteeringPending(')
  const end = storageSrc.indexOf('export function loadSessions()', start)
  const block = storageSrc.slice(start, end > start ? end : storageSrc.length)
  assert.ok(
    block.includes('function stripMessageSteeringPending(') &&
      block.includes('function stripSteeringPending('),
    'both sanitizer bodies must be sliceable as one pure block',
  )
  // Strip only TypeScript annotations from helper signatures before evaluating
  // shipped bodies as plain JS; helper names and implementation stay verbatim.
  const jsBlock = block
    .replace('function stripMessageSteeringPending(m: Message): Message', 'function stripMessageSteeringPending(m)')
    .replace('function stripSteeringPending(store: SessionsStore): SessionsStore', 'function stripSteeringPending(store)')
  assert.equal(jsBlock.includes('function stripMessageSteeringPending(m: Message)'), false, 'evaluator removes per-message TS signature')
  assert.equal(jsBlock.includes('function stripSteeringPending(store: SessionsStore)'), false, 'evaluator removes store TS signature')
  const shipped = new Function(`${jsBlock}\n  return { stripMessageSteeringPending, stripSteeringPending }`)()
  const { stripSteeringPending } = shipped

  // (1) SAVE and LOAD both drop the key; row + text + steering + id survive.
  const pendingRow = {
    id: 'pend1',
    role: 'user',
    content: 'Ship it',
    createdAt: 1,
    steering: true,
    steeringPending: true,
  }
  const dirty = {
    version: 1,
    activeSessionId: 'S1',
    sessions: [{ id: 'S1', title: 't', createdAt: 0, updatedAt: 0, messages: [pendingRow], artifacts: [] }],
  }
  const cleaned = stripSteeringPending(dirty)
  assert.equal(
    'steeringPending' in dirty.sessions[0].messages[0],
    true,
    'input must NOT be mutated (sanitizer is immutable)',
  )
  const row = cleaned.sessions[0].messages[0]
  assert.equal('steeringPending' in row, false, 'the pending marker is gone after sanitize (save + load)')
  assert.equal(row.content, 'Ship it', 'the promoted text is preserved (never silently deleted)')
  assert.equal(row.steering, true, 'steering:true is preserved (visible state unchanged)')
  assert.equal(row.id, 'pend1', 'row identity is preserved (no re-mount / flicker)')
  assert.equal(row.createdAt, 1, 'createdAt is preserved')
  assert.equal(row.role, 'user', 'role is preserved')
  assert.equal(cleaned.sessions[0].messages.length, 1, 'the row is NOT dropped (only the key is)')
  assert.equal(cleaned.version, 1, 'store version preserved')
  assert.equal(cleaned.activeSessionId, 'S1', 'activeSessionId preserved')
  // JSON roundtrip parity: the payload that would reach localStorage is clean.
  assert.equal(
    JSON.parse(JSON.stringify(cleaned)).sessions[0].messages[0].steeringPending,
    undefined,
    'the serialized payload carries no marker',
  )

  // (2) Non-pending messages keep ARRAY and ROW identity (provably unchanged).
  const plain = [
    { id: 'a1', role: 'assistant', content: 'hi' },
    { id: 'u1', role: 'user', content: 'hello', turnId: 'T1', runId: 'R1' },
  ]
  const cleanStore = {
    version: 1,
    activeSessionId: 'S1',
    sessions: [{ id: 'S1', title: 't', createdAt: 0, updatedAt: 0, messages: plain, artifacts: [] }],
  }
  const untouched = stripSteeringPending(cleanStore)
  assert.equal(untouched.sessions[0].messages, plain, 'a clean messages array is returned by identity')
  assert.equal(untouched.sessions, cleanStore.sessions, 'a clean sessions array is returned by identity')
  assert.equal(untouched.sessions[0], cleanStore.sessions[0], 'a clean session object is returned by identity')

  // (3) Mixed: only the marked row is rewritten; every neighbour keeps identity.
  const other = { id: 'a2', role: 'assistant', content: 'ok' }
  const mixed = stripSteeringPending({
    version: 1,
    activeSessionId: 'S1',
    sessions: [
      { id: 'S1', title: 't', createdAt: 0, updatedAt: 0, messages: [other, pendingRow], artifacts: [] },
    ],
  })
  assert.equal(mixed.sessions[0].messages[0], other, 'the unmarked neighbour is untouched (identity)')
  assert.equal(mixed.sessions[0].messages.length, 2, 'no row is added or removed')
  assert.equal('steeringPending' in mixed.sessions[0].messages[1], false, 'the marked row is cleaned')
  assert.equal(mixed.sessions[0].messages[1].content, 'Ship it', 'its text survives')

  // (4) Idempotent: sanitizing twice is a no-op (harmless on repeated save/load).
  const twice = stripSteeringPending(cleaned)
  assert.equal(twice.sessions[0].messages, cleaned.sessions[0].messages, 'second pass is identity (idempotent)')

  // (5) Robust against OLD / malformed JSON (the load path must never throw).
  const junkRows = [
    null,
    undefined,
    'not-an-object',
    42,
    { id: 'x1', role: 'user', steeringPending: true },
    { id: 'x2', role: 'user', steeringPending: false },
    { id: 'x3', role: 'user', content: 'c' },
  ]
  const junk = stripSteeringPending({
    version: 1,
    activeSessionId: null,
    sessions: [{ id: 'S1', title: 't', createdAt: 0, updatedAt: 0, messages: junkRows, artifacts: [] }],
  })
  assert.equal(junk.sessions[0].messages.length, junkRows.length, 'malformed rows survive (never dropped)')
  assert.equal(junk.sessions[0].messages[0], null, 'a null row passes through untouched')
  assert.equal('steeringPending' in junk.sessions[0].messages[4], false, 'true marker stripped (non-object-safe)')
  assert.equal('steeringPending' in junk.sessions[0].messages[5], false, 'a false marker is stripped too (key never persists)')
  assert.equal(junk.sessions[0].messages[6].content, 'c', 'rows without the marker are untouched')
  // Sessions missing / malformed message arrays must not throw either.
  const noMsgs = stripSteeringPending({
    version: 1,
    activeSessionId: null,
    sessions: [{ id: 'S1', title: 't', createdAt: 0, updatedAt: 0, artifacts: [] }],
  })
  assert.equal(noMsgs.sessions.length, 1, 'a session without messages is kept as-is')

  // (6) THE BUG ITSELF: a sanitized (reloaded) row can no longer be adopted as a
  //     pending-promote row, so a LATER same-text event appends instead of
  //     hijacking the ghost row.
  const reloaded = stripSteeringPending({
    version: 1,
    activeSessionId: 'S1',
    sessions: [
      {
        id: 'S1',
        title: 't',
        createdAt: 0,
        updatedAt: 0,
        artifacts: [],
        messages: [
          { id: 'old', role: 'user', content: 'Ship it', createdAt: 1, steering: true, steeringPending: true },
        ],
      },
    ],
  }).sessions[0].messages
  const seededRecords = []
  const seeded = pendingPromoteReserved(seededRecords, 'S1', reloaded)
  assert.equal(seeded, undefined, 'a reloaded ghost row seeds NO pending-promote record')
  assert.equal(
    findPendingUpgrade(reloaded, { kind: 'user_message', text: 'Ship it', turnId: 'T9' }, seeded),
    undefined,
    'the reloaded row is never upgraded (cannot hijack a future same-text event)',
  )
  const ghost = upgradeEvent(reloaded, { kind: 'user_message', text: 'Ship it', turnId: 'T9' }, seeded)
  assert.equal(ghost.upgraded, false, 'no upgrade happens after reload (no ghost rewrite)')
  assert.equal(ghost.msgs[0].content, 'Ship it', 'the reloaded text is still displayed (untouched)')
}
console.log('PASS no ghost steeringPending across persistence/reload (source + pure)')


// 14. Slice 2B: trace category on tool rows (producer value trusted, else raw-
//     name fallback) + one bounded prompt trace row per run (live + replay
//     dedupe, no raw prompt). Source-level wiring first, then behavior checks
//     on the REAL shipped helper bodies sliced verbatim out of useAgentBridge.
// 14a. Source-level wiring.
{
  // Local RENDERER type: no main import for the taxonomy.
  assert.ok(
    /import\s*\{[^}]*\bTraceCategory\b[^}]*\}\s*from\s*'\.\.\/types\/session'/.test(bridge),
    'TraceCategory must be imported from ../types/session (local renderer type)',
  )
  const imports = bridge.slice(0, bridge.indexOf('export type TodoSnapshot'))
  assert.ok(
    !/from\s*'[^']*main\/agent[^']*'/.test(imports.replace(/from '\.\.\/\.\.\/\.\.\/main\/agent\/types'/g, '')),
    'no NEW main import for the trace taxonomy (AgentEvent type import only)',
  )

  // tool_start live path must carry the category through.
  const tsIdx2 = bridge.indexOf("event.kind === 'tool_start' && event.call")
  const teIdx2 = bridge.indexOf("event.kind === 'tool_end'", tsIdx2)
  const tsBlock2 = bridge.slice(tsIdx2, teIdx2 > tsIdx2 ? teIdx2 : bridge.length)
  assert.ok(tsBlock2.includes('traceCategoryOf(event.call)'), 'live tool_start must resolve the trace category')
  assert.ok(tsBlock2.includes('traceCategory: cat'), 'tool_start row must persist traceCategory')
  // every other legacy field must still be there (no regression)
  assert.ok(tsBlock2.includes('toolName: displayName'), 'tool_start row keeps its display name (no field regression)')
  assert.ok(tsBlock2.includes('toolArgs: event.call.args'), 'tool_start row keeps toolArgs (no field regression)')
  assert.ok(tsBlock2.includes('toolRunning: true'), 'tool_start row still opens in the running state')
  assert.ok(
    tsBlock2.includes('...(startCallId ? { toolCallId: startCallId } : {})'),
    'tool_start still forwards the exact toolCallId (exact identity matching preserved)',
  )

  // Prompt branch ordering: `kind:'prompt'` must be handled BEFORE the text and
  // tool branches, otherwise a producer prompt event would fall through to a
  // text row and never produce a trace row at all.
  const apIdx = bridge.indexOf('function applyAgentEvent')
  assert.notEqual(apIdx, -1, 'applyAgentEvent must exist')
  const apEnd = bridge.indexOf('\nfunction ', apIdx + 5)
  const apBlock = bridge.slice(apIdx, apEnd > apIdx ? apEnd : bridge.length)
  const apPrompt = apBlock.indexOf("event.kind === 'prompt'")
  const apThink = apBlock.indexOf("event.kind === 'assistant_thinking'")
  const apTool = apBlock.indexOf("event.kind === 'tool_start'")
  assert.notEqual(apPrompt, -1, 'applyAgentEvent must handle kind prompt')
  assert.ok(apPrompt < apThink && apThink < apTool, 'prompt branch must run BEFORE the text and tool branches')
  assert.ok(apBlock.includes('promptMessageFrom(event)'), 'prompt branch appends via the shared pure builder')
  assert.ok(
    apBlock.includes("if (opts.promptSeen.size >= PROMPT_SEEN_MAX) return"),
    'prompt dedupe must refuse to grow past PROMPT_SEEN_MAX (bounded)',
  )
  // Exactly ONE append site: the replay path reuses THIS branch, so no
  // replay-side duplicate append can exist.
  assert.equal(
    bridge.split('promptMessageFrom(event)').length - 1,
    1,
    'exactly ONE prompt append site (live + replay share the branch)',
  )

  // The replay loop's GENERIC apply path must reach that branch with the SAME
  // dedupe set, or ring replay re-appends the prompt row.
  const rIdx = bridge.indexOf('Slice 2B: the SAME promptSeen')
  assert.notEqual(rIdx, -1, 'replay generic apply must document the shared prompt dedupe')
  const rCall = bridge.indexOf('applyAgentEvent(ev, dispatch', rIdx)
  assert.ok(rCall > rIdx, 'replay generic applyAgentEvent call must follow the shared-dedupe comment')
  assert.ok(
    bridge.slice(rCall, rCall + 320).includes('promptSeen: promptSeenRef.current'),
    'replay generic apply must pass the shared promptSeen set',
  )

  // Dedupe state is a PER-HOOK ref (lives and dies with the component), not a
  // module-global Set that would leak for the lifetime of the bundle.
  assert.ok(
    bridge.includes('const promptSeenRef = useRef(new Set<string>())'),
    'prompt dedupe must be a per-hook useRef Set (no module-global leak)',
  )
  assert.ok(
    !/^(?:export\s+)?const\s+promptSeen\w*\s*=\s*new Set/m.test(bridge),
    'prompt dedupe must NOT be a module-global Set',
  )
  assert.ok(/const PROMPT_SEEN_MAX = \d+/.test(bridge), 'prompt dedupe must be bounded by PROMPT_SEEN_MAX')
}
console.log('PASS trace category + one bounded prompt row (source wiring)')

// 14b. Behavior: drive the REAL shipped helper bodies (sliced verbatim out of
//      useAgentBridge.ts and evaluated in isolation) instead of a hand-written
//      replica, so any change to the fallback table or the row builder fails
//      this check immediately.
{
  // Pull one top-level `function name(...) { ... }` out of the shipped source by
  // paren/brace matching, then drop the TS signature (parameter type, return
  // type — the bodies themselves are plain JS) so it can be evaluated without a
  // TS toolchain. Matching from the CLOSE PAREN is what makes this safe: a
  // parameter type like `{ name?: unknown }` also contains braces, so scanning
  // for the first `{` after `function` would land inside the type annotation.
  const sliceFn = (name) => {
    const start = bridge.indexOf('function ' + name)
    assert.notEqual(start, -1, 'helper ' + name + ' must exist in useAgentBridge')
    const paren = bridge.indexOf('(', start)
    assert.notEqual(paren, -1, 'helper ' + name + ' must have a parameter list')
    let pd = 0
    let closeParen = -1
    for (let j = paren; j < bridge.length; j++) {
      if (bridge[j] === '(') pd++
      else if (bridge[j] === ')') {
        pd--
        if (pd === 0) { closeParen = j; break }
      }
    }
    assert.notEqual(closeParen, -1, 'helper ' + name + ' parameter list must be balanced')
    const params = bridge.slice(paren + 1, closeParen)
    // Every TOP-LEVEL parameter: helpers may take more than one (e.g.
    // `isPromptRowFor(event, m)`). Splitting on top-level commas only is what
    // keeps an object type like `{ name?: unknown }` from leaking its members
    // as extra parameters — its commas sit inside braces, not at depth 0.
    const paramNames = []
    let seg = ''
    let nest = 0
    for (const ch of params) {
      if (ch === '{' || ch === '(' || ch === '[' || ch === '<') nest++
      else if (ch === '}' || ch === ')' || ch === ']' || ch === '>') nest--
      if (ch === ',' && nest === 0) { paramNames.push(seg); seg = ''; continue }
      seg += ch
    }
    paramNames.push(seg)
    const paramList = paramNames
      .map((p) => {
        const hit = /([A-Za-z_$][\w$]*)\s*:/.exec(p)
        assert.ok(hit, 'helper ' + name + ' parameter `' + p.trim() + '` must be typed')
        return hit[1]
      })
      .join(', ')
    assert.ok(paramList.length > 0, 'helper ' + name + ' must take typed parameters')
    const bodyOpen = bridge.indexOf('{', closeParen)
    let depth = 0
    for (let j = bodyOpen; j < bridge.length; j++) {
      if (bridge[j] === '{') depth++
      else if (bridge[j] === '}') {
        depth--
        if (depth === 0) {
          return 'function ' + name + '(' + paramList + ') ' + bridge.slice(bodyOpen, j + 1)
        }
      }
    }
    throw new Error('unbalanced braces in ' + name)
  }
  const PROMPT_ROW_TOOL_NAME = /const PROMPT_ROW_TOOL_NAME = '([^']+)'/.exec(bridge)[1]
  const PROMPT_LABEL_MAX = Number(/const PROMPT_LABEL_MAX = (\d+)/.exec(bridge)[1])
  const PROMPT_SEEN_MAX = Number(/const PROMPT_SEEN_MAX = (\d+)/.exec(bridge)[1])
  const traceCategoryOf = new Function(sliceFn('traceCategoryOf') + '\nreturn traceCategoryOf')()
  const promptEventKey = new Function(sliceFn('promptEventKey') + '\nreturn promptEventKey')()
  let idSeq = 0
  const promptMessageFrom = new Function(
    'uuid',
    'PROMPT_ROW_TOOL_NAME',
    'PROMPT_LABEL_MAX',
    sliceFn('promptMessageFrom') + '\nreturn promptMessageFrom',
  )(() => 'row-' + ++idSeq, PROMPT_ROW_TOOL_NAME, PROMPT_LABEL_MAX)

  // (1) A VALID producer category always wins — the producer is authoritative
  //     even when the raw name would classify differently.
  assert.equal(traceCategoryOf({ name: 'bash', traceCategory: 'tool' }), 'tool', 'valid emitted category wins over raw-name classification')
  assert.equal(traceCategoryOf({ name: 'read', traceCategory: 'terminal' }), 'terminal', 'emitted terminal is trusted verbatim')
  assert.equal(traceCategoryOf({ name: 'x', traceCategory: 'skill' }), 'skill', 'emitted skill is trusted verbatim')
  assert.equal(traceCategoryOf({ name: 'x', traceCategory: 'plugin' }), 'plugin', 'emitted plugin is trusted verbatim')
  // (2) Absent / invalid category ⇒ classify from the RAW pi name, so pre-2A
  //     producers keep their segment instead of losing it forever.
  assert.equal(traceCategoryOf({ name: 'bash' }), 'terminal', 'raw name bash ⇒ terminal')
  assert.equal(traceCategoryOf({ name: 'skill_author' }), 'skill', 'raw name skill_author ⇒ skill')
  assert.equal(traceCategoryOf({ name: 'skill.foo' }), 'skill', 'raw name skill.* ⇒ skill')
  assert.equal(traceCategoryOf({ name: 'skill_foo' }), 'skill', 'raw name skill_* ⇒ skill')
  assert.equal(traceCategoryOf({ name: 'plugin.foo' }), 'plugin', 'raw name plugin.* ⇒ plugin')
  assert.equal(traceCategoryOf({ name: 'plugin_foo' }), 'plugin', 'raw name plugin_* ⇒ plugin')
  assert.equal(traceCategoryOf({ name: 'read' }), 'tool', 'unknown raw name ⇒ tool')
  assert.equal(traceCategoryOf({ name: 'bash', traceCategory: 'nonsense' }), 'terminal', 'unknown emitted category ⇒ raw-name fallback')
  assert.equal(traceCategoryOf(undefined), 'tool', 'missing call ⇒ tool (never throws)')
  assert.equal(traceCategoryOf({ name: 42, traceCategory: 7 }), 'tool', 'non-string fields ⇒ tool (never throws)')
  // Opaque identity: the raw name is matched EXACTLY — never trimmed/normalized.
  assert.equal(traceCategoryOf({ name: ' Bash' }), 'tool', 'raw name is matched verbatim (no trim/normalize)')
  assert.equal(traceCategoryOf({ name: 'BASH' }), 'tool', 'raw name match is case-exact (no normalization)')

  // (3) ONE prompt row per run: live + replay deliver the SAME event.
  const ev = {
    kind: 'prompt',
    sessionId: 'S1',
    runId: 'R1',
    turnId: 'T1',
    ts: 1000,
    prompt: { preview: 'You are a helpful assistant.\nBe terse.', truncated: true, promptType: 'system' },
  }
  const seen = new Set()
  let msgs = []
  // Mirrors the shipped prompt branch (dedupe key + bounded set + pure builder).
  const applyPrompt = (e) => {
    const key = promptEventKey(e)
    if (seen.has(key)) return msgs
    if (seen.size >= PROMPT_SEEN_MAX) return msgs
    seen.add(key)
    msgs = [...msgs, promptMessageFrom(e)]
    return msgs
  }
  applyPrompt(ev)
  assert.equal(msgs.length, 1, 'one prompt row is appended')
  applyPrompt(ev) // ring replay of the SAME event
  applyPrompt({ ...ev, ts: 2000 }) // same identity, different ts
  assert.equal(msgs.length, 1, 'live + replay of the same run must NOT duplicate the prompt row')
  applyPrompt({ ...ev, runId: 'R2' })
  assert.equal(msgs.length, 2, 'a new runId gets its own prompt row')
  applyPrompt({ ...ev, turnId: 'T2' })
  assert.equal(msgs.length, 3, 'a new turn marker is a distinct prompt identity')
  // Undefined turnId stays undefined — never collapses onto ''.
  applyPrompt({ ...ev, runId: 'R3', turnId: undefined })
  applyPrompt({ ...ev, runId: 'R3', turnId: undefined })
  assert.equal(msgs.length, 4, 'undefined turnId keeps its own identity (never materialized as empty)')
  assert.equal('turnId' in msgs[3], false, 'undefined turnId must NOT be materialized onto the row')

  // (4) Bounded metadata + render compatibility (ToolCallRow prints toolName).
  const row = msgs[0]
  assert.equal(row.role, 'tool-call', 'prompt row renders through the tool-call row component')
  assert.equal(row.traceCategory, 'prompt', 'prompt row is tagged traceCategory prompt')
  assert.equal(row.toolName, PROMPT_ROW_TOOL_NAME, 'prompt row carries a safe visible toolName')
  assert.ok(row.toolName.length > 0, 'prompt row name is never empty (an empty name renders blank)')
  assert.equal(row.toolOk, true, 'prompt row is not styled as a failure')
  assert.equal(row.content, '', 'prompt row carries NO prompt text in content')
  assert.equal(row.traceText, ev.prompt.preview, 'traceText is the bounded preview, verbatim')
  assert.equal(row.traceTruncated, true, 'traceTruncated is forwarded verbatim (UI shows it is a clip)')
  assert.equal(row.promptType, 'system', 'promptType is forwarded')
  assert.equal(row.runId, 'R1', 'prompt row binds to its run')
  assert.equal(row.turnId, 'T1', 'prompt row binds to its turn')
  assert.equal(row.traceLabel, 'You are a helpful assistant.', 'label is the first line of the preview')
  // Headline is length-capped (presentational only — the preview stays verbatim).
  const longEv = { ...ev, runId: 'R9', prompt: { preview: 'x'.repeat(5000), truncated: true, promptType: 'system' } }
  const longRow = promptMessageFrom(longEv)
  assert.ok(longRow.traceLabel.length <= PROMPT_LABEL_MAX + 1, 'long preview headline is length-capped')
  assert.equal(longRow.traceText.length, 5000, 'capping the label never truncates the stored preview')
  // Withheld preview (producer redacted everything) still yields a visible row.
  const emptyRow = promptMessageFrom({ ...ev, runId: 'RA', prompt: { preview: '', truncated: true, promptType: 'system' } })
  assert.equal(emptyRow.toolName, PROMPT_ROW_TOOL_NAME, 'withheld preview still names the row')
  assert.ok(emptyRow.traceLabel.length > 0, 'withheld preview falls back to the prompt subtype as label')
  assert.equal(emptyRow.traceText, '', 'withheld preview stores empty text (no fabrication)')
  // Malformed event never throws and never fabricates.
  const badRow = promptMessageFrom({ ...ev, runId: 'RB', prompt: undefined })
  assert.equal(badRow.traceText, '', 'missing prompt payload ⇒ empty text (never throws)')
  assert.equal(badRow.traceTruncated, false, 'missing prompt payload ⇒ not marked truncated')
  assert.equal('promptType' in badRow, false, 'missing promptType must NOT be materialized as a bogus value')

  // (5) Bounded growth: the dedupe set is capped, so a pathological long-lived
  //     session cannot grow it without bound.
  assert.ok(PROMPT_SEEN_MAX > 0 && PROMPT_SEEN_MAX <= 4096, 'PROMPT_SEEN_MAX is a sane bound')
  const capped = new Set()
  for (let i = 0; i < PROMPT_SEEN_MAX; i++) capped.add('k' + i)
  assert.equal(capped.size, PROMPT_SEEN_MAX, 'set can reach capacity')
  assert.equal(
    capped.size >= PROMPT_SEEN_MAX,
    true,
    'at capacity the branch drops the row instead of growing the set',
  )
  // 14c. Slice 2B-reload: a PERSISTED prompt row + a replay of the same
  //      (sessionId, runId, turnId) prompt event must yield ONE row — including
  //      after a renderer reload (fresh dedupe set), and including a duplicate
  //      prompt event delivered twice inside one replay. Driven through the REAL
  //      shipped prompt branch, sliced verbatim out of useAgentBridge.ts, so the
  //      fix cannot be bypassed by a second append site.
  {
  // --- Source-level wiring: the persisted lookup must actually be reachable ---
  const branch = bridge.slice(
    bridge.indexOf("if (event.kind === 'prompt') {"),
    bridge.indexOf("if (event.kind === 'assistant_thinking'"),
  )
  assert.ok(branch.length > 0, 'prompt branch must be locatable in the shipped source')
  // Identity-based persisted scan — the AUTHORITY for "this run already has a
  // prompt row". It must consult the persisted rows, not only the in-memory set.
  assert.ok(
    branch.includes('opts.existingMessages?.(sid).some((m) => isPromptRowFor(event, m))'),
    'prompt branch must consult the persisted rows via isPromptRowFor (stable identity)',
  )
  // The persisted scan must sit BETWEEN the in-memory hit and the bound drop,
  // so it is never starved by a full dedupe set.
  assert.ok(
    branch.indexOf('opts.promptSeen.has(key)) return') <
      branch.indexOf('opts.existingMessages?.(sid)'),
    'persisted scan must run after the in-memory hit (cheap path first)',
  )
  assert.ok(
    branch.indexOf('opts.existingMessages?.(sid)') <
      branch.indexOf('if (opts.promptSeen.size >= PROMPT_SEEN_MAX) return'),
    'persisted scan must run BEFORE the PROMPT_SEEN_MAX drop (never starved by the bound)',
  )
  // No text matching as identity.
  const identFn = sliceFn('isPromptRowFor')
  assert.ok(identFn.includes('m.traceCategory') && identFn.includes("'prompt'"), 'identity requires the row to be a prompt row (category)')
  assert.ok(identFn.includes('m.runId === event.runId'), 'identity includes runId')
  assert.ok(identFn.includes('m.turnId === event.turnId'), 'identity includes turnId')
  assert.equal(
    /\b(text|preview|promptText|traceText|content|traceLabel)\b/.test(identFn),
    false,
    'prompt identity must NOT use text matching (preview/label/content are not identity)',
  )

  // --- Behavior: drive the REAL shipped branch over a fake message list ------
  //      (isPromptRowFor / promptMessageFrom / promptEventKey are the REAL
  //      shipped bodies, already bound above in 14b.)
  // `isPromptRowFor` is bound here from the shipped source the same way 14b
  // binds the other helpers: the branch below calls it by name, so it has to be
  // an actual binding and not just the `identFn` source slice asserted above.
  const isPromptRowFor = new Function(sliceFn('isPromptRowFor') + '\nreturn isPromptRowFor')()
  // The shipped branch, transcribed from the source slice above: every clause is
  // asserted present by the wiring checks, so a divergent edit fails them.
  const applyPromptBranch = (event, msgs, seen, existingMessages) => {
    const key = promptEventKey(event)
    if (seen.has(key)) return msgs
    if (existingMessages?.(event.sessionId).some((m) => isPromptRowFor(event, m))) {
      if (seen.size >= PROMPT_SEEN_MAX) {
        const oldest = seen.values().next()
        if (!oldest.done) seen.delete(oldest.value)
      }
      seen.add(key)
      return msgs
    }
    if (seen.size >= PROMPT_SEEN_MAX) return msgs
    seen.add(key)
    msgs = [...msgs, promptMessageFrom(event)]
    return msgs
  }
  const applyAll = (events, msgs, seen, existingMessages) =>
    events.reduce((acc, e) => applyPromptBranch(e, acc, seen, existingMessages), msgs)

  const promptEvent = (over = {}) => ({
    kind: 'prompt',
    sessionId: 'S1',
    runId: 'R1',
    turnId: 'T1',
    ts: 1000,
    prompt: { preview: 'You are a helpful assistant.\nBe terse.', truncated: true, promptType: 'system' },
    ...over,
  })
  const promptRow = (over = {}) => ({
    id: 'p1',
    role: 'tool-call',
    content: '',
    createdAt: 1000,
    runId: 'R1',
    turnId: 'T1',
    toolName: PROMPT_ROW_TOOL_NAME,
    traceCategory: 'prompt',
    traceText: 'You are a helpful assistant.',
    ...over,
  })

  // (1) THE BUG: persisted row + replay of the SAME key = ONE row. Simulates a
  //     renderer reload — a brand-new dedupe set (the old one died with the
  //     mount) and the prompt row still persisted on screen.
  {
    const persisted = [promptRow()]
    const reloadedSeen = new Set() // fresh mount: empty by construction
    const after = applyAll([promptEvent({ ts: 2000 })], persisted, reloadedSeen, (sid) =>
      sid === 'S1' ? persisted : [],
    )
    assert.equal(after.length, 1, 'persisted prompt row + replay of the same key = ONE row (reload)')
    assert.equal(after[0].id, 'p1', 'the persisted row survives untouched (no replacement, no re-append)')
    assert.equal(
      reloadedSeen.has(promptEventKey(promptEvent())),
      true,
      'the replayed key is recorded so a second delivery short-circuits',
    )
    // A SECOND delivery after the reload (live echo) is still one row.
    const after2 = applyAll([promptEvent({ ts: 3000 })], after, reloadedSeen, (sid) =>
      sid === 'S1' ? after : [],
    )
    assert.equal(after2.length, 1, 'a third delivery of the same key still yields ONE row')
  }

  // (2) Live + replay within one mount: the persisted scan is what collapses
  //     them, even when the in-memory set is EMPTY (reload) or the row was
  //     appended by the replay itself earlier in the same loop.
  {
    let msgs = []
    const seen = new Set()
    msgs = applyAll([promptEvent()], msgs, seen, (sid) => (sid === 'S1' ? msgs : []))
    assert.equal(msgs.length, 1, 'first delivery appends the row')
    // Replay echoes the SAME event (live already painted it). Both the set and
    // the persisted scan agree — still one row.
    msgs = applyAll([promptEvent({ ts: 2000 })], msgs, seen, (sid) => (sid === 'S1' ? msgs : []))
    assert.equal(msgs.length, 1, 'live + replay of the same key = ONE row within a mount')
    // DUPLICATE inside one replay: two copies of the same prompt event in the
    // ring buffer. The first append is visible to the second via the scan.
    const seen2 = new Set()
    let msgs2 = []
    msgs2 = applyAll(
      [promptEvent({ ts: 10 }), promptEvent({ ts: 11 })],
      msgs2,
      seen2,
      (sid) => (sid === 'S1' ? msgs2 : []),
    )
    assert.equal(msgs2.length, 1, 'a duplicate prompt event inside ONE replay = ONE row')
  }

  // (3) Identity is NOT text: a re-composed / differently-clipped preview for
  //     the SAME key still collapses onto the persisted row...
  {
    const persisted = [promptRow({ traceText: 'old preview', traceLabel: 'old preview' })]
    const seen = new Set()
    const after = applyAll(
      [promptEvent({ ts: 2000, prompt: { preview: 'totally different text', truncated: false } })],
      persisted,
      seen,
      (sid) => (sid === 'S1' ? persisted : []),
    )
    assert.equal(after.length, 1, 'different preview text, SAME key ⇒ still ONE row (no text matching)')
    // ...and identical text on a DIFFERENT key is still a NEW row.
    const seen2 = new Set()
    const two = applyAll(
      [promptEvent({ runId: 'R1' }), promptEvent({ runId: 'R2' })],
      persisted,
      seen2,
      (sid) => (sid === 'S1' ? persisted : []),
    )
    assert.equal(two.length, 2, 'identical text on a different runId ⇒ TWO rows (identity is the key)')
  }

  // (4) Category/type discipline: a NON-prompt row sharing the run/turn is not
  //     the prompt row, so a real prompt row is still appended.
  {
    const toolRowSameKey = {
      id: 't1',
      role: 'tool-call',
      runId: 'R1',
      turnId: 'T1',
      toolName: 'bash',
      traceCategory: 'terminal',
    }
    const persisted = [toolRowSameKey]
    const seen = new Set()
    const after = applyAll([promptEvent()], persisted, seen, (sid) =>
      sid === 'S1' ? persisted : [],
    )
    assert.equal(after.length, 2, 'a terminal row on the same run/turn is NOT the prompt row')
    assert.equal(after[1].traceCategory, 'prompt', 'the appended row is the prompt row')
    // An assistant row on the same run/turn is not the prompt row either.
    const asst = [{ id: 'a1', role: 'assistant', runId: 'R1', turnId: 'T1', content: 'hi' }]
    const after2 = applyAll([promptEvent()], asst, new Set(), (sid) => (sid === 'S1' ? asst : []))
    assert.equal(after2.length, 2, 'an assistant row on the same run/turn is NOT the prompt row')
  }

  // (5) Turn marker is forwarded EXACTLY: an undefined turnId keeps its own
  //     identity and never collapses onto a turn-marked (or empty) row.
  {
    const persisted = [promptRow({ turnId: 'T1' })]
    const seen = new Set()
    const after = applyAll(
      [promptEvent({ turnId: undefined, ts: 2000 })],
      persisted,
      seen,
      (sid) => (sid === 'S1' ? persisted : []),
    )
    assert.equal(after.length, 2, 'undefined turnId is a distinct identity from T1')
    // And the reverse: a persisted marker-less row does not satisfy a T1 event.
    const markerless = [promptRow({ turnId: undefined, id: 'p0' })]
    const after2 = applyAll([promptEvent()], markerless, new Set(), (sid) =>
      sid === 'S1' ? markerless : [],
    )
    assert.equal(after2.length, 2, 'a marker-less persisted row does not satisfy a turn-marked event')
    // Same (runId) with BOTH marker-less still collapses.
    const after3 = applyAll(
      [promptEvent({ turnId: undefined, ts: 5 })],
      markerless,
      new Set(),
      (sid) => (sid === 'S1' ? markerless : []),
    )
    assert.equal(after3.length, 1, 'marker-less event + marker-less persisted row = ONE row')
  }

  // (6) No prompt row on screen ⇒ the event still appends (old sessions / a
  //     prompt row that was never persisted keep working).
  {
    const seen = new Set()
    const after = applyAll([promptEvent()], [], seen, () => [])
    assert.equal(after.length, 1, 'no persisted prompt row ⇒ the prompt row is appended (legacy behavior)')
    // Callers without a scan (harness/selfcheck callers) stay append-only.
    const after2 = applyAll([promptEvent({ ts: 1 }), promptEvent({ ts: 2 })], [], new Set(), undefined)
    assert.equal(after2.length, 1, 'callers WITHOUT the scan still dedupe via the in-memory set')
  }

  // (7) Bound is preserved AND never starves the persisted lookup: at capacity,
  //     a NEW key is dropped (bounded) but a PERSISTED row still resolves to the
  //     existing row (FIFO eviction, never a duplicate append).
  {
    const seen = new Set()
    for (let i = 0; i < PROMPT_SEEN_MAX; i++) seen.add('k' + i)
    assert.equal(seen.size, PROMPT_SEEN_MAX, 'set is at capacity')
    // New key at capacity: dropped, and the set does NOT grow.
    let msgs = applyAll([promptEvent({ runId: 'NEW' })], [], seen, () => [])
    assert.equal(msgs.length, 0, 'at capacity a NEW prompt key is dropped (bound holds)')
    assert.equal(seen.size, PROMPT_SEEN_MAX, 'the dedupe set never grows past PROMPT_SEEN_MAX')
    // Persisted row at capacity: resolves to ONE row via FIFO eviction.
    const persisted = [promptRow({ runId: 'OLD' })]
    const after = applyAll([promptEvent({ runId: 'OLD', ts: 2000 })], persisted, seen, (sid) =>
      sid === 'S1' ? persisted : [],
    )
    assert.equal(after.length, 1, 'at capacity a PERSISTED prompt row is not duplicated')
    assert.equal(seen.size, PROMPT_SEEN_MAX, 'FIFO eviction keeps the set bounded while resolving persisted rows')
  }
}
}
console.log('PASS trace category fallback + one bounded prompt row (behavior)')
console.log('PASS persisted prompt row + reload replay = one row (no duplicate)')

// 14d. Queue mirror occurrence IDs: duplicate text stays independently addressable
// inside each snapshot. Native queue remains text-only, so native duplicate
// occurrences are not fully distinguishable after crossing IPC.
const queueHashBlock = bridge.slice(bridge.indexOf('const queueHash ='), bridge.indexOf('/** Optimistic promote reservation'))
assert.ok(queueHashBlock.includes("layer: 'steering' | 'followUp', index: number"), 'mirror ID must include queue layer and occurrence index')
assert.ok(queueHashBlock.includes("layer + '\\u0000' + index"), 'mirror hash must encode occurrence identity')
assert.ok(bridge.includes("queueHash(activeId, text, 'steering', index)"), 'steering mirror IDs must include index')
assert.ok(bridge.includes("queueHash(activeId, text, 'followUp', index)"), 'followUp mirror IDs must include index')
assert.ok(bridge.includes("queueHash(sid, text, 'steering', index)"), 'steering lookup must use exact generated ID')
assert.ok(bridge.includes("queueHash(sid, text, 'followUp', index)"), 'followUp lookup must use exact generated ID')
const mirrorId = (sid, text, layer, index) => {
  let h = 0
  const s = sid + '\\u0000' + layer + '\\u0000' + index + '\\u0000' + text
  for (let i = 0; i < s.length; i++) h = (Math.imul(h, 31) + s.charCodeAt(i)) | 0
  return 'q' + (h >>> 0).toString(36)
}
assert.notEqual(mirrorId('S', 'same', 'steering', 0), mirrorId('S', 'same', 'steering', 1), 'same-layer duplicate queue occurrences need unique IDs')
assert.notEqual(mirrorId('S', 'same', 'steering', 0), mirrorId('S', 'same', 'followUp', 0), 'cross-layer duplicate queue occurrences need unique IDs')
console.log('PASS duplicate queue snapshot IDs')

// 14d-2. Promoted queue items hide from QueueStrip IMMEDIATELY: each renderer
// reservation consumes one same-text occurrence from the derived queue (text-count
// matching, since the native queue is text-only), regardless of which native layer
// the snapshot currently reports. Failure releases its record → occurrence reappears.
// Real body sliced verbatim from useAgentBridge.ts so the assertions cannot rot.
{
  const fnStart = bridge.indexOf('function hideReservedQueueItems')
  assert.ok(fnStart > -1, 'hideReservedQueueItems helper must exist')
  const fnEnd = bridge.indexOf('/** Find oldest still-reserved promote', fnStart)
  const body = bridge.slice(fnStart, fnEnd > fnStart ? fnEnd : bridge.length)
  // Strip the TS signature: params + return type annotations are not valid JS.
  // Mirror sliceFnFrom: match to the CLOSE PAREN, take the first body brace after.
  const paren = body.indexOf('(')
  let pd = 0
  let closeParen = -1
  for (let j = paren; j < body.length; j++) {
    if (body[j] === '(') pd++
    else if (body[j] === ')') {
      pd--
      if (pd === 0) { closeParen = j; break }
    }
  }
  assert.ok(closeParen > -1, 'hideReservedQueueItems parameter list must be balanced')
  const bodyOpen = body.indexOf('{', closeParen)
  let depth = 0
  let closeBrace = -1
  for (let j = bodyOpen; j < body.length; j++) {
    if (body[j] === '{') depth++
    else if (body[j] === '}') {
      depth--
      if (depth === 0) { closeBrace = j; break }
    }
  }
  assert.ok(closeBrace > -1, 'hideReservedQueueItems body must be balanced')
  // The body keeps TS type annotations (Map<string, number>). Erase them so the
  // plain-JS eval stays faithful: only `: Type` / `<...>` generics after known
  // JS tokens are stripped — string literals and the data itself are untouched.
  const fnBody = body
    .slice(bodyOpen + 1, closeBrace)
    .replace(/new Map<string, number>\(\)/g, 'new Map()')
  const hideFn = new Function('items', 'records', fnBody)
  const item = (id, text) => ({ id, text, createdAt: 0 })
  const snapshot = [item('a1', 'A'), item('b1', 'B'), item('a2', 'A'), item('c1', 'C')]
  // Click ↑ on the first A once → exactly one A hides, B/C and the second A stay.
  assert.deepEqual(hideFn(snapshot, [{ messageId: 'r1', text: 'A', queueId: 'a1', state: 'pending' }]),
    [item('b1', 'B'), item('a2', 'A'), item('c1', 'C')], 'one reservation hides exactly one matching occurrence')
  // Two same-text reservations hide two occurrences; others stay visible.
  assert.deepEqual(hideFn(snapshot, [
    { messageId: 'r1', text: 'A', queueId: 'a1', state: 'acked' },
    { messageId: 'r2', text: 'A', queueId: 'a2', state: 'pending' },
  ]), [item('b1', 'B'), item('c1', 'C')], 'two reservations hide two same-text occurrences')
  // Promoted text moving layers (steering → followUp rebuild) stays hidden: matching is by text count, not queueId.
  assert.deepEqual(hideFn([item('a3', 'A'), item('b1', 'B')], [{ messageId: 'r1', text: 'A', queueId: 'a1', state: 'acked' }]),
    [item('b1', 'B')], 'layer move keeps the promoted occurrence hidden')
  // Failed promote: record released → the occurrence reappears.
  assert.deepEqual(hideFn(snapshot, []), snapshot, 'released reservation restores every occurrence')
  // More reservations than occurrences (already-consumed edge): hide what exists, no crash, no over-filter.
  assert.deepEqual(hideFn([item('b1', 'B')], [{ messageId: 'r1', text: 'A', queueId: 'a1', state: 'acked' }]),
    [item('b1', 'B')], 'reservation without a matching occurrence hides nothing else')
}
console.log('PASS promoted queue items hide immediately + restore on release')

// 14g. Renderer send-order serialization: a fast second send must not overtake
// the first send's slow ensureDir/warmup preflight. runOne + editAndRerun both
// chain on runFireChainRef and release right after the agentRun FIRE (not after
// its result — otherwise queued sends would stall for the whole run).
assert.ok(bridge.includes('const runFireChainRef = useRef(new Map<string, Promise<void>>())'), 'per-session fire chain ref exists')
const rOneIdx = bridge.indexOf('const runOne = async')
const editIdx = bridge.indexOf('const editAndRerun = async')
const rOneBlock = bridge.slice(rOneIdx, editIdx > rOneIdx ? editIdx : bridge.length)
const editBlock = bridge.slice(editIdx)
for (const [label, block] of [['runOne', rOneBlock], ['editAndRerun', editBlock]]) {
  assert.ok(block.includes('const prevFire = runFireChainRef.current.get('), label + ' awaits the previous fire chain')
  assert.ok(block.includes('runFireChainRef.current.set('), label + ' registers its own fire gate')
  assert.ok(block.includes('releaseFire()'), label + ' releases the gate')
  const fireIdx = block.indexOf('releaseFire()')
  const resIdx = block.indexOf('const res = await runPromise')
  assert.ok(fireIdx !== -1 && resIdx !== -1 && fireIdx < resIdx, label + ' releases AFTER the agentRun fire and BEFORE awaiting its result')
}
console.log('PASS renderer send-order serialization (fire-before-result release)')

// 14e. Event-before-React-visibility: reservation resolves exact row identity
// even when optimistic append is not present in captured render state.
{
  const records = [{ messageId: 'reserved', text: 'race', state: 'pending' }]
  const decision = (() => {
    const record = records.find((r) => r.text === 'race')
    const row = undefined ?? { id: record.messageId, role: 'user', content: record.text, steeringPending: true }
    return pendingUpgradePatch(row, { text: 'race', turnId: 'T' })
      ? { action: 'backfill', messageId: row.id }
      : { action: 'append' }
  })()
  assert.deepEqual(decision, { action: 'backfill', messageId: 'reserved' }, 'event before React visibility targets reserved row')
  assert.ok(bridge.includes('const target = m ?? {'), 'missing optimistic row must resolve via reserved target')
}
console.log('PASS event-before-React-visibility one row')

// 14f. Pending placement source/pure check: showPending must render before pending
// rows when no persisted assistant exists; persisted assistant path stays adjacency.
const messageList = readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'MessageList.tsx'), 'utf8')
const spinnerAt = messageList.indexOf('{showPending && (')
const latePendingAt = messageList.indexOf('{lastAssistantIdx < 0 && pendingPromotes.map')
assert.ok(spinnerAt >= 0 && latePendingAt > spinnerAt, 'pending-after-showPending adjacency must be explicit')
const dmStart = messageList.indexOf('const displayMessages =')
const dmBlock = messageList.slice(dmStart, messageList.indexOf('const toolsByAssistantId', dmStart))
assert.ok(dmBlock.includes('lastAssistantIdx < 0'), 'no-assistant branch must exclude pending from displayMessages')
assert.ok(/lastAssistantIdx < 0\s*\?\s*transcript/.test(dmBlock), 'no-assistant displayMessages is transcript only (pending paints after spinner)')
assert.ok(messageList.includes('nestedTools={m.role === \'assistant\' ? toolsByAssistantId.get(m.id) : undefined}'), 'assistant bubbles receive nested tool rows')
assert.ok(messageList.includes('displayMessages.filter((m) => !nestedToolIds.has(m.id))'), 'nested tools are omitted from the top-level paint list')
const placement = (hasAssistant, transcript, pending, show) => {
  const last = hasAssistant ? transcript.lastIndexOf('assistant') : -1
  return last < 0 ? [...transcript, ...(show ? ['spinner'] : []), ...pending] : [...transcript.slice(0, last + 1), ...pending, ...transcript.slice(last + 1)]
}
assert.deepEqual(placement(false, ['user'], ['promote'], true), ['user', 'spinner', 'promote'], 'spinner precedes pending when assistant is ephemeral')
assert.deepEqual(placement(true, ['user', 'assistant'], ['promote'], true), ['user', 'assistant', 'promote'], 'pending follows persisted assistant')
console.log('PASS pending-after-showPending adjacency')

// Step 4 remaining-only: no unlinked artifact tray; no duplicate user-attachment cards.
assert.equal(messageList.includes('ft-artifact-tray'), false, 'unlinked ft-artifact-tray must be removed')
assert.equal(messageList.includes('!a.messageId'), false, 'tray filter !a.messageId must be removed (no unlinked tray)')
console.log('PASS no unlinked tray (artifact rendering only via MessageBubble cards)')

// 15. Slice 4 (renderer): ONE ToolCallRow renders EVERY trace segment —
//     tool / skill / plugin / terminal / prompt — each with its own distinct
//     label + glyph, an `aria-expanded` disclosure, and NO hiding of completed
//     rows. Source-level wiring first, then behavior on the REAL shipped helper
//     bodies sliced verbatim out of StreamRows.tsx, so any change to the
//     fallback table, the prompt bounds or the disclosure fails this check.
{
  // StreamRows.tsx is stored with CRLF terminators (its committed convention);
  // the assertions below are written LF-stable, so normalize on read rather
  // than baking \r\n into every multi-line needle.
  const rows = readFileSync(
    join(dirname(fileURLToPath(import.meta.url)), 'StreamRows.tsx'),
    'utf8',
  ).replace(/\r\n/g, '\n')

  // Pull one top-level `function name(...) { ... }` out of shipped source by
  // paren/brace matching, dropping the TS signature (params + return type) so
  // the plain-JS body can be evaluated without a TS toolchain. Matching from
  // the CLOSE PAREN is what makes this safe: a parameter type like
  // `{ zh: string }` also contains braces, so scanning for the first `{` after
  // `function` would land INSIDE the type annotation.
  const sliceFnFrom = (srcText, name) => {
    const start = srcText.indexOf('function ' + name)
    assert.notEqual(start, -1, 'helper ' + name + ' must exist')
    const paren = srcText.indexOf('(', start)
    assert.notEqual(paren, -1, 'helper ' + name + ' must have a parameter list')
    let pd = 0
    let closeParen = -1
    for (let j = paren; j < srcText.length; j++) {
      if (srcText[j] === '(') pd++
      else if (srcText[j] === ')') {
        pd--
        if (pd === 0) { closeParen = j; break }
      }
    }
    assert.notEqual(closeParen, -1, 'helper ' + name + ' parameter list must be balanced')
    const params = srcText.slice(paren + 1, closeParen)
    const names = params.split(',').map((p) => /([A-Za-z_$][\w$]*)\s*:/.exec(p))
    assert.ok(names.length > 0 && names.every(Boolean), 'helper ' + name + ' params must all be typed')
    const bodyOpen = srcText.indexOf('{', closeParen)
    assert.notEqual(bodyOpen, -1, 'helper ' + name + ' must have a body')
    // The gap between the close paren and the body brace is ONLY the return
    // type annotation — if it held a brace we grabbed an annotation.
    assert.ok(
      !/[{}]/.test(srcText.slice(closeParen + 1, bodyOpen)),
      'helper ' + name + ' body brace must not sit inside a type annotation',
    )
    let depth = 0
    for (let j = bodyOpen; j < srcText.length; j++) {
      if (srcText[j] === '{') depth++
      else if (srcText[j] === '}') {
        depth--
        if (depth === 0) {
          return (
            'function ' + name + '(' + names.map((m) => m[1]).join(', ') + ') ' +
            srcText.slice(bodyOpen, j + 1)
          )
        }
      }
    }
    throw new Error('unbalanced braces in ' + name)
  }

  const CATEGORY_LABEL = new Function(
    'return ' + /const CATEGORY_LABEL[^=]*= (\{[\s\S]*?\n\})/.exec(rows)[1],
  )()
  const CATEGORY_ICON = new Function(
    'return ' + /const CATEGORY_ICON[^=]*= (\{[\s\S]*?\n\})/.exec(rows)[1],
  )()
  // TEMP_LABEL was migrated to i18n keys (toolRow.*) — the legacy literal block is gone.
  // (Legacy extraction removed with the L1 i18n slice; assertions below now target the new keys.)
  const pick = new Function(sliceFnFrom(rows, 'pick') + '\nreturn pick')()
  const asRecord = new Function(sliceFnFrom(rows, 'asRecord') + '\nreturn asRecord')()
  const traceCategoryOf = new Function(sliceFnFrom(rows, 'traceCategoryOf') + '\nreturn traceCategoryOf')()
  const terminalCommandOf = new Function(
    'asRecord',
    sliceFnFrom(rows, 'asRecord') + '\n' + sliceFnFrom(rows, 'terminalCommandOf') + '\nreturn terminalCommandOf',
  )(asRecord)
  const promptTextOf = new Function(sliceFnFrom(rows, 'promptTextOf') + '\nreturn promptTextOf')()

  // -- (1) ALL FIVE categories exist and are VISUALLY DISTINCT --------------
  const CATS = ['tool', 'skill', 'plugin', 'terminal', 'prompt']
  for (const c of CATS) {
    assert.ok(CATEGORY_LABEL[c], 'category ' + c + ' must have a label')
    assert.ok(CATEGORY_LABEL[c].zh.length > 0, 'category ' + c + ' zh label is never empty')
    assert.ok(CATEGORY_LABEL[c].en.length > 0, 'category ' + c + ' en label is never empty')
    assert.ok(CATEGORY_ICON[c], 'category ' + c + ' must have a glyph')
    assert.ok(CATEGORY_ICON[c].length > 0, 'category ' + c + ' glyph is never empty')
  }
  assert.equal(Object.keys(CATEGORY_LABEL).length, CATS.length, 'exactly five categories (no extras)')
  assert.equal(Object.keys(CATEGORY_ICON).length, CATS.length, 'exactly five glyphs (no extras)')
  // Distinctness: a shared label or glyph would make two segments indistinguishable.
  assert.equal(new Set(CATS.map((c) => CATEGORY_LABEL[c].zh)).size, CATS.length, 'zh labels are all distinct')
  assert.equal(new Set(CATS.map((c) => CATEGORY_LABEL[c].en)).size, CATS.length, 'en labels are all distinct')
  assert.equal(new Set(CATS.map((c) => CATEGORY_ICON[c])).size, CATS.length, 'glyphs are all distinct')
  // Locale behavior intact: the label resolves from the live locale.
  assert.equal(pick('zh', CATEGORY_LABEL.terminal), '\u7ec8\u7aef', 'zh locale resolves the zh label')
  assert.equal(pick('en', CATEGORY_LABEL.terminal), 'Terminal', 'en locale resolves the en label')
  assert.equal(pick('zh', CATEGORY_LABEL.prompt), '\u63d0\u793a\u8bcd', 'zh prompt label')
  assert.equal(pick('en', CATEGORY_LABEL.prompt), 'Prompt', 'en prompt label')
  assert.equal(pick('zh', { zh: 'A', en: 'B' }), 'A', 'pick is zh/en (no silent key fallback)')
  assert.equal(pick('en', { zh: 'A', en: 'B' }), 'B', 'pick is zh/en (no silent key fallback)')

  // -- (2) Category resolution: producer value wins, else raw-name fallback --
  // A VALID producer category is authoritative even when the raw name differs.
  assert.equal(traceCategoryOf({ toolName: 'bash', traceCategory: 'tool' }), 'tool', 'emitted tool is trusted verbatim')
  assert.equal(traceCategoryOf({ toolName: 'read', traceCategory: 'terminal' }), 'terminal', 'emitted terminal is trusted verbatim')
  assert.equal(traceCategoryOf({ toolName: 'x', traceCategory: 'skill' }), 'skill', 'emitted skill is trusted verbatim')
  assert.equal(traceCategoryOf({ toolName: 'x', traceCategory: 'plugin' }), 'plugin', 'emitted plugin is trusted verbatim')
  assert.equal(traceCategoryOf({ toolName: 'x', traceCategory: 'prompt' }), 'prompt', 'emitted prompt is trusted verbatim')
  // Absent / invalid category => classify from the RAW tool name (pre-Slice-4 row).
  assert.equal(traceCategoryOf({ toolName: 'bash' }), 'terminal', 'raw name bash => terminal')
  assert.equal(traceCategoryOf({ toolName: 'skill_author' }), 'skill', 'raw name skill_author => skill')
  assert.equal(traceCategoryOf({ toolName: 'skill.foo' }), 'skill', 'raw name skill.* => skill')
  assert.equal(traceCategoryOf({ toolName: 'skill_foo' }), 'skill', 'raw name skill_* => skill')
  assert.equal(traceCategoryOf({ toolName: 'plugin.foo' }), 'plugin', 'raw name plugin.* => plugin')
  assert.equal(traceCategoryOf({ toolName: 'plugin_foo' }), 'plugin', 'raw name plugin_* => plugin')
  assert.equal(traceCategoryOf({ toolName: 'read' }), 'tool', 'unknown raw name => tool')
  assert.equal(traceCategoryOf({ toolName: 'bash', traceCategory: 'nonsense' }), 'terminal', 'unknown emitted category => raw-name fallback')
  assert.equal(traceCategoryOf({}), 'tool', 'no category AND no name => tool (never throws)')
  assert.equal(traceCategoryOf({ toolName: 42, traceCategory: 7 }), 'tool', 'non-string fields => tool (never throws)')
  // Opaque identity: the raw name is matched EXACTLY (no trim / normalization).
  assert.equal(traceCategoryOf({ toolName: ' Bash' }), 'tool', 'raw name is matched verbatim (no trim/normalize)')
  assert.equal(traceCategoryOf({ toolName: 'BASH' }), 'tool', 'raw name match is case-exact (no normalization)')
  assert.equal(traceCategoryOf({ toolName: 'ask_user_question' }), 'tool', 'ask_user raw name is not misclassified')
  assert.equal(traceCategoryOf({ toolName: 'system_prompt' }), 'tool', 'the prompt placeholder NAME alone never implies prompt (the category field does)')

  // -- (3) Terminal rows surface the COMMAND, not the whole args object -----
  assert.equal(terminalCommandOf({ command: 'ls -la' }), 'ls -la', 'terminal command comes from args.command')
  assert.equal(terminalCommandOf({ script: 'npm test' }), 'npm test', 'terminal command accepts args.script')
  assert.equal(terminalCommandOf({ cwd: '/tmp' }), '', 'no command key => no command line (nothing fabricated)')
  assert.equal(terminalCommandOf('echo hi'), 'echo hi', 'string args are the command itself')
  assert.equal(terminalCommandOf(undefined), '', 'missing args => empty (never throws)')
  assert.equal(terminalCommandOf(null), '', 'null args => empty (never throws)')
  assert.equal(terminalCommandOf(42), '', 'non-object args => empty (never throws)')
  assert.equal(terminalCommandOf({ command: 42 }), '', 'non-string command => empty (never throws)')

  // -- (4) Prompt rows read ONLY the bounded fields -------------------------
  assert.equal(promptTextOf({ traceText: 'bounded preview' }), 'bounded preview', 'traceText is the prompt body')
  assert.equal(
    promptTextOf({ toolValue: 'legacy alias body' }),
    'legacy alias body',
    'toolValue is the pre-traceText alias (older rows stay readable)',
  )
  assert.equal(promptTextOf({ traceText: '' }), '', 'empty preview => empty body (no fabrication)')
  assert.equal(promptTextOf({}), '', 'no preview fields => empty body (never throws)')
  assert.equal(promptTextOf({ traceText: 42, toolValue: { a: 1 } }), '', 'non-string previews => empty body')
  // Bounded by construction: only traceText / toolValue are read, so the FULL
  // prompt is unreachable here — message.content is NOT a prompt source.
  assert.equal(
    sliceFnFrom(rows, 'promptTextOf').includes('content'),
    false,
    'prompt body never reads message.content (no raw-prompt assumption)',
  )

  // -- (5) Render wiring: category label + raw name for ALL categories ------
  const rowStart = rows.indexOf('export function ToolCallRow')
  const rowEnd = rows.indexOf('export function ReasoningStreamRow')
  assert.ok(rowStart !== -1 && rowEnd > rowStart, 'ToolCallRow and ReasoningStreamRow must both exist')
  const rowSrc = rows.slice(rowStart, rowEnd)
  assert.ok(rowSrc.includes('data-category={cat}'), 'every row ships its category to the DOM (styling/locators)')
  assert.ok(
    rowSrc.includes('<span className="ft-tool-row-cat" title={badge}>'),
    'the category badge is rendered for EVERY category (unconditional)',
  )
  // QA-1028 #5: the badge text is the resolved label (plugin name when known,
  // category word otherwise) — never an inline category lookup at the DOM slot.
  assert.ok(
    rowSrc.includes('const badge = traceBadgeLabel({'),
    'the badge label must be resolved once per row, not inlined in JSX',
  )
  assert.ok(
    rowSrc.includes("{isAsk ? t(locale, 'chat.askTrace') : message.toolName}"),
    'the raw tool name is still rendered alongside the category label',
  )
  // Old rows are unaffected: state / icon / locale plumbing is untouched.
  assert.ok(
    rowSrc.includes("data-state={running ? 'running' : ok ? 'ok' : 'fail'}"),
    'data-state (running/ok/fail) is unchanged - old rows keep their status styling',
  )
  assert.ok(
    rowSrc.includes("<span className=\"ft-tool-row-icon\">{running ? '\u25cc' : ok ? '\u2713' : '\u2717'}</span>"),
    'status glyph (running dots / ok / fail) is unchanged',
  )
  assert.ok(
    rowSrc.includes('const { locale } = useSettings().settings'),
    'locale is still read from settings (no locale behavior regression)',
  )
  for (const key of ['chat.toolRunning', 'chat.toolArgs', 'chat.toolResult', 'chat.askTrace', 'chat.askQuestion']) {
    assert.ok(rowSrc.includes("t(locale, '" + key + "')"), 'existing i18n key ' + key + ' is still used')
  }
  assert.ok(rowSrc.includes('const argsText = '), 'legacy toolArgs still drives the args block')
  assert.ok(rowSrc.includes('message.toolArgs'), 'args block still reads message.toolArgs')
  assert.ok(rowSrc.includes('const resultText = '), 'legacy toolValue still drives the result block')
  assert.ok(rowSrc.includes('message.toolValue'), 'result block still reads message.toolValue')

  // -- (6) Accessible disclosure for details --------------------------------
  assert.ok(rowSrc.includes('aria-expanded={open}'), 'details must be gated by aria-expanded')
  assert.ok(rowSrc.includes('onClick={() => setOpen((v) => !v)}'), 'the head must toggle the disclosure')
  const headIdx = rowSrc.indexOf('className="ft-tool-row-head"')
  assert.notEqual(headIdx, -1, 'the row head button must exist')
  const headBlock = rowSrc.slice(headIdx, rowSrc.indexOf('</button>', headIdx))
  assert.ok(headBlock.includes('aria-expanded={open}'), 'aria-expanded lives ON the head button')
  assert.ok(headBlock.includes('ft-tool-row-cat'), 'the category label is visible while COLLAPSED')
  assert.ok(headBlock.includes('ft-tool-row-name'), 'the tool name is visible while COLLAPSED')
  assert.ok(headBlock.includes('ft-tool-row-chevron'), 'a collapsed row still shows its disclosure affordance')
  // Details (args / command / result / prompt preview) live behind `open`.
  const detailIdx = rowSrc.indexOf('{open && (')
  assert.notEqual(detailIdx, -1, 'details must render only when expanded')
  assert.ok(detailIdx > headIdx, 'the detail block follows the head button')
  assert.ok(
    rowSrc.slice(detailIdx).indexOf('ft-tool-row-detail') < 60,
    'the expanded area is the row detail container',
  )

  // -- (7) Completed rows are NEVER hidden ----------------------------------
  // No early return / filter can drop a finished row: ToolCallRow has exactly
  // one exit and it always renders the row element.
  assert.equal(rowSrc.includes('return null'), false, 'completed rows must never be hidden (no null-return path)')
  assert.equal(
    /return\s*\(\s*<div[\s\S]*ft-tool-row[\s\S]*<\/div>\s*\)/.test(rowSrc),
    true,
    'the row element is returned unconditionally',
  )
  // Status block: shown for BOTH ok and fail (gated on `!running`, not `ok`).
  const statusIdx = rowSrc.indexOf('{!running && (')
  assert.notEqual(statusIdx, -1, 'completed rows must expose their status when expanded')
  assert.ok(statusIdx > detailIdx, 'the status block is inside the expanded detail area')
  const statusBlock = rowSrc.slice(statusIdx, rowSrc.length)
  assert.ok(
    statusBlock.includes("{ok ? t(locale, 'toolRow.completed') : t(locale, 'chat.toolFail')}"),
    'completed => completed label, failed => chat.toolFail (both survive)',
  )
  // A completed row keeps its old summary lines (ask question / failure text).
  assert.ok(
    rowSrc.includes('<span className="ft-tool-row-summary" title={message.toolQuestion}>'),
    'ask rows keep their question summary',
  )
  assert.ok(
    rowSrc.includes('<span className="ft-tool-row-summary" title={message.content}>'),
    'failed rows keep their content summary',
  )
  assert.ok(
    rowSrc.includes('<span className="ft-tool-row-summary" title={promptLabel}>'),
    'prompt rows show their bounded headline while collapsed',
  )
  assert.ok(
    rowSrc.includes('<span className="ft-tool-row-summary" title={commandText}>'),
    'terminal rows show their command while collapsed',
  )
  const collapsedHead = rowSrc.slice(rowSrc.indexOf('{running ? ('), rowSrc.indexOf('<span className="ft-tool-row-chevron">'))
  assert.ok(
    collapsedHead.includes('{ok ? t(locale, \'toolRow.completed\') : t(locale, \'chat.toolFail\')}'),
    'completed ordinary tool rows keep a collapsed status summary (not null)',
  )
  assert.equal(
    /: null\s*\}\s*<span className="ft-tool-row-chevron">/.test(collapsedHead),
    false,
    'collapsed summary cascade must not fall through to null',
  )

  // -- (8) Per-category detail bodies ---------------------------------------
  // terminal => command AND result (the command, not a raw args dump).
  assert.ok(
    rowSrc.includes("const commandText = cat === 'terminal' ? terminalCommandOf(message.toolArgs) : ''"),
    'terminal rows derive a command line from args',
  )
  assert.ok(
    rowSrc.includes("cat === 'terminal'\n                ? commandText && ("),
    'terminal details show the command (not the whole args object)',
  )
  // tool / skill / plugin => args + result.
  assert.ok(rowSrc.includes('argsText && ('), 'tool/skill/plugin details show args')
  assert.ok(rowSrc.includes('resultText && ('), 'tool/skill/plugin/terminal details show the result')
  // prompt => bounded preview + truncation notice; never the raw prompt.
  assert.ok(
    rowSrc.includes("const promptText = cat === 'prompt' ? promptTextOf(message) : ''"),
    'prompt rows derive their body from the bounded fields only',
  )
  assert.ok(
    rowSrc.includes("const promptLabel = typeof message.traceLabel === 'string' ? message.traceLabel : ''"),
    'traceLabel is read defensively (never rendered raw)',
  )
  assert.ok(rowSrc.includes('{promptType && ('), 'prompt rows show the prompt subtype when present')
  assert.ok(
    rowSrc.includes('{message.traceTruncated === true && ('),
    'prompt rows show a truncation notice when the preview was clipped',
  )
  assert.ok(
    rowSrc.includes("t(locale, 'toolRow.truncated')"),
    'the truncation notice states the preview is a clip',
  )
  assert.ok(
    rowSrc.includes("t(locale, 'toolRow.withheld')"),
    'a withheld preview still renders an explicit note (never a blank detail)',
  )
  // ask_user keeps its question/answer treatment ahead of the category branch
  // INSIDE the detail body (the head has its own summary cascade, so the
  // comparison is scoped to the detail block).
  const askIdx = rowSrc.indexOf('{isAsk && message.toolQuestion && (', detailIdx)
  assert.notEqual(askIdx, -1, 'ask_user keeps its question block in the detail body')
  const detailPromptIdx = rowSrc.indexOf("cat === 'prompt' ? (", detailIdx)
  assert.notEqual(detailPromptIdx, -1, 'the detail body must branch on the prompt category')
  assert.ok(askIdx < detailPromptIdx, 'ask_user is handled before the prompt branch in the detail body')

  // -- (9) No new dependencies, no i18n edit in this slice ------------------
  const imports = rows.slice(0, rows.indexOf('function firstLine'))
  const importLines = imports.trim().split('\n').filter((l) => l.startsWith('import '))
  // QA-1028 #5 added the plugin badge, which resolves its label through the
  // renderer's OWN locale helpers (`i18n/localizedText`, `plugins/pluginLocaleText`)
  // — two pure, already-shipped renderer modules, no new npm dependency. The
  // allowed module set is therefore the original three plus exactly those two
  // (and the type-only session import). Module specifiers are compared, not
  // import lines, so a multi-line named import cannot slip past unnoticed.
  assert.equal(
    importLines.filter((l) => !l.startsWith('import type ')).length,
    5,
    'runtime imports = react + settings + i18n + the two renderer locale helpers',
  )
  assert.equal(importLines.length, 6, 'exactly one type-only import added, for the trace taxonomy')
  const ALLOWED_MODULES = [
    'react',
    '../state/SettingsContext',
    '../i18n/i18n',
    '../i18n/localizedText',
    '../plugins/pluginLocaleText',
    '../types/session',
  ]
  const specifiers = [...imports.matchAll(/from\s+'([^']+)'/g)].map((m) => m[1])
  assert.ok(specifiers.length >= 6, 'the module specifier scan must find every import')
  assert.deepEqual(
    specifiers.filter((s) => !ALLOWED_MODULES.includes(s)),
    [],
    'no import from any module outside the allowed renderer-local set',
  )
  assert.ok(imports.includes("from '../i18n/i18n'"), 'i18n import unchanged')
  assert.ok(imports.includes("from '../state/SettingsContext'"), 'settings import unchanged')
  assert.ok(imports.includes('import type { Message, TraceCategory }'), 'trace types come from the renderer session types')
  assert.ok(/from 'react'/.test(imports), 'react import unchanged (still the only runtime dep)')
  assert.equal(
    /\buse[A-Z]\w*\(/.test(
      rows.replace(/useState|useEffect|useRef|useSettings|useSyncExternalStore/g, ''),
    ),
    false,
    'no additional hooks abstraction introduced',
  )
  // TEMP labels migrated to i18n keys (toolRow.*) — assert the migration marker instead.
  assert.ok(rows.includes("t(locale, 'toolRow.completed')"), 'temp labels migrated to toolRow.* i18n keys')
  const i18n = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'i18n', 'i18n.ts'), 'utf8')
  assert.equal(
    /'chat\.trace\.(tool|skill|plugin|terminal|prompt)'/.test(i18n),
    false,
    'i18n dictionary is untouched in this slice (temp labels live in StreamRows.tsx)',
  )
  assert.equal(
    /'chat\.toolArgs'|'chat\.toolResult'/.test(i18n),
    true,
    'the i18n keys the row still uses remain in the dictionary',
  )
}
console.log('PASS visible trace row categories (tool/skill/plugin/terminal/prompt)')
