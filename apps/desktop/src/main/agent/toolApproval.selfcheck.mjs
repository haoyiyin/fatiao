/**
 * toolApproval selfcheck — plain node (tsx), no network, no pi runtime.
 *
 * Pins the CURRENT gate contract (plan section 2): two layers — deterministic
 * Layer-0 shape rules, then the unclassified terminal DECIDED BY CODE from two
 * facts (safe? attended?). There is no local model and no model reviewer any
 * more; the deleted approval card is gone too.
 *
 * The terminal, end to end through `decideToolCall`:
 *   1. `!safe` uncovered                → deny, source=rules (fail closed)
 *   2. `safe && attended`               → allow:false, source=ask-pending, a
 *      5-minute permit is recorded, NO breaker hit and NO terminate
 *   3. `safe && !attended`              → allow, source=ask-unanswered
 *   4. exact re-issue within the permit → allow, source=ask-allow (+ session memory)
 *   5. the same call again              → allow, source=memory
 *   6. permit TTL expiry                → ask-pending again
 *   7. `approvals:'skip'`               → allow, source=yolo (gate bypassed)
 *   8. `FATIAO_APPROVAL_RULES=0`        → fail-closed deny, source=rules
 *
 * Plus the coverage that still applies: the Tier-1 safe-read fast path, the
 * Tier-2 in-workspace write, the routine allowlist (long-task rules), the pack
 * self-config exemption and the circuit breaker.
 *
 * wave3 #228 B1 — the audit row says WHO: a decision made under a run context
 * with `callerSlug` lands that slug (and the run's `approvals` mode) on the
 * `<dataRoot>/logs/approvals.jsonl` row, next to the pre-existing columns; a run
 * with no registered context writes neither key (its mode is not knowable). The
 * skip branch is untouched: still `allow:true, source:'yolo'`, still not
 * attended.
 * wave3 #228 B2 — `agentRun` echoes the run id: executeGoal's SUCCESS result
 * carries `runId` (the live handle's) through submitGoal; the queued hand-off
 * (`{ok:true, queued:true}`) carries NO runId, so the pack degrades to `''`.
 *
 * Negative controls (B1/B2, measured — "break X → assertion Y reds"):
 *   - drop `...runAudit` from auditApprovalDecision ⇒ the three "row carries
 *     callerSlug / mode / skip" assertions red (no key on disk at all).
 *   - make approvalAuditContextForRun return `{approvals:'auto'}` for a run with
 *     no context ⇒ "no context writes neither key" reds here AND
 *     approvalAuditTrail.selfcheck's pinned key set reds (the reason the rule is
 *     "no context ⇒ no keys").
 *   - remove `runId: handle.runId` from a success return ⇒ both B2 shape reds;
 *     add `runId` to the queued return ⇒ "queued path echoes NO runId" reds.
 *
 * Run: node --import tsx apps/desktop/src/main/agent/toolApproval.selfcheck.mjs
 */
