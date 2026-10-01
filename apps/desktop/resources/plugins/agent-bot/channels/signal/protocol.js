// protocol.js — pure constants + codecs for the Signal channel (agent-bot).
//
// No module-level mutable state: the pack is imported twice (main backend and
// extension worker) and the two instances must not share anything. Only pure
// functions and frozen constants live here.
//
// Protocol facts below mirror signal-cli v0.14.8 (the version pinned in
// runtime.js). Sources, all read from the tagged tree:
//   * man/signal-cli-jsonrpc.5.adoc  (stdio `jsonRpc` command, line-delimited
//     frames, `receive` notification shape, startLink/finishLink)
//   * src/main/java/org/asamk/signal/commands/SendCommand.java (send params)
//   * src/main/java/org/asamk/signal/commands/SendTypingCommand.java
//   * src/main/java/org/asamk/signal/commands/GetAttachmentCommand.java
//   * src/main/java/org/asamk/signal/commands/JsonRpcNamespace.java
//     (cli `--attachment` becomes JSON-RPC `attachments`, kebab-case becomes camelCase)
//   * src/main/java/org/asamk/signal/jsonrpc/SignalJsonRpcCommandHandler.java
//     (JSON-RPC error codes -1/-3/-4/-5/-6)
// Do not "improve" the wire shapes.

export const SLUG = 'signal'

/** signal-cli's main class (build.gradle.kts `application.mainClass`). */
export const RPC_MAIN_CLASS = 'org.asamk.signal.Main'
export const SIGNAL_CLI_VERSION = '0.14.8'
/** Device name shown on the phone under "Linked devices". */
export const LINK_DEVICE_NAME = 'fatiao'

// ── JSON-RPC error codes (SignalJsonRpcCommandHandler.java) ──

/** -1: user error (unknown recipient, no recipients, generic send failure). */
export const RPC_ERR_USER = -1
/** -3: I/O error — the send did not reach the server. */
export const RPC_ERR_IO = -3
/** -4: the recipient's safety number changed; retrying is pointless. */
export const RPC_ERR_UNTRUSTED = -4
/** -5: server rate limit. `data` carries retryAfterSeconds per recipient. */
export const RPC_ERR_RATE_LIMIT = -5
/** -6: the server demands a captcha challenge (never solvable from here). */
export const RPC_ERR_CAPTCHA = -6
/** -32601: method not implemented (wrong signal-cli version / single-account seat). */
export const RPC_ERR_METHOD_NOT_FOUND = -32601

// ── Pack-local error codes ──

/** The daemon is not running (child gone, spawn failed, request timed out). */
export const ERR_SIGNAL_DOWN = 'E_SIGNAL_DOWN'
export const ERR_RATE_LIMIT = 'E_RATE_LIMIT'
export const ERR_UNTRUSTED = 'E_UNTRUSTED'
/** No linked account yet (pairing was never finished / config was cleared). */
export const ERR_NOT_LINKED = 'E_NOT_LINKED'
/** The send carried no `account`: in multi-account mode that would pick an
 *  arbitrary sender, so every send must fail closed instead. */
export const ERR_NO_ACCOUNT = 'E_NO_ACCOUNT'
export const ERR_MEDIA_TOO_LARGE = 'E_MEDIA_TOO_LARGE'

/** Default text chunking. Signal itself has no hard text cap; stay conservative. */
export const DEFAULT_CHUNK_CHARS = 1800
export const DEFAULT_CHUNK_DELAY_MS = 1200

/** Commands the pack answers itself (never sent to the agent). */
export const COMMANDS = ['/new', '/reset', '/status', '/stop', '/help']

/** `sgnl://linkdevice?uuid=…&pub_key=…` printed by signal-cli's link flow. */
export const LINK_URI_RE = /sgnl:\/\/linkdevice\?[^\s"'<>]+/

// ── text chunking ──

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

// ── dedupe ──

/** Time-windowed duplicate detector (message identity + content fingerprints). */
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

  /** Drops every remembered key (used when the account is unlinked). */
  clear() {
    this._seen.clear()
  }
}

// ── inbound frames ──

