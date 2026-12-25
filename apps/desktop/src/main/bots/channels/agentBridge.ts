// bots/channels/agentBridge.ts — the host-side bridge between the agent loop
// and the five IM channel adapters.
//
// The channel runtimes live in the main process and own the outbound
// transports. The agent loop (inproc or sandboxed worker) only emits generic
// AgentEvents. This module:
//   * resolves the channel runtime owning a session context;
//   * feeds the adapter's PORT B hooks (beforeAgentStart / messageEnd /
//     toolStart / toolEnd / toolResult / agentSettled) in strict run order;
//   * exposes that channel's prompt appendix (+ pending onboarding guidance)
//     so both agent seats can append it to the system prompt;
//   * registers the host `channel.send_file` tool that routes a file to the
//     active channel's `tools['send-file']` for the current session.
//
// Secrets never cross this boundary: hooks run in the host process (or in the
// sandboxed worker's hook lookalike only when the pack itself runs there), and
// the worker only receives the public prompt appendix string.

import { isAbsolute, resolve } from 'node:path'

import { z } from 'zod'
import type { AgentEvent } from '../../agent/types'
import { getCurrentAgentSessionId } from '../../agent/runContext'
import { getTool, register } from '../../tools/registry'
import { resolveSessionCwd } from '../../session/store'
import { isMainChatId } from '../../session/paths'
import {
  channelOnboardingState,
  currentManager,
  type ChannelRuntimeLike,
} from './manager'
import {
  buildChannelApprovalButtons,
  clearChannelApproval,
  clearSessionChannelApprovals,
  formatChannelApprovalMarkdown,
  formatChannelApprovalPrompt,
  formatChannelApprovalResolved,
  registerChannelApproval,
  resolveApprovalLocale,
  takeChannelApprovalMessageMeta,
} from './approvalBridge'

interface ChannelHooks {
  beforeAgentStart?: (hookCtx: unknown) => unknown
  messageEnd?: (hookCtx: unknown) => unknown
  toolStart?: (hookCtx: unknown) => unknown
  toolEnd?: (hookCtx: unknown) => unknown
  toolResult?: (hookCtx: unknown) => unknown
  agentSettled?: (hookCtx: unknown) => unknown
  approvalPrompt?: (hookCtx: unknown) => unknown
  approvalResolved?: (hookCtx: unknown) => unknown
}

interface ChannelRuntimeWithHooks extends ChannelRuntimeLike {
  hooks?: ChannelHooks
  tools?: Record<string, (args: unknown, ctx?: { sessionId?: string }) => unknown>
}

export interface ChannelRunObserver {
  active: boolean
  channel: string
  promptAppendix: string
  onBeforeStart: () => Promise<void>
  onEvent: (event: AgentEvent) => void
  onSettled: () => Promise<void>
}

interface OnboardingGuidanceView {
  locale?: string
  question?: string
  resolution?: string[]
}

function onboardingGuidance(view: OnboardingGuidanceView): string {
  const lines: string[] = []
  const en = String(view.locale ?? '').trim().toLowerCase().startsWith('en')
  const question = typeof view.question === 'string' ? view.question.trim() : ''
  if (question) {
    lines.push(
      en
        ? 'Onboarding for this bot is pending. Ask this ONE question in your reply, then wait for the user:'
        : '这个 Bot 的新手引导还没完成。请在回复里只问下面这一个问题，然后等用户回答：',
    )
    lines.push(question)
  }
  const resolution = Array.isArray(view.resolution)
    ? view.resolution.filter((line): line is string => typeof line === 'string' && line.trim() !== '')
    : []
  if (resolution.length > 0) {
    lines.push(en ? 'When the user answers, apply the matching instruction:' : '用户回答后按对应说明处理：')
    lines.push(...resolution)
  }
  return lines.join('\n')
}

// ── Run-scoped active channel context ───────────────────────────────────────
//
// Channel conversations now share the Bot's main chat (`main` / `main_<botId>`)
// with the desktop UI. A persisted channel record in `sessions.json` for that
// id must NEVER activate channel hooks / prompt appendix / send_file for a
// desktop run. The context is therefore scoped to the live channel run through
// this in-memory map, while legacy non-main sessions keep their persisted
// fallback.
const activeChannelContexts = new Map<
  string,
  { token: symbol; ctx: Record<string, unknown> }
>()

export function beginActiveChannelContext(
  sessionId: string,
  ctx: Record<string, unknown>,
): symbol {
  const token = Symbol('activeChannelContext')
  activeChannelContexts.set(sessionId, { token, ctx })
  return token
}

