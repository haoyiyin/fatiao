#!/usr/bin/env node
// phone/twilio.selfcheck.mjs — the Twilio REST adapter, driven by a fake fetch.
//
// No network: every call goes through an injected `fetchImpl`, and the assertions are about
// the request that WOULD have gone out (URL, method, auth header, form fields) and about
// how a response (or an error body) turns into a value the tools can use.
//
// The error-mapping assertions matter most: they are the difference between "Twilio said
// 21608" and a beginner knowing they must verify their own number first.

import assert from 'node:assert/strict'
import { createTwilioProvider, TwilioError, composeErrorReason, networkErrorCode, networkHint, networkDetail, NET_TIMEOUT_MS } from './providers/twilio.js'
import { speakTwiml, noticeLocaleFor } from './twiml.js'
import { voiceOf } from './config.js'

let pass = 0
let fail = 0
function ok(name, cond, extra = '') {
  if (cond) { pass += 1; console.log(`PASS  ${name}`) } else { fail += 1; console.log(`FAIL  ${name}${extra ? ` — ${extra}` : ''}`) }
}
function eq(name, actual, expected) {
  ok(name, actual === expected, `expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`)
}

const SID = 'AC0123456789abcdef0123456789abcdef'
const TOKEN = 'fedcba9876543210fedcba9876543210'

/** One captured request + its canned response. */
function recorder({ status = 200, body = {}, bytes = null, throwOnFetch = null } = {}) {
  const calls = []
  const fetchImpl = async (url, init) => {
    calls.push({ url, init })
    if (throwOnFetch) throw throwOnFetch
    return {
      ok: status >= 200 && status < 300,
      status,
      text: async () => (bytes ? '' : JSON.stringify(body)),
      arrayBuffer: async () => bytes ?? new ArrayBuffer(0),
    }
  }
  return { calls, fetchImpl }
}

// The locale travels into the provider factory (the backend rebuilds the provider on a
// locale switch, so the cache key includes it).
const provider = (rec, creds = { accountSid: SID, user: SID, secret: TOKEN, kind: 'auth-token' }, opts = {}) =>
  createTwilioProvider(creds, { fetchImpl: rec.fetchImpl, ...opts })

// ── verify / auth header ──
{
  const rec = recorder({ body: { friendly_name: '我的账号', type: 'Trial', status: 'active' } })
  const out = await provider(rec).verify()
  eq('verify: hits the account resource', rec.calls[0].url, `https://api.twilio.com/2010-04-01/Accounts/${SID}.json`)
  eq('verify: uses GET', rec.calls[0].init.method, 'GET')
  eq('verify: basic auth is account-sid:auth-token', rec.calls[0].init.headers.authorization,
    `Basic ${Buffer.from(`${SID}:${TOKEN}`).toString('base64')}`)
  eq('verify: account name surfaces', out.accountName, '我的账号')
  eq('verify: a trial account is detected (the beginner trap)', out.isTrial, true)
  eq('verify: account type is passed through', out.accountType, 'Trial')
}
{
  const rec = recorder({ body: { friendly_name: 'paid', type: 'Full' } })
  const out = await provider(rec, { accountSid: SID, user: 'SKffffffffffffffffffffffffffffffff', secret: 'sekret', kind: 'api-key' }).verify()
  eq('verify: api-key mode authenticates as the KEY, not the account', rec.calls[0].init.headers.authorization,
    `Basic ${Buffer.from('SKffffffffffffffffffffffffffffffff:sekret').toString('base64')}`)
  eq('verify: but still addresses the account', rec.calls[0].url.includes(`/Accounts/${SID}`), true)
  eq('verify: a full account is not flagged trial', out.isTrial, false)
}

// ── sending SMS ──
{
  const rec = recorder({ status: 201, body: { sid: 'SM123', status: 'queued', num_segments: '2', price: null } })
  const out = await provider(rec).sendSms({ from: '+15550001111', to: '+8613800138000', body: '你好' })
  const call = rec.calls[0]
  eq('sms: posts to the messages collection', call.url, `https://api.twilio.com/2010-04-01/Accounts/${SID}/Messages.json`)
  eq('sms: uses POST', call.init.method, 'POST')
  eq('sms: form encoded', call.init.headers['content-type'], 'application/x-www-form-urlencoded')
  const form = new URLSearchParams(call.init.body)
  eq('sms: From', form.get('From'), '+15550001111')
  eq('sms: To', form.get('To'), '+8613800138000')
  eq('sms: Body', form.get('Body'), '你好')
  eq('sms: sid comes back', out.sid, 'SM123')
  eq('sms: the upstream segment count wins over our estimate', out.segments, '2')
}

