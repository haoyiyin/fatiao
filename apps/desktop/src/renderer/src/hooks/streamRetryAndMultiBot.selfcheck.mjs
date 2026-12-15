// streamRetryAndMultiBot.selfcheck.mjs
// Why: mid-stream auto-retry must not stack 2x/3x copies of the aborted
// partial text, reconnect replay must delete non-live seeded keys, and
// multi-bot session ownership must survive create/open/adopt/delete.
// Negative control: reverting any needle below makes its assertion red.
// Run: node --import tsx apps/desktop/src/renderer/src/hooks/streamRetryAndMultiBot.selfcheck.mjs
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import assert from 'node:assert/strict'

const here = dirname(fileURLToPath(import.meta.url))
const bridge = readFileSync(join(here, 'useAgentBridge.ts'), 'utf8')
const ctx = readFileSync(join(here, '../state/SessionContext.tsx'), 'utf8')

let n = 0
const ok = (cond, msg) => { assert.ok(cond, msg); n++ }

// retry_reset frozen contract (string cast, kind not yet in AgentEventKind)
ok(bridge.includes("(event.kind as string) === 'retry_reset'"), 'retry_reset handled via string cast')
ok(bridge.includes('deltaBase = 0'), 'retry_reset resets delta watermark')
ok(bridge.includes("content: '',"), 'retry_reset discards aborted partial bubble text')
ok(bridge.includes('deltaSeqs = undefined'), 'retry_reset clears runtime seq set')
ok(bridge.includes('flushPendingDeltas()'), 'pending coalesced deltas flushed before reset')

// Inverted reconnect replay fixed: deletes non-live keys, not a has() no-op
ok(bridge.includes('if (!liveKeys.has(delKey)) streamMsgRef.current.delete(delKey)'), 'replay deletes non-live delKey')
ok(bridge.includes('if (!liveKeys.has(runKey2)) streamMsgRef.current.delete(runKey2)'), 'replay deletes non-live runKey2')
ok(!bridge.includes('if (!streamMsgRef.current.has(delKey))'), 'inverted has() guard gone')

// Follow-up race: queued send must not bump runGen / clear liveRun
ok(bridge.includes('queued?: boolean'), 'agentRun result typed with queued flag')
ok(bridge.includes('const wasBusy = busy'), 'busy snapshot taken before gen bump')
ok(bridge.includes('if (!wasBusy) runGenRef.current.set(sid, runGen)'), 'queued follow-up does not bump runGen')

// Stop timers cleared on unmount
ok(bridge.includes('for (const timerId of stopTimerRef.current.values()) window.clearTimeout(timerId)'), 'stop timers cleared on unmount')

// Optimistic cancel recorded so snapshots cannot resurrect
ok(bridge.includes('cancelledOptimisticRef'), 'optimistic cancellation recorded')
ok(bridge.includes('cancelledOptimisticRef.current.set(cancelledOptKey(sid, id), hit.text)'), 'cancel records text for forward-remove')

// SessionContext multi-bot ownership
ok(ctx.includes('action.botId ?? state.activeBotId'), 'session/create defaults botId to activeBotId')
ok(ctx.includes("...(action.botId !== undefined ? { botId: action.botId } : {})"), 'session/open backfills botId on existing row')
ok(ctx.includes('botIdFromMainChatId(action.sessionId)'), 'session/open derives bot for new rows')
ok(ctx.includes('existedAtStart && !storeRef.current.sessions.some((s) => s.id === sid)'), 'artifactList self-heal re-checks existence after await')
ok(ctx.includes('_rehydrateIds.current.delete(sid)'), 'rehydrate mark cleared on failure')

// ui/selectArtifact computer-tab deadlock fix
const selArt = ctx.slice(ctx.indexOf("case 'ui/selectArtifact'"), ctx.indexOf("case 'ui/selectArtifact'") + 3000)
ok(selArt.includes('!s.activeComputerTab'), 'selectArtifact guard includes !activeComputerTab')
ok(selArt.includes('activeComputerTab: false'), 'selectArtifact clears activeComputerTab')

// session/create dispatch sites pass activeBotId
ok(bridge.includes('botId: cur.activeBotId'), 'useAgentBridge onSend passes activeBotId')

// R08: brand-new custom-bot session — session/create is dispatched but React has
// not flushed the row yet, so runOne sees existingSession === undefined. It must
// still stamp sessionEnsureDir with the send-time botId, and default rows must
// keep omitting botId (missing = default, #249).
ok(bridge.includes('existingSession?.botId ??'), 'runOne prefers the row botId when present')
ok(bridge.includes('opts?.botId ??'), 'runOne falls back to the send-time botId before the store flushes')
ok(bridge.includes('!existingSession && storeRef.current.activeBotId'), 'runOne activeBotId fallback only when row not yet flushed')
ok(
  bridge.includes('...(effectiveBotId && effectiveBotId !== DEFAULT_BOT_ID ? { botId: effectiveBotId } : {})'),
  'runOne omits botId for default rows and passes it for non-default bots',
)
ok(bridge.includes('const createdBotId ='), 'onSend resolves target botId synchronously before dispatch')
ok(bridge.includes('createdBotId ? { ...opts, botId: createdBotId } : opts'), 'onSend forwards createdBotId into runOne')

console.log(`streamRetryAndMultiBot.selfcheck: ${n} assertions passed`)
