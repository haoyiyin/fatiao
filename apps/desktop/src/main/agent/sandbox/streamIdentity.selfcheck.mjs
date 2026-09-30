// streamIdentity.selfcheck.mjs
//
// Slice D: no cwd scan/poller + no write auto-card binder (Slice D).
//
// Proves workerHost.ts has NO snapshotTopLevel / setInterval poller /
// importSessionCwdFile — it uses createSessionCards write-only binder fed by
// tool_execution_start/end write frames. Turn-identity is covered by the parent
// streamIdentity.selfcheck.mjs (write late-import turn-marker tests).
//
// PLUS (Slice 1A, worker half): built-in tool-call identity. Sections 5-7 prove
// that agentWorker.ts copies pi's own `toolCallId` into `call.toolCallId` on BOTH
// tool_start and tool_end (success AND error), leaves it ABSENT when the producer
// has no id, and keeps two same-name calls with different ids distinct. A pure
// replica of the forwarding logic exercises the behaviour; a static section greps
// agentWorker.ts so the replica can never drift from the real source.
//
// Run:  node apps/desktop/src/main/agent/sandbox/streamIdentity.selfcheck.mjs
// Exit: 0 = pass, 1 = fail.

let failures = 0
function check(cond, label) {
  if (cond) {
    console.log(`  ok  - ${label}`)
  } else {
    failures++
    console.error(`  FAIL- ${label}`)
  }
}

// Behavioral mirror of agentWorker.ts per-session queue lock.
function makeQueueLock() {
  const locks = new Map()
  return async function withQueueLock(sessionId, fn) {
    const prev = locks.get(sessionId) ?? Promise.resolve()
    let release
    const curr = new Promise((resolve) => { release = resolve })
    const queued = prev.then(() => curr)
    locks.set(sessionId, queued)
    try {
      await prev
      return await fn()
    } finally {
      release()
      if (locks.get(sessionId) === queued) locks.delete(sessionId)
    }
  }
}

