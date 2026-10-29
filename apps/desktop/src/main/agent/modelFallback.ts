/**
 * Model fallback — run THIS turn on a larger-window model of the SAME provider
 * when the user's chosen model cannot hold even the smallest possible request.
 *
 * WHY THIS EXISTS (product decision, approved)
 *
 * The pre-send slim (`contextBudget.ts` + `contextSlim.ts`) plus its one
 * aggressive retry covers almost every overflow. There is one state they cannot
 * cover: the user's model window is smaller than the smallest request that can
 * possibly be sent — the composed system prompt + the active tool declarations +
 * the last user message. Nothing can be slimmed away there (the last user
 * message is never dropped, the system prompt and the tool declarations are
 * always sent), so a second attempt with the SAME model is guaranteed to
 * overflow again. The approved answer: run the turn on a LARGER-window model
 * from the SAME provider, silently, and leave ONE neutral sentence in the
 * conversation. The user's own model selection is never written anywhere — this
 * is a runtime re-point of pi's session for this attempt only; the next run
 * re-applies the selected model.
 *
 * ── WHAT LIVES HERE ─────────────────────────────────────────────────────────
 *
 *  · `pickLargerWindowModel` — PURE selector: which row to run on instead.
 *    Zero I/O, no clock, no randomness, deterministic (see the rules below).
 *  · `minimalPayloadTokens` / `minimalPayloadExceedsWindow` — PURE predicates
 *    for "even the smallest request does not fit this window".
 *  · `collectModelWindowRows` — the ONLY impure piece: builds the candidate
 *    rows from the seat's own model registry. Kept here so both seats (the
 *    in-process one and the sandbox worker) build identical rows without a
 *    second ModelRuntime — each seat already holds one at run time.
 *
 * ── SELECTOR RULES (each has an assertion in modelFallback.selfcheck.mjs) ────
 *
 *  1. SAME provider only: a cross-provider switch would change the account,
 *     the key and the billing — never do it silently.
 *  2. Strictly larger, and big enough: a candidate's window must be STRICTLY
 *     greater than the current model's window (`>`, not `>=` — an equal window
 *     is the model that just failed) AND `>= requiredTokens`, i.e. it must
 *     actually hold the smallest request that can be sent.
 *  3. Smallest viable window wins: among the candidates of rule 2 the SMALLEST
 *     window is chosen, so a fallback never costs the user a jump to a much
 *     more expensive model. Ties (two ids with the same window) are broken by
 *     `modelId` ascending — a stable, order-independent, deterministic rule:
 *     the same row SET always yields the same row, whatever order it arrived in.
 *  4. The current model itself is never a candidate (`providerId`+`modelId`).
 *  5. A row whose window is missing, non-numeric or ≤ 0 does not participate —
 *     never guess a window.
 *  6. No candidate → `null`. The caller keeps its existing behaviour (the
 *     neutral "already retried, still failed" sentence); it must never invent a
 *     switch.
 *  7. The current model's own window may be given explicitly (`currentWindow`,
 *     the seat's live `session.model.contextWindow`); otherwise it is read off
 *     the current model's own row. If neither is known, `null` — "strictly
 *     larger" cannot be proven.
 *
 * ── THE USER-VISIBLE SIDE ───────────────────────────────────────────────────
 *
 * `MODEL_SWITCHED_NOTICE_KEY` is the i18n key of the ONE neutral line the user
 * sees (zh/en in `renderer i18n.ts` + the seven shipped `locale-*` packs). It is
 * emitted on the existing `assistant_text` channel with `noticeKey` set and the
 * renderer resolves it through `t(locale, key)` — the same split error codes use
 * (`fatiaoCode` → `chat.err.<code>`). The copy therefore contains NO model name,
 * NO window and NO compaction vocabulary, in every shipped language.
 */

import { estimateMessageTokens } from './contextUsage'
import { AGGRESSIVE_RESERVE_TOKENS } from './contextSlim'
import {
  filterRetiredModels,
  type ModelSelection,
} from './modelCatalog/index'

/**
 * i18n key of the one neutral notice shown after a silent model switch. Resolved
 * by the renderer (`renderer/src/i18n/i18n.ts` + the `locale-*` packs), never
 * translated here: the seats do not know the user's UI language.
 */
export const MODEL_SWITCHED_NOTICE_KEY = 'chat.notice.modelSwitched'

/**
 * i18n key of the one neutral notice shown when the provider cut the reply short
 * because the output budget ran out (`stopReason === 'length'`). Same channel and
 * same resolution rule as `MODEL_SWITCHED_NOTICE_KEY`: the seats emit the KEY, the
 * renderer resolves it, so no copy is translated in main. The copy states the
 * OUTCOME only — no model name, no token count, no jargon.
 */
