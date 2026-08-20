/**
 * Host-side memoryLearn hooks for the parent RPC run loop.
 * Child RPC never learns. Soft-fail everywhere (same as piSession).
 */
import { getMainSettings } from '../../settings/store'
import { resolveLlmConfig, resolveLlmDataRoot } from '../llmConfig'
import { getModelAuthRuntime } from '../modelAuth'
import { resolveModel } from '../resolveModel'
import {
  onAssistantTurnEnd,
  onUserMessage,
  resetMemoryLearn,
  runEndLearn,
  type MemoryLearnDeps,
} from '../memory/memoryLearn'

export type RpcMemoryLearnHandle = {
  onFrame: (frame: unknown) => void
  beforePrompt: () => void
  finish: () => Promise<void>
}

function assistantMessageText(msg: {
  content?: Array<{ type?: string; text?: string }>
}): string {
  if (!msg?.content || !Array.isArray(msg.content)) return ''
  return msg.content
    .filter((c): c is { type: 'text'; text: string } => !!c && c.type === 'text' && typeof c.text === 'string')
    .map((c) => c.text)
    .join('')
}

export function createRpcMemoryLearn(opts: {
  sessionId: string
  goal: string
  signal: AbortSignal
}): RpcMemoryLearnHandle | null {
  if (getMainSettings().agentMemory === false) return null

  const dataRoot = resolveLlmDataRoot()
  const learnAbort = new AbortController()
  const onAbort = (): void => learnAbort.abort()
  opts.signal.addEventListener('abort', onAbort, { once: true })

  let assistantTextAccum = ''
  let learnDone = false
  let deps: MemoryLearnDeps | null = null

  function ensureDeps(): MemoryLearnDeps {
    if (deps) return deps
    deps = {
      sessionId: opts.sessionId,
      dataRoot,
      signal: learnAbort.signal,
      completeSimple: async (prompt: string) => {
        try {
          const llm = resolveLlmConfig({ dataRoot })
          const rt = await getModelAuthRuntime()
          const model = resolveModel(rt, llm.provider, llm.model)
          const msg = await rt.completeSimple(
            model,
            { messages: [{ role: 'user' as const, content: prompt, timestamp: Date.now() }] },
            { signal: learnAbort.signal, maxTokens: 1024, temperature: 0.2 },
          )
          return assistantMessageText(msg)
        } catch {
          return ''
        }
      },
    }
    return deps
  }

  return {
    beforePrompt() {
      resetMemoryLearn(opts.sessionId)
      onUserMessage(opts.sessionId, opts.goal)
    },
    onFrame(frame: unknown) {
      const f = frame as {
        type?: unknown
        assistantMessageEvent?: { type?: string; delta?: string }
        message?: { role?: string }
      } | null
      if (!f || typeof f !== 'object') return
      if (f.type === 'message_update') {
        const ame = f.assistantMessageEvent
        if (ame?.type === 'text_delta' && typeof ame.delta === 'string' && ame.delta) {
          assistantTextAccum += ame.delta
        }
        return
      }
      if (f.type === 'message_end' && f.message?.role === 'assistant' && assistantTextAccum) {
        onAssistantTurnEnd(ensureDeps(), assistantTextAccum)
      }
    },
    async finish() {
      if (learnDone) return
      learnDone = true
      try {
        await runEndLearn(ensureDeps(), `${opts.goal}\n${assistantTextAccum}`)
      } catch {
        // soft-fail
      } finally {
        opts.signal.removeEventListener('abort', onAbort)
        learnAbort.abort()
      }
    },
  }
}