// ── errors ──
async function expectThrow(name, rec, creds, check) {
  try {
    await provider(rec, creds).verify()
    ok(name, false, 'no error was thrown')
  } catch (err) {
    ok(name, err instanceof TwilioError && check(err), `${err?.name}: ${err?.message}`)
  }
}
await expectThrow('error: 401/20003 explains bad credentials in Chinese',
  recorder({ status: 401, body: { code: 20003, message: 'Authenticate' } }), undefined,
  (e) => e.message.includes('账号或密钥不对') && e.message.includes('[20003]') && e.message.includes('Authenticate'))
await expectThrow('error: 21608 tells the user to verify their number (trial account)',
  recorder({ status: 400, body: { code: 21608, message: 'unverified' } }), undefined,
  (e) => e.message.includes('试用账号') && e.message.includes('[21608]'))
await expectThrow('error: an unknown code still shows the upstream text verbatim',
  recorder({ status: 400, body: { code: 99999, message: 'Something odd' } }), undefined,
  (e) => e.message.includes('Something odd') && e.message.includes('[99999]') && !e.message.includes('账号或密钥不对'))
await expectThrow('error: a transport failure is reported as a connection problem',
  recorder({ throwOnFetch: new Error('getaddrinfo ENOTFOUND') }), undefined,
  (e) => e.message.includes('连不上 Twilio') && e.message.includes('ENOTFOUND'))
{
  // The error body may be HTML (a proxy in the middle): must not blow up the tool.
  const rec = recorder({ status: 502, body: {}, bytes: null })
  rec.fetchImpl = async () => ({ ok: false, status: 502, text: async () => '<html>bad gateway</html>' })
  try {
    await provider(rec).verify()
    ok('error: a non-json error body is handled', false, 'no throw')
  } catch (err) {
    ok('error: a non-json error body is handled', err.message.includes('502'), err.message)
  }
}

// ── reading messages (the poll path) ──
{
  const rec = recorder({ body: { messages: [
    { sid: 'SMIN', direction: 'inbound', to: '+15550001111', from: '+8613800138000', body: '验证码 889900', status: 'received', date_sent: '2026-10-01T10:00:00Z', num_segments: '1' },
    { sid: 'SMOUT', direction: 'outbound-api', to: '+8613800138000', from: '+15550001111', body: 'hi', status: 'delivered', date_sent: '2026-10-01T09:00:00Z', price: '-0.00790' },
  ] } })
  const rows = await provider(rec).listMessages({ to: '+15550001111', sinceIso: '2026-09-30' })
  const url = rec.calls[0].url
  ok('poll: filtered by our number', url.includes('To=%2B15550001111'), url)
  ok('poll: filtered by date so the page stays small', url.includes('DateSent%3E=2026-09-30'), url)
  eq('poll: both directions come back', rows.length, 2)
  const inbound = rows.find((r) => r.sid === 'SMIN')
  ok('poll: inbound is normalized to direction in', inbound.direction === 'in')
  ok('poll: inbound peer is the sender', inbound.peer === '+8613800138000')
  ok('poll: inbound our-number is the To field', inbound.ourNumber === '+15550001111')
  ok('poll: the timestamp is parsed', typeof inbound.at === 'number' && inbound.at > 0)
  ok('poll: outbound is normalized to direction out', rows.find((r) => r.sid === 'SMOUT').direction === 'out')
}

