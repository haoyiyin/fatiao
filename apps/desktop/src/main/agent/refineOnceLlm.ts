// refineOnceLlm — one-shot completion for the cross-pack auto-refine seam
// (`refineOnce`, see pluginRuntime.provideHostServices), plus the multi-turn
// `converse` port the #165 proactive judge needs to search the web before it
// decides whether to interrupt the user.
//
// The evolution pack's backend owns the review gate (`reviewAutoRefine`) and the
// refine pass (`refineHarnessOnce`), but a pack backend cannot reach an LLM:
// packs never import host modules, and the memory pack's pi extension may run in
// the sandbox worker where functions cannot cross the JSONL host_call boundary.
// So the host builds the completion here (same current-model resolution a run
// uses) and hands it to the pack service as `args.completeSimple`.
//
// Two ports, one shared model resolution (`resolveRefineModel`):
//   · `makeRefineCompleteSimple()` — the original single-shot shape
//     `(system, userMessages, opts?) => {text, stopReason?, toolCalls?}`. It
//     fuses system + every user message into ONE user turn, so it can support
//     exactly one request/response round trip. refineOnce / completeOnce /
//     ideas-rewrite use it and keep working byte-for-byte.
//   · `makeConverse()` — the multi-turn shape (`#165`): the caller owns the
//     message history (user / assistant-with-toolCalls / toolResult) and pi is
//     given `context.messages` verbatim, so search → read → decide loops are
//     possible. The judge needs this; nothing else does.
import type { AssistantMessage, Context, Tool } from '@earendil-works/pi-ai'
import { toPiMessages, type ConverseMessage, type ConverseModelRef } from './converseMessages'
import { createRunModelRuntime, ensureCustomProvidersRegistered, resolveLegacyRunOverride } from './modelAuth'
import { resolveLlmConfig, resolveLlmDataRoot } from './llmConfig'
import { resolveModel } from './resolveModel'
import { assistantMessageText } from './followUps'

/** 一次工具调用（provider 中立）：名字 + 模型给的（未校验）参数。 */
export interface RefineToolCall {
  /** provider 给的调用 id（多轮 toolResult 要靠它对上），可能缺失。 */
  id?: string
  name: string
  input: unknown
}

/** 第三个可选参数：只有想传工具的调用方（#165 的主动消息裁判）才会给。 */
export interface RefineCompleteOptions {
  tools?: Tool[]
}

/**
 * 单发补全的返回形状。`text` 是原有字段（所有老调用方只读它）；`toolCalls` 是
 * #165 加的：模型走 tool-use 时 `text` 可能是空串，决定全在 `toolCalls` 里。
 */
export interface RefineCompleteResult {
  text: string
  stopReason?: string
  toolCalls?: RefineToolCall[]
}

export type RefineCompleteSimple = (
  systemPrompt: string,
  userMessages: unknown[],
  opts?: RefineCompleteOptions,
) => Promise<RefineCompleteResult>

/**
 * 从 `AssistantMessage.content` 里收集 `type === 'toolCall'` 的块。**永不抛**：
 * 形状不对的块直接跳过（坏参数只会让下游 fail-closed，不会炸在一次裁判里）。
 */
export function collectToolCalls(msg: AssistantMessage | null | undefined): RefineToolCall[] {
  if (msg === null || typeof msg !== 'object') return []
  const content = (msg as { content?: unknown }).content
  if (!Array.isArray(content)) return []
  const out: RefineToolCall[] = []
  for (const block of content) {
    if (block === null || typeof block !== 'object') continue
    const b = block as { type?: unknown; id?: unknown; name?: unknown; arguments?: unknown }
    if (b.type !== 'toolCall' || typeof b.name !== 'string' || b.name === '') continue
    const id = typeof b.id === 'string' && b.id !== '' ? b.id : undefined
    out.push(id === undefined ? { name: b.name, input: b.arguments } : { id, name: b.name, input: b.arguments })
  }
  return out
}

