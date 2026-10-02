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

/** Announcement voices — Twilio's Amazon Polly catalogue.
 *
 * Snapshot of `docs/voice/twiml/say/text-speech` ("Available voices and languages", 2026-09):
 * every row is `[locale, voice name, model, gender]`, and the TwiML value is `Polly.<name>`.
 * This is the ONE place to edit when Twilio changes its catalogue — the card's picker, the
 * validation and the `<Say>`/`<Say language>` attributes all read it from here.
 */
export const VOICE_ROWS = [
  ['ar-AE', 'Hala-Neural', 'neural', 'F'],
  ['ar-AE', 'Zayd-Neural', 'neural', 'M'],
  ['arb', 'Zeina', 'standard', 'F'],
  ['ca-ES', 'Arlet-Neural', 'neural', 'F'],
  ['yue-CN', 'Hiujin-Neural', 'neural', 'F'],
  ['cmn-CN', 'Zhiyu', 'standard', 'F'],
  ['cmn-CN', 'Zhiyu-Neural', 'neural', 'F'],
  ['da-DK', 'Mads', 'standard', 'M'],
  ['da-DK', 'Naja', 'standard', 'F'],
  ['da-DK', 'Sofie-Neural', 'neural', 'F'],
  ['nl-BE', 'Lisa-Neural', 'neural', 'F'],
  ['nl-NL', 'Laura-Neural', 'neural', 'F'],
  ['nl-NL', 'Lotte', 'standard', 'F'],
  ['nl-NL', 'Ruben', 'standard', 'M'],
  ['en-AU', 'Nicole', 'standard', 'F'],
  ['en-AU', 'Olivia-Generative', 'generative', 'F'],
  ['en-AU', 'Olivia-Neural', 'neural', 'F'],
  ['en-AU', 'Russell', 'standard', 'M'],
  ['en-IN', 'Aditi', 'standard', 'F'],
  ['en-IN', 'Kajal-Generative', 'generative', 'F'],
  ['en-IN', 'Kajal-Neural', 'neural', 'F'],
  ['en-IN', 'Raveena', 'standard', 'F'],
  ['en-IE', 'Niamh-Neural', 'neural', 'F'],
  ['en-NZ', 'Aria-Neural', 'neural', 'F'],
  ['en-ZA', 'Ayanda-Generative', 'generative', 'F'],
  ['en-ZA', 'Ayanda-Neural', 'neural', 'F'],
  ['en-GB', 'Amy', 'standard', 'F'],
  ['en-GB', 'Amy-Generative', 'generative', 'F'],
  ['en-GB', 'Amy-Neural', 'neural', 'F'],
  ['en-GB', 'Arthur-Neural', 'neural', 'M'],
  ['en-GB', 'Brian', 'standard', 'M'],
  ['en-GB', 'Brian-Neural', 'neural', 'M'],
  ['en-GB', 'Emma', 'standard', 'F'],
  ['en-GB', 'Emma-Neural', 'neural', 'F'],
  ['en-US', 'Danielle-Generative', 'generative', 'F'],
  ['en-US', 'Danielle-Neural', 'neural', 'F'],
  ['en-US', 'Gregory-Neural', 'neural', 'M'],
  ['en-US', 'Ivy', 'standard', 'F'],
  ['en-US', 'Ivy-Neural', 'neural', 'F'],
  ['en-US', 'Joanna', 'standard', 'F'],
  ['en-US', 'Joanna-Generative', 'generative', 'F'],
  ['en-US', 'Joanna-Neural', 'neural', 'F'],
  ['en-US', 'Joey', 'standard', 'M'],
  ['en-US', 'Joey-Neural', 'neural', 'M'],
  ['en-US', 'Justin', 'standard', 'M'],
  ['en-US', 'Justin-Neural', 'neural', 'M'],
  ['en-US', 'Kendra', 'standard', 'F'],
  ['en-US', 'Kendra-Neural', 'neural', 'F'],
  ['en-US', 'Kevin', 'standard', 'M'],
  ['en-US', 'Kevin-Neural', 'neural', 'M'],
  ['en-US', 'Kimberly', 'standard', 'F'],
  ['en-US', 'Kimberly-Neural', 'neural', 'F'],
  ['en-US', 'Matthew', 'standard', 'M'],
  ['en-US', 'Matthew-Generative', 'generative', 'M'],
  ['en-US', 'Matthew-Neural', 'neural', 'M'],
  ['en-US', 'Ruth-Generative', 'generative', 'F'],
  ['en-US', 'Ruth-Neural', 'neural', 'F'],
  ['en-US', 'Salli', 'standard', 'F'],
  ['en-US', 'Salli-Neural', 'neural', 'F'],
  ['en-US', 'Stephen-Generative', 'generative', 'M'],
  ['en-US', 'Stephen-Neural', 'neural', 'M'],
  ['en-US', 'Tiffany-Generative', 'generative', 'F'],
  ['en-GB-WLS', 'Geraint', 'standard', 'M'],
  ['fi-FI', 'Suvi-Neural', 'neural', 'F'],
  ['fr-BE', 'Isabelle-Neural', 'neural', 'F'],
  ['fr-CA', 'Chantal', 'standard', 'F'],
  ['fr-CA', 'Gabrielle-Neural', 'neural', 'F'],
  ['fr-CA', 'Liam-Neural', 'neural', 'M'],
  ['fr-FR', 'Celine', 'standard', 'F'],
  ['fr-FR', 'Lea', 'standard', 'F'],
  ['fr-FR', 'Lea-Generative', 'generative', 'F'],
  ['fr-FR', 'Lea-Neural', 'neural', 'F'],
  ['fr-FR', 'Mathieu', 'standard', 'M'],
  ['fr-FR', 'Remi-Neural', 'neural', 'M'],
  ['de-DE', 'Daniel-Generative', 'generative', 'M'],
  ['de-DE', 'Daniel-Neural', 'neural', 'M'],
  ['de-DE', 'Hans', 'standard', 'M'],
  ['de-DE', 'Marlene', 'standard', 'F'],
  ['de-DE', 'Vicki', 'standard', 'F'],
  ['de-DE', 'Vicki-Generative', 'generative', 'F'],
  ['de-DE', 'Vicki-Neural', 'neural', 'F'],
  ['hi-IN', 'Aditi', 'standard', 'F'],
  ['hi-IN', 'Kajal-Neural', 'neural', 'F'],
  ['is-IS', 'Dora', 'standard', 'F'],
  ['is-IS', 'Karl', 'standard', 'M'],
  ['it-IT', 'Adriano-Neural', 'neural', 'M'],
  ['it-IT', 'Bianca', 'standard', 'F'],
  ['it-IT', 'Bianca-Generative', 'generative', 'F'],
  ['it-IT', 'Bianca-Neural', 'neural', 'F'],
  ['it-IT', 'Carla', 'standard', 'F'],
  ['it-IT', 'Giorgio', 'standard', 'M'],
  ['ja-JP', 'Kazuha-Neural', 'neural', 'F'],
  ['ja-JP', 'Mizuki', 'standard', 'F'],
  ['ja-JP', 'Takumi', 'standard', 'M'],
  ['ja-JP', 'Takumi-Neural', 'neural', 'M'],
  ['ja-JP', 'Tomoko-Neural', 'neural', 'F'],
  ['ko-KR', 'Seoyeon', 'standard', 'F'],
  ['ko-KR', 'Seoyeon-Neural', 'neural', 'F'],
  ['nb-NO', 'Ida-Neural', 'neural', 'F'],
  ['nb-NO', 'Liv', 'standard', 'F'],
  ['pl-PL', 'Ewa', 'standard', 'F'],
  ['pl-PL', 'Jacek', 'standard', 'M'],
  ['pl-PL', 'Jan', 'standard', 'M'],
  ['pl-PL', 'Maja', 'standard', 'F'],
  ['pl-PL', 'Ola-Neural', 'neural', 'F'],
  ['pt-BR', 'Camila', 'standard', 'F'],
  ['pt-BR', 'Camila-Neural', 'neural', 'F'],
  ['pt-BR', 'Ricardo', 'standard', 'M'],
  ['pt-BR', 'Thiago-Neural', 'neural', 'M'],
  ['pt-BR', 'Vitoria', 'standard', 'F'],
  ['pt-BR', 'Vitoria-Neural', 'neural', 'F'],
  ['pt-PT', 'Cristiano', 'standard', 'M'],
  ['pt-PT', 'Ines', 'standard', 'F'],
  ['pt-PT', 'Ines-Neural', 'neural', 'F'],
  ['ro-RO', 'Carmen', 'standard', 'F'],
  ['ru-RU', 'Maxim', 'standard', 'M'],
  ['ru-RU', 'Tatyana', 'standard', 'F'],
  ['es-MX', 'Andres-Generative', 'generative', 'M'],
  ['es-MX', 'Andres-Neural', 'neural', 'M'],
  ['es-MX', 'Mia', 'standard', 'F'],
  ['es-MX', 'Mia-Neural', 'neural', 'F'],
  ['es-ES', 'Conchita', 'standard', 'F'],
  ['es-ES', 'Enrique', 'standard', 'M'],
  ['es-ES', 'Lucia', 'standard', 'F'],
  ['es-ES', 'Lucia-Generative', 'generative', 'F'],
  ['es-ES', 'Lucia-Neural', 'neural', 'F'],
  ['es-ES', 'Sergio-Generative', 'generative', 'M'],
  ['es-ES', 'Sergio-Neural', 'neural', 'M'],
  ['es-US', 'Lupe', 'standard', 'F'],
  ['es-US', 'Lupe-Generative', 'generative', 'F'],
  ['es-US', 'Lupe-Neural', 'neural', 'F'],
  ['es-US', 'Miguel', 'standard', 'M'],
  ['es-US', 'Pedro-Generative', 'generative', 'M'],
  ['es-US', 'Pedro-Neural', 'neural', 'M'],
  ['es-US', 'Penelope', 'standard', 'F'],
  ['sv-SE', 'Astrid', 'standard', 'F'],
  ['sv-SE', 'Elin-Neural', 'neural', 'F'],
  ['tr-TR', 'Burcu-Neural', 'neural', 'F'],
  ['tr-TR', 'Filiz', 'standard', 'F'],
  ['cy-GB', 'Gwyneth', 'standard', 'F'],
]

