/**
 * Follow-up suggestions — aligned with open-webui:
 * - Prompt ≈ DEFAULT_FOLLOW_UP_GENERATION_PROMPT_TEMPLATE
 * - Model JSON only: { "follow_ups": string[] }
 * - No code-side POV filter, no static fallback (empty on fail)
 * - Fire-and-forget after agent done via ModelRuntime.completeSimple
 */
import type { Model } from '@earendil-works/pi-ai/compat'
import type { AssistantMessage, Context } from '@earendil-works/pi-ai'
import type { AgentEvent } from './types'
import { createRunModelRuntime, resolveLegacyRunOverride } from './modelAuth'
import { resolveModel } from './resolveModel'
import { resolveLlmConfig, resolveLlmDataRoot } from './llmConfig'
import { appendDiag } from './agentDiag'

function cap(s: string, max: number): string {
  return s.length <= max ? s : s.slice(0, max) + '…'
}

/**
 * open-webui DEFAULT_FOLLOW_UP_GENERATION_PROMPT_TEMPLATE (config.py),
 * with {{MESSAGES}} / {{prompt}} filled from this turn.
 */
export function buildFollowUpPrompt(goal: string, assistantText: string): string {
  const user = cap(goal.trim() || '(empty)', 2000)
  const assistant = cap(assistantText.trim() || '(empty)', 4000)
  const chatHistory = [
    `USER: """${user}"""`,
    `ASSISTANT: """${assistant}"""`,
  ].join('\n')

  return [
    '### Task:',
    "Suggest 3-5 relevant follow-up questions or prompts that the user might naturally ask next in this conversation as a **user**, based on the chat history, to help continue or deepen the discussion.",
    '### Guidelines:',
    "- Write all follow-up questions from the user's point of view, directed to the assistant.",
    '- Make questions concise, clear, and directly related to the discussed topic(s).',
    '- Only suggest follow-ups that make sense given the chat content and do not repeat what was already covered.',
    '- If the conversation is very short or not specific, suggest more general (but relevant) follow-ups the user might ask.',
    "- Use the conversation's primary language; default to English if multilingual.",
    '- Response must be a JSON object with a "follow_ups" key containing an array of strings, no extra text or formatting.',
    '### Output:',
    'JSON format: { "follow_ups": ["Question 1?", "Question 2?", "Question 3?"] }',
    '### Chat History:',
    '<chat_history>',
    chatHistory,
    '</chat_history>',
  ].join('\n')
}

/** open-webui style: parse JSON follow_ups only — no POV heuristics. */
export function parseFollowUpList(raw: string): string[] {
  let text = (raw || '').trim()
  if (!text) return []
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
    const parsed = JSON.parse(text) as { follow_ups?: unknown }
    if (!Array.isArray(parsed?.follow_ups)) return []
    return parsed.follow_ups
      .filter((q): q is string => typeof q === 'string' && q.trim().length > 0)
      .map((q) => q.trim())
      .slice(0, 5)
  } catch {
    return []
  }
}

export function assistantMessageText(msg: {
  content?: Array<{ type?: string; text?: string }>
}): string {
  if (!msg?.content || !Array.isArray(msg.content)) return ''
  return msg.content
    .filter((c): c is { type: 'text'; text: string } => !!c && c.type === 'text' && typeof c.text === 'string')
    .map((c) => c.text)
    .join('')
}

export type FollowUpComplete = (
  model: Model<any>,
  context: Context,
  options?: { signal?: AbortSignal; maxTokens?: number; temperature?: number },
) => Promise<AssistantMessage>

export async function generateFollowUps(opts: {
  model: Model<any>
  complete: FollowUpComplete
  goal: string
  assistantText: string
  signal?: AbortSignal
}): Promise<string[]> {
  const detailed = await generateFollowUpsDetailed(opts)
  return detailed.list
}

export async function generateFollowUpsDetailed(opts: {
  model: Model<any>
  complete: FollowUpComplete
  goal: string
  assistantText: string
  signal?: AbortSignal
}): Promise<{
  list: string[]
  rawPreview: string
  stopReason?: string
  errorMessage?: string
}> {
  const { model, complete, goal, assistantText, signal } = opts
  try {
    if (signal?.aborted) return { list: [], rawPreview: '', stopReason: 'aborted' }

    const content = buildFollowUpPrompt(goal, assistantText)
    const msg = await complete(
      model,
      {
        messages: [{ role: 'user', content, timestamp: Date.now() }],
      },
      {
        signal,
        // Enough for 3–5 short JSON strings (open-webui has no hard cap here; keep modest).
        maxTokens: 512,
        // No temperature: several providers (openai-codex / custom routers) reject
        // the temperature param outright — omitting it is portable across all of them.
      },
    )

    if (msg.stopReason === 'error' || msg.stopReason === 'aborted') {
      return {
        list: [],
        rawPreview: '',
        stopReason: msg.stopReason,
        errorMessage: msg.errorMessage?.slice(0, 120),
      }
    }

    const raw = assistantMessageText(msg)
    return {
      list: parseFollowUpList(raw),
      rawPreview: raw.replace(/\s+/g, ' ').slice(0, 240),
      stopReason: msg.stopReason,
    }
  } catch (err) {
    return {
      list: [],
      rawPreview: '',
      stopReason: 'throw',
      errorMessage: err instanceof Error ? err.name : 'unknown',
    }
  }
}

