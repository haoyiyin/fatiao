// protocol.js — pure constants + codecs for the Telegram Bot API channel.
//
// No module-level mutable state: the pack is imported twice (main backend and
// extension worker) and the two instances must not share anything. Only pure
// functions and frozen constants live here.
//
// Protocol facts below were verified against the official Bot API reference on
// 2026-09-29 (https://core.telegram.org/bots/api + the per-method anchors named
// on each block). Field-level comments are the contract; do not "improve".

// ── Base endpoints ──

/** https://core.telegram.org/bots/api#making-requests — `https://api.telegram.org/bot<token>/<method>`. */
export const TELEGRAM_BASE_URL = 'https://api.telegram.org'
/** File downloads use the /file/ prefix of the same host, see fileDownloadUrl(). */
export const FILE_PATH_PREFIX = '/file/bot'

/** https://core.telegram.org/bots/api#sendmessage — "1-4096 characters after entities parsing". */
export const TEXT_LIMIT = 4096
/** https://core.telegram.org/bots/api#sendphoto — caption "0-1024 characters". */
export const CAPTION_LIMIT = 1024
/** https://core.telegram.org/bots/api#sendphoto — "The photo must be at most 10 MB in size". */
export const PHOTO_MAX_MB = 10
/** https://core.telegram.org/bots/api#senddocument — "Bots can currently send files of any type of up to 50 MB". */
export const UPLOAD_MAX_MB = 50
/** https://core.telegram.org/bots/api#getfile — "bots can download files of up to 20MB in size". */
export const DOWNLOAD_MAX_MB = 20

/** Plan default chunk size (under the 4096 hard limit, so an appended footer still fits). */
export const DEFAULT_CHUNK_CHARS = 3500
export const DEFAULT_CHUNK_DELAY_MS = 1200

/**
 * https://core.telegram.org/bots/api#sendchataction — "The status is set for 5
 * seconds or less", so the refresh tick must stay comfortably under 5s.
 */
export const TYPING_TICK_MS = 4500

/** Server-side long-poll hold time; the client deadline must exceed it (offset+1s slack). */
export const LONGPOLL_TIMEOUT_S = 30
export const LONGPOLL_CLIENT_TIMEOUT_MS = (LONGPOLL_TIMEOUT_S + 15) * 1000
export const API_TIMEOUT_MS = 30_000

/**
 * https://core.telegram.org/bots/api#getupdates — `allowed_updates` is a list of
 * update types; we act on new/edited messages and inline-keyboard callback queries.
 */
export const ALLOWED_UPDATES = Object.freeze(['message', 'edited_message', 'callback_query'])

/** Symbolic error codes (the wire codes stay on err.tgCode / err.httpStatus). */
export const E_RATE_LIMITED = 'E_TG_RATE_LIMITED'
export const E_TRANSIENT = 'E_TG_TRANSIENT'
export const E_PERMANENT = 'E_TG_PERMANENT'
/** Local refusal before any upload happens (size caps / not a file). */
export const E_MEDIA_TOO_LARGE = 'E_MEDIA_TOO_LARGE'

/** Commands the pack answers itself (never forwarded to the agent). */
export const COMMANDS = Object.freeze(['/new', '/reset', '/status', '/stop', '/help'])

// ── URLs ──

function trimBase(baseUrl) {
  const s = String(baseUrl || '').trim() || TELEGRAM_BASE_URL
  return s.replace(/\/+$/, '')
}

/** `POST {base}/bot<token>/<method>`. The token IS the path (Bot API design). */
export function apiUrl(baseUrl, token, method) {
  return `${trimBase(baseUrl)}/bot${String(token || '')}/${String(method || '')}`
}

/**
 * https://core.telegram.org/bots/api#getfile — the file "can then be downloaded
 * via the link https://api.telegram.org/file/bot<token>/<file_path>".
 */
export function fileDownloadUrl(baseUrl, token, filePath) {
  return `${trimBase(baseUrl)}${FILE_PATH_PREFIX}${String(token || '')}/${String(filePath || '').replace(/^\/+/, '')}`
}

// ── Response envelope ──

