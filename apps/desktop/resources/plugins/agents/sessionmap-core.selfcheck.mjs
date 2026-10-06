// sessionmap-core.selfcheck.mjs — sticky room→session ids + context registry.
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  clearSessionContextsFor,
  countSessionContextsFor,
  createStickyStore,
  isSessionId,
  listSessionContexts,
  newSessionId,
  readSessionContext,
  rememberSessionContext,
  roomKeyFor,
} from './sessionmap-core.js'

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

const dir = mkdtempSync(join(tmpdir(), 'fatiao-agentbot-sessions-'))
const store = createStickyStore({
  sessionIdsFile: join(dir, 'session-ids.json'),
  roomsFile: join(dir, 'rooms.json'),
})

check('room keys embed the agent (two agents never share a room)', () => {
  assert.equal(roomKeyFor('a1', 'telegram', 'b1', 'chat:7'), 'a1|telegram|b1|chat:7')
  assert.notEqual(roomKeyFor('a1', 'telegram', 'b1', 'chat:7'), roomKeyFor('a2', 'telegram', 'b1', 'chat:7'))
})

check('newSessionId is deterministic and prefixed', () => {
  const id = newSessionId('a1|telegram|b1|chat:7')
  assert.match(id, /^plugin_sess_bot_[0-9a-f]{16}$/)
  assert.equal(id, newSessionId('a1|telegram|b1|chat:7'))
  assert.notEqual(id, newSessionId('a1|telegram|b2|chat:7'))
  assert.ok(isSessionId(id))
  assert.equal(isSessionId('../../etc'), false)
})

check('remember wins over the derived id (tombstone rebind is sticky)', () => {
  const key = roomKeyFor('a1', 'telegram', 'b1', 'chat:7')
  const derived = store.sessionId(key)
  store.remember(key, 'plugin_sess_bot_rebound0000001')
  assert.equal(store.sessionId(key), 'plugin_sess_bot_rebound0000001')
  assert.notEqual(derived, store.sessionId(key))
  // invalid ids are refused, the old value stays
  store.remember(key, '../oops')
  assert.equal(store.sessionId(key), 'plugin_sess_bot_rebound0000001')
})

check('rotation gives a fresh session and forgets the sticky id', () => {
  const key = roomKeyFor('a1', 'telegram', 'b1', 'chat:7')
  const rotated = store.rotate(key)
  assert.equal(store.rotation(key), 1)
  assert.equal(store.sessionId(key), rotated)
  assert.equal(rotated, newSessionId(`${key}#1`))
  assert.notEqual(rotated, newSessionId(key))
})

check('entries of OTHER rooms survive a rotation (preserved across rotation)', () => {
  const other = roomKeyFor('a1', 'telegram', 'b1', 'chat:8')
  store.remember(other, 'plugin_sess_bot_chat8fixed00001')
  store.rotate(roomKeyFor('a1', 'telegram', 'b1', 'chat:7'))
  assert.equal(store.sessionId(other), 'plugin_sess_bot_chat8fixed00001')
})

check('corrupt sticky/rooms files are tolerated', () => {
  const bad = mkdtempSync(join(tmpdir(), 'fatiao-agentbot-badmap-'))
  try {
    writeFileSync(join(bad, 'session-ids.json'), '{not json')
    writeFileSync(join(bad, 'rooms.json'), '{not json')
    const s = createStickyStore({ sessionIdsFile: join(bad, 'session-ids.json'), roomsFile: join(bad, 'rooms.json') })
    assert.match(s.sessionId('a1|telegram|b1|chat:1'), /^plugin_sess_bot_/)
  } finally {
    rmSync(bad, { recursive: true, force: true })
  }
})

check('session context round-trip + fail-closed validation', () => {
  const sid = newSessionId('a1|telegram|b1|chat:9')
  rememberSessionContext(dir, {
    sessionId: sid,
    roomKey: 'a1|telegram|b1|chat:9',
    agentId: 'a1',
    channel: 'telegram',
    botId: 'b1',
    peerKey: 'chat:9',
    chatId: '9',
    chatType: 'private',
  })
  const rec = readSessionContext(dir, sid)
  assert.equal(rec.agentId, 'a1')
  assert.equal(rec.chatId, '9')
  assert.equal(readSessionContext(dir, 'plugin_sess_bot_unknown0000000'), null)
  assert.equal(readSessionContext(dir, '../etc'), null)
  assert.throws(() => rememberSessionContext(dir, { sessionId: '../etc' }), /invalid session id/)
})

check('listSessionContexts mirrors the read filter and every row carries sessionId', () => {
  // Fresh dir so earlier checks' records do not leak into the expected set.
  const list = mkdtempSync(join(tmpdir(), 'fatiao-agentbot-listctx-'))
  try {
    const good = newSessionId('a1|telegram|b1|chat:1')
    rememberSessionContext(list, { sessionId: good, roomKey: 'a1|telegram|b1|chat:1', agentId: 'a1', channel: 'telegram', botId: 'b1', peerKey: 'chat:1', lastInboundAt: 200 })
    const alsoGood = newSessionId('a1|wechat|b2|chat:2')
    rememberSessionContext(list, { sessionId: alsoGood, roomKey: 'a1|wechat|b2|chat:2', agentId: 'a1', channel: 'wechat', botId: 'b2', peerKey: 'chat:2', lastInboundAt: 100 })
    // Write a record that MISSES a routing field: readSessionContext drops it, so
    // the enumerator must too.
    const missingAgent = newSessionId('a1|qq|b3|chat:3')
    rememberSessionContext(list, { sessionId: missingAgent, channel: 'qq', botId: 'b3' })
    const rows = listSessionContexts(list)
    assert.equal(rows.length, 2, 'rows without channel/botId/agentId are filtered out')
    assert.deepEqual(rows.map((r) => r.sessionId).sort(), [good, alsoGood].sort())
    for (const r of rows) assert.ok(r.sessionId && r.agentId && r.channel && r.botId)
    assert.equal(rows[0].sessionId, alsoGood, 'ordered by lastInboundAt ascending (oldest first)')
    // fail-closed: a corrupt file enumerates to nothing, never throws
    writeFileSync(join(list, 'sessions.json'), '{not json')
    assert.deepEqual(listSessionContexts(list), [])
  } finally {
    rmSync(list, { recursive: true, force: true })
  }
})

check('counting + clearing are scoped per channel/bot', () => {
  const sid2 = newSessionId('a2|telegram|b2|chat:9')
  rememberSessionContext(dir, { sessionId: sid2, roomKey: 'a2|telegram|b2|chat:9', agentId: 'a2', channel: 'telegram', botId: 'b2', peerKey: 'chat:9', chatId: '9', chatType: 'private' })
  assert.equal(countSessionContextsFor(dir, { channel: 'telegram' }), 2)
  assert.equal(countSessionContextsFor(dir, { channel: 'telegram', botId: 'b2' }), 1)
  const removed = clearSessionContextsFor(dir, { channel: 'telegram', botId: 'b2' })
  assert.equal(removed, 1)
  assert.equal(countSessionContextsFor(dir, { channel: 'telegram' }), 1)
})

rmSync(dir, { recursive: true, force: true })
console.log(`\nsessionmap-core.selfcheck: ${pass} passed, ${fail} failed`)
process.exit(fail === 0 ? 0 : 1)
