/**
 * Bidirectional relay protocol adapter (issue #73).
 *
 * Translates between FatiaoAI relay wire formats (`openai` Chat Completions
 * and `anthropic` Messages) and each adapter's native API
 * (`openai-completions` | `anthropic-messages` | `openai-responses`) for all
 * six (vendor x nativeApi) pairs, streaming and non-streaming.
 *
 * Wire contract (fatiaoai gateway):
 *  - streaming: `provider.chunk` frames carry raw SSE event text WITHOUT the
 *    trailing `\n\n`; the gateway re-appends it. `[DONE]` is never emitted as
 *    a chunk — `provider.done` terminates the turn.
 *  - usage is always the normalized `{input_tokens, output_tokens,
 *    cache_read_tokens, cache_write_tokens}` shape, parsed from real upstream
 *    usage (never fabricated: a usage-less malformed stream fails).
 */
import { createHash, randomUUID } from 'node:crypto'
import { sanitizeOAuthError } from '../providers/shared'
import type { NativeApi, RelayErrorCode, RelayUsage, RelayVendor } from './types'

const MAX_RELAY_ERROR_LENGTH = 240

function readRelayCauseField(node: object, key: 'code' | 'message'): string {
  try {
    const v = (node as Record<string, unknown>)[key]
    if (typeof v === 'string') return v.trim()
    if (typeof v === 'number' && Number.isFinite(v)) return String(v)
  } catch { /* hostile getter must not break error formatting */ }
  return ''
}

function readRelayCause(node: object): unknown {
  try { return (node as { cause?: unknown }).cause } catch { return undefined }
}

function redactRelayCredentials(text: string): string {
  return text
    .replace(/fatiao_node_[A-Za-z0-9_-]+/g, '[REDACTED]')
    .replace(/\bsk-[A-Za-z0-9_-]+/g, '[REDACTED]')
    .replace(/Bearer\s+\S+/gi, 'Bearer [REDACTED]')
    .replace(/([?&](?:key|token|access_token|secret|api_key|apikey)=)[^&\s]+/gi, '$1[REDACTED]')
}

function finalizeRelayError(text: string): string {
  const collapsed = sanitizeOAuthError(redactRelayCredentials(text)).replace(/\s+/g, ' ').trim()
  return collapsed.length > MAX_RELAY_ERROR_LENGTH ? collapsed.slice(0, MAX_RELAY_ERROR_LENGTH) : collapsed
}

export function sanitizeRelayError(err: unknown): string {
  const isObjectLike = (typeof err === 'object' && err !== null) || typeof err === 'function'
  let outer = ''
  if (err instanceof Error) outer = err.message
  else if (typeof err === 'object' && err !== null) outer = readRelayCauseField(err, 'message') || String(err)
  else outer = String(err)
  outer = outer.trim()

  const seen = new WeakSet<object>()
  const recorded = new Set<string>()
  if (outer) recorded.add(outer)
  const details: string[] = []
  if (isObjectLike) seen.add(err as object)
  let current: unknown = isObjectLike ? readRelayCause(err as object) : undefined
  let depth = 0
  while (current !== null && current !== undefined && depth < 3) {
    const currentIsObjectLike = (typeof current === 'object' && current !== null) || typeof current === 'function'
    if (currentIsObjectLike) {
      const obj = current as object
      if (seen.has(obj)) break
      seen.add(obj)
    }
    const code = currentIsObjectLike ? readRelayCauseField(current as object, 'code') : ''
    const message = currentIsObjectLike
      ? readRelayCauseField(current as object, 'message')
      : typeof current === 'string'
        ? current.trim()
        : typeof current === 'number' && Number.isFinite(current)
          ? String(current)
          : ''
    for (const piece of [code, message]) {
      if (!piece || recorded.has(piece)) continue
      recorded.add(piece)
      details.push(piece)
    }
    current = currentIsObjectLike ? readRelayCause(current as object) : undefined
    depth++
  }

  const detail = details.join(': ')
  const combined = !outer ? detail : detail ? `${outer} (${detail})` : outer
  return finalizeRelayError(combined)
}

export const MAX_RELAY_RESPONSE_BYTES = 4 * 1024 * 1024

const THINKING_SIGNATURE_CACHE_MAX = 512
const thinkingSignatureCache = new Map<string, string>()
function thinkingSignatureKey(sessionKey: string, thinkingText: string): string {
  const hash = createHash('sha256').update(thinkingText ?? '').digest('hex')
  return `${sessionKey ?? ''}::${hash}`
}
export function cacheThinkingSignature(sessionKey: string, thinkingText: string, signature: string): void {
  if (typeof signature !== 'string' || !signature.trim()) return
  if (typeof thinkingText !== 'string') return
  const key = thinkingSignatureKey(sessionKey ?? '', thinkingText)
  if (thinkingSignatureCache.has(key)) thinkingSignatureCache.delete(key)
  else if (thinkingSignatureCache.size >= THINKING_SIGNATURE_CACHE_MAX) {
    const oldest = thinkingSignatureCache.keys().next().value
    if (oldest !== undefined) thinkingSignatureCache.delete(oldest)
  }
  thinkingSignatureCache.set(key, signature)
}
export function lookupThinkingSignature(sessionKey: string, thinkingText: string): string | undefined {
  if (typeof thinkingText !== 'string') return undefined
  const key = thinkingSignatureKey(sessionKey ?? '', thinkingText)
  const found = thinkingSignatureCache.get(key)
  if (found === undefined) return undefined
  thinkingSignatureCache.delete(key)
  thinkingSignatureCache.set(key, found)
  return found
}
export function clearThinkingSignatureCache(): void {
  thinkingSignatureCache.clear()
}

export type { RelayUsage }

export class RelayDispatchError extends Error {
  readonly code: RelayErrorCode
  readonly upstreamStatus?: number
  readonly errorClass?: string
  readonly retryable?: boolean
  constructor(
    code: RelayErrorCode,
    message?: string,
    opts?: { upstreamStatus?: number; errorClass?: string; retryable?: boolean },
  ) {
    super(message ?? code)
    this.name = 'RelayDispatchError'
    this.code = code
    this.upstreamStatus = opts?.upstreamStatus
    this.errorClass = opts?.errorClass
    this.retryable = opts?.retryable
  }
}

function num(v: unknown): number {
  const n = typeof v === 'number' ? v : typeof v === 'string' ? Number(v) : NaN
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0
}
function rec(v: unknown): Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : {}
}
function arr(v: unknown): unknown[] { return Array.isArray(v) ? v : [] }
function str(v: unknown): string { return typeof v === 'string' ? v : '' }
function firstNonEmptyString(...vals: unknown[]): string {
  for (const v of vals) {
    if (typeof v === 'string' && v.trim()) return v.trim()
  }
  return ''
}
function deriveRelaySessionKey(body: Record<string, unknown>): string {
  const meta = rec(body.metadata)
  return firstNonEmptyString(
    body.prompt_cache_key,
    body.session_id,
    body.sessionId,
    body.conversation_id,
    body.conversationId,
    body.affinity,
    body.user,
    meta.prompt_cache_key,
    meta.session_id,
    meta.conversation_id,
    meta.user_id,
    meta.affinity,
  )
}
function normalizeReasoningEffort(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const v = value.trim().toLowerCase()
  if (!v) return undefined
  if (v === 'none' || v === 'off' || v === 'disabled') return undefined
  if (v === 'minimal') return 'low'
  if (v === 'xhigh' || v === 'max') return 'high'
  if (v === 'low' || v === 'medium' || v === 'high') return v
  return v
}
function reasoningEffortFromRequest(body: Record<string, unknown>, vendor: RelayVendor): string | undefined {
  if (vendor === 'openai') {
    const direct = normalizeReasoningEffort(body.reasoning_effort)
    if (direct) return direct
    const reasoning = rec(body.reasoning)
    const fromReasoning = normalizeReasoningEffort(reasoning.effort)
    if (fromReasoning) return fromReasoning
  }
  const outputConfig = rec(body.output_config)
  const fromOutputConfig = normalizeReasoningEffort(outputConfig.effort)
  if (fromOutputConfig) return fromOutputConfig
  const reasoning = rec(body.reasoning)
  const fromReasoning = normalizeReasoningEffort(reasoning.effort)
  if (fromReasoning) return fromReasoning
  const thinking = rec(body.thinking)
  if (thinking.type === 'enabled' || thinking.type === 'adaptive') {
    const budget = num(thinking.budget_tokens)
    if (budget > 0) {
      if (budget <= 2048) return 'low'
      if (budget <= 8192) return 'medium'
      return 'high'
    }
  }
  return undefined
}
function isEncryptedReasoningItem(v: unknown): v is Record<string, unknown> {
  const r = rec(v)
  return r.type === 'reasoning' && typeof r.encrypted_content === 'string' && r.encrypted_content.length > 0
}
function pushPreservedReasoning(input: Record<string, unknown>[], raw: unknown): boolean {
  if (!isEncryptedReasoningItem(raw)) return false
  input.push({ ...raw })
  return true
}