/** `Polly.<name>` → the language the voice must be spoken with (Twilio requires a match). */
export const LANG_NAMES = {
  'ar-AE': ['阿拉伯语（海湾）', 'Arabic (Gulf)'],
  'arb': ['阿拉伯语（标准）', 'Arabic (Standard)'],
  'ca-ES': ['加泰罗尼亚语', 'Catalan'],
  'cmn-CN': ['中文（普通话）', 'Chinese (Mandarin)'],
  'cy-GB': ['威尔士语', 'Welsh'],
  'da-DK': ['丹麦语', 'Danish'],
  'de-DE': ['德语', 'German'],
  'en-AU': ['英语（澳大利亚）', 'English (Australia)'],
  'en-GB': ['英语（英国）', 'English (UK)'],
  'en-GB-WLS': ['英语（威尔士）', 'English (Wales)'],
  'en-IE': ['英语（爱尔兰）', 'English (Ireland)'],
  'en-IN': ['英语（印度）', 'English (India)'],
  'en-NZ': ['英语（新西兰）', 'English (New Zealand)'],
  'en-US': ['英语（美国）', 'English (US)'],
  'en-ZA': ['英语（南非）', 'English (South Africa)'],
  'es-ES': ['西班牙语（西班牙）', 'Spanish (Spain)'],
  'es-MX': ['西班牙语（墨西哥）', 'Spanish (Mexico)'],
  'es-US': ['西班牙语（美国）', 'Spanish (US)'],
  'fi-FI': ['芬兰语', 'Finnish'],
  'fr-BE': ['法语（比利时）', 'French (Belgium)'],
  'fr-CA': ['法语（加拿大）', 'French (Canada)'],
  'fr-FR': ['法语（法国）', 'French (France)'],
  'hi-IN': ['印地语', 'Hindi'],
  'is-IS': ['冰岛语', 'Icelandic'],
  'it-IT': ['意大利语', 'Italian'],
  'ja-JP': ['日语', 'Japanese'],
  'ko-KR': ['韩语', 'Korean'],
  'nb-NO': ['挪威语', 'Norwegian'],
  'nl-BE': ['荷兰语（比利时）', 'Dutch (Belgium)'],
  'nl-NL': ['荷兰语', 'Dutch'],
  'pl-PL': ['波兰语', 'Polish'],
  'pt-BR': ['葡萄牙语（巴西）', 'Portuguese (Brazil)'],
  'pt-PT': ['葡萄牙语（葡萄牙）', 'Portuguese (Portugal)'],
  'ro-RO': ['罗马尼亚语', 'Romanian'],
  'ru-RU': ['俄语', 'Russian'],
  'sv-SE': ['瑞典语', 'Swedish'],
  'tr-TR': ['土耳其语', 'Turkish'],
  'yue-CN': ['粤语', 'Cantonese'],
}

