// telegram/protocol.selfcheck.mjs — pure-function contract for protocol.js.
//
// Pure node, no network, no Electron. Every fixture below is a real Bot API
// update shape (https://core.telegram.org/bots/api#update), so the assertions
// document the wire format the pack must keep parsing after an API change.

import assert from 'node:assert/strict'

import {
  ALLOWED_UPDATES,
  DedupeWindow,
  E_RATE_LIMITED,
  TELEGRAM_BASE_URL,
  TEXT_LIMIT,
  apiUrl,
  buildMultipart,
  chunkText,
  classifyTelegramFailure,
  clipCaption,
  clockTitle,
  entitiesOf,
  fileDownloadUrl,
  inboundMedia,
  isAbortLike,
  isBotAddressed,
  isTelegramToken,
  maskToken,
  mediaGoalLabel,
  messageOf,
  parseCommand,
  parsePeerKey,
  peerKeyForChat,
  roomKey,
  stripBotMention,
  textOf,
  unwrapApiResponse,
} from './protocol.js'
import { newSessionId, roomKeyFor } from '../../sessionmap-core.js'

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

// ── fixtures ──

const BOT = { id: 424242, username: 'fatiao_bot' }

const dmText = {
  update_id: 1001,
  message: {
    message_id: 11,
    from: { id: 777, is_bot: false, username: 'alice', first_name: 'Alice' },
    chat: { id: 777, type: 'private', username: 'alice' },
    date: 1750000000,
    text: '/new',
    entities: [{ type: 'bot_command', offset: 0, length: 4 }],
  },
}

const groupMention = {
  update_id: 1002,
  message: {
    message_id: 12,
    from: { id: 777, is_bot: false, username: 'alice' },
    chat: { id: -1001234567890, type: 'supergroup', title: 'Team' },
    date: 1750000000,
    text: '@fatiao_bot 帮我看下这份表',
    entities: [{ type: 'mention', offset: 0, length: 12 }],
  },
}

const topicMessage = {
  update_id: 1003,
  message: {
    message_id: 13,
    from: { id: 777, is_bot: false, username: 'alice' },
    chat: { id: -1001234567890, type: 'supergroup', title: 'Team', is_forum: true },
    message_thread_id: 42,
    date: 1750000000,
    text: '@fatiao_bot hi',
    entities: [{ type: 'mention', offset: 0, length: 12 }],
  },
}

const photoMessage = {
  update_id: 1004,
  message: {
    message_id: 14,
    from: { id: 777, is_bot: false },
    chat: { id: 777, type: 'private' },
    date: 1750000000,
    caption: '看这个',
    caption_entities: [],
    photo: [
      { file_id: 'small', file_unique_id: 'u1', width: 90, height: 60, file_size: 1200 },
      { file_id: 'big', file_unique_id: 'u2', width: 1280, height: 853, file_size: 240000 },
    ],
  },
}

const documentMessage = {
  update_id: 1005,
  message: {
    message_id: 15,
    from: { id: 777, is_bot: false },
    chat: { id: 777, type: 'private' },
    date: 1750000000,
    document: { file_id: 'doc1', file_unique_id: 'd1', file_name: '季度报告 2026.pdf', mime_type: 'application/pdf', file_size: 4096 },
  },
}

// ── URLs ──

check('apiUrl builds /bot<token>/<method>', () => {
  assert.equal(apiUrl(TELEGRAM_BASE_URL, '123:abc', 'getMe'), 'https://api.telegram.org/bot123:abc/getMe')
  assert.equal(apiUrl('https://mirror.example/', '1:x', 'sendMessage'), 'https://mirror.example/bot1:x/sendMessage')
})

check('fileDownloadUrl uses /file/bot<token>/<path>', () => {
  assert.equal(
    fileDownloadUrl(TELEGRAM_BASE_URL, '123:abc', 'photos/file_1.jpg'),
    'https://api.telegram.org/file/bot123:abc/photos/file_1.jpg',
  )
  assert.equal(
    fileDownloadUrl(TELEGRAM_BASE_URL, '123:abc', '/photos/file_1.jpg'),
    'https://api.telegram.org/file/bot123:abc/photos/file_1.jpg',
  )
})

// ── envelope ──

check('unwrapApiResponse returns result on ok:true', () => {
  const out = unwrapApiResponse({ status: 200, json: { ok: true, result: { id: BOT.id } }, text: '' }, 'getMe')
  assert.deepEqual(out, { id: BOT.id })
})

