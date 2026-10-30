#!/usr/bin/env node
/**
 * Selfcheck — issue #202 wave 2 (lane D): the RUN-LESS idle gauge must survive
 * the whole host→renderer transport.
 *   node --import tsx apps/desktop/src/main/agent/idleGaugeTransport.selfcheck.mjs
 *
 * Rung 1 pre-compacts while the session is IDLE, so the pass has no run to
 * attribute its gauge refresh to and emits `{ runId: '', kind: 'context_usage' }`.
 * Three independent gates used to drop exactly that event:
 *
 *   1. `agentIpc.ts` `pushEvent` — `runRegistry.pushEvent` keys strictly by the
 *      live handle's runId, so `''` never matched and the event never reached
 *      `win.webContents.send('agent:log', …)`.
 *   2. `useAgentBridge.ts` — an empty-runId early return discarded everything
 *      except `queue_update` / `user_message`.
 *   3. `sandbox/workerHost.ts` — a worker `{type:'event'}` frame was only handled
 *      BELOW `if (!c || c.settled) return` and rewritten to `c.runId`, so a
 *      post-settle frame (the only kind an idle pass can produce) was dropped.
 *
 * Method — every assertion runs on COMMENT-STRIPPED source. Without stripping,
 * the comments that explain this carve-out would satisfy the very regexes that
 * are supposed to prove the code exists. Each assertion has at least one NEG
 * twin: mutate a COPY of the stripped source and prove the predicate rejects it.
 * A predicate that cannot go red is not a test.
 */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const HERE = dirname(fileURLToPath(import.meta.url))
/** agentIpc.ts lives one level up in `main/`, the renderer bridge two levels up. */
const readMain = (rel) => readFileSync(join(HERE, '..', '..', rel), 'utf8')
const readHere = (rel) => readFileSync(join(HERE, rel), 'utf8')

const rawIpc = readFileSync(join(HERE, '..', 'agentIpc.ts'), 'utf8')
const rawBridge = readMain('renderer/src/hooks/useAgentBridge.ts')
const rawHost = readHere('sandbox/workerHost.ts')

/**
 * Remove `//` and block comments, preserving everything else verbatim. String /
 * template bodies are copied through unchanged, so a comment marker inside a
 * literal can never be mistaken for a comment and vice versa.
 */
function stripComments(src) {
  let out = ''
  let i = 0
  const n = src.length
  while (i < n) {
    const ch = src[i]
    const next = src[i + 1]
    if (ch === '/' && next === '/') {
      while (i < n && src[i] !== '\n') i++
      continue
    }
    if (ch === '/' && next === '*') {
      i += 2
      while (i < n && !(src[i] === '*' && src[i + 1] === '/')) i++
      i += 2
      continue
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      const quote = ch
      out += ch
      i++
      while (i < n) {
        const c = src[i]
        out += c
        if (c === '\\') {
          out += src[i + 1] ?? ''
          i += 2
          continue
        }
        i++
        if (c === quote) break
      }
      continue
    }
    out += ch
    i++
  }
  return out
}

const ipc = stripComments(rawIpc)
const bridge = stripComments(rawBridge)
const host = stripComments(rawHost)

