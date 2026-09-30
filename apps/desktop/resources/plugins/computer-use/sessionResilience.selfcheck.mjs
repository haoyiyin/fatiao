// computer-use/sessionResilience.selfcheck.mjs
// Run: node apps/desktop/resources/plugins/computer-use/sessionResilience.selfcheck.mjs
//
// CODE-LEVEL evidence for the driver-session resilience change:
//   1. session-lost detection is positive for the driver's real "has ended"
//      payload (and the structured/refusal variants) and negative for ordinary
//      tool output (no false revive on a healthy call);
//   2. the bridge NEVER injects a `session` argument: public labels are
//      transport-scoped and reusing one on a fresh `mcp` child returns
//      session_unavailable (the regression this selfcheck guards);
//   3. callWithSessionRetry revives + retries EXACTLY ONCE and never loops, even
//      when the revive itself fails or the retry fails again;
//   4. the real dispatcher surfaces a list_windows session-lost error verbatim
//      instead of degrading to "no windows found" / "cannot resolve target",
//      and a mid-task dead session is auto-revived (implicit start_session) so
//      the retried action works.
//
// Parts 1–3 are PURE: they import the exported helpers and never touch a driver.
// Part 4 appends a tiny probe to a temp COPY of backend.js (the repo file is
// never modified) and drives the REAL dispatcher with a stubbed MCP transport
// (the same seam axOverview.selfcheck.mjs uses). No driver, GUI or TCC needed.

import { readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))

let failures = 0
let passes = 0
function ok(cond, label) {
  if (cond) { passes++; return }
  failures++
  console.error('FAIL ' + label)
}
function eq(actual, expected, label) {
  const a = JSON.stringify(actual)
  const e = JSON.stringify(expected)
  ok(a === e, label + ' (expected ' + e + ' got ' + a + ')')
}

const mod = await import(pathToFileURL(join(here, 'backend.js')).href)

// ── 1. Pure helpers ────────────────────────────────────────────────────────
const SESSION_ERROR = "session 'fatiao' has ended; tool call 'list_windows' was rejected. Call start_session with this id to revive it before issuing further actions, or use a new session id."
ok(mod.sessionLostText(SESSION_ERROR) === true, 'detects the driver\'s real "has ended" text')
ok(mod.sessionLostText('session_ended') === true, 'detects the session_ended refusal code')
ok(mod.sessionLostText("this session has ended; call start_session explicitly to reuse its label") === true, 'detects the explicit ended/start_session text')
ok(mod.sessionLostText('call start_session with a new session id') === true, 'detects a bare start_session instruction')
ok(mod.sessionLostText('session is not available to this transport') === true, 'detects the cross-transport session_unavailable refusal')
ok(mod.sessionLostText('capture policy refused this request') === true, 'detects a capture-policy refusal')
ok(mod.sessionLostText('click ok') === false, 'normal tool text is NOT a session loss')
ok(mod.sessionLostText('') === false, 'empty text is NOT a session loss')
ok(mod.sessionLostText(null) === false, 'non-string is NOT a session loss')
// The label-injection helpers must stay gone: reusing a public label across
// transport leases is the hard regression this whole file guards against.
ok(mod.MCP_SESSION_LABEL === undefined, 'no fixed session label is exported')
ok(mod.applySessionArg === undefined && mod.shouldAttachSession === undefined, 'no session-argument injection helpers exist')
ok(mod.parseEndedSessionId === undefined, 'no ended-label parser exists')

{
  const r = { isError: true, content: [{ type: 'text', text: SESSION_ERROR }] } // eslint-disable-line
  ok(mod.isSessionLostResult(r) === true, 'isSessionLostResult true for an isError session-ended result')
  ok(mod.isSessionLostResult({ isError: true, content: [{ type: 'text', text: 'boom' }] }) === false, 'isSessionLostResult false for an unrelated driver error')
  ok(mod.isSessionLostResult({ content: [{ type: 'text', text: SESSION_ERROR }] }) === false, 'isSessionLostResult false without isError')
  eq(mod.listWindowsError(r), SESSION_ERROR, 'listWindowsError surfaces the driver text')
  eq(mod.listWindowsError({ isError: false }), null, 'listWindowsError is null on a healthy result')
  eq(mod.listWindowsError({ isError: true, content: [] }), 'list_windows failed', 'listWindowsError falls back when the driver sent no text')
}

