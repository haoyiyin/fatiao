/**
 * ChatGPT model downgrade detection + manual active probe.
 *
 * Codex/OpenAI may silently serve a weaker "faster" model under safety
 * buffering. Detection is passive (response headers / timing_metrics.engine_ids
 * / response.model) plus an explicit, opt-in active probe.
 */

export const CHATGPT_PROBE_COOLDOWN_MS = 10 * 60 * 1000

export type ChatgptObservation = {
  kind: 'downgraded' | 'healthy'
  requestedModel: string
  actualModel?: string
  reason?: string
  source: 'passive' | 'probe'
  observedAt: string
}

export type ChatgptProbeResult = {
  downgraded: boolean
  requestedModel: string
  actualModel?: string
  reason?: string
  ttftMs?: number
  reasoningTokens?: number
}

const KNOWN_ENGINE_MODELS: Record<string, string> = {
  gpt56lun: 'gpt-5.6-luna',
  gpt56luna: 'gpt-5.6-luna',
  gpt56sol: 'gpt-5.6-sol',
  gpt62sol: 'gpt-6.2-sol',
  gpt63ast: 'gpt-6.3-astra',
  gpt63astra: 'gpt-6.3-astra',
  gpt54mini: 'gpt-5.4-mini',
  gpt54: 'gpt-5.4',
  gpt53codex: 'gpt-5.3-codex',
  gpt53codexspark: 'gpt-5.3-codex-spark',
  gpt53spark: 'gpt-5.3-codex-spark',
  gpt52: 'gpt-5.2',
  gpt52codex: 'gpt-5.2-codex',
  gpt55: 'gpt-5.5',
  gpt4omini: 'gpt-4o-mini',
  gpt4o: 'gpt-4o',
}

const SUFFIX_ALIASES: Record<string, string> = {
  lun: 'luna',
  luna: 'luna',
  sol: 'sol',
  ast: 'astra',
  astra: 'astra',
  mini: 'mini',
  nano: 'nano',
  codex: 'codex',
  spark: 'spark',
  codexspark: 'codex-spark',
  pro: 'pro',
  max: 'max',
  turbo: 'turbo',
}

function stripBuildSuffix(value: string): string {
  return value
    .replace(/(?:[-_](?:[0-9a-f]{6,}|20\d{6}|20\d{2}[-_]\d{2}[-_]\d{2}|v?\d{6,}))+$/i, '')
    .replace(/[-_](?:build|snapshot|preview|beta|alpha)[-_]?\d*$/i, '')
}

function canonicalModelName(input: string): string {
  const original = input.trim()
  const trimmed = stripBuildSuffix(original.toLowerCase())
  if (!trimmed) return ''
  const compact = trimmed.replace(/[^a-z0-9]/g, '')
  if (KNOWN_ENGINE_MODELS[trimmed]) return KNOWN_ENGINE_MODELS[trimmed]
  if (KNOWN_ENGINE_MODELS[compact]) return KNOWN_ENGINE_MODELS[compact]

  // Hyphenated/dotted names: normalize aliases like gpt-5.6-lun -> gpt-5.6-luna.
  let m = trimmed.match(/^gpt-(\d+)(?:\.(\d+))?(?:[-_](.*))?$/)
  if (m) {
    const major = m[1]
    const minor = m[2]
    let suffix = (m[3] ?? '').replace(/_/g, '-')
    if (suffix) {
      const parts = suffix.split('-').filter(Boolean)
      suffix = parts.map((p) => SUFFIX_ALIASES[p.replace(/[^a-z0-9]/g, '')] ?? p).join('-')
    }
    const base = minor ? `gpt-${major}.${minor}` : `gpt-${major}`
    return suffix ? `${base}-${suffix}` : base
  }

  // Compact engine ids: gpt56lun / gpt63ast / gpt54mini / gpt52.
  m = trimmed.match(/^gpt(\d)(\d)?([a-z][a-z0-9]*)?$/)
  if (m) {
    const major = m[1]
    const minor = m[2]
    let suffix = m[3] ?? ''
    if (suffix) suffix = SUFFIX_ALIASES[suffix] ?? suffix
    const base = minor ? `gpt-${major}.${minor}` : `gpt-${major}`
    return suffix ? `${base}-${suffix}` : base
  }

  // gpt-4o / gpt4o-mini style.
  m = trimmed.match(/^gpt-?4o(?:[-_]?(.*))?$/)
  if (m) {
    const suffix = (m[1] ?? '').replace(/_/g, '-')
    return suffix ? `gpt-4o-${SUFFIX_ALIASES[suffix] ?? suffix}` : 'gpt-4o'
  }

  return stripBuildSuffix(original)
}