export function emptyUsage(): RelayUsage {
  return { input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0 }
}
function mergeUsage(into: RelayUsage, from: Partial<RelayUsage>): RelayUsage {
  const hasAnyInput = (from.input_tokens ?? 0) > 0 || (from.cache_read_tokens ?? 0) > 0 || (from.cache_write_tokens ?? 0) > 0
  if (hasAnyInput) {
    into.input_tokens = from.input_tokens ?? 0
    into.cache_read_tokens = from.cache_read_tokens ?? 0
    into.cache_write_tokens = from.cache_write_tokens ?? 0
  }
  if (from.output_tokens) into.output_tokens = from.output_tokens
  return into
}
export function hasUsage(u: RelayUsage): boolean {
  return u.input_tokens > 0 || u.output_tokens > 0 || u.cache_read_tokens > 0 || u.cache_write_tokens > 0
}
export function normalizeUsageFromOpenAI(raw: unknown): RelayUsage {
  const u = rec(raw)
  const pd = rec(u.prompt_tokens_details ?? u.input_tokens_details)
  const prompt = num(u.prompt_tokens ?? u.input_tokens)
  let cacheRead = num(u.cache_read_tokens ?? u.cache_read_input_tokens ?? pd.cached_tokens ?? pd.cache_read_tokens ?? u.prompt_cache_hit_tokens)
  let cacheWrite = num(u.cache_write_tokens ?? u.cache_creation_input_tokens ?? pd.cache_write_tokens ?? rec(u.prompt_tokens_details).cache_write_tokens ?? 0)
  let uncached = prompt - cacheRead
  if (uncached < 0) {
    cacheRead = prompt
    uncached = 0
  }
  if (cacheWrite > uncached) {
    cacheWrite = uncached
  }
  uncached -= cacheWrite
  return {
    input_tokens: uncached,
    output_tokens: num(u.completion_tokens ?? u.output_tokens),
    cache_read_tokens: cacheRead,
    cache_write_tokens: cacheWrite,
  }
}
export function normalizeUsageFromAnthropic(raw: unknown): RelayUsage {
  const u = rec(raw)
  return {
    input_tokens: num(u.input_tokens),
    output_tokens: num(u.output_tokens),
    cache_read_tokens: num(u.cache_read_input_tokens ?? u.cache_read_tokens),
    cache_write_tokens: num(u.cache_creation_input_tokens ?? u.cache_write_tokens),
  }
}
const normalizeUsageFromResponses = normalizeUsageFromOpenAI

export function mapHttpStatusToCode(status: number): RelayErrorCode {
  if (status === 429) return 'busy'
  if (status === 401 || status === 402 || status === 403 || status === 404) return 'provider_unavailable'
  if (status === 408) return 'upstream_timeout'
  if (status === 400 || status === 422) return 'invalid_request'
  if (status >= 500) return 'upstream_error'
  if (status >= 400) return 'upstream_error'
  return 'upstream_error'
}

const PROVIDER_SIDE_400_RE = /model_not_supported|unsupported_model|model_not_found|unknown\s+copilot-integration-id|insufficient_quota|quota\s+exceeded|not\s+enabled\s+for\s+your|insufficient_balance|account_suspended|account_deactivated|account_banned|subscription_expired|plan_expired/i
const TRANSIENT_BODY_READ_400_RE =
  /could\s+not\s+read\s+(?:the\s+)?request\s+body|failed\s+to\s+read\s+(?:the\s+)?request\s+body|error\s+reading\s+(?:the\s+)?request\s+body|request\s+body\s+(?:read\s+)?timed?\s*out/i

/** Read at most `maxBytes` of a response body without ever throwing. */
async function readPrefixBounded(res: Response, maxBytes: number): Promise<string> {
  try {
    if (!res.body) return ''
    const reader = res.body.getReader()
    const chunks: Uint8Array[] = []
    let total = 0
    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        if (!value || value.byteLength === 0) continue
        const remaining = maxBytes - total
        if (remaining <= 0) break
        if (value.byteLength > remaining) {
          chunks.push(value.subarray(0, remaining))
          total = maxBytes
          break
        }
        chunks.push(value)
        total += value.byteLength
        if (total >= maxBytes) break
      }
    } finally {
      await reader.cancel().catch(() => {})
    }
    if (chunks.length === 0) return ''
    const merged = new Uint8Array(total)
    let off = 0
    for (const c of chunks) { merged.set(c, off); off += c.byteLength }
    return new TextDecoder().decode(merged)
  } catch {
    return ''
  }
}

// ── request translation ──

function contentToText(content: unknown): string {
  if (typeof content === 'string') return content
  return arr(content).map((p) => {
    const part = rec(p)
    if (typeof p === 'string') return p
    return str(part.text ?? part.content ?? '')
  }).join('')
}

export function translateOpenAIToAnthropic(body: Record<string, unknown>, upstreamModelId: string): Record<string, unknown> {
  const systemParts: string[] = []
  const messages: Record<string, unknown>[] = []
  const sessionKey = deriveRelaySessionKey(body)
  for (const raw of arr(body.messages)) {
    const m = rec(raw)
    const role = str(m.role) || 'user'
    if (role === 'system' || role === 'developer') { systemParts.push(contentToText(m.content)); continue }
    if (role === 'tool') {
      const toolResultBlock: Record<string, unknown> = { type: 'tool_result', tool_use_id: str(m.tool_call_id) || 'tool', content: contentToText(m.content) }
      const last = messages[messages.length - 1]
      if (last && last.role === 'user' && Array.isArray(last.content)) {
        last.content.push(toolResultBlock)
      } else {
        messages.push({ role: 'user', content: [toolResultBlock] })
      }
      continue
    }
    const blocks: Record<string, unknown>[] = []
    const reasoningText = role === 'assistant'
      ? (typeof m.reasoning_content === 'string' ? m.reasoning_content : typeof m.reasoning === 'string' ? m.reasoning : '')
      : ''
    if (reasoningText) {
      const thinkingBlock: Record<string, unknown> = { type: 'thinking', thinking: reasoningText }
      const sig = lookupThinkingSignature(sessionKey, reasoningText)
      if (sig) thinkingBlock.signature = sig
      blocks.push(thinkingBlock)
    }
    if (typeof m.content === 'string' || Array.isArray(m.content)) {
      if (typeof m.content === 'string') {
        if (m.content) blocks.push({ type: 'text', text: m.content })
      } else {
        for (const p of arr(m.content)) {
          const part = rec(p)
          if (part.type === 'thinking') {
            const text = str(part.thinking)
            if (text) {
              const thinkingBlock: Record<string, unknown> = { type: 'thinking', thinking: text }
              const sig = str(part.signature) || lookupThinkingSignature(sessionKey, text)
              if (sig) thinkingBlock.signature = sig
              blocks.push(thinkingBlock)
            }
          }
          else if (part.type === 'text' || typeof part.text === 'string') blocks.push({ type: 'text', text: str(part.text) })
          else if (part.type === 'image_url') {
            const url = str(rec(part.image_url).url)
            if (url.startsWith('data:')) {
              const semi = url.indexOf(';'); const comma = url.indexOf(',')
              blocks.push({ type: 'image', source: { type: 'base64', media_type: url.slice(5, semi > 0 ? semi : comma), data: url.slice(comma + 1) } })
            } else if (url) blocks.push({ type: 'image', source: { type: 'url', url } })
          } else if (part.type === 'image' && part.source) blocks.push({ type: 'image', source: part.source })
          else if (typeof p === 'string') blocks.push({ type: 'text', text: p })
        }
      }
    }
    for (const tcRaw of arr(m.tool_calls)) {
      const tc = rec(tcRaw); const fn = rec(tc.function)
      let input: unknown = {}
      try { input = JSON.parse(str(fn.arguments) || '{}') } catch { input = {} }
      blocks.push({ type: 'tool_use', id: str(tc.id) || `toolu_${randomUUID()}`, name: str(fn.name), input })
    }
    if (role === 'assistant' && blocks.some((b) => b.type === 'tool_use') && !blocks.some((b) => b.type === 'thinking') && /deepseek/i.test(upstreamModelId)) {
      blocks.unshift({ type: 'thinking', thinking: '' })
    }
    if (blocks.length === 0) blocks.push({ type: 'text', text: '' })
    const nextRole = role === 'assistant' ? 'assistant' : 'user'
    if (nextRole === 'user') {
      const last = messages[messages.length - 1]
      if (last && last.role === 'user' && Array.isArray(last.content)) {
        last.content.push(...blocks)
      } else {
        messages.push({ role: 'user', content: blocks })
      }
    } else {
      messages.push({ role: 'assistant', content: blocks })
    }
  }
  const out: Record<string, unknown> = {
    model: upstreamModelId,
    messages,
    max_tokens: num(body.max_tokens ?? body.max_completion_tokens) || 4096,
    stream: body.stream === true,
  }
  if (systemParts.join('')) out.system = systemParts.join('\n')
  if (body.temperature !== undefined) out.temperature = body.temperature
  if (body.top_p !== undefined) out.top_p = body.top_p
  if (body.stop !== undefined) out.stop_sequences = Array.isArray(body.stop) ? body.stop : [body.stop]
  const tools = arr(body.tools).map((t) => {
    const fn = rec(rec(t).function)
    return { name: str(fn.name ?? rec(t).name), ...(str(fn.description ?? rec(t).description) ? { description: str(fn.description ?? rec(t).description) } : {}), input_schema: fn.parameters ?? rec(t).parameters ?? { type: 'object' } }
  }).filter((t) => t.name)
  if (tools.length) out.tools = tools
  const tc = body.tool_choice
  if (tc === 'auto') out.tool_choice = { type: 'auto' }
  else if (tc === 'none') out.tool_choice = { type: 'none' }
  else if (tc === 'required') out.tool_choice = { type: 'any' }
  else if (rec(tc).type === 'function') out.tool_choice = { type: 'tool', name: str(rec(rec(tc).function).name) }
  return out
}