export function endActiveChannelContext(sessionId: string, token: symbol): void {
  const active = activeChannelContexts.get(sessionId)
  if (active && active.token === token) activeChannelContexts.delete(sessionId)
}

function resolveSessionContext(
  sessionId: string,
  explicitContext?: Record<string, unknown> | null,
): Record<string, unknown> | null {
  if (explicitContext && typeof explicitContext === 'object') return explicitContext
  const active = activeChannelContexts.get(sessionId)
  if (active) return active.ctx
  // Shared Bot main chat: desktop runs must never inherit a persisted channel
  // record left behind by an earlier channel conversation.
  if (isMainChatId(sessionId)) return null
  try {
    const mgr = currentManager()
    const ctx = mgr?.deps?.sessionContext?.(sessionId)
    return ctx && typeof ctx === 'object' ? (ctx as Record<string, unknown>) : null
  } catch {
    return null
  }
}

/**
 * The channel system-prompt appendix for one session, or '' for a non-channel
 * session / an uninitialised manager. Pending onboarding guidance is appended
 * while the bot is mid-onboarding. Fail-soft: never throws.
 */
export function channelPromptAppendixForSession(
  sessionId: string,
  botId?: string,
  explicitContext?: Record<string, unknown>,
): string {
  try {
    const mgr = currentManager()
    if (!mgr) return ''
    const sessionCtx = resolveSessionContext(sessionId, explicitContext)
    if (!sessionCtx) return ''
    const ctx = sessionCtx
    const channel = typeof ctx.channel === 'string' ? ctx.channel : ''
    const mod = channel ? mgr.modules?.get(channel) : undefined
    const parts: string[] = []
    if (typeof mod?.promptAppendix === 'string' && mod.promptAppendix.trim() !== '') {
      parts.push(mod.promptAppendix)
    }
    const resolvedBotId = String(botId || ctx.agentId || '').trim()
    if (resolvedBotId) {
      try {
        const view = channelOnboardingState(resolvedBotId)
        if (view && view.pending === true) {
          const guidance = onboardingGuidance(view)
          if (guidance) parts.push(guidance)
        }
      } catch {
        /* onboarding state unavailable — keep the channel appendix */
      }
    }
    return parts.join('\n\n')
  } catch {
    return ''
  }
}

function noOpObserver(): ChannelRunObserver {
  return {
    active: false,
    channel: '',
    promptAppendix: '',
    onBeforeStart: async () => {},
    onEvent: () => {},
    onSettled: async () => {},
  }
}

/**
 * Create a per-run observer bound to one session. A non-channel session, an
 * uninitialised manager or a runtime without hooks yields an inert observer.
 */
