// inbound.js — the inbound side of the WeChat (iLink) channel.
//
// Two concerns, both about a message ARRIVING:
//   1. durable state: the delivered-key store (the poll loop hands each message
//      to its own task and advances the cursor immediately, so a crash restart
//      must not re-run it) and media landing into `<session>/uploads`.
//   2. the delivery pipeline: peer → policy → binding → agent → session → media
//      → deps.runAgent.
//
// Everything effectful is injected by index.js (`deps`): the host calls, the
// session map, the senders — so the channel stays unit-testable and the routing
// rules live in exactly one place.

import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { basename, dirname, extname, join } from 'node:path'

import { CDN_BASE_URL, DedupeWindow, ITEM_FILE, ITEM_IMAGE, ITEM_TEXT, ITEM_VIDEO, ITEM_VOICE } from './protocol.js'
import { downloadAndDecryptMedia } from './ilink.js'
import { readSession, writeSession } from './sessionmap.js'
import { isMainChatId } from '../registry.js'
import { formatChannelFailureNotice, formatSharedMainSessionNotice } from '../channelCopy.js'

export const DELIVERED_MAX = 500

function deliveredFile(dataDir) {
  return join(String(dataDir), 'delivered.json')
}

function writeJsonAtomic(target, value) {
  mkdirSync(dirname(target), { recursive: true })
  const tmp = `${target}.${process.pid}.tmp`
  writeFileSync(tmp, JSON.stringify(value), 'utf8')
  renameSync(tmp, target)
}

/**
 * File-backed set of already-handled `<peer>:<messageId>` keys. Best-effort: a
 * write failure only costs a possible re-run after a crash, so it never throws
 * into the poll loop.
 */
export class DeliveredStore {
  constructor(dataDir, max = DELIVERED_MAX) {
    this.dataDir = String(dataDir)
    this.max = Number(max) > 0 ? Number(max) : DELIVERED_MAX
    this.keys = []
    this.set = new Set()
    this.loaded = false
  }

  load() {
    if (this.loaded) return this
    this.loaded = true
    try {
      const file = deliveredFile(this.dataDir)
      const raw = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : null
      const keys = Array.isArray(raw?.ids) ? raw.ids.filter((k) => typeof k === 'string') : []
      this.keys = keys.slice(-this.max)
      this.set = new Set(this.keys)
    } catch {
      this.keys = []
      this.set = new Set()
    }
    return this
  }

  has(key) {
    this.load()
    return this.set.has(String(key))
  }

  remember(key) {
    this.load()
    const k = String(key)
    if (this.set.has(k)) return false
    this.set.add(k)
    this.keys.push(k)
    if (this.keys.length > this.max) {
      const dropped = this.keys.splice(0, this.keys.length - this.max)
      for (const d of dropped) this.set.delete(d)
    }
    try {
      writeJsonAtomic(deliveredFile(this.dataDir), { ids: this.keys })
    } catch (e) {
      console.warn(`[wechat] delivered.json write failed: ${e instanceof Error ? e.message : String(e)}`)
    }
    return true
  }

  clear() {
    this.keys = []
    this.set = new Set()
    this.loaded = true
    try {
      const file = deliveredFile(this.dataDir)
      if (existsSync(file)) writeJsonAtomic(file, { ids: [] })
    } catch {
      /* best-effort */
    }
  }
}

// ── message decoding (iLink shapes) ──

function itemListOf(msg) {
  if (Array.isArray(msg?.item_list)) return msg.item_list
  if (Array.isArray(msg?.items)) return msg.items
  return []
}

function msgId(msg) {
  const v = msg?.message_id ?? msg?.msg_id ?? msg?.svr_id
  return v === undefined || v === null ? '' : String(v)
}

export function msgPeer(msg) {
  return String(msg?.from_user_id || msg?.from || msg?.ilink_user_id || '')
}

export function contextTokenOf(msg) {
  return String(msg?.context_token || msg?.contextToken || '')
}