check('unwrapApiResponse throws with tgCode/retryAfter on ok:false', () => {
  assert.throws(
    () =>
      unwrapApiResponse(
        {
          status: 429,
          json: { ok: false, error_code: 429, description: 'Too Many Requests: retry after 7', parameters: { retry_after: 7 } },
          text: '',
        },
        'sendMessage',
      ),
    (e) => e.tgCode === 429 && e.retryAfter === 7 && e.code === E_RATE_LIMITED && e.op === 'sendMessage',
  )
})

check('unwrapApiResponse falls back to the HTTP status for a non-JSON body', () => {
  assert.throws(
    () => unwrapApiResponse({ status: 502, json: null, text: 'bad gateway' }, 'getUpdates'),
    (e) => e.httpStatus === 502 && e.description === 'bad gateway',
  )
})

check('classifyTelegramFailure splits the three lanes', () => {
  assert.equal(classifyTelegramFailure({ tgCode: 429, retryAfter: 3 }).kind, 'rate-limit')
  assert.equal(classifyTelegramFailure({ httpStatus: 429 }).retryAfterMs, 0)
  assert.equal(classifyTelegramFailure({ tgCode: 500 }).kind, 'transient')
  assert.equal(classifyTelegramFailure({ httpStatus: 503 }).kind, 'transient')
  assert.equal(classifyTelegramFailure({ tgCode: 403, description: 'bot was kicked' }).kind, 'permanent')
  assert.equal(classifyTelegramFailure({ tgCode: 400 }).kind, 'permanent')
  assert.equal(classifyTelegramFailure({}).kind, 'transient')
  assert.equal(classifyTelegramFailure({ name: 'TypeError' }).kind, 'transient')
})

check('isAbortLike treats client deadlines as control flow', () => {
  assert.equal(isAbortLike(Object.assign(new Error('x'), { name: 'AbortError' })), true)
  assert.equal(isAbortLike(Object.assign(new Error('x'), { code: 'UND_ERR_SOCKET' })), true)
  assert.equal(isAbortLike(new Error('real failure')), false)
})

// ── chunking ──

check('chunkText never drops or invents characters', () => {
  const text = 'a'.repeat(200) + '\n' + 'b'.repeat(200) + '。' + 'c'.repeat(200)
  const chunks = chunkText(text, 150)
  assert.equal(chunks.join(''), text)
  assert.ok(chunks.every((c) => c.length > 0 && c.length <= 150))
})

check('chunkText returns a single chunk when it fits', () => {
  assert.deepEqual(chunkText('hi', 3500), ['hi'])
  assert.deepEqual(chunkText('', 3500), [])
})

check('chunkText never exceeds the API text limit', () => {
  const chunks = chunkText('x'.repeat(TEXT_LIMIT * 2), 99_999)
  assert.equal(chunks.length, 2)
  assert.ok(chunks.every((c) => c.length <= TEXT_LIMIT))
})

check('clipCaption caps at the documented 1024 characters', () => {
  assert.equal(clipCaption('a'.repeat(2000)).length, 1024)
  assert.equal(clipCaption('short'), 'short')
})

// ── peer keys / rooms ──

check('peerKeyForChat maps private/group/topic', () => {
  assert.equal(peerKeyForChat({ chatType: 'private', chatId: 777 }), 'chat:777')
  assert.equal(peerKeyForChat({ chatType: 'supergroup', chatId: -1001 }), 'group:-1001')
  assert.equal(peerKeyForChat({ chatType: 'channel', chatId: -1002 }), 'group:-1002')
  assert.equal(peerKeyForChat({ chatType: 'supergroup', chatId: -1001, messageThreadId: 42 }), 'group:-1001:t42')
  assert.equal(peerKeyForChat({ chatType: 'supergroup', chatId: -1001, messageThreadId: 0 }), 'group:-1001')
})

check('parsePeerKey round-trips and rejects junk', () => {
  for (const key of ['chat:777', 'group:-1001', 'group:-1001:t42']) {
    const parsed = parsePeerKey(key)
    assert.ok(parsed, `parses ${key}`)
    assert.equal(peerKeyForChat({ chatType: parsed.chatType, chatId: parsed.chatId, messageThreadId: parsed.messageThreadId }), key)
  }
  assert.equal(parsePeerKey('group:'), null)
  assert.equal(parsePeerKey('nope:1'), null)
  assert.equal(parsePeerKey(''), null)
})