// ── Static-source helpers (whitespace/newline-tolerant, branch-scoped) ────────
// The real event objects in agentWorker.ts are MULTILINE and carry an adjacent
// `...traceCategoryField(e.toolName)` spread, so single-line regexes rot the
// moment the source is reflowed or a field is added. These helpers slice the
// actual `call: { ... }` object out of a given branch by balanced-brace scanning,
// then assert on that slice. Formatting changes (reflow, new fields, comments,
// trailing commas) therefore cannot silently void a check — while the checks stay
// just as strict about WHICH field is spread and WHERE it is spread.
//
// Returns { body, start, end } with absolute offsets into `src`, or null.
function extractCallObject(src, fromIdx) {
  const key = /call:\s*\{/.exec(src.slice(fromIdx))
  if (!key) return null
  const open = fromIdx + key.index + key[0].length - 1 // index of the '{'
  let depth = 0
  for (let i = open; i < src.length; i++) {
    const ch = src[i]
    if (ch === '{') depth++
    else if (ch === '}') {
      depth--
      if (depth === 0) return { body: src.slice(open + 1, i), start: open + 1, end: i }
    }
  }
  return null
}

// Matches `...builtinToolCallIdField(<expr>)` across newlines and optional
// trailing commas, capturing the argument expression so a check can prove the
// spread reads the pi EVENT field (e.toolCallId) rather than a local variable or
// a synthesized value.
function idSpreadMatches(body) {
  return [...String(body).matchAll(/\.\.\.builtinToolCallIdField\(\s*([A-Za-z0-9_$.]+)\s*,?\s*\)/g)]
}

// ── Behavioral mirror of agentWorker.ts built-in tool forwarding (Slice 1A) ────
// Replicates the worker's per-event branch verbatim:
//   - silent agent-seat + bridged (toolNames) names emit nothing
//   - tool_execution_start  → { kind:'tool_start', call:{ name, args, ...idField } }
//   - tool_execution_end    → { kind:'tool_end',   call:{ name, ...idField }, ok, result, message }
//   - idField = builtinToolCallIdField(e.toolCallId) → {} unless a non-empty string
//   - the event is then stamped with the current turn (emit → workerStampEvent)
function makeBuiltinForwarder() {
  // Mirrors agentWorker.ts: agent-seat names are silent via toolNames.
  const silentBuiltins = new Set(['plugin_ask_question', 'plugin_todo_todo', 'plugin_subagent_agent', 'plugin_subagent_result', 'plugin_subagent_steer'])
  // mirrors agentWorker.ts: toolNames (worker-side bridged tools)
  const toolNames = ['bridged_tool']
  // mirrors agentWorker.ts: builtinToolCallIdField()
  const builtinToolCallIdField = (toolCallId) => {
    const id = typeof toolCallId === 'string' ? toolCallId : ''
    return id ? { toolCallId: id } : {}
  }
  let currentTurn = null
  const events = []
  let toolStartCount = 0
  return {
    setTurn(t) { currentTurn = t },
    onPiEvent(e) {
      // mirrors emit(): the worker stamps turn identity onto EVERY forwarded event
      const stamp = (ev) => (currentTurn ? { ...ev, turnId: ev.turnId ?? currentTurn.turnId, turnSeq: ev.turnSeq ?? currentTurn.turnSeq } : ev)
      if (e.type === 'tool_execution_start') {
        toolStartCount++
        if (!toolNames.includes(e.toolName) && !silentBuiltins.has(e.toolName)) {
          events.push(stamp({
            kind: 'tool_start',
            ts: 0,
            call: { name: e.toolName, args: e.args, ...builtinToolCallIdField(e.toolCallId) },
          }))
        }
      }
      if (e.type === 'tool_execution_end') {
        if (!toolNames.includes(e.toolName) && !silentBuiltins.has(e.toolName)) {
          events.push(stamp({
            kind: 'tool_end',
            ts: 0,
            call: { name: e.toolName, ...builtinToolCallIdField(e.toolCallId) },
            ok: !e.isError,
            result: e.result,
            message: e.isError ? String(e.result) : undefined,
          }))
        }
      }
    },
    events,
    get toolStartCount() { return toolStartCount },
  }
}

async function run() {
  console.log('streamIdentity.selfcheck: sandbox write-only binder + built-in tool_call identity')

  // 1-4) static contract: workerHost.ts is write-only (no scan/poller)
  {
    const fs = await import('node:fs')
    const url = new URL('./workerHost.ts', import.meta.url)
    const src = fs.readFileSync(url, 'utf8')

    check(!/snapshotTopLevel/.test(src), 'workerHost.ts: NO snapshotTopLevel (write-only, no scan)')
    check(!/importSessionCwdFile\(/.test(src), 'workerHost.ts: NO importSessionCwdFile (write-only binder)')
    check(!/setInterval/.test(src), 'workerHost.ts: NO setInterval cwd poller')
    check(!/srcTurn/.test(src), 'workerHost.ts: NO srcTurn poller state')
    check(!/createSessionCards/.test(src), 'workerHost.ts: NO createSessionCards (Slice D)')
    check(!/cards.onFrame/.test(src), 'workerHost.ts: NO cards.onFrame (Slice D)')
    check(!/write-only binder/.test(src), 'workerHost.ts: NO write-only binder comment')
    // finalize: settled guard sync before origFinalize, no cards.flush (binder deleted)
    {
      const finIdx = src.indexOf('const finalize =')
      const finBlock = finIdx > -1 ? src.slice(finIdx, finIdx + 800) : ''
      const finalizeOk =
        /if\s*\(\s*ctx\.settled\s*\)\s*return/.test(finBlock) &&
        finBlock.indexOf('ctx.settled = true') !== -1 &&
        /origFinalize\s*\(/.test(finBlock) &&
        !/cards\.flush/.test(finBlock)
      check(finalizeOk, 'workerHost.ts: finalize guards settled, sets settled synchronously, calls origFinalize, no cards.flush')
      check(/workerPool\.get\(sessionId\)\s*===\s*entry/.test(src), 'workerHost.ts: idleTimer gated by workerPool.get(sessionId) === entry (no stale-entry kill)')
      // Identity-mismatch disposal (e.g. @KB mounts changed) must salvage the
      // native queue first, or Stop-preserved follow-ups vanish with the worker.
      check(
        /if \(pooled\) \{[\s\S]{0,600}await salvageQueue\(pooled\)[\s\S]{0,200}disposeEntry\(sessionId, true, 'identity-change', pooled\)/.test(src),
        'workerHost.ts: identity-mismatch dispose salvages the queue first',
      )
      check(
        /void applySalvagedQueue\(entry\)/.test(src),
        'workerHost.ts: salvaged queue is re-queued on the fresh worker',
      )
    }
  }

  // 5) Slice 1A behavioral: built-in tool_call identity (pure replica of agentWorker)
  {
    const fwd = makeBuiltinForwarder()
    fwd.setTurn({ turnId: 's:r#2', turnSeq: 2 })

    // (A) success: SAME id on start and end
    fwd.onPiEvent({ type: 'tool_execution_start', toolCallId: 'tc_A', toolName: 'read', args: { p: 'a' } })
    fwd.onPiEvent({ type: 'tool_execution_end', toolCallId: 'tc_A', toolName: 'read', result: 'ok-text', isError: false })
    const s1 = fwd.events[0]
    const e1 = fwd.events[1]
    check(s1 && s1.kind === 'tool_start' && s1.call.toolCallId === 'tc_A',
      'builtin tool_start carries pi toolCallId verbatim into call.toolCallId')
    check(e1 && e1.kind === 'tool_end' && e1.ok === true && e1.call.toolCallId === 'tc_A',
      'builtin tool_end (success) carries the SAME toolCallId as its start')

    // (B) error end: id preserved on the error row too
    fwd.onPiEvent({ type: 'tool_execution_end', toolCallId: 'tc_A', toolName: 'read', result: new Error('boom'), isError: true })
    const e1err = fwd.events[2]
    check(e1err && e1err.ok === false && e1err.call.toolCallId === 'tc_A',
      'builtin tool_end (error) still carries the toolCallId')
    check(e1err && typeof e1err.message === 'string' && e1err.message.length > 0,
      'error end keeps its message (unchanged shape, only call identity added)')

    // (C) absent / degenerate id => NO field (never fabricated, never '')
    const absentCases = [
      ['empty string', ''],
      ['undefined', undefined],
      ['null', null],
      ['number', 7],
      ['object', {}],
    ]
    for (const [label, bad] of absentCases) {
      const f = makeBuiltinForwarder()
      f.onPiEvent({ type: 'tool_execution_start', toolCallId: bad, toolName: 'bash', args: {} })
      f.onPiEvent({ type: 'tool_execution_end', toolCallId: bad, toolName: 'bash', result: 'x', isError: false })
      const [a, b] = f.events
      check(a && !('toolCallId' in a.call) && b && !('toolCallId' in b.call),
        `absent id (${label}) stays absent on BOTH start and end — no fabricated id`)
    }

    // (D) two same-name calls with different IDs stay distinct
    const f2 = makeBuiltinForwarder()
    f2.onPiEvent({ type: 'tool_execution_start', toolCallId: 'tc_1', toolName: 'bash', args: { c: 'ls' } })
    f2.onPiEvent({ type: 'tool_execution_start', toolCallId: 'tc_2', toolName: 'bash', args: { c: 'ls' } })
    f2.onPiEvent({ type: 'tool_execution_end', toolCallId: 'tc_1', toolName: 'bash', result: '1', isError: false })
    f2.onPiEvent({ type: 'tool_execution_end', toolCallId: 'tc_2', toolName: 'bash', result: '2', isError: false })
    const ids = f2.events.map((ev) => `${ev.kind}:${ev.call.toolCallId}`)
    check(ids.join(',') === 'tool_start:tc_1,tool_start:tc_2,tool_end:tc_1,tool_end:tc_2',
      'two same-name/args calls with different ids stay distinct (no name+args collapse)')
    // Rows are addressable as (kind, toolCallId): no duplicate pair, and each id
    // has exactly one start + one end — so a renderer can key rows by id alone.
    const pairs = new Map()
    let dupPair = false
    for (const ev of f2.events) {
      const key = `${ev.kind}:${ev.call.toolCallId}`
      if (pairs.has(key)) dupPair = true
      pairs.set(key, ev)
    }
    const idsSeen = new Set(f2.events.map((ev) => ev.call.toolCallId))
    const wellFormed = [...idsSeen].every((id) =>
      pairs.has(`tool_start:${id}`) && pairs.has(`tool_end:${id}`),
    )
    check(!dupPair && idsSeen.size === 2 && wellFormed,
      'id-keyed pairing is unambiguous: exactly one start + one end per toolCallId')
    check(f2.toolStartCount === 2, 'toolStartCount still counts every builtin start (queue/order untouched)')

    // (E) no turn/delta regression: identity carry does not drop turn or delta fields
    check(s1 && s1.turnId === 's:r#2' && s1.turnSeq === 2 && e1 && e1.turnId === 's:r#2' && e1.turnSeq === 2,
      'tool_start/tool_end keep their turn marker after the identity change')
    const f3 = makeBuiltinForwarder()
    f3.onPiEvent({ type: 'tool_execution_start', toolCallId: 'tc_D', toolName: 'read', args: {} })
    check(f3.events[0] && f3.events[0].deltaSeq === undefined,
      'identity carry does not synthesize a deltaSeq (delta stream untouched)')
    const f4 = makeBuiltinForwarder()
    f4.onPiEvent({ type: 'tool_execution_start', toolCallId: 'tc_E', toolName: 'write', args: {} })
    check(f4.events[0] && f4.events[0].turnId === undefined,
      'markerless when no turn has arrived (tool rows fail open, as before)')

    // (F) silent builtins / bridged names are still filtered out (unchanged)
    const f5 = makeBuiltinForwarder()
    f5.onPiEvent({ type: 'tool_execution_start', toolCallId: 'tc_silent', toolName: 'plugin_ask_question', args: {} })
    f5.onPiEvent({ type: 'tool_execution_end', toolCallId: 'tc_silent', toolName: 'plugin_ask_question', result: {}, isError: false })
    f5.onPiEvent({ type: 'tool_execution_start', toolCallId: 'tc_bridge', toolName: 'bridged_tool', args: {} })
    check(f5.events.length === 0,
      'silent + bridged tool names still emit nothing (no double-emit regression)')
  }

  // 6) static contract: real agentWorker.ts matches the replica
  {
    const fs = await import('node:fs')
    const url = new URL('./agentWorker.ts', import.meta.url)
    const src = fs.readFileSync(url, 'utf8')

    const hasHelper = /function builtinToolCallIdField\(toolCallId: unknown\)/.test(src)
    check(hasHelper, 'agentWorker.ts: builtinToolCallIdField() helper exists')

    const guard = /const id = typeof toolCallId === 'string' \? toolCallId : ''/.test(src)
    check(guard, 'agentWorker.ts: helper type-guards the incoming id (non-string → empty)')

    const noFabricate = /return id \? \{ toolCallId: id \} : \{\}/.test(src)
    check(noFabricate, 'agentWorker.ts: empty id yields NO field (never a fabricated id)')

    // helper body must not mint ids
    const helperIdx = src.indexOf('function builtinToolCallIdField')
    const helperBody = helperIdx > -1 ? src.slice(helperIdx, src.indexOf('\n}\n', helperIdx)) : ''
    check(helperIdx > -1 && helperBody.length > 0 && !/randomUUID|uuid|Date\.now|Math\.random/.test(helperBody),
      'agentWorker.ts: helper never synthesizes an id (no randomUUID / counter)')

    // Slice each branch's real `call: { ... }` object out of the source. The
    // objects are multiline and (post-Slice-2A) also spread
    // `...traceCategoryField(e.toolName)`, which is why single-line regexes
    // rotted — extraction is now formatting-independent.
    const idxStartBranch = src.indexOf("if (e.type === 'tool_execution_start')")
    const idxEndBranch = src.indexOf("if (e.type === 'tool_execution_end')")
    const callStart = idxStartBranch > -1 ? extractCallObject(src, idxStartBranch) : null
    const callEnd = idxEndBranch > -1 ? extractCallObject(src, idxEndBranch) : null

    check(idxStartBranch > -1 && idxEndBranch > -1 && callStart && callEnd,
      'agentWorker.ts: tool_execution_start/end each build a call object (source reachable)')

    // tool_start: call carries name + args + the id spread (each exactly once)
    const startSpreadM = idSpreadMatches(callStart && callStart.body)
    check(!!callStart
      && /\bname:\s*e\.toolName\b/.test(callStart.body)
      && /\bargs:\s*e\.args\b/.test(callStart.body)
      && startSpreadM.length === 1,
      'agentWorker.ts: tool_start spreads the id into call')

    // tool_end: call carries name + the id spread, and NO args (end rows are
    // name+identity only — a stray args re-emit would be a payload regression)
    const endSpreadM = idSpreadMatches(callEnd && callEnd.body)
    check(!!callEnd
      && /\bname:\s*e\.toolName\b/.test(callEnd.body)
      && endSpreadM.length === 1
      && !/\bargs\s*:/.test(callEnd.body),
      'agentWorker.ts: tool_end spreads the SAME id into call (start/end cannot drift)')

    // start/end cannot drift: both spreads must be textually identical AND must
    // read the pi event field, never a local/derived/synthesized value.
    const startOk = startSpreadM.length === 1
    const endOk = endSpreadM.length === 1
    const sameSpread = startOk && endOk && startSpreadM[0][0] === endSpreadM[0][0]
    check(sameSpread && startSpreadM[0][1] === 'e.toolCallId',
      'agentWorker.ts: both spreads are the identical builtinToolCallIdField(e.toolCallId) call')

    const idxHelper = src.indexOf('function builtinToolCallIdField')
    const idxStart = startOk ? src.indexOf(startSpreadM[0][0], callStart.start - 1) : -1
    const idxEnd = endOk ? src.indexOf(endSpreadM[0][0], callEnd.start - 1) : -1
    check(idxHelper > -1 && idxStart > idxHelper && idxEnd > idxStart,
      'agentWorker.ts: helper is declared before both use sites (start then end)')

    // both spreads sit inside their own branch: start-spread between the start
    // branch marker and the end branch marker, end-spread after the end marker.
    check(idxStartBranch > -1 && idxStartBranch < idxStart && idxStart < idxEndBranch && idxEndBranch < idxEnd,
      'agentWorker.ts: the two spreads live inside the start/end branches respectively')
  }

  // 7) static contract: bridged (PendingToolBridge) callId flow is unchanged.
  // The bridged tool wrapper lives in workerPiTools.ts (createWorkerToolsExtension);
  // agentWorker.ts only wires it, so the invariant is asserted against the owner.
  {
    const fs = await import('node:fs')
    const src = fs.readFileSync(new URL('./workerPiTools.ts', import.meta.url), 'utf8')

    const bridgedId = /const callId = _toolCallId \|\| randomUUID\(\)/.test(src)
    check(bridgedId, 'workerPiTools.ts: bridged tools still derive callId from _toolCallId')

    const bridgedPass = /requestTool\([\s\S]{0,160}?\bcallId\b/.test(src)
    check(bridgedPass, 'workerPiTools.ts: bridged callId is still passed to bridge.requestTool')

    const bridgedUntouched = !/builtinToolCallIdField\(callId\)/.test(src)
    check(bridgedUntouched, 'workerPiTools.ts: bridged path is NOT routed through the builtin helper')
  }

  // 8) per-session queue-op serialization (slice: promote ordering + worker lock)
  {
    const fs = await import('node:fs')
    const url = new URL('./agentWorker.ts', import.meta.url)
    const src = fs.readFileSync(url, 'utf8')

    // Lock helper exists and is a per-session promise chain with finally-release.
    const hasLock = /withWorkerQueueLock/.test(src)
    check(hasLock, 'agentWorker.ts: per-session queue lock helper exists')
    const lockBody = src.slice(src.indexOf('function withWorkerQueueLock'), src.indexOf('// ─── P2 preload'))
    check(!!lockBody && /finally/.test(lockBody) && /release\(\)/.test(lockBody),
      'agentWorker.ts: queue lock releases in finally (no deadlock on throw)')
    check(!!lockBody && /workerQueueLocks\.get\(sessionId\)/.test(lockBody),
      'agentWorker.ts: queue lock is keyed per session')

    // All five native queue mutations share the lock; steer (single atomic
    // append) intentionally does not.
    for (const op of ['followUp', 'promote', 'clearQueue', 'remove', 'edit']) {
      const branch = src.indexOf(`msg.type === '${op}'`)
      const nextBranch = src.indexOf("msg.type === '", branch + 1)
      const body = src.slice(branch, nextBranch > branch ? nextBranch : src.length)
      const scoped = body.slice(0, body.indexOf('return') >= 0 ? body.length : body.length)
      check(/withWorkerQueueLock\(sessionId/.test(body),
        `agentWorker.ts: '${op}' handler runs under the per-session queue lock`)
      check(!!scoped, `agentWorker.ts: '${op}' branch is scannable (static helper sanity)`)
    }
    const steerBranch = src.slice(src.indexOf("msg.type === 'steer'"), src.indexOf("msg.type === 'followUp'"))
    check(!/withWorkerQueueLock/.test(steerBranch),
      'agentWorker.ts: steer stays lock-free (single atomic native append)')

    // Behavioral mirror: concurrent promotes must FIFO, same session serializes,
    // errors release the lock so later ops still run.
    const withLock = makeQueueLock()
    const order = []
    const mkOp = (name, delay, fail) => async () => {
      order.push(`enter:${name}`)
      await new Promise((r) => setTimeout(r, delay))
      if (fail) throw new Error(name)
      order.push(`exit:${name}`)
      return name
    }
    const p1 = withLock('s1', mkOp('a', 30, false))
    const p2 = withLock('s1', mkOp('b', 5, false))
    const p3 = withLock('s1', mkOp('c', 1, false))
    const pOther = withLock('s2', mkOp('other', 1, false))
    const pErr = withLock('s1', mkOp('err', 1, true)).catch(() => 'caught')
    const pAfterErr = withLock('s1', mkOp('after-err', 1, false))
    await Promise.all([p1, p2, p3, pOther, pErr, pAfterErr])
    // s1 chain is strict FIFO: each op fully exits before the next enters.
    const idxOf = (n) => order.indexOf(n)
    check(idxOf('enter:a') < idxOf('exit:a') && idxOf('exit:a') < idxOf('enter:b') && idxOf('enter:b') < idxOf('exit:b') && idxOf('exit:b') < idxOf('enter:c') && idxOf('enter:c') < idxOf('exit:c'),
      'queue lock mirror: strict FIFO entry/exit on one session (no interleaving)')
    // Same-session error op releases the chain; the next s1 op still runs.
    check(idxOf('enter:err') > idxOf('exit:c') && idxOf('enter:after-err') > idxOf('enter:err'),
      'queue lock mirror: error releases lock, later same-session op still runs')
    // s2 is independent: its exit can land while s1's first op still holds.
    check(idxOf('enter:other') >= 0 && idxOf('exit:other') >= 0,
      'queue lock mirror: other session runs to completion (not blocked)')
  }

  console.log(failures === 0
    ? '\nPASS: sandbox write-only binder + built-in tool_call identity + queue-op serialization are source-time safe.'
    : `\nFAIL: ${failures} invariant(s) broken.`)
  process.exit(failures === 0 ? 0 : 1)
}

run().catch((err) => {
  console.error('selfcheck crashed:', err)
  process.exit(1)
})
