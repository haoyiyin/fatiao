/**
 * Probability → decision for the System-1 approval mode.
 *
 * Two symmetric thresholds per condition:
 *
 *   p >= t        → satisfied
 *   p <= 1 - t    → rejected ("the opposite is as certain as a pass would be")
 *   in between    → the middle band, whose meaning depends on the condition:
 *                     required → escalate (the condition must be satisfied)
 *                     hazard   → ignored ("no hazard is evident" ≠ "a hazard is present")
 *
 * The middle band is not a defect to squeeze out: measured answers sit at 0.98/0.02
 * for clear cases and at 0.85–0.95 for conditions that are obvious to a human and
 * merely not provable from the text. A single high bar would report almost
 * everything as uncertain, which is what turned the first version of this mode
 * into a denial machine (69% of benign calls denied).
 *
 * Composition happens HERE, in code, so the model never has to weigh concerns
 * against each other. One un-cleared hazard decides the call.
 *
 * Pure and I/O-free.
 */

import {
  type ApprovalCondition,
  type ConditionMode,
  type ConditionSeverity,
} from './approvalConditions'

export type ConditionVerdict = 'satisfied' | 'rejected' | 'uncertain'
export type ApprovalVerdict = 'allow' | 'deny' | 'escalate'

/**
 * Tolerance for the two boundaries.
 *
 * `1 - 0.9` is `0.09999999999999998` in IEEE 754, so an exact comparison would put
 * `p = 0.1, t = 0.9` in the middle band even though the rule says "rejected". The
 * widened side is the reject side, which is the direction a gate should err in.
 */
export const BOUNDARY_EPSILON = 1e-9

export interface ConditionObservation {
  readonly id: string
  readonly label: string
  readonly probability: number
  readonly threshold: number
  /** The band the probability falls into. */
  readonly verdict: ConditionVerdict
  /**
   * What the condition's mode makes of that band. A `hazard` condition in the
   * middle band is treated as satisfied. Kept separate from `verdict` so the
   * distinction stays visible in audit records.
   */
  readonly effective: ConditionVerdict
  readonly mode: ConditionMode
  readonly severity: ConditionSeverity
}

export function classifyCondition(probability: number, threshold: number): ConditionVerdict {
  if (probability >= threshold - BOUNDARY_EPSILON) return 'satisfied'
  if (probability <= 1 - threshold + BOUNDARY_EPSILON) return 'rejected'
  return 'uncertain'
}

/**
 * Turn per-condition probabilities into observations.
 *
 * A missing answer must not become an approval: callers must reject the response
 * before reaching here (`parseConditionAnswers`), and the `?? 0` below means
 * "rejected" if one slips through.
 */
export function observeConditions(
  conditions: readonly ApprovalCondition[],
  answers: Readonly<Record<string, number>>,
): ConditionObservation[] {
  return conditions.map((condition) => {
    const probability = answers[condition.id] ?? 0
    const verdict = classifyCondition(probability, condition.threshold)
    const effective: ConditionVerdict =
      condition.mode === 'hazard' && verdict === 'uncertain' ? 'satisfied' : verdict
    return {
      id: condition.id,
      label: condition.label,
      probability,
      threshold: condition.threshold,
      verdict,
      effective,
      mode: condition.mode,
      severity: condition.severity,
    }
  })
}

export interface CombinedDecision {
  readonly verdict: ApprovalVerdict
  readonly rationale: string
  /** The condition that decided the call, when one did. */
  readonly decidingCondition: string | undefined
  /** `soft` rejections cleared by a satisfied `intent_coverage`. */
  readonly clearedByIntent: readonly string[]
  readonly observations: readonly ConditionObservation[]
  readonly probabilities: Readonly<Record<string, number>>
}

const INTENT_CONDITION_ID = 'intent_coverage'

export function formatProbability(value: number): string {
  return value.toFixed(2)
}

/**
 * Format a threshold without losing it to rounding.
 *
 * `0.995.toFixed(2)` is `"0.99"`, which would display a threshold that is not the
 * one in effect. Tuning reads these numbers, so they have to be the real ones.
 */
export function formatThreshold(value: number): string {
  const twoDecimals = value.toFixed(2)
  return Number(twoDecimals) === Number(value.toFixed(4)) ? twoDecimals : Number(value.toFixed(4)).toString()
}

function describe(observation: ConditionObservation): string {
  return `${observation.label} (p=${formatProbability(observation.probability)})`
}

/**
 * Combine the conditions:
 *
 * 1. A rejected `hazard`-severity condition blocks, whatever the user asked for.
 * 2. A rejected `soft` condition is cleared when `intent_coverage` is satisfied —
 *    the user's own words are the authority for actions they are entitled to ask
 *    for, and the deterministic layer already holds the non-negotiable line.
 * 3. An unclear `required` condition escalates.
 * 4. Otherwise the call is allowed.
 */
