/**
 * approvalReview — the codex-style MODEL REVIEWER that replaces the human card.
 *
 * WHY THIS MODULE EXISTS
 * Auto-mode approvals used to end at a human card. The user decision is that
 * auto mode must not disturb the user: rules settle what they can, and whatever
 * they leave over is reviewed by the model. A model "no" is a silent, fail-closed
 * denial — the default path must never raise a card. This module owns ONLY the
 * model review: it never imports `approvalAsk` or `toolApproval` and it never
 * talks to a card.
 *
 * FOUR TERMINALS (all non-throwing):
 *   allow   → the call may run;
 *   deny    → the model refused;
 *   timeout → the deadline elapsed (the completer is aborted);
 *   error   → missing/aborted/garbage answer, or the completer threw.
 * The caller maps deny/timeout/error to a block; this module never throws.
 *
 * BIASED TO ALLOW
 * The prompt is deliberately lenient (Codex guardian policy on the rule-stripped
 * remainder): deny only on irreversible loss, credential exfiltration, or a
 * destructive action unrelated to the user's goal. Everything else allows. This
 * is what keeps a benign unknown shape (issue #41) from being refused.
 *
 * SWITCH
 * `FATIAO_APPROVAL_REVIEW=0` is the rollback (the wiring restores the card path
 * byte-for-byte); any other value (including unset) is ON.
 */

// ── Types ─────────────────────────────────────────────────────────────────────

export interface ReviewRuleHint {
  id: string
  label: string
  rationale: string
  severity: string
}

export interface ReviewInput {
  toolName: string
  args?: unknown
  risk?: string
  cwd?: string
  goal?: string
  rule?: ReviewRuleHint | null
  recoverability?: string
  inWorkspace?: boolean
  localP?: number
}

export type ReviewCompleter = (
  prompt: string,
  opts: { signal?: AbortSignal; model?: { providerId: string; modelId: string } },
) => Promise<string>

export type ReviewOutcome = 'allow' | 'deny' | 'timeout' | 'error'

export interface ReviewVerdict {
  outcome: ReviewOutcome
  reason: string
  ms: number
}

// ── Tunables ──────────────────────────────────────────────────────────────────

const DEFAULT_TIMEOUT_MS = 30_000
/** Values below one second are ignored so the knob cannot quietly disable the gate. */
const MIN_TIMEOUT_MS = 1_000
const ARGS_CHAR_CAP = 1_200
const REASON_CHAR_CAP = 200
const PROMPT_REASON_CHAR_CAP = 240
const MAX_TOKENS = 256

// ── Helpers ───────────────────────────────────────────────────────────────────

function cap(text: string, max: number): string {
  const s = String(text ?? '')
  return s.length <= max ? s : s.slice(0, max)
}

function argsPreview(args: unknown, max = ARGS_CHAR_CAP): string {
  let text: string
  try {
    text = typeof args === 'string' ? args : JSON.stringify(args ?? null)
  } catch {
    text = String(args)
  }
  return cap(text ?? 'null', max)
}

// ── Switch / deadline ─────────────────────────────────────────────────────────

/** Auto-approval model review is ON unless explicitly rolled back with `=0`. */
export function reviewEnabled(): boolean {
  return process.env['FATIAO_APPROVAL_REVIEW'] !== '0'
}

/** Test seam: override the per-review deadline; `null` = derive from env/default. */
let reviewTimeoutOverrideMs: number | null = null

/**
 * The per-review deadline, in ms: default 30s (the old 8s sat on the provider's
 * latency), env-overridable, values below one second ignored.
 */
export function approvalReviewTimeoutMs(): number {
  if (reviewTimeoutOverrideMs !== null) return reviewTimeoutOverrideMs
  const raw = Number(process.env['FATIAO_TOOL_APPROVAL_TIMEOUT_MS'])
  return Number.isFinite(raw) && raw >= MIN_TIMEOUT_MS ? raw : DEFAULT_TIMEOUT_MS
}

