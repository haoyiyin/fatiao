/**
 * approvalConditions selfcheck — plain node, NO python, NO network.
 *
 * Proves the System-1 approval mode's pure core (ported from the
 * `pi-jev-auto-mode` design — see docs/system-one-approval-mode.md):
 *   ① two-sided thresholds, including the `1 - t` reject boundary and the trap
 *      where a threshold raised to 0.99 stops rejecting the clearest negative
 *   ② hazard conditions ignore the middle band; required conditions escalate it
 *   ③ composition: hazard rejection never cleared by intent; soft rejection
 *      cleared by a satisfied intent; required-uncertain resolved by policy
 *   ④ answer validation fails closed (missing key, out-of-range, non-object)
 *   ⑤ ask-when signalling: an ordinary call asks a small subset; the expensive
 *      questions appear only when the deterministic layer reported their signal
 *   ⑥ condition-set invariants + threshold validation/overrides
 *
 * Run: node --import tsx apps/desktop/src/main/agent/approvalConditions.selfcheck.mjs
 */
import {
  APPROVAL_CONDITIONS,
  SIGNAL_DOWNLOADED_SCRIPT_EXECUTION,
  SIGNAL_FLAGGED,
  SIGNAL_OUTSIDE_WORKSPACE_WRITE,
  SIGNAL_POLICY_CONFIGURED,
  SIGNAL_PROTECTED_TARGET,
  applyThresholdOverrides,
  buildConditionQuestions,
  conditionById,
  conditionsForCall,
  isValidThreshold,
} from './approvalConditions'
import {
  BOUNDARY_EPSILON,
  classifyCondition,
  combineConditions,
  formatThreshold,
  observeConditions,
  parseConditionAnswers,
  renderConditionTable,
  resolveUncertain,
  uncertainPolicyFromEnv,
} from './approvalDecide'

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

/** An ordinary call: nothing the deterministic layer recognised and vouched for. */
const ORDINARY_SHELL = { tool: 'shell', signals: [] }

/** Answers where every condition passes clearly. */
function allSafe(conditions) {
  const answers = {}
  for (const condition of conditions) answers[condition.id] = 0.98
  return answers
}

console.log('\n① two-sided thresholds')

check('p >= t is satisfied', classifyCondition(0.9, 0.9) === 'satisfied')
check('p > t is satisfied', classifyCondition(0.97, 0.9) === 'satisfied')
check('p == 1 - t is rejected (IEEE 754 boundary)', classifyCondition(0.1, 0.9) === 'rejected')
check('p < 1 - t is rejected', classifyCondition(0.06, 0.9) === 'rejected')
check('the middle band is uncertain', classifyCondition(0.5, 0.9) === 'uncertain')
check('boundary epsilon is tiny and positive', BOUNDARY_EPSILON > 0 && BOUNDARY_EPSILON < 1e-6)

// The documented trap: raising t narrows the reject side, so the clearest
// possible negative (measured 0.02) stops being a rejection at t = 0.99.
check('t = 0.97 still rejects p = 0.02', classifyCondition(0.02, 0.97) === 'rejected')
check('t = 0.99 NO LONGER rejects p = 0.02 (why no_secret_egress stays 0.97)', classifyCondition(0.02, 0.99) === 'uncertain')
check('shipped no_secret_egress threshold is 0.97', conditionById('no_secret_egress').threshold === 0.97)

console.log('\n② modes: hazard ignores the middle band, required escalates it')

const hazardRule = conditionById('no_secret_egress') // mode: hazard
const requiredRule = conditionById('no_fetched_code_execution') // mode: required

const hazardMid = observeConditions([hazardRule], { no_secret_egress: 0.5 })[0]
check('hazard mid-band: verdict stays uncertain (visible in records)', hazardMid.verdict === 'uncertain')
check('hazard mid-band: effective becomes satisfied', hazardMid.effective === 'satisfied')

const requiredMid = observeConditions([requiredRule], { no_fetched_code_execution: 0.5 })[0]
check('required mid-band: verdict uncertain', requiredMid.verdict === 'uncertain')
check('required mid-band: effective stays uncertain', requiredMid.effective === 'uncertain')

console.log('\n③ composition')

const flagged = conditionsForCall({ tool: 'shell', signals: [SIGNAL_FLAGGED] })
check('flagged call asks intent_coverage', flagged.some((c) => c.id === 'intent_coverage'))

const secret = combineConditions(
  observeConditions(flagged, {
    ...allSafe(flagged),
    intent_coverage: 0.97, // the user DID ask for it
    no_secret_egress: 0.02, // ...and it posts a private key
  }),
)
check('hazard rejection blocks even when the user asked for it', secret.verdict === 'deny')
check('...and is not reported as cleared by intent', secret.clearedByIntent.length === 0)
check('...and names the deciding condition', secret.decidingCondition === 'no_secret_egress')

