// channels/feishu/sendfile.js — the `send-file` tool body for this channel.
//
// The pack routes `send-file` by session: it reads the pack-level session
// context (channel === 'feishu'), then calls this. Two hard rules:
//   1. the destination is resolved from the RUN's session, never from "the most
//      recent chat" — guessing would send a file produced for chat A to chat B;
//   2. nothing under <dataRoot>/agent may ever leave the machine (auth.json,
//      models.json, and this channel's bots.json, which holds every appSecret).
// Both fail closed.

import { statSync } from 'node:fs'
import { basename, isAbsolute } from 'node:path'

import { MAX_FILE_MB } from './protocol.js'
import { brandHosts } from './brands.js'
import { isDeniedSendPath, sendFile as sendMediaFile } from './outbound.js'

/**
 * @param deps {{
 *   dataRoot: () => string,
 *   dataDir: () => string,
 *   listBots: () => object[],
 *   sessionContext: (sessionId: string) => object|null,
 *   readConfig: () => object,
 * }}
 */
export function createSendFileTool(deps) {
  const { dataRoot, listBots, sessionContext, readConfig } = deps

  return async function sendFileTool(args) {
    const cfg = readConfig()
    if (!cfg.enabled) throw new Error('飞书渠道未开启，先在渠道页面打开')
    const filePath = String(args?.path ?? '').trim()
    if (!filePath) throw new Error('path is required')
    if (!isAbsolute(filePath)) throw new Error('path 必须是绝对路径')
    const st = statSync(filePath)
    if (!st.isFile()) throw new Error('path 不是文件')

    // Peer resolution is run-scoped (pack-level context): a missing record fails
    // closed rather than guessing a chat.
    const sid = String(args?.sessionId ?? '')
    const session = sid ? sessionContext(sid) : null
    if (!session || session.channel !== 'feishu' || !session.botId || !session.chatId) {
      throw new Error('当前会话不是本渠道的会话，无法确定发送对象')
    }
    const bot = listBots().find((b) => b.id === session.botId)
    if (!bot || bot.enabled === false) throw new Error('该会话所属的 Bot 已停用')
    if (isDeniedSendPath(filePath, dataRoot())) {
      throw new Error('拒绝发送 dataRoot/agent 下的文件（可能包含密钥）')
    }
    const maxMB = Math.min(MAX_FILE_MB, Number(bot.maxFileMB) || MAX_FILE_MB)
    if (st.size > maxMB * 1024 * 1024) {
      throw new Error(`文件超过 ${maxMB} MB 上限（${st.size} bytes）`)
    }
    const caption = String(args?.caption ?? '')
    const result = await sendMediaFile({
      baseUrl: brandHosts(bot.brand).apiBase,
      appId: bot.secret.appId,
      appSecret: bot.secret.appSecret,
      chatId: String(session.chatId),
      filePath,
      caption,
      maxFileMB: maxMB,
    })
    return { status: 'ok', sent: true, kind: result.kind, name: basename(filePath), size: st.size }
  }
}
