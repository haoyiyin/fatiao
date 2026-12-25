// commands.js — the parts of a WeChat chat that never reach the agent.
//
// Two concerns live here, both "answer the peer, not the model":
//   1. slash commands the pack handles itself (/new /reset /status /stop /help).
//      They must never start a run: `/stop` is how a user escapes a runaway task.
//   2. the typing indicator: iLink needs a per-peer typing ticket, so the runtime
//      fetches and caches it while a run is dispatched.
//
// Everything is injected (config, session lookup, the sender) so the module has
// no imports from index.js and stays unit-testable.

import {
  formatHelpText,
  formatNewSessionReply,
  formatProgressLabel,
  formatStatusReply,
  formatStopReply,
  formatUnboundNewSessionReply,
  formatUnboundStopReply,
  readChannelUiLocale,
} from '../channelCopy.js'
import { readSession, writeSession } from './sessionmap.js'

const TYPING_TICKET_TTL_MS = 8 * 60 * 1000

export const HELP_TEXT = formatHelpText('zh')

/** 过程消息 level as the agent page words it. */
export function progressLabel(level, locale) {
  return formatProgressLabel(level, locale)
}

/**
 * @param deps {{
 *   channel: string,
 *   dataDir: string,
 *   readConfig: () => object,
 *   sessionIdFor: (roomKey, channel) => string,
 *   rotateRoom: (roomKey, channel) => string,
 *   stateLabel: () => string,
 *   progressLevelFor: (agent: object|null) => string,
 *   cancelAgent: (sessionId: string) => Promise<any>,
 *   sendText: (args: object) => Promise<any>,
 *   sendTyping: (args: object) => Promise<any>,
 *   fetchTypingTicket: (args: object) => Promise<string>,
 *   warn?: (message: string) => void,
 * }}
 */
export function createCommands(deps) {
  const { channel, dataDir, sessionIdFor, rotateRoom, stateLabel, progressLevelFor, cancelAgent, warn = () => {} } = deps

  function sessionOf(sessionId) {
    try {
      return sessionId ? readSession(dataDir, sessionId) : null
    } catch {
      return null
    }
  }

  /** Reply envelope: the caller's peer + the stored context token (best effort). */
  function sendCtx(cfg, peer, sessionId) {
    const session = sessionOf(sessionId)
    return {
      baseUrl: cfg.baseUrl,
      token: cfg.botToken,
      peer,
      contextToken: String(session?.lastContextToken || '') || undefined,
      chunkChars: cfg.chunkChars,
      chunkDelayMs: cfg.chunkDelayMs,
      botAgent: cfg.botAgent || undefined,
    }
  }

  async function reply(cfg, peer, sessionId, text) {
    try {
      await deps.sendText({ ...sendCtx(cfg, peer, sessionId), text })
    } catch (e) {
      warn(`command reply failed: ${e instanceof Error ? e.message : String(e)}`)
    }
  }

  /**
   * Answers one pack command. Returns true when the text was a command (so the
   * caller never forwards it to the agent). `agent`/`roomKey` come from the
   * routing step; an unbound bot answers /help + /status but never starts a run.
   */
  async function handleCommand({ cfg, peer, text, agent = null, roomKey = null }) {
    const cmd = String(text).trim().toLowerCase().split(/\s+/)[0]
    if (!['/new', '/reset', '/status', '/stop', '/help'].includes(cmd)) return false
    const locale = readChannelUiLocale()
    const sessionId = roomKey ? sessionIdFor(roomKey, channel) : ''
    let replyText = ''
    if (cmd === '/new' || cmd === '/reset') {
      if (!roomKey) {
        replyText = formatUnboundNewSessionReply(locale)
      } else {
        rotateRoom(roomKey, channel)
        replyText = formatNewSessionReply(locale)
      }
    } else if (cmd === '/status') {
      replyText = formatStatusReply(
        {
          channel: 'wechat',
          agentName: agent ? agent.name || agent.id : '',
          state: stateLabel(),
          statusField: 'status',
          channelDisabled: !cfg.enabled,
          progressLevel: progressLevelFor(agent),
          accountId: cfg.accountId || '',
        },
        locale,
      )
    } else if (cmd === '/stop') {
      if (!sessionId) {
        replyText = formatUnboundStopReply(locale)
      } else {
        let stopped = false
        try {
          const res = await cancelAgent(sessionId)
          stopped = res?.ok !== false && res?.value?.alreadyIdle !== true
        } catch (e) {
          warn(`/stop failed: ${e instanceof Error ? e.message : String(e)}`)
        }
        replyText = formatStopReply(stopped, locale)
      }
    } else {
      replyText = formatHelpText(locale)
    }
    await reply(cfg, peer, sessionId, replyText)
    return true
  }

  /**
   * Starts "typing…": fetches (and caches) the peer's typing ticket, sends
   * status 1 and returns a stop function (status 0). Best-effort: a failing
   * ticket must never break a dispatch.
   */
  function startTyping({ cfg, sessionId, peer }) {
    void (async () => {
      try {
        if (!cfg.enabled || !cfg.botToken) return
        const session = sessionOf(sessionId)
        let ticket = String(session?.typingTicket || '')
        const at = Number(session?.typingTicketAt) || 0
        if (!ticket || Date.now() - at > TYPING_TICKET_TTL_MS) {
          ticket = await deps.fetchTypingTicket(sendCtx(cfg, peer, sessionId))
          if (ticket) writeSession(dataDir, sessionId, { typingTicket: ticket, typingTicketAt: Date.now() })
        }
        if (!ticket) return
        await deps.sendTyping({ ...sendCtx(cfg, peer, sessionId), ticket, status: 1 })
      } catch (e) {
        warn(`typing start failed: ${e instanceof Error ? e.message : String(e)}`)
      }
    })()
    return () => {
      void (async () => {
        try {
          const ticket = String(sessionOf(sessionId)?.typingTicket || '')
          if (!ticket) return
          await deps.sendTyping({ ...sendCtx(cfg, peer, sessionId), ticket, status: 0 })
        } catch {
          /* best-effort */
        }
      })()
    }
  }

  return { handleCommand, startTyping, HELP_TEXT, progressLabel }
}