function hasRef(msg, item) {
  return Boolean(
    msg?.ref_msg ||
      msg?.ref_msg_id ||
      item?.ref_msg ||
      item?.ref_msg_id ||
      item?.text_item?.ref_msg ||
      item?.text_item?.ref_msg_id,
  )
}

/** Concatenates text_item payloads; prefixes `[引用] ` when the message quotes one. */
export function extractText(msg, items) {
  const parts = []
  let ref = false
  for (const it of items) {
    if (Number(it?.type) !== ITEM_TEXT) continue
    const t = it?.text_item?.text
    if (typeof t === 'string' && t !== '') parts.push(t)
    if (hasRef(msg, it)) ref = true
  }
  let text = parts.join('\n')
  if (text && ref) text = `[引用] ${text}`
  return text
}

const MEDIA_KIND_BY_ITEM = new Map([
  [ITEM_IMAGE, { kind: 'image', key: 'image_item', ext: '.jpg', label: '[图片]' }],
  [ITEM_VIDEO, { kind: 'video', key: 'video_item', ext: '.mp4', label: '[视频]' }],
  [ITEM_VOICE, { kind: 'voice', key: 'voice_item', ext: '.silk', label: '[语音]' }],
  [ITEM_FILE, { kind: 'file', key: 'file_item', ext: '.bin', label: '[文件]' }],
])

/** Strips path separators and control characters from a peer-supplied name. */
export function sanitizeName(name, fallback) {
  const base = basename(String(name || '')).replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').trim()
  const clipped = base.length > 120 ? base.slice(0, 120) : base
  return clipped || fallback
}

/** Detects common image container formats from their magic bytes. */
export function sniffImageExt(buf) {
  if (!buf || typeof buf.length !== 'number' || buf.length < 2) return ''
  const b = buf instanceof Uint8Array ? buf : new Uint8Array(buf)
  const ascii = (start, text) => {
    if (b.length < start + text.length) return false
    for (let i = 0; i < text.length; i++) {
      if (b[start + i] !== text.charCodeAt(i)) return false
    }
    return true
  }
  if (
    b.length >= 8 &&
    b[0] === 0x89 &&
    b[1] === 0x50 &&
    b[2] === 0x4e &&
    b[3] === 0x47 &&
    b[4] === 0x0d &&
    b[5] === 0x0a &&
    b[6] === 0x1a &&
    b[7] === 0x0a
  ) {
    return '.png'
  }
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return '.jpg'
  if (ascii(0, 'GIF87a') || ascii(0, 'GIF89a')) return '.gif'
  if (ascii(0, 'RIFF') && ascii(8, 'WEBP')) return '.webp'
  if (b[0] === 0x42 && b[1] === 0x4d) return '.bmp'
  return ''
}

/** Never overwrite an existing upload: add `-2`, `-3`, … (then a hash tail). */
export function uniqueName(dir, name) {
  const ext = extname(name)
  const stem = ext ? name.slice(0, -ext.length) : name
  let candidate = name
  for (let i = 2; existsSync(join(dir, candidate)); i++) {
    candidate = `${stem}-${i}${ext}`
    if (i > 1000) {
      candidate = `${stem}-${createHash('sha1').update(`${name}:${i}`).digest('hex').slice(0, 6)}${ext}`
      break
    }
  }
  return candidate
}

/** Parses the media items of one message into download descriptors. */
export function inboundMedia(items) {
  const out = []
  let n = 0
  for (const it of items) {
    const spec = MEDIA_KIND_BY_ITEM.get(Number(it?.type))
    if (!spec) continue
    const payload = it?.[spec.key]
    if (!payload) continue
    n++
    const rawName = payload.file_name || payload.fileName
    const name = sanitizeName(rawName, `${spec.kind}-${n}${spec.ext}`)
    out.push({ kind: spec.kind, label: spec.label, payload, name })
  }
  return out
}