// ── calls ──
{
  const rec = recorder({ status: 201, body: { sid: 'CA123', status: 'queued' } })
  const twiml = '<Response><Say>hi</Say><Hangup/></Response>'
  const out = await provider(rec).placeCall({ from: '+15550001111', to: '+8613800138000', twiml, record: true, ringSeconds: 999 })
  const form = new URLSearchParams(rec.calls[0].init.body)
  eq('call: posts to the calls collection', rec.calls[0].url.endsWith(`/Accounts/${SID}/Calls.json`), true)
  eq('call: the script travels inline (no public URL needed)', form.get('Twiml'), twiml)
  eq('call: recording requested', form.get('Record'), 'true')
  eq('call: ring time is clamped to the API maximum', form.get('Timeout'), '120')
  eq('call: sid comes back', out.sid, 'CA123')
}
{
  const rec = recorder({ status: 201, body: { sid: 'CA124', status: 'queued' } })
  await provider(rec).placeCall({ from: '+1', to: '+2', twiml: '<Response/>', record: false, ringSeconds: 1 })
  const form = new URLSearchParams(rec.calls[0].init.body)
  eq('call: ring time has a floor too', form.get('Timeout'), '5')
  eq('call: recording is explicitly off, never defaulted by Twilio', form.get('Record'), 'false')
}
{
  const rec = recorder({ body: { sid: 'CA1', status: 'completed', duration: '31', price: '-0.0170', error_code: null, answered_by: 'human' } })
  const out = await provider(rec).getCall('CA1')
  eq('status: duration is a number', out.durationSeconds, 31)
  eq('status: price is passed through', out.price, '-0.0170')
  eq('status: answered_by is kept (machine detection later)', out.answeredBy, 'human')
  eq('status: a null error code stays null', out.errorCode, null)
}
{
  const rec = recorder({ body: { calls: [
    { sid: 'CA1', direction: 'outbound-api', to: '+8613800138000', from: '+15550001111', status: 'completed', duration: '12', start_time: '2026-10-01T10:00:00Z' },
    { sid: 'CA2', direction: 'inbound', to: '+15550001111', from: '+8613900139000', status: 'no-answer', start_time: '2026-10-01T11:00:00Z' },
  ] } })
  const rows = await provider(rec).listCalls({ pageSize: 10, startIso: '2026-10-01' })
  ok('calls list: inbound is normalized', rows.find((r) => r.sid === 'CA2').direction === 'in')
  ok('calls list: duration is numeric', rows.find((r) => r.sid === 'CA1').durationSeconds === 12)
}
{
  const rec = recorder({ body: { sid: 'CA1', status: 'completed' } })
  const out = await provider(rec).endCall('CA1')
  eq('hangup: posts to the call resource', rec.calls[0].url.endsWith('/Calls/CA1.json'), true)
  eq('hangup: sets Status=completed', new URLSearchParams(rec.calls[0].init.body).get('Status'), 'completed')
  eq('hangup: reports the new status', out.status, 'completed')
}

// ── numbers, recordings, balance ──
{
  const rec = recorder({ body: { incoming_phone_numbers: [
    { phone_number: '+15550001111', friendly_name: '主号', capabilities: { sms: true, voice: true } },
    { phone_number: '+15550002222', friendly_name: '只语音', capabilities: { sms: false, voice: true } },
  ] } })
  const rows = await provider(rec).listIncomingNumbers()
  eq('numbers: both rows come back', rows.length, 2)
  eq('numbers: sms capability is mapped', rows[1].canSms, false)
  eq('numbers: voice capability is mapped', rows[1].canCall, true)
  eq('numbers: label is mapped', rows[0].label, '主号')
}
{
  const rec = recorder({ body: { recordings: [{ sid: 'RE1', duration: '12', date_created: '2026-10-01T10:00:00Z' }] } })
  const rows = await provider(rec).listRecordings('CA1')
  ok('recordings: filtered by call', rec.calls[0].url.includes('CallSid=CA1'))
  eq('recordings: duration is numeric', rows[0].durationSeconds, 12)
}
{
  const bytes = new TextEncoder().encode('ID3-fake-mp3').buffer
  const rec = recorder({ bytes })
  const buf = await provider(rec).downloadRecording('RE1', 'mp3')
  ok('recording: the audio URL carries the auth header', rec.calls[0].init.headers.authorization.startsWith('Basic '))
  ok('recording: bytes come back as a Buffer', Buffer.isBuffer(buf) && buf.toString('utf-8') === 'ID3-fake-mp3')
  ok('recording: the format is honoured', rec.calls[0].url.endsWith('/Recordings/RE1.mp3'))
}
{
  const rec = recorder({ status: 404, body: { code: 20404, message: 'not found' } })
  try {
    await provider(rec).downloadRecording('RE9')
    ok('recording: a missing recording throws rather than writing an empty file', false)
  } catch (err) {
    ok('recording: a missing recording throws rather than writing an empty file', err.message.includes('404'), err.message)
  }
}
{
  const rec = recorder({ body: { balance: '12.34', currency: 'USD' } })
  const out = await provider(rec).balance()
  ok('balance: read from the balance resource', rec.calls[0].url.endsWith('/Balance.json'))
  eq('balance: value', out.balance, '12.34')
  eq('balance: currency', out.currency, 'USD')
}

// constructor guard
{
  try {
    createTwilioProvider({ accountSid: '', user: '', secret: '' }, { fetchImpl: async () => ({}) })
    ok('guard: a provider cannot be built without credentials', false)
  } catch (err) {
    ok('guard: a provider cannot be built without credentials', err instanceof TwilioError)
  }
}

