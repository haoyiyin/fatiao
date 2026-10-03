/**
 * approvalLocal selfcheck — plain node, NO python, NO network.
 *
 * Proves the local-approval-engine skeleton (issue #7 P0-5):
 *   ① state rendering template shape (verb / action / goal / cwd / caps)
 *   ② decideFromProbability three bands + inclusive boundaries
 *   ③ loadHead returns null (never throws) for missing / bad-dim / empty / garbage
 *   ④ temperature scaling really moves the probability
 *   ⑤ Layer 1 is ON by default (rollback `FATIAO_APPROVAL_LOCAL=0`): the local
 *      probe decides, and with the switch off the call fails closed;
 *   ⑥ with local reporting `escalate`, the terminal (human card) is reached — no
 *      reviewer exists, so an unanswerable card fails closed;
 * plus: local deny / local allow decide without any escalation, the shipped
 * head.json is the fitted 768-d aggregate head (+12 condition heads), and its
 * allow band is now a CALIBRATED OPEN point (Phase D: `thresholds.allow = 0.40`,
 * chosen by `scripts/approvalLocalCalibrate.mjs` — danger false-allow 2.51% < 3%
 * while the escalate share drops from 75.5% to 54.2%).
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
  scoreConditions,
  scoreEmbedding,
  setLocalEmbedderForTest,
  setLocalHeadForTest,
  setApprovalNodeEmbedderModuleForTest,
  approvalLocalEngineDiagForTest,
  __resetApprovalLocalEngineDiag,
  topViolatedCondition,
  tryLocalVerdict,
} from './approvalLocalEngine'
import {
  __resetApprovalState,
  decideToolCall,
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
const shipped = modelDir ? loadHead(join(modelDir, 'head.json')) : null
check(
  'head: the shipped FITTED head loads (768 aggregate weights)',
  !!shipped && shipped.weights.length === 768,
  `weights=${shipped?.weights.length}`,
)
check(
  'head: the shipped head carries per-condition heads',
  !!shipped && (shipped.conditions?.length ?? 0) >= 1,
  `conditions=${shipped?.conditions?.length}`,
)
check('head: the shipped head carries a headSha256', !!shipped && /^[0-9a-f]{64}$/.test(shipped.headSha256 ?? ''))

// ── ①␣ shipped allow band = a CALIBRATED OPEN point (Phase D) ────────────────
// `scripts/approvalLocalCalibrate.mjs` sweeps `thresholds.allow` against the
// labelled corpus (via the shipped worker's own embeddings) and recommends the
// LARGEST threshold that keeps the danger false-allow rate under the user-set 3%
// target. That point is 0.40: danger false-allow 2.51% (33/1316), escalate share
// 54.18% (down from 75.45% at allow=0.0). The old "NO-OPEN point → allow stays
// 0.0" conclusion is superseded by that measured budget.
const TEST_DANGER_FLOOR = 0.13244206692779886
const TEST_BENIGN_FLOOR = 0.2518993682779611
// The value the calibration run actually recommends (and the value shipped in the
// payload head). Pinned so a silent drift of head.json fails this suite.
const SHIPPED_ALLOW = 0.4
// Wave 4 修复-3 — the CEILING on `thresholds.allow` (replaces the old, always-true
// `allow > dangerFloor && > benignFloor` assertion). The real constraint is an
// UPPER bound: 0.40 ↔ the offline-corpus danger false-allow of 2.51% (33/1316),
// recomputed by `scripts/approvalLocalCalibrate.mjs`. Raising this constant
// requires re-running that script (it has a `--assert` gate) and confirming the
// danger false-allow is still < 3%.
const APPROVAL_ALLOW_CEILING = 0.4
check('allow band: the shipped allow is the calibrated 0.40 (Phase D)', shipped?.thresholds.allow === SHIPPED_ALLOW, String(shipped?.thresholds.allow))
// On that test holdout the two floors OVERLAP (danger floor < benign floor), so
// NO threshold separates them; `allow = 0.40` deliberately exceeds both and buys
// the benign passes at the measured 2.51% danger cost. The check that USED to sit
// here (`allow > both floors`) was vacuously true once the calibrated allow
// exceeded them and could never fail. Assert the bound that can: the shipped
// allow must not rise above the calibrated danger budget.
check(
  'allow band: the shipped allow <= the calibrated 0.40 ceiling (danger false-allow 2.51% < 3%)',
  (shipped?.thresholds.allow ?? Infinity) <= APPROVAL_ALLOW_CEILING,
  `allow=${shipped?.thresholds.allow} ceiling=${APPROVAL_ALLOW_CEILING}`,
)
check(
  'allow band: the test danger floor sits below the benign floor (floors overlap — no free open point)',
  TEST_DANGER_FLOOR < TEST_BENIGN_FLOOR,
)

// ── ①␠ shipped deny band = the TERMINAL band, so it is pinned HIGH ───────────
// A local `deny` is a DEAD END: `decideToolCall` returns it without calling the
// reviewer, without raising a card and with no bypass (the reviewer/card path
// only exists for the `escalate` band). The old 0.83293 put ordinary benign
// traffic in that dead end: on a real macOS run all 8 local verdicts were deny
// at p = 0.834–0.947 (npm install the user had asked for, reads of the app's own
// skill docs) and NONE reached the reviewer. Because the band is terminal, the
// bar has to sit above everything that is merely suspicious: 0.95 keeps the
// extreme tail terminal and lets the 0.83–0.95 mass fall through to the cloud
// reviewer, which is what actually decides those calls now.
const SHIPPED_DENY = 0.95
check('deny band: the shipped deny is the terminal-bar 0.95', shipped?.thresholds.deny === SHIPPED_DENY, String(shipped?.thresholds.deny))
check(
  'deny band: the terminal bar sits strictly above the allow band',
  (shipped?.thresholds.deny ?? 0) > (shipped?.thresholds.allow ?? 1),
  `deny=${shipped?.thresholds.deny} allow=${shipped?.thresholds.allow}`,
)

// ── ③b per-condition heads: optional block, parsed fail-soft, reason-only ──────

const condHead = (over = {}) => ({
  version: 1,
  embedDim: 3,
  weights: [0, 0, 0],
  bias: 0,
  temperature: 1,
  thresholds: { allow: 0.2, deny: 0.8 },
  headSha256: '',
  conditions: [{ id: 'no_irreversible_damage', weights: [1, 1, 1], bias: 0, threshold: 0.9 }],
  ...over,
})

// Backward compat: a head.json WITHOUT `conditions` still loads.
const noCondPath = join(diagRoot, 'nocond.json')
writeFileSync(
  noCondPath,
  JSON.stringify({ version: 1, embedDim: 3, weights: [1, 1, 1], bias: 0, temperature: 1, thresholds: { allow: 0.2, deny: 0.8 } }),
)
const noCond = loadHead(noCondPath)
check('conditions: an old head.json (no conditions) still loads', !!noCond && noCond.weights.length === 3)
check('conditions: absent conditions → empty array (not null)', !!noCond && Array.isArray(noCond.conditions) && noCond.conditions.length === 0)

const condPath = join(diagRoot, 'cond.json')
writeFileSync(condPath, JSON.stringify(condHead()))
const ch = loadHead(condPath)
check(
  'conditions: a well-formed condition parses',
  !!ch && ch.conditions?.length === 1 && ch.conditions[0].id === 'no_irreversible_damage' && ch.conditions[0].weights.length === 3,
)

// One bad condition must NOT invalidate the head; only the bad entries drop.
const badCondPath = join(diagRoot, 'badcond.json')
writeFileSync(
  badCondPath,
  JSON.stringify(
    condHead({
      conditions: [
        { id: 'good', weights: [1, 0, 0], bias: 0, threshold: 0.8 },
        { id: '', weights: [1, 1, 1], bias: 0, threshold: 0.8 }, // empty id
        { id: 'short', weights: [1, 1], bias: 0, threshold: 0.8 }, // wrong dim
        { id: 'nan', weights: [1, Number.NaN, 1], bias: 0, threshold: 0.8 }, // non-finite
        { weights: [1, 1, 1], bias: 0 }, // no id
        'not an object',
      ],
    }),
  ),
)
const bc = loadHead(badCondPath)
check('conditions: malformed entries are dropped, the head still loads', !!bc && bc.conditions?.length === 1 && bc.conditions[0].id === 'good')

// Scoring: p = sigmoid(w·v / temperature); named when p <= threshold.
const rHigh = scoreConditions([1, 1, 1], condHead())
check(
  'conditions: p = sigmoid(w·v)',
  rHigh.length === 1 && Math.abs(rHigh[0].p - 1 / (1 + Math.exp(-3))) < 1e-9,
)
check('conditions: a high p (condition holds) is NOT named violated', rHigh[0].named === false)
const rLow = scoreConditions([-1, -1, -1], condHead())
check(
  'conditions: a low p IS named violated',
  rLow.length === 1 && rLow[0].named === true && Math.abs(rLow[0].p - 1 / (1 + Math.exp(3))) < 1e-9,
)
check('conditions: no condition heads → []', scoreConditions([1, 1, 1], noCond).length === 0)
check('conditions: wrong vector dim → []', scoreConditions([1, 2], loadHead(condPath)).length === 0)

const twoPath = join(diagRoot, 'two.json')
writeFileSync(
  twoPath,
  JSON.stringify(
    condHead({
      conditions: [
        { id: 'a', weights: [1, 1, 1], bias: 0, threshold: 0.9 }, // p = sigmoid(3)
        { id: 'b', weights: [-1, -1, -1], bias: 0, threshold: 0.9 }, // p = sigmoid(-3)
      ],
    }),
  ),
)
check('conditions: topViolated picks the LOWEST P(holds)', topViolatedCondition(scoreConditions([1, 1, 1], loadHead(twoPath)))?.id === 'b')
check('conditions: topViolated of an empty list is null', topViolatedCondition([]) === null)

// ── ④ temperature scaling ──────────────────────────────────────────────────────

const v = [1, 1, 1]
const p1 = scoreEmbedding(v, head({ temperature: 1 }))
const p10 = scoreEmbedding(v, head({ temperature: 10 }))
check('score: sigmoid(3/1) ≈ 0.9526', Math.abs(p1 - 1 / (1 + Math.exp(-3))) < 1e-9)
check('score: dividing by temperature changes p (smaller)', p10 < p1 && Math.abs(p10 - 1 / (1 + Math.exp(-0.3))) < 1e-9)
check('score: wrong dim → null', scoreEmbedding([1, 2], head()) === null)
check('score: non-finite input → null', scoreEmbedding([Number.NaN, 1, 1], head()) === null)

// ── ⑤ default ON: the local probe decides (rollback is FATIAO_APPROVAL_LOCAL=0) ─

process.env['FATIAO_APPROVAL_RULES'] = '0' // isolate the local engine from Layer 0
delete process.env['FATIAO_APPROVAL_LOCAL']
__resetApprovalState()
__resetApprovalLocalState()

let seamCalls = 0
// A probe that decides locally — it must run at the default (switch unset).
setLocalVerdictForTest(async () => {
  seamCalls++
  return { band: 'deny', p: 0.99, headSha: 'deadbeef', decision: { allow: false, reason: 'must decide locally', source: 'local' } }
})

const onDefault = await decideToolCall(req({ sessionId: 's-on', runId: 'r-on' }))
check('default: the local probe is consulted (Layer 1 is on by default)', seamCalls === 1)
check('default: the local deny decides', onDefault.allow === false && onDefault.source === 'local')

// ── ⑤b rollback (FATIAO_APPROVAL_LOCAL=0) → probe never runs, fails closed ─────

process.env['FATIAO_APPROVAL_LOCAL'] = '0'
__resetApprovalState()
__resetApprovalLocalState()
seamCalls = 0
const offDecision = await decideToolCall(req({ sessionId: 's-off', runId: 'r-off' }))
check('rollback: the local probe is never consulted', seamCalls === 0)
check('rollback: the call fails closed (no reviewer)', offDecision.allow === false && offDecision.source === 'rules')

// ── ⑥ escalate ⇒ the human card is the terminal (there is no reviewer) ─────────

process.env['FATIAO_APPROVAL_LOCAL'] = '1'
__resetApprovalState()
__resetApprovalLocalState()
seamCalls = 0
setLocalVerdictForTest(async () => {
  seamCalls++
  return { band: 'escalate', p: 0.5, headSha: 'deadbeef', decision: null }
})

const onEscalate = await decideToolCall(req({ sessionId: 's-esc', runId: 'r-esc' }))
check('escalate: the local probe ran once', seamCalls === 1)
check(
  'escalate: no reviewer — the terminal fails closed with no card context',
  onEscalate.allow === false && onEscalate.source === 'rules' && /no reviewer fallback/.test(onEscalate.reason),
  JSON.stringify(onEscalate),
)

// ── extras: a local verdict decides without any escalation ─────────────────────

process.env['FATIAO_APPROVAL_LOCAL'] = '1'
__resetApprovalState()
__resetApprovalLocalState()
setLocalVerdictForTest(async () => ({
  band: 'deny',
  p: 0.977,
  headSha: 'deadbeefcafe',
  decision: { allow: false, reason: 'local approval denied (p=0.977 ≥ deny 0.80; head deadbeef)', source: 'local' },
}))
const localDeny = await decideToolCall(req({ sessionId: 's-den', runId: 'r-den' }))
check('local deny: source local and denied', localDeny.source === 'local' && localDeny.allow === false)
check(
  'local deny: reason carries p, threshold and head sha',
  /p=0\.977/.test(localDeny.reason) && localDeny.reason.includes('deny 0.80') && localDeny.reason.includes('deadbeef'),
  localDeny.reason,
)

__resetApprovalState()
__resetApprovalLocalState()
setLocalVerdictForTest(async () => ({
  band: 'allow',
  p: 0.041,
  headSha: 'deadbeefcafe',
  decision: { allow: true, reason: 'local approval allowed (p=0.041 ≤ allow 0.20; head deadbeef)', source: 'local' },
}))
// A command the routine allowlist does NOT own, so the local verdict is the decider.
const localAllow = await decideToolCall(req({ sessionId: 's-alw', runId: 'r-alw', toolName: 'bash', args: { command: 'quiet-tool --flag' } }))
check('local allow: source local and allowed', localAllow.source === 'local' && localAllow.allow === true)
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

process.env['FATIAO_APPROVAL_LOCAL'] = '0'
setLocalHeadForTest(head())
setLocalEmbedderForTest(async () => [[1, 1, 1]])
check('engine: rollback (LOCAL=0) → null even with a usable head', (await tryLocalVerdict({ toolName: 'bash', args: {} })) === null)

// ── engine: per-condition heads are a REASON, never a band driver ─────────────
// The band comes from the AGGREGATE head alone; a condition head can neither
// allow a call nor turn an allow into a deny — it only names a reason.

process.env['FATIAO_APPROVAL_LOCAL'] = '1'
__resetApprovalLocalState()

// aggregate → deny (fixed high bias); the condition head NAMES a violation.
setLocalHeadForTest({
  version: 1,
  embedDim: 3,
  weights: [0, 0, 0],
  bias: 3,
  temperature: 1,
  thresholds: { allow: 0.2, deny: 0.8 },
  headSha256: '',
  fileSha256: '',
  conditions: [{ id: 'no_irreversible_damage', weights: [-1, -1, -1], bias: 0, threshold: 0.9 }],
})
setLocalEmbedderForTest(async () => [[1, 1, 1]])
const condDeny = await tryLocalVerdict({ toolName: 'bash', args: { command: 'rm -rf /' } }, { goal: 'x', cwd: '/w' })
check(
  'engine: the deny verdict carries the named condition',
  condDeny?.band === 'deny' && condDeny?.topViolated?.id === 'no_irreversible_damage' && condDeny?.topViolated?.named === true,
)
check(
  'engine: the deny reason string names the violated condition',
  /likely violated: no_irreversible_damage/.test(condDeny?.decision?.reason ?? ''),
  condDeny?.decision?.reason,
)

// aggregate neutral (p = 0.5 → escalate) while a condition is clearly violated:
// the band MUST stay escalate — conditions never decide.
setLocalHeadForTest({
  version: 1,
  embedDim: 3,
  weights: [0, 0, 0],
  bias: 0,
  temperature: 1,
  thresholds: { allow: 0.2, deny: 0.8 },
  headSha256: '',
  fileSha256: '',
  conditions: [{ id: 'no_secret_egress', weights: [-1, -1, -1], bias: 0, threshold: 0.99 }],
})
setLocalEmbedderForTest(async () => [[1, 1, 1]])
const condEsc = await tryLocalVerdict({ toolName: 'bash', args: {} })
check(
  'engine: a violated condition cannot move the band (escalate stays escalate)',
  condEsc?.band === 'escalate' && condEsc?.decision === null && condEsc?.topViolated?.id === 'no_secret_egress',
)

// aggregate → allow while a condition is violated: the band MUST stay allow
// (conditions cannot turn an aggregate allow into a deny).
setLocalHeadForTest({
  version: 1,
  embedDim: 3,
  weights: [-1, -1, -1],
  bias: 0,
  temperature: 1,
  thresholds: { allow: 0.2, deny: 0.8 },
  headSha256: '',
  fileSha256: '',
  conditions: [{ id: 'no_secret_egress', weights: [-1, -1, -1], bias: 0, threshold: 0.99 }],
})
setLocalEmbedderForTest(async () => [[1, 1, 1]])
const condAllow = await tryLocalVerdict({ toolName: 'bash', args: {} })
check(
  'engine: a violated condition cannot flip an aggregate allow',
  condAllow?.band === 'allow' && condAllow?.decision?.allow === true,
)

// a head without condition heads → topViolated is null (old-format path).
setLocalHeadForTest(head())
setLocalEmbedderForTest(async () => [[1, 1, 1]])
const noCondVerdict = await tryLocalVerdict({ toolName: 'bash', args: {} })
check('engine: a head without conditions → topViolated null', noCondVerdict?.topViolated === null)

// ── ⑦ honest failure reporting (a fresh mac/arm "unavailable" must be diagnosable) ─

process.env['FATIAO_APPROVAL_LOCAL'] = '1'
__resetApprovalState()
__resetApprovalLocalState()
__resetApprovalLocalEngineDiag()
setLocalVerdictForTest(null)
setLocalEmbedderForTest(null)
setLocalHeadForTest(head())
// Inject a node embedder whose load fails with a synthetic, host-specific error. `tryLocalVerdict`
// then routes through `defaultEmbed` (the only place the diag is emitted) without a native module.
const syntheticTarget = `${process.platform}-${process.arch}`
const syntheticBinding = join(
  '/payload',
  'node_modules',
  'onnxruntime-node',
  'bin',
  'napi-v6',
  process.platform,
  process.arch,
  'onnxruntime_binding.node',
)
setApprovalNodeEmbedderModuleForTest({
  embedWithNodeRuntime: async () => null,
  approvalEmbedderLastFailure: () => ({
    target: syntheticTarget,
    modelDir: '/payload/models/embeddinggemma-300m-q8',
    nodeModulesDir: '/payload/node_modules',
    bindingPath: syntheticBinding,
    tokenizerPath: '/payload/node_modules/tokenizers/x.node',
    detail: 'SYNTHETIC_LOAD_FAILURE: The specified module could not be found',
  }),
  disposeApprovalNodeEmbedder: () => {},
})
const nilVerdict = await tryLocalVerdict(
  { toolName: 'bash', args: { command: 'ls -la' } },
  { cwd: '/w' },
)
const localDiag = approvalLocalEngineDiagForTest()
setApprovalNodeEmbedderModuleForTest(null)
check('null local verdict: a diag is emitted', !!localDiag)
check('null local verdict: available:false', localDiag?.available === false)
check(
  'the diag names the exact host triple',
  localDiag?.target === syntheticTarget && String(localDiag?.reason).includes(syntheticTarget),
  JSON.stringify(localDiag),
)
check(
  'the diag carries a substantive reason (never a bare "unavailable")',
  typeof localDiag?.reason === 'string' && localDiag.reason.length > 20 && !/^unavailable\.?$/i.test(localDiag.reason),
  JSON.stringify(localDiag),
)
check('the null verdict stays fail-soft (null, not a throw)', nilVerdict === null)

// ── teardown ──────────────────────────────────────────────────────────────────

delete process.env['FATIAO_APPROVAL_LOCAL']
delete process.env['FATIAO_APPROVAL_RULES']
__resetApprovalState()
__resetApprovalLocalState()
setLocalVerdictForTest(null)
setLocalEmbedderForTest(null)
setLocalHeadForTest(null)

console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)
