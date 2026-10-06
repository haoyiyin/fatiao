// wechat-channel/outbox.selfcheck.mjs — retry-queue contract for outbox.js.
//
// Pure node, no Electron, no network. Covers the invariants the backend's drain
// and the extension's enqueue rely on: atomic writes, corrupt/old input,
// the entry cap (refuse the NEWEST, never silently drop the oldest), the
// read-time TTL filter, and the multi-account rule — an entry MUST name the
// account it belongs to (botId), or it is refused.

import assert from 'node:assert/strict'
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { OUTBOX_LIMITS, enqueueOutbox, readOutbox, writeOutbox } from './outbox.js'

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

const dir = mkdtempSync(join(tmpdir(), 'fatiao-wx-outbox-'))
const BOT = 'w2'

check('missing file reads as empty', () => {
  assert.deepEqual(readOutbox(dir), [])
})

check('enqueue appends with ts + attempts', () => {
  enqueueOutbox(dir, { botId: BOT, kind: 'text', peer: 'p@im.wechat', text: 'hi' })
  const list = readOutbox(dir)
  assert.equal(list.length, 1)
  assert.equal(list[0].text, 'hi')
  assert.equal(list[0].botId, BOT, 'the entry names its account')
  assert.equal(list[0].attempts, 0)
  assert.ok(Number(list[0].ts) > 0)
})

check('enqueue rejects entries without a peer', () => {
  const before = readOutbox(dir).length
  enqueueOutbox(dir, { botId: BOT, kind: 'text', text: 'no peer' })
  assert.equal(readOutbox(dir).length, before)
})

check('enqueue rejects entries without a botId (could never be routed)', () => {
  const before = readOutbox(dir).length
  enqueueOutbox(dir, { kind: 'text', peer: 'p@im.wechat', text: 'no account' })
  assert.equal(readOutbox(dir).length, before)
})

check('atomic write leaves no .tmp file behind', () => {
  writeOutbox(dir, readOutbox(dir))
  const leftovers = readdirSync(dir).filter((f) => f.includes('.tmp'))
  assert.deepEqual(leftovers, [])
})

check('corrupt file reads as empty instead of throwing', () => {
  writeFileSync(join(dir, 'outbox.json'), '{ not json', 'utf8')
  assert.deepEqual(readOutbox(dir), [])
})

check('entries older than the TTL are dropped on read', () => {
  writeOutbox(dir, [{ botId: BOT, kind: 'text', peer: 'p', text: 'old', ts: Date.now() - OUTBOX_LIMITS.MAX_AGE_MS - 1000, attempts: 0 }])
  assert.deepEqual(readOutbox(dir), [])
})

check('write keeps the newest MAX_ENTRIES entries', () => {
  const many = Array.from({ length: OUTBOX_LIMITS.MAX_ENTRIES + 10 }, (_, i) => ({
    botId: BOT,
    kind: 'text',
    peer: 'p',
    text: `t${i}`,
    ts: Date.now(),
    attempts: 0,
  }))
  writeOutbox(dir, many)
  const list = readOutbox(dir)
  assert.equal(list.length, OUTBOX_LIMITS.MAX_ENTRIES)
  assert.equal(list[list.length - 1].text, `t${many.length - 1}`)
  assert.equal(list[0].text, `t${many.length - OUTBOX_LIMITS.MAX_ENTRIES}`)
})

check('enqueue refuses the NEWEST entry when the queue is full (oldest survive)', () => {
  const before = readOutbox(dir)
  const firstText = before[0].text
  enqueueOutbox(dir, { botId: BOT, kind: 'text', peer: 'p', text: 'newest' })
  const after = readOutbox(dir)
  assert.equal(after.length, OUTBOX_LIMITS.MAX_ENTRIES)
  assert.equal(after[0].text, firstText, 'oldest entry must survive')
  assert.ok(!after.some((e) => e.text === 'newest'), 'the new entry is the one refused')
})

rmSync(dir, { recursive: true, force: true })
console.log(`\noutbox.selfcheck: ${pass} passed, ${fail} failed`)
process.exit(fail === 0 ? 0 : 1)