export function createChannelRunObserver(opts: {
  sessionId: string
  botId?: string
  cwd?: string
  channelContext?: Record<string, unknown>
}): ChannelRunObserver {
  try {
    const mgr = currentManager()
    if (!mgr) return noOpObserver()
    const sessionCtxRaw = resolveSessionContext(opts.sessionId, opts.channelContext)
    if (!sessionCtxRaw || typeof sessionCtxRaw !== 'object') return noOpObserver()
    const sessionCtx = sessionCtxRaw as Record<string, unknown>
    const channel = typeof sessionCtx.channel === 'string' ? sessionCtx.channel : ''
    if (!channel) return noOpObserver()
    const runtime = mgr.runtimes?.get(channel) as ChannelRuntimeWithHooks | undefined
    const hooks = runtime?.hooks
    if (!runtime || !hooks || typeof hooks !== 'object') return noOpObserver()

    const agentId = String(sessionCtx.agentId || opts.botId || '').trim()
    let agent: unknown = null
    try {
      const getBot = (mgr.deps as { getBot?: (id: string) => unknown } | undefined)?.getBot
      if (agentId && typeof getBot === 'function') agent = getBot(agentId) ?? null
    } catch {
      agent = null
    }
    if (agent === null && agentId) agent = { id: agentId }

    const progressLevel = (): unknown => {
      try {
        const fn = (mgr.deps as { progressLevelFor?: (a: unknown) => unknown } | undefined)?.progressLevelFor
        return typeof fn === 'function' ? fn(agent) : undefined
      } catch {
        return undefined
      }
    }

    const makeHookCtx = (event?: Record<string, unknown>): Record<string, unknown> => ({
      session: { ...sessionCtx, sessionId: opts.sessionId },
      agent,
      progress: progressLevel(),
      api: { cwd: opts.cwd || '', sessionId: opts.sessionId, seat: 'host' },
      ...(event !== undefined ? { event } : {}),
    })

    // Every async hook runs on this serialized chain so ordering is strict and
    // agentSettled always follows every pending message/tool hook.
    let hookChain: Promise<void> = Promise.resolve()
    const enqueue = (fn: () => unknown): Promise<void> => {
      const next = hookChain.then(async () => {
        try {
          await fn()
        } catch (error) {
          try {
            console.warn(
              `[channels] hook failed: ${error instanceof Error ? error.message : String(error)}`,
            )
          } catch {
            /* logging must never break the run */
          }
        }
      })
      hookChain = next
      return next
    }

    const channelAppendix = channelPromptAppendixForSession(
      opts.sessionId,
      opts.botId,
      opts.channelContext,
    )
    let turnText = ''
    let settled: Promise<void> | null = null
    // Original tool args keyed by toolCallId. `tool_end` may omit `call.args`,
    // and `artifact.import` auto-send needs the exact args the model passed.
    const toolArgsById = new Map<string, unknown>()

    const onBeforeStart = (): Promise<void> =>
      enqueue(() => hooks.beforeAgentStart?.(makeHookCtx()))

    const onEvent = (event: AgentEvent): void => {
      if (!event || typeof event !== 'object') return
      if (event.kind === 'assistant_text') {
        const text = typeof event.text === 'string' ? event.text : ''
        if (text) turnText += text
        return
      }
      if (event.kind === 'retry_reset') {
        turnText = ''
        return
      }
      if (event.kind === 'approval_request' && event.approvalRequest) {
        const request = event.approvalRequest
        const sessionId = String(event.sessionId || opts.sessionId || '')
        if (sessionId && request.requestId) {
          registerChannelApproval({
            sessionId,
            channel,
            botId: String(sessionCtx.botId || ''),
            peerKey: String(sessionCtx.peerKey || ''),
            request,
          })
        }
        const locale = resolveApprovalLocale()
        const buttons = buildChannelApprovalButtons(request, locale)
        const text = formatChannelApprovalPrompt(request, locale)
        const interactiveText = formatChannelApprovalPrompt(request, locale, {
          interactiveButtons: true,
        })
        const markdownText = formatChannelApprovalMarkdown(request, locale)
        enqueue(() =>
          hooks.approvalPrompt?.(
            makeHookCtx({ request, text, interactiveText, markdownText, buttons, locale }),
          ),
        )
        return
      }
      if (event.kind === 'approval_resolved' && event.approvalResolved) {
        const resolved = event.approvalResolved
        const prev = clearChannelApproval(resolved.requestId)
        if (!prev) return
        if (!prev.answeredFromChannel) {
          enqueue(() => {
            const meta = takeChannelApprovalMessageMeta(resolved.requestId) ?? prev.meta
            const text = formatChannelApprovalResolved(resolved.outcome)
            if (text || meta) {
              return hooks.approvalResolved?.(
                makeHookCtx({
                  resolved,
                  text,
                  answeredFromChannel: false,
                  meta,
                }),
              )
            }
          })
        } else if (!prev.answeredViaAction) {
          enqueue(() => {
            const meta = takeChannelApprovalMessageMeta(resolved.requestId) ?? prev.meta
            if (meta) {
              return hooks.approvalResolved?.(
                makeHookCtx({
                  resolved,
                  text: '',
                  answeredFromChannel: true,
                  meta,
                }),
              )
            }
          })
        }
        return
      }
      if (event.kind === 'tool_start') {
        const call = event.call as
          | { toolCallId?: string; name?: string; args?: unknown }
          | undefined
        const name = typeof call?.name === 'string' ? call.name : ''
        const args = call?.args ?? {}
        const callId = typeof call?.toolCallId === 'string' && call.toolCallId ? call.toolCallId : ''
        if (callId && call?.args !== undefined) toolArgsById.set(callId, call.args)
        const id = callId || 'tc'
        const pending = turnText
        if (pending.trim()) {
          turnText = ''
          const message = {
            role: 'assistant',
            content: [
              { type: 'text', text: pending },
              { type: 'toolCall', id, name, arguments: args },
            ],
          }
          enqueue(() => hooks.messageEnd?.(makeHookCtx({ message })))
        }
        enqueue(() => hooks.toolStart?.(makeHookCtx({ toolName: name, args })))
        return
      }
      if (event.kind === 'tool_end') {
        const call = event.call as
          | { toolCallId?: string; name?: string; args?: unknown }
          | undefined
        const name = typeof call?.name === 'string' ? call.name : ''
        const isError = !event.ok
        const rawResult = (event as { result?: unknown }).result
        const messageText = typeof event.message === 'string' ? event.message : ''
        const callId = typeof call?.toolCallId === 'string' && call.toolCallId ? call.toolCallId : ''
        const callInput =
          callId && toolArgsById.has(callId) ? toolArgsById.get(callId) : call?.args
        if (callId) toolArgsById.delete(callId)
        const resultForEnd =
          rawResult !== undefined && rawResult !== null
            ? rawResult
            : messageText
              ? [{ type: 'text', text: messageText }]
              : ''
        const unwrappedContent =
          rawResult && typeof rawResult === 'object' && Array.isArray((rawResult as { content?: unknown }).content)
            ? (rawResult as { content: unknown[] }).content
            : null
        const content = !isError
          ? typeof rawResult === 'string'
            ? rawResult
            : unwrappedContent !== null
              ? unwrappedContent
              : [{ type: 'text', text: JSON.stringify(rawResult ?? '') }]
          : [{ type: 'text', text: messageText }]
        enqueue(() =>
          hooks.toolEnd?.(makeHookCtx({ toolName: name, isError, result: resultForEnd })),
        )
        enqueue(() =>
          hooks.toolResult?.(
            makeHookCtx({ toolName: name, input: callInput, isError, content, details: rawResult }),
          ),
        )
      }
    }

    // Idempotent: a second call resolves the same settle promise and never
    // double-sends the final message or agentSettled.
    const onSettled = (): Promise<void> => {
      if (settled) return settled
      settled = (async () => {
        const finalText = turnText
        if (finalText.trim()) {
          turnText = ''
          const message = { role: 'assistant', content: [{ type: 'text', text: finalText }] }
          enqueue(() => hooks.messageEnd?.(makeHookCtx({ message })))
        }
        enqueue(() => hooks.agentSettled?.(makeHookCtx()))
        await hookChain
        clearSessionChannelApprovals(opts.sessionId)
      })()
      return settled
    }

    return {
      active: true,
      channel,
      promptAppendix: channelAppendix,
      onBeforeStart,
      onEvent,
      onSettled,
    }
  } catch {
    return noOpObserver()
  }
}

