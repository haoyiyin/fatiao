// sendfile.js — the `send-file` native tool (per-run).
//
// The agent can push one local file to the chat it is currently working in. Two
// hard rules:
//   1. the destination is resolved from the RUN's session (ctx.sessionId), never
//      from "the most recent chat" — guessing would send a file produced for chat A
//      to chat B;
//   2. nothing under <dataRoot>/agent may ever leave the machine (auth.json,
//      models.json, and every pack's config.json — including this pack's tokens).
// Both fail closed.

import { realpathSync, statSync } from 'node:fs'
import { basename, isAbsolute, resolve, sep } from 'node:path'

import { sendMediaFile } from './outbound.js'
import { UPLOAD_MAX_MB } from './protocol.js'

const CHANNEL = 'telegram'

/**
 * @param deps {{
 *   dataRoot: () => string,
 *   listBots: () => object[],
 *   sessionContext: (sessionId: string) => object|null,
 *   readConfig: () => object,
 * }}
 */
export function createSendFileTool(deps) {
  const { dataRoot, listBots, sessionContext, readConfig } = deps

  return async function sendFileTool(args, ctx) {
    const cfg = readConfig()
    if (!cfg.enabled) throw new Error('Telegram 渠道未开启，先在渠道页面打开总开关')
    const bots = listBots()
    if (bots.length === 0) throw new Error('还没有添加 Bot，先在渠道页面添加一个')

    const filePath = typeof args?.path === 'string' ? args.path.trim() : ''
    if (!filePath) throw new Error('path is required')
    if (!isAbsolute(filePath)) throw new Error('path 必须是绝对路径')
    const st = statSync(filePath)
    if (!st.isFile()) throw new Error('path 不是文件')

    const sid = typeof ctx?.sessionId === 'string' ? ctx.sessionId : typeof args?.sessionId === 'string' ? args.sessionId : ''
    const session = sid ? sessionContext(sid) : null
    if (!session || session.channel !== CHANNEL) throw new Error('当前会话不是 Telegram 会话，无法确定发送对象')
    const botId = typeof session.botId === 'string' ? session.botId : ''
    const bot = bots.find((b) => b.id === botId)
    if (!bot || !bot.enabled || !bot.secret.token) {
      throw new Error('这个会话所属的 Bot 已停用，无法发送文件')
    }
    const maxMB = Math.max(1, Math.min(bot.maxFileMB, UPLOAD_MAX_MB))
    if (st.size > maxMB * 1024 * 1024) {
      throw new Error(`文件超过 ${maxMB} MB 上限（${st.size} bytes）`)
    }

    // Jail: never ship anything under <dataRoot>/agent (this pack's own bot tokens
    // live in exactly that subtree).
    try {
      const real = realpathSync(filePath)
      let deniedRoot = resolve(dataRoot(), 'agent')
      try {
        deniedRoot = realpathSync(deniedRoot)
      } catch {
        /* not created yet */
      }
      const prefix = deniedRoot.endsWith(sep) ? deniedRoot : deniedRoot + sep
      if (real === deniedRoot || real.startsWith(prefix)) {
        throw new Error('拒绝发送 dataRoot/agent 下的文件（可能包含密钥）')
      }
    } catch (e) {
      if (e instanceof Error && e.message.startsWith('拒绝发送')) throw e
      /* realpath failed -> stat above already proved it is a readable file */
    }

    const result = await sendMediaFile({
      baseUrl: cfg.baseUrl,
      token: bot.secret.token,
      chatId: String(session.chatId),
      messageThreadId: Number(session.messageThreadId) || 0,
      filePath,
      caption: typeof args?.caption === 'string' ? args.caption : '',
      maxFileMB: maxMB,
    })
    return { status: 'ok', sent: true, kind: result.kind, name: basename(filePath), size: st.size }
  }
}
