// phone/config.js — the host-owned options (options.json → <pluginDir>/config.json).
//
// Pure module: no bridge, no timers, no network. Both the tools and the selfchecks
// read the config through here, so the clamping rules live in exactly one place.
//
// The credentials are NOT per-number: one Twilio account holds every number (see
// numbers.js). Per-account providers would need a secret per row, and the host's
// options.json is scalar-only anyway.

import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

export const PACK_SLUG = 'phone'

/** Declared in options.json; these are the fallbacks when config.json is absent/partial. */
export const OPTION_DEFAULTS = {
  'account-sid': '',
  'auth-token': '',
  'poll-seconds': 15,
  'sms-segments-max': 3,
  voice: 'zh-female',
  'record-calls': true,
  'log-keep-days': 30,
}

// Bounds are enforced in code, not in options.json (the host's option schema has no
// min/max): a hand-edited config.json must not be able to turn polling into a hot loop.
export const POLL_MIN_SECONDS = 5
export const POLL_MAX_SECONDS = 300
export const SEGMENTS_MIN = 1
export const SEGMENTS_MAX = 10
export const KEEP_DAYS_MIN = 1
export const KEEP_DAYS_MAX = 3650

/** Announcement voices. The ONE place to edit when Twilio changes its voice catalogue. */
export const VOICES = {
  'zh-female': { language: 'cmn-CN', voice: 'Polly.Zhiyu' },
  'zh-male': { language: 'cmn-CN', voice: 'Google.cmn-CN-Wavenet-B' },
  'en-female': { language: 'en-US', voice: 'Polly.Joanna' },
  'en-male': { language: 'en-US', voice: 'Polly.Matthew' },
}
export const DEFAULT_VOICE = 'zh-female'

function num(value, fallback) {
  const n = typeof value === 'string' ? Number(value.trim()) : Number(value)
  return Number.isFinite(n) ? n : fallback
}

function clamp(n, min, max) {
  return Math.min(max, Math.max(min, n))
}

/** `0` is meaningful for poll-seconds (= do not receive), so it is clamped to [0, max]. */
export function clampPollSeconds(value) {
  const n = Math.round(num(value, OPTION_DEFAULTS['poll-seconds']))
  if (n <= 0) return 0
  return clamp(n, POLL_MIN_SECONDS, POLL_MAX_SECONDS)
}

export function clampSegments(value) {
  return clamp(Math.round(num(value, OPTION_DEFAULTS['sms-segments-max'])), SEGMENTS_MIN, SEGMENTS_MAX)
}

export function clampKeepDays(value) {
  return clamp(Math.round(num(value, OPTION_DEFAULTS['log-keep-days'])), KEEP_DAYS_MIN, KEEP_DAYS_MAX)
}

/** `config.json` path for this pack. `dataRoot` is the Fatiao data root (…/Fatiao). */
export function configFile(dataRoot) {
  return dataRoot ? join(dataRoot, 'agent', 'plugins', PACK_SLUG, 'config.json') : null
}

export function packDataDir(dataRoot) {
  return dataRoot ? join(dataRoot, 'agent', 'plugins', PACK_SLUG, 'data') : null
}

/**
 * Read + normalize the host-stored options. Never throws: a corrupt or half-written
 * config.json degrades to defaults (the host rewrites this file on every save).
 */
export function readConfig(dataRoot) {
  const file = configFile(dataRoot)
  let raw = null
  if (file && existsSync(file)) {
    try {
      const parsed = JSON.parse(readFileSync(file, 'utf-8'))
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) raw = parsed
    } catch {
      raw = null
    }
  }
  const pick = (key) => (raw && raw[key] !== undefined && raw[key] !== null ? raw[key] : OPTION_DEFAULTS[key])
  const voice = typeof pick('voice') === 'string' && VOICES[pick('voice')] ? pick('voice') : DEFAULT_VOICE
  return {
    accountSid: typeof pick('account-sid') === 'string' ? pick('account-sid').trim() : '',
    authToken: typeof pick('auth-token') === 'string' ? pick('auth-token').trim() : '',
    pollSeconds: clampPollSeconds(pick('poll-seconds')),
    segmentsMax: clampSegments(pick('sms-segments-max')),
    voice,
    recordCalls: pick('record-calls') === undefined ? true : !!pick('record-calls'),
    keepDays: clampKeepDays(pick('log-keep-days')),
  }
}

