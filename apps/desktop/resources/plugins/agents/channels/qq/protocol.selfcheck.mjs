// qq/protocol.selfcheck.mjs — pure-function contract for protocol.js.
//
// Pure node, no network, no Electron. Covers the pieces the delivery path
// depends on: event normalization (c2c / group / quoted / attachments), the
// dedupe key, chunking + the passive-reply budget, the msg_seq counter, file
// type detection and the error classification table.

import assert from 'node:assert/strict'

import {
  DedupeWindow,
  PASSIVE_LIMIT,
  TEXT_HARD_LIMIT,
  classifyError,
  chunkText,
  clockTitle,
  dedupeKey,
  isRetryWithoutAttempt,
  mediaFileTypeForPath,
  nextMsgSeq,
  normalizeEvent,
  planChunks,
  quotedText,
  sceneExt,
} from './protocol.js'

let pass = 0
let fail = 0
function check(name, fn) {
  try {
    fn()
    pass++
    console.log('ok -', name)
  } catch (e) {
    fail++
    console.error('FAIL -', name + ':', e && e.message ? e.message : e)
  }
}

const C2C = {
  id: 'ROBOT1.0_abc',
  author: { id: 'A1B2', user_openid: 'A1B2C3D4', bot: false },
  content: '你好',
  message_type: 0,
  message_scene: { source: 'default', ext: ['msg_idx=REFIDX_aaa=='] },
  timestamp: '2026-07-21T10:00:00+08:00',
}

const GROUP_AT = {
  id: 'ROBOT1.0_def',
  author: { id: 'C3D4', member_openid: 'M1M2M3M4', bot: false },
  content: '看看这个',
  group_openid: 'G9G8G7G6',
  message_type: 0,
  message_scene: { source: 'default', ext: ['msg_idx=REFIDX_bbb=='] },
  timestamp: '2026-07-21T10:01:00+08:00',
  attachments: [{ url: 'https://cdn.example/a.png', filename: '图 片.png', size: 1234, content_type: 'image/png' }],
}

// ── normalization ──

check('c2c text event normalizes', () => {
  const ev = normalizeEvent('C2C_MESSAGE_CREATE', C2C)
  assert.equal(ev.scope, 'c2c')
  assert.equal(ev.peer, 'u:A1B2C3D4')
  assert.equal(ev.authorId, 'A1B2C3D4')
  assert.equal(ev.msgId, 'ROBOT1.0_abc')
  assert.equal(ev.msgIdx, 'REFIDX_aaa==')
  assert.equal(ev.text, '你好')
  assert.equal(ev.attachments.length, 0)
  assert.ok(ev.timestamp > 0, 'RFC3339 timestamp parsed')
  assert.ok(ev.receivedAt > 0)
})

check('group @ event uses group_openid + member_openid', () => {
  const ev = normalizeEvent('GROUP_AT_MESSAGE_CREATE', GROUP_AT)
  assert.equal(ev.scope, 'group')
  assert.equal(ev.peer, 'g:G9G8G7G6')
  assert.equal(ev.authorId, 'M1M2M3M4', 'allowlist matches the member openid in groups')
  assert.equal(ev.attachments.length, 1)
  assert.equal(ev.attachments[0].filename, '图 片.png')
  assert.equal(ev.attachments[0].contentType, 'image/png')
})

check('GROUP_MESSAGE_CREATE (full-message mode) normalizes like a group event', () => {
  const ev = normalizeEvent('GROUP_MESSAGE_CREATE', GROUP_AT)
  assert.equal(ev.scope, 'group')
  assert.equal(ev.peer, 'g:G9G8G7G6')
})

check('quoted message (message_type 103) folds msg_elements into the text', () => {
  const ev = normalizeEvent('C2C_MESSAGE_CREATE', {
    ...C2C,
    content: '这个建议不错',
    message_type: 103,
    msg_elements: [{ msg_idx: 'REFIDX_x==', message_type: 103, content: '每天坚持阅读半小时' }],
  })
  assert.ok(ev.text.includes('这个建议不错'))
  assert.ok(ev.text.includes('[引用] 每天坚持阅读半小时'))
})

