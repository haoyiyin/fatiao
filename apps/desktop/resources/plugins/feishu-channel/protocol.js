// feishu/protocol.js — pure constants + event normalization for the Feishu
// channel. No I/O, no module-level mutable state: the pack is imported twice
// (main backend and pi-extension worker) and the two instances must not share
// anything. Only pure functions and frozen constants live here.
//
// Wire facts verified against the official Go SDK (MIT):
//   ws/const.go                    — bootstrap URI, header names, frame types
//   ws/model.go                    — /callback/ws/endpoint request + ClientConfig
//   service/im/v1/model.go         — P2MessageReceiveV1 / EventMessage / MentionEvent
//   channel/normalize/converters.go — per-message_type content field names
//   channel/normalize/parser.go    — mentions / @_all handling
//   channel/normalize/mentions.go  — outbound `<at user_id="ou_…">Name</at>` form
//   https://github.com/larksuite/oapi-sdk-go/tree/v3_main
// REST endpoints confirmed in service/im/v1/resource.go + service/auth/v3/resource.go.

// ── Base endpoints ──
// Hosts live per BOT now (brands.js): one pack serves both Feishu and Lark
// apps, and every request host is derived from the bot's brand.

export const EP_WS_ENDPOINT = '/callback/ws/endpoint'
export const EP_TENANT_TOKEN = '/open-apis/auth/v3/tenant_access_token/internal'
export const EP_BOT_INFO = '/open-apis/bot/v3/info'
export const EP_SEND_MESSAGE = '/open-apis/im/v1/messages'
export const EP_UPLOAD_FILE = '/open-apis/im/v1/files'
export const EP_UPLOAD_IMAGE = '/open-apis/im/v1/images'
export const EP_MESSAGE_RESOURCE = '/open-apis/im/v1/messages/:message_id/resources/:file_key'

/** Event type this channel handles; any other topic is ignored (never ACKed). */
export const EVENT_MESSAGE_RECEIVE = 'im.message.receive_v1'

// ── Message shapes ──

export const CHAT_TYPE_P2P = 'p2p'
export const CHAT_TYPE_GROUP = 'group'

export const MSG_TYPE_TEXT = 'text'
export const MSG_TYPE_POST = 'post'
export const MSG_TYPE_IMAGE = 'image'
export const MSG_TYPE_FILE = 'file'
export const MSG_TYPE_AUDIO = 'audio'
export const MSG_TYPE_MEDIA = 'media'
export const MSG_TYPE_VIDEO = 'video'
export const MSG_TYPE_STICKER = 'sticker'

export const MENTION_ALL_KEYS = ['@_all', '@all', 'all', 'all_members']

// ── Limits ──

/** Text messages cap out at 150 KB of request body (send-message docs); 4000
 *  chars is the conservative default that keeps CJK well inside it. */
export const DEFAULT_CHUNK_CHARS = 4000
/** ≥1s between chunks: the platform rate-limits per app/chat. */
export const DEFAULT_CHUNK_DELAY_MS = 1200
/** im/v1/files caps at 30 MB, im/v1/images at 10 MB (create-file/image docs). */
export const MAX_FILE_MB = 30
export const MAX_IMAGE_MB = 10
export const DEFAULT_MAX_FILE_MB = 25

/** Declared capabilities of this surface (any UI-intent → rendering decision
 *  must consult this first). The platform has no typing/“user is typing” API at
 *  all — bots simply answer when they answer — so there is no typing field. */
export const SURFACE_CAPS = Object.freeze({
  editable: false,
  buttons: 0,
  cards: false,
  mention: true,
  maxFileMB: DEFAULT_MAX_FILE_MB,
  textChunk: Object.freeze({ chars: DEFAULT_CHUNK_CHARS, delayMs: DEFAULT_CHUNK_DELAY_MS }),
  markdown: 'plain-ish',
})

// ── Text chunking ──

const BOUNDARY_CHARS = ['\n', '。', '！', '？', '；', '.', '!', '?', ';', '，', ',', '、', ' ']

function lastBoundary(s, from, to) {
  for (let i = to - 1; i >= from; i--) {
    if (BOUNDARY_CHARS.includes(s[i])) return i
  }
  return -1
}

/**
 * Splits text into chunks of at most `chars` characters, preferring paragraph
 * and sentence boundaries and falling back to a hard split. Never returns an
 * empty chunk and never drops a character (concat === input).
 */