/**
 * Voices that are not Polly: kept so an existing config keeps working, and so the picker can
 * still offer a Chinese MALE voice (Polly ships only Zhiyu, female, for cmn-CN).
 */
export const EXTRA_VOICES = [
  ['cmn-CN', 'Wavenet-B (Google)', 'google', 'M', 'Google.cmn-CN-Wavenet-B'],
]

/** Ids that older configs stored, resolved to the canonical TwiML value. */
export const VOICE_ALIASES = {
  'zh-female': 'Polly.Zhiyu',
  'zh-male': 'Google.cmn-CN-Wavenet-B',
  'en-female': 'Polly.Joanna',
  'en-male': 'Polly.Matthew',
}

export const VOICE_MODEL_LABELS = { standard: ['标准', 'Standard'], neural: ['神经', 'Neural'], generative: ['生成', 'Generative'], google: ['Google', 'Google'] }
export const VOICE_GENDER_LABELS = { F: ['女声', 'Female'], M: ['男声', 'Male'] }

/** `Joanna-Neural` → `Joanna`: the model rides in its own label, not in the name. */
function displayName(raw) {
  return String(raw).replace(/-(Neural|Generative)$/, '')
}

function voiceRow(id, language, name, model, gender) {
  return { id, voice: id, language, name: displayName(name), model, gender }
}