export function translateAnthropicToOpenAI(body: Record<string, unknown>, upstreamModelId: string): Record<string, unknown> {
  const messages: Record<string, unknown>[] = []
  const sys = body.system
  if (typeof sys === 'string' && sys) messages.push({ role: 'system', content: sys })
  else if (Array.isArray(sys)) messages.push({ role: 'system', content: arr(sys).map((p) => str(rec(p).text)).join('') })
  for (const raw of arr(body.messages)) {
    const m = rec(raw); const role = str(m.role) || 'user'
    const content = m.content
    if (typeof content === 'string') { messages.push({ role, content }); continue }
    const textParts: Record<string, unknown>[] = []
    const toolCalls: Record<string, unknown>[] = []
    const toolResults: Record<string, unknown>[] = []
    let reasoningText = ''
    for (const p of arr(content)) {
      const part = rec(p)
      if (part.type === 'text') textParts.push({ type: 'text', text: str(part.text) })
      else if (part.type === 'tool_use') toolCalls.push({ id: str(part.id) || 'call_1', type: 'function', function: { name: str(part.name), arguments: JSON.stringify(part.input ?? {}) } })
      else if (part.type === 'tool_result') toolResults.push({ role: 'tool', tool_call_id: str(part.tool_use_id) || 'tool', content: typeof part.content === 'string' ? part.content : contentToText(part.content) })
      else if (part.type === 'image') {
        const src = rec(part.source)
        if (src.type === 'base64') textParts.push({ type: 'image_url', image_url: { url: `data:${str(src.media_type) || 'image/png'};base64,${str(src.data)}` } })
        else if (src.type === 'url') textParts.push({ type: 'image_url', image_url: { url: str(src.url) } })
      } else if (part.type === 'thinking') {
        if (role === 'assistant') reasoningText += str(part.thinking)
        else textParts.push({ type: 'text', text: str(part.thinking) })
      }
    }
    messages.push(...toolResults)
    if (toolResults.length > 0 && textParts.length === 0 && toolCalls.length === 0 && !reasoningText) continue
    const msg: Record<string, unknown> = { role }
    msg.content = textParts.length === 1 && textParts[0].type === 'text' ? str(textParts[0].text) : textParts
    if (reasoningText) msg.reasoning_content = reasoningText
    if (toolCalls.length) msg.tool_calls = toolCalls
    messages.push(msg)
  }
  const out: Record<string, unknown> = { model: upstreamModelId, messages, stream: body.stream === true }
  if (body.max_tokens !== undefined) out.max_tokens = body.max_tokens
  if (body.temperature !== undefined) out.temperature = body.temperature
  if (body.top_p !== undefined) out.top_p = body.top_p
  if (body.stop_sequences !== undefined) out.stop = body.stop_sequences
  const tools = arr(body.tools).map((t) => ({ type: 'function', function: { name: str(rec(t).name), ...(str(rec(t).description) ? { description: str(rec(t).description) } : {}), parameters: rec(t).input_schema ?? { type: 'object' } } })).filter((t) => t.function.name)
  if (tools.length) out.tools = tools
  const tc = rec(body.tool_choice)
  if (tc.type === 'auto') out.tool_choice = 'auto'
  else if (tc.type === 'none') out.tool_choice = 'none'
  else if (tc.type === 'any') out.tool_choice = 'required'
  else if (tc.type === 'tool') out.tool_choice = { type: 'function', function: { name: str(tc.name) } }
  const promptCacheKey = firstNonEmptyString(body.prompt_cache_key) || deriveRelaySessionKey(body)
  if (promptCacheKey) out.prompt_cache_key = promptCacheKey
  const effort = reasoningEffortFromRequest(body, 'anthropic')
  if (effort) out.reasoning_effort = effort
  return out
}

type ResponsesInputItem = Record<string, unknown>
export function translateToResponses(
  body: Record<string, unknown>,
  upstreamModelId: string,
  vendor: RelayVendor,
): Record<string, unknown> {
  let instructions = ''
  const input: ResponsesInputItem[] = []
  for (const container of [body.input, body.reasoning_items, body.reasoning]) {
    if (Array.isArray(container)) {
      for (const raw of container) pushPreservedReasoning(input, raw)
    }
  }
  if (vendor === 'openai') {
    for (const raw of arr(body.messages)) {
      const m = rec(raw); const role = str(m.role) || 'user'
      if (m.type === 'reasoning') { if (pushPreservedReasoning(input, m)) continue }
      if (role === 'system' || role === 'developer') { instructions += (instructions ? '\n' : '') + contentToText(m.content); continue }
      if (role === 'tool') {
        input.push({ type: 'function_call_output', call_id: str(m.tool_call_id) || 'tool', output: contentToText(m.content) })
        continue
      }
      for (const field of ['reasoning', 'reasoning_items', 'reasoning_details', 'reasoning_item']) {
        if (Array.isArray(m[field])) {
          for (const item of arr(m[field])) pushPreservedReasoning(input, item)
        } else if (m[field] && typeof m[field] === 'object') {
          pushPreservedReasoning(input, m[field])
        }
      }
      const content: Record<string, unknown>[] = []
      if (typeof m.content === 'string') content.push({ type: role === 'assistant' ? 'output_text' : 'input_text', text: m.content })
      else for (const p of arr(m.content)) {
        const part = rec(p)
        if (part.type === 'reasoning') { if (pushPreservedReasoning(input, part)) continue }
        if (part.type === 'text' || typeof part.text === 'string') content.push({ type: role === 'assistant' ? 'output_text' : 'input_text', text: str(part.text) })
        else if (part.type === 'image_url') content.push({ type: 'input_image', image_url: str(rec(part.image_url).url) })
      }
      for (const tcRaw of arr(m.tool_calls)) {
        const tc = rec(tcRaw); const fn = rec(tc.function)
        input.push({ type: 'function_call', call_id: str(tc.id) || 'call_1', name: str(fn.name), arguments: str(fn.arguments) || '{}' })
      }
      if (content.length) input.push({ role, content })
    }
  } else {
    if (typeof body.system === 'string') instructions = body.system
    else if (Array.isArray(body.system)) instructions = arr(body.system).map((p) => str(rec(p).text)).join('')
    for (const raw of arr(body.messages)) {
      const m = rec(raw); const role = str(m.role) || 'user'
      if (m.type === 'reasoning') { if (pushPreservedReasoning(input, m)) continue }
      if (typeof m.content === 'string') { input.push({ role, content: [{ type: role === 'assistant' ? 'output_text' : 'input_text', text: m.content }] }); continue }
      const content: Record<string, unknown>[] = []
      for (const p of arr(m.content)) {
        const part = rec(p)
        if (part.type === 'reasoning') { if (pushPreservedReasoning(input, part)) continue }
        if (part.type === 'text') content.push({ type: role === 'assistant' ? 'output_text' : 'input_text', text: str(part.text) })
        else if (part.type === 'tool_use') input.push({ type: 'function_call', call_id: str(part.id) || 'call_1', name: str(part.name), arguments: JSON.stringify(part.input ?? {}) })
        else if (part.type === 'tool_result') input.push({ type: 'function_call_output', call_id: str(part.tool_use_id) || 'tool', output: typeof part.content === 'string' ? part.content : contentToText(part.content) })
        else if (part.type === 'image') {
          const src = rec(part.source)
          content.push({ type: 'input_image', image_url: src.type === 'base64' ? `data:${str(src.media_type)};base64,${str(src.data)}` : str(src.url) })
        }
      }
      if (content.length) input.push({ role, content })
    }
  }
  const out: Record<string, unknown> = { model: upstreamModelId, input, stream: true, store: false }
  if (instructions) out.instructions = instructions
  if (body.temperature !== undefined) out.temperature = body.temperature
  if (body.top_p !== undefined) out.top_p = body.top_p
  const maxOut = num(body.max_tokens ?? body.max_completion_tokens ?? body.max_output_tokens)
  if (maxOut) out.max_output_tokens = maxOut
  const effort = reasoningEffortFromRequest(body, vendor)
  if (effort) out.reasoning = { effort }
  const include = Array.isArray(body.include) ? body.include.filter((v): v is string => typeof v === 'string') : []
  if (!include.includes('reasoning.encrypted_content')) include.push('reasoning.encrypted_content')
  out.include = include
  const promptCacheKey = firstNonEmptyString(body.prompt_cache_key) || deriveRelaySessionKey(body)
  if (promptCacheKey) out.prompt_cache_key = promptCacheKey
  if (vendor === 'openai') {
    const tools = arr(body.tools).map((t) => { const fn = rec(rec(t).function); return { type: 'function', name: str(fn.name), ...(str(fn.description) ? { description: str(fn.description) } : {}), parameters: fn.parameters ?? { type: 'object' }, strict: false } }).filter((t) => t.name)
    if (tools.length) out.tools = tools
    const tc = body.tool_choice
    if (tc === 'auto' || tc === 'none' || tc === 'required') out.tool_choice = tc
    else if (rec(tc).type === 'function') out.tool_choice = { type: 'function', name: str(rec(rec(tc).function).name) }
  } else {
    const tools = arr(body.tools).map((t) => ({ type: 'function', name: str(rec(t).name), ...(str(rec(t).description) ? { description: str(rec(t).description) } : {}), parameters: rec(t).input_schema ?? { type: 'object' }, strict: false })).filter((t) => t.name)
    if (tools.length) out.tools = tools
    const tc = rec(body.tool_choice)
    if (tc.type === 'auto') out.tool_choice = 'auto'
    else if (tc.type === 'none') out.tool_choice = 'none'
    else if (tc.type === 'any') out.tool_choice = 'required'
    else if (tc.type === 'tool') out.tool_choice = { type: 'function', name: str(tc.name) }
  }
  return out
}

