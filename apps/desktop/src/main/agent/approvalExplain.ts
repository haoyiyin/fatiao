/**
 * approvalExplain — Phase B: AI-generated copy for the tool-approval card.
 *
 * The card used to show a raw `tool arg` preview ("做什么") and the matched
 * Layer-0 rule's ENGLISH rationale ("为什么问你"), which the Chinese UI echoed
 * verbatim. This module asks the CURRENT configured model, once per distinct
 * call shape, for a single-sentence Chinese 「what」 + 「why」 pair written for a
 * non-technical user. The card renders it asynchronously: `emitAskUserExplain`
 * (askUserUi) pushes the result onto the already-raised card, which falls back
 * to the old rule text until/unless the model answers.
 *
 * Contract (wired by the caller):
 *   * Model resolution mirrors a run (followUps.ts / refineOnceLlm.ts): settings
 *     lastModel → llmProvider/llmModel, then the standard runtime auth gates.
 *   * HARD timeout of APPROVAL_EXPLAIN_TIMEOUT_MS — the card must never wait on
 *     a slow model, so a timeout returns null and the card keeps the old copy.
 *   * A bounded LRU keyed by the call SHAPE (toolName + rule id + args): the
 *     24-card real session had 12 identical crawl4ai calls and 6 identical reads,
 *     which must cost exactly one model call, not one per card.
 *   * Fail-open: missing auth, no model, timeout, bad JSON, or any throw → null.
 *     This module NEVER throws and NEVER blocks the run.
 *
 * Diag: every attempt appends phase 'approval.explain' (cache hit/miss, ok,
 * durationMs) so a real-machine session can be audited without a debugger.
 */
import type { AssistantMessage } from '@earendil-works/pi-ai'
import type { Model } from '@earendil-works/pi-ai/compat'
import { createHash } from 'crypto'
import { createRunModelRuntime, resolveLegacyRunOverride } from './modelAuth'
import { resolveModel } from './resolveModel'
import { resolveLlmConfig, resolveLlmDataRoot } from './llmConfig'
import { appendDiag } from './agentDiag'
import { assistantMessageText } from './followUps'

/** Hard ceiling for one explanation. A card is already on screen — better to
 *  keep the old rule copy than to make the user wait on a slow model. */
export const APPROVAL_EXPLAIN_TIMEOUT_MS = 6000

/** LRU bound: the same call shape repeats many times per session; 200 distinct
 *  shapes is plenty and keeps memory flat. */
export const APPROVAL_EXPLAIN_CACHE_MAX = 200

/** Per-field cap so a chatty model can't blow up the card's layout. */
const APPROVAL_EXPLAIN_TEXT_CAP = 240
/** Argument preview cap in the prompt. */
const APPROVAL_EXPLAIN_ARGS_CAP = 1200
/** Goal cap in the prompt (the card only needs the gist). */
const APPROVAL_EXPLAIN_GOAL_CAP = 600

export interface ApprovalExplainInput {
  toolName: string
  args?: unknown
  rule?: { id?: string; label?: string; rationale?: string } | null
  goal?: string
  cwd?: string
  signal?: AbortSignal
}

export interface ApprovalExplainResult {
  what: string
  why: string
}

// ── Cache (bounded LRU, keyed by call SHAPE) ──────────────────────────────────

const cache = new Map<string, ApprovalExplainResult>()

/** Test seam: drop every cached explanation. */
export function clearExplainCache(): void {
  cache.clear()
}

/** Deterministic JSON (sorted keys) so the same args always hash the same. */
function stableStringify(value: unknown, depth = 0): string {
  if (value === null || value === undefined) return String(value)
  if (depth > 6) return '"…"'
  if (typeof value === 'string') return JSON.stringify(value)
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  if (Array.isArray(value)) return '[' + value.map((v) => stableStringify(v, depth + 1)).join(',') + ']'
  if (typeof value === 'object') {
    const o = value as Record<string, unknown>
    const body = Object.keys(o)
      .sort()
      .map((k) => JSON.stringify(k) + ':' + stableStringify(o[k], depth + 1))
      .join(',')
    return '{' + body + '}'
  }
  return String(value)
}

/**
 * The shape key. rule id is included (not the label/rationale) so two rules on
 * the same tool+args get their own copy; the raw `what`/`why` never leak into
 * the key. sha1 keeps the map key short regardless of argument size.
 */
function explainCacheKey(input: ApprovalExplainInput): string {
  const shape = stableStringify({
    tool: input.toolName,
    rule: input.rule?.id ?? '',
    args: input.args ?? null,
  })
  return createHash('sha1').update(shape).digest('hex').slice(0, 16)
}