const SendFileSchema = z.object({
  path: z
    .string()
    .min(1)
    .describe('Absolute path or session-workspace-relative path of the local file to send to the current IM chat.'),
  caption: z.string().optional().describe('Optional caption sent with the file.'),
})

const NOT_CHANNEL_MESSAGE = '当前会话不是外部渠道会话，无法通过渠道发送文件'

/** Idempotent host-tool registration for `channel.send_file`. */
export function registerChannelTools(): void {
  if (getTool('channel.send_file')) return
  register({
    name: 'channel.send_file',
    description:
      '在当前外部渠道会话（QQ、Telegram、微信）里把本地文件发给当前聊天。仅渠道会话可用；桌面对话不可用。 / Send a local file to the current external IM channel chat. Only available in an external channel session.',
    schema: SendFileSchema,
    fn: async (args: unknown) => {
      const sessionId = getCurrentAgentSessionId()
      if (!sessionId) return { ok: false as const, message: NOT_CHANNEL_MESSAGE }
      const mgr = currentManager()
      if (!mgr) return { ok: false as const, message: NOT_CHANNEL_MESSAGE }
      const sessionCtx = resolveSessionContext(sessionId)
      const channel = typeof sessionCtx?.channel === 'string' ? sessionCtx.channel : ''
      if (!sessionCtx || !channel) return { ok: false as const, message: NOT_CHANNEL_MESSAGE }
      const runtime = mgr.runtimes?.get(channel) as ChannelRuntimeWithHooks | undefined
      const sendFile = runtime?.tools?.['send-file']
      if (typeof sendFile !== 'function') {
        return { ok: false as const, message: '当前渠道不支持发送文件' }
      }
      let sendArgs = args
      const argsObj =
        args && typeof args === 'object' ? (args as Record<string, unknown>) : undefined
      const rawPath = typeof argsObj?.path === 'string' ? argsObj.path : ''
      if (rawPath && !isAbsolute(rawPath)) {
        try {
          const cwd = resolveSessionCwd(sessionId, mgr.dataRoot)
          if (cwd) sendArgs = { ...argsObj, path: resolve(cwd, rawPath) }
        } catch {
          /* keep the raw path on cwd resolution failure; the channel decides */
        }
      }
      try {
        const result = await sendFile(sendArgs, { sessionId })
        return { ok: true as const, value: result }
      } catch (error) {
        return {
          ok: false as const,
          message: error instanceof Error ? error.message : String(error),
        }
      }
    },
  })
}
