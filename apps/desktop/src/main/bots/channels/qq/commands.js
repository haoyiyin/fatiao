// commands.js — the parts of a QQ chat that never reach the agent.
//
// /new /reset /status /stop /help must never start a run: `/stop` is how a user
// escapes a runaway task. Everything is injected (config, session lookup, the
// sender) so the module has no imports from index.js and stays unit-testable.

import {
  formatHelpText,
  formatNewSessionReply,
  formatProgressLabel,
  formatStateLabel,
  formatStatusReply,
  formatStopReply,
  readChannelUiLocale,
} from '../channelCopy.js'
import { readOutbox } from './outbox.js'
import { passiveUsable, sendText } from './outbound.js'

export const COMMANDS = ['/new', '/reset', '/status', '/stop', '/help']

export const HELP_TEXT = formatHelpText('zh')

/** Coarse connection-state label used by /status. */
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
 *   dataDir: () => string,
 *   readConfig: () => object,
 *   sessionIdFor: (roomKey, channel) => string,
 *   rotateRoom: (roomKey, channel) => string,
 *   botState: (botId) => object,
 *   connState: (botId) => object,
 *   progressLevelFor: (agent) => string,
 *   cancelAgent: (sessionId) => Promise<any>,
 *   botCreds: (bot, baseUrl) => object,
 *   readSession: (dataDir, sessionId) => object|null,
 *   warn: (message) => void,
 * }}
 */
export function createCommands(deps) {
  const {
    channel,
    readConfig,
    sessionIdFor,
    rotateRoom,
    botState,
    connState,
    progressLevelFor,
    cancelAgent,
    botCreds,
    readSession,
    warn = () => {},
  } = deps

  /** Answers one command. Returns true when the text was a command. */
  async function handleCommand(bot, ev, agent, roomKey) {
    const cmd = String(ev.text).trim().toLowerCase().split(/\s+/)[0]
    if (!COMMANDS.includes(cmd)) return false
    const locale = readChannelUiLocale()
    const cfg = readConfig()
    const sessionId = sessionIdFor(roomKey, channel)
    const session = readSession(deps.dataDir(), sessionId)
    const send = (text) =>
      sendText({
        creds: botCreds(bot, cfg.baseUrl),
        scope: ev.scope,
        peer: String(ev.peer || '').replace(/^[ug]:/, ''),
        text,
        msgId: ev.msgId,
        passive: passiveUsable({ msgId: ev.msgId, scope: ev.scope, receivedAt: ev.receivedAt }),
        chunkChars: bot.chunkChars,
        chunkDelayMs: bot.chunkDelayMs,
        log: () => {},
      }).catch((e) => warn(`command reply failed: ${e instanceof Error ? e.message : String(e)}`))

    if (cmd === '/new' || cmd === '/reset') {
      rotateRoom(roomKey, channel)
      await send(formatNewSessionReply(locale))
      return true
    }
    if (cmd === '/status') {
      const st = connState(bot.id) || {}
      const queue = readOutbox(deps.dataDir()).filter((e) => e.botId === bot.id).length
      await send(
        formatStatusReply(
          {
            botDisplay: `${bot.label || bot.id}${bot.appIdHint ? `（${bot.appIdHint}）` : ''}`,
            agentName: agent?.name || agent?.id || '',
            state: st.status || (bot.enabled === false ? 'stopped' : 'idle'),
            statusField: 'connection',
            progressLevel: progressLevelFor(agent),
            queueCount: queue,
            noMessages: !session,
            lastError: st.lastError || '',
          },
          locale,
        ),
      )
      return true
    }
    if (cmd === '/stop') {
      let stopped = false
      try {
        const res = await cancelAgent(sessionId)
        const alreadyIdle = res?.value?.alreadyIdle === true
        stopped = res?.ok !== false && !alreadyIdle
      } catch (e) {
        warn(`/stop failed: ${e instanceof Error ? e.message : String(e)}`)
      }
      await send(formatStopReply(stopped, locale))
      return true
    }
    await send(formatHelpText(locale))
    return true
  }

  return { handleCommand, HELP_TEXT, stateLabel, progressLabel }
}
