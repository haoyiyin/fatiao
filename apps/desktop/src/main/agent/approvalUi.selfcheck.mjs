#!/usr/bin/env node
/**
 * approvalUi selfcheck — plain node (tsx), no Electron runtime.
 *
 * Why this gate exists: the blocking approval card is a consent boundary.
 * Secrets must be redacted before display, choices must be allowlist-only,
 * server-side one-shot rules must downgrade irreversible grants, and every
 * pending request must resolve (never hang/leak) on answer, timeout, abort, or
 * run-context teardown.
 *
 * Run: node --import tsx apps/desktop/src/main/agent/approvalUi.selfcheck.mjs
 */
import assert from 'node:assert/strict'

const {
  redactApprovalDisplay,
  canonicalApprovalChoice,
  setApprovalWindowGetter,
  setApprovalPromptHandlerForTest,
  beginApprovalRunContext,
  endApprovalRunContext,
  hasApprovalRunContext,
  pendingApprovalCount,
  requestUserApproval,
  respondToApproval,
  __resetApprovalUiForTest,
} = await import('./approvalUi.ts')

let checks = 0
function check(name, fn) {
  try {
    fn()
    checks++
    console.log(`  ok  ${name}`)
  } catch (err) {
    console.log(`  FAIL ${name} — ${err?.message ?? err}`)
    process.exitCode = 1
  }
}
async function checkAsync(name, fn) {
  try {
    await fn()
    checks++
    console.log(`  ok  ${name}`)
  } catch (err) {
    console.log(`  FAIL ${name} — ${err?.message ?? err}`)
    process.exitCode = 1
  }
}
const tick = () => new Promise((r) => setTimeout(r, 0))

// ── redaction ───────────────────────────────────────────────────────────────
check('redacts Bearer/Basic auth', () => {
  const out = redactApprovalDisplay('curl -H "Authorization: Bearer abcdef123456" -H "Basic dXNlcjpwYXNz"')
  assert.ok(!out.includes('abcdef123456'))
  assert.ok(!out.includes('dXNlcjpwYXNz'))
  assert.ok(out.includes('[REDACTED]'))
})
check('redacts common token prefixes', () => {
  const out = redactApprovalDisplay(
    'keys: sk-abcdefghijklmnop ghp_ABCDEFGHIJKLMNOPQRST AKIAABCDEFGHIJKLMNOP xoxb-123-abc eyJabcdefghij.abcdefghij.abcdefghij',
  )
  assert.ok(!out.includes('sk-abcdefghijklmnop'))
  assert.ok(!out.includes('ghp_ABCDEFGHIJKLMNOPQRST'))
  assert.ok(!out.includes('AKIAABCDEFGHIJKLMNOP'))
  assert.ok(!out.includes('xoxb-123-abc'))
  assert.ok(!out.includes('eyJabcdefghij.abcdefghij.abcdefghij'))
})
check('redacts key=value secrets', () => {
  const out = redactApprovalDisplay('password=hunter2 token=tok123 secret: shh api_key=abc apikey=xyz passwd=pp')
  for (const secret of ['hunter2', 'tok123', 'shh', 'abc', 'xyz', 'pp']) {
    assert.ok(!out.includes(secret), `leaked ${secret}: ${out}`)
  }
})
check('redacts URL embedded credentials', () => {
  const out = redactApprovalDisplay('https://user:superpass@example.com/path')
  assert.equal(out, 'https://***@example.com/path')
})
check('redacts PEM private key blocks', () => {
  const out = redactApprovalDisplay('before\n-----BEGIN RSA PRIVATE KEY-----\nSECRETLINE\n-----END RSA PRIVATE KEY-----\nafter')
  assert.ok(!out.includes('SECRETLINE'))
  assert.ok(out.includes('[REDACTED]'))
})
check('caps display length to maxChars', () => {
  const out = redactApprovalDisplay('x'.repeat(500), 100)
  assert.equal(out.length, 100)
})

// ── canonicalApprovalChoice ─────────────────────────────────────────────────
check('canonicalApprovalChoice accepts allowlist and aliases', () => {
  assert.equal(canonicalApprovalChoice(' once '), 'once')
  assert.equal(canonicalApprovalChoice('SESSION'), 'session')
  assert.equal(canonicalApprovalChoice('always'), 'always')
  assert.equal(canonicalApprovalChoice('deny'), 'deny')
  assert.equal(canonicalApprovalChoice('approve'), 'once')
  assert.equal(canonicalApprovalChoice('approved'), 'once')
  assert.equal(canonicalApprovalChoice('allow'), 'once')
})
check('canonicalApprovalChoice rejects garbage and non-strings', () => {
  for (const raw of ['', 'yes', 'true', 'alwayss', null, undefined, 1, {}, ['once']]) {
    assert.equal(canonicalApprovalChoice(raw), '', JSON.stringify(raw))
  }
})