/**
 * `receive` notification → `{envelope, account}`.
 *
 * Automatic mode (signal-cli's default `--receive-mode=on-start`) sends
 * `{envelope, account}` directly; a `subscribeReceive` subscription wraps the
 * same payload in `{subscription, result}`. Both shapes must be unwrapped or a
 * manual-receive client would look like it never gets messages.
 */
export function receiveParams(params) {
  const p = params && typeof params === 'object' ? params : {}
  const inner = p.result && typeof p.result === 'object' ? p.result : p
  const envelope = inner.envelope && typeof inner.envelope === 'object' ? inner.envelope : null
  if (!envelope) return null
  return { envelope, account: typeof inner.account === 'string' ? inner.account : '' }
}

/** The `dataMessage` of an envelope, or null (receipts/typing/calls/syncs). */
export function dataMessageOf(envelope) {
  const d = envelope?.dataMessage
  return d && typeof d === 'object' ? d : null
}

/**
 * Messages the user typed on their own phone arrive as `syncMessage` (Signal
 * syncs the primary device's outgoing messages to every linked device). Running
 * the agent on those would make the bot answer the user's own messages.
 */
export function isSyncEnvelope(envelope) {
  return Boolean(envelope?.syncMessage)
}

/** Group messages are out of scope for v1: one chat = one person. */
export function isGroupMessage(dataMessage) {
  return Boolean(dataMessage?.groupInfo)
}

/** Plain text of a data message ('' when it carries only attachments). */
export function inboundText(dataMessage) {
  const t = dataMessage?.message
  return typeof t === 'string' ? t : ''
}

/** Attachments of a data message: `{id, filename, contentType, size}`. */
export function attachmentList(dataMessage) {
  const list = Array.isArray(dataMessage?.attachments) ? dataMessage.attachments : []
  const out = []
  for (const a of list) {
    if (!a || typeof a !== 'object') continue
    const id = typeof a.id === 'string' ? a.id : ''
    if (!id) continue
    out.push({
      id,
      filename: typeof a.filename === 'string' ? a.filename : '',
      contentType: typeof a.contentType === 'string' ? a.contentType : '',
      size: Number(a.size) || 0,
    })
  }
  return out
}

/** Sender identity of one envelope: `{peerKey, number, uuid, name}`. */
export function senderOf(envelope) {
  const number = typeof envelope?.sourceNumber === 'string' ? envelope.sourceNumber : ''
  const uuid = typeof envelope?.sourceUuid === 'string' ? envelope.sourceUuid : ''
  const name = typeof envelope?.sourceName === 'string' ? envelope.sourceName : ''
  const source = typeof envelope?.source === 'string' ? envelope.source : ''
  return { peerKey: number || source || uuid, number, uuid, name, source }
}

/** Stable message identity: signal-cli's millisecond timestamp + sender device. */
export function envelopeId(envelope, sender) {
  const ts = envelope?.timestamp
  if (ts === undefined || ts === null) return ''
  const device = envelope?.sourceDevice === undefined || envelope?.sourceDevice === null ? '' : String(envelope.sourceDevice)
  return `${sender?.peerKey || ''}:${String(ts)}:${device}`
}

/** Stable identity of an attachment within a message (content fingerprint). */
export function attachmentKey(att) {
  return `${att?.id || ''}:${att?.filename || ''}:${att?.size || 0}`
}

// ── outbound params ──

/**
 * Params for the `send` command. `recipient` is a single-element array: the
 * multi-value cli argument `recipient…` arrives as a JSON array, and
 * `attachments` is the plural form of cli `--attachment` (JsonRpcNamespace).
 *
 * `account` (the phone number / ACI) is REQUIRED by signal-cli in multi-account
 * mode ("requests for a single account require an additional `account` param",
 * man/signal-cli-jsonrpc.5.adoc → Multi-account mode). It is the sender identity:
 * a reply must never leave through another account. Included only when non-empty
 * so the pure codec stays usable in unit tests; outbound.js refuses an empty one.
 */
export function buildSendParams({ recipient, message, attachments, account }) {
  const params = { recipient: [String(recipient)] }
  if (typeof message === 'string' && message !== '') params.message = message
  if (Array.isArray(attachments) && attachments.length > 0) params.attachments = attachments.map(String)
  const acc = typeof account === 'string' ? account.trim() : ''
  if (acc) params.account = acc
  return params
}

