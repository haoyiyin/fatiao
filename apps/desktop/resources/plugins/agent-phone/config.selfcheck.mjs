#!/usr/bin/env node
// phone/config.selfcheck.mjs — the option surface of the phone pack.
//
// Covers config.js only: defaults, the code-level clamps (options.json has no min/max, so
// a hand-edited config.json must not be able to hot-loop the poller or blow past the SMS
// segment guard), the two accepted credential shapes, and the two credential-box
// validators that are the entire beginner onboarding path.
//
// Plain node, no framework, fixtures resolved from import.meta.url (the repo harness runs
// every selfcheck from the repo ROOT).

import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  readConfig,
  coerceOption,
  CARD_OPTION_KEYS,
  clampSegments,
  clampKeepDays,
  credentialsOf,
  validateAccountSid,
  validateAuthToken,
  voiceOf,
  voiceCatalog,
  VOICES as VOICES_ALL,
  VOICE_ROWS,
  LANG_NAMES,
  OPTION_DEFAULTS,
} from './config.js'

let pass = 0
let fail = 0
function ok(name, cond, extra = '') {
  if (cond) { pass += 1; console.log(`PASS  ${name}`) } else { fail += 1; console.log(`FAIL  ${name}${extra ? ` — ${extra}` : ''}`) }
}
function eq(name, actual, expected) {
  ok(name, actual === expected, `expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`)
}

// ── clamps ──

// ── coerceOption: the card saves what the person clicked, so one place decides what is legal ──
eq('option: a voice from the list is accepted', coerceOption('voice', 'en-male').value, 'en-male')
eq('option: an invented voice is refused (reason)', coerceOption('voice', 'klingon').reason, 'value')

// ── the voice catalogue (generated from Twilio's Polly table, see config.js) ──
eq('catalogue: a canonical Polly pick is accepted as-is', coerceOption('voice', 'Polly.Zhiyu-Neural').value, 'Polly.Zhiyu-Neural')
ok('catalogue: the picker offers a healthy mainstream set', voiceCatalog('zh').languages.length >= 15, String(voiceCatalog('zh').languages.length))
ok(
  'catalogue: every voice id is a TwiML value',
  voiceCatalog('zh').languages.every((l) => l.voices.every((v) => /^(Polly|Google)\.[A-Za-z0-9-]+$/.test(v.id))),
)
ok(
  'catalogue: no duplicate (voice, language) pair',
  (() => {
    const pairs = voiceCatalog('zh').languages.flatMap((l) => l.voices.map((v) => l.code + '/' + v.id))
    return new Set(pairs).size === pairs.length
  })(),
)
ok(
  'catalogue: every offered voice really exists in the full table, in its own language',
  voiceCatalog('zh').languages.every((l) => l.voices.every((v) => VOICES_ALL[v.id] && VOICES_ALL[v.id].language === l.code)),
)
ok(
  'catalogue: the picker is the mainstream subset, not all 38 locales',
  voiceCatalog('zh').languages.length === 17 &&
    voiceCatalog('zh').languages[0].code === 'cmn-CN' &&
    voiceCatalog('zh').languages.every((l) => ['cmn-CN','yue-CN','en-US','en-GB','en-AU','en-IN','ja-JP','ko-KR','es-ES','es-US','fr-FR','de-DE','it-IT','pt-BR','ru-RU','ar-AE','hi-IN'].includes(l.code)),
  String(voiceCatalog('zh').languages.length),
)
ok(
  'catalogue: a voice outside the picker is still accepted (full table validates)',
  coerceOption('voice', 'Polly.Adriano-Neural').ok === true && voiceOf({ voice: 'Polly.Adriano-Neural' }).language === 'it-IT',
)
ok(
  'catalogue: every language has a bilingual name and one voice at least',
  VOICE_ROWS.every(([code]) => LANG_NAMES[code] && LANG_NAMES[code][0] && LANG_NAMES[code][1]) &&
    voiceCatalog('zh').languages.every((l) => l.voices.length >= 1),
)
ok(
  'catalogue: labels follow the panel language',
  /[\u4e00-\u9fff]/.test(voiceCatalog('zh').languages[0].label) && !/[\u4e00-\u9fff]/.test(voiceCatalog('en').languages[0].label),
  voiceCatalog('zh').languages[0].label + ' / ' + voiceCatalog('en').languages[0].label,
)
eq('catalogue: a legacy alias resolves to its canonical voice', voiceOf({ voice: 'zh-female' }).voice, 'Polly.Zhiyu')
eq('catalogue: Chinese has only Zhiyu in Polly (the male slot is the Google voice)', voiceOf({ voice: 'zh-male' }).voice, 'Google.cmn-CN-Wavenet-B')
eq('catalogue: a picked voice carries its own language', voiceOf({ voice: 'Polly.Hans' }).language, 'de-DE')
eq('option: keep-days above the ceiling is clamped', coerceOption('log-keep-days', 99999).value, 3650)
eq('option: keep-days 0 is lifted to 1', coerceOption('log-keep-days', 0).value, 1)
eq('option: a segment cap of 0 is lifted to 1', coerceOption('sms-segments-max', 0).value, 1)
eq('option: recording accepts the string "true"', coerceOption('record-calls', 'true').value, true)
eq('option: recording accepts "false"', coerceOption('record-calls', 'false').value, false)
ok('option: a key the pack does not declare is refused',
  coerceOption('auth-token', 'x').ok === false && coerceOption('auth-token', 'x').reason === 'unknown')
