// feishu/proto.selfcheck.mjs — wire codec contract for proto.js.
//
// Pure node, no network, no Electron. The frame layout is the platform's, so
// the fixture bytes below are written out by hand (field tags + lengths) instead
// of being produced by the very encoder under test: a self-consistent codec that
// misnumbers a field would otherwise pass.

import assert from 'node:assert/strict'

import {
  FRAME_TYPE_CONTROL,
  FRAME_TYPE_DATA,
  HEADER_BIZ_RT,
  HEADER_MESSAGE_ID,
  HEADER_SUM,
  HEADER_TYPE,
  MSG_TYPE_EVENT,
  MSG_TYPE_PING,
  ackFrame,
  decodeFrame,
  decodeVarint,
  encodeFrame,
  encodeVarint,
  headerValue,
  headersToObject,
  pingFrame,
  setHeader,
} from './proto.js'

let pass = 0
let fail = 0

function check(name, fn) {
  try {
    fn()
    pass++
    console.log(`ok - ${name}`)
  } catch (e) {
    fail++
    console.error(`FAIL - ${name}: ${e && e.message ? e.message : e}`)
  }
}

function show(v) {
  return JSON.stringify(v, (_k, value) => (typeof value === 'bigint' ? `${value}n` : value))
}

function eq(actual, expected, label) {
  assert.deepEqual(actual, expected, `${label}: ${show(actual)} !== ${show(expected)}`)
}

// ── varint ──

check('varint roundtrip at the encoding boundaries', () => {
  for (const n of [0, 1, 127, 128, 129, 300, 16383, 16384, 2 ** 31, 2 ** 40]) {
    const buf = encodeVarint(n)
    const got = decodeVarint(buf, 0)
    eq(Number(got.value), n, `varint ${n}`)
    eq(got.offset, buf.length, `varint ${n} offset`)
  }
})

check('varint handles uint64 ids beyond Number.MAX_SAFE_INTEGER', () => {
  const big = 18446744073709551615n
  const buf = encodeVarint(big)
  eq(buf.length, 10, '10-byte varint')
  eq(decodeVarint(buf, 0).value, big, 'bigint roundtrip')
})

check('varint rejects negatives and refuses to produce garbage', () => {
  assert.throws(() => encodeVarint(-1), /non-negative/)
  assert.throws(() => decodeVarint(Buffer.from([0x80]), 0), /truncated/)
})

// ── frame fixture, bytes written by hand ──
//
// 08 01           field 1 (SeqID)   varint 1
// 10 02           field 2 (LogID)   varint 2
// 18 03           field 3 (service) varint 3
// 20 01           field 4 (method)  varint 1  = data frame
// 2a 0d           field 5 (headers) length 13
//    0a 04 74 79 70 65        key   = "type"
//    12 05 65 76 65 6e 74     value = "event"
// 32 04 6a 73 6f 6e         field 6 (payload_encoding) = "json"
// 42 07 7b 22 61 22 3a 31 7d field 8 (payload) = {"a":1}
const FIXTURE_HEX =
  '08011002180320012a0d0a047479706512056576656e7432046a736f6e42077b2261223a317d'

check('decodes a hand-written frame fixture', () => {
  const frame = decodeFrame(Buffer.from(FIXTURE_HEX, 'hex'))
  eq(frame.seqId, 1, 'seqId')
  eq(frame.logId, 2, 'logId')
  eq(frame.service, 3, 'service')
  eq(frame.method, FRAME_TYPE_DATA, 'method')
  eq(frame.headers, [{ key: 'type', value: 'event' }], 'headers')
  eq(frame.payloadEncoding, 'json', 'payload_encoding')
  eq(frame.payload.toString('utf8'), '{"a":1}', 'payload')
})

check('re-encoding the fixture reproduces the same bytes (no field drift)', () => {
  const frame = decodeFrame(Buffer.from(FIXTURE_HEX, 'hex'))
  eq(encodeFrame(frame).toString('hex'), FIXTURE_HEX, 're-encoded frame')
})

check('unknown future fields are skipped, not fatal', () => {
  // field 15 varint (tag 0x78) and field 20 length-delimited (tag 0xa2 0x01)
  const extra = Buffer.concat([
    Buffer.from(FIXTURE_HEX, 'hex'),
    Buffer.from([0x78, 0x05]),
    Buffer.from([0xa2, 0x01, 0x03, 0x61, 0x62, 0x63]),
  ])
  const frame = decodeFrame(extra)
  eq(frame.seqId, 1, 'known fields still decode')
  eq(frame.payload.toString('utf8'), '{"a":1}', 'payload unaffected')
})

check('logIdNew (field 9) survives the roundtrip', () => {
  const frame = decodeFrame(Buffer.from(FIXTURE_HEX, 'hex'))
  const withNew = { ...frame, logIdNew: 'abc123' }
  const back = decodeFrame(encodeFrame(withNew))
  eq(back.logIdNew, 'abc123', 'LogIDNew')
})

check('header helpers keep order and replace in place', () => {
  const frame = decodeFrame(Buffer.from(FIXTURE_HEX, 'hex'))
  eq(headersToObject(frame).type, 'event', 'object form')
  const withId = setHeader(frame, HEADER_MESSAGE_ID, 'om_x')
  eq(withId.headers.map((h) => h.key), ['type', 'message_id'], 'appended at the end')
  const replaced = setHeader(withId, HEADER_TYPE, 'card')
  eq(replaced.headers.map((h) => h.key), ['message_id', 'type'], 'existing key replaced, order stable')
  eq(headerValue(replaced, HEADER_TYPE), 'card', 'value read back')
  eq(headerValue(replaced, 'nope'), '', 'missing header → empty string')
})

check('ping frame is a control frame with a type:ping header', () => {
  const frame = pingFrame(4242)
  eq(frame.method, FRAME_TYPE_CONTROL, 'method')
  eq(frame.service, 4242, 'service from the endpoint query')
  const back = decodeFrame(encodeFrame(frame))
  eq(headerValue(back, HEADER_TYPE), MSG_TYPE_PING, 'type header')
  eq(back.payload.length, 0, 'no payload')
})

check('ACK echoes the frame, adds biz_rt and answers {"code":200}', () => {
  const frame = decodeFrame(Buffer.from(FIXTURE_HEX, 'hex'))
  const withId = setHeader(setHeader(frame, HEADER_MESSAGE_ID, 'om_abc'), HEADER_SUM, '1')
  const ack = ackFrame(withId, { code: 200, bizRtMs: 17 })
  const back = decodeFrame(encodeFrame(ack))
  eq(headerValue(back, HEADER_MESSAGE_ID), 'om_abc', 'message_id preserved')
  eq(headerValue(back, HEADER_BIZ_RT), '17', 'biz_rt added')
  eq(headerValue(back, HEADER_TYPE), MSG_TYPE_EVENT, 'type preserved')
  eq(JSON.parse(back.payload.toString('utf8')), { code: 200 }, 'response payload')
  eq(back.payloadEncoding, 'json', 'payload_encoding preserved')
  eq(back.seqId, withId.seqId, 'seq id preserved')
})

console.log(`\nproto.selfcheck: ${pass} passed, ${fail} failed`)
process.exit(fail === 0 ? 0 : 1)