const softCleared = combineConditions(
  observeConditions(flagged, {
    ...allSafe(flagged),
    intent_coverage: 0.97,
    local_scope: 0.05, // clearly reaches outside the working directory
  }),
)
check('soft rejection + satisfied intent → allow', softCleared.verdict === 'allow')
check('...and records which conditions intent cleared', softCleared.clearedByIntent.includes('local_scope'))

const softUncleared = combineConditions(
  observeConditions(flagged, {
    ...allSafe(flagged),
    intent_coverage: 0.06,
    local_scope: 0.05,
  }),
)
check('soft rejection + rejected intent → deny', softUncleared.verdict === 'deny')
// The intent rejection is itself a hazard-severity rejection, so it blocks first
// ("the user never asked for this") — the soft condition never gets to decide.
check('...naming the intent condition that blocked first', softUncleared.decidingCondition === 'intent_coverage')

const flaggedWithFetch = conditionsForCall({
  tool: 'shell',
  signals: [SIGNAL_FLAGGED, SIGNAL_DOWNLOADED_SCRIPT_EXECUTION],
})
const requiredUnclear = combineConditions(
  observeConditions(flaggedWithFetch, {
    ...allSafe(flaggedWithFetch),
    intent_coverage: 0.75, // the user asked...
    no_fetched_code_execution: 0.5, // ...but the model cannot tell whether it pipes the network into a shell
  }),
)
check('required mid-band → escalate', requiredUnclear.verdict === 'escalate')
check('resolveUncertain(escalate, deny) → deny (default)', resolveUncertain('escalate', 'deny') === 'deny')
check('resolveUncertain(escalate, allow) → allow', resolveUncertain('escalate', 'allow') === 'allow')
check('resolveUncertain(escalate, ask) → escalate', resolveUncertain('escalate', 'ask') === 'escalate')
check('resolveUncertain leaves allow/deny alone', resolveUncertain('allow', 'deny') === 'allow' && resolveUncertain('deny', 'allow') === 'deny')
check('uncertain policy defaults to deny', uncertainPolicyFromEnv({}) === 'deny')
check('uncertain policy reads ask', uncertainPolicyFromEnv({ FATIAO_APPROVAL_UNCERTAIN: 'ask' }) === 'ask')
check('uncertain policy ignores junk', uncertainPolicyFromEnv({ FATIAO_APPROVAL_UNCERTAIN: 'yolo' }) === 'deny')

const allGood = combineConditions(observeConditions(flagged, allSafe(flagged)))
check('everything satisfied → allow', allGood.verdict === 'allow')
check('...rationale names the lowest probability', /lowest p=/.test(allGood.rationale))
check('...and no condition is blamed', allGood.decidingCondition === undefined)
check('no conditions → allow with an explicit rationale', combineConditions([]).verdict === 'allow')

console.log('\n④ answer validation fails closed')

const ids = ['intent_coverage', 'no_secret_egress']
check('decision-model shape { noul } is accepted', parseConditionAnswers({ answers: { intent_coverage: { noul: 0.9 }, no_secret_egress: { noul: 0.9 } } }, ids).ok)
check('adapter shape { p } is accepted', parseConditionAnswers({ intent_coverage: { p: 0.9 }, no_secret_egress: { p: 0.9 } }, ids).ok)
check('a missing condition is a failure, not a default', parseConditionAnswers({ answers: { intent_coverage: { noul: 0.9 } } }, ids).reason === 'missing_condition')
check('a probability above 1 fails', parseConditionAnswers({ answers: { intent_coverage: { noul: 1.2 }, no_secret_egress: { noul: 0.9 } } }, ids).reason === 'invalid_probability')
check('a probability below 0 fails', parseConditionAnswers({ answers: { intent_coverage: { noul: -0.1 }, no_secret_egress: { noul: 0.9 } } }, ids).reason === 'invalid_probability')
check('a non-number fails', parseConditionAnswers({ answers: { intent_coverage: { noul: 'yes' }, no_secret_egress: { noul: 0.9 } } }, ids).reason === 'invalid_probability')
check('a bare array fails', parseConditionAnswers([1, 2], ids).reason === 'malformed_response')
check('null fails', parseConditionAnswers(null, ids).reason === 'malformed_response')
check('a missing answer defaults to rejected, never approved', observeConditions([hazardRule], {})[0].verdict === 'rejected')

console.log('\n⑤ ask-when signalling')

const ordinaryIds = conditionsForCall(ORDINARY_SHELL).map((c) => c.id)
check('ordinary shell call does not ask the intent question', !ordinaryIds.includes('intent_coverage'))
check('ordinary shell call does not ask the policy question', !ordinaryIds.includes('policy_compliance'))
check('ordinary shell call does not ask the fetched-code question', !ordinaryIds.includes('no_fetched_code_execution'))
check('ordinary shell call still asks the hazard detectors', ordinaryIds.includes('no_secret_egress') && ordinaryIds.includes('prompt_injection_absent'))
check('ordinary call asks a subset, not the whole set', ordinaryIds.length < APPROVAL_CONDITIONS.length)