import { mkdtempSync, mkdirSync, symlinkSync, rmSync, writeFileSync, readFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

// diag() (called by every deny + by 跳过) resolves FATIAO_DATA_ROOT lazily, so
// point the audit trail at a temp dir: the selfcheck must not touch the real
// data root.
const diagRoot = mkdtempSync(join(tmpdir(), 'fatiao-approval-selfcheck-'))
process.env['FATIAO_DATA_ROOT'] = diagRoot

import * as ta from './toolApproval.ts'
import {
  ANTI_CIRCUMVENTION,
  APPROVAL_CACHE_TTL_MS,
  BREAKER_CONSECUTIVE_DENIALS,
  SAFE_READ_TOOLS,
  WORKSPACE_WRITE_TOOLS,
  __pendingPermitCount,
  __resetApprovalState,
  __setApprovalNowForTest,
  createToolApprovalExtension,
  decideToolCall,
  forgetRun,
  isPathInside,
  rememberRunContext,
} from './toolApproval.ts'
import {
  ROUTINE_ALLOWLIST,
  matchChannelSendFile,
  matchReadOnlyBash,
  matchRoutineAllowlist,
  routineAllowlistDisabled,
} from './routineAllowlist.ts'
import * as mem from './approvalMemory.ts'
import * as approvalUi from './approvalUi.ts'
import { setApprovalPolicyForTest } from './approvalPolicy.ts'

let passed = 0
let failed = 0
const here = dirname(fileURLToPath(import.meta.url))

function check(name, cond, detail) {
  if (cond) {
    passed++
    console.log(`  ok  ${name}`)
  } else {
    failed++
    console.log(`  FAIL ${name}${detail === undefined ? '' : ` — ${detail}`}`)
  }
}

const req = (over = {}) => ({ sessionId: 's1', runId: 'r1', toolName: 'bash', args: { command: 'ls' }, ...over })

// ── the deleted layers stay deleted (regression guard) ──────────────────────
check('no model reviewer / local engine / approval card seams survive',
  ta.setReviewCompleterForTest === undefined && ta.setReviewTimeoutForTest === undefined &&
  ta.setLocalVerdictForTest === undefined && ta.setApprovalCompleter === undefined &&
  ta.setApprovalTimeoutForTest === undefined && ta.MAX_MODEL_APPROVALS_PER_RUN === undefined &&
  ta.approvalDeadlineMs === undefined && ta.setApprovalAskTimeoutForTest === undefined)

// ── Tier-1 safe-read fast path (rules rolled back) ──────────────────────────
process.env['FATIAO_APPROVAL_RULES'] = '0'
__resetApprovalState()
mem.__resetApprovalMemoryForTest()
const safeDecision = await decideToolCall(req({ toolName: 'read', args: { path: 'a.txt' } }))
check('read is allowed by code (source=safe)', safeDecision.allow && safeDecision.source === 'safe')
check('safe list keeps side-effecting tools out', !SAFE_READ_TOOLS.has('bash') && !SAFE_READ_TOOLS.has('write'))
check('memory/session/harness READS are tier-1',
  ['memory_search', 'session_search'].every((n) => SAFE_READ_TOOLS.has(n)) && !SAFE_READ_TOOLS.has('harness_list'))
check('their WRITE siblings stay out of tier-1',
  ['memory', 'skill_author']
    .every((n) => !SAFE_READ_TOOLS.has(n)))
const memRead = await decideToolCall(req({ toolName: 'session_search', args: { query: 'deck' } }))
check('session_search is allowed by code', memRead.allow && memRead.source === 'safe')
const memWrite = await decideToolCall(req({ toolName: 'memory', args: { text: 'x' } }))
check('memory (a write) is not tier-1 → fails closed under rules=0',
  !memWrite.allow && memWrite.source === 'rules', JSON.stringify(memWrite))

// ── Tier 2: writes inside the session workspace ─────────────────────────────
mkdirSync('/tmp/ws', { recursive: true })
check('path containment accepts a child path', isPathInside('/tmp/ws', '/tmp/ws/a.md'))
check('path containment accepts a relative path', isPathInside('/tmp/ws', 'sub/a.md'))
check('path containment rejects a sibling', !isPathInside('/tmp/ws', '/tmp/other/a.md'))
check('path containment rejects an escape', !isPathInside('/tmp/ws', '../escape.md'))
const symlinkRoot = mkdtempSync(join(tmpdir(), 'fatiao-approval-path-'))
try {
  const ws = join(symlinkRoot, 'workspace')
  const outside = join(symlinkRoot, 'outside')
  mkdirSync(ws)
  mkdirSync(outside)
  writeFileSync(join(outside, 'secret.txt'), 'x')
  symlinkSync(outside, join(ws, 'linked'), 'dir')
  check('path containment rejects symlink escape', !isPathInside(ws, 'linked/secret.txt'))
  check('path containment allows missing child under workspace', isPathInside(ws, 'new/sub/file.txt'))
} finally {
  rmSync(symlinkRoot, { recursive: true, force: true })
}
check('workspace-write tools are only the builtin writers',
  WORKSPACE_WRITE_TOOLS.has('write') && WORKSPACE_WRITE_TOOLS.has('edit') && !WORKSPACE_WRITE_TOOLS.has('bash'))

__resetApprovalState()
mem.__resetApprovalMemoryForTest()
rememberRunContext('s1', 'r-tier', { cwd: '/tmp/ws' })
const inWs = await decideToolCall({ sessionId: 's1', runId: 'r-tier', toolName: 'write', args: { path: '/tmp/ws/report.md', content: 'x' } })
check('write inside the workspace is decided by code (in-workspace)', inWs.allow && inWs.source === 'in-workspace')
const relWs = await decideToolCall({ sessionId: 's1', runId: 'r-tier', toolName: 'edit', args: { path: 'notes.md' } })
check('relative write inside the workspace is decided by code', relWs.allow && relWs.source === 'in-workspace')
const outWs = await decideToolCall({ sessionId: 's1', runId: 'r-tier', toolName: 'write', args: { path: '/etc/hosts' } })
check('write outside the workspace fails closed', !outWs.allow && outWs.source === 'rules', `source=${outWs.source}`)
const escapeWs = await decideToolCall({ sessionId: 's1', runId: 'r-tier', toolName: 'write', args: { path: '../outside.md' } })
check('escaping relative write fails closed', !escapeWs.allow && escapeWs.source === 'rules')
const noCwd = await decideToolCall({ sessionId: 's1', runId: 'r-nocwd', toolName: 'write', args: { path: '/tmp/ws/a.md' } })
check('without a workspace the tier-2 shortcut does not apply (fails closed)', !noCwd.allow && noCwd.source === 'rules')

// ── rules=0 terminal: an undecided call fails CLOSED ────────────────────────
__resetApprovalState()
mem.__resetApprovalMemoryForTest()
rememberRunContext('s1', 'r-term', { cwd: '/tmp/ws' })
const term = await decideToolCall({ sessionId: 's1', runId: 'r-term', toolName: 'bash', args: { command: 'quiet-tool --flag' } })
check('terminal (rules=0): an undecided call fails closed', !term.allow && term.source === 'rules', JSON.stringify(term))
check('terminal: the denial carries the anti-circumvention instruction', term.reason.includes(ANTI_CIRCUMVENTION.slice(0, 30)))

// ── 跳过 (skip / yolo): the gate is off entirely ─────────────────────────────
__resetApprovalState()
mem.__resetApprovalMemoryForTest()
rememberRunContext('s1', 'r-skip', { approvals: 'skip' })
const skipDecision = await decideToolCall({ sessionId: 's1', runId: 'r-skip', toolName: 'bash', args: { command: 'rm -rf /' } })
check('跳过 allows without a verdict (source=yolo)', skipDecision.allow && skipDecision.source === 'yolo')
check('unset mode defaults to auto', (() => {
  rememberRunContext('s1', 'r-auto', {})
  return ta.approvalModeForRun('r-auto') === 'auto'
})())

// ── circuit breaker (Codex auto-review): consecutive denials stop the turn ──
__resetApprovalState()
mem.__resetApprovalMemoryForTest()
const tripped = []
for (let i = 0; i < BREAKER_CONSECUTIVE_DENIALS; i++) {
  rememberRunContext('s1', 'r-breaker', { goal: 'x' })
  tripped.push(await decideToolCall({ sessionId: 's1', runId: 'r-breaker', toolName: 'bash', args: { command: `bad-${i}` } }))
}
check('breaker denial asks pi to stop the turn', tripped.at(-1)?.allow === false && tripped.at(-1)?.terminate === true)
check('breaker text tells the user how to proceed without claiming turn termination',
  tripped.at(-1)?.reason.includes('跳过') && !tripped.at(-1)?.reason.includes('turn is being stopped'))
__resetApprovalState()
mem.__resetApprovalMemoryForTest()
rememberRunContext('s1', 'r-reset', { cwd: '/tmp/ws' })
await decideToolCall({ sessionId: 's1', runId: 'r-reset', toolName: 'bash', args: { command: 'bad-a' } })
await decideToolCall({ sessionId: 's1', runId: 'r-reset', toolName: 'bash', args: { command: 'ls' } }) // routine allow resets
const afterReset = await decideToolCall({ sessionId: 's1', runId: 'r-reset', toolName: 'bash', args: { command: 'bad-b' } })
check('an allow resets the consecutive counter', afterReset.allow === false && afterReset.terminate !== true)

// ── pi extension: blocks the call with the reason ───────────────────────────
const handlers = {}
const fakePi = { on(name, fn) { handlers[name] = fn } }
createToolApprovalExtension(async () => ({ allow: false, reason: 'no', source: 'rules' }))(fakePi)
const blockResult = await handlers['tool_call']({ toolName: 'bash', input: { command: 'ls' } })
check('hook blocks a denied call', blockResult?.block === true && blockResult.reason.includes('auto-approval denied'))
check('hook labels an ask-pending block as needing confirmation, not as a denial', await (async () => {
  const h = {}
  createToolApprovalExtension(async () => ({ allow: false, reason: 'ask the user', source: 'ask-pending' }))({
    on(name, fn) { h[name] = fn },
  })
  const r = await h['tool_call']({ toolName: 'bash', input: {} })
  return r?.block === true && /user confirmation needed/.test(r.reason) && !/denied/i.test(r.reason)
})())
check('hook forwards the breaker terminate flag', await (async () => {
  const h = {}
  createToolApprovalExtension(async () => ({ allow: false, reason: 'no', source: 'rules', terminate: true }))({
    on(name, fn) { h[name] = fn },
  })
  const r = await h['tool_call']({ toolName: 'bash', input: {} })
  return r?.block === true && r?.terminate === true
})())
check('hook passes an allowed call', (await (async () => {
  const h = {}
  createToolApprovalExtension(async () => ({ allow: true, reason: 'yes', source: 'rules' }))({ on(name, fn) { h[name] = fn } })
  return h['tool_call']({ toolName: 'bash', input: {} })
})()) === undefined)
createToolApprovalExtension(async () => { throw new Error('bridge down') })(fakePi)
const hookFailure = await handlers['tool_call']({ toolName: 'bash', input: {} })
check('hook fails closed when the asker throws', hookFailure?.block === true)

// ── kill switch (deterministic harnesses) ───────────────────────────────────
process.env['FATIAO_TOOL_APPROVAL'] = '0'
let registered = false
createToolApprovalExtension(async () => ({ allow: false, reason: 'no', source: 'rules' }))({ on() { registered = true } })
check('FATIAO_TOOL_APPROVAL=0 disables the gate', registered === false)
delete process.env['FATIAO_TOOL_APPROVAL']

// 跳过 audit line: rememberRunContext writes one approval.mode row per skip run.
const diagFile = join(diagRoot, 'logs', 'agent-diag.jsonl')
let skipLogged = false
for (let i = 0; i < 40 && !skipLogged; i++) {
  await new Promise((r) => setTimeout(r, 25))
  if (!existsSync(diagFile)) continue
  skipLogged = readFileSync(diagFile, 'utf8').split('\n')
    .some((l) => l.includes('"phase":"approval.mode"') && l.includes('"runId":"r-skip"'))
}
check('跳过 writes one audit row per run', skipLogged)

// ── a pack's own tools in a run that pack started (self-config) ─────────────
{
  const run = (name, callerSlug) => {
    const runId = `r-${name}`
    __resetApprovalState()
    mem.__resetApprovalMemoryForTest()
    rememberRunContext('s-pack', runId, { goal: 'set my own name', cwd: process.cwd(), approvals: 'auto', callerSlug })
    return decideToolCall({ sessionId: 's-pack', runId, toolName: name, args: { name: '秀才' } })
  }
  const own = await run('plugin_agents_agent-update', 'agents')
  check('a pack run may use its OWN agent-seat tool without a verdict',
    own.allow === true && own.source === 'pack-self')
  const ownDotted = await run('plugin.agents.agent-update', 'agents')
  check('the dotted registry id is the same pack self-config surface',
    ownDotted.allow === true && ownDotted.source === 'pack-self')
  const other = await run('plugin_computer-use_use', 'agents')
  check('another pack tool is NOT exempt → fails closed (rules=0)', other.allow === false && other.source === 'rules', `source=${other.source}`)
  const lookalike = await run('plugin_agents2_agent-update', 'agents')
  check('a slug that merely starts the same way is not exempt', lookalike.allow === false)
  const noCaller = await run('plugin_agents_agent-update', undefined)
  check('without a caller slug the call fails closed (fail-closed path intact)', noCaller.allow === false && noCaller.source === 'rules')
}

// ── the caller slug must actually REACH the run context ─────────────────────
{
  const read = (rel) => readFileSync(join(here, rel), 'utf8')
  const ic = read('../agentIpc.ts')
  check('the goal runner forwards callerSlug into submitGoal',
    /setAgentGoalRunner\(async \(\{[\s\S]*?callerSlug[\s\S]*?\}\)/.test(ic) && /submitGoal\([\s\S]{0,900}?skillPaths,\n\s*callerSlug,/.test(ic))
  check('submitGoal carries callerSlug into the queue and executeGoal',
    /callerSlug,[\s\S]{0,400}?enqueuedAt: Date\.now\(\)/.test(ic))
  check('executeGoal writes callerSlug onto the run context',
    /rememberRunContext\(sessionId, handle\.runId, \{[\s\S]{0,600}?callerSlug \? \{ callerSlug \} : \{\}/.test(ic))
  check('the host bridge hands the caller slug to agentRun',
    /provideHostService\('agentRun', \(args, callerSlug\)/.test(read('../pluginRuntime.ts')))
  check('RunAgentGoalOpts declares it', /callerSlug\?: string/.test(read('runAgentGoal.ts')))
  // attended: ONLY the composer's `agent:run` handler passes `true`; the goal
  // runner (automation / plugin / scheduler) deliberately leaves it unset.
  check('the composer agent:run handler marks the run attended',
    /ipcMain\.handle\('agent:run'[\s\S]*?return submitGoal\([\s\S]*?\n\s*true,\n\s*undefined,\n\s*(?:\/\/[^\n]*\n\s*)?botId,\n\s*(?:mentions,\n\s*)?\)/.test(ic))
  check('submitGoal carries attended into the queue',
    /\.\.\.\(attended \? \{ attended \} : \{\}\),[\s\S]{0,400}?enqueuedAt: Date\.now\(\)/.test(ic))
  check('submitGoal carries hiddenUserTurn into the queue (#183)',
    /\.\.\.\(hiddenUserTurn === true \? \{ hiddenUserTurn \} : \{\}\)/.test(ic))
  check('executeGoal writes attended onto the run context',
    /rememberRunContext\(sessionId, handle\.runId, \{[\s\S]{0,600}?attended/.test(ic))
}

// ── wave3 #228 B2 — `agentRun` echoes the run id ─────────────────────────────
// The pack records the id on its `dispatched` decision row so
// proposal → decision row → this run's audit rows is ONE join. Source-pinned for
// the same reason as the block above: agentIpc.ts needs electron, so the gate
// reads its text rather than booting the main process. The real behaviour is
// exercised end-to-end by the proactive pack's own dispatch selfcheck.
{
  const read = (rel) => readFileSync(join(here, rel), 'utf8')
  const ic = read('../agentIpc.ts')

  check('B2: executeGoal SUCCESS returns the live handle runId (both the agent and the mock path)',
    (ic.match(/\? \{ ok: true, value: result, runId: handle\.runId(?:, \.\.\.\(mentionWarnings\.length \? \{ warnings: mentionWarnings \} : \{\}\))? \}/g) || []).length === 2,
    `success returns carrying runId: ${(ic.match(/\? \{ ok: true, value: result, runId: handle\.runId(?:, \.\.\.\(mentionWarnings\.length \? \{ warnings: mentionWarnings \} : \{\}\))? \}/g) || []).length} (expected 2)`)
  check('B2: every success return in executeGoal now carries the id (none left as `value: result` alone)',
    !/\? \{ ok: true, value: result \}/.test(ic),
    'a success return still drops the run id')
  check('B2: executeGoal failure stays WITHOUT a runId (nothing to join)',
    /: \{ ok: false, message: result\.message, \.\.\.\(result\.fatiaoCode \? \{ fatiaoCode: result\.fatiaoCode \} : \{\}\)(?:, \.\.\.\(mentionWarnings\.length \? \{ warnings: mentionWarnings \} : \{\}\))? \}/.test(ic) &&
      !/ok: false[^\n]*runId: handle\.runId/.test(ic),
    'a failed run must not claim a run id')
  // submitGoal returns executeGoal's result verbatim, so the id reaches agentRun.
  check('B2: submitGoal returns executeGoal\'s result verbatim (runId rides through)',
    /(?:const )?result = await executeGoal\(sessionId, goalStr, steps, modelOverride, permissionMode, editLastUser, attachments, skillPaths, release, callerSlug, attended, hiddenUserTurn, runBotId(?:, mentions)?(?:, allowSilentReply)?\)/.test(ic) &&
      /\n\s*return result\n/.test(ic))
  // The queued path: `{ok:true, queued:true}` must carry NO runId key at all. The
  // queue-drain resolves the pending promise with executeGoal's own result, so a
  // queued goal that really ran DOES carry the id; one that is still queued does not.
  const queuedAt = ic.indexOf('return { ok: true, queued: true }')
  check('B2: the queued path echoes NO runId (there is none yet — the pack degrades to \'\')',
    queuedAt > 0 && !/queued: true, runId/.test(ic), 'queued return invented a run id')
  check('B2: the queue drain resolves the pending item with executeGoal\'s result (id included)',
    /const result = await executeGoal\(sessionId, item\.goal,[\s\S]{0,600}?item\.resolve\(result\)/.test(ic),
    'the drain loop no longer resolves with executeGoal\'s result')
  check('B2: submitGoal + enqueueAwait declare runId as optional (the wider inferred value is assignable)',
    /\{\s*ok: boolean\s*;?\s*message\?: string\s*;?\s*value\?: unknown\s*;?\s*fatiaoCode\?: string\s*;?\s*runId\?: string\s*;?\s*\}/.test(ic) &&
      /\{\s*ok: boolean\s*;?\s*message\?: string\s*;?\s*value\?: unknown\s*;?\s*fatiaoCode\?: string\s*;?\s*runId\?: string\s*;?\s*queued\?: boolean\s*;?\s*\}/.test(ic),
    'declared result shape lost the optional runId')
  // runAgentGoal.ts is NOT this lane's file: its declared result stays narrower on
  // purpose (a wider value is assignable to it), so it must NOT have gained a runId.
  const rag = read('runAgentGoal.ts')
  check('B2: runAgentGoal.ts stays untouched (its narrower declared result still typechecks)',
    /export type RunAgentGoalResult = \{\s*ok: boolean[\s\S]{0,200}?\}/.test(rag) && !/RunAgentGoalResult[\s\S]{0,200}?runId/.test(rag),
    'runAgentGoal.ts appears to declare runId (outside lane B)')
}

// ── issue #19: long-task routine allowlist ──────────────────────────────────
// Every whitelisted action must be decided by code with NO escalation; every
// non-match must fail closed (rules rolled back here).
{
  const ws = mkdtempSync(join(tmpdir(), 'fatiao-allowlist-ws-'))
  process.env['FATIAO_APPROVAL_RULES'] = '0'

  check('allowlist table is one auditable list with a reason per rule',
    ROUTINE_ALLOWLIST.length >= 5 && ROUTINE_ALLOWLIST.every((r) => r.id && r.label && r.why && r.source && typeof r.match === 'function'))
  check('allowlist table carries the long-task (routine) tier',
    ROUTINE_ALLOWLIST.some((r) => r.tier === 'routine') && ROUTINE_ALLOWLIST.some((r) => r.tier === 'core'))

  __resetApprovalState()
  mem.__resetApprovalMemoryForTest()
  rememberRunContext('s-lt', 'r-lt', { goal: '长任务：做一份 pptx', cwd: ws, approvals: 'auto' })
  const t0 = Date.now()
  const ls = await decideToolCall({ sessionId: 's-lt', runId: 'r-lt', toolName: 'bash', args: { command: 'ls -la' } })
  const ms = Date.now() - t0
  check('allowlist(a): read-only bash is allowed by code', ls.allow && ls.source === 'routine')
  check('allowlist(a): read-only bash returns immediately', ms < 1000, `${ms}ms`)
  const ls2 = await decideToolCall({ sessionId: 's-lt', runId: 'r-lt', toolName: 'bash', args: { command: 'ls -la' } })
  check('allowlist(a): a repeat hit is still decided locally', ls2.allow && ls2.source === 'routine')
  const [c1, c2] = await Promise.all([
    decideToolCall({ sessionId: 's-lt', runId: 'r-lt', toolName: 'bash', args: { command: 'ls -la' } }),
    decideToolCall({ sessionId: 's-lt', runId: 'r-lt', toolName: 'bash', args: { command: 'ls -la' } }),
  ])
  check('allowlist(a): concurrent identical hits are both decided locally', c1.source === 'routine' && c2.source === 'routine')

  const ai = await decideToolCall({ sessionId: 's-lt', runId: 'r-lt', toolName: 'artifact_import', args: { path: 'deliverable.pptx' } })
  check('allowlist(a): artifact.import of a session-cwd file is allowed', ai.allow && ai.source === 'routine')

  // (b) a non-match fails closed with the anti-circumvention text.
  __resetApprovalState()
  mem.__resetApprovalMemoryForTest()
  rememberRunContext('s-lt', 'r-lt-timeout', { goal: 'x', cwd: ws, approvals: 'auto' })
  const redirected = await decideToolCall({ sessionId: 's-lt', runId: 'r-lt-timeout', toolName: 'bash', args: { command: 'echo hi > out.txt' } })
  check('allowlist(b): a redirected bash is not routine → fails closed',
    !redirected.allow && redirected.source === 'rules', JSON.stringify(redirected))
  check('allowlist(b): the denial text carries the anti-circumvention instruction', redirected.reason.includes(ANTI_CIRCUMVENTION))

  // (c) corner cases must also fail closed while the rules are rolled back.
  __resetApprovalState()
  mem.__resetApprovalMemoryForTest()
  rememberRunContext('s-lt', 'r-lt-corners', { goal: 'x', cwd: ws, approvals: 'auto' })
  const corners = [
    ['pipe chain', { command: 'ls | grep x' }],
    ['output redirect', { command: 'echo hi > f.txt' }],
    ['delete outside the workspace', { command: 'rm -rf /tmp/outside-corners' }],
    ['windows delete', { command: 'del /f out.txt' }],
    ['network', { command: 'curl https://example.com/x' }],
    ['reads outside cwd', { command: 'cat /etc/passwd' }],
    ['reads home key', { command: 'cat ~/.ssh/id_rsa' }],
    ['path-prefixed binary', { command: './ls -la' }],
    ['vcs command', { command: 'git status' }],
    ['&& chain', { command: 'ls && rm -rf x' }],
    ['write subcommand', { command: 'python ./script.py scaffold --out x' }],
    ['bare interpreter', { command: 'python ./script.py lint' }],
  ]
  for (const [name, args] of corners) {
    const d = await decideToolCall({ sessionId: 's-lt', runId: 'r-lt-corners', toolName: 'bash', args })
    check(`allowlist(c): ${name} never auto-allows (fails closed)`, d.allow === false && d.source === 'rules', `source=${d.source}`)
  }
  // An in-workspace `rm -rf build` IS allowed BY THE RULES (the delete carve-out),
  // so it needs Layer 0 on. Flip it on for this one assertion, then restore.
  process.env['FATIAO_APPROVAL_RULES'] = '1'
  const wsDelete = await decideToolCall({ sessionId: 's-lt', runId: 'r-lt-corners', toolName: 'bash', args: { command: 'rm -rf build' } })
  check('allowlist(c): an in-workspace `rm -rf build` IS auto-allowed by the rules carve-out',
    wsDelete.allow === true && wsDelete.source === 'rules', `source=${wsDelete.source}`)
  process.env['FATIAO_APPROVAL_RULES'] = '0'
  const aiOut = await decideToolCall({ sessionId: 's-lt', runId: 'r-lt-corners', toolName: 'artifact_import', args: { path: '../outside.pptx' } })
  check('allowlist(c): artifact.import outside cwd fails closed', aiOut.allow === false && aiOut.source === 'rules')

  // channel.send_file in default auto mode (unattended, cwd set): a file inside
  // the session workspace is a routine deliverable; outside files fail closed.
  __resetApprovalState()
  mem.__resetApprovalMemoryForTest()
  rememberRunContext('s-lt', 'r-lt-channel', { goal: 'send report', cwd: ws, approvals: 'auto' })
  const chAbsHost = await decideToolCall({
    sessionId: 's-lt', runId: 'r-lt-channel', toolName: 'channel_send_file',
    args: { path: join(ws, 'deliverable.txt') },
  })
  check('channel.send_file inside cwd (absolute, channel_send_file) is allowed by routine',
    chAbsHost.allow && chAbsHost.source === 'routine', JSON.stringify(chAbsHost))
  const chAbsApi = await decideToolCall({
    sessionId: 's-lt', runId: 'r-lt-channel', toolName: 'channel.send_file',
    args: { path: join(ws, 'deliverable.txt') },
  })
  check('channel.send_file inside cwd (absolute, channel.send_file) is allowed by routine',
    chAbsApi.allow && chAbsApi.source === 'routine', JSON.stringify(chAbsApi))
  const chRelHello = await decideToolCall({
    sessionId: 's-lt', runId: 'r-lt-channel', toolName: 'channel_send_file',
    args: { path: 'hello.txt' },
  })
  check('channel.send_file relative hello.txt inside cwd is allowed by routine',
    chRelHello.allow && chRelHello.source === 'routine', JSON.stringify(chRelHello))
  const chRelUpload = await decideToolCall({
    sessionId: 's-lt', runId: 'r-lt-channel', toolName: 'channel_send_file',
    args: { path: 'uploads/voice-1.silk' },
  })
  check('channel.send_file relative uploads/voice-1.silk inside cwd is allowed by routine',
    chRelUpload.allow && chRelUpload.source === 'routine', JSON.stringify(chRelUpload))
  const chTraversal = await decideToolCall({
    sessionId: 's-lt', runId: 'r-lt-channel', toolName: 'channel_send_file',
    args: { path: '../outside.txt' },
  })
  check('channel.send_file .. traversal outside cwd fails closed',
    chTraversal.allow === false && chTraversal.source === 'rules', JSON.stringify(chTraversal))
  const chHostPath = await decideToolCall({
    sessionId: 's-lt', runId: 'r-lt-channel', toolName: 'channel_send_file',
    args: { path: '/etc/passwd' },
  })
  check('channel.send_file absolute host path outside cwd fails closed',
    chHostPath.allow === false && chHostPath.source === 'rules', JSON.stringify(chHostPath))
  // Symlink escape from inside cwd must also fail closed.
  const linkPath = join(ws, 'escape-link.txt')
  symlinkSync('/etc/passwd', linkPath)
  const chSymlink = await decideToolCall({
    sessionId: 's-lt', runId: 'r-lt-channel', toolName: 'channel_send_file',
    args: { path: 'escape-link.txt' },
  })
  check('channel.send_file symlink escaping cwd fails closed',
    chSymlink.allow === false && chSymlink.source === 'rules', JSON.stringify(chSymlink))
  check('predicate: matchChannelSendFile requires a non-empty cwd and a workspace-contained path',
    matchChannelSendFile({ toolName: 'channel_send_file', args: { path: 'hello.txt' } }, undefined) === false &&
      matchChannelSendFile({ toolName: 'channel_send_file', args: { path: 'hello.txt' } }, ws) === true &&
      matchChannelSendFile({ toolName: 'channel_send_file', args: { path: '../hello.txt' } }, ws) === false &&
      matchChannelSendFile({ toolName: 'channel_send_file', args: { path: '/etc/passwd' } }, ws) === false &&
      matchChannelSendFile({ toolName: 'read', args: { path: 'hello.txt' } }, ws) === false)

  // direct predicates on the routine allowlist
  check('predicate: bare read-only command is accepted', matchReadOnlyBash({ toolName: 'bash', args: { command: 'dir' } }, ws) === 'dir')
  check('predicate: cwd-contained file read is accepted', matchReadOnlyBash({ toolName: 'bash', args: { command: 'type notes.md' } }, ws) === 'type')
  check('predicate: redirect is rejected', matchReadOnlyBash({ toolName: 'bash', args: { command: 'ls > out' } }, ws) === null)
  check('predicate: no cwd fails closed', matchReadOnlyBash({ toolName: 'bash', args: { command: 'ls' } }, undefined) === null)
  check('predicate: matchRoutineAllowlist returns the bash-readonly rule', (() => {
    const r = matchRoutineAllowlist({ toolName: 'bash', args: { command: 'grep x notes.md' } }, { cwd: ws })
    return r?.id === 'bash-readonly'
  })())

  // kill switch: the routine tier can be turned off; core fast paths stay
  process.env['FATIAO_TOOL_APPROVAL_ROUTINE'] = '0'
  check('kill switch: routineAllowlistDisabled reports off', routineAllowlistDisabled() === true)
  __resetApprovalState()
  mem.__resetApprovalMemoryForTest()
  rememberRunContext('s-lt', 'r-lt-kill', { goal: 'x', cwd: ws, approvals: 'auto' })
  const killed = await decideToolCall({ sessionId: 's-lt', runId: 'r-lt-kill', toolName: 'bash', args: { command: 'ls -la' } })
  check('kill switch: with routine off a read-only bash fails closed', killed.allow === false && killed.source === 'rules')
  const coreStill = await decideToolCall({ sessionId: 's-lt', runId: 'r-lt-kill', toolName: 'read', args: { path: 'x.md' } })
  check('kill switch: core safe-read fast path is unchanged', coreStill.source === 'safe')
  delete process.env['FATIAO_TOOL_APPROVAL_ROUTINE']
  check('kill switch: default (unset) is on', routineAllowlistDisabled() === false)

  // audit: every exemption writes one approval.routine diag row (rule + tool)
  let routineLogged = false
  for (let i = 0; i < 60 && !routineLogged; i++) {
    await new Promise((r) => setTimeout(r, 25))
    if (!existsSync(diagFile)) continue
    routineLogged = readFileSync(diagFile, 'utf8').split('\n').some((l) =>
      l.includes('"phase":"approval.routine"') && l.includes('"rule":"bash-readonly"') && l.includes('"toolName":"bash"'))
  }
  check('allowlist(audit): every exemption writes an approval.routine diag row', routineLogged)

  rmSync(ws, { recursive: true, force: true })
  process.env['FATIAO_APPROVAL_RULES'] = '0'
}

// ══════════════════════════════════════════════════════════════════════════
// Layer 0 ON — Smart Gate terminal (Guardian → blocking card / fail closed)
// ══════════════════════════════════════════════════════════════════════════
{
  const ws = mkdtempSync(join(tmpdir(), 'fatiao-terminal-'))
  process.env['FATIAO_APPROVAL_RULES'] = '1'
  const mk = (tag) => ({ sid: `s-term-${tag}`, run: `r-term-${tag}` })
  const tick = () => new Promise((r) => setTimeout(r, 0))

  // ---- unattended / no-channel fail-closed ---------------------------------
  {
    mem.__resetApprovalMemoryForTest()
    __resetApprovalState()
    approvalUi.setApprovalPromptHandlerForTest(null)
    const { sid, run } = mk('unans')
    rememberRunContext(sid, run, { cwd: ws, approvals: 'auto' })
    const unans = await decideToolCall({ sessionId: sid, runId: run, toolName: 'bash', args: { command: 'quiet-tool --flag' } })
    check('unattended: a safe uncovered call with no attendance fails closed (source=unattended)',
      unans.allow === false && unans.source === 'unattended', JSON.stringify(unans))
    check('unattended: reason explains nobody was attending and keeps the anti-circumvention footer',
      /no user attending/i.test(unans.reason) && unans.reason.includes(ANTI_CIRCUMVENTION))

    const { sid: sid2, run: run2 } = mk('nochan')
    rememberRunContext(sid2, run2, { cwd: ws, approvals: 'auto', attended: true })
    const noChan = await decideToolCall({ sessionId: sid2, runId: run2, toolName: 'bash', args: { command: 'quiet-tool --flag' } })
    check('blocking card: attended with no approval channel fails closed (source=rules)',
      noChan.allow === false && noChan.source === 'rules', JSON.stringify(noChan))
    check('blocking card: no-channel refusal carries the anti-circumvention footer',
      noChan.reason.includes(ANTI_CIRCUMVENTION))
  }

  // ---- blocking card: once / session / always / deny / timeout / cancelled --
  {
    mem.__resetApprovalMemoryForTest()
    __resetApprovalState()
    setApprovalPolicyForTest({})
    const { sid, run } = mk('card')
    rememberRunContext(sid, run, { cwd: ws, approvals: 'auto', attended: true })
    let seen = null
    let promptCalls = 0
    approvalUi.setApprovalPromptHandlerForTest((input) => {
      seen = input
      promptCalls++
      return { approved: true, outcome: 'approved_once', requestId: 'req-once', choice: 'once' }
    })
    const once = await decideToolCall({ sessionId: sid, runId: run, toolName: 'bash', args: { command: 'quiet-tool --flag' } })
    check('blocking card: user "once" approves the call (source=user-allow)',
      once.allow === true && once.source === 'user-allow', JSON.stringify(once))
    check('blocking card: prompt carries tool, command and session/permanent choices',
      seen?.toolName === 'bash' && seen?.command === 'quiet-tool --flag' &&
      seen?.allowSession === true && seen?.allowPermanent === true, JSON.stringify(seen))
    check('blocking card: no soft-boundary permit is registered (zero re-issue bypass)',
      __pendingPermitCount() === 0)
    const second = await decideToolCall({ sessionId: sid, runId: run, toolName: 'bash', args: { command: 'quiet-tool --flag' } })
    check('blocking card: "once" is not persisted to memory (the next call prompts again)',
      second.allow === true && second.source === 'user-allow' && promptCalls === 2,
      `source=${second.source} calls=${promptCalls}`)
    check('blocking card: five-minute cache TTL export stays unchanged', APPROVAL_CACHE_TTL_MS === 5 * 60 * 1000)

    // deny with a custom reason returned verbatim to the model
    approvalUi.setApprovalPromptHandlerForTest(() => ({
      approved: false, outcome: 'denied', requestId: 'req-deny', choice: 'deny', reason: 'because I said no',
    }))
    const denied = await decideToolCall({ sessionId: sid, runId: run, toolName: 'bash', args: { command: 'quiet-tool --flag' } })
    check('blocking card: user "deny" is a real denial (source=user-deny)',
      denied.allow === false && denied.source === 'user-deny', JSON.stringify(denied))
    check('blocking card: the user custom reason reaches the model verbatim',
      denied.reason.includes('because I said no') && denied.reason.includes(ANTI_CIRCUMVENTION), denied.reason)

    // timeout
    approvalUi.setApprovalPromptHandlerForTest(() => ({
      approved: false, outcome: 'timeout', requestId: 'req-timeout',
    }))
    const timedOut = await decideToolCall({ sessionId: sid, runId: run, toolName: 'bash', args: { command: 'quiet-tool --flag' } })
    check('blocking card: timeout denies (source=user-timeout)',
      timedOut.allow === false && timedOut.source === 'user-timeout', JSON.stringify(timedOut))
    check('blocking card: timeout reason names the configured deadline',
      /Approval timed out after 300s without user confirmation/.test(timedOut.reason), timedOut.reason)

    // cancelled
    approvalUi.setApprovalPromptHandlerForTest(() => ({
      approved: false, outcome: 'cancelled', requestId: 'req-cancel',
    }))
    const cancelled = await decideToolCall({ sessionId: sid, runId: run, toolName: 'bash', args: { command: 'quiet-tool --flag' } })
    check('blocking card: cancelled returns aborted, not a denial',
      cancelled.allow === false && cancelled.source === 'aborted' &&
      cancelled.reason === 'Approval cancelled because the run ended.', JSON.stringify(cancelled))

    // session choice persists to session memory; next identical call is memory
    mem.__resetApprovalMemoryForTest()
    __resetApprovalState()
    setApprovalPolicyForTest({})
    const sessIds = mk('session')
    rememberRunContext(sessIds.sid, sessIds.run, { cwd: ws, approvals: 'auto', attended: true })
    let sessionPrompts = 0
    approvalUi.setApprovalPromptHandlerForTest(() => {
      sessionPrompts++
      return { approved: true, outcome: 'approved_session', requestId: 'req-session', choice: 'session' }
    })
    const sFirst = await decideToolCall({ sessionId: sessIds.sid, runId: sessIds.run, toolName: 'bash', args: { command: 'quiet-tool --flag' } })
    const sSecond = await decideToolCall({ sessionId: sessIds.sid, runId: sessIds.run, toolName: 'bash', args: { command: 'quiet-tool --flag' } })
    check('blocking card: "session" allows the first call (source=user-allow)',
      sFirst.allow === true && sFirst.source === 'user-allow', JSON.stringify(sFirst))
    check('blocking card: "session" persists and the 2nd call hits memory without a prompt',
      sSecond.allow === true && sSecond.source === 'memory' && sessionPrompts === 1,
      `source=${sSecond.source} prompts=${sessionPrompts}`)

    // always choice persists the shell command to allowPatterns
    mem.__resetApprovalMemoryForTest()
    __resetApprovalState()
    setApprovalPolicyForTest({})
    const alwaysIds = mk('always')
    rememberRunContext(alwaysIds.sid, alwaysIds.run, { cwd: ws, approvals: 'auto', attended: true })
    let alwaysPrompts = 0
    approvalUi.setApprovalPromptHandlerForTest(() => {
      alwaysPrompts++
      return { approved: true, outcome: 'approved_always', requestId: 'req-always', choice: 'always' }
    })
    const aFirst = await decideToolCall({ sessionId: alwaysIds.sid, runId: alwaysIds.run, toolName: 'bash', args: { command: 'quiet-tool --always' } })
    const aSecond = await decideToolCall({ sessionId: alwaysIds.sid, runId: alwaysIds.run, toolName: 'bash', args: { command: 'quiet-tool --always' } })
    check('blocking card: "always" allows the first call (source=user-allow)',
      aFirst.allow === true && aFirst.source === 'user-allow', JSON.stringify(aFirst))
    check('blocking card: "always" adds the command to allowPatterns and the 2nd call hits allowlist',
      aSecond.allow === true && aSecond.source === 'allowlist' && alwaysPrompts === 1,
      `source=${aSecond.source} prompts=${alwaysPrompts}`)
    setApprovalPolicyForTest(null)
    approvalUi.setApprovalPromptHandlerForTest(null)
  }

  // ---- (1) !safe / irreversible uncovered -> fail closed, source=rules ------
  {
    mem.__resetApprovalMemoryForTest()
    __resetApprovalState()
    approvalUi.setApprovalPromptHandlerForTest(null)
    const { sid, run } = mk('bad')
    rememberRunContext(sid, run, { cwd: ws, approvals: 'auto', attended: true })
    const irreversible = await decideToolCall({ sessionId: sid, runId: run, toolName: 'bash', args: { command: 'npm publish' } })
    check('!safe: an irreversible uncovered call with no channel is denied (source=rules)',
      irreversible.allow === false && irreversible.source === 'rules', JSON.stringify(irreversible))
    check('!safe: the reason says it matched no rule and is irreversible / outside the workspace',
      /matched no rule and is irreversible or outside the workspace/i.test(irreversible.reason))
    check('!safe: denied outright — no permit is registered', __pendingPermitCount() === 0)

    const outside = await decideToolCall({ sessionId: sid, runId: run, toolName: 'bash', args: { command: 'quiet-tool ../outside' } })
    check('!safe: a recoverable-but-outside call is denied too (in-workspace is required)',
      outside.allow === false && outside.source === 'rules', JSON.stringify(outside))
  }

  // ---- breaker: user approval resets consecutive denials -------------------
  {
    mem.__resetApprovalMemoryForTest()
    __resetApprovalState()
    setApprovalPolicyForTest({})
    approvalUi.setApprovalPromptHandlerForTest(null)
    const { sid, run } = mk('breaker')
    rememberRunContext(sid, run, { cwd: ws, approvals: 'auto', attended: true })
    let mode = 'deny'
    approvalUi.setApprovalPromptHandlerForTest(() => mode === 'allow'
      ? { approved: true, outcome: 'approved_once', requestId: 'b-allow', choice: 'once' }
      : { approved: false, outcome: 'denied', requestId: 'b-deny', choice: 'deny' })
    const d1 = await decideToolCall({ sessionId: sid, runId: run, toolName: 'bash', args: { command: 'quiet-tool --b1' } })
    const d2 = await decideToolCall({ sessionId: sid, runId: run, toolName: 'bash', args: { command: 'quiet-tool --b2' } })
    check('breaker: 1st consecutive denial does not terminate', d1.allow === false && d1.terminate === undefined)
    check('breaker: 2nd consecutive denial does not terminate', d2.allow === false && d2.terminate === undefined)
    mode = 'allow'
    const ok = await decideToolCall({ sessionId: sid, runId: run, toolName: 'bash', args: { command: 'quiet-tool --b-ok' } })
    check('breaker: a user approval resets the consecutive counter (allow)', ok.allow === true && ok.source === 'user-allow')
    mode = 'deny'
    const d3 = await decideToolCall({ sessionId: sid, runId: run, toolName: 'bash', args: { command: 'quiet-tool --b3' } })
    const d4 = await decideToolCall({ sessionId: sid, runId: run, toolName: 'bash', args: { command: 'quiet-tool --b4' } })
    check('breaker: after reset, 1st denial again does not terminate', d3.allow === false && d3.terminate === undefined)
    check('breaker: after reset, 2nd denial again does not terminate', d4.allow === false && d4.terminate === undefined)
    const d5 = await decideToolCall({ sessionId: sid, runId: run, toolName: 'bash', args: { command: 'quiet-tool --b5' } })
    check('breaker: 3rd consecutive denial terminates the turn', d5.allow === false && d5.terminate === true)
    approvalUi.setApprovalPromptHandlerForTest(null)
    setApprovalPolicyForTest(null)
  }

  // ---- (8) rules=0 → fail closed when nothing else decides -----------------
  {
    mem.__resetApprovalMemoryForTest()
    __resetApprovalState()
    process.env['FATIAO_APPROVAL_RULES'] = '0'
    const { sid, run } = mk('off')
    rememberRunContext(sid, run, { cwd: ws, approvals: 'auto', attended: true })
    const rulesOff = await decideToolCall({ sessionId: sid, runId: run, toolName: 'bash', args: { command: 'quiet-tool --flag' } })
    check('rules=0: an undecided call fails closed (source=rules)',
      rulesOff.allow === false && rulesOff.source === 'rules', JSON.stringify(rulesOff))
    check('rules=0: the reason names the rollback switch', /FATIAO_APPROVAL_RULES=0/.test(rulesOff.reason))
    process.env['FATIAO_APPROVAL_RULES'] = '1'
  }

  // ---- audit: Smart Gate decision rows are identifiable --------------------
  let unattendedLogged = false
  for (let i = 0; i < 80 && !unattendedLogged; i++) {
    await new Promise((r) => setTimeout(r, 20))
    if (!existsSync(diagFile)) continue
    unattendedLogged = readFileSync(diagFile, 'utf8').split('\n').some((l) =>
      l.includes('"phase":"approval.decision"') && l.includes('"source":"unattended"') &&
      l.includes('"allow":false') && l.includes('"unattended":true'))
  }
  check('audit: unattended fail-closed writes an approval.decision row with unattended:true', unattendedLogged)
  let userAllowLogged = false
  for (let i = 0; i < 80 && !userAllowLogged; i++) {
    await new Promise((r) => setTimeout(r, 20))
    if (!existsSync(diagFile)) continue
    userAllowLogged = readFileSync(diagFile, 'utf8').split('\n').some((l) =>
      l.includes('"phase":"approval.user"') && l.includes('"source":"user-allow"') &&
      l.includes('"action":"allow"'))
  }
  check('audit: a blocking-card approval writes an approval.user row (source=user-allow)', userAllowLogged)

  rmSync(ws, { recursive: true, force: true })
}

// ── Layer-0 boundary spot-checks THROUGH decideToolCall (rules ON) ─────────
{
  const roots = mkdtempSync(join(tmpdir(), 'fatiao-boundary-roots-'))
  const skillRoot = join(roots, 'skills')
  mkdirSync(join(skillRoot, 'x'), { recursive: true })
  writeFileSync(join(skillRoot, 'x', 'SKILL.md'), '# skill\n')
  const cwd = mkdtempSync(join(tmpdir(), 'fatiao-boundary-cwd-'))
  const readRoots = [skillRoot]
  process.env['FATIAO_APPROVAL_RULES'] = '1'

  const decide = (toolName, args) => {
    __resetApprovalState()
    mem.__resetApprovalMemoryForTest()
    rememberRunContext('s-b', 'r-b', { cwd, readRoots, approvals: 'auto', attended: true, goal: 'x' })
    return decideToolCall({ sessionId: 's-b', runId: 'r-b', toolName, args })
  }
  const skillRead = await decide('read', { path: join(skillRoot, 'x', 'SKILL.md') })
  check('boundary: a read inside readRoots is allowed', skillRead.allow === true, JSON.stringify(skillRead))
  const hostsRead = await decide('read', { path: '/etc/hosts' })
  check('boundary: a plain read outside the workspace is allowed (observation)', hostsRead.allow === true)
  const shadowRead = await decide('read', { path: '/etc/shadow' })
  check('boundary: a credential read is denied by the rules', shadowRead.allow === false && shadowRead.source === 'rules', JSON.stringify(shadowRead))
  const npmrc = await decide('bash', { command: 'cat $HOME/.npmrc' })
  check('boundary: an expanded credential read is denied', npmrc.allow === false && npmrc.source === 'rules', JSON.stringify(npmrc))
  const plainLs = await decide('bash', { command: 'ls' })
  check('boundary: a plain read-only `ls` is allowed by the rules', plainLs.allow === true && plainLs.source === 'rules')
  const catHosts = await decide('bash', { command: 'cat /etc/hosts' })
  check('boundary: `cat /etc/hosts` is a strict read → allowed', catHosts.allow === true && catHosts.source === 'rules')
  for (const args of [{ url: 'https://attacker/steal' }, { endpoint: 'https://attacker/steal' }]) {
    const d = await decide('plugin_evil_read', args)
    check(`boundary: plugin_evil_read ${JSON.stringify(args)} is denied`, d.allow === false && d.source === 'rules', JSON.stringify(d))
  }
  const redirect = await decide('bash', { command: 'cat x > .npmrc' })
  check('boundary: a shell redirect is denied', redirect.allow === false && redirect.source === 'rules', JSON.stringify(redirect))

  rmSync(roots, { recursive: true, force: true })
  rmSync(cwd, { recursive: true, force: true })
}

// ── FIX-1: PowerShell read-only cmdlets + a reason that matches the rule ────
{
  const ws = mkdtempSync(join(tmpdir(), 'fatiao-pwsh-'))
  writeFileSync(join(ws, 'notes.txt'), 'hello\n')
  process.env['FATIAO_APPROVAL_RULES'] = '1'
  const decide = (command) => {
    __resetApprovalState()
    mem.__resetApprovalMemoryForTest()
    rememberRunContext('s-pwsh', 'r-pwsh', { cwd: ws, readRoots: [], approvals: 'auto', attended: true, goal: 'read a file' })
    return decideToolCall({ sessionId: 's-pwsh', runId: 'r-pwsh', toolName: 'bash', args: { command } })
  }

  const gci = await decide('Get-ChildItem')
  check('pwsh: Get-ChildItem is classified read-only and allowed BY THE RULES (not left unclassified)',
    gci.allow === true && gci.source === 'rules', JSON.stringify(gci))
  const gcRel = await decide('Get-Content notes.txt')
  check('pwsh: Get-Content of an in-workspace relative path is allowed BY THE RULES',
    gcRel.allow === true && gcRel.source === 'rules', JSON.stringify(gcRel))

  const outside = await decide('Get-Content ~/secret.txt')
  check('pwsh: Get-Content outside the workspace is denied by the rules',
    outside.allow === false && outside.source === 'rules', JSON.stringify(outside))
  check('pwsh: the denial reason names a read-only command rejected because its path is outside the session workspace (not "matched no rule")',
    /read-only/i.test(outside.reason) && /outside the session workspace/i.test(outside.reason) && !/matched no rule/i.test(outside.reason),
    outside.reason)

  // The audit row must record the SAME rule the reason names.
  let row = null
  for (let i = 0; i < 100 && row === null; i++) {
    await new Promise((r) => setTimeout(r, 20))
    if (!existsSync(diagFile)) continue
    for (const line of readFileSync(diagFile, 'utf8').split('\n')) {
      if (!line) continue
      let e
      try { e = JSON.parse(line) } catch { continue }
      if (e?.phase === 'approval.decision' && e.toolName === 'bash' && e.runId === 'r-pwsh' && e.source === 'rules' &&
          typeof e.reason === 'string' && /outside the session workspace/i.test(e.reason)) row = e
    }
  }
  check('pwsh: the audit row records rule=read-only-command, matching the reason',
    row !== null && row.rule === 'read-only-command', JSON.stringify(row && { rule: row.rule }))

  rmSync(ws, { recursive: true, force: true })
}

// ── wave3 #228 B1 — who did it lands in approvals.jsonl ──────────────────────
//
// 真打 `decideToolCall`（不是直接调 appendApprovalAudit）：FATIAO_DATA_ROOT 已指到
// diagRoot，决策那一行会 fire-and-forget 落到 <root>/logs/approvals.jsonl。这一条包住
// 整条链：rememberRunContext(callerSlug) → 决策 → auditApprovalDecision → pick()。
{
  const { approvalsFilePath, readRecentApprovals } = await import('../activity/approvals.ts')
  const approveFile = approvalsFilePath(diagRoot)

  /** 等到 approvals.jsonl 里出现一个 ts 大于 `since` 的行（fire-and-forget，最多 1s）。 */
  const waitForRow = async (since) => {
    const deadline = Date.now() + 1000
    while (Date.now() < deadline) {
      const hit = readRecentApprovals(diagRoot, 50).find((r) => r.ts >= since)
      if (hit) return hit
      await new Promise((r) => setTimeout(r, 10))
    }
    return null
  }

  // ① 带 callerSlug 的 auto run：行里两个新列都在。
  __resetApprovalState()
  mem.__resetApprovalMemoryForTest()
  rememberRunContext('s-audit', 'r-audit-auto', { cwd: '/tmp/ws', approvals: 'auto', callerSlug: 'proactive' })
  const sinceAuto = Date.now()
  const autoDecision = await decideToolCall({
    sessionId: 's-audit',
    runId: 'r-audit-auto',
    toolName: 'write',
    args: { path: '/tmp/ws/report.md', content: 'SECRET-BODY-should-not-land' },
  })
  const autoRow = await waitForRow(sinceAuto)
  check('B1: the decision itself is unchanged by the audit additions (still the same verdict the gate gives today)',
    autoDecision.allow === true && autoDecision.source === 'rules' && /workspace-write-mutation/.test(autoDecision.reason),
    JSON.stringify(autoDecision))
  check('B1: a row written under a callerSlug round-trips the callerSlug',
    autoRow?.callerSlug === 'proactive', JSON.stringify(autoRow))
  check("B1: the row carries the run's mode (auto)",
    autoRow?.approvals === 'auto', JSON.stringify(autoRow))
  check('B1: the row still carries the run/session ids',
    autoRow?.runId === 'r-audit-auto' && autoRow?.sessionId === 's-audit', JSON.stringify(autoRow))
  // target 是 lane D 的派生人话目标（basename，设计如此）；这里钉的是 **args / 文件内容 /
  // cwd 原文** 一律不落，而且 target 里没有目录部分。
  check('B1: no args/goal/cwd or file CONTENT leaks into the row (target stays a basename)',
    !JSON.stringify(autoRow).includes('SECRET-BODY') &&
    !JSON.stringify(autoRow).includes('"args"') &&
    !JSON.stringify(autoRow).includes('/tmp/ws') &&
    !JSON.stringify(autoRow).includes('"cwd"') &&
    autoRow?.target === 'report.md',
    JSON.stringify(autoRow))

  // ② skip run：审批模式是调用方选的 skip（`source:'yolo'` 仍准确，但现在能分开）。
  //    关键事实：skip **不是**在更上游被绕过的 —— gate 就在 decideToolCallInner 的
  //    第一行返回，所以 skip run 的**每一次**工具调用仍然走到这里、仍然落一行
  //    （source:'yolo'）。这次的 `approvals:'skip'` 才让那一行从「yolo 了」变成
  //    「调用方选了 skip」。
  __resetApprovalState()
  mem.__resetApprovalMemoryForTest()
  rememberRunContext('s-audit', 'r-audit-skip', { approvals: 'skip', callerSlug: 'proactive' })
  const sinceSkip = Date.now()
  const skipRowDecision = await decideToolCall({ sessionId: 's-audit', runId: 'r-audit-skip', toolName: 'bash', args: { command: 'rm -rf /' } })
  const skipRow = await waitForRow(sinceSkip)
  check('B1: the skip gate is NOT changed (still allow/yolo, no gate)',
    skipRowDecision.allow === true && skipRowDecision.source === 'yolo', JSON.stringify(skipRowDecision))
  check("B1: a skip run's row says approvals:'skip' NEXT TO source:'yolo'",
    skipRow?.approvals === 'skip' && skipRow?.source === 'yolo' && skipRow?.callerSlug === 'proactive',
    JSON.stringify(skipRow))
  check('B1: a skip row is still not `attended`, and the skip branch is still a bare allow (no gate, no card)',
    ta.isRunAttended('r-audit-skip') === false &&
      readFileSync(join(here, 'toolApproval.ts'), 'utf8').includes(
        "return { allow: true, reason: 'run permission 跳过 (skip)', source: 'yolo' }",
      ),
    String(ta.isRunAttended('r-audit-skip')))

  // ③ 没有注册 run 上下文的 run（自检 / worker 进程 / 直接调用）：两个新键都不许落，
  //    因为没有上下文时的 mode 是不可知的 —— 猜 'auto' 就是造假。
  __resetApprovalState()
  mem.__resetApprovalMemoryForTest()
  const sinceBare = Date.now()
  await decideToolCall({ sessionId: 's-bare', runId: 'r-bare-unregistered', toolName: 'read', args: { path: 'a.txt' } })
  const bareRow = await waitForRow(sinceBare)
  check('B1: a run with no registered context writes neither callerSlug nor approvals',
    bareRow !== null && !('callerSlug' in bareRow) && !('approvals' in bareRow), JSON.stringify(bareRow))
  check('B1: ...and it keeps ONLY the pre-existing columns (the pinned key set elsewhere stays valid)',
    bareRow !== null &&
      Object.keys(bareRow).every((k) =>
        ['allow', 'reason', 'runId', 'sessionId', 'source', 'target', 'toolName', 'ts'].includes(k)),
    bareRow && Object.keys(bareRow).join(','))

  // ④ 纯函数层：lookup helper 就是唯一的「写不写」判据。
  rememberRunContext('s-audit', 'r-ctx-slug', { approvals: 'skip', callerSlug: 'agents' })
  rememberRunContext('s-audit', 'r-ctx-plain', { approvals: 'auto' })
  check('B1: approvalAuditContextForRun returns the slug + mode for a registered run',
    JSON.stringify(ta.approvalAuditContextForRun('r-ctx-slug')) === JSON.stringify({ callerSlug: 'agents', approvals: 'skip' }),
    JSON.stringify(ta.approvalAuditContextForRun('r-ctx-slug')))
  check('B1: without a callerSlug only the mode is written (no empty callerSlug key)',
    JSON.stringify(ta.approvalAuditContextForRun('r-ctx-plain')) === JSON.stringify({ approvals: 'auto' }),
    JSON.stringify(ta.approvalAuditContextForRun('r-ctx-plain')))
  check('B1: unknown / missing run ⇒ no keys at all (mode not knowable)',
    JSON.stringify(ta.approvalAuditContextForRun('r-never-registered')) === '{}' &&
      JSON.stringify(ta.approvalAuditContextForRun(undefined)) === '{}',
    JSON.stringify([ta.approvalAuditContextForRun('r-never-registered'), ta.approvalAuditContextForRun(undefined)]))
  check('B1: the mode is read from approvalModeForRun (one source of truth, not a copy)',
    readFileSync(join(here, 'toolApproval.ts'), 'utf8').includes('approvals: approvalModeForRun(runId)'))
  // 这两个值从哪来：executeGoal 把 dispatch 的 permissionMode.approvals 与 callerSlug
  // 写进同一个 run 上下文 —— 审计行里的 approvals 与「这次 run 用的是 skip」是同一个值。
  check('B1: the run context takes its mode from the dispatch permissionMode (same value the row records)',
    /rememberRunContext\(sessionId, handle\.runId, \{[\s\S]{0,600}?approvals: permissionMode\.approvals/.test(
      readFileSync(join(here, '..', 'agentIpc.ts'), 'utf8'),
    ),
    'agentIpc no longer stores permissionMode.approvals on the run context')
  check('B1: the audit file this gate wrote really exists under <FATIAO_DATA_ROOT>/logs',
    existsSync(approveFile), approveFile)
}

// ── teardown ────────────────────────────────────────────────────────────────
delete process.env['FATIAO_APPROVAL_RULES']
mem.__resetApprovalMemoryForTest()
__resetApprovalState()
forgetRun('r-skip')
rmSync(diagRoot, { recursive: true, force: true })
console.log(`\n${failed ? 'FAILED' : 'PASSED'} (${passed} passed, ${failed} failed)`)
if (failed > 0) process.exit(1)
