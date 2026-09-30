// protocol.js — pure constants + codecs for the QQ channel pack.
//
// The channel is the OFFICIAL QQ Bot open platform (API v2): an outbound
// WebSocket gateway plus an HTTPS OpenAPI. No third-party client, no personal
// account login, no ban risk — the bot is a QQ open-platform app the user
// creates at q.qq.com (AppID + AppSecret).
//
// No module-level mutable state: this module is imported twice (main-process
// backend and the pi-extension, possibly inside a sandbox worker) and the two
// instances must not share anything. Only pure functions and frozen constants.
//
// Sources (all fetch-verified 2026-09-29):
//   token + `Authorization: QQBot {token}`
//     https://bot.q.qq.com/wiki/develop/api-v2/dev-prepare/interface-framework/api-use.html
//   gateway opcodes / Identify token `QQBot {accessToken}` / intents
//     https://bot.q.qq.com/wiki/develop/api-v2/dev-prepare/interface-framework/event-emit.html
//   passive windows (c2c 60min·4 replies, group 5min·5 replies), freq limits, dedupe
//     https://bot.q.qq.com/wiki/develop/api-v2/server-inter/message/overview.html
//   send body / msg_seq / input_notify / error table
//     https://bot.q.qq.com/wiki/develop/api-v2/autogen/api/v2_users_user_openid_messages.post.html
//     https://bot.q.qq.com/wiki/develop/api-v2/autogen/api/v2_groups_group_openid_messages.post.html
//   media types + soft/hard limits + chunked upload flow
//     https://bot.q.qq.com/wiki/develop/api-v2/server-inter/message/rich-media.html
//     https://bot.q.qq.com/wiki/develop/api-v2/autogen/api/v2_users_user_openid_files.post.html
//     https://bot.q.qq.com/wiki/develop/api-v2/autogen/api/v2_users_user_id_upload_prepare.post.html
//   event fields (msg_idx dedupe, attachments, quoted msg_elements)
//     https://bot.q.qq.com/wiki/develop/api-v2/autogen/event/c2c_message_create.html
//   Tencent's own client `@tencent-connect/qqbot-nodejs@1.0.4` (dist/protocol/**)
//   was read as a cross-check where the docs leave a gap (msg_seq generation,
//   5 MB base64→chunked threshold, 20 MB one-shot cap, close-code policy,
//   COS PUT headers). The bot's official companion plugin
//   `tencent-connect/openclaw-qqbot` uses the same client.

// ── Endpoints ──

/** Default OpenAPI host (official docs). Tencent's SDK also accepts the older
 *  `https://bots.qq.com` for the token endpoint; both answered identically when
 *  probed, so this stays user-overridable in the pack settings. */
export const QQ_DEFAULT_BASE_URL = 'https://api.bot.qq.com'
export const EP_TOKEN = '/app/getAppAccessToken'
export const EP_GATEWAY = '/gateway'

export function messagePath(scope, peer) {
  return scope === 'group' ? `/v2/groups/${peer}/messages` : `/v2/users/${peer}/messages`
}
export function mediaPath(scope, peer) {
  return scope === 'group' ? `/v2/groups/${peer}/files` : `/v2/users/${peer}/files`
}
export function uploadPreparePath(scope, peer) {
  return scope === 'group' ? `/v2/groups/${peer}/upload_prepare` : `/v2/users/${peer}/upload_prepare`
}
export function uploadPartFinishPath(scope, peer) {
  return scope === 'group'
    ? `/v2/groups/${peer}/upload_part_finish`
    : `/v2/users/${peer}/upload_part_finish`
}

// ── Gateway protocol ──

/** GROUP_AND_C2C_EVENT (1 << 25) covers C2C_MESSAGE_CREATE, GROUP_AT_MESSAGE_CREATE,
 *  GROUP_MESSAGE_CREATE and the friend/group lifecycle events. Channel (guild)
 *  events are deliberately NOT subscribed (PUBLIC_GUILD_MESSAGES = 1 << 30) —
 *  this pack only speaks QQ single chat and groups. */
