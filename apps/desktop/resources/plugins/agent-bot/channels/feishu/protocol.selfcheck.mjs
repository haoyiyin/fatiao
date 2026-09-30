// feishu/protocol.selfcheck.mjs — pure-function contract for protocol.js.
//
// Fully offline (no transport, no files): chunking, mention resolution, event /
// content parsing, group policy, filenames. backend.selfcheck drives the same
// code through a live fake platform, so this file exists to pin the EDGES the
// end-to-end path never reaches (an 11th mention, a post message, a traversal
// filename, a message type we do not know yet).

import assert from 'node:assert/strict'

import {
  CHAT_TYPE_GROUP,
  CHAT_TYPE_P2P,
  DEFAULT_CHUNK_CHARS,
  DEFAULT_CHUNK_DELAY_MS,
  DedupeWindow,
  SURFACE_CAPS,
  atPrefix,
  chunkText,
  clockTitle,
  fallbackMediaName,
  groupPolicyAllows,
  inlineAtMarkup,
  isBotSender,
  normalizeInbound,
  parseContent,
  parseEventEnvelope,
  peerKeyFor,
  resolveMentions,
  sanitizeFileName,
} from './protocol.js'

let pass = 0
let fail = 0

async function check(name, fn) {
  try {
    await fn()
    pass++
    console.log(`ok - ${name}`)
  } catch (e) {
    fail++
    console.error(`FAIL - ${name}: ${e && e.message ? e.message : e}`)
  }
}

function eq(actual, expected, label) {
  assert.deepEqual(actual, expected, `${label}: ${JSON.stringify(actual)} !== ${JSON.stringify(expected)}`)
}

const BOT = 'ou_bot'

// ── chunking ──

await check('chunkText never drops or reorders a character', () => {
  const text = `${'段落一。'.repeat(50)}\n${'para two. '.repeat(50)}结尾`
  for (const size of [1, 7, 200, DEFAULT_CHUNK_CHARS]) {
    const chunks = chunkText(text, size)
    eq(chunks.join(''), text, `concat identity at ${size}`)
    assert.ok(chunks.every((c) => c.length <= size), `every chunk within ${size}`)
    assert.ok(chunks.every((c) => c.length > 0), 'no empty chunk')
  }
})

await check('chunkText prefers a sentence/paragraph boundary', () => {
  const chunks = chunkText('第一句。第二句。第三句。', 6)
  eq(chunks, ['第一句。', '第二句。', '第三句。'], 'split on the period')
  eq(chunkText('short', 4000), ['short'], 'under the limit stays whole')
  eq(chunkText('', 10), [], 'empty input → no chunk')
  eq(chunkText('abcdef', 1), ['a', 'b', 'c', 'd', 'e', 'f'], 'hard split survives')
})

await check('chunkText falls back to the default size for nonsense input', () => {
  const text = 'x'.repeat(DEFAULT_CHUNK_CHARS + 1)
  eq(chunkText(text, 0).length, 2, 'zero → default')
  eq(chunkText(text, -5).length, 2, 'negative → default (never 1 char per message)')
  eq(chunkText(text, 'abc').length, 2, 'non-numeric → default')
})

// ── titles & mentions ──

await check('clockTitle is the local YYYYMMDDHHmmss stamp', () => {
  eq(clockTitle(new Date(2026, 8, 29, 7, 5, 3)), '20260929070503', 'local, zero padded')
})

await check('atPrefix builds the real mention tag and is empty without an id', () => {
  eq(atPrefix('ou_x'), '<at user_id="ou_x"></at> ', 'tag + trailing space')
  eq(atPrefix(''), '', 'no id → no prefix')
  eq(atPrefix('  '), '', 'blank id → no prefix')
})

await check('resolveMentions replaces placeholders and drops the bot mention', () => {
  const mentions = [
    { key: '@_user_1', id: { open_id: BOT }, name: '发条' },
    { key: '@_user_2', id: { open_id: 'ou_z' }, name: '小明' },
  ]
  const r = resolveMentions('@_user_1 @_user_2 帮我看看', mentions, BOT)
  eq(r.text, '@小明 帮我看看', 'bot dropped, other kept')
  eq(r.mentionedBot, true, 'bot mention detected')
  eq(r.mentionAll, false, 'not an @all')
  eq(resolveMentions('@_user_1', mentions, BOT).text, '', 'a bare @bot is not a prompt')
})

