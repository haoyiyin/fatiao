// QA11 D1: a follow-up send that lands inside the inproc kickoff window must
// join the live run's native queue, not fall through to the host FIFO. Mixing
// the two queues is what reordered the first follow-up to the end on Windows
// (send M0,M1,M2 → run order M1,M2,M0).
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { shouldKeepWaitingKickoff, kickoffBackoffMs, KICKOFF_DEADLINE_MS } from './agent/kickoffHold.ts'

const src = readFileSync(new URL('./agentIpc.ts', import.meta.url), 'utf8')

// The resident must be re-read INSIDE the hold loop: a follow-up can arrive
// before runPiGoal has created it at all.
assert(src.includes('if (!hasMentions && (getResident(sessionId) || inprocLive)) {'), 'hold covers "no resident yet" during a live inproc run')
assert(src.includes('const resident = getResident(sessionId)\n        if (resident?.session.isStreaming)'), 'resident re-read on every attempt')
assert(src.includes("runRegistry.modeOf(sessionId) === 'agent'"), 'inproc run detected from the registry, not from isStreaming alone')
assert(src.includes('kickoffBackoffMs(residentAttempt)'), 'resident hold uses the shared wall-clock backoff')
assert(src.includes("route: 'resident.native'"), 'native routing is observable in diag')
assert(src.includes("route: 'fifo'"), 'FIFO routing is observable in diag')

// Same policy object the sandbox path uses must keep holding during a live run.
const base = { deadlineMs: KICKOFF_DEADLINE_MS, isRunning: true, lastReason: 'idle' }
assert(shouldKeepWaitingKickoff({ ...base, now: 0, attempt: 0 }), 'idle is retryable while the run is live')
assert(!shouldKeepWaitingKickoff({ ...base, now: KICKOFF_DEADLINE_MS, attempt: 0 }), 'stops at the deadline')
assert(!shouldKeepWaitingKickoff({ ...base, isRunning: false, now: 0, attempt: 0 }), 'stops when the run ends')
assert(kickoffBackoffMs(0) === 250, 'first tick stays 250ms')

console.log('main/agentIpc.residentKickoff.selfcheck: 10 ok, 0 failed')