export function mapEngineIdToModelName(engineId: string): string {
  if (typeof engineId !== 'string') return ''
  const trimmed = engineId.trim()
  if (!trimmed) return ''
  const canonical = canonicalModelName(trimmed)
  if (canonical) return canonical
  return stripBuildSuffix(trimmed)
}

export function isModelDowngraded(requestedModel: string, actualModel: string): boolean {
  const requested = mapEngineIdToModelName(requestedModel)
  const actual = mapEngineIdToModelName(actualModel)
  if (!requested || !actual) return false
  return requested.toLowerCase() !== actual.toLowerCase()
}

export function inspectCodexHeadersForDowngrade(
  requestedModel: string,
  headers: Headers,
): { downgraded: boolean; actualModel?: string; reason?: string } | null {
  // Live verification against /backend-api/codex/responses showed that healthy
  // gpt-6-astra responses carry `x-codex-safety-buffering-enabled: true` and
  // `x-codex-safety-buffering-faster-model: gpt-6-luna` while both
  // response.created and response.completed report the requested model with
  // normal reasoning tokens. Headers are therefore not a confirmed downgrade
  // signal on their own; only response body evidence (engine_ids / response.model)
  // and active-probe behaviour count.
  void requestedModel
  void headers
  return null
}

export function extractEngineIdsFromText(text: string): string[] {
  if (typeof text !== 'string' || !text) return []
  const ids: string[] = []
  const seen = new Set<string>()
  const add = (raw: string): void => {
    const value = raw.trim()
    if (!value || seen.has(value)) return
    seen.add(value)
    ids.push(value)
  }

  // String form: "engine_ids": "a,b" or "engine_ids": "a"
  const stringRe = /"engine_ids"\s*:\s*"((?:[^"\\]|\\.)*)"/g
  let m: RegExpExecArray | null
  while ((m = stringRe.exec(text)) !== null) {
    let decoded = m[1]
    try { decoded = JSON.parse(`"${m[1]}"`) } catch { /* keep raw */ }
    for (const part of decoded.split(/[,;\s]+/)) add(part)
  }

  // Array form (complete or partial before closing bracket).
  const arrayRe = /"engine_ids"\s*:\s*\[([^\]]*)(?:\]|$)/g
  while ((m = arrayRe.exec(text)) !== null) {
    const body = m[1]
    const quotedRe = /"((?:[^"\\]|\\.)*)"/g
    let q: RegExpExecArray | null
    let matchedQuoted = false
    while ((q = quotedRe.exec(body)) !== null) {
      matchedQuoted = true
      let decoded = q[1]
      try { decoded = JSON.parse(`"${q[1]}"`) } catch { /* keep raw */ }
      add(decoded)
    }
    if (!matchedQuoted) {
      for (const part of body.split(/[,;\s]+/)) {
        const cleaned = part.replace(/^["'\s]+|["'\s]+$/g, '')
        if (cleaned) add(cleaned)
      }
    }
  }
  return ids
}