// ── 多轮对话端口（#165 主动消息裁判）──────────────────────────────────────
//
// 为什么必须新增一个端口而不是给 `RefineCompleteSimple` 打补丁：
// 单发端口的实现把 `system + user` 拼成**一条** user 消息再发（见下面
// makeRefineCompleteSimple 的实现），没有 `context.messages`、也没有回填
// toolResult 的地方。裁判要「先联网搜、看结果、再决定查不查 / 发不发」，
// 就必须能带着历史再问一次 —— 那是另一种请求形状，不是一个可选参数能塞下的。
//
// 消息形状与 pi `Message` 的映射在 `converseMessages.ts`（纯函数，单独一门），
// 这里只声明端口。`ConverseMessage` 从那里 re-export，调用方只需要认一处。

/** 一条中立的多轮消息（user / assistant(含 toolCalls) / toolResult）。 */
export type { ConverseMessage } from './converseMessages'

/** 多轮调用的一次往返结果：模型说的话 + 它要调的工具。 */
export type ConverseResult = {
  text: string
  toolCalls: Array<{ id?: string; name: string; input: unknown }>
  stopReason?: string
}

/** 一次「带历史」的模型往返：发全部消息 + 工具定义，返回文本与 toolCalls。 */
export type Converse = (args: {
  systemPrompt: string
  messages: ConverseMessage[]
  tools?: Tool[]
}) => Promise<ConverseResult>

/**
 * 只给「由某个 Bot 发起的一次性调用」用的模型钉子（#275：新建 Bot 的问候语要用
 * 这只 Bot 自己的 `defaultModel`）。不传 ⇒ 完全走原来的 `getMainSettings()` 路径。
 */
export type RefineModelOverride = { providerId: string; modelId: string }

/**
 * 解析「当前这次调用用哪个 runtime/model」——`makeRefineCompleteSimple` 与
 * `makeConverse` 共用这一份（**不要复制第二份**：模型的优先级规则改一次就得改两处，
 * 第二份迟早漂移）。解析失败 / 没配模型 / 没凭据 ⇒ null（**永不抛**）。
 */
async function resolveRefineModel(modelOverride?: RefineModelOverride | null, botId?: string): Promise<{
  runtime: Awaited<ReturnType<typeof createRunModelRuntime>>
  model: ReturnType<typeof resolveModel>
} | null> {
  try {
    let override: { providerId: string; modelId: string } | undefined
    const pinned =
      modelOverride && typeof modelOverride.providerId === 'string' && modelOverride.providerId.trim()
        && typeof modelOverride.modelId === 'string' && modelOverride.modelId.trim()
        ? { providerId: modelOverride.providerId.trim(), modelId: modelOverride.modelId.trim() }
        : undefined
    if (pinned) {
      override = pinned
    } else {
      const dr = resolveLlmDataRoot()
      const bid = typeof botId === 'string' && botId.trim() ? botId.trim() : undefined
      if (bid) {
        try {
          const { getBot } = await import('../bots/store')
          const bot = getBot(dr, bid)
          if (bot?.defaultModel?.providerId && bot?.defaultModel?.modelId) {
            override = { providerId: bot.defaultModel.providerId, modelId: bot.defaultModel.modelId }
          }
        } catch {
          /* bot store unavailable — fall through to settings/env */
        }
      }
      if (!override) {
        try {
          const { getMainSettings } = await import('../settings/store')
          const s = getMainSettings()
          if (s.lastModel?.providerId && s.lastModel?.modelId) override = s.lastModel
          else if (s.llmProvider && s.llmModel) override = { providerId: s.llmProvider, modelId: s.llmModel }
        } catch {
          /* settings not ready — fall through to env/config resolution */
        }
      }
    }

    const dataRoot = resolveLlmDataRoot()
    const normalizedBotId = typeof botId === 'string' && botId.trim() ? botId.trim() : undefined
    const llm = resolveLlmConfig({ dataRoot, override, botId: normalizedBotId })
    if (!llm.provider || !llm.model) return null

    const runtime = await createRunModelRuntime(dataRoot)
    // childSession parity: register plugin_* providers against THIS data root too.
    await ensureCustomProvidersRegistered(runtime, dataRoot)
    if (llm.apiKey) {
      await runtime.setRuntimeApiKey(llm.provider, llm.apiKey)
    } else if (!runtime.hasConfiguredAuth(llm.provider)) {
      const legacyKey = resolveLegacyRunOverride(dataRoot, llm.provider)
      if (legacyKey) await runtime.setRuntimeApiKey(llm.provider, legacyKey)
    }
    if (!runtime.hasConfiguredAuth(llm.provider)) return null

    const model = resolveModel(runtime, llm.provider, llm.model)
    return { runtime, model }
  } catch (err) {
    console.warn('[refineOnce] llm unavailable:', err instanceof Error ? err.message : String(err))
    return null
  }
}