export function chunkText(text, chars) {
  const s = String(text ?? '')
  if (s.length === 0) return []
  // A non-positive / unparseable size must never mean "split into single
  // characters": a hand-edited bots.json (or a 0) would flood the chat.
  const n = Number(chars)
  const size = Number.isFinite(n) && n > 0 ? Math.floor(n) : DEFAULT_CHUNK_CHARS
  if (s.length <= size) return [s]
  const out = []
  let i = 0
  while (i < s.length) {
    let end = Math.min(i + size, s.length)
    if (end < s.length) {
      const b = lastBoundary(s, i, end)
      if (b >= i) end = b + 1
    }
    out.push(s.slice(i, end))
    i = end
  }
  return out
}

/** Local `YYYYMMDDHHmmss` — title for a first message that carries no text.
 *  Same shape as the in-app file-only send (renderer `sessionStampTitle`). */
export function clockTitle(now = new Date()) {
  const p = (n) => String(n).padStart(2, '0')
  return `${now.getFullYear()}${p(now.getMonth() + 1)}${p(now.getDate())}${p(now.getHours())}${p(now.getMinutes())}${p(now.getSeconds())}`
}

/** Outbound mention that renders as a real @ in text messages of both brands
 *  (channel/normalize/mentions.go `ComposeMentionsTextPrefix`). */
export function atPrefix(openId) {
  const id = String(openId ?? '').trim()
  if (!id) return ''
  return `<at user_id="${id}"></at> `
}

// ── Dedupe ──

/** Time-windowed duplicate detector (event_id + message_id fingerprints). */
export class DedupeWindow {
  constructor(ttlMs = 5 * 60 * 1000) {
    this.ttlMs = Number(ttlMs) > 0 ? Number(ttlMs) : 5 * 60 * 1000
    this._seen = new Map()
  }

  /** True when `key` was already seen within the TTL. Always refreshes it. */
  isDuplicate(key) {
    const k = String(key)
    const now = Date.now()
    for (const [seenKey, at] of this._seen) {
      if (now - at >= this.ttlMs) this._seen.delete(seenKey)
    }
    const dup = this._seen.has(k)
    this._seen.set(k, now)
    return dup
  }
}

// ── Inbound event parsing ──

/**
 * Parses the JSON body the long connection delivers in a `type:event` frame:
 * `{header:{event_id,event_type,create_time,tenant_key}, event:{…}}`.
 * Returns null for unparseable payloads (the ACK must still go out).
 */
export function parseEventEnvelope(payload) {
  const text = Buffer.isBuffer(payload) ? payload.toString('utf8') : String(payload ?? '')
  if (!text.trim()) return null
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch {
    return null
  }
  if (!parsed || typeof parsed !== 'object') return null
  const header = parsed.header && typeof parsed.header === 'object' ? parsed.header : {}
  const event = parsed.event && typeof parsed.event === 'object' ? parsed.event : {}
  return { header, event, raw: parsed }
}

function str(v) {
  return typeof v === 'string' ? v : ''
}

const AT_MARKUP = /<at\s+user_id="([^"]*)"[^>]*>([\s\S]*?)<\/at>/g

/**
 * Inline `<at user_id="ou_x">名字</at>` (rich text / `md` elements) → the plain
 * `@名字` the official normalizer produces. The bot's own mention is dropped so
 * a group message that only says "@bot" never becomes a prompt.
 */
export function inlineAtMarkup(text, botOpenId = '') {
  return String(text ?? '').replace(AT_MARKUP, (_whole, userId, name) => {
    if (botOpenId && userId === botOpenId) return ''
    if (userId === 'all' || userId === 'all_members') return '@all'
    const label = String(name ?? '').trim()
    return label ? `@${label}` : ''
  })
}