// ── full blocking lifecycle: once / session / always / deny ─────────────────
function setupContext(sessionId = 's1', runId = 'r1') {
  const events = []
  beginApprovalRunContext(sessionId, runId, (e) => events.push(e))
  return events
}
const baseInput = {
  sessionId: 's1',
  toolName: 'bash',
  title: 'Run command',
  command: 'rm -rf build',
  description: 'delete build dir',
  allowSession: true,
  allowPermanent: true,
}

for (const [choice, expectedOutcome, approved] of [
  ['once', 'approved_once', true],
  ['session', 'approved_session', true],
  ['always', 'approved_always', true],
  ['deny', 'denied', false],
]) {
  await checkAsync(`lifecycle ${choice} stays pending until respond, emits both events`, async () => {
    __resetApprovalUiForTest()
    const events = setupContext()
    const promise = requestUserApproval(baseInput)
    await tick()
    assert.equal(pendingApprovalCount('s1'), 1)
    const reqEvent = events.find((e) => e.kind === 'approval_request')
    assert.ok(reqEvent?.approvalRequest?.requestId)
    assert.equal(reqEvent.approvalRequest.command, 'rm -rf build')
    assert.equal(events.filter((e) => e.kind === 'approval_resolved').length, 0)
    const reqId = reqEvent.requestId
    const resp = respondToApproval({ requestId: reqId, choice, reason: ' because ' })
    assert.equal(resp.ok, true)
    assert.equal(resp.sessionId, 's1')
    const result = await promise
    assert.equal(result.approved, approved)
    assert.equal(result.outcome, expectedOutcome)
    assert.equal(result.requestId, reqId)
    if (choice === 'deny') assert.equal(result.reason, 'because')
    assert.equal(pendingApprovalCount(), 0)
    const resolved = events.filter((e) => e.kind === 'approval_resolved')
    assert.equal(resolved.length, 1)
    assert.equal(resolved[0].approvalResolved.outcome, expectedOutcome)
  })
}

await checkAsync('invalid choice does not resolve and leaves request pending', async () => {
  __resetApprovalUiForTest()
  const events = setupContext()
  const promise = requestUserApproval(baseInput)
  await tick()
  const reqId = events.find((e) => e.kind === 'approval_request').requestId
  const bad = respondToApproval({ requestId: reqId, choice: 'yolo' })
  assert.equal(bad.ok, false)
  assert.equal(pendingApprovalCount('s1'), 1)
  assert.equal(respondToApproval({ requestId: 'missing', choice: 'once' }).ok, false)
  respondToApproval({ requestId: reqId, choice: 'once' })
  await promise
})

// ── server-side oneShot downgrade ───────────────────────────────────────────
await checkAsync('allowPermanent:false downgrades always/session to once', async () => {
  __resetApprovalUiForTest()
  const events = setupContext()
  for (const choice of ['always', 'session']) {
    const p = requestUserApproval({ ...baseInput, allowSession: false, allowPermanent: false })
    await tick()
    const reqId = events.filter((e) => e.kind === 'approval_request').at(-1).requestId
    respondToApproval({ requestId: reqId, choice })
    const res = await p
    assert.equal(res.outcome, 'approved_once')
    assert.equal(res.choice, 'once')
  }
})
await checkAsync('allowSession:true/allowPermanent:false: session allowed, always downgraded', async () => {
  __resetApprovalUiForTest()
  const events = setupContext()
  const p1 = requestUserApproval({ ...baseInput, allowSession: true, allowPermanent: false })
  await tick()
  const id1 = events.filter((e) => e.kind === 'approval_request').at(-1).requestId
  respondToApproval({ requestId: id1, choice: 'session' })
  assert.equal((await p1).outcome, 'approved_session')
  const p2 = requestUserApproval({ ...baseInput, allowSession: true, allowPermanent: false })
  await tick()
  const id2 = events.filter((e) => e.kind === 'approval_request').at(-1).requestId
  respondToApproval({ requestId: id2, choice: 'always' })
  assert.equal((await p2).outcome, 'approved_once')
})

// ── timeout fail-closed ─────────────────────────────────────────────────────
await checkAsync('timeout resolves fail-closed with outcome timeout', async () => {
  __resetApprovalUiForTest()
  const events = setupContext()
  const p = requestUserApproval({ ...baseInput, timeoutMs: 20 })
  // Timers are unref'd so they never block Node exit; keep the loop alive here.
  await new Promise((r) => setTimeout(r, 60))
  const res = await p
  assert.equal(res.approved, false)
  assert.equal(res.outcome, 'timeout')
  assert.equal(pendingApprovalCount(), 0)
  const resolved = events.filter((e) => e.kind === 'approval_resolved')
  assert.equal(resolved.length, 1)
  assert.equal(resolved[0].approvalResolved.outcome, 'timeout')
})