/**
 * https://core.telegram.org/bots/api#making-requests — "The response contains a
 * JSON object, which always has a Boolean field 'ok' ... In case of an
 * unsuccessful request, 'ok' equals False and the error is explained in the
 * 'description'. An Integer 'error_code' field is also returned ... Some errors
 * may also have an optional field 'parameters' of the type ResponseParameters"
 * (https://core.telegram.org/bots/api#responseparameters — `retry_after`: "the
 * number of seconds left to wait before the request can be repeated").
 */
export function unwrapApiResponse(res, op) {
  const status = Number(res?.status) || 0
  const json = res?.json
  if (json && json.ok === true) return json.result
  const tgCode = Number(json?.error_code) || (status >= 400 ? status : 0)
  const description = String(json?.description || res?.text || '').replace(/\s+/g, ' ').trim()
  const err = new Error(`telegram ${op || '?'} failed: ${tgCode || status || 'unknown'}${description ? ` ${description}` : ''}`)
  err.op = op
  err.tgCode = tgCode
  err.httpStatus = status
  err.description = description.slice(0, 300)
  err.retryAfter = Number(json?.parameters?.retry_after) || 0
  if (classifyTelegramFailure(err).kind === 'rate-limit') err.code = E_RATE_LIMITED
  else err.code = classifyTelegramFailure(err).kind === 'permanent' ? E_PERMANENT : E_TRANSIENT
  throw err
}

/**
 * Splits a failure into the three lanes the sender and the outbox care about:
 *   rate-limit — 429 (+ parameters.retry_after seconds); wait, retry ONCE
 *   transient  — 5xx / socket / client timeout; back off, retry a few times
 *   permanent  — 4xx (bad token, bot kicked, chat not found); never retry
 * Anything without a Telegram code and without an HTTP status is a transport
 * failure (DNS/socket reset) and therefore transient.
 */
export function classifyTelegramFailure(err) {
  const tgCode = Number(err?.tgCode) || 0
  const httpStatus = Number(err?.httpStatus) || 0
  if (tgCode === 429 || httpStatus === 429) {
    return { kind: 'rate-limit', retryAfterMs: (Number(err?.retryAfter) || 0) * 1000 }
  }
  if (tgCode >= 500 || httpStatus >= 500) return { kind: 'transient' }
  if (tgCode >= 400 || httpStatus >= 400) return { kind: 'permanent' }
  return { kind: 'transient' }
}

/** True for the client-side aborts that a long poll produces on an idle channel. */
export function isAbortLike(e) {
  const name = e?.name || e?.constructor?.name || ''
  return (
    name === 'AbortError' ||
    name === 'TimeoutError' ||
    e?.code === 'ABORT_ERR' ||
    e?.code === 'ETIMEDOUT' ||
    e?.code === 'UND_ERR_CONNECT_TIMEOUT' ||
    e?.code === 'UND_ERR_SOCKET'
  )
}

// ── Text chunking ──

const BOUNDARY_CHARS = ['\n', '。', '！', '？', '；', '.', '!', '?', ';', '，', ',', '、', ' ']

function isHighSurrogate(code) {
  return code >= 0xd800 && code <= 0xdbff
}

function isLowSurrogate(code) {
  return code >= 0xdc00 && code <= 0xdfff
}

/**
 * Cuts `to` back by one when it would fall between the two halves of a surrogate
 * pair: an emoji split across two Telegram messages renders as U+FFFD on both
 * sides (silent corruption, not just a cosmetic break). When backing off would
 * leave an empty chunk (to - from === 1) the pair is carried whole instead — one
 * character over the soft limit beats mangling it.
 */
function surrogateSafeCut(s, from, to) {
  if (to <= from || to >= s.length) return to
  if (!isHighSurrogate(s.charCodeAt(to - 1)) || !isLowSurrogate(s.charCodeAt(to))) return to
  return to - from > 1 ? to - 1 : to + 1
}

