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
import { t } from './i18n.js'

export const PACK_SLUG = 'agent-phone'

/** Declared in options.json; these are the fallbacks when config.json is absent/partial. */
export const OPTION_DEFAULTS = {
  'account-sid': '',
  'auth-token': '',
  'sms-segments-max': 3,
  voice: 'zh-female',
  'record-calls': true,
  'log-keep-days': 30,
}

// Bounds are enforced in code, not in options.json (the host's option schema has no
// min/max): a hand-edited config.json must not be able to push a value out of range.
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

export function clampSegments(value) {
  return clamp(Math.round(num(value, OPTION_DEFAULTS['sms-segments-max'])), SEGMENTS_MIN, SEGMENTS_MAX)
}

export function clampKeepDays(value) {
  return clamp(Math.round(num(value, OPTION_DEFAULTS['log-keep-days'])), KEEP_DAYS_MIN, KEEP_DAYS_MAX)
}

/** `config.json` path for this pack. `dataRoot` is the Fatiao data root (…/Fatiao). */
/**
 * The options the pack's own config card renders. The host's generic form is suppressed the moment
 * a pack occupies the `plugin.config` seat, so the card has to supply the controls itself — and it
 * offers these three (the number pool and the credentials live on the pack's page instead).
 */
export const CARD_OPTION_KEYS = ['voice', 'record-calls', 'log-keep-days']

/**
 * Coerce one option value the way `options.json` declares it, or refuse it. One place decides what
 * a legal value is, so a typed value in the card and a hand-edited `config.json` agree — and the
 * clamps that options.json cannot express (it has no min/max) live here in code.
 */
export function coerceOption(key, value) {
  switch (key) {
    case 'sms-segments-max':
      return { ok: true, value: clampSegments(value) }
    case 'log-keep-days':
      return { ok: true, value: clampKeepDays(value) }
    case 'record-calls':
      return { ok: true, value: value === true || value === 'true' || value === 1 || value === '1' }
    case 'voice': {
      const v = String(value ?? '')
      if (!VOICES[v]) return { ok: false, reason: 'value' }
      return { ok: true, value: v }
    }
    default:
      return { ok: false, reason: 'unknown' }
  }
}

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

/** Account SID: `AC` + 32 hex. The Auth Token is 32 hex; an API Key pair is `SK…:secret`. */
export const SID_RE = /^[Aa][Cc][0-9a-fA-F]{32}$/
const TOKEN_RE = /^[0-9a-fA-F]{32}$/
const APIKEY_RE = /^SK[0-9a-fA-F]{32}$/

/**
 * The credentials are two separate boxes in the pack's page, so each one is validated on
 * its own and the message names the exact box the user has to fix. Validating them
 * together only ever produced "认不出凭证" for a person who had filled in one of the two.
 *
 * A stray space or a copy that swallowed the neighbouring line is the common case, so the
 * value is trimmed before the shape is judged, and the shape is judged strictly: an
 * `AC…` SID is exactly 34 characters, and the token is exactly 32 hex (a 33rd character
 * means the paste ran on, and Twilio would answer 401 with nothing pointing at why).
 */
export function validateAccountSid(value, locale = 'zh') {
  const sid = String(value ?? '').trim()
  if (!sid) return { ok: false, message: t('err.sidEmpty', null, locale) }
  if (!SID_RE.test(sid)) {
    return { ok: false, message: t('err.sidFormat', { length: sid.length }, locale) }
  }
  // Normalize the prefix: everything upstream sees the `AC…` spelling Twilio prints, even
  // if the paste arrived lowercased.
  return { ok: true, value: `AC${sid.slice(2)}` }
}

export function validateAuthToken(value, locale = 'zh') {
  const token = String(value ?? '').trim()
  if (!token) return { ok: false, message: t('err.tokenEmpty', null, locale) }
  if (token.includes(':')) {
    const idx = token.indexOf(':')
    const key = token.slice(0, idx).trim()
    const secret = token.slice(idx + 1).trim()
    if (!APIKEY_RE.test(key) || !TOKEN_RE.test(secret)) {
      return { ok: false, message: t('err.apiKeyFormat', null, locale) }
    }
    return { ok: true, value: `${key}:${secret}` }
  }
  if (!TOKEN_RE.test(token)) {
    return { ok: false, message: t('err.tokenFormat', { length: token.length }, locale) }
  }
  return { ok: true, value: token }
}