export function assistantTextFromEvents(events: AgentEvent[]): string {
  let out = ''
  for (const e of events) {
    if (e.kind === 'assistant_text' && typeof e.text === 'string') out += e.text
  }
  return out
}

/**
 * Host fire-and-forget after pi done (inproc or sandbox).
 * Fail-open: no list → no event (same as open-webui empty).
 */
export function scheduleHostFollowUps(opts: {
  sessionId: string
  runId: string
  goal: string
  events: AgentEvent[]
  signal: AbortSignal
  modelOverride?: { providerId: string; modelId: string }
  emit: (event: AgentEvent) => void
}): void {
  const { sessionId, runId, goal, events, signal, modelOverride, emit } = opts
  const dataRoot = resolveLlmDataRoot()
  if (signal.aborted) {
    appendDiag(dataRoot, {
      phase: 'follow_ups',
      sessionId,
      runId,
      skip: 'aborted_before_start',
      ts: Date.now(),
    })
    return
  }
  const assistantText = assistantTextFromEvents(events).trim()
  if (!assistantText) {
    appendDiag(dataRoot, {
      phase: 'follow_ups',
      sessionId,
      runId,
      skip: 'no_assistant_text',
      ts: Date.now(),
    })
    return
  }

  void (async () => {
    const t0 = Date.now()
    try {
      if (signal.aborted) {
        appendDiag(dataRoot, {
          phase: 'follow_ups',
          sessionId,
          runId,
          skip: 'aborted',
          ts: Date.now(),
        })
        return
      }
      let override = modelOverride
      if (!override?.providerId || !override?.modelId) {
        try {
          const { getMainSettings } = await import('../settings/store')
          const s = getMainSettings()
          if (s.llmProvider && s.llmModel) {
            override = { providerId: s.llmProvider, modelId: s.llmModel }
          }
        } catch {
          /* settings not ready */
        }
      }
      if (!override?.providerId || !override?.modelId) {
        appendDiag(dataRoot, {
          phase: 'follow_ups',
          sessionId,
          runId,
          skip: 'no_model',
          ts: Date.now(),
        })
        return
      }
      const llm = resolveLlmConfig({
        override: { providerId: override.providerId, modelId: override.modelId },
      })
      const modelRuntime = await createRunModelRuntime(resolveLlmDataRoot())
      if (llm.apiKey) {
        await modelRuntime.setRuntimeApiKey(llm.provider, llm.apiKey)
      } else if (!modelRuntime.hasConfiguredAuth(llm.provider)) {
        const legacyKey = resolveLegacyRunOverride(dataRoot, llm.provider)
        if (legacyKey) await modelRuntime.setRuntimeApiKey(llm.provider, legacyKey)
      }
      if (!modelRuntime.hasConfiguredAuth(llm.provider)) {
        appendDiag(dataRoot, {
          phase: 'follow_ups',
          sessionId,
          runId,
          skip: 'no_auth',
          provider: llm.provider,
          ts: Date.now(),
        })
        return
      }
      const model = resolveModel(modelRuntime, llm.provider, llm.model)
      const detailed = await generateFollowUpsDetailed({
        model,
        complete: (m, ctx, opt) => modelRuntime.completeSimple(m, ctx, opt),
        goal,
        assistantText,
        signal,
      })
      if (signal.aborted) {
        appendDiag(dataRoot, {
          phase: 'follow_ups',
          sessionId,
          runId,
          skip: 'aborted_after_gen',
          durationMs: Date.now() - t0,
          ts: Date.now(),
        })
        return
      }
      if (!detailed.list.length) {
        appendDiag(dataRoot, {
          phase: 'follow_ups',
          sessionId,
          runId,
          skip: 'empty_list',
          stopReason: detailed.stopReason,
          errorMessage: detailed.errorMessage,
          rawPreview: detailed.rawPreview,
          durationMs: Date.now() - t0,
          ts: Date.now(),
        })
        return
      }
      emit({ sessionId, runId, kind: 'follow_ups', options: detailed.list, ts: Date.now() })
      appendDiag(dataRoot, {
        phase: 'follow_ups',
        sessionId,
        runId,
        ok: true,
        count: detailed.list.length,
        stopReason: detailed.stopReason,
        durationMs: Date.now() - t0,
        ts: Date.now(),
      })
    } catch (err) {
      appendDiag(dataRoot, {
        phase: 'follow_ups',
        sessionId,
        runId,
        skip: 'error',
        err: err instanceof Error ? err.name : 'unknown',
        durationMs: Date.now() - t0,
        ts: Date.now(),
      })
    }
  })()
}