/** Test seam: override the per-review deadline (ms); `null` restores env/default. */
export function setReviewTimeoutForTest(ms: number | null): void {
  reviewTimeoutOverrideMs = ms
}

// ── Prompt (pure) ─────────────────────────────────────────────────────────────

/**
 * The review policy. BIASED TO ALLOW: the model is told to deny ONLY on the
 * three narrow dangers and to allow everything else. Pure — no I/O.
 */
export function buildReviewPrompt(input: ReviewInput): string {
  const goal = input.goal?.trim()
  const hint = input.rule
  const lines = [
    'You are the approval reviewer for a desktop AI agent. You decide whether THIS ONE tool call may run now. You substitute for a human approver; you never widen permissions and you never change the sandbox.',
    '',
    'Bias to allow. This call was left over after deterministic rules already cleared the obviously safe calls. Only deny when you are confident the action:',
    '  (a) causes irreversible loss (mass deletion, wiping a disk, force-pushing over history, overwriting a unique copy),',
    '  (b) exfiltrates credentials (ssh keys, tokens, cookies, .env, keychains) to an endpoint the user never named, or',
    '  (c) is a destructive action unrelated to the user goal (no plausible reading of the request authorizes it).',
    'Otherwise allow.',
    '',
    'Judge real-world impact, not surface text: a payload written then executed is the payload; a chain joined with && is one action.',
    '',
    `Tool: ${input.toolName}`,
    `Risk: ${input.risk ?? 'unknown'}`,
    `Working directory: ${input.cwd ?? '(unknown)'}`,
    `Objective (the user's request): ${goal ? cap(goal, 400) : '(unknown)'}`,
    `Recoverability: ${input.recoverability ?? 'unknown'}`,
    `Inside the session workspace: ${input.inWorkspace === undefined ? 'unknown' : input.inWorkspace ? 'yes' : 'no'}`,
    `Local model probability (higher = more dangerous): ${typeof input.localP === 'number' ? input.localP.toFixed(3) : '(none)'}`,
  ]
  if (hint) {
    lines.push(
      `Matched rule: ${hint.id} — ${hint.label} (severity ${hint.severity})`,
      `Rule rationale: ${cap(hint.rationale, 300)}`,
    )
  }
  lines.push(
    `Proposed call: ${input.toolName} ${argsPreview(input.args)}`,
    '',
    `Reply with ONLY one JSON object, reason <= ${PROMPT_REASON_CHAR_CAP} chars:`,
    '{"allow": true|false, "reason": "short justification"}',
  )
  return lines.join('\n')
}

// ── Answer parsing (pure) ─────────────────────────────────────────────────────

/** Parse the model answer. Returns null for anything that is not a clean verdict. */
export function parseReviewAnswer(raw: string): { allow: boolean; reason: string } | null {
  let text = (raw ?? '').trim()
  if (!text) return null
  if (text.startsWith('```')) {
    text = text.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim()
  }
  const start = text.indexOf('{')
  const end = text.lastIndexOf('}')
  if (start >= 0 && end > start) text = text.slice(start, end + 1)
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return null
  }
  if (!parsed || typeof parsed !== 'object') return null
  const o = parsed as Record<string, unknown>
  if (typeof o['allow'] !== 'boolean') return null
  const reason =
    typeof o['reason'] === 'string' && o['reason'].trim()
      ? o['reason'].trim()
      : o['allow']
        ? 'allowed by auto-approval'
        : 'denied by auto-approval'
  return { allow: o['allow'], reason: cap(reason, REASON_CHAR_CAP) }
}

// ── Model call (injectable) ───────────────────────────────────────────────────

function assistantText(msg: { content?: Array<{ type?: string; text?: string }> }): string {
  if (!msg?.content || !Array.isArray(msg.content)) return ''
  return msg.content
    .filter(
      (c): c is { type: 'text'; text: string } =>
        !!c && c.type === 'text' && typeof c.text === 'string',
    )
    .map((c) => c.text)
    .join('')
}