function extractResponseModelFromJson(obj: unknown): string | undefined {
  const rec = (v: unknown): Record<string, unknown> | null =>
    typeof v === 'object' && v !== null ? (v as Record<string, unknown>) : null
  const root = rec(obj)
  if (!root) return undefined
  const type = typeof root.type === 'string' ? root.type : ''
  if (type === 'response.created' || type === 'response.completed' || type === 'response.done' || type === 'response.in_progress') {
    const resp = rec(root.response)
    if (resp && typeof resp.model === 'string' && resp.model.trim()) return resp.model.trim()
  }
  if (typeof root.model === 'string' && (type.startsWith('response.') || type === '')) {
    return root.model.trim()
  }
  return undefined
}

function extractReasoningTokensFromJson(obj: unknown): number | undefined {
  const rec = (v: unknown): Record<string, unknown> | null =>
    typeof v === 'object' && v !== null ? (v as Record<string, unknown>) : null
  const root = rec(obj)
  if (!root) return undefined
  const resp = rec(root.response) ?? root
  const usage = rec(resp.usage) ?? rec(root.usage)
  if (!usage) return undefined
  const outDetails = rec(usage.output_tokens_details)
  const compDetails = rec(usage.completion_tokens_details)
  const candidates = [
    outDetails?.reasoning_tokens,
    compDetails?.reasoning_tokens,
    usage.reasoning_tokens,
  ]
  for (const c of candidates) {
    const n = typeof c === 'number' ? c : typeof c === 'string' ? Number(c) : NaN
    if (Number.isFinite(n)) return Math.max(0, Math.floor(n))
  }
  return undefined
}

function extractAnswerFromCompleted(obj: unknown): string {
  const rec = (v: unknown): Record<string, unknown> | null =>
    typeof v === 'object' && v !== null ? (v as Record<string, unknown>) : null
  const root = rec(obj)
  if (!root) return ''
  const resp = rec(root.response) ?? root
  if (!resp) return ''
  if (typeof resp.output_text === 'string') return resp.output_text
  let out = ''
  const output = Array.isArray(resp.output) ? resp.output : []
  for (const itemRaw of output) {
    const item = rec(itemRaw)
    if (!item) continue
    if (item.type === 'message') {
      const content = Array.isArray(item.content) ? item.content : []
      for (const cRaw of content) {
        const c = rec(cRaw)
        if (!c) continue
        if ((c.type === 'output_text' || c.type === 'text') && typeof c.text === 'string') out += c.text
      }
    }
  }
  return out
}