/** Assert the comments really are gone (a two-line probe from each file). */
for (const [label, src] of [
  ['agentIpc.ts', ipc],
  ['useAgentBridge.ts', bridge],
  ['workerHost.ts', host],
]) {
  if (/\/\//.test(src.split('\n').filter((l) => !/https?:\/\//.test(l)).join('\n'))) {
    // A surviving `//` could be a line comment; only flag it when it is not
    // inside a string literal we preserved (those all carry a scheme above).
    const suspicious = src.split('\n').find((l) => /\/\//.test(l) && !/https?:\/\//.test(l) && !/'/.test(l) && !/`/.test(l) && !/"/.test(l))
    if (suspicious) {
      console.error(`stripComments left a comment behind in ${label}: ${suspicious.trim()}`)
      process.exit(1)
    }
  }
}

let checks = 0
let failed = 0
function check(name, fn) {
  checks++
  try {
    fn()
    console.log(`ok   ${name}`)
  } catch (e) {
    failed++
    console.error(`FAIL ${name}: ${e.message}`)
  }
}
function assert(cond, message) {
  if (!cond) throw new Error(message)
}
function count(haystack, needle) {
  let n = 0
  let at = haystack.indexOf(needle)
  while (at !== -1) {
    n++
    at = haystack.indexOf(needle, at + needle.length)
  }
  return n
}

// ───────────────────────────────────────────────────────────────────────────
// (1) agentIpc.ts — the run-less context_usage carve-out, BEFORE the registry
// ───────────────────────────────────────────────────────────────────────────
const IPC_GUARD = "if (event.runId === '' && event.kind === 'context_usage')"
const IPC_SEND = "win?.webContents.send('agent:log', event)"

/**
 * Predicate: inside `pushEvent`, exactly one run-less context_usage guard that
 * writes the event straight to `agent:log` and returns, positioned BEFORE the
 * `runRegistry.pushEvent(` call in the SAME function body.
 */
function ipcCarveOutPredicate(src) {
  if (count(src, IPC_GUARD) !== 1) return false
  const guardAt = src.indexOf(IPC_GUARD)
  // Scope to the pushEvent function body: from its declaration to the next
  // top-level function declaration we care about (`const emit = `).
  const fnAt = src.indexOf('const pushEvent = (event: AgentEvent) => {')
  if (fnAt === -1 || guardAt < fnAt) return false
  const body = src.slice(fnAt)
  const registryAt = body.indexOf('runRegistry.pushEvent(')
  if (registryAt === -1) return false
  // The guard must precede the registry gate …
  if (!(guardAt - fnAt < registryAt)) return false
  // … and its block must contain the renderer send followed by a `return`.
  const block = body.slice(guardAt - fnAt, registryAt)
  if (!block.includes(IPC_SEND)) return false
  if (!/\breturn\b/.test(block.slice(block.indexOf(IPC_SEND)))) return false
  return true
}

check('1a agentIpc pushEvent writes a run-less context_usage straight to agent:log', () => {
  assert(
    ipcCarveOutPredicate(ipc),
    'agentIpc.ts pushEvent lost the run-less context_usage carve-out (or it sits after runRegistry.pushEvent)',
  )
})
check('1b NEG — deleting the carve-out is rejected', () => {
  const guardStart = ipc.indexOf(IPC_GUARD)
  assert(guardStart !== -1, 'mutation precondition: guard not found')
  const guardEnd = ipc.indexOf('}', guardStart) + 1
  const mutated = ipc.slice(0, guardStart) + ipc.slice(guardEnd)
  assert(mutated !== ipc, 'mutation did not apply')
  assert(!ipcCarveOutPredicate(mutated), 'predicate accepted a pushEvent with the carve-out deleted')
})
check('1c NEG — a carve-out placed AFTER runRegistry.pushEvent is rejected (order matters)', () => {
  const guardStart = ipc.indexOf(IPC_GUARD)
  const guardEnd = ipc.indexOf('}', guardStart) + 1
  const guardText = ipc.slice(guardStart, guardEnd)
  const withoutGuard = ipc.slice(0, guardStart) + ipc.slice(guardEnd)
  // Re-insert the same guard immediately after the registry call.
  const registryAt = withoutGuard.indexOf('runRegistry.pushEvent(')
  const lineEnd = withoutGuard.indexOf('\n', registryAt)
  const mutated = `${withoutGuard.slice(0, lineEnd)}\n      ${guardText}${withoutGuard.slice(lineEnd)}`
  assert(mutated !== withoutGuard, 'mutation did not apply')
  assert(!ipcCarveOutPredicate(mutated), 'predicate accepted a carve-out placed after the registry gate')
})
check('1d NEG — a carve-out that never writes agent:log is rejected', () => {
  const mutated = ipc.replace(IPC_SEND, '/* no send */')
  assert(mutated !== ipc, 'mutation did not apply (send shape drifted)')
  assert(!ipcCarveOutPredicate(mutated), 'predicate accepted a carve-out with no renderer send')
})

// ───────────────────────────────────────────────────────────────────────────
// (2) agentIpc.ts — the carve-out matches context_usage ONLY, not another kind
// ───────────────────────────────────────────────────────────────────────────
check('2 agentIpc carve-out keys on context_usage (mutating the kind rejects)', () => {
  assert(ipcCarveOutPredicate(ipc), 'base source does not satisfy the predicate')
  // a) Swapping the guarded kind for queue_update must break the predicate: the
  //    carve-out is then not about context_usage at all.
  const asQueue = ipc.replace(IPC_GUARD, "if (event.runId === '' && event.kind === 'queue_update')")
  assert(asQueue !== ipc, 'mutation did not apply (guard shape drifted)')
  assert(
    !ipcCarveOutPredicate(asQueue),
    'predicate accepted a carve-out that gates on queue_update instead of context_usage',
  )
  // b) Dropping the empty-runId half must break it too — otherwise the carve-out
  //    would hijack every run's context_usage and skip the ring buffer.
  const noRunId = ipc.replace(IPC_GUARD, "if (event.kind === 'context_usage')")
  assert(noRunId !== ipc, 'mutation did not apply (guard shape drifted)')
  assert(!ipcCarveOutPredicate(noRunId), 'predicate accepted a carve-out that ignores the empty runId')
  // c) The carve-out must NOT run the plugin bus mirrors: nothing between the
  //    guard and its `return` may emit on the bus.
  const guardAt = ipc.indexOf(IPC_GUARD)
  const body = ipc.slice(guardAt)
  const block = body.slice(0, body.indexOf('}') + 1)
  assert(!block.includes('pluginEvents.emit'), 'the run-less context_usage carve-out runs the plugin bus mirrors')
  assert(block.includes('return'), 'the run-less context_usage carve-out does not return early')
})

// ───────────────────────────────────────────────────────────────────────────
// (3) useAgentBridge.ts — the empty-runId guard admits all three kinds
// ───────────────────────────────────────────────────────────────────────────
/**
 * Predicate: the empty-runId early return whitelists queue_update, user_message
 * AND context_usage. Matched over stripped source, so only code counts.
 */
function bridgeGuardPredicate(src) {
  const at = src.indexOf('if (\n        !event.runId')
  // The condition may be re-wrapped; accept any whitespace by normalising.
  const normalised = src.replace(/\s+/g, ' ')
  const guardRe =
    /if \( !event\.runId && event\.kind !== 'queue_update' && event\.kind !== 'user_message' && event\.kind !== 'context_usage' \) \{? ?return/
  if (!guardRe.test(normalised)) return false
  // It must be a guard, not a whitelist: all three `!==` comparisons present.
  const kinds = ["'queue_update'", "'user_message'", "'context_usage'"].filter((k) =>
    normalised.slice(normalised.indexOf('!event.runId'), normalised.indexOf('!event.runId') + 320).includes(k),
  )
  return kinds.length === 3 && (at !== -1 || normalised.includes('!event.runId'))
}
check('3a useAgentBridge empty-runId guard admits queue_update, user_message and context_usage', () => {
  assert(
    bridgeGuardPredicate(bridge),
    'useAgentBridge.ts empty-runId guard does not admit context_usage (run-less idle gauge still discarded)',
  )
})
check('3b NEG — removing context_usage from the guard is rejected', () => {
  const mutated = bridge.replace(" &&\n        event.kind !== 'context_usage'", '')
  assert(mutated !== bridge, 'mutation did not apply (guard shape drifted)')
  assert(!bridgeGuardPredicate(mutated), 'predicate accepted a guard that drops run-less context_usage')
})
check('3c NEG — removing user_message from the guard is rejected (all three required)', () => {
  const mutated = bridge.replace(" &&\n        event.kind !== 'user_message'", '')
  assert(mutated !== bridge, 'mutation did not apply (guard shape drifted)')
  assert(!bridgeGuardPredicate(mutated), 'predicate accepted a guard that lost user_message')
})
check('3d NEG — removing the empty-runId test entirely is rejected', () => {
  const mutated = bridge.replace('!event.runId &&', 'event.runId &&')
  assert(mutated !== bridge, 'mutation did not apply (guard shape drifted)')
  assert(!bridgeGuardPredicate(mutated), 'predicate accepted a guard with the empty-runId test inverted')
})

// ───────────────────────────────────────────────────────────────────────────
// (4) useAgentBridge.ts — the superseded-run guard for context_usage survives
// ───────────────────────────────────────────────────────────────────────────
/**
 * Predicate: the context_usage branch still drops a superseded-run snapshot
 * (`if (live && event.runId !== live) return`) before dispatching. The carve-out
 * in (3) must have widened the entry guard, never replaced this rule.
 */
function bridgeSupersededPredicate(src) {
  const branchAt = src.indexOf("if (event.kind === 'context_usage' && event.contextUsage) {")
  if (branchAt === -1) return false
  const branch = src.slice(branchAt, branchAt + 400)
  const guardAt = branch.indexOf('if (live && event.runId !== live) return')
  if (guardAt === -1) return false
  const dispatchAt = branch.indexOf("type: 'session/setContextUsage'")
  if (dispatchAt === -1) return false
  // Superseded-run guard must run BEFORE the dispatch.
  return guardAt < dispatchAt
}
/** Locate the context_usage branch and return [start, end] in `src`. */
function bridgeBranchRange(src) {
  const start = src.indexOf("if (event.kind === 'context_usage' && event.contextUsage) {")
  if (start === -1) return null
  const end = src.indexOf('\n      }\n', start)
  return end === -1 ? null : [start, end + '\n      }\n'.length]
}
check('4a useAgentBridge still drops a superseded-run context_usage before dispatch', () => {
  assert(
    bridgeSupersededPredicate(bridge),
    'useAgentBridge.ts context_usage branch lost the `live && event.runId !== live` superseded-run guard',
  )
})
check('4b NEG — deleting the superseded-run guard is rejected', () => {
  const range = bridgeBranchRange(bridge)
  assert(range !== null, 'mutation precondition: context_usage branch not found')
  const branch = bridge.slice(range[0], range[1])
  const mutatedBranch = branch.replace('if (live && event.runId !== live) return', 'if (false) return')
  assert(mutatedBranch !== branch, 'mutation did not apply (guard shape drifted)')
  const mutated = bridge.slice(0, range[0]) + mutatedBranch + bridge.slice(range[1])
  assert(!bridgeSupersededPredicate(mutated), 'predicate accepted a context_usage branch with no superseded-run guard')
})
check('4c NEG — a guard placed AFTER the dispatch is rejected (order matters)', () => {
  const range = bridgeBranchRange(bridge)
  assert(range !== null, 'mutation precondition: context_usage branch not found')
  const branch = bridge.slice(range[0], range[1])
  const guard = 'if (live && event.runId !== live) return'
  const withoutGuard = branch.replace(guard, '/* moved */')
  assert(withoutGuard !== branch, 'mutation did not apply (guard shape drifted)')
  const dispatchAt = withoutGuard.indexOf("type: 'session/setContextUsage'")
  assert(dispatchAt !== -1, 'mutation precondition: dispatch not found')
  const insertAt = withoutGuard.indexOf('})', dispatchAt) + 2
  const moved = `${withoutGuard.slice(0, insertAt)}\n        ${guard}${withoutGuard.slice(insertAt)}`
  const mutated = bridge.slice(0, range[0]) + moved + bridge.slice(range[1])
  assert(!bridgeSupersededPredicate(mutated), 'predicate accepted a superseded-run guard placed after the dispatch')
})

// ───────────────────────────────────────────────────────────────────────────
// (5) workerHost.ts — the post-settle carve-out sits ABOVE the run guard
// ───────────────────────────────────────────────────────────────────────────
const HOST_GUARD = "if (msg.type === 'event' && msg.event?.kind === 'context_usage' && msg.event.runId === '')"
const HOST_RUN_GUARD = 'if (!c || c.settled) return'

/**
 * Predicate: exactly one run-less context_usage frame carve-out, positioned
 * ABOVE the `if (!c || c.settled) return` run guard (so a post-settle frame is
 * still handled), matching the SAME kind of shape the queueUpdate/userMessage
 * carve-out uses.
 */
function hostCarveOutPredicate(src) {
  if (count(src, HOST_GUARD) !== 1) return false
  const carveAt = src.indexOf(HOST_GUARD)
  const runGuardAt = src.indexOf(HOST_RUN_GUARD)
  if (runGuardAt === -1) return false
  // Above the run guard — this is the whole point (a post-settle frame).
  if (!(carveAt < runGuardAt)) return false
  // It must be near the other session-scoped frames, not buried in the run body.
  const queueAt = src.indexOf("if (msg.type === 'queueUpdate' || msg.type === 'userMessage') {")
  if (queueAt === -1 || !(carveAt > queueAt)) return false
  return true
}
check('5a workerHost handles a run-less context_usage frame ABOVE the settled-run guard', () => {
  assert(
    hostCarveOutPredicate(host),
    'workerHost.ts lost the run-less context_usage carve-out above `if (!c || c.settled) return`',
  )
})
check('5b NEG — moving the carve-out below the settled-run guard is rejected', () => {
  const carveStart = host.indexOf(HOST_GUARD)
  const carveEnd = host.indexOf('\n    }\n', carveStart) + '\n    }\n'.length
  const carveText = host.slice(carveStart, carveEnd)
  const withoutCarve = host.slice(0, carveStart) + host.slice(carveEnd)
  const runGuardAt = withoutCarve.indexOf(HOST_RUN_GUARD)
  const afterGuard = withoutCarve.replace(HOST_RUN_GUARD, `${HOST_RUN_GUARD}\n\n    ${carveText}`)
  assert(afterGuard !== withoutCarve, 'mutation did not apply (run guard shape drifted)')
  assert(
    !hostCarveOutPredicate(afterGuard),
    'predicate accepted a carve-out placed below the settled-run guard (a post-settle frame would be dropped)',
  )
  assert(runGuardAt !== -1, 'mutation precondition: run guard missing')
})
check('5c NEG — deleting the carve-out is rejected', () => {
  const carveStart = host.indexOf(HOST_GUARD)
  const carveEnd = host.indexOf('\n    }\n', carveStart) + '\n    }\n'.length
  const mutated = host.slice(0, carveStart) + host.slice(carveEnd)
  assert(mutated !== host, 'mutation did not apply')
  assert(!hostCarveOutPredicate(mutated), 'predicate accepted a host with no run-less context_usage carve-out')
})

// ───────────────────────────────────────────────────────────────────────────
// (6) workerHost.ts — the carve-out PRESERVES runId '' and uses sandboxEventSink
// ───────────────────────────────────────────────────────────────────────────
/**
 * Predicate: the carve-out block keeps `runId: ''` (never rewrites to `c.runId`),
 * routes through `sandboxEventSink`, and keeps the missing-sink diag row. It must
 * NOT contain `c.runId`, must return rather than fall through, and must not sit
 * after the run-guarded event branch.
 */
function hostPreservePredicate(src) {
  const carveAt = src.indexOf(HOST_GUARD)
  if (carveAt === -1) return false
  // The block runs to the end of its `if` (first line-start closing brace).
  const tail = src.slice(carveAt)
  const closeAt = tail.search(/\n    \}\n/)
  if (closeAt === -1) return false
  const carve = tail.slice(0, closeAt)
  // runId stays '' in the constructed event.
  if (!carve.includes("runId: ''")) return false
  // never rewritten to the handle's runId
  if (carve.includes('c.runId')) return false
  // goes through the SAME sink as the queueUpdate/userMessage carve-out
  if (!carve.includes('sandboxEventSink(event)')) return false
  // …and keeps the diag rows on the missing-sink branch
  if (!carve.includes("phase: 'sandbox.sinkMissing'")) return false
  if (!carve.includes("phase: 'sandbox.sinkEvent'")) return false
  // it must return, not fall through into the run-guarded branch below
  const sinkAt = carve.indexOf('sandboxEventSink(event)')
  if (!/\breturn\b/.test(carve.slice(sinkAt))) return false
  return true
}
check('6a workerHost carve-out preserves runId \'\' and routes through sandboxEventSink', () => {
  assert(
    hostPreservePredicate(host),
    'workerHost.ts carve-out does not preserve runId \'\' through sandboxEventSink (with its diag rows)',
  )
})
check('6b NEG — rewriting the frame to c.runId is rejected', () => {
  const mutated = host.replace("{ ...msg.event, sessionId: entry.sessionId, runId: '' }", '{ ...msg.event, sessionId: entry.sessionId, runId: c.runId }')
  assert(mutated !== host, 'mutation did not apply (event construction shape drifted)')
  assert(!hostPreservePredicate(mutated), 'predicate accepted a carve-out that rewrites runId to the handle runId')
})
check('6c NEG — bypassing sandboxEventSink is rejected', () => {
  // Mutate the occurrence INSIDE the carve-out, not the identical call in the
  // queueUpdate/userMessage branch above it.
  const carveAt = host.indexOf(HOST_GUARD)
  assert(carveAt !== -1, 'mutation precondition: carve-out not found')
  const sinkAt = host.indexOf('sandboxEventSink(event)', carveAt)
  assert(sinkAt !== -1, 'mutation precondition: sink call not found in the carve-out')
  const mutated = host.slice(0, sinkAt) + '/* dropped */' + host.slice(sinkAt + 'sandboxEventSink(event)'.length)
  assert(!hostPreservePredicate(mutated), 'predicate accepted a carve-out that never calls sandboxEventSink')
})
check('6d NEG — dropping the missing-sink diag row is rejected', () => {
  const mutated = host.replace(
    "appendDiag(entry.dr, { phase: 'sandbox.sinkMissing', kind: 'context_usage', sessionId: entry.sessionId })",
    '/* no diag */',
  )
  assert(mutated !== host, 'mutation did not apply (sinkMissing diag shape drifted)')
  assert(!hostPreservePredicate(mutated), 'predicate accepted a carve-out with no missing-sink diag row')
})

// ───────────────────────────────────────────────────────────────────────────
// cross-file: the run-guarded event branch still rewrites to c.runId
// ───────────────────────────────────────────────────────────────────────────
check('7 the ordinary run-guarded event branch is untouched (still stamps c.runId)', () => {
  assert(
    host.includes('const e = { ...msg.event, sessionId: c.sessionId, runId: c.runId } as AgentEvent'),
    'workerHost.ts ordinary event branch lost its c.runId stamping (the carve-out must be narrow)',
  )
})

// ───────────────────────────────────────────────────────────────────────────
console.log(`\n${checks - failed}/${checks} passed`)
if (failed > 0) process.exit(1)