export const INTENT_GROUP_AND_C2C = 1 << 25

export const GatewayOp = Object.freeze({
  DISPATCH: 0,
  HEARTBEAT: 1,
  IDENTIFY: 2,
  RESUME: 6,
  RECONNECT: 7,
  INVALID_SESSION: 9,
  HELLO: 10,
  HEARTBEAT_ACK: 11,
})

/** Close codes the gateway uses. 4914/4915 are terminal (bot offline or banned). */
export const GatewayCloseCode = Object.freeze({
  NORMAL: 1000,
  AUTH_FAILED: 4004,
  INVALID_SESSION: 4006,
  SEQ_OUT_OF_RANGE: 4007,
  RATE_LIMITED: 4008,
  SESSION_TIMEOUT: 4009,
  INSUFFICIENT_INTENTS: 4914,
  DISALLOWED_INTENTS: 4915,
})

/** Events this pack reacts to. Anything else is logged and ignored. */
export const MSG_EVENTS = Object.freeze(['C2C_MESSAGE_CREATE', 'GROUP_AT_MESSAGE_CREATE', 'GROUP_MESSAGE_CREATE'])

// ── Message protocol ──

export const MSG_TEXT = 0
export const MSG_MARKDOWN = 2
export const MSG_INPUT_NOTIFY = 6
export const MSG_MEDIA = 7

/** Media file types accepted by the upload endpoint. */
export const FILE_TYPE_IMAGE = 1
export const FILE_TYPE_VIDEO = 2
export const FILE_TYPE_VOICE = 3
export const FILE_TYPE_FILE = 4

export const FILE_TYPE_LABEL = Object.freeze({ 1: 'image', 2: 'video', 3: 'voice', 4: 'file' })

export const DEFAULT_CHUNK_CHARS = 1500
export const DEFAULT_CHUNK_DELAY_MS = 1200

/**
 * How many passive replies one inbound message buys, and for how long.
 *
 * The overview page says c2c 60 min / 4 replies and group 5 min / 5 replies;
 * the send-API field description says `msg_id` is only valid for 5 minutes.
 * The two disagree, so this pack uses the SMALLER window: past it the reply is
 * sent as an active message (which still lands, subject to the active-message
 * frequency quota) instead of failing with 40034005 / 40034128.
 */
export const PASSIVE_LIMIT = Object.freeze({ c2c: 4, group: 5 })
export const PASSIVE_WINDOW_MS = Object.freeze({ c2c: 5 * 60 * 1000, group: 5 * 60 * 1000 })

/** `input_notify` is C2C-only and the platform caps the duration at 60s. */
export const INPUT_NOTIFY_SECONDS = 60

/**
 * One-shot (`file_data` base64) vs chunked upload, and the absolute ceiling.
 * 20 MB is Tencent's `MAX_UPLOAD_SIZE`; 5 MB is their `LARGE_FILE_THRESHOLD`
 * (above it the official client switches to the chunked path). The docs do not
 * state a `file_data` limit at all — the SDK numbers are the only real source.
 */
export const BASE64_UPLOAD_MAX_BYTES = 20 * 1024 * 1024
export const CHUNKED_THRESHOLD_BYTES = 5 * 1024 * 1024
/** Hard platform ceiling for one upload (docs: 硬限制 200MB, SDK clamp 100MB). */
export const UPLOAD_HARD_MAX_BYTES = 100 * 1024 * 1024
/** Chunk size used when the server does not hand one back (docs: 默认 5MB). */
export const DEFAULT_BLOCK_SIZE = 5 * 1024 * 1024
/** md5_10m = md5 of the first 10_002_432 bytes (docs, verbatim constant). */
export const MD5_10M_BYTES = 10_002_432

