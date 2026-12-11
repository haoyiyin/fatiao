// commands.js — the parts of a QQ chat that never reach the agent.
//
// /new /reset /status /stop /help must never start a run: `/stop` is how a user
// escapes a runaway task. Everything is injected (config, session lookup, the
// sender) so the module has no imports from index.js and stays unit-testable.

import { readOutbox } from './outbox.js'
import { passiveUsable, sendText } from './outbound.js'

export const COMMANDS = ['/new', '/reset', '/status', '/stop', '/help']

export const HELP_TEXT = [
  '可用命令：',
  '/new — 开启新会话',
  '/status — 查看渠道状态',
  '/stop — 停止当前任务',
  '/help — 本说明',
].join('\n')

/** Coarse connection-state label used by /status. */
export function stateLabel(state) {
  return (
    {
      online: '在线',
      connecting: '连接中',
      retrying: '重连中',
      idle: '未启动',
      error: '连接异常',
      stopped: '已停止',
    }[state] || String(state || '未知')
  )
}

/** 过程消息 level as the settings page words it. */
export function progressLabel(level) {
  return level === 'chat' ? '只发进度' : level === 'verbose' ? '详细（每步）' : '只发最终回复'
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
      await send('已开启新会话，之前的内容还在左侧任务列表里。直接说你要做什么就行。')
      return true
    }
    if (cmd === '/status') {
      const st = connState(bot.id) || {}
      const queue = readOutbox(deps.dataDir()).filter((e) => e.botId === bot.id).length
      await send(
        [
          `Bot：${bot.label || bot.id}${bot.appIdHint ? `（${bot.appIdHint}）` : ''}`,
          `智能体：${agent?.name || agent?.id || '未绑定'}`,
          `连接：${stateLabel(st.status || (bot.enabled === false ? 'stopped' : 'idle'))}`,
          `过程消息：${progressLabel(progressLevelFor(agent))}`,
          queue > 0 ? `待发送：${queue} 条（对方发消息或稍后会自动补发）` : '',
          session ? '' : '本会话还没有消息记录',
          st.lastError ? `最近错误：${st.lastError}` : '',
        ].filter(Boolean).join('\n'),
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
      await send(stopped ? '已停止当前任务。' : '当前没有在跑的任务。')
      return true
    }
    await send(HELP_TEXT)
    return true
  }

  return { handleCommand, HELP_TEXT, stateLabel, progressLabel }
}