/**
 * Credentials in the shape the REST adapter needs.
 *
 * Two accepted forms, both stored in the single `auth-token` option so a beginner only
 * ever pastes one thing twice:
 *   - `AC…` account SID + 32-hex Auth Token            → Basic(accountSid, authToken)
 *   - `AC…` account SID + `SK…:secret` (API Key)       → Basic(keySid, secret)
 */
export function credentialsOf(config) {
  const accountSid = String(config?.accountSid ?? '').trim()
  const raw = String(config?.authToken ?? '').trim()
  if (!accountSid || !raw) return null
  if (raw.includes(':')) {
    const idx = raw.indexOf(':')
    const user = raw.slice(0, idx).trim()
    const secret = raw.slice(idx + 1).trim()
    if (!user || !secret) return null
    return { accountSid, user, secret, kind: user.toUpperCase().startsWith('SK') ? 'api-key' : 'auth-token' }
  }
  return { accountSid, user: accountSid, secret: raw, kind: 'auth-token' }
}

export function voiceOf(config) {
  return VOICES[config?.voice] || VOICES[DEFAULT_VOICE]
}

const SID_RE = /AC[0-9a-fA-F]{32}/
const SK_RE = /SK[0-9a-fA-F]{32}/
const HEX32_RE = /[0-9a-fA-F]{32}/

/** First match of `re` in `text` that does not overlap any [start, end) span already claimed. */
function findOutside(re, text, spans) {
  const rx = new RegExp(re.source, 'g')
  let m
  while ((m = rx.exec(text))) {
    const start = m.index
    const end = start + m[0].length
    if (!spans.some(([s, e]) => start < e && end > s)) return m
    rx.lastIndex = start + 1
  }
  return null
}

/**
 * Parse whatever the user pasted into the credentials box.
 *
 * Beginners do not copy two fields in the right order: they paste the Console row, a
 * `SID:token` line, two lines, a JSON blob, or a whole paragraph. Recognising the shapes
 * here (rather than asking them to try again) is the whole difference between a
 * 30-second setup and a support thread.
 *
 * The subtle part is the token: an Account SID's own 32 hex digits are a valid 32-hex run,
 * so the token search runs on a copy with the SIDs blanked out — otherwise the SID parses
 * as its own auth token and every request 401s.
 */
export function parsePastedCredentials(text) {
  const src = typeof text === 'string' ? text : ''
  if (!src.trim()) return { ok: false, message: '请先粘贴 Twilio 的 Account SID 和 Auth Token。' }

  const keyMatch = findOutside(SK_RE, src, [])
  const keySpan = keyMatch ? [[keyMatch.index, keyMatch.index + keyMatch[0].length]] : []
  const sidMatch = findOutside(SID_RE, src, keySpan)
  const sid = sidMatch?.[0] ?? null
  const apiKey = keyMatch?.[0] ?? null

  let rest = src
  if (sid) rest = rest.replace(sid, ' ')
  if (apiKey) rest = rest.replace(apiKey, ' ')

  // Labelled first ("Auth Token: …"), then any other 32-hex run that is not a SID.
  const labelled = rest.match(/(?:auth[ _-]?token|token|密钥)\s*[:=]?\s*"?\s*([0-9a-fA-F]{32})/i)
  let token = labelled?.[1] ?? findOutside(HEX32_RE, rest, [])?.[0] ?? null

  if (!sid && !token) {
    return { ok: false, message: '没认出 Twilio 的凭证：Account SID 是 AC 开头的 34 位，Auth Token 是 32 位十六进制。' }
  }
  if (!sid) return { ok: false, message: '认出了 Auth Token，但没找到 Account SID（AC 开头）。请在 Twilio 控制台首页复制完整的一行。' }
  if (!token) return { ok: false, message: '认出了 Account SID，但没找到 Auth Token。请点开 Auth Token 的「显示」再复制一次。' }
  // An API Key keeps both halves: store them as `SK…:secret`.
  if (apiKey && !token.includes(':')) token = `${apiKey}:${token}`
  return { ok: true, accountSid: sid, authToken: token }
}
