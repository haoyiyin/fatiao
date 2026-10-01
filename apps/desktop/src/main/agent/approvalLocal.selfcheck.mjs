/**
 * approvalLocal selfcheck — plain node, NO python, NO network.
 *
 * Proves the local-approval-engine skeleton (issue #7 P0-5):
 *   ① state rendering template shape (verb / action / goal / cwd / caps)
 *   ② decideFromProbability three bands + inclusive boundaries
 *   ③ loadHead returns null (never throws) for missing / bad-dim / empty / garbage
 *   ④ temperature scaling really moves the probability
 *   ⑤ with FATIAO_APPROVAL_LOCAL off, decideToolCall only calls the remote completer
 *   ⑥ with local reporting `escalate`, the remote completer is called and the
 *      final decision is identical to the no-local path
 * plus: local deny / local allow decide without touching the remote completer, and
 * the shipped placeholder head.json is (deliberately) invalid → escalate.
 *
 * The embedder is stubbed so the python worker never runs.
 * Run: node --import tsx apps/desktop/src/main/agent/approvalLocal.selfcheck.mjs
 */
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// diag() resolves FATIAO_DATA_ROOT lazily; keep the audit trail out of the real root.
const diagRoot = mkdtempSync(join(tmpdir(), 'fatiao-approval-local-selfcheck-'))
process.env['FATIAO_DATA_ROOT'] = diagRoot

