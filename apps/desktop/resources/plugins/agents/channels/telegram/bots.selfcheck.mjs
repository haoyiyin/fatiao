// telegram/bots.selfcheck.mjs — multi-bot store contract for bots.js.
//
// Pure node, no network. A temp dataDir is used for data/bots.json and removed at
// the end. These are the invariants the multi-bot requirement rests on: one
// credential set per bot, secrets never leaving the machine unmasked, no account cap,
// and room keys that cannot collide between two bots.

import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  MASK,
  addBot,
  allowPeer,
  allowedUser,
  botsForUi,
  formatAllowList,
  getBot,
  listBots,
  mergeSecret,
  nextBotId,
  parseAllowList,
  patchBotRuntime,
  readBots,
  removeBot,
  setBotEnabled,
  updateBot,
} from './bots.js'
import { peerKeyForChat, roomKey } from './protocol.js'
import {
  clearSessionContextsFor,
  newSessionId,
  readSessionContext,
  rememberSessionContext,
  roomKeyFor,
} from '../../sessionmap-core.js'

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

const dir = mkdtempSync(join(tmpdir(), 'fatiao-tg-bots-'))
const TOKEN_A = '111111111:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw'
const TOKEN_B = '222222222:BBHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw'

check('missing file reads as an empty list', () => {
  assert.deepEqual(readBots(dir), { version: 1, bots: [], nextNum: 1 })
  assert.deepEqual(listBots(dir), [])
})

check('addBot validates label and token, then assigns b1/b2', () => {
  assert.throws(() => addBot(dir, { label: '', secret: { token: TOKEN_A } }), /名字/)
  assert.throws(() => addBot(dir, { label: 'x', secret: { token: 'nope' } }), /令牌格式/)
  const a = addBot(dir, { label: '工作助理', secret: { token: TOKEN_A } })
  const b = addBot(dir, { label: '生活助理', secret: { token: TOKEN_B } })
  assert.equal(a.id, 'b1')
  assert.equal(b.id, 'b2')
  assert.equal(a.enabled, true)
  assert.equal(a.dmPolicy, 'allowlist')
  assert.equal(a.groupPolicy, 'mention')
  assert.equal(a.chunkChars, 3500)
  assert.equal(a.chunkDelayMs, 1200)
  assert.equal(listBots(dir).length, 2)
})

check('the list is written atomically with no .tmp leftovers', () => {
  const leftovers = readdirSync(dir).filter((f) => f.includes('.tmp'))
  assert.deepEqual(leftovers, [])
  const raw = JSON.parse(readFileSync(join(dir, 'bots.json'), 'utf8'))
  assert.equal(raw.version, 1)
  assert.equal(raw.bots.length, 2)
  assert.equal(raw.nextNum, 3, 'the id counter is persisted')
})

check('the token is stored in clear text ON DISK (backend only) and never leaves masked', () => {
  assert.equal(getBot(dir, 'b1').secret.token, TOKEN_A)
  const ui = botsForUi(listBots(dir))
  assert.equal(ui.bots[0].secret.token, MASK)
  assert.equal(ui.bots[0].tokenHint, '111111111:••••')
  assert.equal(ui.bots[0].hasToken, true)
  assert.equal(JSON.stringify(ui).includes('AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw'), false)
  assert.equal(ui.max, 0, 'no cap is reported (0 = unlimited)')
})

check('mergeSecret keeps the stored token when the mask is echoed back', () => {
  assert.deepEqual(mergeSecret({ token: MASK }, { token: TOKEN_A }), { token: TOKEN_A })
  assert.deepEqual(mergeSecret({ token: TOKEN_B }, { token: TOKEN_A }), { token: TOKEN_B })
  assert.deepEqual(mergeSecret({ token: '' }, { token: TOKEN_A }), { token: '' })
  assert.deepEqual(mergeSecret({}, { token: TOKEN_A }), { token: TOKEN_A })
})

