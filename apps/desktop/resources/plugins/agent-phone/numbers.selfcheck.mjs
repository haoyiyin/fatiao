#!/usr/bin/env node
// phone/numbers.selfcheck.mjs — the pack's two data models and its call script.
//
// Covers numbers.js (the number pool), store.js (the record book) and twiml.js (the call
// script) together, because they are one model split three ways: a record without a
// numberId is unreachable in the UI, and a script without the pool has no caller ID.
//
// These modules take `dataRoot` explicitly and own no bridge state, so the fixture is a
// real temp tree — the same shape the pack uses at runtime — and the assertions are about
// files on disk, not about a mock.

import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  MAX_NUMBERS,
  addNumber,
  findNumber,
  listNumbers,
  mergeProviderNumbers,
  normalizePhone,
  numbersFile,
  readNumbers,
  removeNumber,
  setDefault,
  updateNumber,
} from './numbers.js'
import {
  TERMINAL_CALL,
  TERMINAL_SMS,
  findRecordBySid,
  getLastPollAt,
  listRecords,
  markRead,
  pendingRecords,
  pruneRecords,
  recordingsDir,
  removeRecordingFile,
  setLastPollAt,
  unreadInboundCount,
  upsertRecord,
  updateRecordBySid,
} from './store.js'
import { connectTwiml, estimateSegments, escapeXml, noticeLocaleFor, speakTwiml, RECORDING_NOTICE_TEXT } from './twiml.js'

let pass = 0
let fail = 0
function ok(name, cond, extra = '') {
  if (cond) { pass += 1; console.log(`PASS  ${name}`) } else { fail += 1; console.log(`FAIL  ${name}${extra ? ` — ${extra}` : ''}`) }
}
function eq(name, actual, expected) {
  ok(name, actual === expected, `expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`)
}

const root = mkdtempSync(join(tmpdir(), 'fatiao-phone-numbers-'))
const voice = { language: 'cmn-CN', voice: 'Polly.Zhiyu' }
const VOICES_EN = { language: 'en-US', voice: 'Polly.Joanna' }

