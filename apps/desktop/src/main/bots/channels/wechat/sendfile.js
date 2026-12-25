// sendfile.js — the `send-file` native tool (per-run).
//
// The agent can push one local file to the WeChat peer it is currently working
// with. Three hard rules:
//   1. the destination is resolved from the RUN's session (ctx.sessionId), never
//      from "the most recent chat" — guessing would send a file produced for peer
//      A to peer B;
//   2. the ACCOUNT is resolved from that same session context (`session.botId`):
//      the credentials (token/baseUrl) must be the account the peer is talking
//      to, never another account's;
//   3. nothing under <dataRoot>/agent, <dataRoot>/bots/channels or
//      <dataRoot>/bots/credentials may ever leave the machine (credentials,
//      bindings and channel stores — including this pack's token).
// All three fail closed.

import { statSync } from 'node:fs'
import { basename, isAbsolute } from 'node:path'

import { CDN_BASE_URL, ILINK_BASE_URL } from './protocol.js'
import { isDeniedSendPath, sendMediaFile } from './outbound.js'
import { readSession } from './sessionmap.js'

const CHANNEL = 'wechat'

function str(v) {
  return typeof v === 'string' ? v : ''
}

/**
 * @param deps {{
 *   dataRoot: () => string,
 *   readChannelConfig: () => object,          // enabled / chunk* / maxFileMB / botAgent
 *   readAccountConfig: (botId) => object,     // botToken / accountId / baseUrl / dmPolicy / allowedUserIds
 *   readAccountRecord: (botId) => object|null,
 *   sessionDir: (botId) => string,            // accounts/<botId>
 *   sessionContext: (sessionId: string) => object|null,
 * }}
 */
export function createSendFileTool(deps) {
  const { dataRoot, readChannelConfig, readAccountConfig, readAccountRecord, sessionDir, sessionContext } = deps

  return async function sendFileTool(args, ctx) {
    const sid = str(ctx?.sessionId) || str(args?.sessionId)
    const session = sid ? sessionContext(sid) : null
    if (!session || session.channel !== CHANNEL) throw new Error('当前会话不是微信会话，无法确定发送对象')
    const botId = str(session.botId)
    if (!botId) throw new Error('当前会话没有账号标识，无法确定发送对象')

    const ch = readChannelConfig()
    const cfg = readAccountConfig(botId)
    const rec = readAccountRecord(botId)
    if (ch.enabled !== true) throw new Error('微信渠道未开启，先在渠道页面打开')
    if (!rec || rec.enabled !== true || !cfg.botToken) throw new Error('这个微信账号尚未启用或未登录，无法发送文件')

    const filePath = typeof args?.path === 'string' ? args.path.trim() : ''
    if (!filePath) throw new Error('path is required')
    if (!isAbsolute(filePath)) throw new Error('path 必须是绝对路径')
    const st = statSync(filePath)
    if (!st.isFile()) throw new Error('path 不是文件')
    const maxMB = ch.maxFileMB
    if (st.size > maxMB * 1024 * 1024) {
      throw new Error(`文件超过 ${maxMB} MB 上限（${st.size} bytes）`)
    }

    // Jail: never ship anything under agent / bots(channels, credentials).
    if (isDeniedSendPath(filePath, dataRoot())) {
      throw new Error('拒绝发送包含密钥或渠道凭据目录下的文件')
    }

    const peer = String(session.peerKey || '')
    if (!peer) throw new Error('当前会话不是微信会话，无法确定发送对象')
    const contextToken = String(readSession(sessionDir(botId), sid)?.lastContextToken || '')

    const result = await sendMediaFile({
      baseUrl: cfg.baseUrl || ILINK_BASE_URL,
      cdnBaseUrl: CDN_BASE_URL,
      token: cfg.botToken,
      peer,
      filePath,
      caption: typeof args?.caption === 'string' ? args.caption : '',
      maxFileMB: maxMB,
      ...(contextToken ? { contextToken } : {}),
      ...(ch.botAgent ? { botAgent: ch.botAgent } : {}),
    })
    return { status: 'ok', sent: true, kind: result.kind, name: basename(filePath), size: st.size }
  }
}