// ── response translation helpers ──

function toOpenAIUsagePayload(u: RelayUsage): Record<string, unknown> {
  const promptTokens = u.input_tokens + u.cache_read_tokens + u.cache_write_tokens
  return {
    prompt_tokens: promptTokens,
    completion_tokens: u.output_tokens,
    total_tokens: promptTokens + u.output_tokens,
    prompt_tokens_details: { cached_tokens: u.cache_read_tokens },
  }
}

function anthropicToOpenAIJson(body: Record<string, unknown>, catalogModelId: string, sessionKey = ''): Record<string, unknown> {
  let text = ''; let reasoning = ''
  const toolCalls: Record<string, unknown>[] = []
  for (const p of arr(body.content)) {
    const part = rec(p)
    if (part.type === 'text') text += str(part.text)
    else if (part.type === 'thinking') {
      const thinking = str(part.thinking)
      reasoning += thinking
      if (typeof part.signature === 'string' && part.signature) cacheThinkingSignature(sessionKey, thinking, part.signature)
    }
    else if (part.type === 'tool_use') toolCalls.push({ id: str(part.id), type: 'function', function: { name: str(part.name), arguments: JSON.stringify(part.input ?? {}) } })
  }
  const sr = str(body.stop_reason)
  const message: Record<string, unknown> = { role: 'assistant', content: text }
  if (reasoning) message.reasoning_content = reasoning
  if (toolCalls.length) message.tool_calls = toolCalls
  const u = normalizeUsageFromAnthropic(body.usage)
  return { id: str(body.id) || `chatcmpl-${randomUUID()}`, object: 'chat.completion', created: Math.floor(Date.now() / 1000), model: catalogModelId, choices: [{ index: 0, message, finish_reason: toolCalls.length ? 'tool_calls' : sr === 'max_tokens' ? 'length' : 'stop' }], usage: toOpenAIUsagePayload(u) }
}

function openAIToAnthropicJson(body: Record<string, unknown>, catalogModelId: string): Record<string, unknown> {
  const choice = rec(arr(body.choices)[0]); const msg = rec(choice.message)
  const content: Record<string, unknown>[] = []
  if (str(msg.reasoning_content)) content.push({ type: 'thinking', thinking: str(msg.reasoning_content) })
  if (typeof msg.content === 'string' ? msg.content : contentToText(msg.content)) content.push({ type: 'text', text: typeof msg.content === 'string' ? msg.content : contentToText(msg.content) })
  const tcs = arr(msg.tool_calls)
  for (const tcRaw of tcs) {
    const tc = rec(tcRaw); const fn = rec(tc.function)
    let input: unknown = {}
    try { input = JSON.parse(str(fn.arguments) || '{}') } catch { input = {} }
    content.push({ type: 'tool_use', id: str(tc.id) || `toolu_${randomUUID()}`, name: str(fn.name), input })
  }
  const fr = str(choice.finish_reason)
  const u = normalizeUsageFromOpenAI(body.usage)
  return { id: str(body.id) || `msg_${randomUUID()}`, type: 'message', role: 'assistant', model: catalogModelId, content: content.length ? content : [{ type: 'text', text: '' }], stop_reason: tcs.length ? 'tool_use' : fr === 'length' ? 'max_tokens' : 'end_turn', stop_sequence: null, usage: { input_tokens: u.input_tokens, output_tokens: u.output_tokens, cache_read_input_tokens: u.cache_read_tokens, cache_creation_input_tokens: u.cache_write_tokens } }
}

type ResponsesAggregate = { text: string; reasoning: string; toolCalls: { id: string; name: string; arguments: string }[]; usage: RelayUsage; id: string; status?: string; incomplete?: boolean }
function aggregateResponses(completed: Record<string, unknown>, streamed: Partial<ResponsesAggregate>): ResponsesAggregate {
  const resp = rec(completed.response ?? completed)
  const out: ResponsesAggregate = { text: streamed.text ?? '', reasoning: streamed.reasoning ?? '', toolCalls: streamed.toolCalls ?? [], usage: emptyUsage(), id: str(resp.id) || 'resp_1', status: str(resp.status) }
  mergeUsage(out.usage, normalizeUsageFromResponses(resp.usage ?? completed.usage))
  for (const itemRaw of arr(resp.output)) {
    const item = rec(itemRaw)
    if (item.type === 'function_call') {
      const id = str(item.call_id ?? item.id)
      const name = str(item.name); const args = typeof item.arguments === 'string' ? item.arguments : JSON.stringify(item.arguments ?? {})
      const rawItemId = str(item.id)
      const matching = out.toolCalls.filter((t) => t.id === id || (rawItemId && t.id === rawItemId))
      if (matching.length) {
        const existing = matching[0]
        existing.id = id
        if (name) existing.name = name
        if (args && args !== '{}') existing.arguments = args
        for (const dup of matching.slice(1)) {
          if (!existing.name && dup.name) existing.name = dup.name
          if ((!existing.arguments || existing.arguments === '{}') && dup.arguments) existing.arguments = dup.arguments
          out.toolCalls.splice(out.toolCalls.indexOf(dup), 1)
        }
      }
      else if (name || args) out.toolCalls.push({ id, name, arguments: args || '{}' })
    } else if (item.type === 'message') {
      for (const c of arr(item.content)) { const part = rec(c); if (part.type === 'output_text' || typeof part.text === 'string') out.text = out.text || str(part.text) }
    } else if (item.type === 'reasoning') {
      for (const c of arr(item.summary ?? item.content)) { const part = rec(c); const t = str(part.text); if (t && !out.reasoning.includes(t)) out.reasoning += t }
    }
  }
  if (str(resp.output_text) && !out.text) out.text = str(resp.output_text)
  return out
}
function responsesToOpenAIJson(a: ResponsesAggregate, catalogModelId: string): Record<string, unknown> {
  const message: Record<string, unknown> = { role: 'assistant', content: a.text }
  if (a.reasoning) message.reasoning_content = a.reasoning
  if (a.toolCalls.length) message.tool_calls = a.toolCalls.map((t) => ({ id: t.id || `call_${randomUUID()}`, type: 'function', function: { name: t.name, arguments: t.arguments || '{}' } }))
  return { id: `chatcmpl-${randomUUID()}`, object: 'chat.completion', created: Math.floor(Date.now() / 1000), model: catalogModelId, choices: [{ index: 0, message, finish_reason: a.toolCalls.length ? 'tool_calls' : a.incomplete ? 'length' : 'stop' }], usage: toOpenAIUsagePayload(a.usage) }
}
function responsesToAnthropicJson(a: ResponsesAggregate, catalogModelId: string): Record<string, unknown> {
  const content: Record<string, unknown>[] = []
  if (a.reasoning) content.push({ type: 'thinking', thinking: a.reasoning })
  if (a.text) content.push({ type: 'text', text: a.text })
  for (const t of a.toolCalls) { let input: unknown = {}; try { input = JSON.parse(t.arguments || '{}') } catch {} content.push({ type: 'tool_use', id: t.id || `toolu_${randomUUID()}`, name: t.name, input }) }
  return { id: `msg_${randomUUID()}`, type: 'message', role: 'assistant', model: catalogModelId, content: content.length ? content : [{ type: 'text', text: '' }], stop_reason: a.toolCalls.length ? 'tool_use' : a.incomplete ? 'max_tokens' : 'end_turn', stop_sequence: null, usage: { input_tokens: a.usage.input_tokens, output_tokens: a.usage.output_tokens, cache_read_input_tokens: a.usage.cache_read_tokens, cache_creation_input_tokens: a.usage.cache_write_tokens } }
}

// ── SSE parsing ──