check('updateBot merges a mask echo and applies policy changes', () => {
  const updated = updateBot(dir, 'b1', {
    label: '工作助理 2',
    secret: { token: MASK },
    dmPolicy: 'open',
    groupPolicy: 'all',
    persona: '你是小发。',
    allowedUserIds: '123456789\n@alice',
    chunkChars: 3000,
    chunkDelayMs: 800,
    maxFileMB: 40,
  })
  assert.equal(updated.label, '工作助理 2')
  assert.equal(updated.secret.token, TOKEN_A, 'mask echo keeps the real token')
  assert.equal(updated.dmPolicy, 'open')
  assert.equal(updated.groupPolicy, 'all')
  assert.equal(updated.persona, undefined, 'persona lives on the agent record now, not the bot')
  assert.deepEqual(updated.allowedUserIds, ['123456789', '@alice'])
  assert.equal(updated.chunkChars, 3000)
  assert.equal(updated.maxFileMB, 40)
  // untouched fields survive
  assert.equal(updated.groupPolicy, 'all')
  assert.equal(updated.id, 'b1')
})

check('updateBot clamps numeric ranges and rejects junk policies', () => {
  const u = updateBot(dir, 'b2', { chunkChars: 999999, chunkDelayMs: -5, maxFileMB: 0, groupPolicy: 'weird', dmPolicy: 'nope' })
  assert.equal(u.chunkChars, 4000)
  assert.equal(u.chunkDelayMs, 0)
  assert.equal(u.maxFileMB, 1)
  assert.equal(u.groupPolicy, 'mention')
  assert.equal(u.dmPolicy, 'allowlist')
})

check('updateBot rejects a malformed new token but allows an empty one', () => {
  assert.throws(() => updateBot(dir, 'b2', { secret: { token: '123:short' } }), /令牌格式/)
  assert.equal(updateBot(dir, 'b2', { secret: { token: '' } }).secret.token, '')
  updateBot(dir, 'b2', { secret: { token: TOKEN_B } })
})

check('two bots cannot share one token (Telegram would answer 409 to one poller)', () => {
  assert.throws(() => addBot(dir, { label: 'clone', secret: { token: TOKEN_A } }), /已经在列表里/)
  assert.throws(() => updateBot(dir, 'b2', { secret: { token: TOKEN_A } }), /已经在列表里/)
  // A mask echo is the bot's own token, never a duplicate.
  assert.equal(updateBot(dir, 'b2', { secret: { token: MASK } }).secret.token, TOKEN_B)
})

check('a mask echo of a duplicate token is still the bot’s own token', () => {
  assert.equal(updateBot(dir, 'b1', { label: 'ok', secret: { token: MASK } }).secret.token, TOKEN_A)
})

check('updateBot / removeBot fail closed on an unknown id', () => {
  assert.throws(() => updateBot(dir, 'nope', { label: 'x' }), /不存在/)
  assert.throws(() => removeBot(dir, 'nope'), /不存在/)
})

check('setBotEnabled toggles one bot only', () => {
  setBotEnabled(dir, 'b1', false)
  assert.equal(getBot(dir, 'b1').enabled, false)
  assert.equal(getBot(dir, 'b2').enabled, true)
  setBotEnabled(dir, 'b1', true)
  assert.equal(getBot(dir, 'b1').enabled, true)
})

check('patchBotRuntime records getMe facts and last error', () => {
  const u = patchBotRuntime(dir, 'b1', { botUserId: '424242', botUsername: '@fatiao_bot', lastError: 'boom', lastErrorAt: 5 })
  assert.equal(u.botUserId, '424242')
  assert.equal(u.botUsername, 'fatiao_bot', 'the @ is normalized away')
  assert.equal(u.lastError, 'boom')
  assert.equal(getBot(dir, 'b1').botUserId, '424242')
})

