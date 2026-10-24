/**
 * converseMessages.ts — 把 #165 的**中立多轮消息**翻成 pi-ai 的 `Message`。
 *
 * 为什么单独一个文件：这段映射是「多轮真的传下去了」与「provider 看得懂」之间唯一的
 * 接缝，错一个字段名（`toolCallId` vs `tool_call_id`、`arguments` vs `input`）就是
 * 「模型收到了一条它不认识的 toolResult」，线上表现是它开始重复调同一个工具直到撞
 * 护栏 —— 最难从日志里看出来的那种坏。所以把它抽成**只依赖类型**的纯函数，
 * `converseMessages.selfcheck.mjs` 用 plain node 把每个字段打一遍（§0 规则 5：
 * 不 import 模型运行时、不 import electron）。
 *
 * 形状依据 `node_modules/@earendil-works/pi-ai/dist/types.d.ts`：
 *   · `UserMessage`        `{ role:'user', content: string, timestamp }`
 *   · `AssistantMessage`   `{ role:'assistant', content:(Text|Thinking|ToolCall)[], api, provider,
 *                             model, usage, stopReason, timestamp }`
 *   · `ToolResultMessage`  `{ role:'toolResult', toolCallId, toolName,
 *                             content:(TextContent|ImageContent)[], isError, timestamp }`
 */
import type { AssistantMessage, Message, TextContent, ToolCall } from '@earendil-works/pi-ai'

/** 裁判/多轮调用方自己维护的一条消息（provider 中立）。 */
export type ConverseMessage =
  | { role: 'user'; content: string }
  | {
      role: 'assistant'
      content: string
      toolCalls?: Array<{ id?: string; name: string; input: unknown }>
    }
  | {
      role: 'toolResult'
      toolCallId?: string
      toolName: string
      content: string
      isError?: boolean
    }

/** 这条历史轮次属于哪个模型（pi 的 AssistantMessage 要求 api/provider/model）。 */
export type ConverseModelRef = { api: string; provider: string; id: string }

/** 零用量：历史轮次不是真的一次推理，usage 只需要形状合法。 */
const ZERO_USAGE: AssistantMessage['usage'] = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
}

function textBlock(text: string): TextContent {
  return { type: 'text', text }
}

/** 一条中立消息 → 一条 pi `Message`。**永不抛**，坏形状降级成空文本/空参数。 */
export function toPiMessage(message: ConverseMessage, model: ConverseModelRef, now: number): Message {
  if (message.role === 'user') {
    return { role: 'user', content: typeof message.content === 'string' ? message.content : '', timestamp: now }
  }

  if (message.role === 'assistant') {
    const content: Array<TextContent | ToolCall> = []
    if (typeof message.content === 'string' && message.content !== '') content.push(textBlock(message.content))
    for (const call of message.toolCalls ?? []) {
      if (!call || typeof call.name !== 'string' || call.name === '') continue
      content.push({
        type: 'toolCall',
        id: typeof call.id === 'string' ? call.id : '',
        name: call.name,
        // pi 的 ToolCall.arguments 是对象；模型偶尔给字符串参数，降级成空对象而不是抛。
        arguments:
          call.input !== null && typeof call.input === 'object' && !Array.isArray(call.input)
            ? (call.input as Record<string, unknown>)
            : {},
      })
    }
    return {
      role: 'assistant',
      content,
      api: model.api as AssistantMessage['api'],
      provider: model.provider as AssistantMessage['provider'],
      model: model.id,
      usage: ZERO_USAGE,
      // 带工具调用的一轮在 provider 眼里就是 toolUse；否则是正常 stop。
      stopReason: (message.toolCalls?.length ?? 0) > 0 ? 'toolUse' : 'stop',
      timestamp: now,
    }
  }

  return {
    role: 'toolResult',
    toolCallId: typeof message.toolCallId === 'string' ? message.toolCallId : '',
    toolName: typeof message.toolName === 'string' ? message.toolName : '',
    content: [textBlock(typeof message.content === 'string' ? message.content : '')],
    isError: message.isError === true,
    timestamp: now,
  }
}

/** 整段历史 → pi `Message[]`。**永不抛**（非数组 = 空历史）。 */
export function toPiMessages(
  messages: readonly ConverseMessage[] | null | undefined,
  model: ConverseModelRef,
  now: number,
): Message[] {
  if (!Array.isArray(messages)) return []
  const out: Message[] = []
  for (const message of messages) {
    if (message === null || typeof message !== 'object') continue
    out.push(toPiMessage(message, model, now))
  }
  return out
}