/**
 * Per-message text ceiling. The platform does not document a number; its error
 * table has 40054007 消息长度超限 / 40054018 消息过长或异常, and a community
 * measurement puts the truncation point at roughly 4000 characters
 * (https://github.com/AstrBotDevs/AstrBot/issues/9591). The default chunk size
 * stays far below that on purpose — a chunk that is rejected loses the reply.
 */
export const TEXT_HARD_LIMIT = 4000

// ── Error classification ──

/** Codes that mean "back off and try again later", never "this message is bad". */
export const RATE_LIMIT_CODES = Object.freeze(new Set([
  40034100, // 主动消息发送超过频控限制
  40093002, // 超过今天发送文件容量上限
  11244, // 频率限制（通用错误码表）
]))

/** Passive reply no longer possible: the msg_id expired or was refused. */
export const PASSIVE_EXPIRED_CODES = Object.freeze(new Set([
  304103, // 消息ID已过期，不能回复
  40034005, // 回复消息msg_id已过期
  40034024, // 请求参数msg_id无效或越权
  40034025, // 请求参数event_id无效
  40034026, // 请求参数event_id已过期
  40034027, // 该事件不支持回复消息
  40034128, // 被动回复时间或次数超限
]))

/** Same msg_id + msg_seq already delivered — the send DID succeed once. */
export const DUPLICATE_CODES = Object.freeze(new Set([40054005]))

/** Deterministic failures: retrying cannot help, the reason must reach the user. */
export const TERMINAL_CODES = Object.freeze(new Map([
  [40054004, 'no-friend'], // 无好友关系
  [40054013, 'rejected'], // 用户拒收消息
  [40054006, 'invalid'], // 验证好友关系失败
  [40034101, 'not-group-member'],
  [40054003, 'not-group-member'],
  [40054002, 'muted'], // 机器人被禁言
  [850018, 'muted'],
  [40054010, 'invalid'], // 不允许发送URL
  [40054016, 'invalid'], // 机器人已下线
  [22006, 'invalid'], // 消息类型与内容不匹配
  [304061, 'invalid'],
  [340069, 'invalid'],
  [850019, 'invalid'], // 不支持的文件格式
  [850031, 'too-large'],
  [40054007, 'too-long'],
  [40054018, 'too-long'],
  [40034006, 'rejected'], // 消息内容违规 — the same content will be refused again
  [40034105, 'rejected'], // 主动消息发送失败，无权限（用户关掉了主动消息 / 机器人无权限）
]))

/** Transient server-side failures — retry with backoff. */
export const TRANSIENT_CODES = Object.freeze(new Set([
  50055001, 50055002, 50055006, 40034004, 850027, 40093001, 850026, 10000, 11253,
]))

export const ERR_AUTH = 'auth'
export const ERR_RATE_LIMIT = 'rate-limit'
export const ERR_PASSIVE_EXPIRED = 'passive-expired'
export const ERR_DUPLICATE = 'duplicate'
export const ERR_TOO_LONG = 'too-long'
export const ERR_INVALID = 'invalid'
export const ERR_TRANSIENT = 'transient'
export const ERR_UNKNOWN = 'unknown'
export const ERR_MEDIA_TOO_LARGE = 'E_MEDIA_TOO_LARGE'
export const ERR_MEDIA_NOT_FILE = 'E_MEDIA_NOT_FILE'
/** Terminal, user-actionable failures carry one of: no-friend / rejected /
 *  not-group-member / muted / too-large / too-long / invalid. They are not
 *  retryable, so the outbox must not age them out silently. */
export const TERMINAL_REASONS = Object.freeze(new Set([
  'no-friend', 'rejected', 'not-group-member', 'muted', 'too-large', 'too-long', 'invalid',
]))

