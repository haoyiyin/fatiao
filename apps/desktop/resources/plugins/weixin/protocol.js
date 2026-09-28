// protocol.js — pure constants + codecs for the WeChat (iLink) channel.
//
// No module-level mutable state: the pack is imported twice (main backend and
// pi-extension worker) and the two instances must not share anything. Only
// pure functions and frozen constants live here.
//
// Protocol facts mirror the authoritative shape of Tencent's
// @tencent-weixin/openclaw-weixin package (MIT) and the documented iLink bot
// endpoints. Field-level comments below are the contract; do not "improve".

// ── Base endpoints ──

export const ILINK_BASE_URL = 'https://ilinkai.weixin.qq.com'
export const CDN_BASE_URL = 'https://novac2c.cdn.weixin.qq.com/c2c'

export const EP_GET_BOT_QRCODE = '/ilink/bot/get_bot_qrcode'
export const EP_GET_QRCODE_STATUS = '/ilink/bot/get_qrcode_status'
export const EP_GET_UPDATES = '/ilink/bot/getupdates'
export const EP_SEND_MESSAGE = '/ilink/bot/sendmessage'
export const EP_GET_CONFIG = '/ilink/bot/getconfig'
export const EP_SEND_TYPING = '/ilink/bot/sendtyping'
export const EP_GET_UPLOAD_URL = '/ilink/bot/getuploadurl'
export const EP_NOTIFY_START = '/ilink/bot/msg/notifystart'
export const EP_NOTIFY_STOP = '/ilink/bot/msg/notifystop'

// ── App identity ──

/** iLink application id. */
export const APP_ID = 'bot'
/** Official package version whose wire shape we mirror. */
export const CHANNEL_VERSION = '2.4.9'

/** Packs a semver triple into the uint32 iLink-App-ClientVersion header. */
export function buildAppClientVersion(major, minor, patch) {
  const m = Number(major) || 0
  const n = Number(minor) || 0
  const p = Number(patch) || 0
  return (((m & 0xff) << 16) | ((n & 0xff) << 8) | (p & 0xff)) >>> 0
}

export const APP_CLIENT_VERSION = buildAppClientVersion(2, 4, 9)

// ── Wire enums ──

export const ITEM_TEXT = 1
export const ITEM_IMAGE = 2
export const ITEM_VOICE = 3
export const ITEM_FILE = 4
export const ITEM_VIDEO = 5

export const MEDIA_IMAGE = 1
export const MEDIA_VIDEO = 2
export const MEDIA_FILE = 3
export const MEDIA_VOICE = 4

/** Token expired: official clients pause for one hour and require re-scan. */
export const ERR_TOKEN_EXPIRED = -14
/** Rate limited: back off and trip the circuit breaker. */
export const ERR_RATE_LIMIT = -2
/**
 * iLink reuses `-2` for a STALE SESSION (not a frequency limit) and marks it
 * only in the message text. Sending with a context token the server no longer
 * recognizes answers exactly one of these; the fix is a tokenless re-send, not
 * a backoff (see outbound.js `sendMessageWithRetry`).
 */
export const STALE_SESSION_ERRMSGS = ['unknown error', 'prepare failed']
/**
 * Terminal stale-session failure: iLink will not prepare a bot-initiated send
 * until this peer messages the bot again. Deterministic, so it is never retried
 * hot and never enters the rate-limit lane (see the outbox drain).
 */
export const ERR_SESSION_NOT_READY = 'E_SESSION_NOT_READY'

/** Default text chunking (conservative; upstream hard limit is 4000). */
export const DEFAULT_CHUNK_CHARS = 1800
export const DEFAULT_CHUNK_DELAY_MS = 1500

export const BOT_AGENT_FALLBACK = 'Fatiao/1.0.0'

// ── Headers / base_info ──

/** Random uint32 suitable for the X-WECHAT-UIN header. */
export function randomUin() {
  return Math.floor(Math.random() * 0x1_0000_0000) >>> 0
}

function uinFor(uin) {
  const n = Number.isFinite(uin) ? Math.floor(uin) >>> 0 : randomUin()
  return Buffer.from(String(n), 'utf8').toString('base64')
}

/**
 * Builds the shared request headers. iLink requires all of these on POST;
 * `Authorization` is only present once we hold a bot token.
 */
export function buildHeaders({ token, uin } = {}) {
  const headers = {
    'iLink-App-Id': APP_ID,
    'iLink-App-ClientVersion': String(APP_CLIENT_VERSION),
    'Content-Type': 'application/json',
    AuthorizationType: 'ilink_bot_token',
    'X-WECHAT-UIN': uinFor(uin),
  }
  if (token) headers.Authorization = `Bearer ${token}`
  return headers
}

/** Normalizes a bot_agent string to the `product/version[(comment)]` syntax. */
export function sanitizeBotAgent(raw) {
  const s = typeof raw === 'string' ? raw.trim() : ''
  if (!s || s.length > 32) return BOT_AGENT_FALLBACK
  if (!/^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+(?:\([^()]*\))?$/.test(s)) return BOT_AGENT_FALLBACK
  return s
}