// ── 2. Retry-once semantics via an injected fake call ──────────────────────
{
  let calls = 0, revives = 0
  const call = async (name, args) => {
    calls++
    if (name === 'click' && calls === 1) return { isError: true, content: [{ type: 'text', text: SESSION_ERROR }] }
    return { content: [{ type: 'text', text: 'ok' }] }
  }
  const revive = async () => { revives++ }
  const res = await mod.callWithSessionRetry(call, revive, 'click', { pid: 1 })
  eq(calls, 2, 'revive+retry re-issues the call exactly once')
  eq(revives, 1, 'revive ran exactly once')
  eq(res.content[0].text, 'ok', 'the retried call result is returned')
}
{
  // Retry fails again: must stop (2 calls, 1 revive), no loop. Cap the injected
  // call so a regression that loops fails fast instead of hanging the gate.
  let calls = 0, revives = 0
  const call = async () => {
    calls++
    if (calls > 5) throw new Error('callWithSessionRetry looped (retry contract broken)')
    return { isError: true, content: [{ type: 'text', text: SESSION_ERROR }] }
  }
  const revive = async () => { revives++ }
  const res = await mod.callWithSessionRetry(call, revive, 'click', {})
  eq(calls, 2, 'a failed retry is not retried again')
  eq(revives, 1, 'revive still ran only once')
  ok(res.isError === true, 'the second failure surfaces verbatim')
}
{
  // Revive throws: must not loop and must return the second (failed) result.
  let calls = 0, revives = 0
  const call = async () => {
    calls++
    if (calls > 5) throw new Error('callWithSessionRetry looped (retry contract broken)')
    return { isError: true, content: [{ type: 'text', text: SESSION_ERROR }] }
  }
  const revive = async () => { revives++; throw new Error('revive blew up') }
  const res = await mod.callWithSessionRetry(call, revive, 'click', {})
  eq(calls, 2, 'revive throwing still retries exactly once')
  eq(revives, 1, 'revive attempted once')
  ok(res.isError === true, 'a throwing revive does not mask the driver error')
}
{
  // Healthy call: no revive, single call.
  let calls = 0, revives = 0
  const call = async () => { calls++; return { content: [{ type: 'text', text: 'ok' }] } }
  const revive = async () => { revives++ }
  await mod.callWithSessionRetry(call, revive, 'click', {})
  eq(calls, 1, 'a healthy call is issued once')
  eq(revives, 0, 'a healthy call never revives')
}
{
  // noRevive (used by the revive calls themselves): never recurse.
  let calls = 0, revives = 0
  const call = async () => { calls++; return { isError: true, content: [{ type: 'text', text: SESSION_ERROR }] } }
  const revive = async () => { revives++ }
  await mod.callWithSessionRetry(call, revive, 'start_session', {}, { noRevive: true })
  eq(calls, 1, 'noRevive suppresses the retry entirely')
  eq(revives, 0, 'noRevive suppresses the revive entirely')
}

// ── 3. Real dispatcher via a stubbed transport (temp source probe) ─────────
const PROBE_APPEND = `
export const __sessionProbe = {
  dispatcher: typeof dispatcher === 'function' ? dispatcher : null,
  setDriverSupported(fn) { driverSupported = fn },
  setTransport(fn) { mcpCallTool = fn },
  setToolsCache(list) { mcpToolsCache = list },
  resetSnapshot() { _snapCache = null; _lastElements = [] },
  // Replace ONLY the raw JSON-RPC transport, so mcpCallTool's session-injection
  // + revive-and-retry logic still runs (setTransport bypasses it).
  setRawRequest(fn) { mcpRequest = fn },
  setEnsureMcp(fn) { ensureMcp = fn },
}
`
const probeDir = mkdtempSync(join(tmpdir(), 'fatiao-session-selfcheck-'))
const probePath = join(probeDir, 'backend.probe.mjs')
let probe = null
try {
  writeFileSync(probePath, readFileSync(join(here, 'backend.js'), 'utf8') + PROBE_APPEND)
  const probeMod = await import(pathToFileURL(probePath).href)
  probe = probeMod.__sessionProbe || null
} finally {
  try { rmSync(probeDir, { recursive: true, force: true }) } catch {}
}