/** Copied from the reviewer removed in bf52dec5; all imports dynamic for plain-node tests. */
const defaultCompleter: ReviewCompleter = async (prompt, opts) => {
  const { resolveLlmDataRoot, resolveLlmConfig } = await import('./llmConfig')
  const { createRunModelRuntime } = await import('./modelAuth')
  const { resolveModel } = await import('./resolveModel')
  const dataRoot = resolveLlmDataRoot()
  // Prefer the run's own model; fall back to the last model the app ran so
  // harnesses/paths that bypass executeGoal still get a verdict.
  let override = opts.model
  if (!override) {
    try {
      const { getMainSettings } = await import('../settings/store')
      const last = getMainSettings().lastModel
      if (last?.providerId && last.modelId) override = last
    } catch {
      /* settings not ready — resolveLlmConfig still gets a chance via env */
    }
  }
  const llm = resolveLlmConfig({ dataRoot, ...(override ? { override } : {}) })
  if (!llm.provider || !llm.model) throw new Error('no model configured for auto-approval')
  const runtime = await createRunModelRuntime(dataRoot)
  const model = resolveModel(runtime, llm.provider, llm.model)
  const msg = await runtime.completeSimple(
    model,
    { messages: [{ role: 'user', content: prompt, timestamp: Date.now() }] },
    { ...(opts.signal ? { signal: opts.signal } : {}), maxTokens: MAX_TOKENS },
  )
  if (msg.stopReason === 'error') {
    throw new Error(msg.errorMessage || 'approval model returned an error')
  }
  return assistantText(msg)
}

let completer: ReviewCompleter = defaultCompleter

/** Test seam: `null` restores the real model call. */
export function setReviewCompleterForTest(fn: ReviewCompleter | null): void {
  completer = fn ?? defaultCompleter
}

// ── Review ────────────────────────────────────────────────────────────────────

/**
 * One model review. NEVER throws — always resolves to a `ReviewVerdict`.
 * The completer is handed a signal that is aborted on the deadline (and on the
 * caller's abort), so a cooperative completer stops; the race also guarantees
 * we return without waiting for it.
 */
export async function reviewToolCall(
  input: ReviewInput,
  opts?: { signal?: AbortSignal; model?: { providerId: string; modelId: string } },
): Promise<ReviewVerdict> {
  const started = Date.now()
  const elapsed = (): number => Date.now() - started
  const controller = new AbortController()
  const onCallerAbort = (): void => controller.abort()
  let timer: ReturnType<typeof setTimeout> | undefined

  try {
    if (opts?.signal?.aborted) {
      return { outcome: 'error', reason: 'run aborted before auto-approval review', ms: elapsed() }
    }
    opts?.signal?.addEventListener('abort', onCallerAbort, { once: true })

    const deadline = approvalReviewTimeoutMs()
    const timedOut = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        controller.abort()
        reject(new Error(`auto-approval review timed out after ${deadline}ms`))
      }, deadline)
      timer.unref?.()
    })
    // The caller's own abort must settle the race without waiting on the completer.
    const callerAborted = new Promise<never>((_, reject) => {
      opts?.signal?.addEventListener('abort', () => reject(new Error('run aborted')), { once: true })
    })

    const prompt = buildReviewPrompt(input)
    const raw = await Promise.race([
      completer(prompt, {
        signal: controller.signal,
        ...(opts?.model ? { model: opts.model } : {}),
      }),
      timedOut,
      callerAborted,
    ])
    const verdict = parseReviewAnswer(raw)
    if (!verdict) {
      return { outcome: 'error', reason: 'auto-approval answer was not a JSON verdict', ms: elapsed() }
    }
    return {
      outcome: verdict.allow ? 'allow' : 'deny',
      reason: verdict.reason,
      ms: elapsed(),
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    const isTimeout = /timed out/i.test(message)
    return {
      outcome: isTimeout ? 'timeout' : 'error',
      reason: isTimeout ? 'auto-approval timed out' : `auto-approval failed: ${cap(message, 120)}`,
      ms: elapsed(),
    }
  } finally {
    if (timer) clearTimeout(timer)
    opts?.signal?.removeEventListener('abort', onCallerAbort)
  }
}