export const OUTPUT_TRUNCATED_NOTICE_KEY = 'chat.notice.outputTruncated'

/** agent-diag.jsonl phase of a model-switch decision (排障用，绝不进用户文案). */
export const MODEL_FALLBACK_PHASE = 'context.model_fallback'

/**
 * Headroom the switched-to model must still leave below its window. Same number
 * the second attempt's budget uses (`AGGRESSIVE_RESERVE_TOKENS`) — the fallback
 * is the third and last attempt, so it is judged with the same generosity.
 */
export const MINIMAL_PAYLOAD_RESERVE_TOKENS = AGGRESSIVE_RESERVE_TOKENS

/** One selectable model, with the window that decides the fit. */
export interface ModelWindowRow {
  providerId: string
  modelId: string
  /** `Model.contextWindow`, in tokens. Missing/non-numeric/≤ 0 → excluded. */
  contextWindow?: number
}

/** What the selector needs to know about the situation. */
export interface LargerWindowQuery {
  /** The model the user selected (and the one that just overflowed). */
  providerId: string
  modelId: string
  /** Tokens the candidate window must at least hold (see
   *  {@link minimalPayloadTokens}). */
  requiredTokens: number
  /** Live window of the current model. Optional — see rule 7. */
  currentWindow?: number
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function finiteOr(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback
}

/** A usable model window: a finite number > 0, else `undefined`. */
function usableWindow(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined
}

/**
 * Pick the model to run this turn on instead of the current one, or `null`.
 *
 * Pure and total: garbage input, a missing/unknown window or an exhausted
 * candidate set all answer `null` (the caller then keeps its existing
 * behaviour). Rules 1-7 in the file header; the tie-break of rule 3 makes the
 * answer independent of the input order.
 */
export function pickLargerWindowModel(
  rows: readonly ModelWindowRow[] | null | undefined,
  query: LargerWindowQuery | null | undefined,
): ModelWindowRow | null {
  const q = isRecord(query) ? (query as unknown as LargerWindowQuery) : undefined
  const providerId = typeof q?.providerId === 'string' ? q.providerId : ''
  const modelId = typeof q?.modelId === 'string' ? q.modelId : ''
  const requiredTokens = finiteOr(q?.requiredTokens, NaN)
  if (!providerId || !modelId || !Number.isFinite(requiredTokens)) return null
  const candidates: readonly ModelWindowRow[] = Array.isArray(rows)
    ? (rows as readonly ModelWindowRow[])
    : []

  // Rule 7: the current model's window — the live value when given, else its own
  // row (first usable one). Unknown → "strictly larger" is unprovable.
  let currentWindow = usableWindow(q?.currentWindow)
  if (currentWindow === undefined) {
    for (const row of candidates) {
      if (row?.providerId !== providerId || row?.modelId !== modelId) continue
      currentWindow = usableWindow(row.contextWindow)
      if (currentWindow !== undefined) break
    }
  }
  if (currentWindow === undefined) return null

  let best: ModelWindowRow | null = null
  let bestWindow = 0
  for (const row of candidates) {
    const rowProvider = typeof row?.providerId === 'string' ? row.providerId : ''
    const rowModel = typeof row?.modelId === 'string' ? row.modelId : ''
    if (rowProvider !== providerId) continue // rule 1
    if (rowModel === modelId) continue // rule 4
    const window = usableWindow(row?.contextWindow) // rule 5
    if (window === undefined) continue
    if (window <= currentWindow) continue // rule 2 (strictly larger)
    if (window < requiredTokens) continue // rule 2 (big enough)
    // Rule 3: smallest window wins; equal windows break on the model id so the
    // result never depends on the order the rows were collected in.
    if (best === null || window < bestWindow || (window === bestWindow && rowModel < best.modelId)) {
      best = { providerId: rowProvider, modelId: rowModel, contextWindow: window }
      bestWindow = window
    }
  }
  return best
}

/** Input of the "smallest possible request" estimate. */
export interface MinimalPayloadInput {
  /** System prompt + tool declarations, in chars — exactly what
   *  `contextSlim.systemPromptChars` measures and the budget deducts as
   *  `ceil(chars / 4)`. */
  systemPromptChars: number
  /** Retry headroom kept below the window (default
   *  {@link MINIMAL_PAYLOAD_RESERVE_TOKENS}). */
  reserveTokens?: number
}

/**
 * Message-side tokens of the LAST user message — the one message every slim
 * keeps (`contextBudget` never truncates or drops the most recent turn).
 * `0` when there is no user message (nothing pinned → the caller's estimate is
 * then the system side alone).
 */
export function lastUserMessageTokens(messages: readonly unknown[] | null | undefined): number {
  if (!Array.isArray(messages)) return 0
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]
    if (isRecord(message) && message.role === 'user') return estimateMessageTokens(message)
  }
  return 0
}