export function splitSseFrames(text: string): string[] {
  return text.split(/\r?\n\r?\n/).map((f) => f.replace(/\r?\n$/, '')).filter((f) => f.trim().length > 0)
}
function parseSseData(frame: string): { event?: string; data: string } {
  let event: string | undefined; const dataLines: string[] = []
  for (const line of frame.split(/\r?\n/)) {
    if (line.startsWith('event:')) event = line.slice(6).trim()
    else if (line.startsWith('data:')) dataLines.push(line.slice(5).replace(/^ /, ''))
    else if (line.trim()) dataLines.push(line)
  }
  return { event, data: dataLines.join('\n') }
}
function tryParseJson(s: string): Record<string, unknown> | null {
  try { const v = JSON.parse(s); return typeof v === 'object' && v !== null ? (v as Record<string, unknown>) : null } catch { return null }
}

// ── dispatch ──

export type RelayDispatchOptions = {
  vendor: RelayVendor
  nativeApi: NativeApi
  catalogModelId: string
  upstreamModelId: string
  requestBody: Record<string, unknown>
  signal: AbortSignal
  getCredential: () => Promise<unknown>
  callAdapter: (args: { path: string; body: Uint8Array; signal: AbortSignal; credential: unknown }) => Promise<Response>
  /** Force-refresh once on 401/403; returns the fresh credential (or undefined). */
  refreshCredentialOnce?: (usedCredential: unknown) => Promise<unknown>
  /** Provider identifier passed to onUpstreamResponse (sharing adapter id). */
  providerId?: string
  /** Observe every raw upstream response (including 429/403) before dispatch consumes it. */
  onUpstreamResponse?: (info: { providerId: string; status: number; headers: Headers; response: Response }) => Promise<void> | void
  /**
   * Called ONLY for the final rejected upstream response (after any single 401/403
   * credential refresh) with a bounded body snippet. A transient 401 that succeeds
   * after refresh never invokes this.
   */
  onUpstreamRejection?: (info: { status: number; bodyText: string; res: Response; refreshedFailed?: boolean }) => Promise<void> | void
  onChunk?: (frameText: string) => void
  maxBytes?: number
  timeoutMs?: number
}

export type RelayDispatchResult = {
  /** Non-streaming translated JSON body (absent when streaming). */
  body?: Record<string, unknown>
  usage: RelayUsage
  streamed: boolean
}

function upstreamPath(nativeApi: NativeApi): string {
  if (nativeApi === 'anthropic-messages') return '/v1/messages'
  if (nativeApi === 'openai-responses') return '/responses'
  return '/v1/chat/completions'
}

function buildUpstreamBody(opts: RelayDispatchOptions, wantStream: boolean): Record<string, unknown> {
  const { vendor, nativeApi, upstreamModelId, requestBody } = opts
  if (nativeApi === 'openai-responses') return translateToResponses(requestBody, upstreamModelId, vendor)
  if (vendor === 'openai' && nativeApi === 'openai-completions') {
    const b: Record<string, unknown> = { ...requestBody, model: upstreamModelId, stream: wantStream }
    if (wantStream) b.stream_options = { ...(rec(requestBody.stream_options)), include_usage: true }
    return b
  }
  if (vendor === 'anthropic' && nativeApi === 'anthropic-messages') {
    return { ...requestBody, model: upstreamModelId, stream: wantStream }
  }
  if (vendor === 'anthropic' && nativeApi === 'openai-completions') {
    const b: Record<string, unknown> = { ...translateAnthropicToOpenAI(requestBody, upstreamModelId), stream: wantStream }
    if (wantStream) b.stream_options = { include_usage: true }
    return b
  }
  if (vendor === 'openai') return { ...translateOpenAIToAnthropic(requestBody, upstreamModelId), stream: wantStream }
  return { ...translateAnthropicToOpenAI(requestBody, upstreamModelId), stream: wantStream }
}

const enc = new TextEncoder()

async function readAllBounded(res: Response, maxBytes: number, signal: AbortSignal, isTimedOut: () => boolean): Promise<string> {
  if (!res.body) return ''
  const reader = res.body.getReader()
  const dec = new TextDecoder()
  let total = 0; let out = ''
  const onAbort = () => { reader.cancel().catch(() => {}) }
  signal.addEventListener('abort', onAbort, { once: true })
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (signal.aborted) {
        const timedOut = isTimedOut()
        throw new RelayDispatchError(timedOut ? 'upstream_timeout' : 'cancelled', timedOut ? 'upstream_timeout' : 'cancelled', {
          upstreamStatus: res.status,
          errorClass: timedOut ? 'upstream_timeout' : 'cancelled',
          retryable: timedOut,
        })
      }
      if (done) break
      total += value.byteLength
      if (total > maxBytes) {
        await reader.cancel().catch(() => {})
        throw new RelayDispatchError('response_too_large', 'response_too_large', {
          upstreamStatus: res.status,
          errorClass: 'response_too_large',
          retryable: false,
        })
      }
      out += dec.decode(value, { stream: true })
    }
    out += dec.decode()
    return out
  } finally { signal.removeEventListener('abort', onAbort) }
}

type StreamState = {
  usage: RelayUsage
  // ctx for translators
  chatId: string
  started: boolean
  openaiRoleSent: boolean
  finishReason: string | null
  anthFinished: boolean
  anthBlocks: Map<string, number>
  nextBlock: number
  openBlocks: Set<number>
  toolIndexByKey: Map<string, number>
  nextToolIndex: number
  agg: Partial<ResponsesAggregate>
  aggTools: Map<string, { id: string; name: string; arguments: string }>
  blockByItem: Map<string, number>
  respItemToCallId: Map<string, string>
}