check('two bots never share a session id for the same chat', () => {
  const peer = peerKeyForChat({ chatType: 'private', chatId: 777 })
  const a = roomKey('b1', peer)
  const b = roomKey('b2', peer)
  assert.equal(a, 'b1|chat:777')
  assert.notEqual(a, b)
  assert.notEqual(newSessionId(roomKeyFor('a1', 'telegram', 'b1', a)), newSessionId(roomKeyFor('a1', 'telegram', 'b1', b)))
  assert.equal(newSessionId(roomKeyFor('a1', 'telegram', 'b1', a)), newSessionId(roomKeyFor('a1', 'telegram', 'b1', a)), 'deterministic')
  assert.match(newSessionId(roomKeyFor('a1', 'telegram', 'b1', a)), /^plugin_sess_bot_[0-9a-f]{16}$/)
})

check('messageOf / textOf / entitiesOf pick the right fields', () => {
  assert.equal(messageOf(dmText).message_id, 11)
  assert.equal(messageOf({ update_id: 1, edited_message: { message_id: 99, chat: { id: 1, type: 'private' } } }).message_id, 99)
  assert.equal(messageOf({ update_id: 1 }), null)
  assert.equal(textOf(dmText.message), '/new')
  assert.equal(textOf(photoMessage.message), '看这个')
  assert.equal(textOf({}), '')
  assert.equal(entitiesOf(dmText.message)[0].type, 'bot_command')
  assert.deepEqual(entitiesOf(photoMessage.message), [])
})

// ── addressing ──

check('isBotAddressed: mentions, commands and replies', () => {
  const bot = { botUsername: BOT.username, botUserId: String(BOT.id) }
  assert.equal(isBotAddressed(groupMention.message, { ...bot, groupPolicy: 'mention' }), true)
  assert.equal(isBotAddressed(photoMessage.message, { ...bot, groupPolicy: 'mention' }), false)
  assert.equal(isBotAddressed(photoMessage.message, { ...bot, groupPolicy: 'all' }), true)
  assert.equal(isBotAddressed(groupMention.message, { ...bot, groupPolicy: 'off' }), false)
  // /new@fatiao_bot in a group counts as addressing the bot.
  const cmd = {
    text: '/new@fatiao_bot',
    entities: [{ type: 'bot_command', offset: 0, length: 15 }],
    chat: { type: 'supergroup' },
  }
  assert.equal(isBotAddressed(cmd, { ...bot, groupPolicy: 'mention' }), true)
  // A reply to the bot's own message counts even without a mention.
  const reply = {
    text: '这个呢？',
    chat: { type: 'group' },
    reply_to_message: { message_id: 5, from: { id: BOT.id, is_bot: true, username: BOT.username } },
  }
  assert.equal(isBotAddressed(reply, { ...bot, groupPolicy: 'mention' }), true)
  // A reply to somebody else does not.
  const replyOther = { ...reply, reply_to_message: { from: { id: 999, is_bot: false } } }
  assert.equal(isBotAddressed(replyOther, { ...bot, groupPolicy: 'mention' }), false)
  // text_mention (user without a username) addressed by id.
  const textMention = {
    text: '帮个忙',
    entities: [{ type: 'text_mention', offset: 0, length: 3, user: { id: BOT.id } }],
    chat: { type: 'group' },
  }
  assert.equal(isBotAddressed(textMention, { ...bot, groupPolicy: 'mention' }), true)
})

check('isBotAddressed does not fire on another user mention', () => {
  const other = {
    text: '@someone_else hi',
    entities: [{ type: 'mention', offset: 0, length: 13 }],
    chat: { type: 'group' },
  }
  assert.equal(isBotAddressed(other, { botUsername: BOT.username, botUserId: String(BOT.id), groupPolicy: 'mention' }), false)
})

check('stripBotMention removes the mention and keeps the command', () => {
  const bot = { botUsername: BOT.username, botUserId: String(BOT.id) }
  assert.equal(
    stripBotMention(groupMention.message.text, { ...bot, entities: entitiesOf(groupMention.message) }),
    '帮我看下这份表',
  )
  assert.equal(
    stripBotMention('/new@fatiao_bot', { ...bot, entities: [{ type: 'bot_command', offset: 0, length: 15 }] }),
    '/new',
  )
  assert.equal(
    stripBotMention('@someone_else hi', { ...bot, entities: [{ type: 'mention', offset: 0, length: 13 }] }),
    '@someone_else hi',
  )
  assert.equal(stripBotMention('普通文本', { ...bot, entities: [] }), '普通文本')
})

check('parseCommand accepts the pack commands with an optional @suffix', () => {
  assert.deepEqual(parseCommand('/new'), { command: '/new', arg: '' })
  assert.deepEqual(parseCommand('/NEW@fatiao_bot'), { command: '/new', arg: '' })
  assert.deepEqual(parseCommand('/status extra'), { command: '/status', arg: 'extra' })
  assert.equal(parseCommand('/unknown'), null)
  assert.equal(parseCommand('hi /new'), null)
})