await check('resolveMentions matches the bot by user_id too, and flags @all', () => {
  eq(resolveMentions('@_user_1 hi', [{ key: '@_user_1', id: { user_id: BOT }, name: 'X' }], BOT).mentionedBot, true, 'user_id form')
  const all = resolveMentions('@_all 大家好', [{ key: '@_all', id: {}, name: '所有人' }], BOT)
  eq(all.mentionAll, true, '@_all detected')
  eq(all.text, '@all 大家好', 'kept readable')
  eq(resolveMentions('@_all hi', [{ key: 'x', id: { open_id: 'all' }, name: '所有' }], BOT).mentionAll, true, 'open_id=all form')
})

await check('resolveMentions handles 11+ mentions (@_user_1 is a prefix of @_user_11)', () => {
  // Names must not contain the mention index: `人1` + the leftover `1` of the
  // mangled `@_user_11` would spell `人11` and hide the bug.
  const names = ['甲', '乙', '丙', '丁', '戊', '己', '庚', '辛', '壬', '癸', '子']
  const mentions = names.map((name, i) => ({ key: `@_user_${i + 1}`, id: { open_id: `ou_${i + 1}` }, name }))
  const text = mentions.map((m) => m.key).join(' ')
  const r = resolveMentions(text, mentions, BOT)
  eq(r.text, names.map((n) => `@${n}`).join(' '), 'every placeholder resolved once')
})

// ── inline <at> markup (post / md) ──

await check('inlineAtMarkup converts the tag and drops the bot', () => {
  eq(inlineAtMarkup('<at user_id="ou_z">小明</at> hi', BOT), '@小明 hi', 'name kept')
  eq(inlineAtMarkup('<at user_id="' + BOT + '">发条</at> hi', BOT), ' hi', 'bot dropped')
  eq(inlineAtMarkup('<at user_id="all">所有人</at> hi', BOT), '@all hi', '@all normalised')
  eq(inlineAtMarkup('<at user_id="ou_z"></at> hi', BOT), ' hi', 'no name, no noise')
})

// ── event envelope ──

await check('parseEventEnvelope tolerates junk without throwing', () => {
  assert.equal(parseEventEnvelope(''), null, 'empty')
  assert.equal(parseEventEnvelope('not json'), null, 'broken json')
  assert.equal(parseEventEnvelope('"str"'), null, 'non-object scalar')
  assert.equal(parseEventEnvelope('[]').header.event_type, undefined, 'array carries no event type')
  const env = parseEventEnvelope(Buffer.from(JSON.stringify({ header: { event_id: 'e1' }, event: { a: 1 } }), 'utf8'))
  eq(env.header.event_id, 'e1', 'header kept')
  eq(env.event, { a: 1 }, 'event kept')
  eq(parseEventEnvelope('{"header":{}}').event, {}, 'missing event → {}')
})

// ── content parsing ──

await check('parseContent maps every documented message type', () => {
  eq(parseContent('text', '{"text":"你好"}').text, '你好', 'text')
  eq(parseContent('image', '{"image_key":"img_1"}').media, [{ kind: 'image', fileKey: 'img_1' }], 'image')
  eq(
    parseContent('file', '{"file_key":"f_1","file_name":"报告.pdf"}').media,
    [{ kind: 'file', fileKey: 'f_1', name: '报告.pdf' }],
    'file',
  )
  eq(parseContent('audio', '{"file_key":"a_1","duration":1200}').media[0].audio, true, 'audio → file')
  eq(parseContent('media', '{"file_key":"m_1","file_name":"v.mp4"}').media[0].video, true, 'media → file')
  eq(parseContent('video', '{"file_key":"m_2"}').media[0].video, true, 'video → file')
  eq(parseContent('sticker', '{"file_key":"s_1"}').media[0].sticker, true, 'sticker → image')
  eq(parseContent('text', '{broken').media, [], 'broken json → nothing')
  eq(parseContent('interactive', '{"config":{}}').text, '', 'cards carry no text we can act on')
  eq(parseContent('image', '{}').media, [], 'no key → no resource')
})

