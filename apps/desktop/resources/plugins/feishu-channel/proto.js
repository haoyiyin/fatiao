// feishu/proto.js — minimal protobuf wire codec for the Feishu long-connection
// envelope (`pbbp2.Frame`). No protobufjs, no npm dependency: the frame is nine
// fields of varint / length-delimited data and the server never sends anything
// else on this socket, so a hand-rolled codec is both smaller and testable.
//
// Wire facts verified against the official Go SDK (MIT):
//   ws/pbbp2.pb.go     — the generated message + field numbers
//   ws/const.go        — header names / message types / frame types
//   ws/client_message.go — data-frame ACK (echo the frame, payload {code:200}, add biz_rt)
//   ws/client_session.go — ping frame shape + pong handling + read deadline
//   https://github.com/larksuite/oapi-sdk-go/tree/v3_main/ws
//
// Field layout (numbers are the contract; do not "improve"):
//   SeqID            = 1  uint64   varint
//   LogID            = 2  uint64   varint
//   service          = 3  int32    varint
//   method           = 4  int32    varint
//   headers          = 5  repeated Header { key = 1 string, value = 2 string }
//   payload_encoding = 6  string
//   payload_type     = 7  string
//   payload          = 8  bytes
//   LogIDNew         = 9  string
//
// Pure module: no I/O, no module-level mutable state (both seats import it).

export const WIRE_VARINT = 0
export const WIRE_64BIT = 1
export const WIRE_LENGTH = 2
export const WIRE_32BIT = 5

/** Frame.method values (`ws/const.go` FrameType). */
export const FRAME_TYPE_CONTROL = 0
export const FRAME_TYPE_DATA = 1

/** `type` header values (`ws/const.go` MessageType). */
export const MSG_TYPE_EVENT = 'event'
export const MSG_TYPE_CARD = 'card'
export const MSG_TYPE_PING = 'ping'
export const MSG_TYPE_PONG = 'pong'

/** Header keys (`ws/const.go`). */
export const HEADER_TYPE = 'type'
export const HEADER_MESSAGE_ID = 'message_id'
export const HEADER_SUM = 'sum'
export const HEADER_SEQ = 'seq'
export const HEADER_TRACE_ID = 'trace_id'
export const HEADER_INSTANCE_ID = 'instance_id'
export const HEADER_BIZ_RT = 'biz_rt'

const MAX_VARINT_BYTES = 10 // 64-bit varint never exceeds 10 bytes

// ── varint ──

/**
 * Encodes a non-negative integer (number | bigint) as a base-128 varint.
 * Returns a Buffer; out-of-range or negative input throws instead of silently
 * truncating a frame id.
 */
export function encodeVarint(value) {
  let v
  try {
    v = typeof value === 'bigint' ? value : BigInt(Math.trunc(Number(value)))
  } catch {
    throw new RangeError(`varint expects an integer, got ${String(value)}`)
  }
  if (v < 0n) throw new RangeError(`varint must be non-negative, got ${v}`)
  const out = []
  for (;;) {
    const byte = Number(v & 0x7fn)
    v >>= 7n
    if (v === 0n) {
      out.push(byte)
      break
    }
    out.push(byte | 0x80)
    if (out.length > MAX_VARINT_BYTES) throw new RangeError('varint too long (>10 bytes)')
  }
  return Buffer.from(out)
}

/**
 * Decodes one varint at `offset`. Returns { value: bigint, offset }.
 * A truncated or over-long varint throws (a malformed frame must surface, not
 * silently decode into garbage that we then ACK back to the server).
 */
export function decodeVarint(buf, offset = 0) {
  let result = 0n
  let shift = 0n
  let i = offset
  for (;;) {
    if (i >= buf.length) throw new RangeError('varint truncated')
    const byte = buf[i]
    i++
    result |= BigInt(byte & 0x7f) << shift
    if ((byte & 0x80) === 0) break
    shift += 7n
    if (shift > 63n) throw new RangeError('varint too long (>10 bytes)')
  }
  return { value: result, offset: i }
}