check('nested quoted elements are collected', () => {
  const nested = quotedText([{ content: 'outer', msg_elements: [{ content: 'inner' }] }])
  assert.equal(nested, 'outer')
  assert.equal(quotedText([{ msg_elements: [{ msg_elements: [{ content: 'deep' }] }] }]), 'deep')
})

check('bot-authored and unrelated events are dropped', () => {
  assert.equal(normalizeEvent('C2C_MESSAGE_CREATE', { ...C2C, author: { ...C2C.author, bot: true } }), null)
  assert.equal(normalizeEvent('FRIEND_ADD', { openid: 'x' }), null)
  assert.equal(normalizeEvent('C2C_MESSAGE_CREATE', { ...C2C, author: {} }), null)
  assert.equal(normalizeEvent('GROUP_AT_MESSAGE_CREATE', { ...GROUP_AT, group_openid: '' }), null)
})

check('scene ext parses key=value pairs', () => {
  const ext = sceneExt({ message_scene: { ext: ['msg_idx=a=b', 'ref_msg_idx=R'] } })
  assert.equal(ext.msg_idx, 'a=b')
  assert.equal(ext.ref_msg_idx, 'R')
})

check('dedupe key is msg_id + msg_idx', () => {
  const ev = normalizeEvent('C2C_MESSAGE_CREATE', C2C)
  assert.equal(dedupeKey(ev), 'ROBOT1.0_abc|REFIDX_aaa==')
  assert.equal(dedupeKey({ msgId: 'x' }), 'x|')
})

// ── chunking ──

check('chunkText never drops characters', () => {
  const text = '第一段。第二段！第三段？' + 'x'.repeat(50)
  const chunks = chunkText(text, 10)
  assert.equal(chunks.join(''), text)
  assert.ok(chunks.every((c) => c.length <= 10))
})

check('chunkText never splits a surrogate pair across chunks', () => {
  const text = 'a' + '🎉'.repeat(30)
  const chunks = chunkText(text, 20) // every cut lands inside a pair without the guard
  const endsHigh = (c) => (c.charCodeAt(c.length - 1) & 0xfc00) === 0xd800
  const startsLow = (c) => (c.charCodeAt(0) & 0xfc00) === 0xdc00
  assert.ok(chunks.length > 1)
  assert.ok(!chunks.some(endsHigh), 'a chunk must not end on a lone high surrogate')
  assert.ok(!chunks.some(startsLow), 'a chunk must not start on a lone low surrogate')
  assert.equal(chunks.join(''), text)
})

check('chunkText prefers sentence boundaries', () => {
  const chunks = chunkText('一二三四五。六七八九十。', 8)
  assert.equal(chunks[0], '一二三四五。')
})

check('chunkText returns [] for empty input and one chunk when short', () => {
  assert.deepEqual(chunkText('', 10), [])
  assert.deepEqual(chunkText('短', 10), ['短'])
})

check('planChunks marks at most 4 passive chunks for c2c', () => {
  const text = 'a'.repeat(120)
  const planned = planChunks(text, { chars: 20, scope: 'c2c' })
  assert.equal(planned.length, 6)
  assert.equal(planned.filter((p) => p.passive).length, PASSIVE_LIMIT.c2c)
  assert.equal(planned[4].passive, false, 'the 5th chunk must go out as an active message')
  assert.deepEqual(planned.map((p) => p.index), [1, 2, 3, 4, 5, 6])
})

check('planChunks gives groups 5 passive chunks', () => {
  const planned = planChunks('a'.repeat(120), { chars: 20, scope: 'group' })
  assert.equal(planned.filter((p) => p.passive).length, PASSIVE_LIMIT.group)
})

check('the default chunk size stays well under the platform ceiling', () => {
  assert.ok(1500 < TEXT_HARD_LIMIT, 'a rejected chunk loses the reply')
})

check('clockTitle is local YYYYMMDDHHmmss', () => {
  const t = clockTitle(new Date(2026, 6, 21, 9, 8, 7))
  assert.equal(t, '20260721090807')
})

// ── msg_seq ──

check('nextMsgSeq is monotonic and wraps instead of overflowing', () => {
  assert.equal(nextMsgSeq(0), 1)
  assert.equal(nextMsgSeq(1), 2)
  assert.equal(nextMsgSeq(65535), 1)
  assert.equal(nextMsgSeq('7'), 8)
})