export function itemsSignature(items) {
  return items
    .map((it) => {
      const payload = it?.file_item || it?.image_item || it?.video_item || it?.voice_item || {}
      const media = payload?.media || {}
      const name = payload?.file_name ?? payload?.fileName ?? ''
      const size = payload?.len ?? payload?.mid_size ?? payload?.video_size ?? ''
      const key = media?.encrypt_query_param ?? ''
      return `${Number(it?.type) ?? '?'}:${name}:${size}:${key}`
    })
    .join('|')
}

/** Local `YYYYMMDDHHmmss` — title for a first message that carries no text. */
export function clockTitle(now = new Date()) {
  const p = (n) => String(n).padStart(2, '0')
  return `${now.getFullYear()}${p(now.getMonth() + 1)}${p(now.getDate())}${p(now.getHours())}${p(now.getMinutes())}${p(now.getSeconds())}`
}

export function mediaGoal(media) {
  return media.map((m) => `${m.label} ${m.name}`).join('；')
}

/**
 * Downloads and decrypts the inbound media into `<sessionDir>/uploads`.
 * A failed download is reported (never silently skipped) and the rest of the
 * message still runs.
 */
export async function landMedia({ sessionDir, media, maxBytes, download = downloadAndDecryptMedia } = {}) {
  const attachments = []
  const failed = []
  const list = Array.isArray(media) ? media : []
  if (list.length === 0) return { attachments, failed }
  let uploads = ''
  if (sessionDir) {
    try {
      uploads = join(String(sessionDir), 'uploads')
      mkdirSync(uploads, { recursive: true })
    } catch (e) {
      uploads = ''
      console.warn(`[wechat] cannot create ${join(String(sessionDir), 'uploads')}: ${e instanceof Error ? e.message : String(e)}`)
    }
  }
  const cap = Number(maxBytes) > 0 ? Number(maxBytes) : 25 * 1024 * 1024
  for (const m of list) {
    try {
      if (!uploads) throw new Error('session directory unavailable')
      const buf = await download({ cdnBaseUrl: CDN_BASE_URL, media: m.payload, maxBytes: cap })
      let landedName = m.name
      if (m.kind === 'image') {
        const sniffed = sniffImageExt(buf)
        if (sniffed) {
          const currentExt = extname(landedName)
          const lowerExt = currentExt.toLowerCase()
          const matches = lowerExt === sniffed || (sniffed === '.jpg' && lowerExt === '.jpeg')
          if (!matches) {
            landedName = currentExt
              ? `${landedName.slice(0, -currentExt.length)}${sniffed}`
              : `${landedName}${sniffed}`
          }
        }
      }
      const name = uniqueName(uploads, landedName)
      writeFileSync(join(uploads, name), buf)
      attachments.push({ name, relPath: `uploads/${name}`, size: buf.length })
    } catch (e) {
      failed.push(m.name)
      console.warn(`[wechat] media download failed (${m.name}): ${e instanceof Error ? e.message : String(e)}`)
    }
  }
  return { attachments, failed }
}

// ── delivery pipeline ──

function truncateReason(err) {
  const s = (err instanceof Error ? err.message : String(err ?? '')).replace(/\s+/g, ' ').trim()
  return s.length > 120 ? s.slice(0, 119) + '…' : s
}

/**
 * @param deps {{
 *   channel: string,                       // 'wechat'
 *   readConfig: () => object,              // channel config (enabled / token / policy)
 *   readAccount: () => object,             // { accountId, userId }
 *   dataDir: string,                       // channel data dir
 *   resolveAgentForBot: (channel, botId) => object|null,
 *   roomKeyFor: (agentId, channel, botId, peerKey) => string,
 *   sessionIdFor: (roomKey, channel) => string,
 *   rememberSessionId: (roomKey, sessionId, channel) => void,
 *   rememberSession: (record) => void,
 *   sessionContext: (sessionId) => object|null,
 *   ensureSession: (sessionId, firstMessage?, target?) => Promise<{sessionId, absolutePath}>, // target = {agent, channel, botId} for the titler
 *   runAgent: (args) => Promise<any>,
 *   handleCommand: (args) => Promise<boolean>,   // { cfg, peer, text, agent, roomKey }
 *   startTyping: (args) => () => void,
 *   runSerialized: (sessionId, fn) => Promise<any>,
 *   chainPerPeer: (key, fn) => Promise<any>,
 *   sendText: (args) => Promise<any>,
 *   noteInbound?: (peer) => void,
 *   onInbound?: (event) => void,
 *   denied?: (peer) => void,                    // allowlist drop (fail-closed)
 *   warn?: (message: string) => void,
 *   downloadMedia?: (args) => Promise<Buffer>,   // test seam
 * }}
 */