/** The `base_info` block appended to every POST body. */
export function buildBaseInfo({ channelVersion, botAgent } = {}) {
  return {
    channel_version: typeof channelVersion === 'string' && channelVersion ? channelVersion : CHANNEL_VERSION,
    bot_agent: sanitizeBotAgent(botAgent),
  }
}

// ── uint64-safe JSON parsing ──

// message_id / msg_id / svr_id are uint64 on the wire. Plain JSON.parse would
// round them to 53 bits and then echo a corrupted id back. Quote them first.
// (Escaped lookalikes inside string values are already safe: their closing
// quote is preceded by a backslash, so this pattern cannot match them.)
const UINT64_KEY_RE = /"(message_id|msg_id|svr_id)"(\s*:\s*)(\d+)/g

/** Parses a raw iLink JSON response with uint64 ids kept as strings. */
export function parseWeixinJson(raw) {
  const text = Buffer.isBuffer(raw) ? raw.toString('utf8') : String(raw ?? '')
  const quoted = text.replace(UINT64_KEY_RE, (_m, key, sep, num) => `"${key}"${sep}"${num}"`)
  return JSON.parse(quoted)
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
    }
    out.push(s.slice(i, end))
    i = end
  }
  return out
}

// ── Dedupe ──

/** Time-windowed duplicate detector (message_id + content fingerprints). */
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

// ── Message items ──

export function textItem(text) {
  return { type: ITEM_TEXT, text_item: { text: String(text ?? '') } }
}

function mediaOf(fields, required) {
  const f = fields || {}
  if (!f.encryptedQueryParam) throw new RangeError('media item requires encryptedQueryParam')
  if (!f.aesKeyForApi) throw new RangeError('media item requires aesKeyForApi')
  return {
    encrypt_query_param: f.encryptedQueryParam,
    aes_key: f.aesKeyForApi,
    encrypt_type: 1,
  }
}

// Per-type payloads matter: the server answers `invalid request` (ret=-1) when an
// item carries another type's fields (e.g. `file_name`/`len` on an image).
// Shapes mirror the official client: image → mid_size, video → video_size,
// file → file_name + len (a STRING), voice → playtime/encode fields.

/** Image item: media + `mid_size` (CIPHERTEXT byte length) — no name, no len. */
export function imageItem(fields) {
  const f = fields || {}
  return {
    type: ITEM_IMAGE,
    image_item: { media: mediaOf(f), mid_size: Number(f.ciphertextSize) || 0 },
  }
}

/** Video item: media + `video_size` (ciphertext byte length). */
export function videoItem(fields) {
  const f = fields || {}
  return {
    type: ITEM_VIDEO,
    video_item: { media: mediaOf(f), video_size: Number(f.ciphertextSize) || 0 },
  }
}

/** File item: media + `file_name` + `len` (plaintext size, as a string). */
export function fileItem(fields) {
  const f = fields || {}
  return {
    type: ITEM_FILE,
    file_item: {
      media: mediaOf(f),
      file_name: String(f.fileName ?? 'file'),
      len: String(f.plaintextSize ?? 0),
    },
  }
}

/** Voice item: media + playback metadata (audio is rare here; keep it minimal). */
export function voiceItem(fields) {
  const f = fields || {}
  return {
    type: ITEM_VOICE,
    voice_item: {
      media: mediaOf(f),
      encode_type: Number(f.encodeType) || 6,
      bits_per_sample: Number(f.bitsPerSample) || 16,
      sample_rate: Number(f.sampleRate) || 24000,
      playtime: Number(f.playtime) || 0,
    },
  }
}

const IMAGE_EXT = new Set(['jpg', 'jpeg', 'png', 'gif', 'webp', 'bmp', 'heic'])
const VIDEO_EXT = new Set(['mp4', 'mov', 'm4v', 'avi', 'mkv', 'webm'])

/** Maps a file path/name to the getuploadurl `media_type` enum. */
export function mediaTypeForPath(path) {
  const name = String(path ?? '')
  const dot = name.lastIndexOf('.')
  const ext = dot >= 0 ? name.slice(dot + 1).toLowerCase() : ''
  if (IMAGE_EXT.has(ext)) return MEDIA_IMAGE
  if (VIDEO_EXT.has(ext)) return MEDIA_VIDEO
  // Audio intentionally rides as a plain FILE: the voice slot needs silk
  // transcoding + playback metadata we do not produce, and the server rejects an
  // audio payload declared as a file item mismatch-free only via the file route.
  return MEDIA_FILE
}

// ── Channel capability negotiation (plan §4.1 L1) ──

/**
 * Declared capabilities of this surface. Any "UI intent -> channel rendering"
 * decision must consult this first: no buttons => numbered text; not editable
 * => no streaming edit. Future channel packs only change these values plus
 * their own render functions.
 */
export const SURFACE_CAPS = Object.freeze({
  editable: false,
  buttons: 0,
  cards: false,
  maxFileMB: 25,
  textChunk: Object.freeze({ chars: DEFAULT_CHUNK_CHARS, delayMs: DEFAULT_CHUNK_DELAY_MS }),
  markdown: 'code-fence',
})