export async function executeRelayDispatch(opts: RelayDispatchOptions): Promise<RelayDispatchResult> {
  const maxBytes = opts.maxBytes ?? MAX_RELAY_RESPONSE_BYTES
  const timeoutMs = opts.timeoutMs ?? 120_000
  const parent = opts.signal
  const controller = new AbortController()
  let timedOut = false
  const timer = setTimeout(() => { timedOut = true; controller.abort() }, timeoutMs)
  timer.unref?.()
  const onParentAbort = () => controller.abort()
  if (parent.aborted) controller.abort()
  else parent.addEventListener('abort', onParentAbort, { once: true })
  const signal = controller.signal
  const wantStream = opts.requestBody.stream === true
  try {
    const upstreamBody = buildUpstreamBody(opts, wantStream)
    const bodyBytes = enc.encode(JSON.stringify(upstreamBody))
    let credential = await opts.getCredential()
    let res: Response
    const notifyUpstream = async (response: Response): Promise<void> => {
      if (!opts.onUpstreamResponse) return
      try {
        await opts.onUpstreamResponse({
          providerId: opts.providerId ?? '',
          status: response.status,
          headers: response.headers,
          response,
        })
      } catch { /* observer must not break dispatch */ }
    }
    try {
      res = await opts.callAdapter({ path: upstreamPath(opts.nativeApi), body: bodyBytes, signal, credential })
    } catch (err) {
      const errorClass = timedOut ? 'upstream_timeout' : signal.aborted ? 'cancelled' : 'network_error'
      if (signal.aborted) {
        throw new RelayDispatchError(timedOut ? 'upstream_timeout' : 'cancelled', timedOut ? 'upstream_timeout' : 'cancelled', {
          errorClass,
          retryable: !signal.aborted,
        })
      }
      throw new RelayDispatchError('upstream_error', sanitizeRelayError(err), {
        errorClass,
        retryable: !signal.aborted,
      })
    }
    await notifyUpstream(res)
    const notifyRejection = async (
      status: number,
      bodyText: string,
      response: Response,
      refreshedFailed?: boolean,
    ): Promise<void> => {
      if (!opts.onUpstreamRejection) return
      try {
        await opts.onUpstreamRejection({
          status,
          bodyText,
          res: response,
          ...(refreshedFailed ? { refreshedFailed: true } : {}),
        })
      } catch { /* observer must not break dispatch */ }
    }
    // Capture the bounded rejection body before attempting a one-shot refresh so
    // a failed/missing refresh can still report the original 401/403 body.
    let preReadBodyText: string | undefined
    let preReadRes: Response | undefined
    if ((res.status === 401 || res.status === 403) && opts.refreshCredentialOnce) {
      preReadBodyText = await readPrefixBounded(res, 2048)
      preReadRes = res
      try {
        const fresh = await opts.refreshCredentialOnce(credential)
        if (fresh !== undefined && fresh !== null) {
          credential = fresh
          res = await opts.callAdapter({ path: upstreamPath(opts.nativeApi), body: bodyBytes, signal, credential })
          await notifyUpstream(res)
          // The retry response is now authoritative; never report the transient
          // first 401/403 if the retried request succeeded.
          preReadBodyText = undefined
          preReadRes = undefined
        }
      } catch {
        await notifyRejection(res.status, preReadBodyText ?? '', res, true)
        throw new RelayDispatchError('provider_unavailable', 'provider_unavailable: credential refresh failed', {
          upstreamStatus: res.status,
          errorClass: 'oauth_refresh_failed',
          retryable: false,
        })
      }
    }
    if (res.status === 402) {
      const errText = preReadBodyText !== undefined && preReadRes === res
        ? preReadBodyText
        : await readPrefixBounded(res, 2048)
      const detail = sanitizeRelayError(errText.replace(/\s+/g, ' ').trim()).slice(0, 180)
      await notifyRejection(402, errText, res)
      throw new RelayDispatchError('provider_unavailable', detail ? `provider_unavailable: ${detail}` : 'provider_unavailable: insufficient balance', {
        upstreamStatus: 402,
        errorClass: 'insufficient_balance',
        retryable: false,
      })
    }
    if (res.status === 429) {
      const errText = preReadBodyText !== undefined && preReadRes === res
        ? preReadBodyText
        : await readPrefixBounded(res, 2048)
      await notifyRejection(429, errText, res)
      throw new RelayDispatchError('busy', 'busy: upstream 429', {
        upstreamStatus: 429,
        errorClass: 'upstream_rate_limited',
        retryable: true,
      })
    }
    if (res.status === 400) {
      const errText = await readPrefixBounded(res, 2048)
      const detail = sanitizeRelayError(errText.replace(/\s+/g, ' ').trim()).slice(0, 180)
      if (PROVIDER_SIDE_400_RE.test(errText)) {
        await notifyRejection(400, errText, res)
        throw new RelayDispatchError('provider_unavailable', detail ? `provider_unavailable: ${detail}` : 'provider_unavailable', {
          upstreamStatus: 400,
          errorClass: 'provider_400',
          retryable: true,
        })
      }
      if (TRANSIENT_BODY_READ_400_RE.test(errText)) {
        throw new RelayDispatchError('upstream_error', detail ? `upstream_error: ${detail}` : 'upstream_error', {
          upstreamStatus: 400,
          errorClass: 'upstream_body_read_400',
          retryable: true,
        })
      }
      throw new RelayDispatchError('invalid_request', detail ? `invalid_request: ${detail}` : 'invalid_request', {
        upstreamStatus: 400,
        errorClass: 'client_400',
        retryable: false,
      })
    }
    if (res.status === 401 || res.status === 403) {
      const errText = preReadBodyText !== undefined && preReadRes === res
        ? preReadBodyText
        : await readPrefixBounded(res, 2048)
      await notifyRejection(res.status, errText, res)
      throw new RelayDispatchError('provider_unavailable', `provider_unavailable: upstream ${res.status}`, {
        upstreamStatus: res.status,
        errorClass: res.status === 401 ? 'oauth_unauthorized' : 'oauth_forbidden',
        retryable: false,
      })
    }
    if (!res.ok) {
      await res.body?.cancel().catch(() => {})
      throw new RelayDispatchError(mapHttpStatusToCode(res.status), `upstream_error:${res.status}`, {
        upstreamStatus: res.status,
        errorClass: 'upstream_http_error',
        retryable: res.status >= 500,
      })
    }

    const isStreamUpstream = opts.nativeApi === 'openai-responses' ? true : wantStream
    // Responses adapters always stream upstream; client-visible streaming follows wantStream.
    if (!isStreamUpstream) {
      const text = await readAllBounded(res, maxBytes, signal, () => timedOut)
      const json = tryParseJson(text)
      if (!json) {
        throw new RelayDispatchError('upstream_error', 'upstream_error: invalid JSON', {
          upstreamStatus: res.status,
          errorClass: 'invalid_json',
          retryable: true,
        })
      }
      if (opts.vendor === 'openai' && opts.nativeApi === 'anthropic-messages') {
        const usage = normalizeUsageFromAnthropic(json.usage); mergeUsage(emptyUsage(), usage)
        if (!hasUsage(normalizeUsageFromAnthropic(json.usage))) { /* anthropic always returns usage; tolerate zeros? spec: no fabricate — missing field fails */ if (!rec(json.usage).input_tokens && !rec(json.usage).output_tokens) throw new RelayDispatchError('upstream_error', 'upstream_error: missing usage', { upstreamStatus: res.status, errorClass: 'missing_usage', retryable: true }) }
        return { body: anthropicToOpenAIJson(json, opts.catalogModelId, deriveRelaySessionKey(opts.requestBody)), usage: normalizeUsageFromAnthropic(json.usage), streamed: false }
      }
      if (opts.vendor === 'anthropic' && opts.nativeApi === 'openai-completions') {
        if (!json.usage) throw new RelayDispatchError('upstream_error', 'upstream_error: missing usage', { upstreamStatus: res.status, errorClass: 'missing_usage', retryable: true })
        return { body: openAIToAnthropicJson(json, opts.catalogModelId), usage: normalizeUsageFromOpenAI(json.usage), streamed: false }
      }
      if (opts.vendor === 'openai') return { body: { ...json, model: opts.catalogModelId }, usage: normalizeUsageFromOpenAI(json.usage), streamed: false }
      return { body: { ...json, model: opts.catalogModelId }, usage: normalizeUsageFromAnthropic(json.usage), streamed: false }
    }

    // Streaming upstream.
    const relaySessionKey = deriveRelaySessionKey(opts.requestBody)
    const relayThinkingByIndex = new Map<number, string>()
    const state: StreamState = { usage: emptyUsage(), chatId: `chatcmpl-${randomUUID()}`, started: false, openaiRoleSent: false, finishReason: null, anthFinished: false, anthBlocks: new Map(), nextBlock: 0, openBlocks: new Set(), toolIndexByKey: new Map(), nextToolIndex: 0, agg: {}, aggTools: new Map(), blockByItem: new Map(), respItemToCallId: new Map() }
    const emit = (frame: string) => { if (opts.onChunk) opts.onChunk(frame) }
    const emitChat = (delta: Record<string, unknown>, finish: string | null, usage?: RelayUsage) => {
      const chunk: Record<string, unknown> = usage
        ? { id: state.chatId, object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000), model: opts.catalogModelId, choices: [], usage: toOpenAIUsagePayload(usage) }
        : { id: state.chatId, object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000), model: opts.catalogModelId, choices: [{ index: 0, delta, finish_reason: finish }] }
      emit(`data: ${JSON.stringify(chunk)}`)
    }
    const anthEvent = (event: string, data: Record<string, unknown>) => emit(`event: ${event}\ndata: ${JSON.stringify(data)}`)
    const ensureOpenaiRole = () => {
      if (opts.vendor !== 'openai' || state.openaiRoleSent) return
      state.openaiRoleSent = true
      emitChat({ role: 'assistant', content: '' }, null)
    }
    const ensureAnthMessageStart = () => {
      if (state.started) return; state.started = true
      anthEvent('message_start', { type: 'message_start', message: { id: `msg_${randomUUID()}`, type: 'message', role: 'assistant', model: opts.catalogModelId, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: state.usage.input_tokens, output_tokens: 0, cache_read_input_tokens: state.usage.cache_read_tokens, cache_creation_input_tokens: state.usage.cache_write_tokens } } })
    }
    const anthBlockStart = (key: string, block: Record<string, unknown>): number => {
      ensureAnthMessageStart()
      const existing = state.anthBlocks.get(key)
      if (existing !== undefined) return existing
      const idx = state.nextBlock++
      state.anthBlocks.set(key, idx); state.openBlocks.add(idx)
      anthEvent('content_block_start', { type: 'content_block_start', index: idx, content_block: block })
      return idx
    }
    const closeAnthBlocks = () => { for (const idx of [...state.openBlocks].sort((a, b) => a - b)) { anthEvent('content_block_stop', { type: 'content_block_stop', index: idx }); state.openBlocks.delete(idx) } }
    const anthFinish = (stopReason: string) => {
      if (state.anthFinished) return
      state.anthFinished = true
      ensureAnthMessageStart(); closeAnthBlocks()
      anthEvent('message_delta', { type: 'message_delta', delta: { stop_reason: stopReason, stop_sequence: null }, usage: { output_tokens: state.usage.output_tokens, input_tokens: state.usage.input_tokens, cache_read_input_tokens: state.usage.cache_read_tokens, cache_creation_input_tokens: state.usage.cache_write_tokens } })
      anthEvent('message_stop', { type: 'message_stop' })
    }
    const finishChatStream = () => {
      if (state.started) return; state.started = true
      emitChat({ role: 'assistant', content: '' }, null)
    }
    void finishChatStream

    const handleOpenAIChunk = (json: Record<string, unknown>) => {
      if (json.usage) mergeUsage(state.usage, normalizeUsageFromOpenAI(json.usage))
      const choice = rec(arr(json.choices)[0]); const delta = rec(choice.delta ?? choice.message)
      const fr = choice.finish_reason
      if (opts.vendor === 'openai') {
        // passthrough: expose the catalog model id, not the upstream alias
        const outJson = typeof json.model === 'string' && json.model !== opts.catalogModelId
          ? { ...json, model: opts.catalogModelId }
          : json
        emit(`data: ${JSON.stringify(outJson)}`)
        return
      }
      // -> anthropic
      ensureAnthMessageStart()
      if (str(delta.reasoning_content || delta.thinking)) {
        const idx = anthBlockStart('thinking', { type: 'thinking', thinking: '' })
        anthEvent('content_block_delta', { type: 'content_block_delta', index: idx, delta: { type: 'thinking_delta', thinking: str(delta.reasoning_content || delta.thinking) } })
      }
      if (typeof delta.content === 'string' && delta.content) {
        const idx = anthBlockStart('text', { type: 'text', text: '' })
        anthEvent('content_block_delta', { type: 'content_block_delta', index: idx, delta: { type: 'text_delta', text: delta.content } })
      }
      for (const tcRaw of arr(delta.tool_calls)) {
        const tc = rec(tcRaw); const fn = rec(tc.function)
        const tcIdx = tc.index !== undefined ? num(tc.index) : 0
        const key = `tool:${tcIdx}`
        const idx = anthBlockStart(key, { type: 'tool_use', id: str(tc.id) || `toolu_${randomUUID()}`, name: str(fn.name), input: {} })
        if (str(fn.arguments)) anthEvent('content_block_delta', { type: 'content_block_delta', index: idx, delta: { type: 'input_json_delta', partial_json: str(fn.arguments) } })
        if (str(fn.name)) state.finishReason = 'tool_calls'
      }
      if (typeof fr === 'string' && fr) {
        state.finishReason = fr
      }
    }

    const handleAnthropicEvent = (event: string, json: Record<string, unknown>) => {
      const type = str(json.type) || event
      if (type === 'message_start') {
        const msg = rec(json.message); mergeUsage(state.usage, normalizeUsageFromAnthropic(msg.usage))
        if (opts.vendor === 'anthropic') {
          const outJson = typeof msg.model === 'string' && msg.model !== opts.catalogModelId
            ? { ...json, message: { ...msg, model: opts.catalogModelId } }
            : json
          emit(`event: message_start\ndata: ${JSON.stringify(outJson)}`)
          state.started = true
        }
        return
      }
      if (type === 'content_block_start') {
        const idx = num(json.index); const block = rec(json.content_block)
        if (block.type === 'thinking') {
          const thinking = str(block.thinking)
          relayThinkingByIndex.set(idx, thinking)
          if (typeof block.signature === 'string' && block.signature) cacheThinkingSignature(relaySessionKey, thinking, block.signature)
        }
        if (opts.vendor === 'anthropic') { emit(`event: content_block_start\ndata: ${JSON.stringify(json)}`); state.started = true; state.openBlocks.add(idx); state.nextBlock = Math.max(state.nextBlock, idx + 1); return }
        if (block.type === 'tool_use') {
          const tcKey = `anth:${idx}`; state.toolIndexByKey.set(tcKey, state.nextToolIndex)
          ensureOpenaiRole()
          emitChat({ tool_calls: [{ index: state.nextToolIndex++, id: str(block.id), type: 'function', function: { name: str(block.name), arguments: '' } }] }, null)
        }
        return
      }
      if (type === 'content_block_delta') {
        const idx = num(json.index); const d = rec(json.delta)
        if (d.type === 'thinking_delta') {
          relayThinkingByIndex.set(idx, (relayThinkingByIndex.get(idx) ?? '') + str(d.thinking))
        } else if (d.type === 'signature_delta' && typeof d.signature === 'string' && d.signature) {
          const thinking = relayThinkingByIndex.get(idx)
          if (thinking !== undefined) cacheThinkingSignature(relaySessionKey, thinking, d.signature)
        }
        if (opts.vendor === 'anthropic') { emit(`event: content_block_delta\ndata: ${JSON.stringify(json)}`); return }
        if (d.type === 'text_delta') { ensureOpenaiRole(); emitChat({ content: str(d.text) }, null) }
        else if (d.type === 'thinking_delta') { ensureOpenaiRole(); emitChat({ reasoning_content: str(d.thinking) }, null) }
        else if (d.type === 'input_json_delta') {
          const ti = state.toolIndexByKey.get(`anth:${idx}`) ?? 0
          ensureOpenaiRole()
          emitChat({ tool_calls: [{ index: ti, function: { arguments: str(d.partial_json) } }] }, null)
        }
        return
      }
      if (type === 'content_block_stop') {
        if (opts.vendor === 'anthropic') { emit(`event: content_block_stop\ndata: ${JSON.stringify(json)}`); state.openBlocks.delete(num(json.index)); return }
        return
      }
      if (type === 'message_delta') {
        mergeUsage(state.usage, normalizeUsageFromAnthropic(json.usage))
        const sr = str(rec(json.delta).stop_reason)
        if (sr) state.finishReason = sr === 'tool_use' ? 'tool_calls' : sr === 'max_tokens' ? 'length' : 'stop'
        if (opts.vendor === 'anthropic') { /* emit at end to carry usage? passthrough now; usage also in done */ emit(`event: message_delta\ndata: ${JSON.stringify(json)}`) }
        return
      }
      if (type === 'message_stop') {
        if (opts.vendor === 'anthropic') { emit(`event: message_stop\ndata: ${JSON.stringify(json)}`); state.started = true; return }
        const fr = state.finishReason && ['tool_calls', 'length', 'stop'].includes(state.finishReason) ? state.finishReason : state.toolIndexByKey.size > 0 ? 'tool_calls' : 'stop'
        emitChat({}, fr)
        emitChat({}, null, state.usage)
        state.started = true
        return
      }
      if (type === 'error') throw new RelayDispatchError('upstream_error', sanitizeRelayError(str(rec(json.error).message) || 'upstream error'), { upstreamStatus: res.status, errorClass: 'sse_upstream_error', retryable: true })
      if (opts.vendor === 'anthropic') emit(`event: ${type}\ndata: ${JSON.stringify(json)}`)
    }

    const handleResponsesEvent = (json: Record<string, unknown>) => {
      const type = str(json.type)
      const delta = str(json.delta)
      if (type === 'response.output_text.delta') {
        state.agg.text = (state.agg.text ?? '') + delta
        if (wantStream && opts.vendor === 'openai') { if (!state.started) { emitChat({ role: 'assistant', content: '' }, null); state.started = true } emitChat({ content: delta }, null) }
        else if (wantStream) { const idx = anthBlockStart('text', { type: 'text', text: '' }); anthEvent('content_block_delta', { type: 'content_block_delta', index: idx, delta: { type: 'text_delta', text: delta } }) }
      } else if (type === 'response.reasoning_summary_text.delta' || type === 'response.reasoning_text.delta' || type === 'response.reasoning_summary.delta') {
        state.agg.reasoning = (state.agg.reasoning ?? '') + delta
        if (wantStream && opts.vendor === 'openai') { if (!state.started) { emitChat({ role: 'assistant', content: '' }, null); state.started = true } emitChat({ reasoning_content: delta }, null) }
        else if (wantStream) { const idx = anthBlockStart('thinking', { type: 'thinking', thinking: '' }); anthEvent('content_block_delta', { type: 'content_block_delta', index: idx, delta: { type: 'thinking_delta', thinking: delta } }) }
      } else if (type === 'response.output_item.added') {
        const item = rec(json.item)
        if (item.type === 'function_call') {
          const callId = str(item.call_id ?? item.id)
          const rawItemId = str(item.id)
          if (rawItemId && callId) state.respItemToCallId.set(rawItemId, callId)
          if (rawItemId && rawItemId !== callId) {
            const placeholder = state.aggTools.get(rawItemId)
            if (placeholder) {
              const existing = state.aggTools.get(callId)
              if (existing) {
                existing.arguments = (placeholder.arguments ?? '') + (existing.arguments ?? '')
                if (!existing.name && placeholder.name) existing.name = placeholder.name
              } else {
                state.aggTools.set(callId, { id: callId, name: placeholder.name, arguments: placeholder.arguments ?? '' })
              }
              state.aggTools.delete(rawItemId)
            }
          }
          const name = str(item.name)
          const existing = state.aggTools.get(callId)
          if (existing) {
            existing.id = callId
            if (name) existing.name = name
            if (str(item.arguments)) existing.arguments = str(item.arguments)
          } else {
            state.aggTools.set(callId, { id: callId, name, arguments: str(item.arguments) })
          }
          if (wantStream && opts.vendor === 'openai') {
            if (!state.started) { emitChat({ role: 'assistant', content: '' }, null); state.started = true }
            const ti = state.nextToolIndex++
            state.toolIndexByKey.set(`resp:${callId}`, ti)
            emitChat({ tool_calls: [{ index: ti, id: callId, type: 'function', function: { name, arguments: '' } }] }, null)
          } else if (wantStream) {
            anthBlockStart(`tool:${callId}`, { type: 'tool_use', id: callId, name, input: {} })
          }
        } else if (item.type === 'reasoning') {
          // no-op; deltas follow
        }
      } else if (type === 'response.function_call_arguments.delta') {
        const rawId = str(json.item_id ?? json.call_id ?? json.id)
        const callId = state.respItemToCallId.get(rawId) ?? (str(json.call_id) || rawId)
        const entry = state.aggTools.get(callId) ?? [...state.aggTools.values()].find((t) => t.id === callId)
        if (entry) entry.arguments = (entry.arguments ?? '') + delta
        else state.aggTools.set(callId, { id: callId, name: '', arguments: delta })
        if (wantStream && opts.vendor === 'openai') {
          const ti = state.toolIndexByKey.get(`resp:${callId}`) ?? 0
          emitChat({ tool_calls: [{ index: ti, function: { arguments: delta } }] }, null)
        } else if (wantStream) {
          const idx = anthBlockStart(`tool:${callId}`, { type: 'tool_use', id: callId, name: entry?.name ?? '', input: {} })
          anthEvent('content_block_delta', { type: 'content_block_delta', index: idx, delta: { type: 'input_json_delta', partial_json: delta } })
        }
      } else if (type === 'response.function_call_arguments.done') {
        const rawId = str(json.item_id ?? json.call_id ?? json.id)
        const callId = state.respItemToCallId.get(rawId) ?? (str(json.call_id) || rawId)
        const entry = state.aggTools.get(callId)
        if (entry) { if (str(json.arguments)) entry.arguments = str(json.arguments); if (str(json.name)) entry.name = str(json.name) }
      } else if (type === 'response.output_item.done') {
        const item = rec(json.item)
        if (item.type === 'function_call') {
          const callId = str(item.call_id ?? item.id)
          const rawItemId = str(item.id)
          if (rawItemId && callId) state.respItemToCallId.set(rawItemId, callId)
          const stale = rawItemId && rawItemId !== callId ? state.aggTools.get(rawItemId) : undefined
          const entry = state.aggTools.get(callId) ?? stale ?? { id: callId, name: str(item.name), arguments: typeof item.arguments === 'string' ? item.arguments : JSON.stringify(item.arguments ?? {}) }
          entry.id = callId
          if (str(item.name)) entry.name = str(item.name)
          if (typeof item.arguments === 'string' && item.arguments) entry.arguments = item.arguments
          if (rawItemId && rawItemId !== callId) state.aggTools.delete(rawItemId)
          state.aggTools.set(callId, entry)
        }
      } else if (type === 'response.completed' || type === 'response.done' || type === 'response.incomplete') {
        const resp = rec(json.response ?? json)
        const incomplete = type === 'response.incomplete' || str(resp.status) === 'incomplete'
        const agg: ResponsesAggregate = {
          ...aggregateResponses(json, { ...state.agg, toolCalls: [...state.aggTools.values()] }),
          incomplete,
        }
        state.agg = agg
        if (agg.usage) mergeUsage(state.usage, agg.usage)
        if (wantStream && opts.vendor === 'openai') {
          if (!state.started) { emitChat({ role: 'assistant', content: '' }, null); state.started = true }
          emitChat({}, agg.toolCalls.length ? 'tool_calls' : incomplete ? 'length' : 'stop')
          emitChat({}, null, state.usage)
          state.started = true
        } else if (wantStream) {
          // text/thinking blocks may not have opened if only completed carried content
          if (agg.reasoning && !state.anthBlocks.has('thinking')) anthBlockStart('thinking', { type: 'thinking', thinking: '' })
          if (agg.text && !state.anthBlocks.has('text')) anthBlockStart('text', { type: 'text', text: '' })
          anthFinish(agg.toolCalls.length ? 'tool_use' : incomplete ? 'max_tokens' : 'end_turn')
          state.started = true
        }
      } else if (type === 'error' || type === 'response.error') {
        throw new RelayDispatchError('upstream_error', sanitizeRelayError(str(rec(json.error).message) || 'upstream error'), { upstreamStatus: res.status, errorClass: 'sse_upstream_error', retryable: true })
      }
    }

    // Read stream incrementally with byte cap.
    if (!res.body) throw new RelayDispatchError('upstream_error', 'upstream_error: empty body', { upstreamStatus: res.status, errorClass: 'empty_body', retryable: true })
    const reader = res.body.getReader()
    const dec = new TextDecoder()
    let buf = ''; let total = 0
    const onAbort2 = () => { reader.cancel().catch(() => {}) }
    signal.addEventListener('abort', onAbort2, { once: true })
    try {
      for (;;) {
        if (signal.aborted) {
          await reader.cancel().catch(() => {})
          const errorClass = timedOut ? 'upstream_timeout' : 'cancelled'
          throw new RelayDispatchError(timedOut ? 'upstream_timeout' : 'cancelled', timedOut ? 'upstream_timeout' : 'cancelled', {
            upstreamStatus: res.status,
            errorClass,
            retryable: timedOut,
          })
        }
        const { done, value } = await reader.read()
        if (signal.aborted) {
          await reader.cancel().catch(() => {})
          const errorClass = timedOut ? 'upstream_timeout' : 'cancelled'
          throw new RelayDispatchError(timedOut ? 'upstream_timeout' : 'cancelled', timedOut ? 'upstream_timeout' : 'cancelled', {
            upstreamStatus: res.status,
            errorClass,
            retryable: timedOut,
          })
        }
        if (done) break
        total += value.byteLength
        if (total > maxBytes) {
          await reader.cancel().catch(() => {})
          throw new RelayDispatchError('response_too_large', 'response_too_large', {
            upstreamStatus: res.status,
            errorClass: 'response_too_large',
            retryable: false,
          })
        }
        buf += dec.decode(value, { stream: true })
        const frames = buf.split(/\r?\n\r?\n/)
        buf = frames.pop() ?? ''
        for (const frame of frames) {
          if (!frame.trim()) continue
          processFrame(frame)
        }
      }
      buf += dec.decode()
      if (buf.trim()) processFrame(buf)
    } catch (err) {
      if (err instanceof RelayDispatchError) throw err
      if (signal.aborted) {
        const errorClass = timedOut ? 'upstream_timeout' : 'cancelled'
        throw new RelayDispatchError(timedOut ? 'upstream_timeout' : 'cancelled', timedOut ? 'upstream_timeout' : 'cancelled', {
          upstreamStatus: res.status,
          errorClass,
          retryable: timedOut,
        })
      }
      throw new RelayDispatchError('upstream_error', sanitizeRelayError(err), {
        upstreamStatus: res.status,
        errorClass: 'network_error',
        retryable: true,
      })
    } finally { signal.removeEventListener('abort', onAbort2) }

    function processFrame(frame: string): void {
      const { event, data } = parseSseData(frame)
      if (data.trim() === '[DONE]') return
      const json = tryParseJson(data)
      if (!json) {
        if (opts.nativeApi === 'openai-completions' && opts.vendor === 'openai') emit(frame.trim())
        return
      }
      if (opts.nativeApi === 'openai-responses') handleResponsesEvent(json)
      else if (opts.nativeApi === 'anthropic-messages') handleAnthropicEvent(event ?? '', json)
      else handleOpenAIChunk(json)
    }

    // Premature EOF / missing terminal handling per pair.
    if (opts.nativeApi === 'openai-responses') {
      if (!hasUsage(state.usage)) {
        if (state.agg && (state.agg as ResponsesAggregate).usage) mergeUsage(state.usage, (state.agg as ResponsesAggregate).usage)
      }
      if (!hasUsage(state.usage)) throw new RelayDispatchError('upstream_error', 'upstream_error: missing usage', { upstreamStatus: res.status, errorClass: 'missing_usage', retryable: true })
      if (wantStream) {
        if (opts.vendor === 'openai' && !state.started) { emitChat({ role: 'assistant', content: '' }, null); emitChat({}, 'stop'); emitChat({}, null, state.usage) }
        if (opts.vendor === 'anthropic' && !state.started) anthFinish('end_turn')
      }
      if (!wantStream) {
        const agg: ResponsesAggregate = (state.agg as ResponsesAggregate).text !== undefined || state.aggTools.size
          ? { text: state.agg.text ?? '', reasoning: state.agg.reasoning ?? '', toolCalls: [...state.aggTools.values()], usage: state.usage, id: 'resp' }
          : { text: '', reasoning: '', toolCalls: [], usage: state.usage, id: 'resp' }
        // If completed event populated agg fully, prefer it.
        const fullAgg = state.agg as ResponsesAggregate
        const finalAgg = fullAgg && fullAgg.usage ? fullAgg : agg
        return { body: opts.vendor === 'openai' ? responsesToOpenAIJson(finalAgg, opts.catalogModelId) : responsesToAnthropicJson(finalAgg, opts.catalogModelId), usage: state.usage, streamed: false }
      }
      return { usage: state.usage, streamed: true }
    }
    if (!hasUsage(state.usage)) throw new RelayDispatchError('upstream_error', 'upstream_error: missing usage', { upstreamStatus: res.status, errorClass: 'missing_usage', retryable: true })
    if (wantStream && opts.vendor === 'openai' && opts.nativeApi === 'anthropic-messages' && !state.started) {
      emitChat({}, 'stop'); emitChat({}, null, state.usage)
    }
    if (wantStream && opts.vendor === 'anthropic' && opts.nativeApi === 'openai-completions') {
      anthFinish(state.finishReason === 'tool_calls' ? 'tool_use' : state.finishReason === 'length' ? 'max_tokens' : 'end_turn')
    }
    return { usage: state.usage, streamed: true }
  } catch (err) {
    if (err instanceof RelayDispatchError) throw err
    if (timedOut) {
      throw new RelayDispatchError('upstream_timeout', 'upstream_timeout', {
        errorClass: 'upstream_timeout',
        retryable: true,
      })
    }
    throw new RelayDispatchError('upstream_error', sanitizeRelayError(err), {
      errorClass: 'network_error',
      retryable: true,
    })
  } finally {
    clearTimeout(timer)
    parent.removeEventListener('abort', onParentAbort)
  }
}

/** Convenience for selfchecks / simple callers with a fixed credential. */
export async function dispatchRelayRequest(opts: RelayDispatchOptions): Promise<RelayDispatchResult> {
  return executeRelayDispatch(opts)
}
