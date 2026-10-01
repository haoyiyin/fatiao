/**
 * toolApproval selfcheck — plain node, no network, no pi runtime.
 *
 * Pins the gate BELOW Layer 0 (rules rolled back) plus the new terminal contract:
 * the safe-read fast path, the Tier-2 workspace write, the routine allowlist, the
 * circuit breaker, the pack-self exemption and the Layer-2 unanswered-card policy
 * (issue #19): with no human card, a recoverable, in-workspace call PROCEEDS
 * (source=ask-unanswered, audited unanswered:true) while an irreversible /
 * out-of-workspace call still fails CLOSED. The remote/main-model reviewer was
 * REMOVED, so this suite also asserts the reviewer symbols are gone.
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

// ── the reviewer is gone ─────────────────────────────────────────────────────
check('reviewer removed: no model-completer seam', ta.setApprovalCompleter === undefined)
check('reviewer removed: no prompt builder / answer parser',
  ta.buildApprovalPrompt === undefined && ta.parseApprovalAnswer === undefined)
check('reviewer removed: no model budget / deadline / timeout seam',
  ta.MAX_MODEL_APPROVALS_PER_RUN === undefined && ta.APPROVAL_TIMEOUT_MS === undefined &&
  ta.approvalDeadlineMs === undefined && ta.setApprovalTimeoutForTest === undefined)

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
    ['delete', { command: 'rm -rf build' }],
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

  // A Layer-0 `model` verdict (recoverable + in-workspace, no safe shape) goes to
  // the human card; with NO ask context the card cannot be raised, i.e. nobody
  // answered it. New policy (issue #19): recoverable ∧ in-workspace ⇒ PROCEED,
  // tagged ask-unanswered so the audit cannot mistake it for a human approval.
  const l0model = await decideToolCall({ sessionId: 's-l0', runId: 'r-l0', toolName: 'bash', args: { command: 'quiet-tool --flag' } })
  check('default on: an unanswered card on a recoverable in-workspace model verdict PROCEEDS (ask-unanswered)',
    l0model.allow === true && l0model.source === 'ask-unanswered' &&
    /recoverable and stays inside the workspace/.test(l0model.reason),
    JSON.stringify(l0model))

  // BOUNDARY — the widening must NOT leak. An irreversible ask that nobody
  // answered still fails CLOSED (in-workspace is irrelevant here).
  const l0irreversible = await decideToolCall({ sessionId: 's-l0b', runId: 'r-l0b', toolName: 'bash', args: { command: 'rm -rf build' } })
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

  process.env['FATIAO_APPROVAL_RULES'] = '0'
  rmSync(l0ws, { recursive: true, force: true })
}

// ── teardown ────────────────────────────────────────────────────────────────
delete process.env['FATIAO_APPROVAL_RULES']
delete process.env['FATIAO_APPROVAL_LOCAL']
rmSync(diagRoot, { recursive: true, force: true })
console.log(`\n${failed ? 'FAILED' : 'PASSED'} (${passed} passed, ${failed} failed)`)
if (failed > 0) process.exit(1)