function lastBoundary(s, from, to) {
  let best = -1
  for (let i = to - 1; i >= from; i--) {
    if (BOUNDARY_CHARS.includes(s[i])) {
      best = i
      break
    }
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
  const raw = Math.max(1, Math.floor(Number(chars)) || DEFAULT_CHUNK_CHARS)
  const n = Math.min(raw, TEXT_LIMIT)
  if (s.length <= n) return [s]

  const out = []
  let i = 0
  while (i < s.length) {
    let end = Math.min(i + n, s.length)
    if (end < s.length) {
      const b = lastBoundary(s, i, end)
      if (b >= i) end = b + 1
    }
    // A boundary char is never half a pair, but a hard cut can land inside one.
    end = surrogateSafeCut(s, i, end)
    out.push(s.slice(i, end))
    i = end
  }
  return out
}

/** Captions are capped by the API; clip instead of failing the whole send. */
export function clipCaption(caption) {
  const s = String(caption ?? '')
  if (s.length <= CAPTION_LIMIT) return s
  const cut = surrogateSafeCut(s, 0, CAPTION_LIMIT - 1)
  return s.slice(0, cut) + '…'
}

// ── Dedupe ──

/** Time-windowed duplicate detector (update ids / message fingerprints). */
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

// ── Update normalization (pure) ──

/** True for a chat id that addresses a group-like chat (everything non-private). */
export function peerKeyForChat({ chatType, chatId, messageThreadId } = {}) {
  const kind = String(chatType) === 'private' ? 'chat' : 'group'
  const base = `${kind}:${String(chatId ?? '')}`
  // https://core.telegram.org/bots/api#message — `message_thread_id`: forum topic
  // or private chat with topics. Each topic is a separate conversation.
  const thread = Number(messageThreadId)
  return Number.isFinite(thread) && thread > 0 ? `${base}:t${thread}` : base
}

/** One fatiao session per (bot, chat [+ topic]). */
export function roomKey(botId, peerKey) {
  return `${String(botId)}|${String(peerKey)}`
}

/**
 * Inverse of peerKeyForChat — lets the outbox drain send to a peer it only knows
 * by key (the session file is not needed to address a chat). Returns null for a
 * malformed key so callers fail closed instead of sending to "undefined".
 */
export function parsePeerKey(peerKey) {
  const m = /^(chat|group):(-?\d+)(?::t(\d+))?$/.exec(String(peerKey ?? ''))
  if (!m) return null
  return {
    chatType: m[1] === 'chat' ? 'private' : 'group',
    chatId: m[2],
    messageThreadId: m[3] ? Number(m[3]) : 0,
  }
}

/** The message object carried by an update (new or edited). */
export function messageOf(update) {
  if (!update || typeof update !== 'object') return null
  const msg = update.message || update.edited_message
  return msg && typeof msg === 'object' ? msg : null
}

/** The callback_query object carried by an update, or null. */
export function callbackQueryOf(update) {
  if (!update || typeof update !== 'object') return null
  const cq = update.callback_query
  return cq && typeof cq === 'object' ? cq : null
}

/** https://core.telegram.org/bots/api#message — text for text messages, caption otherwise. */
export function textOf(message) {
  const t = message?.text
  if (typeof t === 'string' && t !== '') return t
  const c = message?.caption
  return typeof c === 'string' ? c : ''
}

/** Entities belong to text, caption_entities to captioned media. */
export function entitiesOf(message) {
  const list = typeof message?.text === 'string' ? message?.entities : message?.caption_entities
  return Array.isArray(list) ? list : []
}

/** Raw substring an entity covers (offsets are UTF-16 code units, like JS strings). */
export function entityText(text, entity) {
  const s = String(text ?? '')
  const offset = Number(entity?.offset)
  const length = Number(entity?.length)
  if (!Number.isFinite(offset) || !Number.isFinite(length) || offset < 0 || length <= 0) return ''
  return s.slice(offset, offset + length)
}

function isMentionOfBot(text, entity, botUsername) {
  const username = String(botUsername || '').replace(/^@/, '')
  if (!username) return false
  const type = String(entity?.type)
  if (type !== 'mention' && type !== 'bot_command') return false
  const raw = entityText(text, entity).trim()
  // https://core.telegram.org/bots/api#messageentity — bot_command: "/start@jobs_bot"
  if (type === 'bot_command' && !raw.includes('@')) return false
  const target = raw.replace(/^\//, '').split('@').pop().replace(/^@/, '').toLowerCase()
  return target === username.toLowerCase()
}

/**
 * True when a group message addresses this bot.
 *   groupPolicy 'off'      — never
 *   groupPolicy 'all'      — every message
 *   groupPolicy 'mention'  — @username mention, /command@username, a text_mention
 *                            of the bot id, or a reply to one of the bot's messages
 * A private chat never reaches this function (DM policy applies instead).
 */
export function isBotAddressed(message, { botUsername, botUserId, groupPolicy = 'mention' } = {}) {
  const policy = groupPolicy === 'off' ? 'off' : groupPolicy === 'all' ? 'all' : 'mention'
  if (policy === 'off') return false
  if (policy === 'all') return true
  // https://core.telegram.org/bots/api#message — `reply_to_message` carries the
  // bot's own message when the user answers it.
  const repliedFrom = message?.reply_to_message?.from
  if (repliedFrom && botUserId && String(repliedFrom.id) === String(botUserId)) return true
  const text = textOf(message)
  for (const entity of entitiesOf(message)) {
    if (String(entity?.type) === 'text_mention') {
      const id = String(entity?.user?.id ?? '')
      if (botUserId && id === String(botUserId)) return true
      continue
    }
    if (isMentionOfBot(text, entity, botUsername)) return true
  }
  return false
}

/**
 * Removes the bot's @username (and /cmd@username suffix) from the text so the
 * agent does not receive addressing noise. Entity ranges come from the original
 * string, so cut from the end backwards.
 */
export function stripBotMention(text, { botUsername, botUserId, entities } = {}) {
  const s = String(text ?? '')
  const cuts = []
  for (const entity of Array.isArray(entities) ? entities : []) {
    const type = String(entity?.type)
    const raw = entityText(s, entity)
    if (type === 'mention' && isMentionOfBot(s, entity, botUsername)) cuts.push([Number(entity.offset), Number(entity.length)])
    else if (type === 'text_mention' && botUserId && String(entity?.user?.id ?? '') === String(botUserId)) {
      cuts.push([Number(entity.offset), Number(entity.length)])
    } else if (type === 'bot_command' && raw.includes('@') && isMentionOfBot(s, entity, botUsername)) {
      // "/new@MyBot" → "/new": keep the command, drop only the suffix.
      const at = raw.indexOf('@')
      cuts.push([Number(entity.offset) + at, Number(entity.length) - at])
    }
  }
  if (cuts.length === 0) return s
  cuts.sort((a, b) => b[0] - a[0])
  let out = s
  for (const [offset, length] of cuts) {
    if (!Number.isFinite(offset) || !Number.isFinite(length) || offset < 0 || length <= 0) continue
    out = out.slice(0, offset) + out.slice(offset + length)
  }
  return out.replace(/[ \t]{2,}/g, ' ').trim()
}

/** Parses "/new@MyBot" → { command: '/new', arg: '' }. Case-insensitive, like the API. */
export function parseCommand(text) {
  const s = String(text ?? '').trim()
  if (!s.startsWith('/')) return null
  const [head, ...rest] = s.split(/\s+/)
  const command = String(head).split('@')[0].toLowerCase()
  if (!COMMANDS.includes(command)) return null
  return { command, arg: rest.join(' ') }
}

// ── Inbound media (pure descriptors; downloading happens in outbound.js) ──

const MEDIA_EXTS = {
  'image/jpeg': '.jpg',
  'image/png': '.png',
  'image/gif': '.gif',
  'image/webp': '.webp',
  'audio/mpeg': '.mp3',
  'audio/ogg': '.ogg',
  'audio/mp4': '.m4a',
  'video/mp4': '.mp4',
  'application/pdf': '.pdf',
}

function extFromMime(mime, fallback) {
  return MEDIA_EXTS[String(mime || '').toLowerCase()] || fallback
}

/** Largest PhotoSize of a message (`photo` is an array of sizes). */
function largestPhoto(sizes) {
  let best = null
  for (const p of Array.isArray(sizes) ? sizes : []) {
    if (!p || typeof p.file_id !== 'string') continue
    const area = (Number(p.width) || 0) * (Number(p.height) || 0)
    const bestArea = best ? (Number(best.width) || 0) * (Number(best.height) || 0) : -1
    const size = Number(p.file_size) || 0
    const bestSize = best ? Number(best.file_size) || 0 : -1
    if (area > bestArea || (area === bestArea && size > bestSize)) best = p
  }
  return best
}

/**
 * Normalizes the media attachments of one message into download descriptors.
 * Field names verified per object anchor in the Bot API reference
 * (Document/file_name, Voice, Audio, Video, Sticker, PhotoSize).
 */
export function inboundMedia(message) {
  const out = []
  const push = (kind, label, payload, name, ext, contentType) => {
    if (!payload || typeof payload.file_id !== 'string' || !payload.file_id) return
    out.push({
      kind,
      label,
      fileId: payload.file_id,
      uniqueId: String(payload.file_unique_id || ''),
      name: name || `${kind}-${String(payload.file_unique_id || out.length + 1)}${ext}`,
      size: Number(payload.file_size) || 0,
      contentType,
    })
  }
  const photo = largestPhoto(message?.photo)
  if (photo) push('photo', '[图片]', photo, '', '.jpg', 'image/jpeg')
  if (message?.document) {
    push('document', '[文件]', message.document, String(message.document.file_name || ''), '.bin', message.document.mime_type)
  }
  if (message?.voice) push('voice', '[语音]', message.voice, '', '.ogg', message.voice.mime_type || 'audio/ogg')
  if (message?.audio) {
    const a = message.audio
    const ext = extFromMime(a.mime_type, '.mp3')
    push('audio', '[音频]', a, String(a.file_name || ''), ext, a.mime_type)
  }
  if (message?.video) {
    const v = message.video
    push('video', '[视频]', v, String(v.file_name || ''), extFromMime(v.mime_type, '.mp4'), v.mime_type)
  }
  if (message?.sticker) push('sticker', '[贴纸]', message.sticker, '', '.webp', 'image/webp')
  if (message?.animation) {
    const an = message.animation
    push('animation', '[动画]', an, String(an.file_name || ''), extFromMime(an.mime_type, '.mp4'), an.mime_type)
  }
  return out
}

/** Human-readable media summary used when a message carries no text at all. */
export function mediaGoalLabel(media) {
  return (Array.isArray(media) ? media : []).map((m) => `${m.label} ${m.name}`).join('；')
}

/** Local `YYYYMMDDHHmmss` — title for a first message that carries no text. */
export function clockTitle(now = new Date()) {
  const p = (n) => String(n).padStart(2, '0')
  return `${now.getFullYear()}${p(now.getMonth() + 1)}${p(now.getDate())}${p(now.getHours())}${p(now.getMinutes())}${p(now.getSeconds())}`
}

// ── multipart/form-data ──

/**
 * https://core.telegram.org/bots/api#making-requests — "multipart/form-data (use
 * to upload files)"; "application/json (except for uploading files)". The body is
 * built here as a Buffer so it can travel through http.js's single injectable
 * transport (its bodyOf() passes strings/Buffers through untouched; FormData
 * would be JSON-stringified).
 */
export function buildMultipart(parts, boundary) {
  const chunks = []
  for (const part of Array.isArray(parts) ? parts : []) {
    const name = String(part?.name ?? '')
    if (!name) continue
    const filename = part?.filename ? String(part.filename).replace(/["\r\n]/g, '_') : ''
    const header =
      `--${boundary}\r\n` +
      `Content-Disposition: form-data; name="${name}"` +
      (filename ? `; filename="${filename}"` : '') +
      `\r\n` +
      (part?.contentType ? `Content-Type: ${part.contentType}\r\n` : '') +
      `\r\n`
    chunks.push(Buffer.from(header, 'utf8'))
    chunks.push(Buffer.isBuffer(part?.value) ? part.value : Buffer.from(String(part?.value ?? ''), 'utf8'))
    chunks.push(Buffer.from('\r\n', 'utf8'))
  }
  chunks.push(Buffer.from(`--${boundary}--\r\n`, 'utf8'))
  return Buffer.concat(chunks)
}

/** Random multipart boundary (crypto is not I/O; no module state). */
export function randomBoundary() {
  return `----Fatiao${Buffer.from(String(Math.random())).toString('hex').slice(2, 18)}${Date.now().toString(36)}`
}

// ── Credentials ──

/**
 * Shape of a BotFather token: `<bot id>:<secret>` (the secret is a base64url-ish
 * string). Checked before any request so an obviously wrong paste fails with a
 * readable message instead of a 401 round-trip.
 */
export const TOKEN_RE = /^\d{5,16}:[A-Za-z0-9_-]{25,}$/

export function isTelegramToken(token) {
  return TOKEN_RE.test(String(token ?? '').trim())
}

/** Masks a token for the UI: keep the bot id, hide the secret entirely. */
export function maskToken(token) {
  const s = String(token ?? '')
  if (!s) return ''
  const colon = s.indexOf(':')
  if (colon <= 0) return '••••'
  return `${s.slice(0, colon)}:••••`
}
