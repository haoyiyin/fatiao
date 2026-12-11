/**
 * `chat.react` — the agent's tapback tool.
 *
 * Registers one host tool (registry id `chat.react`, API name `chat_react`) that
 * lets the model react to a user message, replace its previous reaction, or
 * retract it with an empty string. Delivery/persistence live in
 * `agent/messageReactions.ts`; this file is only the registry adapter so the
 * same tool is visible to both the in-proc seat and the sandboxed worker (the
 * worker allowlist is derived from the shared registry).
 */
import { z } from 'zod'
import type { Observation, ToolDef } from './types'
import { listToolDefs, register } from './registry'
import { getCurrentAgentSessionId } from '../agent/runContext'
import { applyAgentReaction } from '../agent/messageReactions'

export const CHAT_REACTION_TOOL_NAMES = ['chat.react'] as const

export const ChatReactSchema = z.object({
  emoji: z
    .string()
    .max(32)
    .describe(
      'A single emoji to react with (e.g. "👍", "❤️", "😂", "🎉", "🤔"), or empty string "" to retract your reaction.',
    ),
  messageId: z
    .string()
    .min(1)
    .max(256)
    .optional()
    .describe('Optional explicit message id to react to. Omit to react to the latest user message.'),
  messagesBack: z
    .number()
    .int()
    .min(0)
    .max(20)
    .optional()
    .describe(
      'Optional offset from the latest visible user message: 0 = latest (default), 1 = previous user message, 2 = two back, etc.',
    ),
})

const chatReactTool: ToolDef = {
  name: 'chat.react',
  description:
    '对用户消息加表情回应（Tapback），可替换或撤回 / React to a user message with an emoji tapback. Use when a reaction communicates better than text. Pass emoji:"" to retract the reaction you previously placed. Omit messageId to react to the latest user message; use messagesBack to reach an earlier one.',
  schema: ChatReactSchema,
  fn: async (args): Promise<Observation> => {
    const { emoji, messageId, messagesBack } = args as z.infer<typeof ChatReactSchema>
    const sessionId = getCurrentAgentSessionId()
    if (!sessionId) {
      return { ok: false, message: 'No active chat session context' }
    }
    const result = await applyAgentReaction({ sessionId, emoji, messageId, messagesBack })
    return result.ok ? { ok: true, value: result } : { ok: false, message: result.message }
  },
}

/** Idempotent: boot may call this more than once (warmup / tests). */
export function registerChatReactionTools(): void {
  if (listToolDefs().some((d) => d.name === 'chat.react')) return
  register(chatReactTool)
}
