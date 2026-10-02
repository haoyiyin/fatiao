/**
 * approvalAsk — Layer 2 of auto-mode approval: the human confirmation card.
 *
 * Layer 0 (`approvalRules.ts`) decides a call by code; when its shape is one it
 * cannot vouch for it returns `ask`. Before M2c that `ask` was surfaced as a
 * synthetic denial, so the model never got a real chance to ask the human. This
 * module is the bridge from that `ask` verdict to the ask plugin's HITL path
 * (`askUserUi.raisePromptIntent`, kind `'approval'`), which renders the dock
 * card (`resources/plugins/ask/ui/client.js`).
 *
 * The card carries three things, all built here:
 *   * 做什么   — the tool + a capped preview of its key argument (`action`);
 *   * 为什么问 — the matched Layer-0 rule id/label/rationale, plus, when the
 *                local engine is on and names one, a `topViolated` reason;
 *   * 影响面   — the target path/domain, recoverability and whether the call
 *                stays inside the session workspace.
 *
 * ANSWER → DECISION (mapped by the caller in `toolApproval.ts`)
 *   approve  → allow this one call; the ask host records a SESSION-scope approval;
 *   always   → allow and whitelist the shape for the PROJECT (the button is shown
 *              only for a recoverable, in-workspace shape; `rememberApproval`
 *              refuses anything else, so a dangerous shape can never persist);
 *   deny     → deny;
 *   undefined (timeout / run teardown / cancel), an unparsable value, or any other
 *              value → NO answer. The CALLER decides what that means: a
 *              recoverable, in-workspace call PROCEEDS (source=ask-unanswered);
 *              an irreversible / out-of-workspace call fails closed.
 *
 * The memory write itself is done by `askUserUi.answerAskUser` from the pending
 * ask's server-side descriptor — this module only supplies it. NOTHING here ever
 * widens or narrows a decision: an unanswerable card is reported as `{ok:false}`
 * and the caller's recoverability ∧ workspace gate is what may then proceed.
 *
 * NO ELECTRON / NO NETWORK at module scope. `askUserUi` is imported lazily so a
 * plain-node selfcheck (which drives the real raise/answer path) never pulls a
 * BrowserWindow.
 */

import type { ApprovalAskView } from './types'
import type { Recoverability } from './approvalRules'

// ── Tunables ──────────────────────────────────────────────────────────────────

/** Card title (the ask host shows this above the three info lines). */
export const APPROVAL_ASK_TITLE = '需要批准'
/** Cap on the '做什么' line (tool + key argument preview). */
export const APPROVAL_ASK_ACTION_CAP = 400
/** How long a card waits for a human before the caller treats it as UNANSWERED.
 *  Two minutes: long enough for a present user to notice the card, short enough
 *  that an unattended run is not parked for a quarter of an hour. A recoverable,
 *  in-workspace call then PROCEEDS (see toolApproval.escalateToHuman); an
 *  irreversible / out-of-workspace call still fails closed. The
 *  `FATIAO_APPROVAL_ASK_TIMEOUT_MS` override is unchanged. */
export const APPROVAL_ASK_TIMEOUT_MS = 2 * 60 * 1000

// ── Types ─────────────────────────────────────────────────────────────────────

/** The matched Layer-0 shape, as far as the card needs it. */
export interface ApprovalAskRule {
  id: string
  label: string
  rationale?: string
}

export interface ApprovalAskInput {
  sessionId?: string
  runId?: string
  toolName: string
  args?: unknown
  /** Matched Layer-0 rule (the "why"). Absent for an unflagged escalation. */
  rule?: ApprovalAskRule | null
  recoverability: Recoverability
  inWorkspace: boolean
  /**
   * Optional local-model reason (the engine's `topViolated`), shown next to the
   * rule label. Purely a reason — it can never change the band or the decision.
   */
  modelReason?: string
  /** Project key for a "这类以后别问" (project-scope) memory write. */
  projectPath?: string
  /**
   * The run's original goal (user request). Fed to the EXPLAINER only — it is
   * never used to decide the call; it just gives the Chinese 做什么/为什么问你
   * copy enough context to be specific.
   */
  goal?: string
  /** Run abort signal: an aborted run fails the card closed. */
  signal?: AbortSignal
}

export type ApprovalAskChoice = 'approve' | 'always' | 'deny'

/** Why no usable answer came back (all fail closed in the caller). */
export type ApprovalAskFailReason = 'unavailable' | 'timeout' | 'cancelled' | 'error'

export type ApprovalAskOutcome =
  | { ok: true; choice: ApprovalAskChoice; requestId: string }
  | { ok: false; reason: ApprovalAskFailReason; requestId?: string; detail?: string }

// ── Switch ────────────────────────────────────────────────────────────────────

/**
 * The card raise has its own kill switch for a fast rollback, but it is only ever
 * reached when Layer 0 is on (the default; `FATIAO_APPROVAL_RULES=0` rolls back).
 * `FATIAO_APPROVAL_ASK=0`
 * restores the pre-M2c silent-denial behaviour without touching the rules.
 */
