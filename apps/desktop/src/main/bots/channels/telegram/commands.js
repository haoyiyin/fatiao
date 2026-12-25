// commands.js — the parts of a chat that never reach the agent.
//
// Two concerns live here, both "answer the peer, not the model":
//   1. slash commands the pack handles itself (/new /reset /status /stop /help).
//      They must never start a run: `/stop` is how a user escapes a runaway task.
//   2. the typing ticker: Telegram's chat action expires after 5 seconds
//      (https://core.telegram.org/bots/api#sendchataction), so a long run needs a
//      refresh tick or the "typing…" indicator disappears mid-answer.
//
// Everything is injected (config, session lookup, the sender) so the module has
// no imports from index.js and stays unit-testable.

import {
  formatHelpText,
  formatNewSessionReply,
  formatProgressLabel,
  formatStateLabel,
  formatStatusReply,
  formatStopReply,
  readChannelUiLocale,
} from '../channelCopy.js'

export const HELP_TEXT = formatHelpText('zh')

/** Coarse per-bot state label used by /status. */
export function stateLabel(state, locale) {
  return formatStateLabel(state, locale)
}

/** 过程消息 level as the settings page words it. */
export function progressLabel(level, locale) {
  return formatProgressLabel(level, locale)
}

/**
 * @param deps {{
 *   channel: string,
 *   readConfig: () => object,
 *   sessionIdFor: (roomKey, channel) => string,
 *   rotateRoom: (roomKey, channel) => string,
 *   botState: (bot: object) => string,
 *   progressLevelFor: (agent: object) => string,
 *   cancelAgent: (sessionId: string) => Promise<any>,
 *   sendText: (args: object) => Promise<any>,
 *   sendChatAction: (args: object) => Promise<any>,
 *   warn: (message: string) => void,
 * }}
 */
export function createCommands(deps) {
  const {
    channel,
    readConfig,
    sessionIdFor,
    rotateRoom,
    botState,
    progressLevelFor,
    cancelAgent,
    sendText,
    sendChatAction,
    warn = () => {},
  } = deps

  /**
   * Answers one pack command. Returns true when the text was a command (so the
   * caller never forwards it to the agent). `agent`/`roomKey` come from the
   * routing step, so the session lookup matches the run's own room.
   */
  async function handleCommand(bot, room, parsed, msg, agent, roomKey) {
    const cfg = readConfig()
    const locale = readChannelUiLocale()
    const replyTo = Number(msg?.message_id) || 0
    let reply = ''
    if (parsed.command === '/new' || parsed.command === '/reset') {
      rotateRoom(roomKey, channel)
      reply = formatNewSessionReply(locale)
    } else if (parsed.command === '/status') {
      // The allowlist takes the numeric Telegram user id, which the Telegram app
      // does not show: print the sender's own id so the owner can copy it in.
      const fromId = msg?.from?.id === undefined || msg?.from?.id === null ? '' : String(msg.from.id)
      reply = formatStatusReply(
        {
          botDisplay: `${bot.label || bot.id}${bot.botUsername ? ` (@${bot.botUsername})` : ''}`,
          agentName: agent?.name || agent?.id || '',
          state: botState(bot),
          statusField: 'status',
          progressLevel: progressLevelFor(agent),
          userId: fromId,
          username: msg?.from?.username || '',
          lastError: bot.lastError || '',
        },
        locale,
      )
    } else if (parsed.command === '/stop') {
      let stopped = false
      try {
        const res = await cancelAgent(sessionIdFor(roomKey, channel))
        stopped = res?.ok !== false && res?.value?.alreadyIdle !== true
      } catch (e) {
        warn(`/stop failed: ${e instanceof Error ? e.message : String(e)}`)
      }
      reply = formatStopReply(stopped, locale)
    } else {
      reply = formatHelpText(locale)
    }
    try {
      await sendText({
        baseUrl: cfg.baseUrl,
        token: bot.secret.token,
        chatId: room.chatId,
        messageThreadId: room.messageThreadId,
        text: reply,
        replyToMessageId: replyTo,
        chunkChars: bot.chunkChars,
        chunkDelayMs: bot.chunkDelayMs,
      })
    } catch (e) {
      warn(`command reply failed: ${e instanceof Error ? e.message : String(e)}`)
    }
    return true
  }

  /**
   * Starts "typing…" and returns a stop function. Best-effort: a failing chat
   * action must never break a run.
   */
  function startTyping(bot, room, tickMs) {
    let stopped = false
    const tick = async () => {
      if (stopped) return
      const cfg = readConfig()
      if (!cfg.enabled || !bot.secret.token) return
      try {
        await sendChatAction({
          baseUrl: cfg.baseUrl,
          token: bot.secret.token,
          chatId: room.chatId,
          messageThreadId: room.messageThreadId,
        })
      } catch (e) {
        warn(`sendChatAction failed: ${e instanceof Error ? e.message : String(e)}`)
      }
    }
    void tick()
    const timer = setInterval(() => void tick(), Number(tickMs) > 0 ? Number(tickMs) : 4500)
    timer.unref?.()
    return () => {
      stopped = true
      clearInterval(timer)
    }
  }

  return { handleCommand, startTyping, HELP_TEXT, stateLabel, progressLabel }
}