if (!probe || typeof probe.dispatcher !== 'function' || typeof probe.setRawRequest !== 'function' || typeof probe.setEnsureMcp !== 'function' || typeof probe.setToolsCache !== 'function') {
  console.error('FAIL: backend.js no longer exposes the dispatcher/raw-request/tools-cache seam this selfcheck drives.')
  console.error('      Update sessionResilience.selfcheck.mjs to the new seam (keep exporting/dispatching the same actions).')
  process.exit(1)
}

probe.setDriverSupported(() => true)
probe.resetSnapshot()
// Neutralise the dispatcher's DRIVER-PRESENCE pre-flight. dispatcherInner()
// returns "cua-driver preparing (0%): retry shortly" (and kicks off the real
// download state machine, which then poisons driverState with
// "invalid URL: null — …") BEFORE it ever touches the MCP transport whenever
// resolveDriverPath() is null — i.e. on every machine without cua-driver
// installed, Linux included. axOverview.selfcheck.mjs neutralises the same gate
// the same way. The path is deliberately non-existent: only existsSync() reads
// it, and the transport below is stubbed, so nothing is ever spawned.
process.env.FATIAO_CUA_DRIVER_CMD = join(tmpdir(), 'fatiao-session-selfcheck', 'cua-driver-never-spawned')
ok(!!process.env.FATIAO_CUA_DRIVER_CMD, 'driver-presence pre-flight is neutralised (never-spawned FATIAO_CUA_DRIVER_CMD)')
// Never touch a real driver: ensureMcp() is a no-op and the raw JSON-RPC
// transport is stubbed, so mcpCallTool's real session logic still executes.
probe.setEnsureMcp(async () => ({ exitCode: null }))
// Seed the schema map exactly as a real handshake would: list_windows declares
// NO session property (additionalProperties:false); the action tools do.
probe.setToolsCache([
  { name: 'list_windows', inputSchema: { type: 'object', properties: { on_screen_only: { type: 'boolean' }, pid: { type: 'number' } }, additionalProperties: false } },
  { name: 'get_window_state', inputSchema: { type: 'object', properties: { session: { type: 'string' }, pid: { type: 'number' }, window_id: { type: 'number' } } } },
  { name: 'get_desktop_state', inputSchema: { type: 'object', properties: { session: { type: 'string' } } } },
  { name: 'click', inputSchema: { type: 'object', properties: { session: { type: 'string' }, pid: { type: 'number' }, window_id: { type: 'number' } } } },
  { name: 'type_text', inputSchema: { type: 'object', properties: { session: { type: 'string' } } } },
  { name: 'start_session', inputSchema: { type: 'object', properties: { session: { type: 'string' } } } },
])

const WINDOW_OK = { structuredContent: { windows: [{ pid: 7, window_id: 42, title: 'Mail — Inbox', is_on_screen: true, minimized: false }] } }
const SESSION_LOST = { isError: true, content: [{ type: 'text', text: SESSION_ERROR }] }

// Raw-request recorder: stores the tool name + arguments of every JSON-RPC
// tools/call so the assertions can inspect session injection + revive ordering.
function stubRaw(handler) {
  const calls = []
  probe.setRawRequest(async (method, params) => {
    // Hang guard: a regression that loops on session-lost errors must fail the
    // gate fast instead of spinning forever (mutant testing found this).
    if (calls.length > 50) throw new Error('stubbed transport exceeded 50 calls (retry loop?)')
    const name = params && params.name
    const args = (params && params.arguments) || {}
    calls.push({ name, args })
    return handler(name, args)
  })
  return calls
}