// ── media ──

check('inboundMedia picks the largest photo and names documents', () => {
  const media = inboundMedia(photoMessage.message)
  assert.equal(media.length, 1)
  assert.equal(media[0].kind, 'photo')
  assert.equal(media[0].fileId, 'big')
  assert.equal(media[0].name, 'photo-u2.jpg')
  assert.equal(media[0].label, '[图片]')

  const doc = inboundMedia(documentMessage.message)
  assert.equal(doc.length, 1)
  assert.equal(doc[0].kind, 'document')
  assert.equal(doc[0].name, '季度报告 2026.pdf')
  assert.equal(doc[0].size, 4096)
})

check('inboundMedia covers voice/audio/video/sticker/animation', () => {
  const msg = {
    voice: { file_id: 'v', file_unique_id: 'vu', mime_type: 'audio/ogg', file_size: 10 },
    audio: { file_id: 'a', file_unique_id: 'au', mime_type: 'audio/mpeg', file_size: 11 },
    video: { file_id: 'vi', file_unique_id: 'viu', mime_type: 'video/mp4', file_size: 12 },
    sticker: { file_id: 'st', file_unique_id: 'stu', file_size: 13 },
    animation: { file_id: 'an', file_unique_id: 'anu', mime_type: 'video/mp4', file_size: 14 },
  }
  const kinds = inboundMedia(msg).map((m) => m.kind)
  assert.deepEqual(kinds, ['voice', 'audio', 'video', 'sticker', 'animation'])
  assert.equal(inboundMedia({}).length, 0)
})

check('mediaGoalLabel summarizes a media-only message', () => {
  assert.equal(mediaGoalLabel(inboundMedia(photoMessage.message)), '[图片] photo-u2.jpg')
  assert.equal(mediaGoalLabel([]), '')
})

check('clockTitle is a local YYYYMMDDHHmmss stamp', () => {
  const t = clockTitle(new Date(2026, 0, 2, 3, 4, 5))
  assert.equal(t, '20260102030405')
  assert.match(clockTitle(), /^\d{14}$/)
})

// ── multipart ──

check('buildMultipart emits the Bot API field names and a closing boundary', () => {
  const body = buildMultipart(
    [
      { name: 'chat_id', value: '777' },
      { name: 'message_thread_id', value: '42' },
      { name: 'caption', value: '图' },
      { name: 'photo', filename: 'a b.png', contentType: 'image/png', value: Buffer.from([1, 2, 3]) },
    ],
    'BOUNDARY',
  ).toString('binary')
  assert.ok(body.includes('--BOUNDARY\r\nContent-Disposition: form-data; name="chat_id"\r\n\r\n777\r\n'))
  assert.ok(body.includes('name="message_thread_id"'))
  assert.ok(body.includes('name="photo"; filename="a b.png"'))
  assert.ok(body.includes('Content-Type: image/png'))
  assert.ok(body.endsWith('--BOUNDARY--\r\n'))
})

check('buildMultipart sanitizes quote/CRLF in file names', () => {
  const body = buildMultipart([{ name: 'document', filename: 'a"\r\nb.txt', value: Buffer.from('x') }], 'B').toString()
  assert.ok(body.includes('filename="a___b.txt"'))
})

// ── credentials ──

check('isTelegramToken accepts BotFather shapes and rejects junk', () => {
  assert.equal(isTelegramToken('123456789:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw'), true)
  assert.equal(isTelegramToken(' 123456789:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw '), true)
  assert.equal(isTelegramToken('nope'), false)
  assert.equal(isTelegramToken('123:short'), false)
  assert.equal(isTelegramToken(''), false)
})

check('maskToken keeps the bot id and hides the secret', () => {
  assert.equal(maskToken('123456789:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw'), '123456789:••••')
  assert.equal(maskToken(''), '')
  assert.equal(maskToken('weird'), '••••')
})

// ── dedupe ──

check('DedupeWindow flags repeats and expires them', () => {
  const w = new DedupeWindow(20)
  assert.equal(w.isDuplicate('a'), false)
  assert.equal(w.isDuplicate('a'), true)
  const started = Date.now()
  while (Date.now() - started < 25) {
    /* spin: the window is time-based */
  }
  assert.equal(w.isDuplicate('a'), false)
})

check('ALLOWED_UPDATES only asks for messages', () => {
  assert.deepEqual([...ALLOWED_UPDATES], ['message', 'edited_message'])
})

console.log(`\nprotocol.selfcheck: ${pass} passed, ${fail} failed`)
process.exit(fail === 0 ? 0 : 1)