/** bigint → number when it is exactly representable, else the bigint itself. */
function num(v) {
  return v <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(v) : v
}

// ── field writers ──

function writeTag(field, wireType) {
  return encodeVarint(BigInt(field) * 8n + BigInt(wireType))
}

function writeString(field, value) {
  const bytes = Buffer.from(String(value ?? ''), 'utf8')
  return Buffer.concat([writeTag(field, WIRE_LENGTH), encodeVarint(bytes.length), bytes])
}

function writeBytesField(field, bytes) {
  const body = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes ?? [])
  return Buffer.concat([writeTag(field, WIRE_LENGTH), encodeVarint(body.length), body])
}

function writeVarintField(field, value) {
  return Buffer.concat([writeTag(field, WIRE_VARINT), encodeVarint(value)])
}

function writeHeader(header) {
  const key = Buffer.from(String(header?.key ?? ''), 'utf8')
  const value = Buffer.from(String(header?.value ?? ''), 'utf8')
  return Buffer.concat([
    writeTag(1, WIRE_LENGTH),
    encodeVarint(key.length),
    key,
    writeTag(2, WIRE_LENGTH),
    encodeVarint(value.length),
    value,
  ])
}

// ── frame codec ──

/**
 * Encodes a frame. Every scalar field is written (the Go SDK marks 1–4 as
 * required), so the byte stream is deterministic and diffable in selfchecks.
 */
export function encodeFrame(frame) {
  const parts = [
    writeVarintField(1, frame?.seqId ?? 0),
    writeVarintField(2, frame?.logId ?? 0),
    writeVarintField(3, frame?.service ?? 0),
    writeVarintField(4, frame?.method ?? 0),
  ]
  for (const header of Array.isArray(frame?.headers) ? frame.headers : []) {
    const body = writeHeader(header)
    parts.push(writeTag(5, WIRE_LENGTH), encodeVarint(body.length), body)
  }
  if (frame?.payloadEncoding) parts.push(writeString(6, frame.payloadEncoding))
  if (frame?.payloadType) parts.push(writeString(7, frame.payloadType))
  if (frame?.payload !== undefined && frame?.payload !== null) {
    parts.push(writeBytesField(8, frame.payload))
  }
  if (frame?.logIdNew) parts.push(writeString(9, frame.logIdNew))
  return Buffer.concat(parts)
}

/**
 * Decodes a frame. Unknown fields (wire types 0/1/2/5) are skipped so a newer
 * server revision that adds a field cannot break the channel.
 */
export function decodeFrame(input) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(input ?? [])
  const frame = {
    seqId: 0,
    logId: 0,
    service: 0,
    method: 0,
    headers: [],
    payloadEncoding: '',
    payloadType: '',
    payload: Buffer.alloc(0),
    logIdNew: '',
  }
  let offset = 0
  while (offset < buf.length) {
    const tag = decodeVarint(buf, offset)
    offset = tag.offset
    const field = Number(tag.value >> 3n)
    const wire = Number(tag.value & 7n)
    if (wire === WIRE_VARINT) {
      const got = decodeVarint(buf, offset)
      offset = got.offset
      const value = num(got.value)
      if (field === 1) frame.seqId = value
      else if (field === 2) frame.logId = value
      else if (field === 3) frame.service = Number(got.value)
      else if (field === 4) frame.method = Number(got.value)
      continue
    }
    if (wire === WIRE_LENGTH) {
      const len = decodeVarint(buf, offset)
      offset = len.offset
      const size = Number(len.value)
      if (offset + size > buf.length) throw new RangeError('length-delimited field truncated')
      const body = buf.subarray(offset, offset + size)
      offset += size
      if (field === 5) frame.headers.push(decodeHeader(body))
      else if (field === 6) frame.payloadEncoding = body.toString('utf8')
      else if (field === 7) frame.payloadType = body.toString('utf8')
      else if (field === 8) frame.payload = Buffer.from(body)
      else if (field === 9) frame.logIdNew = body.toString('utf8')
      continue
    }
    if (wire === WIRE_64BIT) {
      offset += 8
      continue
    }
    if (wire === WIRE_32BIT) {
      offset += 4
      continue
    }
    // Wire types 3/4 (deprecated groups) never appear on this socket; a frame
    // we cannot frame correctly must fail loudly rather than desync the cursor.
    throw new RangeError(`unsupported protobuf wire type ${wire} for field ${field}`)
  }
  return frame
}