export function createInboundPipeline(deps) {
  const {
    channel,
    readConfig,
    readAccount,
    resolveAgentForBot,
    roomKeyFor,
    sessionIdFor,
    rememberSessionId,
    rememberSession,
    sessionContext,
    ensureSession,
    runAgent,
    handleCommand,
    startTyping,
    runSerialized,
    sendText,
    noteInbound = () => {},
    onInbound = () => {},
    denied = () => {},
    warn = () => {},
  } = deps
  const botId = String(deps.botId || 'account')
  const dedupe = new DedupeWindow()
  const delivered = new DeliveredStore(deps.dataDir).load()
  const deniedLogged = new Set()

  /** The WeChat account that scanned the QR. Always allowed (the owner). */
  function readOwnerId() {
    try {
      return String(readAccount()?.userId || '')
    } catch {
      return ''
    }
  }

  function parseAllowlist(raw) {
    return String(raw || '')
      .split(/[\n,;]+/)
      .map((s) => s.trim())
      .filter(Boolean)
  }

  /** Fail-closed: an empty allowlist denies everyone (logged once per peer). */
  function peerAllowed(cfg, peer) {
    if (cfg.dmPolicy === 'open') return true
    // The owner who paired this bot never needs to be listed by hand: scanning
    // the QR code IS the pairing, and the DM is the user's own chat.
    if (peer && peer === readOwnerId()) return true
    const list = parseAllowlist(cfg.allowedUserIds)
    if (list.length === 0) {
      if (!deniedLogged.has(`empty:${peer}`)) {
        deniedLogged.add(`empty:${peer}`)
        warn(`allowlist is empty and dmPolicy=allowlist — denied peer ${peer}`)
      }
      return false
    }
    const ok = list.includes(peer)
    if (!ok && !deniedLogged.has(peer)) {
      deniedLogged.add(peer)
      warn(`peer not in allowlist — denied ${peer}`)
    }
    return ok
  }

  /** Best-effort notice so a failed turn is never silent. */
  async function replyFailure(cfg, peer, err) {
    try {
      if (!cfg.enabled || !cfg.botToken) return
      await sendText({
        baseUrl: cfg.baseUrl,
        token: cfg.botToken,
        peer,
        text: formatChannelFailureNotice(truncateReason(err)),
        chunkChars: cfg.chunkChars,
        chunkDelayMs: cfg.chunkDelayMs,
        botAgent: cfg.botAgent || undefined,
      })
    } catch (e) {
      warn(`failure notice failed: ${e instanceof Error ? e.message : String(e)}`)
    }
  }

  /**
   * Dedupe + policy + delivery for one inbound message. The caller (the poll
   * loop) owns the cursor; this function owns the message identity.
   */
  async function dispatchMessage(msg, cfg) {
    const peer = msgPeer(msg)
    if (!peer) return
    if (cfg.accountId && peer === cfg.accountId) return

    const items = itemListOf(msg)
    const text = extractText(msg, items)
    const id = msgId(msg)
    // Identity dedupe is primary. The content fingerprint exists only for the
    // upstream redelivery case where the same message comes back with a NEW id
    // (or none at all), so it must never run for a message that carried an id:
    // two identical "好的" replies are legitimate and both must be delivered.
    // EVERY key carries the botId so the same peer on two accounts can never
    // collide (the DedupeWindow/DeliveredStore are per account, and the prefix
    // makes that explicit on disk too).
    if (id) {
      const key = `${botId}:${peer}:${id}`
      if (dedupe.isDuplicate(`id:${key}`) || delivered.has(key)) return
      // Persist before the (long) dispatch: a crash mid-run must not replay it.
      delivered.remember(key)
    } else {
      const fingerprintSource = text || itemsSignature(items)
      const fingerprint = createHash('md5').update(fingerprintSource, 'utf8').digest('hex')
      if (dedupe.isDuplicate(`content:${botId}:${peer}:${fingerprint}`)) return
    }

    if (!peerAllowed(cfg, peer)) {
      denied(peer)
      return
    }

    try {
      const agent = resolveAgentForBot(channel, botId)
      const roomKey = agent ? roomKeyFor(agent.id, channel, botId, peer) : null
      const sessionId = roomKey ? sessionIdFor(roomKey, channel) : ''
      const cmdText = String(text).trim().toLowerCase().split(/\s+/)[0]
      if (cmdText === '/stop' && agent && roomKey) {
        await handleCommand({ cfg, peer, text, agent, roomKey })
        return
      }
      if (agent && roomKey && sessionId) {
        const approval = deps.handleApprovalReply?.({
          sessionId,
          channel,
          botId,
          peerKey: peer,
          text,
        })
        if (approval?.handled) {
          const msgToken = contextTokenOf(msg)
          let contextToken = msgToken
          try {
            const prev = readSession(deps.dataDir, sessionId)
            if (prev && msgToken) writeSession(deps.dataDir, sessionId, { lastContextToken: msgToken })
            if (!contextToken) contextToken = String(prev?.lastContextToken || '')
          } catch (e) {
            warn(`approval session update failed: ${e instanceof Error ? e.message : String(e)}`)
          }
          if (approval.replyText) {
            try {
              if (cfg.enabled && cfg.botToken && typeof sendText === 'function') {
                await sendText({
                  baseUrl: cfg.baseUrl,
                  token: cfg.botToken,
                  peer,
                  contextToken: contextToken || undefined,
                  text: approval.replyText,
                  chunkChars: cfg.chunkChars,
                  chunkDelayMs: cfg.chunkDelayMs,
                  botAgent: cfg.botAgent || undefined,
                })
              }
            } catch (e) {
              warn(`approval reply failed: ${e instanceof Error ? e.message : String(e)}`)
            }
          }
          return
        }
      }
      // Serialize the WHOLE delivery per peer (media download included): the agent
      // must see messages in arrival order, and a media-bearing message must not
      // overtake an earlier text one.
      await deps.chainPerPeer(peer, () => deliverMessage(msg, cfg, peer, items, text))
    } catch (e) {
      warn(`dispatch failed: ${e instanceof Error ? e.message : String(e)}`)
      await replyFailure(cfg, peer, e)
    }
  }

  async function deliverMessage(msg, cfg, peer, items, text) {
    // Routing: this account must belong to exactly one agent. An unbound bot
    // drops non-command messages fail-closed (nothing is answered with a guessed
    // identity); /help and /status still answer with "未绑定".
    const agent = resolveAgentForBot(channel, botId)
    const roomKey = agent ? roomKeyFor(agent.id, channel, botId, peer) : null

    // Pack-level slash commands never reach the agent (and never touch media).
    const cmdText = String(text).trim().toLowerCase().split(/\s+/)[0]
    if (agent && roomKey && (cmdText === '/new' || cmdText === '/reset')) {
      const cmdSessionId = sessionIdFor(roomKey, channel)
      if (isMainChatId(cmdSessionId)) {
        // Shared with the desktop surface: do not rotate or claim a new session.
        try {
          const session = readSession(deps.dataDir, cmdSessionId)
          if (cfg.enabled && cfg.botToken && typeof sendText === 'function') {
            await sendText({
              baseUrl: cfg.baseUrl,
              token: cfg.botToken,
              peer,
              contextToken: String(session?.lastContextToken || '') || undefined,
              text: formatSharedMainSessionNotice(),
              chunkChars: cfg.chunkChars,
              chunkDelayMs: cfg.chunkDelayMs,
              botAgent: cfg.botAgent || undefined,
            })
          }
        } catch (e) {
          warn(`command reply failed: ${e instanceof Error ? e.message : String(e)}`)
        }
        return
      }
    }
    if (String(text).trim().startsWith('/')) {
      const handled = await handleCommand({ cfg, peer, text, agent, roomKey })
      if (handled) return
    }

    const media = inboundMedia(items)
    if (!text && media.length === 0) return // nothing to deliver
    if (!agent) {
      warn(`channel bot ${botId} is not bound to any agent — message dropped`)
      return
    }
    const sessionId = sessionIdFor(roomKey, channel)
    // A file-only first message is titled by the wall-clock stamp; later messages
    // never carry a title at all (the host stamps the index title write-once).
    const firstMessage = text || clockTitle()
    const isNewSession = !sessionContext(sessionId)
    const ensured = await ensureSession(sessionId, isNewSession ? firstMessage : undefined, { agent, channel, botId })
    const runSessionId = typeof ensured?.sessionId === 'string' && ensured.sessionId ? ensured.sessionId : sessionId
    if (runSessionId !== sessionId) {
      // Tombstoned id → the host allocated a fresh session. Stick to it, or every
      // later message would spawn yet another conversation.
      warn(`session id rebound: ${sessionId} -> ${runSessionId} (sticking with the new one)`)
      rememberSessionId(roomKey, runSessionId, channel)
    }

    const { attachments, failed } = await landMedia({
      sessionDir: typeof ensured?.absolutePath === 'string' ? ensured.absolutePath : '',
      media,
      // Bounded read: an allowlisted peer must not OOM the host with a giant
      // attachment.
      maxBytes: Math.max(cfg.maxFileMB, 25) * 1024 * 1024,
      download: deps.downloadMedia,
    })

    noteInbound(peer)
    onInbound({ channel, kind: 'inbound', botId, peerKey: peer, sessionId: runSessionId })

    // When files arrived, the host appends its own `[附件] name (uploads/…) — 可用
    // read …` note to the goal, so the goal itself stays text-only (no placeholder
    // line and no duplicated file name).
    let goal = text
    if (!goal && media.length > 0 && attachments.length === 0) goal = mediaGoal(media)
    if (failed.length > 0) goal += `\n（附件下载失败：${failed.join('、')}）`

    const stopTyping = startTyping({ cfg, sessionId: runSessionId, peer })
    try {
      const res = await runSerialized(runSessionId, async () => {
        // Written inside the serialized section right before the run: peers
        // sharing the Bot's main session must not clobber each other's reply
        // metadata / context token mid-run.
        const now = Date.now()
        const prevRecord = readSession(deps.dataDir, runSessionId)
        writeSession(deps.dataDir, runSessionId, {
          sessionId: runSessionId,
          peerId: peer,
          accountId: cfg.accountId,
          chatType: 'direct',
          lastContextToken: contextTokenOf(msg) || String(prevRecord?.lastContextToken || ''),
          lastInboundAt: now,
        })
        rememberSession({
          sessionId: runSessionId,
          roomKey,
          agentId: agent.id,
          channel,
          botId,
          peerKey: peer,
          chatId: peer,
          chatType: 'direct',
          lastInboundAt: now,
        })
        return runAgent({
          sessionId: runSessionId,
          goal,
          attachments,
          agent,
          room: {
            roomKey,
            agentId: agent.id,
            channel,
            botId,
            peerKey: peer,
            chatId: peer,
            chatType: 'direct',
          },
        })
      })
      if (res && res.ok === false) {
        // Tell the user instead of failing silently in the fatiao UI only.
        await replyFailure(cfg, peer, new Error(String(res.message || 'agent run failed')))
      }
    } finally {
      stopTyping()
    }
  }

  return { dispatchMessage, deliverMessage, replyFailure, peerAllowed }
}