/** Lanes this pack emits itself (used to keep an already-classified error). */
export const RETRY_LANES = Object.freeze(new Set([
  ERR_AUTH, ERR_RATE_LIMIT, ERR_PASSIVE_EXPIRED, ERR_DUPLICATE, ERR_TOO_LONG, ERR_INVALID, ERR_TRANSIENT,
]))

/**
 * Maps a transport/business error to one of the ERR_* lanes above.
 * `e` may carry `status` (HTTP), `bizCode` (QQ `code` field), or a lane this pack
 * already classified (`e.lane` / `e.code`) — all three funnel through here so
 * every caller agrees.
 */
export function classifyError(e) {
  // Already classified (outbound stamps the lane after exhausting its retries):
  // keep it, or a re-classification would erase the retry decision.
  const own = typeof e?.lane === 'string' ? e.lane : typeof e?.code === 'string' ? e.code : ''
  if (TERMINAL_REASONS.has(own) || RETRY_LANES.has(own)) return own
  const status = Number(e?.status)
  if (status === 401 || status === 403) return ERR_AUTH
  if (status === 429) return ERR_RATE_LIMIT
  if (status >= 500 && status < 600) return ERR_TRANSIENT
  const code = Number(e?.bizCode ?? e?.code_)
  if (Number.isFinite(code)) {
    if (code === 401 || code === 403 || code === 11244) {
      // 11244 is the generic frequency-limit code; 401/403 mean the token is bad.
      return code === 11244 ? ERR_RATE_LIMIT : ERR_AUTH
    }
    if (RATE_LIMIT_CODES.has(code)) return ERR_RATE_LIMIT
    if (PASSIVE_EXPIRED_CODES.has(code)) return ERR_PASSIVE_EXPIRED
    if (DUPLICATE_CODES.has(code)) return ERR_DUPLICATE
    const terminal = TERMINAL_CODES.get(code)
    if (terminal) return terminal
    if (TRANSIENT_CODES.has(code)) return ERR_TRANSIENT
  }
  // Network-ish failures (undici `fetch failed`, ECONNRESET, client timeout).
  const name = e?.name || ''
  if (name === 'AbortError' || name === 'TimeoutError') return ERR_TRANSIENT
  if (e?.cause?.code) return ERR_TRANSIENT
  if (e?.code && typeof e.code === 'string') {
    if (/^(E_|UND_ERR|ETIMEDOUT|ECONN)/.test(e.code)) {
      return e.code === 'E_MEDIA_TOO_LARGE' || e.code === 'E_MEDIA_NOT_FILE' ? ERR_INVALID : ERR_TRANSIENT
    }
  }
  return ERR_UNKNOWN
}

/** True when a failed send may be retried without burning the outbox entry. */
export function isRetryWithoutAttempt(e) {
  const lane = classifyError(e)
  return lane === ERR_RATE_LIMIT || lane === ERR_TRANSIENT
}

// ── Text chunking ──

const BOUNDARY_CHARS = ['\n', '。', '！', '？', '；', '.', '!', '?', ';', '，', ',', '、', ' ']

function lastBoundary(s, from, to) {
  let best = -1
  for (let i = to - 1; i >= from; i--) {
    if (BOUNDARY_CHARS.includes(s[i])) { best = i; break }
  }
  return best
}

/**
 * Splits text into chunks of at most `chars` characters, preferring paragraph
 * and sentence boundaries and falling back to a hard split. Never returns an
 * empty chunk and never drops a character (concat === input).
 */
export function chunkText(text, chars) {
  const s = String(text ?? '')
  if (s.length === 0) return []
  const n = Math.max(1, Math.floor(Number(chars)) || DEFAULT_CHUNK_CHARS)
  if (s.length <= n) return [s]

  const out = []
  let i = 0
  while (i < s.length) {
    let end = Math.min(i + n, s.length)
    if (end < s.length) {
      const b = lastBoundary(s, i, end)
      if (b >= i) end = b + 1
      // Never cut a surrogate pair in half: the lone half renders as a
      // replacement character in QQ (and JSON-escapes to a broken glyph).
      else if (end - 1 > i && (s.charCodeAt(end - 1) & 0xfc00) === 0xd800) end -= 1
    }
    out.push(s.slice(i, end))
    i = end
  }
  return out
}