await check('parseContent flattens a rich text (post) message', () => {
  const content = JSON.stringify({
    zh_cn: {
      title: '周报',
      content: [
        [{ tag: 'at', user_id: BOT, user_name: '发条' }, { tag: 'text', text: ' 请写周报' }],
        [{ tag: 'a', text: '链接', href: 'https://example.com' }],
        [{ tag: 'img', image_key: 'img_k' }],
      ],
    },
  })
  const r = parseContent('post', content, { botOpenId: BOT })
  assert.ok(r.text.includes('周报') && r.text.includes('请写周报'), `title + body (${r.text})`)
  assert.ok(!r.text.includes('发条'), 'the bot mention is not part of the prompt')
  assert.ok(r.text.includes('[链接](https://example.com)'), 'links survive')
  eq(r.media, [{ kind: 'image', fileKey: 'img_k' }], 'inline image becomes an attachment')
})

await check('parseContent reads content_v2 posts and prefers them over content', () => {
  const content = JSON.stringify({
    zh_cn: { content: [[{ tag: 'text', text: 'old' }]], content_v2: [[{ tag: 'md', text: 'new <at user_id="ou_z">小明</at>' }]] },
  })
  const r = parseContent('post', content, { botOpenId: BOT })
  assert.ok(r.text.includes('new') && !r.text.includes('old'), `content_v2 wins (${r.text})`)
  assert.ok(r.text.includes('@小明'), 'inline mention readable')
})

// ── normalizeInbound ──

const event = (message, overrides = {}) => ({
  sender: { sender_id: { open_id: 'ou_user', user_id: 'u_1', union_id: 'un_1' }, sender_type: 'user' },
  message: {
    message_id: 'om_1',
    chat_id: 'oc_1',
    chat_type: 'p2p',
    message_type: 'text',
    content: '{"text":"你好"}',
    create_time: '1727000000000',
    ...message,
  },
  ...overrides,
})

await check('normalizeInbound requires real ids and normalizes the sender', () => {
  assert.equal(normalizeInbound(null), null, 'no event')
  assert.equal(normalizeInbound({}), null, 'no message')
  assert.equal(normalizeInbound(event({ message_id: '' })), null, 'no message id')
  assert.equal(normalizeInbound(event({ chat_id: '' })), null, 'no chat id')
  const msg = normalizeInbound(event({}))
  eq(msg.messageId, 'om_1', 'message id')
  eq(msg.chatId, 'oc_1', 'chat id')
  eq(msg.chatType, CHAT_TYPE_P2P, 'chat type')
  eq(msg.sender, { openId: 'ou_user', userId: 'u_1', unionId: 'un_1' }, 'sender ids')
  eq(msg.createTimeMs, 1727000000000, 'create_time as ms')
  eq(normalizeInbound(event({ create_time: 'garbage' })).createTimeMs, 0, 'unparseable time → 0')
  eq(normalizeInbound(event({ message_type: 'unknown_kind' })).text, '', 'unknown type is inert')
})

await check('normalizeInbound strips the bot mention from a group goal', () => {
  const msg = normalizeInbound(
    event({
      chat_type: CHAT_TYPE_GROUP,
      content: '{"text":"@_user_1  写个周报"}',
      mentions: [{ key: '@_user_1', id: { open_id: BOT }, name: '发条' }],
    }),
    { botOpenId: BOT },
  )
  eq(msg.text, '写个周报', 'goal text')
  eq(msg.mentionedBot, true, 'mention flag')
})

// ── policy ──

await check('groupPolicyAllows: p2p always, groups follow the policy', () => {
  const group = { chatType: CHAT_TYPE_GROUP, mentionedBot: false, mentionAll: false }
  eq(groupPolicyAllows('mention', group), false, 'mention required')
  eq(groupPolicyAllows('mention', { ...group, mentionedBot: true }), true, 'mentioned')
  eq(groupPolicyAllows('mention', { ...group, mentionAll: true }), true, '@all counts')
  eq(groupPolicyAllows('all', group), true, 'all messages')
  eq(groupPolicyAllows('off', { ...group, mentionedBot: true }), false, 'off ignores even a mention')
  eq(groupPolicyAllows('nonsense', group), false, 'unknown policy behaves like mention')
  eq(groupPolicyAllows('mention', { chatType: CHAT_TYPE_P2P }), true, 'p2p unaffected')
  eq(groupPolicyAllows('off', null), false, 'no message → no delivery')
})

