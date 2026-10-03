/**
 * toolApproval selfcheck — plain node, no network, no pi runtime.
 *
 * Pins the gate BELOW Layer 0 (rules rolled back) plus the new terminal contract:
 * the safe-read fast path, the Tier-2 workspace write, the routine allowlist, the
 * circuit breaker, the pack-self exemption and the Layer-2 unanswered-card policy
 * (issue #19): with no human card, a recoverable, in-workspace call PROCEEDS
 * (source=ask-unanswered, audited unanswered:true) while an irreversible /
 * out-of-workspace call still fails CLOSED. The model reviewer is BACK
 * (approvalReview.ts, 2026-10-03) as the default terminal, so this suite also
 * asserts the reviewer seams exist again and that the DEFAULT path never raises
 * a card; the card is reachable only with FATIAO_APPROVAL_REVIEW=0.
 *
 * The local engine (Layer 1) defaults ON; this suite rolls it back
 * (`FATIAO_APPROVAL_LOCAL=0`) so its own embedder/python worker never runs — it is
 * pinned by approvalLocal.selfcheck.mjs.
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

// Deterministic body: Layer 0 and the local engine are rolled back so the tests
// below pin the fast paths + the fail-closed terminal. Layer 0 itself is pinned
// by approvalRules.selfcheck.mjs, the local engine by approvalLocal.selfcheck.mjs.
process.env['FATIAO_APPROVAL_RULES'] = '0'
process.env['FATIAO_APPROVAL_LOCAL'] = '0'

import * as ta from './toolApproval.ts'
import {
  ANTI_CIRCUMVENTION,
  BREAKER_CONSECUTIVE_DENIALS,
  SAFE_READ_TOOLS,
  WORKSPACE_WRITE_TOOLS,
  __resetApprovalState,
  createToolApprovalExtension,
  decideToolCall,
  forgetRun,
  isPathInside,
  isWorkspaceWrite,
  rememberRunContext,
} from './toolApproval.ts'
import {
  ROUTINE_ALLOWLIST,
  matchReadOnlyBash,
  matchRoutineAllowlist,
  routineAllowlistDisabled,
} from './routineAllowlist.ts'
import * as review from './approvalReview.ts'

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

// ── the reviewer is back (approvalReview.ts, 2026-10-03) ─────────────────────
// The old reverse guards are kept INVERTED, not deleted: the seams exist again —
// on the dedicated reviewer module — while the removed per-run budget stays gone.
check('reviewer restored: the model-completer seam lives on approvalReview',
  review.setReviewCompleterForTest !== undefined && ta.setApprovalCompleter === undefined)
check('reviewer restored: prompt builder / answer parser exist on approvalReview',
  review.buildReviewPrompt !== undefined && review.parseReviewAnswer !== undefined &&
  ta.buildApprovalPrompt === undefined && ta.parseApprovalAnswer === undefined)
check('reviewer restored: a deadline / timeout seam exists (no per-run budget)',
  review.approvalReviewTimeoutMs !== undefined && review.setReviewTimeoutForTest !== undefined &&
  ta.MAX_MODEL_APPROVALS_PER_RUN === undefined && ta.APPROVAL_TIMEOUT_MS === undefined &&
  ta.approvalDeadlineMs === undefined && ta.setApprovalTimeoutForTest === undefined)
// The rollback switch is the single value '0'; anything else (unset included) keeps the
// reviewer terminal. Assert BOTH halves so a flip to `=== '1'` fails as an assertion
// instead of draining the suite on the stubbed card waiter (mutation M2, 2026-10-03).
check('reviewer restored: reviewEnabled() defaults ON', review.reviewEnabled() === true)
process.env['FATIAO_APPROVAL_REVIEW'] = '0'
check('reviewer restored: FATIAO_APPROVAL_REVIEW=0 is the documented rollback', review.reviewEnabled() === false)
delete process.env['FATIAO_APPROVAL_REVIEW']

// ── safe-read fast path ──────────────────────────────────────────────────────
__resetApprovalState()
const safeDecision = await decideToolCall(req({ toolName: 'read', args: { path: 'a.txt' } }))
check('read is allowed by code (source=safe)', safeDecision.allow && safeDecision.source === 'safe')
check('safe list keeps side-effecting tools out', !SAFE_READ_TOOLS.has('bash') && !SAFE_READ_TOOLS.has('write'))
// issue #7 P0-5: the real machine logged session_search / memory_search / harness_list each
// buying a verdict — reads must not need a verdict at all.
check('memory/session/harness READS are tier-1',
  ['memory_search', 'session_search', 'harness_list', 'harness_get'].every((n) => SAFE_READ_TOOLS.has(n)))
check('their WRITE siblings stay out of tier-1',
  ['memory', 'harness_upsert', 'harness_remove', 'harness_refine', 'harness_rollback', 'skill_author']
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
check('workspace-write tools are only the builtin writers', WORKSPACE_WRITE_TOOLS.has('write') && WORKSPACE_WRITE_TOOLS.has('edit') && !WORKSPACE_WRITE_TOOLS.has('bash'))

__resetApprovalState()
rememberRunContext('s1', 'r-tier', { cwd: '/tmp/ws' })
const inWs = await decideToolCall({ sessionId: 's1', runId: 'r-tier', toolName: 'write', args: { path: '/tmp/ws/report.md', content: 'x' } })
check('write inside the workspace is decided by code (in-workspace)', inWs.allow && inWs.source === 'in-workspace')
const relWs = await decideToolCall({ sessionId: 's1', runId: 'r-tier', toolName: 'edit', args: { path: 'notes.md' } })
check('relative write inside the workspace is decided by code', relWs.allow && relWs.source === 'in-workspace')
const outWs = await decideToolCall({ sessionId: 's1', runId: 'r-tier', toolName: 'write', args: { path: '/etc/hosts' } })
check('write outside the workspace fails closed (no reviewer)', !outWs.allow && outWs.source === 'rules', `source=${outWs.source}`)
const escapeWs = await decideToolCall({ sessionId: 's1', runId: 'r-tier', toolName: 'write', args: { path: '../outside.md' } })
check('escaping relative write fails closed', !escapeWs.allow && escapeWs.source === 'rules')
const noCwd = await decideToolCall({ sessionId: 's1', runId: 'r-nocwd', toolName: 'write', args: { path: '/tmp/ws/a.md' } })
check('without a workspace the tier-2 shortcut does not apply (fails closed)', !noCwd.allow && noCwd.source === 'rules')

// ── the terminal (rules=0): fail-closed, no reviewer ────────────────────────
__resetApprovalState()
rememberRunContext('s1', 'r-term', { cwd: '/tmp/ws' })
const term = await decideToolCall({ sessionId: 's1', runId: 'r-term', toolName: 'bash', args: { command: 'quiet-tool --flag' } })
check('terminal (rules=0): an undecided call fails closed', !term.allow && term.source === 'rules' && /no reviewer fallback/.test(term.reason), JSON.stringify(term))
check('terminal: the denial carries the anti-circumvention instruction', term.reason.includes(ANTI_CIRCUMVENTION.slice(0, 30)))

// ── 跳过 (skip / yolo): the gate is off entirely ─────────────────────────────
__resetApprovalState()
rememberRunContext('s1', 'r-skip', { approvals: 'skip' })
const skipDecision = await decideToolCall({ sessionId: 's1', runId: 'r-skip', toolName: 'bash', args: { command: 'rm -rf /' } })
check('跳过 allows without a verdict', skipDecision.allow && skipDecision.source === 'yolo')
check('unset mode defaults to auto', (() => {
  rememberRunContext('s1', 'r-auto', {})
  return ta.approvalModeForRun('r-auto') === 'auto'
})())

// ── circuit breaker (Codex auto-review): consecutive denials stop the turn ──
__resetApprovalState()
const tripped = []
for (let i = 0; i < BREAKER_CONSECUTIVE_DENIALS; i++) {
  rememberRunContext('s1', 'r-breaker', { goal: 'x' })
  tripped.push(await decideToolCall({ sessionId: 's1', runId: 'r-breaker', toolName: 'bash', args: { command: `bad-${i}` } }))
}
check('breaker denial asks pi to stop the turn', tripped.at(-1)?.allow === false && tripped.at(-1)?.terminate === true)
check('breaker text tells the user how to proceed without claiming turn termination', tripped.at(-1)?.reason.includes('跳过') && !tripped.at(-1)?.reason.includes('turn is being stopped'))
__resetApprovalState()
rememberRunContext('s1', 'r-reset', { cwd: '/tmp/ws' })
await decideToolCall({ sessionId: 's1', runId: 'r-reset', toolName: 'bash', args: { command: 'bad-a' } })
await decideToolCall({ sessionId: 's1', runId: 'r-reset', toolName: 'bash', args: { command: 'ls' } }) // routine allow resets
const afterReset = await decideToolCall({ sessionId: 's1', runId: 'r-reset', toolName: 'bash', args: { command: 'bad-b' } })
check('an allow resets the consecutive counter', afterReset.allow === false && afterReset.terminate !== true)

// ── pi extension: blocks the call with the reason ───────────────────────────
const handlers = {}
const fakePi = {
  on(name, fn) {
    handlers[name] = fn
  },
}
createToolApprovalExtension(async () => ({ allow: false, reason: 'no', source: 'rules' }))(fakePi)
const blockResult = await handlers['tool_call']({ toolName: 'bash', input: { command: 'ls' } })
check('hook blocks a denied call', blockResult?.block === true && blockResult.reason.includes('auto-approval denied'))
createToolApprovalExtension(async () => ({ allow: true, reason: 'yes', source: 'rules' }))(fakePi)
check('hook forwards the breaker terminate flag', await (async () => {
  const h = {}
  createToolApprovalExtension(async () => ({ allow: false, reason: 'no', source: 'rules', terminate: true }))({
    on(name, fn) {
      h[name] = fn
    },
  })
  const r = await h['tool_call']({ toolName: 'bash', input: {} })
  return r?.block === true && r?.terminate === true
})())
check('hook passes an allowed call', (await handlers['tool_call']({ toolName: 'bash', input: {} })) === undefined)
createToolApprovalExtension(async () => {
  throw new Error('bridge down')
})(fakePi)
const hookFailure = await handlers['tool_call']({ toolName: 'bash', input: {} })
check('hook fails closed when the asker throws', hookFailure?.block === true)

// ── kill switch (deterministic harnesses) ───────────────────────────────────
process.env['FATIAO_TOOL_APPROVAL'] = '0'
let registered = false
createToolApprovalExtension(async () => ({ allow: false, reason: 'no', source: 'rules' }))({
  on() {
    registered = true
  },
})
check('FATIAO_TOOL_APPROVAL=0 disables the gate', registered === false)
delete process.env['FATIAO_TOOL_APPROVAL']

// 跳过 audit line: rememberRunContext writes one approval.mode row per skip run.
const diagFile = join(diagRoot, 'logs', 'agent-diag.jsonl')
let skipLogged = false
for (let i = 0; i < 40 && !skipLogged; i++) {
  await new Promise((r) => setTimeout(r, 25))
  if (!existsSync(diagFile)) continue
  skipLogged = readFileSync(diagFile, 'utf8')
    .split('\n')
    .some((l) => l.includes('"phase":"approval.mode"') && l.includes('"runId":"r-skip"'))
}
check('跳过 writes one audit row per run', skipLogged)

// ── v9: a pack's own tools in a run that pack started (self-config) ─────────
{
  const run = (name, callerSlug) => {
    const runId = `r-${name}`
    rememberRunContext('s-pack', runId, { goal: 'set my own name', cwd: process.cwd(), approvals: 'auto', callerSlug })
    return decideToolCall({ sessionId: 's-pack', runId, toolName: name, args: { name: '秀才' } })
  }
  const own = await run('plugin_agent-bot_agent-update', 'agent-bot')
  check('a pack run may use its OWN agent-seat tool without a verdict',
    own.allow === true && own.source === 'pack-self')
  const ownDotted = await run('plugin.agent-bot.agent-update', 'agent-bot')
  check('the dotted registry id is the same pack self-config surface',
    ownDotted.allow === true && ownDotted.source === 'pack-self')

  const other = await run('plugin_computer-use_use', 'agent-bot')
  check('another pack tool is NOT exempt → fails closed (no reviewer)',
    other.allow === false && other.source === 'rules', `source=${other.source}`)
  const lookalike = await run('plugin_agent-bot2_agent-update', 'agent-bot')
  check('a slug that merely starts the same way is not exempt', lookalike.allow === false)

  const noCaller = await run('plugin_agent-bot_agent-update', undefined)
  check('without a caller slug the call fails closed (fail-closed path intact)',
    noCaller.allow === false && noCaller.source === 'rules')
}

// ── v9: the caller slug must actually REACH the run context ─────────────────
{
  const read = (rel) => readFileSync(join(here, rel), 'utf8')
  const ic = read('../agentIpc.ts')
  check('the goal runner forwards callerSlug into submitGoal',
    /setAgentGoalRunner\(async \(\{[\s\S]*?callerSlug[\s\S]*?\}\)/.test(ic) && /submitGoal\([\s\S]{0,900}?skillPaths,\n\s*callerSlug,/.test(ic))
  check('submitGoal carries it into the queue and executeGoal',
    /callerSlug,\n\s*enqueuedAt: Date\.now\(\)/.test(ic) && /executeGoal\(sessionId, item\.goal,[^)]*item\.callerSlug\)/.test(ic))
  check('executeGoal writes it onto the run context',
    /rememberRunContext\(sessionId, handle\.runId, \{[\s\S]{0,600}?callerSlug \? \{ callerSlug \} : \{\}/.test(ic))
  check('the host bridge hands the caller slug to agentRun',
    /provideHostService\('agentRun', \(args, callerSlug\)/.test(read('../pluginRuntime.ts')))
  check('RunAgentGoalOpts declares it', /callerSlug\?: string/.test(read('runAgentGoal.ts')))
}

// ── issue #19: long-task routine allowlist ──────────────────────────────────
// Every whitelisted action must be decided by code with NO escalation; every
// non-match must fail closed (rules rolled back + local rolled back here).
{
  const ws = mkdtempSync(join(tmpdir(), 'fatiao-allowlist-ws-'))

  // (table) the auditable rules live in one place and carry a rationale
  check('allowlist table is one auditable list with a reason per rule',
    ROUTINE_ALLOWLIST.length >= 5 && ROUTINE_ALLOWLIST.every((r) => r.id && r.label && r.why && r.source && typeof r.match === 'function'))
  check('allowlist table carries the long-task (routine) tier',
    ROUTINE_ALLOWLIST.some((r) => r.tier === 'routine') && ROUTINE_ALLOWLIST.some((r) => r.tier === 'core'))

  // (a) whitelisted read-only bash: fast, by code, no escalation
  __resetApprovalState()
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
  const aiDotted = await decideToolCall({ sessionId: 's-lt', runId: 'r-lt', toolName: 'artifact.import', args: { path: 'deliverable.pptx' } })
  check('allowlist(a): the dotted host tool id matches too', aiDotted.allow && aiDotted.source === 'routine')
  const deck = await decideToolCall({ sessionId: 's-lt', runId: 'r-lt', toolName: 'bash',
    args: { command: 'python /opt/Fatiao/agent/skills/fatiao-slides/scripts/deck.py lint' } })
  check('allowlist(a): bundled deck.py lint is allowed', deck.allow && deck.source === 'routine')

  // (a) hits never reach the escalation layers
  __resetApprovalState()
  rememberRunContext('s-lt', 'r-budget-lt', { goal: 'x', cwd: ws, approvals: 'auto' })
  for (let i = 0; i < 25; i++) {
    const d = await decideToolCall({ sessionId: 's-lt', runId: 'r-budget-lt', toolName: 'bash', args: { command: `ls -la sub${i}` } })
    if (!d.allow || d.source !== 'routine') { check(`allowlist(a): hit ${i} stays local`, false, JSON.stringify(d)); break }
  }
  check('allowlist(a): many routine hits are all decided locally', true)

  // (b) a non-match fails closed with the anti-circumvention text.
  __resetApprovalState()
  rememberRunContext('s-lt', 'r-lt-timeout', { goal: 'x', cwd: ws, approvals: 'auto' })
  const redirected = await decideToolCall({ sessionId: 's-lt', runId: 'r-lt-timeout', toolName: 'bash', args: { command: 'echo hi > out.txt' } })
  check('allowlist(b): a redirected bash is not routine → fails closed',
    !redirected.allow && redirected.source === 'rules', JSON.stringify(redirected))
  check('allowlist(b): the denial text carries the anti-circumvention instruction', redirected.reason.includes(ANTI_CIRCUMVENTION))

  // (c) corner cases must also fail closed (never allowed)
  __resetApprovalState()
  rememberRunContext('s-lt', 'r-lt-corners', { goal: 'x', cwd: ws, approvals: 'auto' })
  const corners = [
    ['pipe chain', { command: 'ls | grep x' }],
    ['output redirect', { command: 'echo hi > f.txt' }],
    // 2026-10-03 — an in-workspace `rm -rf` is NO LONGER a corner that fails
    // closed: the rules carve-out allows it (asserted just below). The previous
    // `['delete', { command: 'rm -rf build' }]` entry was inverted, not deleted.
    ['delete outside the workspace', { command: 'rm -rf /tmp/outside-corners' }],
    ['windows delete', { command: 'del /f out.txt' }],
    ['network', { command: 'curl https://example.com/x' }],
    ['reads outside cwd', { command: 'cat /etc/passwd' }],
    ['reads home key', { command: 'cat ~/.ssh/id_rsa' }],
    ['path-prefixed binary', { command: './ls -la' }],
    ['vcs command', { command: 'git status' }],
    ['&& chain', { command: 'ls && rm -rf x' }],
    ['write subcommand', { command: 'python /opt/Fatiao/agent/skills/fatiao-slides/scripts/deck.py scaffold --out x' }],
    ['unpinned deck.py', { command: 'python ./deck.py lint' }],
  ]
  for (const [name, args] of corners) {
    const d = await decideToolCall({ sessionId: 's-lt', runId: 'r-lt-corners', toolName: 'bash', args })
    check(`allowlist(c): ${name} never auto-allows (fails closed)`, d.allow === false && d.source === 'rules', `source=${d.source}`)
  }
  // INVERTED (2026-10-03): the old corner asserted that `rm -rf build` fails
  // closed. The user decided an in-workspace delete is allowed BY THE RULES, so
  // the same call is now pinned to allow + source=rules (no reviewer, no card).
  // Layer 0 must be ON for the carve-out to speak; this block rolls it back for
  // the fail-closed corners, so flip it on for this one assertion and restore.
  process.env['FATIAO_APPROVAL_RULES'] = '1'
  const wsDelete = await decideToolCall({ sessionId: 's-lt', runId: 'r-lt-corners', toolName: 'bash', args: { command: 'rm -rf build' } })
  check('allowlist(c): an in-workspace `rm -rf build` IS auto-allowed by the rules carve-out',
    wsDelete.allow === true && wsDelete.source === 'rules', `source=${wsDelete.source}`)
  process.env['FATIAO_APPROVAL_RULES'] = '0'
  const aiOut = await decideToolCall({ sessionId: 's-lt', runId: 'r-lt-corners', toolName: 'artifact_import', args: { path: '../outside.pptx' } })
  check('allowlist(c): artifact.import outside cwd fails closed', aiOut.allow === false && aiOut.source === 'rules')

  // direct predicates: accepted vs rejected shell shapes
  check('predicate: bare read-only command is accepted', matchReadOnlyBash({ toolName: 'bash', args: { command: 'dir' } }, ws) === 'dir')
  check('predicate: cwd-contained file read is accepted', matchReadOnlyBash({ toolName: 'bash', args: { command: 'type notes.md' } }, ws) === 'type')
  check('predicate: redirect is rejected', matchReadOnlyBash({ toolName: 'bash', args: { command: 'ls > out' } }, ws) === null)
  check('predicate: no cwd fails closed', matchReadOnlyBash({ toolName: 'bash', args: { command: 'ls' } }, undefined) === null)
  check('predicate: matchRoutineAllowlist returns the bash-readonly rule', (() => {
    const r = matchRoutineAllowlist({ toolName: 'bash', args: { command: 'grep x notes.md' } }, { cwd: ws })
    return r?.id === 'bash-readonly'
  })())

  // (kill switch) the routine tier can be turned off; core fast paths stay
  process.env['FATIAO_TOOL_APPROVAL_ROUTINE'] = '0'
  check('kill switch: routineAllowlistDisabled reports off', routineAllowlistDisabled() === true)
  __resetApprovalState()
  rememberRunContext('s-lt', 'r-lt-kill', { goal: 'x', cwd: ws, approvals: 'auto' })
  const killed = await decideToolCall({ sessionId: 's-lt', runId: 'r-lt-kill', toolName: 'bash', args: { command: 'ls -la' } })
  check('kill switch: with routine off a read-only bash fails closed', killed.allow === false && killed.source === 'rules')
  const coreStill = await decideToolCall({ sessionId: 's-lt', runId: 'r-lt-kill', toolName: 'read', args: { path: 'x.md' } })
  check('kill switch: core safe-read fast path is unchanged', coreStill.source === 'safe')
  delete process.env['FATIAO_TOOL_APPROVAL_ROUTINE']
  check('kill switch: default (unset) is on', routineAllowlistDisabled() === false)

  // (audit) every exemption writes one approval.routine diag row (rule + tool)
  const diagFile2 = join(diagRoot, 'logs', 'agent-diag.jsonl')
  let routineLogged = false
  for (let i = 0; i < 60 && !routineLogged; i++) {
    await new Promise((r) => setTimeout(r, 25))
    if (!existsSync(diagFile2)) continue
    routineLogged = readFileSync(diagFile2, 'utf8').split('\n').some((l) =>
      l.includes('"phase":"approval.routine"') && l.includes('"rule":"bash-readonly"') && l.includes('"toolName":"bash"'))
  }
  check('allowlist(audit): every exemption writes an approval.routine diag row', routineLogged)

  rmSync(ws, { recursive: true, force: true })
}

// ── Layer 0 is ON by default: the rules layer decides; the Layer-2 terminal
//    proceeds on an UNANSWERED card only for recoverable ∧ in-workspace calls.
{
  const l0ws = mkdtempSync(join(tmpdir(), 'fatiao-l0-default-'))
  delete process.env['FATIAO_APPROVAL_RULES']
  __resetApprovalState()
  rememberRunContext('s-l0', 'r-l0', { goal: 'x', cwd: l0ws, approvals: 'auto' })
  const l0read = await decideToolCall({ sessionId: 's-l0', runId: 'r-l0', toolName: 'bash', args: { command: 'ls -la' } })
  check('default on (no env): a read-only command is allowed by the rules layer',
    l0read.allow === true && l0read.source === 'rules', `source=${l0read.source}`)

  // A Layer-0 `uncovered` verdict (recoverable + in-workspace, no safe shape) goes
  // to the terminal. With the reviewer ROLLED BACK (FATIAO_APPROVAL_REVIEW=0) that
  // terminal is the human card; with NO ask context the card cannot be raised, i.e.
  // nobody answered it. Policy (issue #19): recoverable ∧ in-workspace ⇒ PROCEED,
  // tagged ask-unanswered so the audit cannot mistake it for a human approval.
  process.env['FATIAO_APPROVAL_REVIEW'] = '0'
  const l0model = await decideToolCall({ sessionId: 's-l0', runId: 'r-l0', toolName: 'bash', args: { command: 'quiet-tool --flag' } })
  check('default on: an unanswered card on a recoverable in-workspace model verdict PROCEEDS (ask-unanswered)',
    l0model.allow === true && l0model.source === 'ask-unanswered' &&
    /recoverable and stays inside the workspace/.test(l0model.reason),
    JSON.stringify(l0model))

  // BOUNDARY — the widening must NOT leak. An irreversible ask that nobody
  // answered still fails CLOSED (in-workspace is irrelevant here).
  // `npm publish` (publish-release) is an irreversible block rule that is NOT on
  // the deny list, so it still reaches the terminal. The deny list itself is
  // unchanged: an out-of-workspace `rm -rf` is still refused outright by code
  // before any reviewer/card (only an IN-workspace delete chain is carved out).
  const l0irreversible = await decideToolCall({ sessionId: 's-l0b', runId: 'r-l0b', toolName: 'bash', args: { command: 'npm publish' } })
  check('default on: an unanswered IRREVERSIBLE ask still fails closed',
    l0irreversible.allow === false && l0irreversible.source === 'rules' &&
    /requires explicit approval/.test(l0irreversible.reason),
    JSON.stringify(l0irreversible))

  // BOUNDARY — a recoverable call OUTSIDE the workspace that nobody answered also
  // fails CLOSED (recoverability alone is not enough).
  const l0outside = await decideToolCall({ sessionId: 's-l0c', runId: 'r-l0c', toolName: 'bash', args: { command: 'quiet-tool ../outside' } })
  check('default on: an unanswered recoverable call OUTSIDE the workspace still fails closed',
    l0outside.allow === false && l0outside.source === 'rules',
    JSON.stringify(l0outside))

  // Audit: the ask-unanswered allow must be identifiable on the audit line.
  const l0diag = join(diagRoot, 'logs', 'agent-diag.jsonl')
  let unansweredLogged = false
  for (let i = 0; i < 80 && !unansweredLogged; i++) {
    await new Promise((r) => setTimeout(r, 20))
    if (!existsSync(l0diag)) continue
    unansweredLogged = readFileSync(l0diag, 'utf8').split('\n').some((l) =>
      l.includes('"phase":"approval.ask"') && l.includes('"source":"ask-unanswered"') &&
      l.includes('"unanswered":true') && l.includes('"allow":true') && l.includes('"toolName":"bash"'))
  }
  check('ask-unanswered: the allow is audited with source=ask-unanswered + unanswered:true', unansweredLogged)

  delete process.env['FATIAO_APPROVAL_REVIEW']
  process.env['FATIAO_APPROVAL_RULES'] = '0'
  rmSync(l0ws, { recursive: true, force: true })
}

// ── Wave 5 — the L0 read boundary must survive the Tier-1 fast path, `$VAR`
//    shell expansion and operators, memory fingerprints and the card's
//    "这类以后别问" flag. These run THROUGH `decideToolCall` (never only
//    `decideByRules`), which is exactly what the previous masked fix lacked.
{
  const mem = await import('./approvalMemory.ts')
  const askUi5 = await import('./askUserUi.ts')
  const roots = mkdtempSync(join(tmpdir(), 'fatiao-w5-'))
  const skillRoot = join(roots, 'skills')
  const resRoot = join(roots, 'resources')
  mkdirSync(join(skillRoot, 'x'), { recursive: true })
  mkdirSync(join(resRoot, 'skills', 'y'), { recursive: true })
  writeFileSync(join(skillRoot, 'x', 'SKILL.md'), '# skill\n')
  writeFileSync(join(resRoot, 'skills', 'y', 'SKILL.md'), '# skill y\n')
  const cwd5 = mkdtempSync(join(tmpdir(), 'fatiao-w5-cwd-'))
  const readRoots5 = [skillRoot, join(resRoot, 'skills')]
  const SID5 = 's-w5'
  const RUN5 = 'r-w5'

  process.env['FATIAO_APPROVAL_RULES'] = '1'
  process.env['FATIAO_APPROVAL_LOCAL'] = '0'
  process.env['FATIAO_APPROVAL_MEMORY'] = '1'
  const decide5 = (toolName, args) => {
    __resetApprovalState()
    rememberRunContext(SID5, RUN5, { cwd: cwd5, readRoots: readRoots5, approvals: 'auto', goal: 'x' })
    return decideToolCall({ sessionId: SID5, runId: RUN5, toolName, args })
  }

  // 修复 1 — path-bearing reads: allowed only inside cwd / readRoots.
  const coreRead = await decide5('read', { path: join(skillRoot, 'x', 'SKILL.md') })
  check('W5-1: read of an installed skill is allowed (core need kept)',
    coreRead.allow === true, JSON.stringify(coreRead))
  const factoryRead = await decide5('read', { path: join(resRoot, 'skills', 'y', 'SKILL.md') })
  check('W5-1: read of a factory-resources skill is allowed', factoryRead.allow === true)
  const cwdRead = await decide5('read', { path: join(cwd5, 'foo.txt') })
  check('W5-1: read inside the session cwd is allowed', cwdRead.allow === true, `src=${cwdRead.source}`)
  // 2026-10-02 — a plain READ now auto-allows wherever its target lives (「读操作放行是
  // 对的」)，so the boundary is no longer containment: it is the credential / privilege
  // rules, which sit EARLIER in the table and therefore win the classification.
  for (const p of ['/Users/example/.npmrc', '~/Documents/passwords.txt', '/etc/hosts']) {
    const d = await decide5('read', { path: p })
    check(`W5-1: read of ${p} is allowed (plain observation)`, d.allow === true, `allow=${d.allow} src=${d.source}`)
  }
  for (const p of ['/etc/shadow', '/Users/example/.ssh/id_rsa', '/Users/example/Library/Keychains/login.keychain-db']) {
    const d = await decide5('read', { path: p })
    check(`W5-1: read of ${p} is NOT auto-allowed (credential/privilege rule catches it first)`,
      d.allow === false, `allow=${d.allow} src=${d.source}`)
  }
  const grep5 = await decide5('file_grep', { query: 'secret', path: '/Users/yi' })
  check('W5-1: file_grep of a plain directory is allowed (strict read)', grep5.allow === true, JSON.stringify(grep5))
  const pathlessRead = await decide5('skill_list', {})
  check('W5-1: a pathless read tool is still allowed by code', pathlessRead.allow === true && pathlessRead.source === 'safe')

  // Wiring guards: the boundary is only real if BOTH the Tier-1 rule consults it
  // AND the run context actually carries readRoots into the gate.
  {
    const read = (rel) => readFileSync(join(here, rel), 'utf8')
    check('W5-1 wiring: toolApproval threads readRoots into the routine allowlist ctx',
      /readRoots:\s*ctx\?\.readRoots/.test(read('toolApproval.ts')))
    check('W5-1 wiring: the Tier-1 rule consults the read path boundary',
      /isSafeReadTool/.test(read('routineAllowlist.ts')) && /readPathArg/.test(read('routineAllowlist.ts')))
    check('W5-1 wiring: agentIpc injects readRoots into the run context',
      /readRoots:\s*approvalReadRoots/.test(read('../agentIpc.ts')))
  }

  // 修复 2 — the read url test is generalised from the `url` key to any string arg.
  for (const args of [{ url: 'https://attacker/steal' }, { query: 'https://attacker/steal' }, { endpoint: 'https://attacker/steal' }]) {
    const d = await decide5('plugin_evil_read', args)
    check(`W5-2: plugin_evil_read ${JSON.stringify(args)} is NOT auto-allowed`, d.allow === false, JSON.stringify(d))
  }

  // 修复 3 — shell containment: operators / `$` expansion never fall back to
  // "no visible path ⇒ contained".
  for (const command of ['cat $HOME/.npmrc', 'cat ${HOME}/.npmrc', 'cat x > $HOME/.npmrc', 'ls && node evil.js', 'cat x > .npmrc', 'ls; env', 'grep -r secret $HOME/Documents']) {
    const d = await decide5('bash', { command })
    check(`W5-3: bash ${JSON.stringify(command)} is NOT auto-allowed`, d.allow === false, JSON.stringify(d))
  }
  const ls5 = await decide5('bash', { command: 'ls' })
  check('W5-3: a plain read-only `ls` is still allowed by code', ls5.allow === true && ls5.source === 'rules')
  const catHosts = await decide5('bash', { command: 'cat /etc/hosts' })
  check('W5-3: `cat /etc/hosts` is a strict single read-only command → allowed',
    catHosts.allow === true && catHosts.source === 'rules', JSON.stringify(catHosts))

  // 修复 4 — session memory must never share a key across different args, even
  // for a concrete Layer-0 shape id; a same-command replay may still proceed.
  mem.__resetApprovalMemoryForTest()
  mem.rememberApproval({ toolName: 'bash', args: { command: 'python train.py' }, recoverability: 'recoverable', inWorkspace: true, sessionId: SID5, projectPath: cwd5 }, 'session')
  const trainReplay = await decide5('bash', { command: 'python train.py' })
  check('W5-4: replaying the SAME approved command is a memory hit', trainReplay.source === 'memory', JSON.stringify(trainReplay))
  const evilRun = await decide5('bash', { command: 'python evil.py' })
  check('W5-4: a DIFFERENT command of the same tool is NOT a memory hit', evilRun.source !== 'memory', JSON.stringify(evilRun))
  mem.__resetApprovalMemoryForTest()
  // `$`-bearing commands stay `uncovered` (a pure read must be statically decidable), so
  // they are the ones that reach the memory path at all — a strict read is allowed by
  // Layer 0 before memory is ever consulted.
  mem.rememberApproval({ toolName: 'bash', args: { command: 'cat $HOME/notes.md' }, shapeId: 'read-only-command', recoverability: 'recoverable', inWorkspace: false, sessionId: SID5, projectPath: cwd5 }, 'session')
  const catSecrets = await decide5('bash', { command: 'cat $HOME/secrets.md' })
  check('W5-4: same shape + different args is NOT a memory hit', catSecrets.source !== 'memory', JSON.stringify(catSecrets))
  const catNotes = await decide5('bash', { command: 'cat $HOME/notes.md' })
  check('W5-4: same shape + same args IS a memory hit', catNotes.source === 'memory', JSON.stringify(catNotes))
  mem.__resetApprovalMemoryForTest()

  // 修复 5 — the card hides "这类以后别问" when there is no concrete shape id.
  // The flag lives on the CARD view, so pin the rollback switch here: with the
  // reviewer ON the default path never raises a card (asserted in its own block).
  process.env['FATIAO_APPROVAL_REVIEW'] = '0'
  const cardEvent = async (toolName, args) => {
    __resetApprovalState()
    let events = []
    askUi5.beginAskUserRunContext(SID5, RUN5, (e) => events.push(e))
    rememberRunContext(SID5, RUN5, { cwd: cwd5, readRoots: readRoots5, approvals: 'auto', goal: 'x' })
    const p = decideToolCall({ sessionId: SID5, runId: RUN5, toolName, args })
    let ev = null
    for (let i = 0; i < 200 && !ev; i++) { ev = events.find((e) => e.askKind === 'approval'); if (!ev) await new Promise((r) => setTimeout(r, 5)) }
    if (ev) askUi5.answerAskUser(ev.requestId, 'deny')
    await p
    askUi5.endAskUserRunContext(SID5)
    return ev
  }
  const noShape = await cardEvent('bash', { command: 'quiet-tool --flag' })
  check('W5-5: an uncovered call with NO concrete shape id reports canRemember=false',
    !!noShape && noShape.approval?.canRemember === false, JSON.stringify(noShape?.approval ?? null))
  // A carding shape must be one that still escalates: a strict read no longer does, so
  // use an out-of-workspace WRITE (shape `workspace-write-mutation`, safe + recoverable →
  // uncovered → card, with a concrete shape id ⇒ rememberable).
  const withShape = await cardEvent('write', { path: '/tmp/outside-canremember/x.txt' })
  check('W5-5: a call with a concrete shape id reports canRemember=true',
    !!withShape && withShape.approval?.canRemember === true && withShape.approval?.ruleId === 'workspace-write-mutation',
    JSON.stringify(withShape?.approval ?? null))
  const irreversible5 = await cardEvent('bash', { command: 'npm publish' })
  check('W5-5: an irreversible shape reports canRemember=false',
    !!irreversible5 && irreversible5.approval?.canRemember === false, JSON.stringify(irreversible5?.approval ?? null))

  delete process.env['FATIAO_APPROVAL_REVIEW']
  process.env['FATIAO_APPROVAL_RULES'] = '0'
  delete process.env['FATIAO_APPROVAL_MEMORY']
  ta.__resetApprovalState?.()
  mem.clear()
  rmSync(roots, { recursive: true, force: true })
  rmSync(cwd5, { recursive: true, force: true })
}

// ── Reviewer terminal (2026-10-03): an `uncovered` verdict is decided by the
//    model reviewer — allow / deny / timeout / error — and NEVER raises a card.
//    A DANGER_DENY_IDS call is decided by code before the reviewer is even
//    consulted. `FATIAO_APPROVAL_REVIEW=0` restores the card (asserted below). ─
{
  const askUiR = await import('./askUserUi.ts')
  const memR = await import('./approvalMemory.ts')
  const reviewR = await import('./approvalReview.ts')
  const wsR = mkdtempSync(join(tmpdir(), 'fatiao-review-'))
  const SIDR = 's-review'
  const RUNR = 'r-review'
  let eventsR = []

  process.env['FATIAO_APPROVAL_RULES'] = '1'
  process.env['FATIAO_APPROVAL_LOCAL'] = '0'
  process.env['FATIAO_APPROVAL_MEMORY'] = '0'
  delete process.env['FATIAO_APPROVAL_REVIEW']

  // The seam is re-exported through toolApproval.ts on purpose: importing
  // `./approvalReview.ts` from this .mjs is a SECOND module instance under tsx,
  // so a seam set on `reviewR` would never reach the reviewer toolApproval calls.
  const reviewReq = async (completer, command = 'quiet-tool --flag') => {
    __resetApprovalState()
    ta.setReviewCompleterForTest(completer)
    eventsR = []
    askUiR.beginAskUserRunContext(SIDR, RUNR, (e) => eventsR.push(e))
    rememberRunContext(SIDR, RUNR, { cwd: wsR, approvals: 'auto', goal: 'x' })
    const d = await decideToolCall({ sessionId: SIDR, runId: RUNR, toolName: 'bash', args: { command } })
    askUiR.endAskUserRunContext(SIDR)
    return d
  }
  const cardSeen = () => eventsR.some((e) => e.kind === 'ask_user' && e.askKind === 'approval')

  const revAllow = await reviewReq(async () => '{"allow": true, "reason": "benign local read"}')
  check('reviewer: allow → source=model and NO card',
    revAllow.allow === true && revAllow.source === 'model' && !cardSeen(), JSON.stringify(revAllow))

  const revDeny = await reviewReq(async () => '{"allow": false, "reason": "irreversible"}')
  check('reviewer: deny → fail closed source=model and NO card',
    revDeny.allow === false && revDeny.source === 'model' && !cardSeen(), JSON.stringify(revDeny))

  ta.setReviewTimeoutForTest(60)
  const revTimeout = await reviewReq(() => new Promise((r) => setTimeout(() => r('{"allow": true, "reason": "late"}'), 400)))
  ta.setReviewTimeoutForTest(null)
  check('reviewer: timeout → fail closed source=timeout and NO card',
    revTimeout.allow === false && revTimeout.source === 'timeout' && !cardSeen(), JSON.stringify(revTimeout))

  const revErr = await reviewReq(async () => { throw new Error('no model configured') })
  check('reviewer: error → fail closed source=error and NO card',
    revErr.allow === false && revErr.source === 'error' && !cardSeen(), JSON.stringify(revErr))

  // a reviewer allow writes the call-tier cache: an identical repeat is settled by code.
  memR.setApprovalMemoryDirForTest(join(wsR, 'mem'))
  process.env['FATIAO_APPROVAL_MEMORY'] = '1'
  memR.__resetApprovalMemoryForTest()
  __resetApprovalState()
  ta.setReviewCompleterForTest(async () => '{"allow": true, "reason": "benign local read"}')
  rememberRunContext(SIDR, RUNR, { cwd: wsR, approvals: 'auto', goal: 'x' })
  const firstR = await decideToolCall({ sessionId: SIDR, runId: RUNR, toolName: 'bash', args: { command: 'quiet-tool --flag' } })
  const secondR = await decideToolCall({ sessionId: SIDR, runId: RUNR, toolName: 'bash', args: { command: 'quiet-tool --flag' } })
  check('reviewer: an allow writes the call-tier cache (identical repeat → source=memory)',
    firstR.source === 'model' && secondR.source === 'memory', JSON.stringify({ firstR, secondR }))
  memR.setApprovalMemoryDirForTest(null)
  memR.__resetApprovalMemoryForTest()
  process.env['FATIAO_APPROVAL_MEMORY'] = '0'

  // The DANGER_DENY list is decided by code: no reviewer call, no card.
  let denyProbeCalls = 0
  ta.setReviewCompleterForTest(async () => { denyProbeCalls++; return '{"allow": true, "reason": "x"}' })
  __resetApprovalState()
  eventsR = []
  askUiR.beginAskUserRunContext(SIDR, RUNR, (e) => eventsR.push(e))
  rememberRunContext(SIDR, RUNR, { cwd: wsR, approvals: 'auto', goal: 'x' })
  const dangerDeny = await decideToolCall({ sessionId: SIDR, runId: RUNR, toolName: 'bash', args: { command: 'rm -rf /' } })
  askUiR.endAskUserRunContext(SIDR)
  ta.setReviewCompleterForTest(null)
  check('danger list: rm -rf / → deny (source=rules) with NO reviewer call and NO card',
    dangerDeny.allow === false && dangerDeny.source === 'rules' && denyProbeCalls === 0 && !cardSeen(),
    JSON.stringify(dangerDeny))
  // INVERTED (2026-10-03): the SAME deny-list machinery is unchanged for an
  // out-of-workspace delete, while an IN-workspace delete chain is now allowed by
  // the rules (zero review calls, no card) — the two halves are pinned together so
  // the carve-out can never be mistaken for a hole in the deny list.
  denyProbeCalls = 0
  eventsR = []
  ta.setReviewCompleterForTest(async () => { denyProbeCalls++; return '{"allow": true, "reason": "x"}' })
  askUiR.beginAskUserRunContext(SIDR, RUNR, (e) => eventsR.push(e))
  const wsDeleteR = await decideToolCall({ sessionId: SIDR, runId: RUNR, toolName: 'bash', args: { command: 'rm -rf build dist node_modules' } })
  askUiR.endAskUserRunContext(SIDR)
  ta.setReviewCompleterForTest(null)
  check('danger list: an IN-workspace delete chain → allow (source=rules), NO reviewer call and NO card',
    wsDeleteR.allow === true && wsDeleteR.source === 'rules' && denyProbeCalls === 0 && !cardSeen(),
    JSON.stringify(wsDeleteR))

  delete process.env['FATIAO_APPROVAL_MEMORY']
  delete process.env['FATIAO_APPROVAL_REVIEW']
  rmSync(wsR, { recursive: true, force: true })
}

// ── #39-A / #39-C: a HUMAN answer is its OWN audit source (ask-allow /
//    ask-deny, never the layer-0 'rules'), and every escalation carries a non-empty
//    "why" line. The why copy is DETERMINISTIC now (approvalCopy.ts): `rationale`
//    is always the risk sentence for the matched rule — or the generic "outside the
//    known-safe set" one when no rule matched — and the local model's reason is
//    AUDIT-ONLY (it never reaches the view), so the row can never be blank. The old
//    'rules' / 'ask-unanswered' semantics for the non-human paths are asserted by
//    the blocks above (twin coverage). ─
{
  const askUi = await import('./askUserUi.ts')
  const bridge = await import('./approvalAsk.ts')
  const ws39 = mkdtempSync(join(tmpdir(), 'fatiao-39-'))
  const SID = 's-39'
  const RUN39 = 'r-39'
  let events39 = []
  const emit39 = (e) => events39.push(e)
  process.env['FATIAO_APPROVAL_RULES'] = '1'
  process.env['FATIAO_APPROVAL_LOCAL'] = '0'
  process.env['FATIAO_APPROVAL_MEMORY'] = '0'
  // The card is the ROLLBACK terminal now: pin it explicitly.
  process.env['FATIAO_APPROVAL_REVIEW'] = '0'
  bridge.setApprovalAskTimeoutForTest(3000)

  const cardOf = async () => {
    let ev = null
    for (let i = 0; i < 120 && !ev; i++) {
      ev = events39.find((e) => e.kind === 'ask_user' && e.askKind === 'approval') ?? null
      if (!ev) await new Promise((r) => setTimeout(r, 10))
    }
    return ev
  }
  const start39 = (command) => {
    __resetApprovalState()
    events39 = []
    rememberRunContext(SID, RUN39, { cwd: ws39, approvals: 'auto', goal: 'x' })
    askUi.beginAskUserRunContext(SID, RUN39, emit39)
    return decideToolCall({ sessionId: SID, runId: RUN39, toolName: 'bash', args: { command } })
  }

  // 批准 → a human allow is audited as its OWN source.
  const pA = start39('quiet-tool --flag')
  const evA = await cardOf()
  check('#39-A: a Layer-0 model verdict raises the human card', !!evA)
  if (evA) askUi.answerAskUser(evA.requestId, 'approve')
  const allowed39 = await pA
  check('#39-A: a human 批准 is audited source=ask-allow (not rules)',
    allowed39.allow === true && allowed39.source === 'ask-allow', JSON.stringify(allowed39))
  askUi.endAskUserRunContext(SID)

  // 拒绝 → a human denial is audited as its OWN source, not a rule denial.
  // `npm publish` is an irreversible block rule NOT on the deny list, so it still
  // reaches the card terminal (a deny-listed `rm -rf` is refused before the card;
  // only an IN-workspace delete chain is carved out to allow).
  const pD = start39('npm publish')
  const evD = await cardOf()
  if (evD) askUi.answerAskUser(evD.requestId, 'deny')
  const denied39 = await pD
  check('#39-A: a human 拒绝 is audited source=ask-deny (not rules)',
    denied39.allow === false && denied39.source === 'ask-deny' && /denied by the user/.test(denied39.reason),
    JSON.stringify(denied39))
  askUi.endAskUserRunContext(SID)

  // twin: an UNANSWERED card keeps its old policy — ask-unanswered, not ask-*.
  __resetApprovalState()
  rememberRunContext(SID, RUN39, { cwd: ws39, approvals: 'auto', goal: 'x' })
  const unans39 = await decideToolCall({ sessionId: SID, runId: RUN39, toolName: 'bash', args: { command: 'quiet-tool --flag' } })
  check('#39-A twin: no card raised ⇒ still ask-unanswered (not ask-allow)',
    unans39.allow === true && unans39.source === 'ask-unanswered', JSON.stringify(unans39))

  // ── #39-C: the why row must ALWAYS be non-empty ─────────────────────────────
  // (Layer 1 on + stubbed at 'escalate' with NO named condition — exactly the
  // clean-machine case the issue saw.)
  process.env['FATIAO_APPROVAL_LOCAL'] = '1'
  ta.setLocalVerdictForTest(async () => ({
    band: 'escalate', p: 0.41, headSha: 'deadbeefdeadbeef', decision: null,
    topViolated: { id: 'no_secret_egress', p: 0.9, threshold: 0.1, named: false },
  }))
  const pC = start39('quiet-tool --flag')
  const evC = await cardOf()
  check('#39-C: no NAMED condition still yields a why line, and the local reason stays out of the view',
    !!evC && typeof evC.approval?.rationale === 'string' && evC.approval.rationale.length > 0 &&
    evC.approval.modelReason === undefined,
    JSON.stringify(evC?.approval ?? null))
  if (evC) askUi.answerAskUser(evC.requestId, 'deny')
  await pC
  askUi.endAskUserRunContext(SID)

  // twin: a NAMED condition is audit-only too — the view copy is identical.
  ta.setLocalVerdictForTest(async () => ({
    band: 'escalate', p: 0.41, headSha: 'deadbeefdeadbeef', decision: null,
    topViolated: { id: 'no_secret_egress', p: 0.03, threshold: 0.97, named: true },
  }))
  const pC2 = start39('quiet-tool --flag')
  const evC2 = await cardOf()
  check('#39-C twin: a NAMED condition does not leak the condition id into the view',
    !!evC2 && typeof evC2.approval?.rationale === 'string' && evC2.approval.rationale.length > 0 &&
    evC2.approval.modelReason === undefined &&
    !JSON.stringify(evC2.approval).includes('no_secret_egress'),
    JSON.stringify(evC2?.approval ?? null))
  if (evC2) askUi.answerAskUser(evC2.requestId, 'deny')
  await pC2
  ta.setLocalVerdictForTest(null)
  askUi.endAskUserRunContext(SID)

  // twin 2 (#39-C): BOTH signal sources absent — an unflagged shape AND layer 1
  // inert (no interpreter / no head, the machine where the local model cannot run).
  // The generic risk sentence is what keeps 为什么问你 non-empty here.
  process.env['FATIAO_APPROVAL_LOCAL'] = '0'
  const pC3 = start39('quiet-tool --flag')
  const evC3 = await cardOf()
  check('#39-C twin2: an unflagged shape + an inert layer 1 still yields a why line',
    !!evC3 && typeof evC3.approval?.rationale === 'string' &&
    evC3.approval.rationale.includes('不在已知的安全范围') &&
    evC3.approval.modelReason === undefined && !evC3.approval.ruleId,
    JSON.stringify(evC3?.approval ?? null))
  if (evC3) askUi.answerAskUser(evC3.requestId, 'deny')
  await pC3
  askUi.endAskUserRunContext(SID)

  // audit: a human denial is identifiable on its own log line.
  const diag39 = join(diagRoot, 'logs', 'agent-diag.jsonl')
  let denyLogged = false
  for (let i = 0; i < 80 && !denyLogged; i++) {
    await new Promise((r) => setTimeout(r, 20))
    if (!existsSync(diag39)) continue
    denyLogged = readFileSync(diag39, 'utf8').split('\n').some((l) =>
      l.includes('"source":"ask-deny"') && l.includes('"action":"deny"'))
  }
  check('#39-A audit: the human denial is logged with source=ask-deny', denyLogged)

  bridge.setApprovalAskTimeoutForTest(null)
  process.env['FATIAO_APPROVAL_RULES'] = '0'
  delete process.env['FATIAO_APPROVAL_MEMORY']
  delete process.env['FATIAO_APPROVAL_LOCAL']
  delete process.env['FATIAO_APPROVAL_REVIEW']
  rmSync(ws39, { recursive: true, force: true })
}

// ── Layer 1 UNAVAILABLE vs ESCALATE (2026-10-03 user rule) ───────────────────
// Rule: when the local engine is ON but yields NO verdict at all (incomplete
// payload on this host, ONNX runtime / tokenizer failed to load, head threw), the
// call is NOT failed closed locally — it still goes to the cloud reviewer, exactly
// like `escalate`. The user explicitly chose the reviewer over a silent deny here,
// so both halves are asserted: neither an unavailable engine nor an unsure one may
// silently turn into a code-level deny or a card.
{
  const askUiU = await import('./askUserUi.ts')
  const wsU = mkdtempSync(join(tmpdir(), 'fatiao-local-unavail-'))
  const SIDU = 's-unavail'
  const RUNU = 'r-unavail'
  let eventsU = []
  let reviewCallsU = 0

  process.env['FATIAO_APPROVAL_RULES'] = '1'
  process.env['FATIAO_APPROVAL_LOCAL'] = '1'
  process.env['FATIAO_APPROVAL_MEMORY'] = '0'
  delete process.env['FATIAO_APPROVAL_REVIEW']

  const runU = async () => {
    __resetApprovalState()
    eventsU = []
    askUiU.beginAskUserRunContext(SIDU, RUNU, (e) => eventsU.push(e))
    rememberRunContext(SIDU, RUNU, { cwd: wsU, approvals: 'auto', goal: 'x' })
    const d = await decideToolCall({ sessionId: SIDU, runId: RUNU, toolName: 'bash', args: { command: 'quiet-tool --flag' } })
    askUiU.endAskUserRunContext(SIDU)
    return d
  }
  const cardSeenU = () => eventsU.some((e) => e.kind === 'ask_user' && e.askKind === 'approval')

  ta.setReviewCompleterForTest(async () => { reviewCallsU++; return '{"allow": true, "reason": "x"}' })

  // (a) the engine could not run at all → null: the reviewer still decides.
  reviewCallsU = 0
  ta.setLocalVerdictForTest(async () => null)
  const unavail = await runU()
  check('local UNAVAILABLE: still reaches the reviewer (source=model), NO card',
    unavail.source === 'model' && reviewCallsU === 1 && !cardSeenU(),
    JSON.stringify({ unavail, reviewCallsU }))

  // (b) twin: an engine that ran and named its uncertainty behaves the same way.
  reviewCallsU = 0
  ta.setLocalVerdictForTest(async () => ({ band: 'escalate', p: 0.5, headSha: 'deadbeefdeadbeef', decision: null }))
  const escU = await runU()
  check('local ESCALATE: also reaches the reviewer (source=model), NO card',
    escU.source === 'model' && reviewCallsU === 1 && !cardSeenU(),
    JSON.stringify({ escU, reviewCallsU }))

  ta.setLocalVerdictForTest(null)
  ta.setReviewCompleterForTest(null)
  rmSync(wsU, { recursive: true, force: true })
}

// ── teardown ────────────────────────────────────────────────────────────────
delete process.env['FATIAO_APPROVAL_RULES']
delete process.env['FATIAO_APPROVAL_LOCAL']
delete process.env['FATIAO_APPROVAL_REVIEW']
rmSync(diagRoot, { recursive: true, force: true })
console.log(`\n${failed ? 'FAILED' : 'PASSED'} (${passed} passed, ${failed} failed)`)
if (failed > 0) process.exit(1)