/** Params for `sendTyping` (cli `--stop` → JSON-RPC `stop`); multi-account needs `account`. */
export function buildTypingParams({ recipient, stop, account }) {
  const params = { recipient: [String(recipient)], stop: Boolean(stop) }
  const acc = typeof account === 'string' ? account.trim() : ''
  if (acc) params.account = acc
  return params
}

/**
 * Params for `getAttachment` (GetAttachmentCommand). The attachment belongs to
 * ONE account, so in multi-account mode the fetch must name it as well — another
 * account would not be able to resolve the id.
 */
export function buildGetAttachmentParams({ id, recipient, account }) {
  const params = { id: String(id), recipient: String(recipient) }
  const acc = typeof account === 'string' ? account.trim() : ''
  if (acc) params.account = acc
  return params
}

/**
 * Sends are attributed to a local account only when the caller asks
 * (`--notify-self` / `--note-to-self` are left off on purpose): the phone
 * already shows outgoing messages the user wrote, and a "note to self" copy
 * would duplicate every reply into the user's own chat with themselves.
 */

// ── classification helpers ──

/** Maps a JSON-RPC error code to the pack's own classification. */
export function classifyRpcError(code) {
  if (code === RPC_ERR_RATE_LIMIT) return ERR_RATE_LIMIT
  if (code === RPC_ERR_UNTRUSTED) return ERR_UNTRUSTED
  return 'E_RPC'
}

/**
 * The per-recipient result list of a failed `send`.
 *
 * The wire shape is nested: a failed command's error `data` is
 * `{response: <command result>}` (SignalJsonRpcCommandHandler.getErrorDataNode)
 * and the send result itself is `{timestamp, results: [...]}`
 * (SendMessageResultUtils.outputResult) with `retryAfterSeconds` on each entry
 * (JsonSendMessageResult). The flat `{results}` shape is tolerated so a caller
 * that already unwrapped `response` still works.
 */
function sendResultList(data) {
  if (Array.isArray(data?.results)) return data.results
  if (Array.isArray(data?.response?.results)) return data.response.results
  return []
}

/** Largest `retryAfterSeconds` in a `-5` error's `data` payload (0 when absent). */
export function retryAfterMs(data) {
  let max = 0
  for (const r of sendResultList(data)) {
    const s = Number(r?.retryAfterSeconds)
    if (Number.isFinite(s) && s > max) max = s
  }
  return max > 0 ? Math.round(max * 1000) : 0
}

/**
 * stdout ceiling one base64 `getAttachment` response needs for a file of
 * `maxFileMB` megabytes: base64 is 4/3 of the raw bytes, plus JSON quoting and
 * the `{"jsonrpc":…,"result":{"data":"…"}}` envelope around it.
 */
export function attachmentFrameBytes(maxFileMB) {
  const mb = Number(maxFileMB) > 0 ? Number(maxFileMB) : 25
  return Math.ceil(mb * 1024 * 1024 * (4 / 3)) + 1024 * 1024
}

