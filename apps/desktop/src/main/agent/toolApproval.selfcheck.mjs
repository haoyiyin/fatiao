/**
 * toolApproval selfcheck — plain node, no network, no pi runtime.
 *
 * Proves the fail-closed contract: safe-read fast path, model verdict, cache,
 * per-run budget, timeout/abort/throw ⇒ deny, answer parsing.
 * Run: node --import tsx apps/desktop/src/main/agent/toolApproval.selfcheck.mjs
 */
import {
  MAX_MODEL_APPROVALS_PER_RUN,
  SAFE_READ_TOOLS,
  __resetApprovalState,
  buildApprovalPrompt,
  createToolApprovalExtension,
  decideToolCall,
  forgetRun,
  parseApprovalAnswer,
  rememberRunContext,
  setApprovalCompleter,
  setApprovalTimeoutForTest,
} from './toolApproval.ts'

let passed = 0
let failed = 0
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
check('prompt truncates huge args', buildApprovalPrompt({ toolName: 'bash', args: { x: 'y'.repeat(9000) } }).length < 3000)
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
check('model deny is surfaced with its reason', !denied.allow && denied.reason === 'irreversible')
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

setApprovalCompleter(null)
console.log(`\n${failed ? 'FAILED' : 'PASSED'} (${passed} passed, ${failed} failed)`)
if (failed > 0) process.exit(1)
