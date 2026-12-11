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

export const HELP_TEXT = [
  '可用命令：',
  '/new — 开启新会话',
  '/status — 查看渠道状态',
  '/stop — 停止当前任务',
  '/help — 本说明',
].join('\n')

/** Coarse per-bot state label used by /status. */
export function stateLabel(state) {
  return (
    {
      'channel-off': '渠道已关闭',
      'no-token': '未填写 Bot 令牌',
      disabled: '已停用',
      connected: '已连接',
      connecting: '连接中',
      error: '连接异常',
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
    const replyTo = Number(msg?.message_id) || 0
    let reply = ''
    if (parsed.command === '/new' || parsed.command === '/reset') {
      rotateRoom(roomKey, channel)
      reply = '已开启新会话，之前的内容还在左侧任务列表里。直接说你要做什么就行。'
    } else if (parsed.command === '/status') {
      // The allowlist takes the numeric Telegram user id, which the Telegram app
      // does not show: print the sender's own id so the owner can copy it in.
      const fromId = msg?.from?.id === undefined || msg?.from?.id === null ? '' : String(msg.from.id)
      const fromName = msg?.from?.username ? ` (@${msg.from.username})` : ''
      reply = [
        `Bot：${bot.label || bot.id}${bot.botUsername ? ` (@${bot.botUsername})` : ''}`,
        `智能体：${agent?.name || agent?.id || '未绑定'}`,
        `状态：${stateLabel(botState(bot))}`,
        `过程消息：${progressLabel(progressLevelFor(agent))}`,
        fromId ? `你的用户 id：${fromId}${fromName}` : '',
        bot.lastError ? `最近错误：${bot.lastError}` : '',
      ]
        .filter(Boolean)
        .join('\n')
    } else if (parsed.command === '/stop') {
      let stopped = false
      try {
        const res = await cancelAgent(sessionIdFor(roomKey, channel))
        stopped = res?.ok !== false && res?.value?.alreadyIdle !== true
      } catch (e) {
        warn(`/stop failed: ${e instanceof Error ? e.message : String(e)}`)
      }
      reply = stopped ? '已停止当前任务。' : '当前没有在跑的任务。'
    } else {
      reply = HELP_TEXT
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
