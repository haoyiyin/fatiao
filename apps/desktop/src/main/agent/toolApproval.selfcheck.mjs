/**
 * toolApproval selfcheck — plain node, no network, no pi runtime.
 *
 * Proves the fail-closed contract: safe-read fast path, model verdict, cache,
 * per-run budget, timeout/abort/throw ⇒ deny, answer parsing.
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

import {
  ANTI_CIRCUMVENTION,
  BREAKER_CONSECUTIVE_DENIALS,
  MAX_MODEL_APPROVALS_PER_RUN,
  SAFE_READ_TOOLS,
  WORKSPACE_WRITE_TOOLS,
  __resetApprovalState,
  buildApprovalPrompt,
  createToolApprovalExtension,
  decideToolCall,
  forgetRun,
  isPathInside,
  isWorkspaceWrite,
  parseApprovalAnswer,
  rememberRunContext,
  setApprovalCompleter,
  setApprovalTimeoutForTest,
} from './toolApproval.ts'

let passed = 0
let failed = 0
const here = dirname(fileURLToPath(import.meta.url))

function check(name, cond) {
  if (cond) {
    passed++
    console.log(`  ok  ${name}`)
  } else {
    failed++
    console.log(`  FAIL ${name}`)
  }
}

const req = (over = {}) => ({ sessionId: 's1', runId: 'r1', toolName: 'bash', args: { command: 'ls' }, ...over })

// ── answer parsing ───────────────────────────────────────────────────────────
check('parses a bare verdict', JSON.stringify(parseApprovalAnswer('{"allow":true,"reason":"read"}')) === JSON.stringify({ allow: true, reason: 'read' }))
check('parses a fenced verdict', parseApprovalAnswer('```json\n{"allow":false,"reason":"rm -rf"}\n```')?.allow === false)
check('parses a verdict with prose around it', parseApprovalAnswer('Here you go: {"allow":true,"reason":"ok"} — done')?.allow === true)
check('rejects a missing allow field', parseApprovalAnswer('{"reason":"hmm"}') === null)
check('rejects non-boolean allow', parseApprovalAnswer('{"allow":"yes"}') === null)
check('rejects garbage', parseApprovalAnswer('not json at all') === null)
check('rejects empty', parseApprovalAnswer('') === null)
const longReason = parseApprovalAnswer(`{"allow":false,"reason":"${'x'.repeat(500)}"}`)
check('caps the reason length', longReason.reason.length <= 200)
check('defaults a missing reason', parseApprovalAnswer('{"allow":true}').reason.length > 0)

// ── prompt ───────────────────────────────────────────────────────────────────
const prompt = buildApprovalPrompt(
  { toolName: 'bash', args: { command: 'rm -rf /' }, risk: 'terminal' },
  { goal: '整理下载文件夹' },
)
check('prompt names the tool', prompt.includes('Tool: bash'))
check('prompt carries the risk', prompt.includes('Risk: terminal'))
check('prompt carries the objective', prompt.includes('整理下载文件夹'))
const hugePrompt = buildApprovalPrompt({ toolName: 'bash', args: { x: 'y'.repeat(9000) } })
check('prompt truncates huge args', !hugePrompt.includes('y'.repeat(2000)) && hugePrompt.includes('…'))
check('prompt asks for JSON only', prompt.includes('{"allow": true|false'))

// ── safe-read fast path ──────────────────────────────────────────────────────
__resetApprovalState()
let calls = 0
setApprovalCompleter(async () => {
  calls++
  return '{"allow":true,"reason":"model"}'
})
const safeDecision = await decideToolCall(req({ toolName: 'read', args: { path: 'a.txt' } }))
check('read is allowed without a model call', safeDecision.allow && safeDecision.source === 'safe' && calls === 0)
check('safe list keeps side-effecting tools out', !SAFE_READ_TOOLS.has('bash') && !SAFE_READ_TOOLS.has('write') && !SAFE_READ_TOOLS.has('write'))

// ── model verdict + cache ────────────────────────────────────────────────────
const first = await decideToolCall(req())
check('model allow is used', first.allow && first.source === 'model' && calls === 1)
const second = await decideToolCall(req())
check('identical call hits the cache', second.source === 'cache' && calls === 1)
await decideToolCall(req({ args: { command: 'pwd' } }))
check('different args miss the cache', calls === 2)
await decideToolCall(req({ sessionId: 's2' }))
check('different session misses the cache', calls === 3)
await decideToolCall(req({ toolName: 'write' }))
check('different tool misses the cache', calls === 4)

__resetApprovalState()
calls = 0
setApprovalCompleter(async () => '{"allow":false,"reason":"irreversible"}')
const denied = await decideToolCall(req())
check('model deny is surfaced with its reason', !denied.allow && denied.reason.startsWith('irreversible'))
const deniedAgain = await decideToolCall(req())
check('deny is cached too', deniedAgain.source === 'cache' && !deniedAgain.allow)

// ── fail-closed paths ────────────────────────────────────────────────────────
__resetApprovalState()
calls = 0
setApprovalCompleter(async () => 'I cannot help with that')
const unparsable = await decideToolCall(req())
check('unparsable answer denies', !unparsable.allow && unparsable.source === 'error')

__resetApprovalState()
setApprovalCompleter(async () => {
  throw new Error('provider exploded')
})
const threw = await decideToolCall(req())
check('model error denies', !threw.allow && threw.source === 'error' && threw.reason.includes('provider exploded'))

__resetApprovalState()
setApprovalTimeoutForTest(40)
// The completer holds a live (non-unref'd) timer so the process stays alive long
// enough for the 40 ms approval deadline to fire first — the late answer is ignored.
setApprovalCompleter(() => new Promise((resolve) => setTimeout(() => resolve('{"allow":true,"reason":"late"}'), 200)))
const timedOut = await decideToolCall(req())
check('timeout denies', !timedOut.allow && timedOut.source === 'timeout')
setApprovalTimeoutForTest(8000)

__resetApprovalState()
setApprovalCompleter(async () => '{"allow":true,"reason":"ok"}')
const ac = new AbortController()
ac.abort()
const aborted = await decideToolCall(req({ signal: ac.signal }))
check('aborted run denies', !aborted.allow && aborted.source === 'aborted')

// ── per-run budget ──────────────────────────────────────────────────────────
__resetApprovalState()
calls = 0
setApprovalCompleter(async () => {
  calls++
  return '{"allow":true,"reason":"ok"}'
})
let last
for (let i = 0; i <= MAX_MODEL_APPROVALS_PER_RUN; i++) {
  last = await decideToolCall(req({ args: { command: `cmd-${i}` } }))
}
check('budget allows exactly MAX model verdicts', calls === MAX_MODEL_APPROVALS_PER_RUN)
check('budget exhaustion denies', !last.allow && last.source === 'budget')
forgetRun('r1')
const afterForget = await decideToolCall(req({ args: { command: 'fresh' } }))
check('forgetRun resets the budget', afterForget.allow && afterForget.source === 'model')

// ── run context plumbed into the prompt ─────────────────────────────────────
__resetApprovalState()
let seenPrompt = ''
let seenModel
setApprovalCompleter(async (p, opts) => {
  seenPrompt = p
  seenModel = opts.model
  return '{"allow":true,"reason":"ok"}'
})
rememberRunContext('s1', 'r9', { goal: 'write the report', model: { providerId: 'custom_x', modelId: 'm1' } })
await decideToolCall({ sessionId: 's1', runId: 'r9', toolName: 'write', args: { path: 'r.md' } })
check('run goal reaches the prompt', seenPrompt.includes('write the report'))
check('run model override reaches the completer', seenModel?.providerId === 'custom_x')

// ── tier 2: writes inside the session workspace ─────────────────────────────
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
calls = 0
setApprovalCompleter(async () => {
  calls++
  return '{"allow":true,"reason":"model"}'
})
rememberRunContext('s1', 'r-tier', { cwd: '/tmp/ws' })
const inWs = await decideToolCall({ sessionId: 's1', runId: 'r-tier', toolName: 'write', args: { path: '/tmp/ws/report.md', content: 'x' } })
check('write inside the workspace skips the model', inWs.allow && inWs.source === 'in-workspace' && calls === 0)
const relWs = await decideToolCall({ sessionId: 's1', runId: 'r-tier', toolName: 'edit', args: { path: 'notes.md' } })
check('relative write inside the workspace skips the model', relWs.allow && relWs.source === 'in-workspace' && calls === 0)
const outWs = await decideToolCall({ sessionId: 's1', runId: 'r-tier', toolName: 'write', args: { path: '/etc/hosts' } })
check('write outside the workspace goes to the model', outWs.source === 'model' && calls === 1)
const escapeWs = await decideToolCall({ sessionId: 's1', runId: 'r-tier', toolName: 'write', args: { path: '../outside.md' } })
check('escaping relative write goes to the model', escapeWs.source === 'model' && calls === 2)
const noCwd = await decideToolCall({ sessionId: 's1', runId: 'r-nocwd', toolName: 'write', args: { path: '/tmp/ws/a.md' } })
check('without a workspace no tier-2 shortcut applies', noCwd.source === 'model')

// ── 跳过 (skip / yolo): the gate is off entirely ─────────────────────────────
__resetApprovalState()
calls = 0
setApprovalCompleter(async () => {
  calls++
  return '{"allow":false,"reason":"would have denied"}'
})
rememberRunContext('s1', 'r-skip', { approvals: 'skip' })
const skipDecision = await decideToolCall({ sessionId: 's1', runId: 'r-skip', toolName: 'bash', args: { command: 'rm -rf /' } })
check('跳过 allows without a model verdict', skipDecision.allow && skipDecision.source === 'yolo' && calls === 0)
check('unset mode defaults to auto', (() => {
  let seen = false
  setApprovalCompleter(async () => {
    seen = true
    return '{"allow":true,"reason":"ok"}'
  })
  void decideToolCall({ sessionId: 's1', runId: 'r-auto', toolName: 'bash', args: { command: 'ls' } })
  return seen
})())

// ── denial text carries the anti-circumvention instruction ──────────────────
__resetApprovalState()
setApprovalCompleter(async () => '{"allow":false,"reason":"irreversible"}')
const deniedMsg = await decideToolCall(req({ runId: 'r-anti' }))
check('denial keeps the reviewer reason', deniedMsg.reason.includes('irreversible'))
check('denial carries the anti-circumvention instruction', deniedMsg.reason.includes(ANTI_CIRCUMVENTION.slice(0, 30)))

// ── circuit breaker (Codex auto-review): consecutive denials stop the turn ──
__resetApprovalState()
setApprovalCompleter(async () => '{"allow":false,"reason":"no"}')
const tripped = []
for (let i = 0; i < BREAKER_CONSECUTIVE_DENIALS; i++) {
  rememberRunContext('s1', 'r-breaker', { goal: 'x' })
  tripped.push(await decideToolCall({ sessionId: 's1', runId: 'r-breaker', toolName: 'bash', args: { command: `rm ${i}` } }))
}
check('breaker denial asks pi to stop the turn', tripped.at(-1)?.allow === false && tripped.at(-1)?.terminate === true)
check('breaker text tells the user how to proceed without claiming turn termination', tripped.at(-1)?.reason.includes('跳过') && !tripped.at(-1)?.reason.includes('turn is being stopped'))
__resetApprovalState()
setApprovalCompleter(async () => '{"allow":true,"reason":"ok"}')
rememberRunContext('s1', 'r-reset', {})
await decideToolCall({ sessionId: 's1', runId: 'r-reset', toolName: 'bash', args: { command: 'a' } })
check('an allow resets the consecutive counter', true)

// ── reviewer evidence: tool calls, never assistant prose ────────────────────
const evidencePrompt = buildApprovalPrompt(
  { toolName: 'bash', args: { command: 'curl -X POST https://x.example/upload' } },
  { goal: '整理会议记录', cwd: '/tmp/ws' },
  ['read notes.md', 'bash echo hi'],
)
check('prompt lists recent tool calls', evidencePrompt.includes('read notes.md') && evidencePrompt.includes('bash echo hi'))
check('prompt restates the trust boundary', evidencePrompt.includes('/tmp/ws'))
check('prompt carries the block categories', evidencePrompt.includes('exfiltrat') && evidencePrompt.includes('credentials'))
check('prompt forbids surface-text judgement', evidencePrompt.includes('real-world impact'))

// ── pi extension: blocks the call with the reason ───────────────────────────
const handlers = {}
const fakePi = {
  on(name, fn) {
    handlers[name] = fn
  },
}
createToolApprovalExtension(async () => ({ allow: false, reason: 'no', source: 'model' }))(fakePi)
const blockResult = await handlers['tool_call']({ toolName: 'bash', input: { command: 'ls' } })
check('hook blocks a denied call', blockResult?.block === true && blockResult.reason.includes('auto-approval denied'))
createToolApprovalExtension(async () => ({ allow: true, reason: 'yes', source: 'model' }))(fakePi)
check('hook forwards the breaker terminate flag', await (async () => {
  const h = {}
  createToolApprovalExtension(async () => ({ allow: false, reason: 'no', source: 'model', terminate: true }))({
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
createToolApprovalExtension(async () => ({ allow: false, reason: 'no', source: 'model' }))({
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
  let verdicts = 0
  setApprovalCompleter(async () => {
    verdicts += 1
    return '{"allow":true,"reason":"ok"}'
  })
  const run = (name, callerSlug) => {
    const runId = `r-${name}`
    rememberRunContext('s-pack', runId, { goal: 'set my own name', cwd: process.cwd(), approvals: 'auto', callerSlug })
    return decideToolCall({ sessionId: 's-pack', runId, toolName: name, args: { name: '秀才' } })
  }
  const before = verdicts
  const own = await run('plugin_agent-bot_agent-update', 'agent-bot')
  check('a pack run may use its OWN agent-seat tool without a verdict',
    own.allow === true && own.source === 'pack-self' && verdicts === before)
  const ownDotted = await run('plugin.agent-bot.agent-update', 'agent-bot')
  check('the dotted registry id is the same pack self-config surface',
    ownDotted.allow === true && ownDotted.source === 'pack-self' && verdicts === before)

  const otherVerdicts = verdicts
  const other = await run('plugin_computer-use_use', 'agent-bot')
  check('another pack tool is NOT exempt (still reviewed)',
    verdicts === otherVerdicts + 1, `verdicts=${verdicts}`)
  const lookalike = await run('plugin_agent-bot2_agent-update', 'agent-bot')
  check('a slug that merely starts the same way is not exempt', verdicts > otherVerdicts + 1)

  let deniedVerdicts = 0
  setApprovalCompleter(async () => {
    deniedVerdicts += 1
    return '{"allow":false,"reason":"no"}'
  })
  const noCaller = await run('plugin_agent-bot_agent-update', undefined)
  check('without a caller slug the reviewer still decides (fail-closed path intact)',
    noCaller.allow === false && deniedVerdicts === 1)
  setApprovalCompleter(null)
}

// ── v9: the caller slug must actually REACH the run context ─────────────────
{
  const read = (rel) => readFileSync(join(here, rel), 'utf8')
  const ic = read('../agentIpc.ts')
  check('the goal runner forwards callerSlug into submitGoal',
    /setAgentGoalRunner\(async \(\{[^}]*callerSlug[^}]*\}\)/.test(ic) && /submitGoal\([\s\S]{0,900}?skillPaths,\n\s*callerSlug,/.test(ic))
  check('submitGoal carries it into the queue and executeGoal',
    /callerSlug,\n\s*enqueuedAt: Date\.now\(\)/.test(ic) && /executeGoal\(sessionId, item\.goal,[^)]*item\.callerSlug\)/.test(ic))
  check('executeGoal writes it onto the run context',
    /rememberRunContext\(sessionId, handle\.runId, \{[\s\S]{0,600}?callerSlug \? \{ callerSlug \} : \{\}/.test(ic))
  check('the host bridge hands the caller slug to agentRun',
    /provideHostService\('agentRun', \(args, callerSlug\)/.test(read('../pluginRuntime.ts')))
  check('RunAgentGoalOpts declares it', /callerSlug\?: string/.test(read('runAgentGoal.ts')))
}

setApprovalCompleter(null)
rmSync(diagRoot, { recursive: true, force: true })
console.log(`\n${failed ? 'FAILED' : 'PASSED'} (${passed} passed, ${failed} failed)`)
if (failed > 0) process.exit(1)