await check('isBotSender never lets the bot (or another bot) loop', () => {
  eq(isBotSender({ senderType: 'bot', sender: {} }, BOT), true, 'sender_type=bot')
  eq(isBotSender({ senderType: 'user', sender: { openId: BOT } }, BOT), true, 'own open_id')
  eq(isBotSender({ senderType: 'user', sender: { openId: 'ou_other' } }, BOT), false, 'a normal user')
  eq(isBotSender(null, BOT), true, 'missing message → treat as unsafe')
})

await check('peerKeyFor is the chat id for both p2p and groups', () => {
  eq(peerKeyFor('oc_1'), 'chat:oc_1', 'p2p')
  eq(peerKeyFor('oc_grp'), 'chat:oc_grp', 'group')
  eq(peerKeyFor(''), 'chat:', 'empty stays prefixed')
})

// ── filenames ──

await check('sanitizeFileName cannot escape the uploads dir', () => {
  eq(sanitizeFileName('../../evil.md', 'f'), 'evil.md', 'path segments dropped')
  eq(sanitizeFileName('C:\\Users\\x\\报告.pdf', 'f'), '报告.pdf', 'windows path dropped')
  eq(sanitizeFileName('a<b>c:d"e|f?g*h.txt', 'f'), 'a_b_c_d_e_f_g_h.txt', 'reserved characters replaced')
  eq(sanitizeFileName('', 'fallback.bin'), 'fallback.bin', 'empty → fallback')
  eq(sanitizeFileName('   ', 'fallback.bin'), 'fallback.bin', 'blank → fallback')
  eq(sanitizeFileName(`${'x'.repeat(200)}.pdf`, 'f').length, 120, 'clipped to 120')
  assert.ok(sanitizeFileName(`${'x'.repeat(200)}.pdf`, 'f').endsWith('.pdf'), 'extension survives the clip')
  eq(sanitizeFileName('y'.repeat(200), 'f').length, 120, 'no extension → plain clip')
  eq(sanitizeFileName('a.verylongextension', 'f'), 'a.verylongextension', 'short names untouched')
})

await check('fallbackMediaName names unnamed resources distinctly', () => {
  eq(fallbackMediaName({ kind: 'image' }, 1), 'image-1.png', 'image')
  eq(fallbackMediaName({ kind: 'file', sticker: true }, 2), 'sticker-2.bin', 'sticker')
  eq(fallbackMediaName({ kind: 'file', audio: true }, 3), 'voice-3.opus', 'voice')
  eq(fallbackMediaName({ kind: 'file', video: true }, 4), 'video-4.mp4', 'video')
  eq(fallbackMediaName({ kind: 'file' }, 5), 'file-5.bin', 'document')
})

// ── dedupe window ──

await check('DedupeWindow flags a repeat inside the ttl and forgets it after', async () => {
  const w = new DedupeWindow(30)
  eq(w.isDuplicate('a'), false, 'first time')
  eq(w.isDuplicate('a'), true, 'repeat')
  eq(w.isDuplicate('b'), false, 'independent key')
  await new Promise((r) => setTimeout(r, 45))
  eq(w.isDuplicate('a'), false, 'expired')
})

await check('SURFACE_CAPS declares no typing API and the chunk defaults', () => {
  assert.equal('typing' in SURFACE_CAPS, false, 'Feishu has no typing API')
  eq(SURFACE_CAPS.textChunk, { chars: DEFAULT_CHUNK_CHARS, delayMs: DEFAULT_CHUNK_DELAY_MS }, 'declared chunking')
  eq(SURFACE_CAPS.mention, true, 'mentions are supported')
  eq(SURFACE_CAPS.editable, false, 'sent messages cannot be edited')
})

console.log(`\nprotocol.selfcheck: ${pass} passed, ${fail} failed`)
process.exit(fail === 0 ? 0 : 1)