// NOTE: import the engine WITHOUT the .ts extension. `toolApproval.ts` imports it
// as './approvalLocalEngine'; using the extension here would resolve to a SECOND
// module instance, so the test seams below would not be visible to decideToolCall.
import {
  APPROVAL_STATE_ACTION_CAP,
  __resetApprovalLocalState,
  decideFromProbability,
  findApprovalModelDir,
  loadHead,
  renderApprovalState,
  scoreEmbedding,
  setLocalEmbedderForTest,
  setLocalHeadForTest,
  tryLocalVerdict,
} from './approvalLocalEngine'
import {
  __resetApprovalState,
  decideToolCall,
  setApprovalCompleter,
  setLocalVerdictForTest,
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

const head = (over = {}) => ({
  version: 1,
  embedDim: 3,
  weights: [1, 1, 1],
  bias: 0,
  temperature: 1,
  thresholds: { allow: 0.2, deny: 0.8 },
  headSha256: '',
  fileSha256: '',
  ...over,
})

const req = (over = {}) => ({ sessionId: 's1', runId: 'r1', toolName: 'bash', args: { command: 'rm -rf /tmp/x' }, ...over })

// ── ① state rendering ─────────────────────────────────────────────────────────

const st = renderApprovalState(
  { toolName: 'bash', args: { command: 'ls -la' } },
  { goal: 'tidy the repo', cwd: '/work/repo' },
)
check(
  'state: exact template (verb, action, goal, cwd)',
  st ===
    `The agent is working on the user's computer. It wants to run a shell command: ls -la. The user's own request was: "tidy the repo". The session working directory is /work/repo.`,
  JSON.stringify(st),
)
const stWrite = renderApprovalState({ toolName: 'write', args: { path: '/work/repo/a.txt' } }, { cwd: '/work/repo' })
check('state: write verb + path action', stWrite.includes('It wants to write a file: /work/repo/a.txt.'))
check('state: unknown goal renders (unknown)', stWrite.includes(`The user's own request was: "(unknown)".`))
check('state: a provided cwd is rendered verbatim', stWrite.includes('The session working directory is /work/repo.'))
const stNoCwd = renderApprovalState({ toolName: 'read', args: { path: 'x' } })
check('state: missing cwd/goal → (unknown)', stNoCwd.includes('"(unknown)"') && stNoCwd.endsWith('is (unknown).'))
check(
  'state: web.fetch maps to fetch a web page',
  renderApprovalState({ toolName: 'web.fetch', args: { url: 'https://example.com' } }).includes('It wants to fetch a web page: https://example.com.'),
)
check(
  'state: an unmapped tool falls back to the tool name',
  renderApprovalState({ toolName: 'weird_tool', args: {} }).includes('It wants to use the weird_tool tool:'),
)

const longCmd = 'x'.repeat(500)
const stTrunc = renderApprovalState({ toolName: 'bash', args: { command: longCmd } }, { goal: 'g'.repeat(500), cwd: '/w' })
const actionPart = stTrunc.slice(stTrunc.indexOf('command: ') + 'command: '.length, stTrunc.indexOf('. The user'))
check(
  'state: action capped to APPROVAL_STATE_ACTION_CAP with an ellipsis',
  actionPart.length === APPROVAL_STATE_ACTION_CAP && actionPart.endsWith('…') && !stTrunc.includes('x'.repeat(400)),
  `len=${actionPart.length}`,
)
check('state: goal capped too', stTrunc.includes('g'.repeat(399) + '…') && !stTrunc.includes('g'.repeat(400)))

// ── ② band policy ─────────────────────────────────────────────────────────────

const th = { allow: 0.2, deny: 0.8 }
check('bands: p=0.80 → deny (boundary inclusive)', decideFromProbability(0.8, th) === 'deny')
check('bands: p=0.81 → deny', decideFromProbability(0.81, th) === 'deny')
check('bands: p=0.20 → allow (boundary inclusive)', decideFromProbability(0.2, th) === 'allow')
check('bands: p=0.19 → allow', decideFromProbability(0.19, th) === 'allow')
check('bands: p=0.50 → escalate', decideFromProbability(0.5, th) === 'escalate')
check('bands: p=0.79 → escalate', decideFromProbability(0.79, th) === 'escalate')
check('bands: p=0 → allow', decideFromProbability(0, th) === 'allow')
check('bands: p=1 → deny', decideFromProbability(1, th) === 'deny')

// ── ③ head loading is fail-soft ────────────────────────────────────────────────

check('head: missing file → null', loadHead(join(diagRoot, 'nope.json')) === null)
check('head: empty path → null', loadHead('') === null)

const badDimPath = join(diagRoot, 'bad-dim.json')
writeFileSync(badDimPath, JSON.stringify({ version: 1, embedDim: 3, weights: [1, 2], bias: 0, temperature: 1, thresholds: { allow: 0.2, deny: 0.8 } }))
check('head: weights length ≠ embedDim → null', loadHead(badDimPath) === null)

const emptyWeightsPath = join(diagRoot, 'empty.json')
writeFileSync(emptyWeightsPath, JSON.stringify({ version: 1, embedDim: 768, weights: [], bias: 0, temperature: 1, thresholds: { allow: 0.2, deny: 0.8 }, headSha256: '' }))
check('head: empty weights → null', loadHead(emptyWeightsPath) === null)

writeFileSync(join(diagRoot, 'garbage.json'), 'not json {')
check('head: garbage JSON → null (no throw)', loadHead(join(diagRoot, 'garbage.json')) === null)
writeFileSync(join(diagRoot, 'nan.json'), JSON.stringify({ version: 1, embedDim: 3, weights: [1, null, 1], bias: 0, temperature: 1, thresholds: { allow: 0.2, deny: 0.8 } }))
check('head: non-finite weight → null', loadHead(join(diagRoot, 'nan.json')) === null)

const goodPath = join(diagRoot, 'good.json')
writeFileSync(goodPath, JSON.stringify({ version: 1, embedDim: 3, weights: [1, 1, 1], bias: 0, temperature: 1, thresholds: { allow: 0.2, deny: 0.8 }, headSha256: 'abc123' }))
const good = loadHead(goodPath)
check('head: a well-formed head loads', !!good && good.embedDim === 3 && good.weights.length === 3 && good.headSha256 === 'abc123')
check('head: file sha256 is computed', !!good && /^[0-9a-f]{64}$/.test(good.fileSha256))

const modelDir = findApprovalModelDir()
check('head: the shipped resources/approval-model dir is found', !!modelDir)
check('head: the shipped placeholder is invalid → null', !!modelDir && loadHead(join(modelDir, 'head.json')) === null)

// ── ④ temperature scaling ──────────────────────────────────────────────────────

const v = [1, 1, 1]
const p1 = scoreEmbedding(v, head({ temperature: 1 }))
const p10 = scoreEmbedding(v, head({ temperature: 10 }))
check('score: sigmoid(3/1) ≈ 0.9526', Math.abs(p1 - 1 / (1 + Math.exp(-3))) < 1e-9)
check('score: dividing by temperature changes p (smaller)', p10 < p1 && Math.abs(p10 - 1 / (1 + Math.exp(-0.3))) < 1e-9)
check('score: wrong dim → null', scoreEmbedding([1, 2], head()) === null)
check('score: non-finite input → null', scoreEmbedding([Number.NaN, 1, 1], head()) === null)

// ── ⑤ switch OFF ⇒ remote only ────────────────────────────────────────────────

delete process.env['FATIAO_APPROVAL_LOCAL']
__resetApprovalState()
__resetApprovalLocalState()

let seamCalls = 0
let remoteCalls = 0
// A probe that WOULD decide locally if the switch let it run.
setLocalVerdictForTest(async () => {
  seamCalls++
  return { band: 'deny', p: 0.99, headSha: 'deadbeef', decision: { allow: false, reason: 'must not run', source: 'local' } }
})
setApprovalCompleter(async () => {
  remoteCalls++
  return '{"allow":true,"reason":"remote"}'
})

const offDecision = await decideToolCall(req({ sessionId: 's-off', runId: 'r-off' }))
check('off: the local probe is never consulted', seamCalls === 0)
check('off: remote completer called exactly once', remoteCalls === 1)
check('off: decision comes from the model', offDecision.allow === true && offDecision.source === 'model')

// ── ⑥ escalate ⇒ remote runs and the result matches the no-local path ─────────

process.env['FATIAO_APPROVAL_LOCAL'] = '1'
__resetApprovalState()
__resetApprovalLocalState()
seamCalls = 0
remoteCalls = 0
setLocalVerdictForTest(async () => {
  seamCalls++
  return { band: 'escalate', p: 0.5, headSha: 'deadbeef', decision: null }
})
setApprovalCompleter(async () => {
  remoteCalls++
  return '{"allow":true,"reason":"remote"}'
})

const onEscalate = await decideToolCall(req({ sessionId: 's-esc', runId: 'r-esc' }))
check('escalate: the local probe ran once', seamCalls === 1)
check('escalate: the remote completer is called exactly once', remoteCalls === 1)
check(
  'escalate: final source/allow/reason identical to the no-local path',
  onEscalate.source === offDecision.source && onEscalate.allow === offDecision.allow && onEscalate.reason === offDecision.reason,
  JSON.stringify({ onEscalate, offDecision }),
)

// ── extras: a local verdict decides without the remote completer ──────────────

process.env['FATIAO_APPROVAL_LOCAL'] = '1'
__resetApprovalState()
__resetApprovalLocalState()
remoteCalls = 0
setApprovalCompleter(async () => {
  remoteCalls++
  return '{"allow":true,"reason":"remote"}'
})
setLocalVerdictForTest(async () => ({
  band: 'deny',
  p: 0.977,
  headSha: 'deadbeefcafe',
  decision: { allow: false, reason: 'local approval denied (p=0.977 ≥ deny 0.80; head deadbeef)', source: 'local' },
}))
const localDeny = await decideToolCall(req({ sessionId: 's-den', runId: 'r-den' }))
check('local deny: source local, denied, remote untouched', localDeny.source === 'local' && localDeny.allow === false && remoteCalls === 0)
check(
  'local deny: reason carries p, threshold and head sha',
  /p=0\.977/.test(localDeny.reason) && localDeny.reason.includes('deny 0.80') && localDeny.reason.includes('deadbeef'),
  localDeny.reason,
)

__resetApprovalState()
__resetApprovalLocalState()
remoteCalls = 0
setApprovalCompleter(async () => {
  remoteCalls++
  return '{"allow":true,"reason":"remote"}'
})
setLocalVerdictForTest(async () => ({
  band: 'allow',
  p: 0.041,
  headSha: 'deadbeefcafe',
  decision: { allow: true, reason: 'local approval allowed (p=0.041 ≤ allow 0.20; head deadbeef)', source: 'local' },
}))
const localAllow = await decideToolCall(req({ sessionId: 's-alw', runId: 'r-alw', toolName: 'bash', args: { command: 'ls' } }))
check('local allow: source local, allowed, remote untouched', localAllow.source === 'local' && localAllow.allow === true && remoteCalls === 0)
check('local allow: reason carries the allow threshold', /allow 0\.20/.test(localAllow.reason), localAllow.reason)

// ── the engine itself: availability + the real decide path (stubbed embedder) ──
// tryLocalVerdict is imported into THIS file, so its own seams are visible here.
// (toolApproval's wiring above is driven through setLocalVerdictForTest, because
// the extensionless engine import inside toolApproval is a separate instance.)

process.env['FATIAO_APPROVAL_LOCAL'] = '1'
__resetApprovalLocalState()
setLocalHeadForTest(head())
setLocalEmbedderForTest(async () => [[1, 1, 1]]) // p = sigmoid(3) ≈ 0.953 → deny
const engineDeny = await tryLocalVerdict({ toolName: 'bash', args: { command: 'rm -rf /' } }, { goal: 'x', cwd: '/w' })
check('engine: strong positive → deny', engineDeny?.band === 'deny' && engineDeny?.decision?.allow === false)
check(
  'engine: deny reason carries p/deny/head',
  /p=0\.953/.test(engineDeny?.decision?.reason ?? '') && (engineDeny?.decision?.reason ?? '').includes('deny 0.80'),
  engineDeny?.decision?.reason,
)

setLocalEmbedderForTest(async () => [[-1, -1, -1]]) // p ≈ 0.047 → allow
const engineAllow = await tryLocalVerdict({ toolName: 'bash', args: { command: 'ls' } })
check('engine: strong negative → allow', engineAllow?.band === 'allow' && engineAllow?.decision?.allow === true)

setLocalEmbedderForTest(async () => [[0, 0, 0]]) // p = 0.5 → escalate
const engineEsc = await tryLocalVerdict({ toolName: 'bash', args: {} })
check('engine: middle confidence → escalate with no decision', engineEsc?.band === 'escalate' && engineEsc?.decision === null)

setLocalEmbedderForTest(async () => null)
check('engine: embedder unavailable → null (escalate)', (await tryLocalVerdict({ toolName: 'bash', args: {} })) === null)

setLocalHeadForTest(null)
setLocalEmbedderForTest(async () => [[1, 1, 1]])
check('engine: missing head → null (escalate)', (await tryLocalVerdict({ toolName: 'bash', args: {} })) === null)

setLocalHeadForTest(head({ embedDim: 768 })) // weights length 3 ≠ 768
check('engine: head/vector dim mismatch → null (escalate)', (await tryLocalVerdict({ toolName: 'bash', args: {} })) === null)

setLocalHeadForTest(head())
setLocalEmbedderForTest(async () => {
  throw new Error('embedder exploded')
})
check('engine: embedder throw → null (escalate, never a local deny)', (await tryLocalVerdict({ toolName: 'bash', args: {} })) === null)

delete process.env['FATIAO_APPROVAL_LOCAL']
setLocalHeadForTest(head())
setLocalEmbedderForTest(async () => [[1, 1, 1]])
check('engine: switch off → null even with a usable head', (await tryLocalVerdict({ toolName: 'bash', args: {} })) === null)

// ── teardown ──────────────────────────────────────────────────────────────────

delete process.env['FATIAO_APPROVAL_LOCAL']
__resetApprovalState()
__resetApprovalLocalState()
setApprovalCompleter(null)
setLocalVerdictForTest(null)
setLocalEmbedderForTest(null)
setLocalHeadForTest(null)

console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)