// 3a. Every window-resolution entry point surfaces the driver text, not the
//     plugin's own "no windows found"/"cannot resolve target".
{
  const calls = stubRaw(() => SESSION_LOST)
  probe.resetSnapshot()
  for (const action of ['tree', 'ax_tree', 'ax_overview', 'som']) {
    const r = await probe.dispatcher({ action })
    ok(r.ok === false, action + ' fails when list_windows reports a dead session')
    ok(/has ended/.test(String(r.message || '')), action + ' surfaces the driver session error (got: ' + r.message + ')')
    ok(!/no windows found/.test(String(r.message || '')), action + ' does not mask it as "no windows found"')
  }
  const c = await probe.dispatcher({ action: 'click', x: 10, y: 10 })
  ok(calls.length > 0, 'the dispatcher reached the stubbed transport (no driver pre-flight short-circuit)')
  ok(c.ok === false, 'coord click fails when list_windows reports a dead session')
  ok(/has ended/.test(String(c.message || '')), 'coord click surfaces the driver session error (got: ' + c.message + ')')
  ok(!/cannot resolve target window/.test(String(c.message || '')), 'coord click does not mask it as "cannot resolve target window"')

  // Session-lost list_windows must trigger a revive (implicit start_session) + one retry.
  const listCalls = calls.filter((x) => x.name === 'list_windows').length
  const reviveCalls = calls.filter((x) => x.name === 'start_session').length
  ok(listCalls >= 2, 'a dead-session list_windows is retried at least once (got ' + listCalls + ')')
  ok(reviveCalls >= 1, 'a dead-session list_windows triggers start_session revive (got ' + reviveCalls + ')')
  const firstList = calls.find((x) => x.name === 'list_windows')
  ok(firstList && firstList.args.session === undefined, 'list_windows is NOT sent a session arg')
  const anySessionArg = calls.find((x) => x.args && x.args.session !== undefined)
  ok(!anySessionArg, 'NO tool call ever carries a session argument (labels are transport-scoped)')
  const reviveCall = calls.find((x) => x.name === 'start_session')
  ok(!!reviveCall && reviveCall.args.session === undefined, 'the revive targets the implicit session (no label)')
}

// 3b. No session-argument injection: action tools run on the implicit session too.
{
  const calls = stubRaw((name) => (name === 'list_windows' ? WINDOW_OK : { structuredContent: { message: 'ok' } }))
  probe.resetSnapshot()
  const r = await probe.dispatcher({ action: 'click', x: 10, y: 10 })
  ok(r.ok === true, 'coord click succeeds against a healthy stub')
  const lw = calls.find((x) => x.name === 'list_windows')
  ok(lw && lw.args.session === undefined, 'list_windows call carries NO session arg')
  const click = calls.find((x) => x.name === 'click')
  ok(click && click.args.session === undefined, 'click call carries NO session arg (implicit session)')
}

// 3c. A mid-task dead session is auto-revived and the retried action succeeds.
{
  let clickSeen = 0
  const calls = stubRaw((name) => {
    if (name === 'list_windows') return WINDOW_OK
    if (name === 'click') {
      clickSeen++
      if (clickSeen === 1) return SESSION_LOST
      return { structuredContent: { message: 'clicked' } }
    }
    return { structuredContent: {} }
  })
  probe.resetSnapshot()
  const r = await probe.dispatcher({ action: 'click', x: 10, y: 10 })
  ok(r.ok === true, 'a session-ended click is auto-revived and the retry succeeds')
  eq(clickSeen, 2, 'the click is retried exactly once')
  const names = calls.map((x) => x.name)
  const clickIdx = names.indexOf('click')
  const reviveIdx = names.indexOf('start_session')
  const retryIdx = names.lastIndexOf('click')
  ok(reviveIdx > clickIdx && retryIdx > reviveIdx, 'order is: click → start_session → retry click')
}

// 3d. Explicit start_session action is available and revives the implicit session.
{
  const calls = stubRaw(() => ({ structuredContent: {} }))
  probe.resetSnapshot()
  const r = await probe.dispatcher({ action: 'start_session' })
  ok(r.ok === true, 'start_session action returns ok')
  const issued = calls.filter((x) => x.name === 'start_session')
  ok(issued.length === 1, 'start_session action issues exactly one start_session call (got ' + issued.length + ')')
  ok(!!issued[0] && issued[0].args.session === undefined, 'start_session action targets the implicit session (no label)')
}

// ── summary ────────────────────────────────────────────────────────────────
console.log('')
if (failures > 0) {
  console.error(failures + ' FAILED, ' + passes + ' passed')
  process.exit(1)
}
console.log('PASS session resilience (code-level, ' + passes + ' assertions)')