/** Parses the JSON `content` string of one message into text + resources. */
export function parseContent(messageType, contentRaw, { botOpenId = '' } = {}) {
  const type = str(messageType)
  const raw = str(contentRaw)
  if (!raw) return { text: '', media: [] }
  let content
  try {
    content = JSON.parse(raw)
  } catch {
    return { text: '', media: [] }
  }
  if (!content || typeof content !== 'object') return { text: '', media: [] }

  if (type === MSG_TYPE_TEXT) return { text: str(content.text), media: [] }

  if (type === MSG_TYPE_IMAGE) {
    const key = str(content.image_key)
    return { text: '', media: key ? [{ kind: 'image', fileKey: key }] : [] }
  }
  if (type === MSG_TYPE_FILE) {
    const key = str(content.file_key)
    return { text: '', media: key ? [{ kind: 'file', fileKey: key, name: str(content.file_name) }] : [] }
  }
  if (type === MSG_TYPE_AUDIO) {
    const key = str(content.file_key)
    return { text: '', media: key ? [{ kind: 'file', fileKey: key, name: '', audio: true }] : [] }
  }
  if (type === MSG_TYPE_MEDIA || type === MSG_TYPE_VIDEO) {
    const key = str(content.file_key)
    return { text: '', media: key ? [{ kind: 'file', fileKey: key, name: str(content.file_name), video: true }] : [] }
  }
  if (type === MSG_TYPE_STICKER) {
    const key = str(content.file_key)
    return { text: '', media: key ? [{ kind: 'image', fileKey: key, sticker: true }] : [] }
  }
  if (type === MSG_TYPE_POST) return parsePostContent(content, { botOpenId })
  // Card / system / unknown: no text we can act on.
  return { text: '', media: [] }
}

/**
 * Rich text (`post`): `{post:{zh_cn:{title, content:[[{tag:text|a|at|img|media|code_block|hr}]], content_v2:[…]}}}`.
 * Flattens the readable parts; images/files become inbound resources so the
 * agent still receives them as attachments.
 */
export function parsePostContent(content, { botOpenId = '' } = {}) {
  let body = null
  for (const value of Object.values(content)) {
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      body = value
      break
    }
  }
  if (!body) return { text: '', media: [] }
  const paragraphs = Array.isArray(body.content_v2) && body.content_v2.length
    ? body.content_v2
    : Array.isArray(body.content)
      ? body.content
      : []
  const lines = []
  const media = []
  const title = str(body.title)
  if (title) lines.push(title, '')
  for (const paragraph of paragraphs) {
    if (!Array.isArray(paragraph)) continue
    const parts = []
    for (const element of paragraph) {
      if (!element || typeof element !== 'object') continue
      const tag = str(element.tag)
      const text = str(element.text)
      if (tag === 'img') {
        const key = str(element.image_key)
        if (key) {
          media.push({ kind: 'image', fileKey: key })
          parts.push('[图片]')
        }
      } else if (tag === 'media') {
        const key = str(element.file_key)
        if (key) {
          media.push({ kind: 'file', fileKey: key, name: '' })
          parts.push('[文件]')
        }
      } else if (tag === 'a') {
        const href = str(element.href)
        parts.push(href ? `[${text || href}](${href})` : text)
      } else if (tag === 'at') {
        const uid = str(element.user_id)
        // The bot's own mention is a trigger, not content (see resolveMentions).
        if (botOpenId && uid === botOpenId) continue
        const name = str(element.user_name)
        if (uid === 'all' || uid === 'all_members') parts.push('@all')
        else if (name) parts.push(`@${name}`)
      } else if (tag === 'code_block') {
        parts.push(`\n\`\`\`\n${text}\n\`\`\`\n`)
      } else if (tag === 'hr') {
        parts.push('\n---\n')
      } else {
        parts.push(text)
      }
    }
    lines.push(inlineAtMarkup(parts.join(''), botOpenId))
  }
  return { text: lines.join('\n').trim(), media }
}

function isMentionAll(mention) {
  const key = str(mention?.key)
  if (MENTION_ALL_KEYS.includes(key)) return true
  const openId = str(mention?.id?.open_id)
  return openId === 'all' || openId === 'all_members'
}

/**
 * Replaces `@_user_N` placeholders with readable `@Name` and returns the
 * bot-mention bookkeeping used by the group policy:
 *   { text, mentionedBot, mentionAll, askerOpenId }
 * The bot's own mention is dropped (a group message that only says "@bot" must
 * not become a prompt). `@_all` is kept as `@all` so the model can see it.
 */