try {
  // ── normalizePhone ──
  eq('phone: spaces and dashes', normalizePhone(' +86 138-0013-8000 '), '+8613800138000')
  eq('phone: parens and a tel: prefix', normalizePhone('tel:+1 (555) 000-1111'), '+15550001111')
  eq('phone: a 00 international prefix becomes +', normalizePhone('008613800138000'), '+8613800138000')
  eq('phone: a bare national number is accepted as typed', normalizePhone('13800138000'), '+13800138000')
  eq('phone: no digits → null (never a fabricated number)', normalizePhone('call me'), null)
  eq('phone: empty → null', normalizePhone(''), null)
  eq('phone: too long → null', normalizePhone('+12345678901234567890'), null)

  // ── the pool ──
  ok('pool: empty at first', listNumbers(root).length === 0)
  eq('pool: no number resolves when the pool is empty', findNumber(root, ''), null)

  const first = addNumber(root, { phone: '+15550001111', label: '  ' })
  ok('pool: first number added', first.ok, JSON.stringify(first))
  eq('pool: the first number becomes the default', first.row.isDefault, true)
  eq('pool: id comes from the counter', first.row.id, 'n1')

  const second = addNumber(root, { phone: '+15550002222', label: '收码号' })
  ok('pool: second number added', second.ok)
  eq('pool: the second number is not default', second.row.isDefault, false)

  const dup = addNumber(root, { phone: ' +1 (555) 000-1111 ' })
  ok('pool: the same number in another spelling is refused as a duplicate', !dup.ok && dup.message.includes('已经在号码池里'), JSON.stringify(dup))

  const badPhone = addNumber(root, { phone: 'not-a-number' })
  ok('pool: a bad number is refused with the expected format', !badPhone.ok && badPhone.message.includes('+8613800138000'), JSON.stringify(badPhone))

  // Same refusals, English: the callers now carry a locale (default zh).
  const badPhoneEn = addNumber(root, { phone: 'not-a-number' }, 'en')
  ok('pool: the en refusal is English with no Chinese tail',
    !badPhoneEn.ok && badPhoneEn.message.includes('Bad number format') && !/[\u4e00-\u9fff]/.test(badPhoneEn.message), JSON.stringify(badPhoneEn))
  const dupEn = addNumber(root, { phone: ' +1 (555) 000-1111 ' }, 'en')
  ok('pool: the en duplicate refusal is English',
    !dupEn.ok && dupEn.message.includes('already in the pool'), JSON.stringify(dupEn))
  eq('pool: the default locale is still zh (byte-identical)', addNumber(root, { phone: 'not-a-number' }, 'zh').message, badPhone.message)

  // ── findNumber ──
  eq('resolve: by id', findNumber(root, 'n2').phone, '+15550002222')
  eq('resolve: by exact phone', findNumber(root, '+15550002222').id, 'n2')
  eq('resolve: by loose phone spelling', findNumber(root, '555 000 2222').id, 'n2')
  eq('resolve: empty → the default row', findNumber(root, '').id, 'n1')
  eq("resolve: explicit 'default'", findNumber(root, 'default').id, 'n1')
  eq('resolve: an unknown id does not silently fall back to the default', findNumber(root, 'n99'), null)

  setDefault(root, 'n2')
  eq('resolve: after set-default, empty → the new default', findNumber(root, '').id, 'n2')
  eq('pool: only one default survives set-default', listNumbers(root).filter((r) => r.isDefault).length, 1)
  eq('pool: the default sorts first', listNumbers(root)[0].id, 'n2')

  const badBridge = updateNumber(root, 'n1', { bridgeTo: 'nope' })
  ok('update: an invalid "my phone" is refused', !badBridge.ok && badBridge.message.includes('我的手机'), JSON.stringify(badBridge))
  const badBridgeEn = updateNumber(root, 'n1', { bridgeTo: 'nope' }, 'en')
  ok('update: the en "my phone" refusal is English with no Chinese tail',
    !badBridgeEn.ok && badBridgeEn.message.includes('My phone') && !/[\u4e00-\u9fff]/.test(badBridgeEn.message), JSON.stringify(badBridgeEn))
  const bridged = updateNumber(root, 'n1', { bridgeTo: '13800138000', canCall: false })
  ok('update: "my phone" is stored normalized', bridged.ok && bridged.row.bridgeTo === '+13800138000', JSON.stringify(bridged))
  eq('update: canCall can be turned off', listNumbers(root).find((r) => r.id === 'n1').canCall, false)
  eq('update: an unknown id is refused', updateNumber(root, 'n98', { label: 'x' }).ok, false)

  // A hand-edited/legacy file can hold rows with no default; one usable row must still
  // answer an empty ref (that is the one-number case), two must NOT be guessed.
  const solo = mkdtempSync(join(tmpdir(), 'fatiao-phone-solo-'))
  mkdirSync(join(solo, 'agent', 'plugins', 'agent-phone', 'data'), { recursive: true })
  writeFileSync(numbersFile(solo), JSON.stringify({
    numbers: [
      { id: 'n1', phone: '+15550009999', enabled: true, isDefault: false },
      { id: 'n2', phone: '+15550008888', enabled: false, isDefault: false },
    ],
    nextNum: 3,
  }), 'utf-8')
  eq('resolve: a sole enabled row answers an empty ref even without a default', findNumber(solo, '')?.id, 'n1')
  writeFileSync(numbersFile(solo), JSON.stringify({
    numbers: [
      { id: 'n1', phone: '+15550009999', enabled: true, isDefault: false },
      { id: 'n2', phone: '+15550008888', enabled: true, isDefault: false },
    ],
    nextNum: 3,
  }), 'utf-8')
  eq('resolve: two usable rows and no default is NOT guessed — the caller must say which', findNumber(solo, ''), null)
  eq('resolve: an explicit id still works when nothing is default', findNumber(solo, 'n2')?.phone, '+15550008888')
  rmSync(solo, { recursive: true, force: true })

  // ── removing the default hands the role on ──
  eq('remove: the default row is gone', removeNumber(root, 'n2').ok, true)
  eq('remove: the default role moves to a surviving row', listNumbers(root).find((r) => r.isDefault)?.id, 'n1')
  eq('remove: the removed id is never handed out again', addNumber(root, { phone: '+15550003333' }).row.id, 'n3')

  // ── the pool file is atomic and tolerant ──
  ok('pool file exists', existsSync(numbersFile(root)))
  ok('pool file is valid json', !!JSON.parse(readFileSync(numbersFile(root), 'utf-8')).numbers)
  ok('no .tmp file is left behind', !readdirSync(join(root, 'agent', 'plugins', 'agent-phone', 'data')).some((f) => f.endsWith('.tmp')))
  writeFileSync(numbersFile(root), '{ broken', 'utf-8')
  eq('a corrupt pool degrades to empty instead of throwing', listNumbers(root).length, 0)
  eq('a corrupt pool keeps the counter usable', readNumbers(root).nextNum, 1)

  // ── provider merge ──
  const merged = mergeProviderNumbers(root, [
    { phone: '+15550004444', label: '未加入的号', canSms: true, canCall: true },
  ])
  eq('merge: an unknown provider number becomes a candidate, not a row', merged.candidates.length, 1)
  eq('merge: nothing is added behind the user’s back', listNumbers(root).length, 0)
  addNumber(root, { phone: '+15550004444' })
  mergeProviderNumbers(root, [{ phone: '+15550004444', canSms: true, canCall: false }])
  eq('merge: capabilities of a known row are refreshed', listNumbers(root)[0].canCall, false)
  eq('merge: the cap is a real constant', MAX_NUMBERS, 50)

  // ── the record book ──
  const smsOut = upsertRecord(root, {
    kind: 'sms', numberId: 'n1', ourNumber: '+15550001111', peer: '+8613800138000',
    direction: 'out', text: 'hi', sid: 'SMOUT1', status: 'queued', segments: 1,
  })
  ok('book: an outbound sms is inserted', smsOut.inserted === true)
  eq('book: outbound rows start read', smsOut.record.read, true)

  const again = upsertRecord(root, {
    kind: 'sms', numberId: 'n1', ourNumber: '+15550001111', peer: '+8613800138000',
    direction: 'out', text: 'hi', sid: 'SMOUT1', status: 'delivered',
  })
  ok('book: the same upstream sid updates instead of duplicating', again.inserted === false)
  eq('book: two rows became one', listRecords(root, { kind: 'sms', limit: 50 }).length, 1)
  eq('book: the status update landed', findRecordBySid(root, 'sms', 'SMOUT1').status, 'delivered')

  const smsIn = upsertRecord(root, {
    kind: 'sms', numberId: 'n1', ourNumber: '+15550001111', peer: '+8613900139000',
    direction: 'in', text: '验证码 445566，5 分钟内有效', sid: 'SMIN1', status: 'received', read: false,
  })
  eq('book: an inbound row is unread by default', smsIn.record.read, false)
  eq('book: unread inbound count', unreadInboundCount(root), 1)
  eq('book: filtering by direction', listRecords(root, { kind: 'sms', direction: 'inbound' }).length, 1)
  eq('book: filtering by number', listRecords(root, { kind: 'sms', numberId: 'n9' }).length, 0)
  eq('book: newest first', listRecords(root, { kind: 'sms' })[0].sid, 'SMIN1')
  eq('book: limit is clamped, not trusted', listRecords(root, { kind: 'sms', limit: 10_000 }).length, 2)
  eq('book: markRead reports what changed', markRead(root, [smsIn.record.id]), 1)
  eq('book: markRead is idempotent', markRead(root, [smsIn.record.id]), 0)
  eq('book: unread count cleared', unreadInboundCount(root), 0)

  upsertRecord(root, {
    kind: 'call', numberId: 'n1', ourNumber: '+15550001111', peer: '+8613800138000',
    direction: 'out', text: '通知', sid: 'CA1', status: 'in-progress',
  })
  eq('book: pending records are the non-terminal ones', pendingRecords(root, 'call').length, 1)
  updateRecordBySid(root, 'call', 'CA1', { status: 'completed', durationSeconds: 31 })
  eq('book: a terminal call leaves the pending set', pendingRecords(root, 'call').length, 0)
  eq('book: terminal sets are the shared constants', TERMINAL_CALL.has('completed') && TERMINAL_SMS.has('delivered'), true)
  eq('book: updating an unknown sid is a no-op', updateRecordBySid(root, 'call', 'CA9', { status: 'x' }), null)

  setLastPollAt(root, 1234)
  eq('book: last-poll watermark round-trips', getLastPollAt(root), 1234)

  // ── retention ──
  const old = upsertRecord(root, {
    kind: 'call', numberId: 'n1', ourNumber: '+15550001111', peer: '+8613800138000',
    direction: 'out', sid: 'CA_OLD', status: 'completed', recordingSid: 'RE1', createdAt: Date.now() - 40 * 24 * 3600_000,
  })
  const dir = recordingsDir(root)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'RE1.mp3'), 'fake-mp3')
  const pruned = pruneRecords(root, 30)
  ok('retention: the old row is dropped', pruned.dropped >= 1, JSON.stringify(pruned))
  eq('retention: its recording is reported for deletion', pruned.recordings.includes('RE1'), true)
  ok('retention: a missing recording file is not an error', removeRecordingFile(root, 'RE1') === true)
  eq('retention: the file is gone', existsSync(join(dir, 'RE1.mp3')), false)
  eq('retention: deleting it twice is false, not a throw', removeRecordingFile(root, 'RE1'), false)
  ok('retention: the surviving rows are kept', !!findRecordBySid(root, 'sms', 'SMOUT1'))
  ok('retention: the dropped row is gone', !findRecordBySid(root, 'call', old.record.sid))

  // ── the call script ──
  eq('xml: & is escaped', escapeXml('a&b'), 'a&amp;b')
  eq('xml: < is escaped', escapeXml('<b>'), '&lt;b&gt;')
  eq('xml: quotes are escaped', escapeXml('say "hi"'), 'say &quot;hi&quot;')

  const speak = speakTwiml({ text: '你有一个预约', voice, record: false })
  ok('speak: says the text with the configured voice', speak.includes('<Say language="cmn-CN" voice="Polly.Zhiyu">你有一个预约</Say>'), speak)
  ok('speak: hangs up so the call does not sit open', speak.includes('<Hangup/>'))
  ok('speak: no recording notice when not recording', !speak.includes(RECORDING_NOTICE_TEXT))

  const speakRec = speakTwiml({ text: '你有一个预约', voice, record: true })
  const noticeAt = speakRec.indexOf(RECORDING_NOTICE_TEXT)
  const textAt = speakRec.indexOf('你有一个预约')
  ok('speak: the recording notice is spoken before the content', noticeAt >= 0 && noticeAt < textAt, speakRec)
  ok('speak: a script injected by the model cannot escape the XML', !speakTwiml({ text: '</Say><Dial>+1</Dial>', voice, record: false }).includes('<Dial>'))

  // The recording notice is spoken text: its language follows the VOICE that reads it (the
  // same ears hear the announcement), with the reported locale only as a fallback.
  eq('speak: the exported zh notice is unchanged', RECORDING_NOTICE_TEXT, '本通话会被录音。')
  const speakEn = speakTwiml({ text: 'hello', voice: VOICES_EN, record: true, locale: 'zh' })
  ok('speak: an en-US voice gets the English notice even when the app locale is zh',
    speakEn.includes('This call will be recorded.') && !speakEn.includes('本通话会被录音。'), speakEn)
  const speakZh = speakTwiml({ text: '你有一个预约', voice, record: true, locale: 'en' })
  ok('speak: a cmn-CN voice keeps the Chinese notice even when the app locale is en',
    speakZh.includes('本通话会被录音。') && !speakZh.includes('This call will be recorded.'), speakZh)
  eq('speak: a voice with no language falls back to the reported locale',
    noticeLocaleFor({ voice: 'X' }, 'en'), 'en')

  const connect = connectTwiml({ to: '+8613800138000', callerId: '+15550001111', voice, notice: '正在为您转接' })
  ok('connect: dials the target with the virtual number as caller id', connect.includes('<Dial callerId="+15550001111" timeout="45" answerOnBridge="true">+8613800138000</Dial>'), connect)
  ok('connect: the notice is optional', !connectTwiml({ to: '+1', callerId: '+2', voice }).includes('<Say'))

  eq('segments: empty body is one segment', estimateSegments(''), 1)
  eq('segments: ascii 160 fits one', estimateSegments('a'.repeat(160)), 1)
  eq('segments: ascii 161 needs two', estimateSegments('a'.repeat(161)), 2)
  eq('segments: chinese text falls to the ucs-2 budget', estimateSegments('中'.repeat(71)), 2)
  eq('segments: exactly 70 chinese chars fit one', estimateSegments('中'.repeat(70)), 1)
} finally {
  rmSync(root, { recursive: true, force: true })
}

console.log(`\nnumbers.selfcheck: ${pass} passed, ${fail} failed`)
process.exit(fail ? 1 : 0)
