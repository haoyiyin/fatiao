/**
 * chat/messageJump.selfcheck.mjs — pure gate for the "open session at message"
 * request store (issue #233 §3).
 *
 * Why: the search → jump hand-off survives an async transcript rehydrate, so it
 * lives in a module store with tiny pure helpers. This drives them directly.
 * Negative control: make `messageMatchesTarget` ignore `entryId` and the entryId
 * assertion below goes red; make `clearMessageJump` always `notify()` and the
 * "idempotent" assertion goes red.
 *
 * run: node --import tsx apps/desktop/src/renderer/src/chat/messageJump.selfcheck.mjs
 */
import assert from 'node:assert/strict'
import {
  requestMessageJump,
  pendingMessageJump,
  clearMessageJump,
  subscribeMessageJump,
  messageMatchesTarget,
  findMessageIndex,
  messageDataSelector,
  MESSAGE_JUMP_HIGHLIGHT_MS,
} from './messageJump.ts'

let pass = 0
let fail = 0
function check(name, fn) {
  try {
    fn()
    pass += 1
  } catch (err) {
    fail += 1
    console.error('FAIL', name, '—', err && err.message)
  }
}

check('highlight window is a positive number of ms', () => {
  assert.equal(typeof MESSAGE_JUMP_HIGHLIGHT_MS, 'number')
  assert.ok(MESSAGE_JUMP_HIGHLIGHT_MS > 0)
})

check('request then read back for the matching session', () => {
  requestMessageJump('s1', 'm1')
  assert.deepEqual(pendingMessageJump('s1'), { sessionId: 's1', messageId: 'm1' })
  clearMessageJump()
})
check('pending is null for another / missing session', () => {
  requestMessageJump('s1', 'm1')
  assert.equal(pendingMessageJump('s2'), null)
  assert.equal(pendingMessageJump(null), null)
  assert.equal(pendingMessageJump(undefined), null)
  clearMessageJump()
})
check('a newer request overwrites the older one', () => {
  requestMessageJump('s1', 'm1')
  requestMessageJump('s1', 'm2')
  assert.equal(pendingMessageJump('s1').messageId, 'm2')
  clearMessageJump()
})
check('request ignores empty ids', () => {
  requestMessageJump('', 'm1')
  assert.equal(pendingMessageJump(''), null)
  requestMessageJump('s1', '')
  assert.equal(pendingMessageJump('s1'), null)
})
check('clear is idempotent (no extra notify)', () => {
  clearMessageJump()
  let n = 0
  const off = subscribeMessageJump(() => (n += 1))
  clearMessageJump() // nothing pending → no notify
  requestMessageJump('s', 'm')
  clearMessageJump()
  assert.equal(n, 2)
  off()
})
check('subscribe/unsubscribe controls notifications', () => {
  let n = 0
  const off = subscribeMessageJump(() => (n += 1))
  requestMessageJump('a', 'b')
  off()
  requestMessageJump('a', 'c')
  assert.equal(n, 1)
  clearMessageJump()
})

check('messageMatchesTarget accepts id', () => {
  assert.equal(messageMatchesTarget({ id: 'm1' }, { sessionId: 's', messageId: 'm1' }), true)
})
check('messageMatchesTarget accepts entryId (durable id)', () => {
  assert.equal(messageMatchesTarget({ entryId: 'e9' }, { sessionId: 's', messageId: 'e9' }), true)
})
check('messageMatchesTarget rejects a wrong id', () => {
  assert.equal(messageMatchesTarget({ id: 'x' }, { sessionId: 's', messageId: 'm1' }), false)
})
check('messageMatchesTarget rejects a null target', () => {
  assert.equal(messageMatchesTarget({ id: 'm1' }, null), false)
})
check('findMessageIndex locates a row by id or entryId', () => {
  const rows = [{ id: 'a' }, { entryId: 'e1' }, { id: 'c' }]
  assert.equal(findMessageIndex(rows, { sessionId: 's', messageId: 'e1' }), 1)
  assert.equal(findMessageIndex(rows, { sessionId: 's', messageId: 'c' }), 2)
  assert.equal(findMessageIndex(rows, { sessionId: 's', messageId: 'zz' }), -1)
  assert.equal(findMessageIndex(rows, null), -1)
})
check('messageDataSelector is a valid attribute selector', () => {
  assert.equal(
    messageDataSelector('abc'),
    '[data-message-id="abc"], [data-entry-id="abc"]',
  )
})
check('messageDataSelector escapes quotes and backslashes', () => {
  const sel = messageDataSelector('a"b\\c')
  assert.ok(!sel.includes('a"'), 'raw quote leaked: ' + sel)
  assert.ok(sel.includes('\\"'))
})

console.log(`${pass} passed, ${fail} failed`)
process.exit(fail === 0 ? 0 : 1)