/** E.164 (with the leading `+` signal-cli requires) or a UUID. */
export function isPhoneNumber(s) {
  return /^\+[1-9]\d{5,15}$/.test(String(s || '').trim())
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export function isUuid(s) {
  return UUID_RE.test(String(s || '').trim())
}

/** Normalizes a user-entered number (`+86 138…` → `+86138…`). Returns '' if invalid. */
export function normalizeNumber(raw) {
  const s = String(raw ?? '').trim()
  if (!s) return ''
  const plus = s.startsWith('+')
  const digits = s.replace(/[\s()\-.]/g, '')
  const withPlus = plus ? digits : `+${digits.replace(/^\+/, '')}`
  return isPhoneNumber(withPlus) ? withPlus : ''
}

/** Splits a textarea value into entries (numbers and/or UUIDs). */
export function parseAllowlist(raw) {
  return String(raw || '')
    .split(/[\n,;]+/)
    .map((s) => s.trim())
    .filter(Boolean)
}

/** True when `peer` (number or uuid) is covered by an allowlist entry list. */
export function peerInAllowlist(entries, sender) {
  const keys = new Set([sender?.number, sender?.uuid, sender?.peerKey].filter(Boolean).map(String))
  for (const raw of entries) {
    const e = String(raw).trim()
    if (!e) continue
    if (keys.has(e)) return true
    const n = normalizeNumber(e)
    if (n && sender?.number && n === sender.number) return true
  }
  return false
}

// ── attachment helpers ──

const IMAGE_EXT = new Set(['jpg', 'jpeg', 'png', 'gif', 'webp', 'bmp', 'heic'])
const VIDEO_EXT = new Set(['mp4', 'mov', 'm4v', 'avi', 'mkv', 'webm'])

/** Coarse kind used for labels and the goal line. */
export function kindForName(name, contentType) {
  const ct = String(contentType || '').toLowerCase()
  if (ct.startsWith('image/')) return 'image'
  if (ct.startsWith('video/')) return 'video'
  if (ct.startsWith('audio/')) return 'audio'
  const dot = String(name || '').lastIndexOf('.')
  const ext = dot >= 0 ? String(name).slice(dot + 1).toLowerCase() : ''
  if (IMAGE_EXT.has(ext)) return 'image'
  if (VIDEO_EXT.has(ext)) return 'video'
  if (ext === 'mp3' || ext === 'm4a' || ext === 'aac' || ext === 'wav' || ext === 'ogg' || ext === 'opus') return 'audio'
  return 'file'
}

const KIND_LABEL = { image: '[图片]', video: '[视频]', audio: '[语音]', file: '[文件]' }

export function kindLabel(kind) {
  return KIND_LABEL[kind] || KIND_LABEL.file
}

const KIND_EXT = { image: '.jpg', video: '.mp4', audio: '.m4a', file: '.bin' }

/** File name for a downloaded attachment with no (or unusable) name. */
export function inboundFileName(att, kind, index) {
  const raw = String(att?.filename || '')
  const base = raw.split(/[\\/]/).pop() || ''
  const cleaned = base.replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').trim()
  const clipped = cleaned.length > 120 ? cleaned.slice(0, 120) : cleaned
  if (clipped) return clipped
  return `${kind}-${index}${KIND_EXT[kind] || '.bin'}`
}

/** Local `YYYYMMDDHHmmss` — title for a first message that carries no text. */
export function clockTitle(now = new Date()) {
  const p = (n) => String(n).padStart(2, '0')
  return `${now.getFullYear()}${p(now.getMonth() + 1)}${p(now.getDate())}${p(now.getHours())}${p(now.getMinutes())}${p(now.getSeconds())}`
}

/** One-line goal describing attachments when the message had no text at all. */
export function mediaGoal(media) {
  return media.map((m) => `${kindLabel(m.kind)} ${m.name}`).join('；')
}

/**
 * Finds the `sgnl://linkdevice?…` URI in a line of signal-cli output. The link
 * flow prints the URI on stdout (and, depending on version, also renders an
 * ASCII QR around it) — matching the URI is version-proof; matching the QR art
 * is not.
 */
export function parseLinkUri(line) {
  const m = String(line ?? '').match(LINK_URI_RE)
  return m ? m[0] : ''
}

/**
 * Strips local absolute paths out of a reason that is about to be sent to *other*
 * people. Node's error messages quote the failing path
 * (`ENOENT: no such file or directory, stat '/Users/me/x.md'`), and a Signal
 * peer has no business learning where this machine keeps its files.
 *
 * Accepts an Error or a string and clips to one short line. Stripping happens
 * BEFORE clipping on purpose: a cut in the middle of a quoted path would leave
 * the opening quote unmatched and the path would survive the rule.
 */
export function peerSafeReason(input) {
  const raw = input instanceof Error ? input.message : String(input ?? '')
  const stripped = raw
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/'[^']*'/g, "'…'")
    .replace(/"[^"]*"/g, '\u201c…\u201d')
    .replace(/[A-Za-z]:\\[^\s]+/g, '<path>')
    .replace(/(^|\s)\/[^\s]+/g, '$1<path>')
  return stripped.length > 200 ? stripped.slice(0, 199) + '…' : stripped
}

/** Declared capabilities of this surface (mirrors the other channel packs). */
export const SURFACE_CAPS = Object.freeze({
  editable: false,
  buttons: 0,
  cards: false,
  maxFileMB: 25,
  textChunk: Object.freeze({ chars: DEFAULT_CHUNK_CHARS, delayMs: DEFAULT_CHUNK_DELAY_MS }),
  markdown: 'code-fence',
})