function decodeHeader(body) {
  const header = { key: '', value: '' }
  let offset = 0
  while (offset < body.length) {
    const tag = decodeVarint(body, offset)
    offset = tag.offset
    const field = Number(tag.value >> 3n)
    const wire = Number(tag.value & 7n)
    if (wire !== WIRE_LENGTH) {
      // Header only has string fields; skip anything else defensively.
      if (wire === WIRE_VARINT) {
        offset = decodeVarint(body, offset).offset
        continue
      }
      if (wire === WIRE_64BIT) { offset += 8; continue }
      if (wire === WIRE_32BIT) { offset += 4; continue }
      throw new RangeError(`unsupported header wire type ${wire}`)
    }
    const len = decodeVarint(body, offset)
    offset = len.offset
    const size = Number(len.value)
    if (offset + size > body.length) throw new RangeError('header field truncated')
    const text = body.subarray(offset, offset + size).toString('utf8')
    offset += size
    if (field === 1) header.key = text
    else if (field === 2) header.value = text
  }
  return header
}

// ── header helpers ──

/** Reads one header value (`''` when absent). */
export function headerValue(frame, key) {
  const list = Array.isArray(frame?.headers) ? frame.headers : []
  for (const header of list) {
    if (header && header.key === key) return String(header.value ?? '')
  }
  return ''
}

/** Returns a copy of the frame with `key` set (existing key is replaced). */
export function setHeader(frame, key, value) {
  const headers = (Array.isArray(frame?.headers) ? frame.headers : []).filter((h) => h?.key !== key)
  headers.push({ key, value: String(value ?? '') })
  return { ...frame, headers }
}

/** Headers as a plain object (last value wins for duplicate keys). */
export function headersToObject(frame) {
  const out = {}
  for (const header of Array.isArray(frame?.headers) ? frame.headers : []) {
    if (header?.key) out[header.key] = String(header.value ?? '')
  }
  return out
}

/** The `{type:'ping'}` control frame sent on the heartbeat interval. */
export function pingFrame(service, { seqId = 0, logId = 0 } = {}) {
  return {
    seqId,
    logId,
    service: Number(service) || 0,
    method: FRAME_TYPE_CONTROL,
    headers: [{ key: HEADER_TYPE, value: MSG_TYPE_PING }],
    payloadEncoding: '',
    payloadType: '',
    payload: Buffer.alloc(0),
    logIdNew: '',
  }
}

/**
 * Builds the ACK the server expects for a data frame: the SAME frame echoed
 * back, `biz_rt` (processing time, ms) added, payload replaced by the JSON
 * response `{"code":200}`.
 *
 * Source: `ws/client_message.go#writeEventResponse` marshals `Response{code,
 * headers, data}` with `NewResponseByCode(http.StatusOK)`. The SDK only ACKs
 * `type:event` frames; we ACK every data frame with 200 — an extra ACK is
 * harmless and stops the server from redelivering a `type:card` frame we
 * deliberately ignore.
 */
export function ackFrame(frame, { code = 200, bizRtMs = 0 } = {}) {
  const withRt = setHeader(frame, HEADER_BIZ_RT, String(Math.max(0, Math.trunc(bizRtMs))))
  // payload_encoding / payload_type stay as received: the SDK echoes the whole
  // frame and only replaces the payload (ws/client_message.go).
  return {
    ...withRt,
    payload: Buffer.from(JSON.stringify({ code }), 'utf8'),
  }
}