/**
 * Tokens of the SMALLEST request that can possibly be sent for this turn: the
 * system prompt + the tool declarations (always sent, `ceil(chars/4)`) + the
 * last user message (never dropped) + the retry headroom.
 *
 * Pure, and a LOWER BOUND on what any retry would really need — the real
 * request also carries whatever of the last turn the aggressive budget kept
 * verbatim (pi's own effective system prompt may be longer than the composed
 * one, too). That is the point: when even this lower bound does not fit the
 * window, no amount of slimming can save the turn, which is exactly the state
 * that justifies a model fallback.
 */
export function minimalPayloadTokens(
  messages: readonly unknown[] | null | undefined,
  input: MinimalPayloadInput | null | undefined,
): number {
  const opts = isRecord(input) ? (input as unknown as MinimalPayloadInput) : undefined
  const chars = Math.max(0, finiteOr(opts?.systemPromptChars, 0))
  const reserve = Math.max(0, finiteOr(opts?.reserveTokens, MINIMAL_PAYLOAD_RESERVE_TOKENS))
  return Math.ceil(chars / 4) + lastUserMessageTokens(messages) + reserve
}

/**
 * TRUE only when even {@link minimalPayloadTokens} cannot fit `window` — the
 * trigger of the fallback. An unknown window (missing/non-numeric/≤ 0) is never
 * treated as "too small": without a window there is nothing to compare, so the
 * answer is `false` (never guess, never switch blind).
 */
export function minimalPayloadExceedsWindow(
  messages: readonly unknown[] | null | undefined,
  input: MinimalPayloadInput & { window: number },
): boolean {
  const opts = isRecord(input) ? (input as unknown as MinimalPayloadInput & { window: number }) : undefined
  const window = usableWindow(opts?.window)
  if (window === undefined) return false
  return minimalPayloadTokens(messages, opts) > window
}

// ── the only impure piece: build the candidate rows ─────────────────────────
// Both seats hold a ModelRuntime at run time (the in-process seat via
// `createRunModelRuntime`, the sandbox worker's own instance), so this takes the
// seat's OWN registry instead of importing the host-only singleton: the same
// implementation therefore works inside the sandbox worker process too.

/** Structural `ModelRuntime` surface this module needs. */
export interface ModelWindowRuntime {
  getProviders(): readonly { id: string }[]
  getModels(providerId: string): readonly { id: string; contextWindow?: number }[]
  /** Absent on a bare stub → every provider counts (tests). */
  hasConfiguredAuth?(providerId: string): boolean
}

/**
 * Rows for {@link pickLargerWindowModel} from a live model registry: every model
 * of every provider that has usable auth right now, with ids retired upstream
 * dropped — the same filters the settings model list applies (`keep` = the
 * current selection, so a retired model the user is on is not hidden from us
 * either). Never throws: a broken registry yields no rows (no fallback) rather
 * than a broken run.
 */
export function collectModelWindowRows(
  runtime: ModelWindowRuntime | null | undefined,
  opts?: {
    keep?: ModelSelection | readonly ModelSelection[] | null
    env?: Record<string, string | undefined>
  },
): ModelWindowRow[] {
  try {
    if (!runtime || typeof runtime.getProviders !== 'function' || typeof runtime.getModels !== 'function') {
      return []
    }
    const keep = opts?.keep ?? null
    const rows: ModelWindowRow[] = []
    for (const provider of runtime.getProviders()) {
      const providerId = typeof provider?.id === 'string' ? provider.id : ''
      if (!providerId) continue
      if (typeof runtime.hasConfiguredAuth === 'function' && !runtime.hasConfiguredAuth(providerId)) continue
      for (const model of filterRetiredModels(providerId, runtime.getModels(providerId), keep, opts?.env)) {
        const modelId = typeof model?.id === 'string' ? model.id : ''
        if (!modelId) continue
        const window = typeof model?.contextWindow === 'number' ? model.contextWindow : undefined
        rows.push(window === undefined ? { providerId, modelId } : { providerId, modelId, contextWindow: window })
      }
    }
    return rows
  } catch {
    return []
  }
}