export function createCodexResponseInspectorStream(opts: {
  requestedModel: string
  headers: Headers
  source?: 'passive' | 'probe'
  onObservation: (obs: ChatgptObservation) => void
}): TransformStream<Uint8Array, Uint8Array> {
  const decoder = new TextDecoder()
  let fullText = ''
  let lineBuf = ''
  let responseModel: string | undefined
  let createdModel: string | undefined
  let completedModel: string | undefined
  let emitted = false

  const emit = (obs: ChatgptObservation): void => {
    if (emitted) return
    emitted = true
    try { opts.onObservation(obs) } catch { /* observer must not break stream */ }
  }

  const processLine = (line: string): void => {
    try {
      const trimmed = line.trim()
      if (!trimmed) return
      let payload = trimmed
      if (trimmed.startsWith('data:')) payload = trimmed.slice(5).trim()
      if (!payload || payload === '[DONE]' || payload.startsWith('event:')) return
      if (!payload.startsWith('{')) return
      let json: unknown
      try { json = JSON.parse(payload) } catch { return }
      const model = extractResponseModelFromJson(json)
      if (model) {
        responseModel = model
        const root = json as Record<string, unknown>
        const type = typeof root.type === 'string' ? root.type : ''
        if (type === 'response.created' || type === 'response.in_progress') createdModel = model
        else if (type === 'response.completed' || type === 'response.done') completedModel = model
      }
    } catch {
      // never throw from scanning
    }
  }

  const flushObservation = (): void => {
    try {
      const observedAt = new Date().toISOString()
      const source = opts.source ?? 'passive'
      const headerHit = inspectCodexHeadersForDowngrade(opts.requestedModel, opts.headers)
      if (headerHit?.downgraded) {
        emit({
          kind: 'downgraded',
          requestedModel: opts.requestedModel,
          actualModel: headerHit.actualModel,
          reason: headerHit.reason,
          source,
          observedAt,
        })
        return
      }

      const engineIds = extractEngineIdsFromText(fullText)
      if (engineIds.length > 0) {
        const mapped = engineIds.map((id) => mapEngineIdToModelName(id)).filter(Boolean)
        const downgraded = mapped.find((m) => isModelDowngraded(opts.requestedModel, m))
        if (downgraded) {
          emit({
            kind: 'downgraded',
            requestedModel: opts.requestedModel,
            actualModel: downgraded,
            reason: 'engine_ids_downgrade',
            source,
            observedAt,
          })
          return
        }
        if (mapped.length > 0) {
          emit({
            kind: 'healthy',
            requestedModel: opts.requestedModel,
            actualModel: mapped[0],
            source,
            observedAt,
          })
          return
        }
      }

      const model = completedModel || createdModel || responseModel
      if (model) {
        if (isModelDowngraded(opts.requestedModel, model)) {
          emit({
            kind: 'downgraded',
            requestedModel: opts.requestedModel,
            actualModel: model,
            reason: 'response_model_mismatch',
            source,
            observedAt,
          })
        } else {
          emit({
            kind: 'healthy',
            requestedModel: opts.requestedModel,
            actualModel: model,
            source,
            observedAt,
          })
        }
      }
    } catch {
      // never throw from flush
    }
  }

  return new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      try {
        const text = decoder.decode(chunk, { stream: true })
        if (text) {
          fullText += text
          lineBuf += text
          const lines = lineBuf.split(/\r?\n/)
          lineBuf = lines.pop() ?? ''
          for (const line of lines) processLine(line)
        }
      } catch {
        // ignore scanning failure
      }
      controller.enqueue(chunk)
    },
    flush(controller) {
      try {
        const tail = decoder.decode()
        if (tail) {
          fullText += tail
          lineBuf += tail
        }
        if (lineBuf) processLine(lineBuf)
      } catch {
        // ignore
      }
      flushObservation()
    },
  })
}

export const CHATGPT_AUTO_PROBE_INTERVAL_MS = 72 * 60 * 60 * 1000

export const CHATGPT_PROBE_MAX_ATTEMPTS = 3

export const CHATGPT_PROBE_FLAGSHIP_MODELS = ['gpt-6.3-astra', 'gpt-6.2-sol', 'gpt-5.4', 'gpt-5.3-codex'] as const

export type ChatgptDowngradePolicy = {
  enabled: boolean
  flagshipModels: string[]
  autoProbeIntervalMs: number
  manualProbeCooldownMs: number
  maxAttempts: number
}

export const DEFAULT_CHATGPT_DOWNGRADE_POLICY: Readonly<ChatgptDowngradePolicy> = Object.freeze({
  enabled: true,
  flagshipModels: [...CHATGPT_PROBE_FLAGSHIP_MODELS],
  autoProbeIntervalMs: CHATGPT_AUTO_PROBE_INTERVAL_MS,
  manualProbeCooldownMs: CHATGPT_PROBE_COOLDOWN_MS,
  maxAttempts: CHATGPT_PROBE_MAX_ATTEMPTS,
})

let _chatgptDowngradePolicy: ChatgptDowngradePolicy = {
  ...DEFAULT_CHATGPT_DOWNGRADE_POLICY,
  flagshipModels: [...DEFAULT_CHATGPT_DOWNGRADE_POLICY.flagshipModels],
}

function validateDowngradeModelList(raw: unknown): string[] {
  if (!Array.isArray(raw)) throw new Error('ChatGPT downgrade flagshipModels must be an array')
  const out: string[] = []
  for (const item of raw) {
    if (typeof item !== 'string') throw new Error('ChatGPT downgrade flagship model must be a string')
    const trimmed = item.trim()
    if (!trimmed || /[\s\u0000-\u001f\u007f]/.test(trimmed)) throw new Error('Invalid ChatGPT downgrade flagship model id')
    if (!out.includes(trimmed)) out.push(trimmed)
  }
  if (out.length === 0) throw new Error('ChatGPT downgrade flagshipModels must not be empty')
  return out
}