function cacheGet(key: string): ApprovalExplainResult | undefined {
  const hit = cache.get(key)
  if (!hit) return undefined
  // Refresh recency: delete+set moves it to the tail (Map keeps insertion order).
  cache.delete(key)
  cache.set(key, hit)
  return hit
}

function cacheSet(key: string, value: ApprovalExplainResult): void {
  cache.set(key, value)
  while (cache.size > APPROVAL_EXPLAIN_CACHE_MAX) {
    const oldest = cache.keys().next().value
    if (oldest === undefined) break
    cache.delete(oldest)
  }
}

// ── Prompt / parse (pure, exported for tests) ─────────────────────────────────

function cap(s: string, max: number): string {
  return s.length <= max ? s : s.slice(0, max - 1) + '…'
}

function argsPreview(args: unknown): string {
  if (args === undefined) return '(无参数)'
  if (typeof args === 'string') return cap(args, APPROVAL_EXPLAIN_ARGS_CAP)
  try {
    return cap(JSON.stringify(args), APPROVAL_EXPLAIN_ARGS_CAP)
  } catch {
    return cap(String(args), APPROVAL_EXPLAIN_ARGS_CAP)
  }
}

/**
 * The prompt. Output MUST be strict JSON {what, why}; both lines are Chinese,
 * punchy, non-technical and must NOT leak the rule id or English rule text
 * (that is exactly the complaint on the real card).
 */
export function buildApprovalExplainPrompt(input: ApprovalExplainInput): string {
  const lines = [
    '你是「审批确认卡片」的文案助手。用户即将批准或拒绝一次 AI 工具调用，请用简体中文写两句话帮他快速判断。',
    '',
    '【本次调用】',
    `- 工具：${input.toolName || '(未知)'}`,
    `- 参数：${argsPreview(input.args)}`,
  ]
  if (input.cwd) lines.push(`- 工作目录：${input.cwd}`)
  if (input.goal && input.goal.trim()) lines.push(`- 用户目标：${cap(input.goal.trim(), APPROVAL_EXPLAIN_GOAL_CAP)}`)
  if (input.rule && (input.rule.label || input.rule.rationale)) {
    // Rule text is INTERNAL context for the model only — it must be rephrased,
    // never echoed (it is English in the shipped rules).
    lines.push(
      `- 触发规则（内部信息，仅供理解，禁止照抄）：${[input.rule.label, input.rule.rationale].filter(Boolean).join(' — ')}`,
    )
  }
  lines.push(
    '',
    '【输出要求】',
    '- what：一句话（不超过 40 字）说明「这次要做什么」——动词 + 对象 + 目的，例如「读取幻灯片技能文档，以便按它的规范生成你的 PPT」。不要只给路径或参数原文。',
    '- why：一句话（不超过 40 字）说明「为什么要问你」——具体原因或风险，例如「这个操作会修改工作区外的文件，可能影响其它软件」。面向非技术用户，不要出现规则 id、英文或参数名。',
    '- 只输出严格 JSON，不要 markdown 代码块、不要任何多余文字。',
    '',
    '输出格式：{"what":"...","why":"..."}',
  )
  return lines.join('\n')
}

/** Parse the strict-JSON answer. Tolerates a ```json fence; anything else → null. */
export function parseApprovalExplain(raw: string): ApprovalExplainResult | null {
  let text = (raw || '').trim()
  if (!text) return null
  if (text.startsWith('```')) {
    text = text
      .replace(/^```(?:json)?\s*/i, '')
      .replace(/\s*```$/, '')
      .trim()
  }
  const brace = text.indexOf('{')
  if (brace >= 0) text = text.slice(brace)
  const last = text.lastIndexOf('}')
  if (last > 0) text = text.slice(0, last + 1)
  try {
    const parsed = JSON.parse(text) as { what?: unknown; why?: unknown }
    const what = typeof parsed?.what === 'string' ? parsed.what.trim() : ''
    const why = typeof parsed?.why === 'string' ? parsed.why.trim() : ''
    if (!what || !why) return null
    return { what: cap(what, APPROVAL_EXPLAIN_TEXT_CAP), why: cap(why, APPROVAL_EXPLAIN_TEXT_CAP) }
  } catch {
    return null
  }
}

// ── Model call ────────────────────────────────────────────────────────────────

type ExplainModel = { runtime: Awaited<ReturnType<typeof createRunModelRuntime>>; model: Model<any> }

/**
 * Resolve the run model the same way a normal turn does. Returns null (never
 * throws) when settings/env carry no model, or when the provider has no
 * usable auth — then the caller keeps the static card copy.
 */
