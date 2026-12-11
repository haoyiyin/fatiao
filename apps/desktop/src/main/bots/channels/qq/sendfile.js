// sendfile.js — the `send-file` tool body for the QQ channel.
//
// The pack-level tool routes here when the calling session belongs to this
// channel. Two hard rules:
//   1. the destination is resolved from the RUN's session (ctx.sessionId), never
//      from "the most recent chat" — guessing would hand a file produced for peer
//      A to peer B;
//   2. nothing under <dataRoot>/agent may ever leave the machine (auth.json,
//      models.json, and every pack's config.json — including this channel's
//      AppSecrets).
// Both fail closed.

import { statSync } from 'node:fs'
import { isAbsolute } from 'node:path'

import { findBot, readBots, botReady } from './bots.js'
import { readSession } from './sessionmap.js'
import { isDeniedSendPath, passiveUsable, sendMediaFile } from './outbound.js'

const CHANNEL = 'qq'

/**
 * @param deps {{
 *   dataRoot: () => string,
 *   dataDir: () => string,
 *   readConfig: () => object,
 *   botCreds: (bot, baseUrl) => object,
 * }}
 */
export function createSendFileTool(deps) {
  return async function sendFileTool(args, ctx) {
    const cfg = deps.readConfig()
    if (cfg.enabled === false) throw new Error('QQ 渠道未开启，先在渠道页面打开总开关')
    const filePath = typeof args?.path === 'string' ? args.path.trim() : ''
    if (!filePath) throw new Error('path is required')
    if (!isAbsolute(filePath)) throw new Error('path 必须是绝对路径')
    const st = statSync(filePath)
    if (!st.isFile()) throw new Error('path 不是文件')

    // Jail: never ship anything under <dataRoot>/agent (auth.json, every pack's
    // config.json — including this channel's AppSecrets).
    if (isDeniedSendPath(filePath, deps.dataRoot())) {
      throw new Error('拒绝发送 dataRoot/agent 下的文件（可能包含密钥）')
    }

    const sid = typeof ctx?.sessionId === 'string' ? ctx.sessionId : typeof args?.sessionId === 'string' ? args.sessionId : ''
    const session = sid ? readSession(deps.dataDir(), sid) : null
    if (!session || !session.peerId || !session.botId) {
      throw new Error('当前会话不是 QQ 会话，无法确定发送对象')
    }
    const bot = findBot(readBots(deps.dataDir()), session.botId)
    if (!bot || !botReady(bot)) throw new Error('该 Bot 已被删除或未启用，无法发送文件')

    const res = await sendMediaFile({
      creds: deps.botCreds(bot, cfg.baseUrl),
      scope: session.scope === 'group' ? 'group' : 'c2c',
      peer: String(session.peerId).replace(/^[ug]:/, ''),
      filePath,
      caption: typeof args?.caption === 'string' ? args.caption : '',
      maxFileMB: bot.maxFileMB,
      msgId: session.lastMsgId,
      passive: passiveUsable({ msgId: session.lastMsgId, scope: session.scope, receivedAt: session.lastInboundAt }),
      log: () => {},
    })
    return { status: 'ok', sent: true, via: res.via, name: filePath.split(/[\\/]/).pop(), size: st.size }
  }
}

export { CHANNEL }