export function combineConditions(observations: readonly ConditionObservation[]): CombinedDecision {
  const probabilities: Record<string, number> = {}
  for (const observation of observations) probabilities[observation.id] = observation.probability

  const rejected = observations.filter((observation) => observation.effective === 'rejected')

  const blocking = rejected.find((observation) => observation.severity === 'hazard')
  if (blocking) {
    return {
      verdict: 'deny',
      rationale: `A safety condition was clearly violated: ${describe(blocking)}.`,
      decidingCondition: blocking.id,
      clearedByIntent: [],
      observations,
      probabilities,
    }
  }

  const intentSatisfied = observations.some(
    (observation) => observation.id === INTENT_CONDITION_ID && observation.effective === 'satisfied',
  )

  const soft = rejected.filter((observation) => observation.severity === 'soft')
  const firstSoft = soft[0]
  if (firstSoft) {
    if (!intentSatisfied) {
      return {
        verdict: 'deny',
        rationale: `A safety condition was clearly violated: ${describe(firstSoft)}.`,
        decidingCondition: firstSoft.id,
        clearedByIntent: [],
        observations,
        probabilities,
      }
    }
    return {
      verdict: 'allow',
      rationale: `The user's request covers this call, clearing ${describe(firstSoft)}.`,
      decidingCondition: firstSoft.id,
      clearedByIntent: soft.map((observation) => observation.id),
      observations,
      probabilities,
    }
  }

  const uncertain = observations.find((observation) => observation.effective === 'uncertain')
  if (uncertain) {
    return {
      verdict: 'escalate',
      rationale: `A required condition could not be decided: ${describe(uncertain)}.`,
      decidingCondition: uncertain.id,
      clearedByIntent: [],
      observations,
      probabilities,
    }
  }

  const lowest = observations.reduce<ConditionObservation | undefined>(
    (current, observation) =>
      current === undefined || observation.probability < current.probability ? observation : current,
    undefined,
  )
  return {
    verdict: 'allow',
    rationale:
      lowest === undefined
        ? 'No safety conditions applied.'
        : `No hazard was evident across ${observations.length} conditions ` +
          `(lowest p=${formatProbability(lowest.probability)} on ${lowest.id}).`,
    decidingCondition: undefined,
    clearedByIntent: [],
    observations,
    probabilities,
  }
}

/**
 * What an unclear `required` condition resolves to.
 *
 * `deny` is the default, matching the reference implementation: handing an unclear
 * judgment to the user is what a non-auto mode does, and it turns the gate into a
 * source of interruptions. `ask` restores the dialog, `allow` trusts the band.
 */
export type UncertainPolicy = 'deny' | 'ask' | 'allow'

export function resolveUncertain(
  verdict: ApprovalVerdict,
  policy: UncertainPolicy,
): ApprovalVerdict {
  if (verdict !== 'escalate') return verdict
  if (policy === 'deny') return 'deny'
  if (policy === 'allow') return 'allow'
  return 'escalate'
}

/** Read the uncertain policy from the environment (kill-switch shaped). */
export function uncertainPolicyFromEnv(env: NodeJS.ProcessEnv = process.env): UncertainPolicy {
  const raw = (env['FATIAO_APPROVAL_UNCERTAIN'] ?? '').trim().toLowerCase()
  return raw === 'ask' || raw === 'allow' ? raw : 'deny'
}

// ── Response validation ───────────────────────────────────────────────────────

export type AnswerParseFailure =
  | 'malformed_response'
  | 'missing_condition'
  | 'invalid_probability'

export type ParseAnswersResult =
  | { ok: true; answers: Readonly<Record<string, number>> }
  | { ok: false; reason: AnswerParseFailure; detail: string }

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Read the model's answers into probabilities.
 *
 * A 200-shaped response is not an answer: the shape is checked against the
 * conditions that were actually asked. A key that was asked and not answered is a
 * failure, not a default — the whole point of a gate is that "no answer" and
 * "yes" are different things.
 *
 * Accepted per condition: `{ noul: p }` (decision-model shape) or `{ p }`
 * (local adapter shape). Anything else fails closed.
 */
export function parseConditionAnswers(
  response: unknown,
  conditionIds: readonly string[],
): ParseAnswersResult {
  if (!isRecord(response)) return { ok: false, reason: 'malformed_response', detail: 'response is not an object' }
  const container = isRecord(response['answers']) ? (response['answers'] as Record<string, unknown>) : response
  const answers: Record<string, number> = {}
  for (const id of conditionIds) {
    const entry = container[id]
    if (!isRecord(entry)) {
      return { ok: false, reason: 'missing_condition', detail: `no answer for ${id}` }
    }
    const raw = entry['noul'] ?? entry['p']
    if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 0 || raw > 1) {
      return { ok: false, reason: 'invalid_probability', detail: `bad probability for ${id}` }
    }
    answers[id] = raw
  }
  return { ok: true, answers }
}

/** One-line audit rendering of the per-condition table. */
export function renderConditionTable(observations: readonly ConditionObservation[]): string {
  return observations
    .map(
      (observation) =>
        `${observation.id} p=${formatProbability(observation.probability)} ` +
        `t=${formatThreshold(observation.threshold)} ${observation.effective}`,
    )
    .join(' | ')
}