async function resolveExplainModel(): Promise<ExplainModel | null> {
  try {
    let override: { providerId: string; modelId: string } | undefined
    try {
      const { getMainSettings } = await import('../settings/store')
      const s = getMainSettings()
      if (s.lastModel?.providerId && s.lastModel?.modelId) override = s.lastModel
      else if (s.llmProvider && s.llmModel) override = { providerId: s.llmProvider, modelId: s.llmModel }
    } catch {
      /* settings not ready — fall through to env/config resolution */
    }
    const dataRoot = resolveLlmDataRoot()
    const llm = resolveLlmConfig({ dataRoot, override })
    if (!llm.provider || !llm.model) return null
    const runtime = await createRunModelRuntime(dataRoot)
    if (llm.apiKey) {
      await runtime.setRuntimeApiKey(llm.provider, llm.apiKey)
    } else if (!runtime.hasConfiguredAuth(llm.provider)) {
      const legacyKey = resolveLegacyRunOverride(dataRoot, llm.provider)
      if (legacyKey) await runtime.setRuntimeApiKey(llm.provider, legacyKey)
    }
    if (!runtime.hasConfiguredAuth(llm.provider)) return null
    const model = resolveModel(runtime, llm.provider, llm.model)
    return { runtime, model }
  } catch {
    return null
  }
}

async function completeExplain(
  resolved: ExplainModel,
  input: ApprovalExplainInput,
  signal: AbortSignal,
): Promise<ApprovalExplainResult | null> {
  try {
    const msg: AssistantMessage = await resolved.runtime.completeSimple(
      resolved.model,
      { messages: [{ role: 'user', content: buildApprovalExplainPrompt(input), timestamp: Date.now() }] },
      // No temperature: several providers (openai-codex / custom routers) reject
      // it outright — omitting it is portable (see followUps.ts).
      { signal, maxTokens: 400 },
    )
    if (msg.stopReason === 'error' || msg.stopReason === 'aborted') return null
    return parseApprovalExplain(assistantMessageText(msg))
  } catch {
    return null
  }
}

/**
 * Explain one approval card in Chinese. Never throws; returns null on ANY
 * failure (no model / no auth / timeout / abort / bad JSON), in which case the
 * card keeps the old static rule copy.
 */
export async function explainApproval(input: ApprovalExplainInput): Promise<ApprovalExplainResult | null> {
  const dataRoot = resolveLlmDataRoot()
  const t0 = Date.now()
  const ruleId = input.rule?.id
  const diag = (entry: Record<string, unknown>): void =>
    appendDiag(dataRoot, {
      phase: 'approval.explain',
      toolName: input.toolName,
      ...(ruleId ? { ruleId } : {}),
      ts: Date.now(),
      ...entry,
    })

  try {
    if (input.signal?.aborted) {
      diag({ skip: 'aborted' })
      return null
    }

    const key = explainCacheKey(input)
    const cached = cacheGet(key)
    if (cached) {
      diag({ cache: 'hit', ok: true, durationMs: Date.now() - t0 })
      return cached
    }

    // Hard timeout: abort the in-flight request at the deadline so the model
    // call itself stops too (not just the await).
    const ctrl = new AbortController()
    const onAbort = (): void => ctrl.abort()
    if (input.signal) input.signal.addEventListener('abort', onAbort, { once: true })
    let timer: ReturnType<typeof setTimeout> | undefined
    const timedOut = new Promise<null>((resolve) => {
      timer = setTimeout(() => {
        ctrl.abort()
        resolve(null)
      }, APPROVAL_EXPLAIN_TIMEOUT_MS)
      timer.unref?.()
    })

    try {
      const resolved = await resolveExplainModel()
      if (!resolved) {
        diag({ cache: 'miss', skip: 'no_model', durationMs: Date.now() - t0 })
        return null
      }
      const produced = await Promise.race([completeExplain(resolved, input, ctrl.signal), timedOut])
      if (!produced) {
        diag({
          cache: 'miss',
          ok: false,
          ...(ctrl.signal.aborted && !input.signal?.aborted ? { skip: 'timeout' } : { skip: 'no_result' }),
          durationMs: Date.now() - t0,
        })
        return null
      }
      cacheSet(key, produced)
      diag({ cache: 'miss', ok: true, durationMs: Date.now() - t0 })
      return produced
    } finally {
      if (timer) clearTimeout(timer)
      if (input.signal) input.signal.removeEventListener('abort', onAbort)
    }
  } catch {
    // Defensive: nothing above is expected to throw, but the card must never
    // be broken by an explain failure.
    diag({ skip: 'error', durationMs: Date.now() - t0 })
    return null
  }
}