function validatePositiveInt(field: string, value: unknown): number {
  const n = typeof value === 'number' ? value : typeof value === 'string' && value.trim() !== '' ? Number(value) : NaN
  if (!Number.isFinite(n) || !Number.isInteger(n) || n < 1) throw new Error(`ChatGPT downgrade ${field} must be a positive integer`)
  return n
}

export function setChatgptDowngradePolicy(update: Partial<ChatgptDowngradePolicy>): void {
  if (!update || typeof update !== 'object' || Array.isArray(update)) {
    throw new Error('ChatGPT downgrade policy must be an object')
  }
  const next: ChatgptDowngradePolicy = { ..._chatgptDowngradePolicy, flagshipModels: [..._chatgptDowngradePolicy.flagshipModels] }
  if (update.enabled !== undefined) {
    if (typeof update.enabled !== 'boolean') throw new Error('ChatGPT downgrade enabled must be a boolean')
    next.enabled = update.enabled
  }
  if (update.flagshipModels !== undefined) next.flagshipModels = validateDowngradeModelList(update.flagshipModels)
  if (update.autoProbeIntervalMs !== undefined) next.autoProbeIntervalMs = validatePositiveInt('autoProbeIntervalMs', update.autoProbeIntervalMs)
  if (update.manualProbeCooldownMs !== undefined) next.manualProbeCooldownMs = validatePositiveInt('manualProbeCooldownMs', update.manualProbeCooldownMs)
  if (update.maxAttempts !== undefined) next.maxAttempts = validatePositiveInt('maxAttempts', update.maxAttempts)
  _chatgptDowngradePolicy = next
}

export function getChatgptDowngradePolicy(): ChatgptDowngradePolicy {
  return { ..._chatgptDowngradePolicy, flagshipModels: [..._chatgptDowngradePolicy.flagshipModels] }
}

export const CHATGPT_CANDY_PROBE_PROMPT = [
  '不使用任何外部工具回答以下问题：',
  '',
  '在一个黑色的袋子里放有三种口味的糖果，每种糖果有两种不同的形状（圆形和五角星形，不同的形状靠手感可以分辨）。现已知不同口味的糖和不同形状的数量统计如下表。参赛者需要在活动前决定摸出的糖果数目，那么，最少取出多少个糖果才能保证手中同时拥有不同形状的苹果味和桃子味的糖？（同时手中有圆形苹果味匹配五角星桃子味糖果，或者有圆形桃子味匹配五角星苹果味糖果都满足要求）',
  '',
  '        苹果味  桃子味  西瓜味',
  '圆形       7      9      8',
  '五角星形   7      6      4',
].join('\n')

export function hasStandalone21(text: string): boolean {
  return /(?:^|[^0-9])21(?:$|[^0-9])/.test(text)
}

function abortError(): Error {
  const err = new Error('ChatGPT probe aborted')
  err.name = 'AbortError'
  return err
}

function sleepWithSignal(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) {
    if (signal?.aborted) return Promise.reject(abortError())
    return Promise.resolve()
  }
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortError())
      return
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = (): void => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      reject(abortError())
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