// ── locale: the provider speaks the locale it was built with ──
{
  const rec = recorder({ status: 401, body: { code: 20003, message: 'Authenticate' } })
  try {
    await provider(rec, undefined, { locale: 'en' }).verify()
    ok('locale: an en provider explains 20003 in English', false)
  } catch (err) {
    ok('locale: an en provider explains 20003 in English',
      err.message.includes('Wrong account or key') && !/[\u4e00-\u9fff]/.test(err.message), err.message)
  }
}
{
  const zhHint = composeErrorReason(20003, null, 'zh')
  const enHint = composeErrorReason(20003, null, 'en')
  ok('locale: a code hint really switches text per locale',
    zhHint !== enHint && /[\u4e00-\u9fff]/.test(zhHint) && !/[\u4e00-\u9fff]/.test(enHint), `${zhHint} | ${enHint}`)
  eq('locale: the default locale stays zh', composeErrorReason(20003, null), zhHint)
  eq('locale: upstream text wins over the code hint', composeErrorReason(30034, 'carrier said no', 'en'), 'carrier said no')
  ok('locale: an unknown code still yields a non-empty reason', composeErrorReason(99999, null, 'en').length > 0)
}

// ── the real 30034 path: undelivered, error_code set, error_message null ──
{
  const rec = recorder({ body: { sid: 'SM1', status: 'undelivered', error_code: 30034, error_message: null } })
  const out = await provider(rec).getMessage('SM1')
  eq('10dlc: the delivery status comes through', out.status, 'undelivered')
  eq('10dlc: the error code is kept', out.errorCode, 30034)
  // The adapter hands back RAW upstream data; the reason is composed when a record is shown,
  // which is what keeps a stored record from freezing the language it was fetched in.
  eq('10dlc: the adapter does not pre-translate — raw upstream text only', out.errorRaw, '')
  ok('10dlc: a code with no upstream text still composes a reason (never empty)',
    composeErrorReason(out.errorCode, out.errorRaw, 'en').length > 0, JSON.stringify(out))
  ok('10dlc: the reason names A2P 10DLC', composeErrorReason(out.errorCode, out.errorRaw, 'en').includes('10DLC'),
    composeErrorReason(out.errorCode, out.errorRaw, 'en'))
  const en = composeErrorReason(30034, '', 'en')
  ok('10dlc: the en reason names A2P 10DLC and has no Chinese',
    en.includes('10DLC') && !/[\u4e00-\u9fff]/.test(en), en)
}
{
  // The poll path (listMessages) fills the record book, so it must compose too.
  const rec = recorder({ body: { messages: [
    { sid: 'SMU', direction: 'outbound-api', to: '+8613800138000', from: '+15550001111', body: 'hi', status: 'undelivered', error_code: 30034, date_sent: '2026-10-01T09:00:00Z' },
  ] } })
  const rows = await provider(rec).listMessages({ to: '+15550001111', sinceIso: '2026-09-30' })
  eq('10dlc: the poll path stores the raw code + text, no translation', rows[0].errorCode, 30034)
  ok('10dlc: the poll path composes the reason too',
    composeErrorReason(rows[0].errorCode, rows[0].errorRaw, 'en').includes('10DLC'), JSON.stringify(rows[0]))
}
{
  for (const code of [30006, 30007]) {
    const reason = composeErrorReason(code, null, 'en')
    ok(`hint: ${code} has a real sentence, not the bare code`, reason.length > 0 && !reason.includes('error code'), reason)
  }
}

assert.ok(pass > 0)
// ── <Say>: the spoken language follows the chosen voice (Twilio wants them to match) ──
{
  const zh = speakTwiml({ text: '你好', voice: voiceOf({ voice: 'Polly.Zhiyu' }), record: false })
  ok('say: a Chinese voice declares cmn-CN', zh.includes('language="cmn-CN"') && zh.includes('voice="Polly.Zhiyu"'), zh)
  const de = speakTwiml({ text: 'Hallo', voice: voiceOf({ voice: 'Polly.Hans' }), record: false })
  ok('say: picking a German voice moves the language with it', de.includes('language="de-DE"') && de.includes('voice="Polly.Hans"'), de)
  const neural = speakTwiml({ text: 'Hi', voice: voiceOf({ voice: 'Polly.Joanna-Neural' }), record: false })
  ok('say: a neural pick keeps its -Neural suffix', neural.includes('voice="Polly.Joanna-Neural"'), neural)
  ok(
    'notice: the recording notice is Chinese only for a Chinese voice',
    noticeLocaleFor(voiceOf({ voice: 'Polly.Zhiyu' }), 'en') === 'zh' && noticeLocaleFor(voiceOf({ voice: 'Polly.Hans' }), 'zh') === 'en',
  )
}