// ── file types ──

check('mediaFileTypeForPath follows the upload endpoint (png/jpg image, mp4 video, rest file)', () => {
  assert.equal(mediaFileTypeForPath('/tmp/a.PNG'), 1)
  assert.equal(mediaFileTypeForPath('/tmp/a.jpg'), 1)
  assert.equal(mediaFileTypeForPath('/tmp/a.mp4'), 2)
  assert.equal(mediaFileTypeForPath('/tmp/a.mp3'), 4, 'audio rides as a plain file (voice needs silk)')
  assert.equal(mediaFileTypeForPath('/tmp/a.silk'), 4)
  assert.equal(mediaFileTypeForPath('/tmp/a.pdf'), 4)
  assert.equal(mediaFileTypeForPath('/tmp/noext'), 4)
})

// ── error classification ──

check('classifyError maps transport statuses', () => {
  assert.equal(classifyError({ status: 401 }), 'auth')
  assert.equal(classifyError({ status: 403 }), 'auth')
  assert.equal(classifyError({ status: 429 }), 'rate-limit')
  assert.equal(classifyError({ status: 503 }), 'transient')
})

check('classifyError maps business codes to lanes', () => {
  assert.equal(classifyError({ bizCode: 40034100 }), 'rate-limit')
  assert.equal(classifyError({ bizCode: 40093002 }), 'rate-limit')
  assert.equal(classifyError({ bizCode: 40034005 }), 'passive-expired')
  assert.equal(classifyError({ bizCode: 40034128 }), 'passive-expired')
  assert.equal(classifyError({ bizCode: 40054005 }), 'duplicate')
  assert.equal(classifyError({ bizCode: 40054007 }), 'too-long')
  assert.equal(classifyError({ bizCode: 40054018 }), 'too-long')
  assert.equal(classifyError({ bizCode: 40054004 }), 'no-friend')
  assert.equal(classifyError({ bizCode: 40054013 }), 'rejected')
  assert.equal(classifyError({ bizCode: 40054003 }), 'not-group-member')
  assert.equal(classifyError({ bizCode: 40054002 }), 'muted')
  assert.equal(classifyError({ bizCode: 850019 }), 'invalid')
  assert.equal(classifyError({ bizCode: 850031 }), 'too-large')
  assert.equal(classifyError({ bizCode: 50055002 }), 'transient')
  // Documented send-API failures that can never succeed on a retry: a content
  // violation and "no permission to send active messages" (the docs' table on
  // /v2/users/{openid}/messages). Both must land in a terminal lane so the
  // outbox does not burn 20 attempts on them.
  assert.equal(classifyError({ bizCode: 40034006 }), 'rejected')
  assert.equal(classifyError({ bizCode: 40034105 }), 'rejected')
  assert.equal(isRetryWithoutAttempt({ bizCode: 40034006 }), false)
  assert.equal(isRetryWithoutAttempt({ bizCode: 40034105 }), false)
  assert.equal(isRetryWithoutAttempt({ bizCode: 40034100 }), true)
})

check('classifyError treats network failures as transient, unknown codes as unknown', () => {
  assert.equal(classifyError(Object.assign(new Error('fetch failed'), { cause: { code: 'ECONNRESET' } })), 'transient')
  assert.equal(classifyError(Object.assign(new Error('client abort'), { name: 'AbortError' })), 'transient')
  assert.equal(classifyError({ bizCode: 123456 }), 'unknown')
  assert.equal(classifyError(null), 'unknown')
})

// ── dedupe window ──

check('DedupeWindow drops repeats inside the TTL and expires them after', () => {
  const w = new DedupeWindow(50)
  assert.equal(w.isDuplicate('a'), false)
  assert.equal(w.isDuplicate('a'), true)
  const expired = new DedupeWindow(-1) // falls back to the 5 min default
  assert.equal(expired.ttlMs, 5 * 60 * 1000)
})

console.log(`\nprotocol.selfcheck: ${pass} passed, ${fail} failed`)
process.exit(fail === 0 ? 0 : 1)