export async function runChatgptDowngradeProbe(opts: {
  forwardRequest: (req: {
    method: string
    path: string
    search: string
    headers: Record<string, string>
    body: Uint8Array
  }) => Promise<Response>
  requestedModel: string
  signal?: AbortSignal
  nowMs?: () => number
  maxAttempts?: number
  retryDelayMs?: number
}): Promise<ChatgptProbeResult> {
  const now = opts.nowMs ?? (() => Date.now())
  const requestedModel = opts.requestedModel
  const maxAttempts = Math.max(1, Math.floor(opts.maxAttempts ?? getChatgptDowngradePolicy().maxAttempts))
  const retryDelayMs = opts.retryDelayMs ?? 1000
  const bodyObj = {
    model: requestedModel,
    stream: true,
    store: false,
    reasoning: { effort: 'low' },
    include: ['reasoning.encrypted_content'],
    input: [{
      role: 'user',
      content: [{ type: 'input_text', text: CHATGPT_CANDY_PROBE_PROMPT }],
    }],
  }
  const request = {
    method: 'POST',
    path: '/responses',
    search: '',
    headers: {
      'content-type': 'application/json',
      'accept': 'text/event-stream',
      'x-fatiao-internal-probe': '1',
    },
    body: new TextEncoder().encode(JSON.stringify(bodyObj)),
  }

  if (opts.signal?.aborted) throw abortError()

  let lastRetryableError: unknown
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    if (opts.signal?.aborted) throw abortError()
    const startMs = now()

    const retryOrThrow = async (err: unknown): Promise<void> => {
      lastRetryableError = err
      if (opts.signal?.aborted) throw abortError()
      if (attempt >= maxAttempts) throw err instanceof Error ? err : new Error(String(err))
      await sleepWithSignal(retryDelayMs, opts.signal)
    }

    let res: Response
    try {
      res = await opts.forwardRequest(request)
    } catch (err) {
      if (opts.signal?.aborted) throw abortError()
      await retryOrThrow(err)
      continue
    }

    if (!res.ok) {
      try { await res.body?.cancel() } catch { /* ignore */ }
      if (res.status === 408 || res.status === 429 || res.status >= 500) {
        await retryOrThrow(new Error(`ChatGPT probe failed with HTTP ${res.status}`))
        continue
      }
      throw new Error(`ChatGPT probe failed with HTTP ${res.status}`)
    }

    const headerHit = inspectCodexHeadersForDowngrade(requestedModel, res.headers)
    let ttftMs: number | undefined
    let reasoningTokens: number | undefined
    let responseModel: string | undefined
    let answerText = ''
    let fullText = ''

    const processJson = (json: unknown): void => {
      const model = extractResponseModelFromJson(json)
      if (model) responseModel = model
      const rt = extractReasoningTokensFromJson(json)
      if (rt !== undefined) reasoningTokens = rt
      const root = json as Record<string, unknown>
      if (root && typeof root === 'object') {
        const type = typeof root.type === 'string' ? root.type : ''
        if (type === 'response.output_text.delta' && typeof root.delta === 'string') {
          answerText += root.delta
        }
        if (type === 'response.completed' || type === 'response.done') {
          const fromCompleted = extractAnswerFromCompleted(root)
          if (fromCompleted) answerText = fromCompleted
        }
        if (!type) {
          const fromCompleted = extractAnswerFromCompleted(root)
          if (fromCompleted) answerText = fromCompleted
        }
      }
    }

    let streamFailed = false
    if (res.body) {
      const reader = res.body.getReader()
      const decoder = new TextDecoder()
      let lineBuf = ''
      try {
        for (;;) {
          const { done, value } = await reader.read()
          if (done) break
          if (!value || value.byteLength === 0) continue
          if (ttftMs === undefined) {
            const textProbe = decoder.decode(value, { stream: true })
            if (textProbe.trim().length > 0) {
              ttftMs = Math.max(0, now() - startMs)
            }
            fullText += textProbe
            lineBuf += textProbe
            const lines = lineBuf.split(/\r?\n/)
            lineBuf = lines.pop() ?? ''
            for (const line of lines) {
              const trimmed = line.trim()
              if (!trimmed) continue
              const payload = trimmed.startsWith('data:') ? trimmed.slice(5).trim() : trimmed
              if (!payload || payload === '[DONE]' || !payload.startsWith('{')) continue
              try { processJson(JSON.parse(payload)) } catch { /* partial/ignore */ }
            }
            continue
          }
          const text = decoder.decode(value, { stream: true })
          fullText += text
          lineBuf += text
          const lines = lineBuf.split(/\r?\n/)
          lineBuf = lines.pop() ?? ''
          for (const line of lines) {
            const trimmed = line.trim()
            if (!trimmed) continue
            const payload = trimmed.startsWith('data:') ? trimmed.slice(5).trim() : trimmed
            if (!payload || payload === '[DONE]' || !payload.startsWith('{')) continue
            try { processJson(JSON.parse(payload)) } catch { /* ignore */ }
          }
        }
        const tail = decoder.decode()
        if (tail) {
          fullText += tail
          lineBuf += tail
        }
        if (lineBuf.trim()) {
          const trimmed = lineBuf.trim()
          const payload = trimmed.startsWith('data:') ? trimmed.slice(5).trim() : trimmed
          if (payload && payload !== '[DONE]' && payload.startsWith('{')) {
            try { processJson(JSON.parse(payload)) } catch { /* ignore */ }
          }
        }
      } catch (err) {
        if (opts.signal?.aborted) {
          try { reader.releaseLock() } catch { /* ignore */ }
          throw abortError()
        }
        streamFailed = true
        try { await res.body?.cancel() } catch { /* ignore */ }
        await retryOrThrow(err)
      } finally {
        try { reader.releaseLock() } catch { /* ignore */ }
      }
    }
    if (streamFailed) continue

    // Fallback parse for whole-body non-SSE JSON or partial SSE.
    if (fullText && !answerText) {
      try {
        const whole = JSON.parse(fullText)
        processJson(whole)
      } catch { /* not plain JSON */ }
    }
    if (reasoningTokens === undefined && fullText) {
      const re = /"reasoning_tokens"\s*:\s*(\d+)/g
      let m: RegExpExecArray | null
      while ((m = re.exec(fullText)) !== null) {
        const n = Number(m[1])
        if (Number.isFinite(n)) reasoningTokens = n
      }
    }
    if (!responseModel && fullText) {
      const re = /"model"\s*:\s*"([^"]+)"/g
      let m: RegExpExecArray | null
      while ((m = re.exec(fullText)) !== null) {
        if (m[1]) responseModel = m[1]
      }
    }

    const engineIds = extractEngineIdsFromText(fullText)
    const mappedEngineIds = engineIds.map((id) => mapEngineIdToModelName(id)).filter(Boolean)
    const downgradedEngine = mappedEngineIds.find((m) => isModelDowngraded(requestedModel, m))
    const detectedModel = mappedEngineIds[0] || responseModel || requestedModel

    // 1. Hard signals — immediate downgraded verdict, never retried.
    if (headerHit?.downgraded) {
      return {
        downgraded: true,
        requestedModel,
        actualModel: headerHit.actualModel,
        reason: headerHit.reason,
        ttftMs,
        reasoningTokens,
      }
    }
    if (downgradedEngine) {
      return {
        downgraded: true,
        requestedModel,
        actualModel: downgradedEngine,
        reason: 'engine_ids_downgrade',
        ttftMs,
        reasoningTokens,
      }
    }
    if (responseModel && isModelDowngraded(requestedModel, responseModel)) {
      return {
        downgraded: true,
        requestedModel,
        actualModel: responseModel,
        reason: 'response_model_mismatch',
        ttftMs,
        reasoningTokens,
      }
    }

    // 2. Unusable completion (no answer) — retryable.
    if (answerText.trim().length === 0) {
      await retryOrThrow(new Error('ChatGPT probe returned empty completion'))
      continue
    }

    // 3. Answer grading via the candy puzzle — wrong answers are final.
    if (hasStandalone21(answerText)) {
      return {
        downgraded: false,
        requestedModel,
        actualModel: detectedModel || requestedModel,
        ttftMs,
        reasoningTokens,
      }
    }
    return {
      downgraded: true,
      requestedModel,
      reason: 'probe_candy_wrong_answer',
      ttftMs,
      reasoningTokens,
    }
  }

  throw lastRetryableError instanceof Error
    ? lastRetryableError
    : new Error('ChatGPT probe failed')
}