// ── a network failure must name itself: "fetch failed" is not a diagnosis ──
{
  const dnsErr = Object.assign(new TypeError('fetch failed'), {
    cause: Object.assign(new Error('getaddrinfo ENOTFOUND api.twilio.com'), { code: 'ENOTFOUND' }),
  })
  eq('net: the hidden cause code is dug out', networkErrorCode(dnsErr), 'ENOTFOUND')
  ok('net: the detail names the host, not just "fetch failed"', /ENOTFOUND/.test(networkDetail(dnsErr)) && /api\.twilio\.com/.test(networkDetail(dnsErr)), networkDetail(dnsErr))
  ok('net: a known code carries an actionable hint (zh + en)', networkHint('ENOTFOUND', 'zh').includes('域名解析') && networkHint('ENOTFOUND', 'en').includes('DNS'))
  eq('net: an unknown code stays quiet', networkHint('EBUSYTHING', 'zh'), '')

  const boom = () => {
    throw dnsErr
  }
  const provider = createTwilioProvider({ accountSid: SID, user: SID, secret: TOKEN }, { fetchImpl: boom, locale: 'zh' })
  let message = ''
  try {
    await provider.listIncomingNumbers()
  } catch (err) {
    message = err.message
  }
  ok('net: the panel sentence explains the failure instead of echoing "fetch failed"', message.includes('连不上 Twilio') && message.includes('ENOTFOUND') && message.includes('域名解析'), message)

  const slow = () => {
    throw Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' })
  }
  const provider2 = createTwilioProvider({ accountSid: SID, user: SID, secret: TOKEN }, { fetchImpl: slow, locale: 'zh' })
  let timeoutMsg = ''
  try {
    await provider2.listIncomingNumbers()
  } catch (err) {
    timeoutMsg = err.message
  }
  ok('net: a timeout says how long it waited', /连不上 Twilio/.test(timeoutMsg) && /20/.test(timeoutMsg), timeoutMsg)
  ok('net: every request carries a deadline', typeof NET_TIMEOUT_MS === 'number' && NET_TIMEOUT_MS >= 5000)
}

// ── the history walk needs a real cursor, not a date (DateSent filters are day-granular) ──
{
  const c = recorder({ body: {
    messages: [{ sid: 'SMA', direction: 'inbound', to: '+1555', from: '+1666', body: 'older', status: 'received', date_sent: '2026-09-20T08:00:00Z' }],
    next_page_uri: '/2010-04-01/Accounts/AC0123456789abcdef0123456789abcdef/Messages.json?PageSize=200&Page=1&PageToken=PA9xyz',
  } })
  const page = await provider(c).listMessagesPage({ to: '+1555', sinceIso: '2026-09-01', throughIso: '2026-09-21', pageSize: 200 })
  const url = c.calls[0].url
  ok('walk: the upper bound is inclusive so nothing on the boundary day is skipped', url.includes('DateSent%3C%3D=2026-09-21'), url)
  ok('walk: the page size is the walk\'s own, not the poll default', url.includes('PageSize=200'), url)
  eq('walk: the opaque cursor from next_page_uri is handed back', page.nextToken, 'PA9xyz')
  eq('walk: the page carries the mapped rows', page.messages.length, 1)
  eq('walk: mapped exactly like the poll path does', page.messages[0].direction, 'in')

  const c2 = recorder({ body: { messages: [] } })
  const last = await provider(c2).listMessagesPage({ to: '+1555', pageToken: 'PA9xyz' })
  ok('walk: a cursor is passed through as PageToken', c2.calls[0].url.includes('PageToken=PA9xyz'), c2.calls[0].url)
  eq('walk: no next page means the cursor is null (that is how the walk ends)', last.nextToken, null)

  const rows = await provider(recorder({ body: { messages: [{ sid: 'SMB', direction: 'inbound', to: '+1555', from: '+1666', body: 'x', status: 'received', date_sent: '2026-09-20T08:00:00Z' }] } })).listMessages({ to: '+1555' })
  ok('walk: listMessages still answers with a plain array (the poll path is unchanged)', Array.isArray(rows) && rows.length === 1, JSON.stringify(rows))
}

console.log(`\ntwilio.selfcheck: ${pass} passed, ${fail} failed`)
process.exit(fail ? 1 : 0)