// ── endApprovalRunContext cancellation ──────────────────────────────────────
await checkAsync('endApprovalRunContext cancels pending approvals and emits resolved', async () => {
  __resetApprovalUiForTest()
  const events = setupContext()
  const p = requestUserApproval(baseInput)
  await tick()
  assert.equal(pendingApprovalCount('s1'), 1)
  endApprovalRunContext('s1')
  const res = await p
  assert.equal(res.approved, false)
  assert.equal(res.outcome, 'cancelled')
  assert.equal(pendingApprovalCount(), 0)
  assert.equal(hasApprovalRunContext('s1'), false)
  const resolved = events.filter((e) => e.kind === 'approval_resolved')
  assert.equal(resolved.length, 1)
  assert.equal(resolved[0].approvalResolved.outcome, 'cancelled')
})

// ── AbortSignal cancellation ────────────────────────────────────────────────
await checkAsync('already-aborted signal returns cancelled immediately', async () => {
  __resetApprovalUiForTest()
  setupContext()
  const ac = new AbortController()
  ac.abort()
  const res = await requestUserApproval({ ...baseInput, signal: ac.signal })
  assert.equal(res.approved, false)
  assert.equal(res.outcome, 'cancelled')
  assert.equal(pendingApprovalCount(), 0)
})
await checkAsync('abort while pending cancels, emits, leaks zero entries', async () => {
  __resetApprovalUiForTest()
  const events = setupContext()
  const ac = new AbortController()
  const p = requestUserApproval({ ...baseInput, signal: ac.signal })
  await tick()
  assert.equal(pendingApprovalCount('s1'), 1)
  ac.abort()
  const res = await p
  assert.equal(res.approved, false)
  assert.equal(res.outcome, 'cancelled')
  assert.equal(pendingApprovalCount(), 0)
  assert.equal(events.filter((e) => e.kind === 'approval_resolved').at(-1).approvalResolved.outcome, 'cancelled')
})

// ── concurrent multi-request queueing ───────────────────────────────────────
await checkAsync('concurrent requests in one session resolve independently', async () => {
  __resetApprovalUiForTest()
  const events = setupContext()
  const p1 = requestUserApproval({ ...baseInput, title: 'first' })
  const p2 = requestUserApproval({ ...baseInput, title: 'second', command: 'npm test' })
  const p3 = requestUserApproval({ ...baseInput, title: 'third', command: 'git status' })
  await tick()
  assert.equal(pendingApprovalCount('s1'), 3)
  const reqs = events.filter((e) => e.kind === 'approval_request')
  assert.equal(reqs.length, 3)
  const ids = new Map(reqs.map((e) => [e.approvalRequest.title, e.requestId]))
  // Resolve out of order, one denied
  respondToApproval({ requestId: ids.get('second'), choice: 'deny', reason: 'no tests' })
  respondToApproval({ requestId: ids.get('third'), choice: 'once' })
  respondToApproval({ requestId: ids.get('first'), choice: 'session' })
  const [r1, r2, r3] = await Promise.all([p1, p2, p3])
  assert.equal(r1.outcome, 'approved_session')
  assert.equal(r2.outcome, 'denied')
  assert.equal(r3.outcome, 'approved_once')
  assert.equal(pendingApprovalCount(), 0)
  assert.equal(events.filter((e) => e.kind === 'approval_resolved').length, 3)
})

// ── no delivery channel fails closed immediately ────────────────────────────
await checkAsync('missing run context and window fails closed immediately', async () => {
  __resetApprovalUiForTest()
  const res = await requestUserApproval({ ...baseInput, sessionId: 'no-ctx' })
  assert.equal(res.approved, false)
  assert.equal(res.outcome, 'cancelled')
  assert.equal(res.reason, 'no approval UI channel available')
})

// ── window fallback channel ─────────────────────────────────────────────────
await checkAsync('main-window fallback channel accepts and emits events', async () => {
  __resetApprovalUiForTest()
  const sent = []
  setApprovalWindowGetter(() => ({ webContents: { send: (ch, ev) => sent.push([ch, ev]) } }))
  const p = requestUserApproval({ ...baseInput, sessionId: 'win-session' })
  await tick()
  const req = sent.find(([, e]) => e.kind === 'approval_request')?.[1]
  assert.ok(req?.approvalRequest?.requestId)
  const resp = respondToApproval({ requestId: req.requestId, choice: 'once' })
  assert.equal(resp.ok, true)
  assert.equal((await p).outcome, 'approved_once')
  assert.ok(sent.some(([, e]) => e.kind === 'approval_resolved'))
})

// ── test prompt handler seam ────────────────────────────────────────────────
await checkAsync('setApprovalPromptHandlerForTest delegates directly', async () => {
  __resetApprovalUiForTest()
  setApprovalPromptHandlerForTest(async (input) => ({
    approved: true,
    outcome: 'approved_once',
    requestId: 'fake',
    choice: 'once',
  }))
  const res = await requestUserApproval({ ...baseInput, sessionId: 'anything' })
  assert.equal(res.approved, true)
  assert.equal(res.requestId, 'fake')
})

__resetApprovalUiForTest()
if (process.exitCode) console.log(`\n${checks} passed, failures above`)
else console.log(`\n${checks} checks passed`)