ok('option: the card renders exactly the three knobs asked for',
  CARD_OPTION_KEYS.length === 3 && CARD_OPTION_KEYS.includes('voice') && CARD_OPTION_KEYS.includes('record-calls') && CARD_OPTION_KEYS.includes('log-keep-days'))

eq('segments: default', clampSegments(undefined), 3)
eq('segments: 0 is lifted to 1 (never "send nothing")', clampSegments(0), 1)
eq('segments: capped at 10', clampSegments(500), 10)

eq('keepDays: default', clampKeepDays(undefined), 30)
eq('keepDays: floor 1', clampKeepDays(0), 1)
eq('keepDays: cap 3650', clampKeepDays(99999), 3650)

// ── readConfig against real files ──
const root = mkdtempSync(join(tmpdir(), 'fatiao-phone-config-'))
const configDir = join(root, 'agent', 'plugins', 'agent-phone')
mkdirSync(configDir, { recursive: true })

try {
  const missing = readConfig(root)
  eq('readConfig: missing config.json → defaults', missing.segmentsMax, OPTION_DEFAULTS['sms-segments-max'])
  eq('readConfig: missing file → empty credentials', missing.accountSid, '')
  eq('readConfig: record calls by default', missing.recordCalls, true)
  eq('readConfig: default voice', missing.voice, 'zh-female')

  writeFileSync(join(configDir, 'config.json'), JSON.stringify({
    'account-sid': '  AC00000000000000000000000000000001  ',
    'auth-token': '0123456789abcdef0123456789abcdef',
    'sms-segments-max': 2,
    voice: 'en-male',
    'record-calls': false,
    'log-keep-days': 7,
  }), 'utf-8')
  const cfg = readConfig(root)
  eq('readConfig: SID is trimmed', cfg.accountSid, 'AC00000000000000000000000000000001')
  ok('readConfig: there is no check-interval setting to read', cfg.pollSeconds === undefined)
  eq('readConfig: segments honoured', cfg.segmentsMax, 2)
  eq('readConfig: voice honoured', cfg.voice, 'en-male')
  eq('readConfig: recording off honoured', cfg.recordCalls, false)
  eq('readConfig: retention honoured', cfg.keepDays, 7)
  eq('voiceOf: known voice maps to a Twilio pair', voiceOf(cfg).language, 'en-US')
  eq('voiceOf: male English', voiceOf(cfg).voice, 'Polly.Matthew')

  writeFileSync(join(configDir, 'config.json'), '{ this is not json', 'utf-8')
  eq('readConfig: corrupt file degrades to defaults, never throws', readConfig(root).segmentsMax, 3)

  writeFileSync(join(configDir, 'config.json'), JSON.stringify({ voice: 'klingon' }), 'utf-8')
  eq('readConfig: an unknown voice falls back instead of sending a bad <Say>', readConfig(root).voice, 'zh-female')

  // ── credentials ──
  eq('credentials: empty → null (the tools fail closed on this)', credentialsOf({ accountSid: '', authToken: '' }), null)
  const authTokenMode = credentialsOf({ accountSid: 'AC1', authToken: 'deadbeefdeadbeefdeadbeefdeadbeef' })
  eq('credentials: auth-token mode user is the account sid', authTokenMode.user, 'AC1')
  eq('credentials: auth-token mode kind', authTokenMode.kind, 'auth-token')
  const keyMode = credentialsOf({ accountSid: 'AC1', authToken: 'SKffffffffffffffffffffffffffffffff:s3cret' })
  eq('credentials: api-key mode splits on the colon', keyMode.user, 'SKffffffffffffffffffffffffffffffff')
  eq('credentials: api-key mode secret', keyMode.secret, 's3cret')
  eq('credentials: api-key mode kind', keyMode.kind, 'api-key')

  // ── the two credential boxes (the whole onboarding flow) ──
  const SID = 'AC0123456789abcdef0123456789abcdef'
  const TOKEN = 'fedcba9876543210fedcba9876543210'

  const goodSid = validateAccountSid(`  ${SID}  `)
  ok('sid: a real one is accepted, and the stray whitespace is trimmed off', goodSid.ok && goodSid.value === SID, JSON.stringify(goodSid))

  const lowerSid = validateAccountSid(SID.toLowerCase())
  ok('sid: a lowercased paste is accepted and the AC prefix is normalized', lowerSid.ok && lowerSid.value === SID, JSON.stringify(lowerSid))

  const emptySid = validateAccountSid('')
  ok('sid: empty names the box to fill in', !emptySid.ok && emptySid.message.includes('Account SID'), JSON.stringify(emptySid))

  const shortSid = validateAccountSid('AC0123456789abcdef')
  ok('sid: a short SID is rejected and the message counts the characters', !shortSid.ok && shortSid.message.includes('18 位'), JSON.stringify(shortSid))

  // The classic parser-era failure: the token search used to return the SID's own 32 hex.
  // With a strict shape per box that class of bug cannot come back, and a SID pasted into
  // the token box is refused rather than 401-ing later.
  const sidInTokenBox = validateAuthToken(SID)
  ok('token: a SID pasted into the token box is refused (not silently stored)', !sidInTokenBox.ok, JSON.stringify(sidInTokenBox))

  const sidWithLabel = validateAccountSid(`Account SID: ${SID}`)
  ok('sid: a label pasted along with the value is refused, not silently trimmed', !sidWithLabel.ok, JSON.stringify(sidWithLabel))

  const goodToken = validateAuthToken(` ${TOKEN} `)
  ok('token: 32 hex is accepted', goodToken.ok && goodToken.value === TOKEN, JSON.stringify(goodToken))

  const emptyToken = validateAuthToken('')
  ok('token: empty names the box to fill in', !emptyToken.ok && emptyToken.message.includes('Auth Token'), JSON.stringify(emptyToken))

  const longToken = validateAuthToken(`${TOKEN}extra`)
  ok('token: a run-on paste is refused', !longToken.ok, JSON.stringify(longToken))

  const keyToken = validateAuthToken(`SKffffffffffffffffffffffffffffffff:${TOKEN}`)
  ok('token: an API Key pair keeps the SK…:secret form', keyToken.ok && keyToken.value === `SKffffffffffffffffffffffffffffffff:${TOKEN}`, JSON.stringify(keyToken))

  const badKey = validateAuthToken('SKshort:secret')
  ok('token: a malformed API Key pair is refused', !badKey.ok, JSON.stringify(badKey))

  // ── i18n catalogue: complete, bilingual, placeholder-consistent ──
  const catalog = JSON.parse(readFileSync(new URL('./locales.json', import.meta.url), 'utf-8'))
  const zhKeys = Object.keys(catalog.zh || {})
  const enKeys = Object.keys(catalog.en || {})
  ok('catalog: both locales exist', !!catalog.zh && !!catalog.en)
  ok('catalog: every zh key exists in en', zhKeys.every((k) => Object.prototype.hasOwnProperty.call(catalog.en, k)),
    zhKeys.filter((k) => !Object.prototype.hasOwnProperty.call(catalog.en, k)).join(', '))
  ok('catalog: every en key exists in zh', enKeys.every((k) => Object.prototype.hasOwnProperty.call(catalog.zh, k)),
    enKeys.filter((k) => !Object.prototype.hasOwnProperty.call(catalog.zh, k)).join(', '))
  ok('catalog: no empty values in either locale',
    [...zhKeys.map((k) => catalog.zh[k]), ...enKeys.map((k) => catalog.en[k])].every((v) => typeof v === 'string' && v.trim().length > 0))
  const placeholders = (s) => (String(s).match(/\{[a-zA-Z0-9_]+\}/g) || []).slice().sort().join(',')
  const mismatched = zhKeys.filter((k) => catalog.en[k] !== undefined && placeholders(catalog.zh[k]) !== placeholders(catalog.en[k]))
  ok('catalog: every {placeholder} in zh also appears in en (and vice versa)', mismatched.length === 0, mismatched.join(', '))
  ok('catalog: covers the whole UI surface', zhKeys.length >= 130, String(zhKeys.length))
  for (const code of [30034, 30006, 30007]) {
    ok(`catalog: the ${code} hint exists in both locales`,
      typeof catalog.zh[`twilio.h${code}`] === 'string' && typeof catalog.en[`twilio.h${code}`] === 'string')
  }

  // ── locale switch on the two credential boxes (the onboarding path) ──
  const zhEmptySid = validateAccountSid('')
  const enEmptySid = validateAccountSid('', 'en')
  ok('sid: the zh empty message is Chinese', zhEmptySid.message.includes('Account SID') && zhEmptySid.message.includes('不能为空'))
  ok('sid: the en empty message is English, with no Chinese tail',
    enEmptySid.message.includes('Account SID') && enEmptySid.message.includes('cannot be empty') && !/[\u4e00-\u9fff]/.test(enEmptySid.message))

  const zhEmptyToken = validateAuthToken('')
  const enEmptyToken = validateAuthToken('', 'en')
  ok('token: the zh empty message is Chinese', zhEmptyToken.message.includes('Auth Token') && zhEmptyToken.message.includes('不能为空'))
  ok('token: the en empty message is English, with no Chinese tail',
    enEmptyToken.message.includes('Auth Token') && enEmptyToken.message.includes('cannot be empty') && !/[\u4e00-\u9fff]/.test(enEmptyToken.message))

  const enShortSid = validateAccountSid('AC0123456789abcdef', 'en')
  ok('sid: the en format error counts the characters in English',
    enShortSid.message.includes('18') && enShortSid.message.includes('Account SID') && !/[\u4e00-\u9fff]/.test(enShortSid.message))
  eq('sid: the default locale stays zh (byte-identical to today)',
    validateAccountSid('AC123').message, validateAccountSid('AC123', 'zh').message)
  eq('token: the default locale stays zh (byte-identical to today)',
    validateAuthToken('nope').message, validateAuthToken('nope', 'zh').message)
} finally {
  rmSync(root, { recursive: true, force: true })
}

console.log(`\nconfig.selfcheck: ${pass} passed, ${fail} failed`)
process.exit(fail ? 1 : 0)