export function resolveMentions(text, mentions, botOpenId) {
  const list = Array.isArray(mentions) ? mentions : []
  const bot = str(botOpenId)
  let out = str(text)
  let mentionedBot = false
  let mentionAll = false
  // Longest keys first: `@_user_1` is a prefix of `@_user_11`, so a naive pass
  // would rewrite the placeholder of mention 11 into "@name1 + 1" and lose it.
  const ordered = [...list].sort((a, b) => str(b?.key).length - str(a?.key).length)
  for (const mention of ordered) {
    const key = str(mention?.key)
    if (!key) continue
    const openId = str(mention?.id?.open_id)
    const userId = str(mention?.id?.user_id)
    const name = str(mention?.name)
    const all = isMentionAll(mention)
    const isBot = Boolean(bot) && (openId === bot || userId === bot)
    if (all) mentionAll = true
    if (isBot) mentionedBot = true
    // The bot's own mention is a trigger, not content: drop it so a group
    // message that only says "@bot" does not become a prompt.
    const replacement = isBot ? '' : all ? '@all' : name ? `@${name}` : ''
    if (out.includes(key)) out = out.split(key).join(replacement)
  }
  return { text: out.replace(/[ \t]+\n/g, '\n').trim(), mentionedBot, mentionAll }
}

/**
 * Normalizes one `im.message.receive_v1` event. Returns null when the payload
 * has no message to act on (unknown event type, missing ids, parse failure).
 */
export function normalizeInbound(event, { botOpenId = '' } = {}) {
  if (!event || typeof event !== 'object') return null
  const message = event.message
  if (!message || typeof message !== 'object') return null
  const messageId = str(message.message_id)
  const chatId = str(message.chat_id)
  if (!messageId || !chatId) return null

  const messageType = str(message.message_type) || 'unknown'
  const content = parseContent(messageType, message.content, { botOpenId })
  const mentions = Array.isArray(message.mentions) ? message.mentions : []
  const resolved = resolveMentions(content.text, mentions, botOpenId)

  const senderId = event.sender?.sender_id && typeof event.sender.sender_id === 'object' ? event.sender.sender_id : {}
  const createTime = Number(message.create_time)
  return {
    messageId,
    chatId,
    chatType: str(message.chat_type),
    messageType,
    createTimeMs: Number.isFinite(createTime) && createTime > 0 ? createTime : 0,
    senderType: str(event.sender?.sender_type),
    sender: {
      openId: str(senderId.open_id),
      userId: str(senderId.user_id),
      unionId: str(senderId.union_id),
    },
    text: resolved.text,
    media: content.media,
    mentionedBot: resolved.mentionedBot,
    mentionAll: resolved.mentionAll,
  }
}

/** The chat peer key. Both p2p and group chats are addressed by chat_id. */
export function peerKeyFor(chatId) {
  return `chat:${String(chatId ?? '')}`
}

/**
 * Group gate. `p2p` is always allowed (the DM policy already filtered the
 * sender); a group message is handled per policy — by default only when the bot
 * was mentioned (`mentioned_type`/open_id match, or `@_all`).
 */
export function groupPolicyAllows(policy, msg) {
  if (!msg) return false
  if (msg.chatType !== CHAT_TYPE_GROUP) return true
  const p = policy === 'all' || policy === 'off' ? policy : 'mention'
  if (p === 'off') return false
  if (p === 'all') return true
  return Boolean(msg.mentionedBot || msg.mentionAll)
}

/** True when the message was sent by a bot (never answer those — self-loop). */
export function isBotSender(msg, botOpenId) {
  if (!msg) return true
  if (msg.senderType === 'bot') return true
  const bot = str(botOpenId)
  return Boolean(bot) && msg.sender.openId === bot
}

/** Filename for an inbound resource that carries no name (images, stickers). */
export function fallbackMediaName(media, index) {
  const kind = media?.kind === 'image' ? 'image' : 'file'
  const sticker = media?.sticker ? 'sticker' : ''
  const audio = media?.audio ? 'voice' : ''
  const video = media?.video ? 'video' : ''
  const base = sticker || audio || video || kind
  const ext = base === 'image' ? '.png' : base === 'video' ? '.mp4' : base === 'voice' ? '.opus' : '.bin'
  return `${base}-${index}${ext}`
}

/** Strips anything a filesystem would reject (and keeps the extension). */
export function sanitizeFileName(name, fallback) {
  const base = String(name || '')
    .split(/[\\/]/)
    .pop()
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_')
    .trim()
  if (!base) return fallback
  if (base.length <= 120) return base
  // Clip the stem, not the suffix: losing `.pdf` also loses the file type for
  // every later step (upload route, artifact kind, the model's read tool).
  const dot = base.lastIndexOf('.')
  const ext = dot > 0 && base.length - dot <= 12 ? base.slice(dot) : ''
  return `${base.slice(0, 120 - ext.length)}${ext}`
}