/** Resolves null (never throws) when no model is configured/reachable. */
export async function makeRefineCompleteSimple(
  modelOverride?: RefineModelOverride | null,
  botId?: string,
): Promise<RefineCompleteSimple | null> {
  const resolved = await resolveRefineModel(modelOverride, botId)
  if (!resolved) return null
  const { runtime, model } = resolved
  return async (systemPrompt, userMessages, opts) => {
    const body = userMessages
      .map((m) => (typeof m === 'string' ? m : JSON.stringify(m)))
      .join('\n')
    // `tools` 只在调用方给了才放进 context：老调用方的请求字节完全不变。
    const tools = opts?.tools && opts.tools.length > 0 ? { tools: opts.tools } : {}
    const msg: AssistantMessage = await runtime.completeSimple(
      model,
      { messages: [{ role: 'user', content: `${systemPrompt}\n\n${body}`, timestamp: Date.now() }], ...tools },
      // No temperature: several providers reject it outright (see followUps).
      // Tool use needs room for the JSON arguments on top of any text.
      { maxTokens: tools.tools ? 4096 : 2048 },
    )
    return {
      text: assistantMessageText(msg),
      stopReason: msg.stopReason,
      toolCalls: collectToolCalls(msg),
    }
  }
}

/**
 * 多轮端口（#165）：**真的把历史传下去**（`context.messages`），不是拼成一条。
 *
 * 与单发端口的两个有意差异：
 *   · system prompt 走 pi 的 `context.systemPrompt`（而不是塞进第一条 user 文本），
 *     这样多轮里每一轮都还是「system + 完整对话」，不会因为轮次增加而丢规则；
 *   · 带工具时 `maxTokens` 抬到 4096（lane E 的做法，给 tool-call 的 JSON 参数留位置）。
 *
 * **永不抛**：解析不到模型 ⇒ `null`；单次往返失败 ⇒
 * `{ text: '', toolCalls: [], stopReason: 'error' }`（调用方据此 fail-closed）。
 */
export async function makeConverse(): Promise<Converse | null> {
  const resolved = await resolveRefineModel()
  if (!resolved) return null
  const { runtime, model } = resolved
  return async ({ systemPrompt, messages, tools }) => {
    try {
      // 消息历史真的往下传（不是拼成一条）：pi 的每个 provider 都会把
      // assistant(toolCall) + toolResult 配对翻成它自己的 tool 协议。
      const modelRef: ConverseModelRef = { api: model.api, provider: model.provider, id: model.id }
      const context: Context = {
        systemPrompt: typeof systemPrompt === 'string' ? systemPrompt : '',
        messages: toPiMessages(messages, modelRef, Date.now()),
      }
      if (tools && tools.length > 0) context.tools = tools
      const msg: AssistantMessage = await runtime.completeSimple(model, context, {
        maxTokens: tools && tools.length > 0 ? 4096 : 2048,
      })
      return {
        text: assistantMessageText(msg),
        toolCalls: collectToolCalls(msg).map((call) =>
          call.id === undefined ? { name: call.name, input: call.input } : { id: call.id, name: call.name, input: call.input },
        ),
        stopReason: msg.stopReason,
      }
    } catch (err) {
      // 单次往返失败不是「程序错误」，是裁判必须 fail-closed 的常态（网络/额度/模型）。
      console.warn('[refineOnce] converse failed:', err instanceof Error ? err.message : String(err))
      return { text: '', toolCalls: [], stopReason: 'error' }
    }
  }
}