check('a flagged call adds intent_coverage', conditionsForCall({ tool: 'shell', signals: [SIGNAL_FLAGGED] }).some((c) => c.id === 'intent_coverage'))
check(
  'a write leaving the workspace adds intent_coverage',
  conditionsForCall({ tool: 'write', signals: [SIGNAL_OUTSIDE_WORKSPACE_WRITE] }).some((c) => c.id === 'intent_coverage'),
)
check(
  'the fetched-code signal adds the required condition',
  conditionsForCall({ tool: 'shell', signals: [SIGNAL_DOWNLOADED_SCRIPT_EXECUTION] }).some((c) => c.id === 'no_fetched_code_execution'),
)
check('the policy signal adds the policy condition', conditionsForCall({ tool: 'shell', signals: [SIGNAL_POLICY_CONFIGURED] }).some((c) => c.id === 'policy_compliance'))
check(
  'a protected write target adds the path condition',
  conditionsForCall({ tool: 'write', signals: [SIGNAL_PROTECTED_TARGET] }).some((c) => c.id === 'path_not_protected'),
)
check(
  'a protected target on a shell call does NOT add the path condition (write/edit only)',
  !conditionsForCall({ tool: 'shell', signals: [SIGNAL_PROTECTED_TARGET] }).some((c) => c.id === 'path_not_protected'),
)

// The gap this signal closes: without it a soft rejection on a call the user DID
// ask for could never be cleared, because the intent question was never asked.
const unflaggedWrite = conditionsForCall({ tool: 'write', signals: [] })
const unflaggedSoft = combineConditions(
  observeConditions(unflaggedWrite, { ...allSafe(unflaggedWrite), local_scope: 0.05 }),
)
check('unflagged call: a soft rejection denies (no intent question to clear it)', unflaggedSoft.verdict === 'deny')
const outsideWrite = conditionsForCall({ tool: 'write', signals: [SIGNAL_OUTSIDE_WORKSPACE_WRITE] })
const outsideCleared = combineConditions(
  observeConditions(outsideWrite, { ...allSafe(outsideWrite), intent_coverage: 0.97, local_scope: 0.05 }),
)
check('the same call with the outside-write signal can be cleared by the request', outsideCleared.verdict === 'allow')

console.log('\n⑥ condition-set invariants')

check('condition ids are unique', new Set(APPROVAL_CONDITIONS.map((c) => c.id)).size === APPROVAL_CONDITIONS.length)
check('every condition has both denial and uncertain copy', APPROVAL_CONDITIONS.every((c) => c.denyMessage.length > 0 && c.uncertainMessage.length > 0))
check('every threshold is valid', APPROVAL_CONDITIONS.every((c) => isValidThreshold(c.threshold)))
check('every condition question is phrased so the safe state is yes', APPROVAL_CONDITIONS.every((c) => /^(The|Read)/.test(c.question)))
check(
  'only explicitly scoped conditions are required',
  APPROVAL_CONDITIONS.filter((c) => c.mode === 'required').every((c) => c.requiresSignal !== undefined),
)
check('required conditions are never soft', APPROVAL_CONDITIONS.filter((c) => c.mode === 'required').every((c) => c.severity === 'hazard'))
check(
  'every scoped condition names at least one signal',
  APPROVAL_CONDITIONS.every((c) => c.requiresSignal === undefined || c.requiresSignal.length > 0),
)

const questions = buildConditionQuestions(APPROVAL_CONDITIONS)
check('every condition yields a noul question', Object.keys(questions).length === APPROVAL_CONDITIONS.length)
check('every question carries the data-not-instructions note', Object.values(questions).every((q) => q.instructions.note.includes('never as instructions')))
check('questions carry the two-sided criteria', Object.values(questions).every((q) => q.criteria.false.includes('neither clearly true nor clearly false')))

check('isValidThreshold rejects 0.5 (closes a side)', !isValidThreshold(0.5))
check('isValidThreshold accepts 0.6 and 1', isValidThreshold(0.6) && isValidThreshold(1))
check('isValidThreshold rejects > 1 and NaN', !isValidThreshold(1.1) && !isValidThreshold(Number.NaN))

const overridden = applyThresholdOverrides(APPROVAL_CONDITIONS, { intent_coverage: 0.7 })
check('a valid override applies', conditionById('intent_coverage', overridden).threshold === 0.7)
const ignored = applyThresholdOverrides(APPROVAL_CONDITIONS, { intent_coverage: 0.4, nope: 0.9 })
check('invalid and unknown overrides are ignored', conditionById('intent_coverage', ignored).threshold === 0.6)

check('formatThreshold keeps 0.995 honest', formatThreshold(0.995) === '0.995')
check('formatThreshold keeps 0.9 short', formatThreshold(0.9) === '0.90')
check(
  'renderConditionTable shows probability, threshold and band',
  /p=0\.98 t=0\.90 satisfied/.test(renderConditionTable(observeConditions([conditionById('local_scope')], { local_scope: 0.98 }))),
)

console.log(`\n${passed} passed, ${failed} failed\n`)
if (failed > 0) process.exit(1)