/**
 * Splits a reply into sendable chunks and decides which ones may ride the
 * passive reply (msg_id) and which must go out as active messages.
 *
 * The platform allows only PASSIVE_LIMIT[scope] replies per inbound message —
 * chunking counts. Beyond that budget the remainder still goes out, as active
 * messages, subject to the bot's active-message quota. Never silently drops a
 * chunk.
 */
export function planChunks(text, { chars, scope = 'c2c' } = {}) {
  const chunks = chunkText(text, chars)
  const passive = PASSIVE_LIMIT[scope] ?? PASSIVE_LIMIT.c2c
  return chunks.map((t, i) => ({ text: t, passive: i < passive, index: i + 1 }))
}

// ── Inbound normalization ──

/** `message_scene.ext` is a string array of `key=value` pairs. */
export function sceneExt(d) {
  const out = {}
  const raw = d?.message_scene?.ext
  if (!Array.isArray(raw)) return out
  for (const entry of raw) {
    const s = String(entry ?? '')
    const eq = s.indexOf('=')
    if (eq <= 0) continue
    out[s.slice(0, eq)] = s.slice(eq + 1)
  }
  return out
}

/** Recursively collects text out of a quoted message (`message_type = 103`). */
export function quotedText(elements) {
  if (!Array.isArray(elements)) return ''
  const parts = []
  for (const el of elements) {
    if (typeof el?.content === 'string' && el.content.trim()) parts.push(el.content.trim())
    else {
      const nested = quotedText(el?.msg_elements)
      if (nested) parts.push(nested)
    }
  }
  return parts.filter(Boolean).join('\n')
}

/** Attachments arrive as an array of {url, filename, size, content_type, …}. */
export function normalizeAttachments(list) {
  if (!Array.isArray(list)) return []
  const out = []
  for (const a of list) {
    const url = typeof a?.url === 'string' ? a.url : ''
    if (!url) continue
    out.push({
      url,
      filename: typeof a?.filename === 'string' ? a.filename : '',
      size: Number(a?.size) || 0,
      contentType: typeof a?.content_type === 'string' ? a.content_type : '',
      voiceWavUrl: typeof a?.voice_wav_url === 'string' ? a.voice_wav_url : '',
      asrReferText: typeof a?.asr_refer_text === 'string' ? a.asr_refer_text : '',
    })
  }
  return out
}

/**
 * Normalizes a gateway event body into the pack's own shape, or null when the
 * event is not an inbound message this pack should route.
 */
export function normalizeEvent(type, d) {
  const evType = String(type ?? '')
  if (!MSG_EVENTS.includes(evType)) return null
  if (!d || typeof d !== 'object') return null
  // Messages authored by another bot never reach a human reply queue.
  if (d.author?.bot === true) return null

  const scope = evType === 'C2C_MESSAGE_CREATE' ? 'c2c' : 'group'
  const groupOpenid = typeof d.group_openid === 'string' ? d.group_openid : ''
  const userOpenid = typeof d.author?.user_openid === 'string' ? d.author.user_openid : ''
  const memberOpenid = typeof d.author?.member_openid === 'string' ? d.author.member_openid : ''
  if (scope === 'c2c' && !userOpenid) return null
  if (scope === 'group' && !groupOpenid) return null

  const ext = sceneExt(d)
  const messageType = Number(d.message_type) || 0
  const bodyText = typeof d.content === 'string' ? d.content : ''
  // message_type 103 = a quoted reply: the quoted body lives in msg_elements.
  const quoted = messageType === 103 ? quotedText(d.msg_elements) : ''
  const text = quoted ? `${bodyText}${bodyText ? '\n' : ''}[引用] ${quoted}` : bodyText

  const timestamp = Date.parse(String(d.timestamp ?? ''))
  return {
    type: evType,
    scope,
    peer: scope === 'c2c' ? `u:${userOpenid}` : `g:${groupOpenid}`,
    // The id used for allowlists: c2c → user_openid, group → member_openid.
    authorId: scope === 'c2c' ? userOpenid : memberOpenid || userOpenid,
    groupOpenid,
    msgId: String(d.id ?? ''),
    msgIdx: String(ext.msg_idx ?? ''),
    refMsgIdx: String(ext.ref_msg_idx ?? ''),
    messageType,
    text,
    attachments: normalizeAttachments(d.attachments),
    timestamp: Number.isFinite(timestamp) ? timestamp : 0,
    // The gateway stamps arrival; the platform timestamp is RFC3339 +08:00.
    receivedAt: Date.now(),
  }
}