check('nextBotId never recycles a retired id (session keys depend on it)', () => {
  assert.equal(nextBotId([]), 'b1')
  assert.equal(nextBotId([{ id: 'b1' }, { id: 'b3' }]), 'b4', 'the counter only moves forward')
  const created = addBot(dir, { label: 'recycled', secret: { token: '999999999:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw' } })
  const id = created.id
  removeBot(dir, id)
  const again = addBot(dir, { label: 'recycled 2', secret: { token: '888888888:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw' } })
  assert.notEqual(again.id, id, 'a deleted bot id is never handed to another bot')
  const peer = peerKeyForChat({ chatType: 'private', chatId: 1 })
  assert.notEqual(roomKey(again.id, peer), roomKey(id, peer))
  removeBot(dir, again.id)
})

check('there is no account cap: N accounts are all accepted and each is still validated', () => {
  const target = listBots(dir).length + 8
  while (listBots(dir).length < target) {
    const n = listBots(dir).length
    const bot = addBot(dir, { label: `no-cap-${n}`, secret: { token: `12345678${n}:${'A'.repeat(30)}` } })
    assert.ok(bot.id, 'every account is accepted')
  }
  assert.equal(listBots(dir).length, target, 'every account beyond the old cap (5) was accepted')
  const ids = listBots(dir).map((b) => b.id)
  assert.equal(new Set(ids).size, ids.length, 'ids stay unique')
  assert.throws(() => addBot(dir, { label: 'bad', secret: { token: 'nope' } }), /令牌格式/, 'a malformed token is still rejected')
  assert.throws(() => addBot(dir, { label: '', secret: { token: `123456780:${'A'.repeat(30)}` } }), /名字/, 'a missing label is still rejected')
  assert.throws(() => addBot(dir, { label: 'dup', secret: { token: TOKEN_A } }), /已经在列表里/, 'a duplicate token is still rejected')
})

// ── allowlist ──

check('allowedUser matches ids and usernames, fail-closed when empty', () => {
  const bot = { allowedUserIds: ['123456789', '@Alice'] }
  assert.equal(allowedUser(bot, { userId: 123456789 }), true)
  assert.equal(allowedUser(bot, { userId: '123456789' }), true)
  assert.equal(allowedUser(bot, { userId: 1, username: 'alice' }), true)
  assert.equal(allowedUser(bot, { userId: 1, username: 'Alice' }), true)
  assert.equal(allowedUser(bot, { userId: 2, username: 'bob' }), false)
  assert.equal(allowedUser({ allowedUserIds: [] }, { userId: 123456789 }), false, 'empty allowlist denies everyone')
  assert.equal(allowedUser({ allowedUserIds: [] }, {}), false)
})

check('parseAllowList / formatAllowList round-trip', () => {
  assert.deepEqual(parseAllowList('1, 2;\n3\n\n'), ['1', '2', '3'])
  assert.deepEqual(parseAllowList(['a', ' b ']), ['a', 'b'])
  assert.deepEqual(parseAllowList(''), [])
  assert.equal(formatAllowList(['1', '2']), '1\n2')
  assert.deepEqual(parseAllowList(formatAllowList(['1', '2'])), ['1', '2'])
})

// ── multi-bot isolation ──

check('two bots get different room keys and session ids for the same chat', () => {
  const peer = peerKeyForChat({ chatType: 'private', chatId: 1 })
  assert.equal(roomKey('b1', peer), 'b1|chat:1')
  assert.equal(roomKey('b2', peer), 'b2|chat:1')
  const k1 = roomKeyFor('a1', 'telegram', 'b1', peer)
  const k2 = roomKeyFor('a1', 'telegram', 'b2', peer)
  assert.match(k1, /^a1\|telegram\|b1\|chat:1$/)
  assert.notEqual(newSessionId(k1), newSessionId(k2))
})