function buildVoices() {
  const out = {}
  for (const [language, name, model, gender] of VOICE_ROWS) {
    const id = `Polly.${name}`
    out[id] = voiceRow(id, language, name, model, gender)
  }
  for (const [language, name, model, gender, id] of EXTRA_VOICES) out[id] = voiceRow(id, language, name, model, gender)
  for (const alias of Object.keys(VOICE_ALIASES)) {
    const target = out[VOICE_ALIASES[alias]]
    if (target) out[alias] = Object.assign({}, target, { id: alias, alias: true })
  }
  return out
}

export const VOICES = buildVoices()

/** The picker's data: languages (bilingual labels) each with its voices, in the given locale. */
export function voiceCatalog(locale = 'zh') {
  const zh = String(locale).startsWith('zh')
  const pick = (pair) => (zh ? pair[0] : pair[1])
  const describe = (id) => {
    const row = VOICES[id]
    if (!row) return null
    return {
      id,
      label: `${row.name} · ${pick(VOICE_GENDER_LABELS[row.gender] || ['?', '?'])} · ${pick(VOICE_MODEL_LABELS[row.model] || [row.model, row.model])}`,
    }
  }
  const languages = []
  for (const code of Object.keys(PICKER_VOICES)) {
    const voices = []
    for (const id of PICKER_VOICES[code]) {
      const d = describe(id)
      if (d) voices.push(d)
    }
    if (!voices.length) continue
    languages.push({ code, label: pick(LANG_NAMES[code] || [code, code]), voices })
  }
  return { languages }
}