export function approvalAskEnabled(): boolean {
  return process.env['FATIAO_APPROVAL_ASK'] !== '0'
}

/**
 * Kill switch for the Phase-B AI explanation (the Chinese 做什么/为什么问你 copy
 * generated asynchronously after the card is up). ON by default;
 * `FATIAO_APPROVAL_EXPLAIN=0` skips the whole block for a fast rollback or to
 * debug a card without a model call. It only ever affects DISPLAY — the
 * decision path (and the static rule copy the card falls back to) is untouched.
 */
export function explainEnabled(): boolean {
  return process.env['FATIAO_APPROVAL_EXPLAIN'] !== '0'
}

let askTimeoutOverrideMs: number | null = null

/** The card deadline (ms). `FATIAO_APPROVAL_ASK_TIMEOUT_MS` overrides the default. */
export function approvalAskTimeoutMs(): number {
  if (askTimeoutOverrideMs !== null) return askTimeoutOverrideMs
  const raw = Number(process.env['FATIAO_APPROVAL_ASK_TIMEOUT_MS'])
  return Number.isFinite(raw) && raw > 0 ? raw : APPROVAL_ASK_TIMEOUT_MS
}

/** Test seam: override the card deadline (ms); `null` restores env/default. */
export function setApprovalAskTimeoutForTest(ms: number | null): void {
  askTimeoutOverrideMs = ms
}

// ── View building (pure) ──────────────────────────────────────────────────────

function cap(s: string, max: number): string {
  return s.length <= max ? s : s.slice(0, max - 1) + '…'
}

/** Argument keys that carry the "action", in priority order (mirrors the rules layer). */
const ACTION_KEYS = ['command', 'cmd', 'script', 'path', 'file_path', 'filePath', 'url', 'query', 'pattern', 'text', 'content']

/** The '做什么' line: tool name + a capped preview of the call's key argument. */
export function approvalActionPreview(toolName: string, args: unknown): string {
  const name = String(toolName ?? '')
  let value = ''
  if (typeof args === 'string') {
    value = args
  } else if (args && typeof args === 'object') {
    const o = args as Record<string, unknown>
    for (const key of ACTION_KEYS) {
      const v = o[key]
      if (typeof v === 'string' && v.trim()) {
        value = v.trim()
        break
      }
    }
    if (!value) {
      try {
        value = JSON.stringify(o) ?? ''
      } catch {
        value = String(o)
      }
    }
  } else if (args !== undefined && args !== null) {
    value = String(args)
  }
  return cap(value ? `${name} ${value}` : name, APPROVAL_ASK_ACTION_CAP)
}

function hostOf(url: string): string | null {
  try {
    const u = new URL(url)
    return u.host || null
  } catch {
    return null
  }
}

/** Blast radius for the '影响面' line: the target path and/or the target domain. */
export function approvalTargets(args: unknown): { paths?: string[]; hosts?: string[] } {
  if (!args || typeof args !== 'object') return {}
  const o = args as Record<string, unknown>
  const out: { paths?: string[]; hosts?: string[] } = {}
  for (const key of ['path', 'file_path', 'filePath']) {
    const v = o[key]
    if (typeof v === 'string' && v.trim()) {
      out.paths = [v.trim()]
      break
    }
  }
  const url = o['url']
  if (typeof url === 'string' && url.trim()) {
    const host = hostOf(url.trim())
    if (host) out.hosts = [host]
  }
  return out
}

/** Compose the display view carried on the emitted `ask_user` approval event. */
export function buildApprovalAskView(input: ApprovalAskInput): ApprovalAskView {
  const view: ApprovalAskView = {
    action: approvalActionPreview(input.toolName, input.args),
    recoverability: input.recoverability,
    inWorkspace: input.inWorkspace,
    // Wave 5 — the "这类以后别问" (project-scope) button is offered ONLY when the
    // card can actually persist that choice. `rememberApproval(…, 'project')`
    // refuses a shape-less `uncovered` call (no concrete shape id), so the old
    // recoverability-only condition showed a button whose click was a silent
    // no-op. A concrete rule id + recoverable is exactly the persistable set.
    canRemember: input.recoverability === 'recoverable' && !!input.rule?.id && input.rule.id !== 'none',
  }
  if (input.rule?.id) view.ruleId = input.rule.id
  if (input.rule?.label) view.ruleLabel = input.rule.label
  if (input.rule?.rationale) view.rationale = input.rule.rationale
  if (input.modelReason) view.modelReason = input.modelReason
  const targets = approvalTargets(input.args)
  if (targets.paths) view.paths = targets.paths
  if (targets.hosts) view.hosts = targets.hosts
  return view
}

// ── Raise ─────────────────────────────────────────────────────────────────────

