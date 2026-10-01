#!/usr/bin/env node
// phone/config.selfcheck.mjs — the option surface of the phone pack.
//
// Covers config.js only: defaults, the code-level clamps (options.json has no min/max, so
// a hand-edited config.json must not be able to hot-loop the poller or blow past the SMS
// segment guard), the two accepted credential shapes, and the paste parser that is the
// entire beginner onboarding path.
//
// Plain node, no framework, fixtures resolved from import.meta.url (the repo harness runs
// every selfcheck from the repo ROOT).

import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  readConfig,
  clampPollSeconds,
  clampSegments,
  clampKeepDays,
  credentialsOf,
  parsePastedCredentials,
  voiceOf,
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
eq('poll: default when missing', clampPollSeconds(undefined), 15)
eq('poll: 0 means "do not receive" and survives', clampPollSeconds(0), 0)
eq('poll: an absurdly low value is lifted to the floor', clampPollSeconds(2), 5)
eq('poll: an absurdly high value is capped', clampPollSeconds(99999), 300)
eq('poll: a string from a hand-edited config still parses', clampPollSeconds('30'), 30)
eq('poll: garbage falls back to the default', clampPollSeconds('abc'), 15)
eq('poll: a negative value does not become a hot loop', clampPollSeconds(-5), 0)

eq('segments: default', clampSegments(undefined), 3)
eq('segments: 0 is lifted to 1 (never "send nothing")', clampSegments(0), 1)
eq('segments: capped at 10', clampSegments(500), 10)

eq('keepDays: default', clampKeepDays(undefined), 30)
eq('keepDays: floor 1', clampKeepDays(0), 1)
eq('keepDays: cap 3650', clampKeepDays(99999), 3650)

// ── readConfig against real files ──
const root = mkdtempSync(join(tmpdir(), 'fatiao-phone-config-'))
const configDir = join(root, 'agent', 'plugins', 'phone')
mkdirSync(configDir, { recursive: true })

try {
  const missing = readConfig(root)
  eq('readConfig: missing config.json → defaults', missing.pollSeconds, OPTION_DEFAULTS['poll-seconds'])
  eq('readConfig: missing file → empty credentials', missing.accountSid, '')
  eq('readConfig: record calls by default', missing.recordCalls, true)
  eq('readConfig: default voice', missing.voice, 'zh-female')

  writeFileSync(join(configDir, 'config.json'), JSON.stringify({
    'account-sid': '  AC00000000000000000000000000000001  ',
    'auth-token': '0123456789abcdef0123456789abcdef',
    'poll-seconds': 20,
    'sms-segments-max': 2,
    voice: 'en-male',
    'record-calls': false,
    'log-keep-days': 7,
  }), 'utf-8')
  const cfg = readConfig(root)
  eq('readConfig: SID is trimmed', cfg.accountSid, 'AC00000000000000000000000000000001')
  eq('readConfig: interval honoured', cfg.pollSeconds, 20)
  eq('readConfig: segments honoured', cfg.segmentsMax, 2)
  eq('readConfig: voice honoured', cfg.voice, 'en-male')
  eq('readConfig: recording off honoured', cfg.recordCalls, false)
  eq('readConfig: retention honoured', cfg.keepDays, 7)
  eq('voiceOf: known voice maps to a Twilio pair', voiceOf(cfg).language, 'en-US')
  eq('voiceOf: male English', voiceOf(cfg).voice, 'Polly.Matthew')

  writeFileSync(join(configDir, 'config.json'), '{ this is not json', 'utf-8')
  eq('readConfig: corrupt file degrades to defaults, never throws', readConfig(root).pollSeconds, 15)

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

  // ── the paste parser (the whole onboarding flow) ──
  const SID = 'AC0123456789abcdef0123456789abcdef'
  const TOKEN = 'fedcba9876543210fedcba9876543210'

  const oneLine = parsePastedCredentials(`${SID}:${TOKEN}`)
  ok('paste: "SID:token" one liner', oneLine.ok && oneLine.accountSid === SID && oneLine.authToken === TOKEN, JSON.stringify(oneLine))

  const twoLines = parsePastedCredentials(`Account SID: ${SID}\nAuth Token: ${TOKEN}`)
  ok('paste: labelled two lines', twoLines.ok && twoLines.accountSid === SID && twoLines.authToken === TOKEN, JSON.stringify(twoLines))

  const consoleRow = parsePastedCredentials(`ACCOUNT SID\n${SID}\nAUTH TOKEN\n${TOKEN}\nhide/show`)
  ok('paste: console row with labels and a button label', consoleRow.ok && consoleRow.accountSid === SID && consoleRow.authToken === TOKEN, JSON.stringify(consoleRow))

  const json = parsePastedCredentials(JSON.stringify({ accountSid: SID, authToken: TOKEN }))
  ok('paste: json blob', json.ok && json.accountSid === SID && json.authToken === TOKEN, JSON.stringify(json))

  const apiKey = parsePastedCredentials(`Account SID ${SID}\nAPI Key SKffffffffffffffffffffffffffffffff:${TOKEN}`)
  ok('paste: api key keeps the SK:secret form', apiKey.ok && apiKey.authToken === `SKffffffffffffffffffffffffffffffff:${TOKEN}`, JSON.stringify(apiKey))

  const sidOnly = parsePastedCredentials(SID)
  ok('paste: SID only explains what is missing', !sidOnly.ok && sidOnly.message.includes('Auth Token'), JSON.stringify(sidOnly))

  const nothing = parsePastedCredentials('hello there')
  ok('paste: unrelated text is rejected with a real explanation', !nothing.ok && nothing.message.length > 10, JSON.stringify(nothing))

  eq('paste: empty input', parsePastedCredentials('').ok, false)
  eq('paste: non-string input', parsePastedCredentials(undefined).ok, false)
} finally {
  rmSync(root, { recursive: true, force: true })
}

console.log(`\nconfig.selfcheck: ${pass} passed, ${fail} failed`)
process.exit(fail ? 1 : 0)