/**
 * The picker shows a MAINSTREAM subset: 17 locales, and for each of them the handful of voices
 * worth offering (the canonical female + male, standard + neural). Every id here must exist in
 * `VOICE_ROWS`/`EXTRA_VOICES` above — `config.selfcheck.mjs` asserts that — while `VOICES` keeps
 * accepting every row of the full 140-voice table, so a hand-edited config stays valid and still
 * resolves its language. Extend this table, never the picker's code.
 */
export const PICKER_VOICES = {
  'cmn-CN': ['Polly.Zhiyu', 'Polly.Zhiyu-Neural', 'Google.cmn-CN-Wavenet-B'],
  'yue-CN': ['Polly.Hiujin-Neural'],
  'en-US': ['Polly.Joanna', 'Polly.Joanna-Neural', 'Polly.Matthew', 'Polly.Matthew-Neural'],
  'en-GB': ['Polly.Amy', 'Polly.Amy-Neural', 'Polly.Brian-Neural'],
  'en-AU': ['Polly.Nicole', 'Polly.Olivia-Neural', 'Polly.Russell'],
  'en-IN': ['Polly.Raveena'],
  'ja-JP': ['Polly.Mizuki', 'Polly.Takumi', 'Polly.Kazuha-Neural', 'Polly.Tomoko-Neural'],
  'ko-KR': ['Polly.Seoyeon', 'Polly.Seoyeon-Neural'],
  'es-ES': ['Polly.Lucia', 'Polly.Lucia-Neural', 'Polly.Enrique'],
  'es-US': ['Polly.Lupe', 'Polly.Lupe-Neural', 'Polly.Miguel'],
  'fr-FR': ['Polly.Lea', 'Polly.Lea-Neural', 'Polly.Mathieu'],
  'de-DE': ['Polly.Vicki', 'Polly.Vicki-Neural', 'Polly.Hans', 'Polly.Daniel-Neural'],
  'it-IT': ['Polly.Bianca', 'Polly.Bianca-Neural', 'Polly.Giorgio'],
  'pt-BR': ['Polly.Camila', 'Polly.Camila-Neural', 'Polly.Ricardo'],
  'ru-RU': ['Polly.Tatyana', 'Polly.Maxim'],
  'ar-AE': ['Polly.Hala-Neural', 'Polly.Zayd-Neural'],
  'hi-IN': ['Polly.Aditi', 'Polly.Kajal-Neural'],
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
 * The patch that returns every option to its declared default, credentials included.
 *
 * A cleared config must really be cleared — that is the whole point of the button:
 * `account-sid` / `auth-token` default to '' (so `credentialsOf` → null and the pack
 * refuses to call out), and the knobs take OPTION_DEFAULTS. Only keys options.json
 * declares, so the host's unknown-key guard never fires.
 *
 * For that reason the two credential keys must NOT be marked `required` in options.json:
 * the host's pluginsStore.setPluginConfig rejects an empty value with
 * "Option <key> is required", which would turn this button into 「清除配置失败」.
 * (The empty credentials stay safe — the pack still refuses to call out without them.)
 */
export function clearedOptionsPatch() {
  return { ...OPTION_DEFAULTS }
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