/** Race the pending answer against the card deadline and the run's abort signal. */
async function waitForAnswer(
  promise: Promise<string | boolean | undefined>,
  signal: AbortSignal | undefined,
): Promise<{ value: string | boolean | undefined; timedOut: boolean }> {
  let timer: ReturnType<typeof setTimeout> | undefined
  let onAbort: (() => void) | undefined
  const timeout = new Promise<{ value: undefined; timedOut: true }>((resolve) => {
    timer = setTimeout(() => resolve({ value: undefined, timedOut: true }), approvalAskTimeoutMs())
    timer.unref?.()
  })
  const aborted = new Promise<{ value: undefined; timedOut: false }>((resolve) => {
    if (!signal) return
    if (signal.aborted) {
      resolve({ value: undefined, timedOut: false })
      return
    }
    onAbort = (): void => resolve({ value: undefined, timedOut: false })
    signal.addEventListener('abort', onAbort, { once: true })
  })
  try {
    return await Promise.race([
      promise.then((value) => ({ value, timedOut: false })),
      timeout,
      aborted,
    ])
  } finally {
    if (timer) clearTimeout(timer)
    if (signal && onAbort) signal.removeEventListener('abort', onAbort)
  }
}

/**
 * Raise the approval card through the ask plugin's HITL registry and map the
 * answer to a choice. Never throws; a missing run context (plain-node callers,
 * an unattended run), a disabled card, an error, a timeout or a cancel all return
 * `{ ok: false }` so the caller applies its unanswered-card policy: proceed for a
 * recoverable, in-workspace call, fail closed otherwise.
 */
export async function raiseApprovalCard(input: ApprovalAskInput): Promise<ApprovalAskOutcome> {
  if (!approvalAskEnabled()) return { ok: false, reason: 'unavailable', detail: 'approval card disabled' }
  if (!input.sessionId) return { ok: false, reason: 'unavailable', detail: 'no session id' }

  const view = buildApprovalAskView(input)
  // Server-side descriptor: an 'approve' answer records a session approval and an
  // 'always' answer a project one (askUserUi.answerAskUser). Kept out of the event.
  const memory = {
    toolName: input.toolName,
    ...(input.args !== undefined ? { args: input.args } : {}),
    ...(input.rule?.id ? { shapeId: input.rule.id } : {}),
    ...(input.rule?.label ? { label: input.rule.label } : {}),
    recoverability: input.recoverability,
    inWorkspace: input.inWorkspace,
    ...(input.projectPath ? { projectPath: input.projectPath } : {}),
  }

  let raised: Awaited<ReturnType<typeof import('./askUserUi')['raisePromptIntent']>>
  try {
    const { raisePromptIntent } = await import('./askUserUi')
    raised = raisePromptIntent(input.sessionId, {
      kind: 'approval',
      title: APPROVAL_ASK_TITLE,
      approval: view,
      memory,
    })
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err)
    return { ok: false, reason: 'error', detail }
  }
  if (!raised.ok) return { ok: false, reason: 'unavailable', detail: raised.error }

  const requestId = raised.event.requestId ?? ''
  // Phase B — start the Chinese explanation NOW, in the background, and NEVER
  // await it: the card is already on screen waiting for the human, and the model
  // call has a 6 s ceiling. Blocking here would make the user stare at the card
  // for up to 6 s before it could be answered. `emitAskUserExplain` pushes the
  // result onto the still-open card by requestId (a no-op if it was answered
  // first). Any failure is swallowed — the explanation must never affect the
  // approval. Gated by its own kill switch (`FATIAO_APPROVAL_EXPLAIN=0`).
  if (explainEnabled() && requestId && input.sessionId) {
    const sid = input.sessionId
    void (async () => {
      try {
        // Dynamic imports: keep the model/runtime stack (approvalExplain) and the
        // BrowserWindow-adjacent transport (askUserUi) out of this module's load
        // path, mirroring the existing `await import('./askUserUi')` style.
        const [{ explainApproval }, { emitAskUserExplain }] = await Promise.all([
          import('./approvalExplain'),
          import('./askUserUi'),
        ])
        const r = await explainApproval({
          toolName: input.toolName,
          ...(input.args !== undefined ? { args: input.args } : {}),
          rule: input.rule,
          ...(input.goal ? { goal: input.goal } : {}),
          ...(input.projectPath ? { cwd: input.projectPath } : {}),
          ...(input.signal ? { signal: input.signal } : {}),
        })
        if (r) emitAskUserExplain(sid, requestId, r.what, r.why)
      } catch {
        /* the explanation is display-only: a failure must never touch approval */
      }
    })()
  }
  const answer = await waitForAnswer(raised.promise, input.signal)
  if (answer.value === undefined) {
    return {
      ok: false,
      reason: answer.timedOut ? 'timeout' : 'cancelled',
      ...(requestId ? { requestId } : {}),
    }
  }
  const choice = String(answer.value)
  if (choice === 'approve' || choice === 'always' || choice === 'deny') {
    return { ok: true, choice, requestId }
  }
  // Any other value (free text, a boolean, an empty string) fails closed.
  return { ok: true, choice: 'deny', requestId }
}