/**
 * Dedupe key. The official docs require de-duplicating on `msg_id` because the
 * same id may be pushed more than once; `msg_idx` disambiguates the redelivery.
 */
export function dedupeKey(ev) {
  const idx = String(ev?.msgIdx ?? '')
  return `${ev?.msgId ?? ''}|${idx}`
}

// ── msg_seq ──

/**
 * Next `msg_seq` for a passive reply.
 *
 * The platform treats `msg_id + msg_seq` as the idempotency key: the same pair
 * sent twice fails with 40054005, while a new seq is accepted as the next reply
 * to that message. Tencent's own client uses a random seq per attempt; a
 * monotonic counter is equivalent here (this pack serializes its own sends per
 * room) and lets the selfcheck assert ordering.
 */
export function nextMsgSeq(prev) {
  const n = Number(prev)
  if (!Number.isFinite(n) || n <= 0 || n >= 65535) return 1
  return Math.trunc(n) + 1
}

// ── File type detection ──

const IMAGE_EXT = new Set(['jpg', 'jpeg', 'png'])
const VIDEO_EXT = new Set(['mp4'])

/**
 * Maps a path to the upload `file_type`.
 *
 * The upload endpoint accepts **png/jpg** as an image, **mp4** as a video and
 * **silk** as voice; everything else must ride as a plain file (file_type 4),
 * which the platform accepts for any format. Audio therefore goes out as a
 * FILE, never as a voice message — transcoding to silk is out of scope.
 */
export function mediaFileTypeForPath(filePath) {
  const name = String(filePath ?? '')
  const dot = name.lastIndexOf('.')
  const ext = dot >= 0 ? name.slice(dot + 1).toLowerCase() : ''
  if (IMAGE_EXT.has(ext)) return FILE_TYPE_IMAGE
  if (VIDEO_EXT.has(ext)) return FILE_TYPE_VIDEO
  return FILE_TYPE_FILE
}

/** Local `YYYYMMDDHHmmss` — title for a first message that carries no text. */
export function clockTitle(now = new Date()) {
  const p = (n) => String(n).padStart(2, '0')
  return `${now.getFullYear()}${p(now.getMonth() + 1)}${p(now.getDate())}${p(now.getHours())}${p(now.getMinutes())}${p(now.getSeconds())}`
}

// ── Dedupe window ──

/** Time-windowed duplicate detector (message ids and content fingerprints). */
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

/** Declared capabilities of this surface (single chat + group @-mention). */
export const SURFACE_CAPS = Object.freeze({
  editable: false,
  buttons: 0,
  cards: false,
  markdown: 'plain', // msg_type 2 exists but needs a platform-approved template
  typing: true, // msg_type 6, C2C only
  maxFileMB: 20,
  textChunk: Object.freeze({ chars: DEFAULT_CHUNK_CHARS, delayMs: DEFAULT_CHUNK_DELAY_MS }),
})
