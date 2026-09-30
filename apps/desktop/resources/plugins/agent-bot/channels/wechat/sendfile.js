// sendfile.js — the `send-file` native tool (per-run).
//
// The agent can push one local file to the WeChat peer it is currently working
// with. Two hard rules:
//   1. the destination is resolved from the RUN's session (ctx.sessionId), never
//      from "the most recent chat" — guessing would send a file produced for peer
//      A to peer B;
//   2. nothing under <dataRoot>/agent may ever leave the machine (auth.json,
//      models.json, and every pack's config.json — including this pack's token).
// Both fail closed.

import { realpathSync, statSync } from 'node:fs'
import { basename, isAbsolute, resolve, sep } from 'node:path'

import { CDN_BASE_URL, ILINK_BASE_URL } from './protocol.js'
import { sendMediaFile } from './outbound.js'
import { readSession } from './sessionmap.js'

const CHANNEL = 'wechat'

/**
 * @param deps {{
 *   dataRoot: () => string,
 *   dataDir: () => string,
 *   sessionContext: (sessionId: string) => object|null,
 *   readConfig: () => object,
 * }}
 */
export function createSendFileTool(deps) {
  const { dataRoot, dataDir, sessionContext, readConfig } = deps

  return async function sendFileTool(args, ctx) {
    const cfg = readConfig()
    if (!cfg.enabled) throw new Error('微信渠道未开启，先在渠道页面打开')
    if (!cfg.botToken) throw new Error('微信渠道尚未登录，无法发送文件')

    const filePath = typeof args?.path === 'string' ? args.path.trim() : ''
    if (!filePath) throw new Error('path is required')
    if (!isAbsolute(filePath)) throw new Error('path 必须是绝对路径')
    const st = statSync(filePath)
    if (!st.isFile()) throw new Error('path 不是文件')
    const maxMB = cfg.maxFileMB
    if (st.size > maxMB * 1024 * 1024) {
      throw new Error(`文件超过 ${maxMB} MB 上限（${st.size} bytes）`)
    }

    // Jail: never ship anything under <dataRoot>/agent (this pack's own token
    // lives in exactly that subtree).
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

    const sid = typeof ctx?.sessionId === 'string' ? ctx.sessionId : typeof args?.sessionId === 'string' ? args.sessionId : ''
    const session = sid ? sessionContext(sid) : null
    if (!session || session.channel !== CHANNEL) throw new Error('当前会话不是微信会话，无法确定发送对象')
    const peer = String(session.peerKey || '')
    if (!peer) throw new Error('当前会话不是微信会话，无法确定发送对象')
    const contextToken = String(readSession(dataDir(), sid)?.lastContextToken || '')

    const result = await sendMediaFile({
      baseUrl: cfg.baseUrl || ILINK_BASE_URL,
      cdnBaseUrl: CDN_BASE_URL,
      token: cfg.botToken,
      peer,
      filePath,
      caption: typeof args?.caption === 'string' ? args.caption : '',
      maxFileMB: maxMB,
      ...(contextToken ? { contextToken } : {}),
      ...(cfg.botAgent ? { botAgent: cfg.botAgent } : {}),
    })
    return { status: 'ok', sent: true, kind: result.kind, name: basename(filePath), size: st.size }
  }
}