check('a session context keeps its bot, and deleting a bot clears only its sessions', () => {
  const peerA = peerKeyForChat({ chatType: 'private', chatId: 11 })
  const peerB = peerKeyForChat({ chatType: 'private', chatId: 22 })
  const sidA = newSessionId(roomKeyFor('a1', 'telegram', 'b1', peerA))
  const sidB = newSessionId(roomKeyFor('a1', 'telegram', 'b2', peerB))
  rememberSessionContext(dir, { sessionId: sidA, roomKey: roomKeyFor('a1', 'telegram', 'b1', peerA), agentId: 'a1', channel: 'telegram', botId: 'b1', peerKey: peerA, chatId: '11', chatType: 'private' })
  rememberSessionContext(dir, { sessionId: sidB, roomKey: roomKeyFor('a1', 'telegram', 'b2', peerB), agentId: 'a1', channel: 'telegram', botId: 'b2', peerKey: peerB, chatId: '22', chatType: 'private' })
  assert.equal(readSessionContext(dir, sidA).botId, 'b1')

  const removed = removeBot(dir, 'b1')
  const cleared = clearSessionContextsFor(dir, { channel: 'telegram', botId: removed.id })
  assert.equal(cleared, 1)
  assert.equal(readSessionContext(dir, sidA), null, 'b1 sessions are gone')
  assert.equal(readSessionContext(dir, sidB).botId, 'b2', 'b2 sessions survive')
  assert.equal(existsSync(join(dir, 'bots.json')), true)
})

check('a corrupt context file reads as empty instead of throwing', () => {
  writeFileSync(join(dir, 'sessions.json'), '{not json')
  assert.equal(readSessionContext(dir, newSessionId(roomKeyFor('a1', 'telegram', 'b1', 'chat:1'))), null)
})

check('#199: every validation rejection is CODE-BEARING (a marker in the message + err.code)', () => {
  // The settings page can only localize a rejection it can IDENTIFY: the PORT A
  // chain forwards `{ ok:false, message }` and nothing else, so the code rides at
  // the head of the message as `[CODE]` / `[CODE:arg]`, and `err.code` is set for
  // callers that see the Error itself. Without both, an English UI has nothing
  // to resolve and falls back to the backend's Chinese sentence (#199).
  const codesOf = (fn) => {
    try {
      fn()
    } catch (e) {
      return { code: e.code, message: e.message }
    }
    throw new Error('expected a rejection')
  }
  // A live record to update (earlier checks in this file remove/recycle ids).
  const live = listBots(dir)[0]
  assert.ok(live, 'a bot record must exist for the update cases')
  const liveToken = live.secret.token
  const cases = [
    ['E_BOT_LABEL', () => addBot(dir, { label: '', secret: { token: TOKEN_A } })],
    ['E_BOT_TOKEN', () => addBot(dir, { label: 'x', secret: { token: 'nope' } })],
    ['E_BOT_TOKEN', () => updateBot(dir, live.id, { secret: { token: '123:short' } })],
    ['E_BOT_TOKEN_DUPLICATE', () => addBot(dir, { label: 'dup', secret: { token: liveToken } })],
    ['E_BOT_NOT_FOUND', () => updateBot(dir, 'nope', { label: 'x' })],
    ['E_BOT_NOT_FOUND', () => removeBot(dir, 'nope')],
    ['E_BOT_NOT_FOUND', () => allowPeer(dir, 'nope', 'p1')],
  ]
  for (const [code, fn] of cases) {
    const hit = codesOf(fn)
    assert.equal(hit.code, code, `err.code must be ${code}`)
    assert.match(hit.message, new RegExp(`^\\[${code}(?::[^\\]]*)?\\] `), `message must start with the [${code}] marker: ${hit.message}`)
    // The human sentence stays behind the marker: a log or a non-UI caller still
    // reads something meaningful, and it is still the Chinese pack copy.
    assert.ok(hit.message.replace(/^\[[^\]]*\] /, '').length > 4, 'the message must keep its human sentence')
  }
  // The argument (the bot id) rides along so the locale copy can name it.
  const missing = codesOf(() => removeBot(dir, 'b-missing'))
  assert.match(missing.message, /^\[E_BOT_NOT_FOUND:b-missing\] /, missing.message)
})

rmSync(dir, { recursive: true, force: true })

console.log(`\nbots.selfcheck: ${pass} passed, ${fail} failed`)
process.exit(fail === 0 ? 0 : 1)
