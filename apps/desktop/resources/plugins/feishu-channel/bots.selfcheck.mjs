// feishu/bots.selfcheck.mjs — bot-list contract for bots.js + sessionmap.js.
//
// Pure node: temp dataDir, no network. Covers the multi-bot invariants the
// channel contract calls out (§3.5): stable ids, per-bot credentials, mask
// round-trips that must not wipe a stored secret, the 5-bot cap, atomic writes,
// and the "same chat under two bots = two sessions" room key rule.

import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  MAX_BOTS,
  SECRET_MASK,
  addBot,
  botsFile,
  enabledBots,
  getBot,
  isMaskedSecret,
  listBots,
  listPublicBots,
  newBotId,
  parseAllowedUserIds,
  publicBot,
  readStore,
  removeBot,
  roomKey,
  setBotEnabled,
  touchBot,
  updateBot,
} from './bots.js'
import { sessionIdForPeer, peerForSession, writeSession, readSession, clearSessionsForBot } from './sessionmap.js'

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

const dir = mkdtempSync(join(tmpdir(), 'fatiao-feishu-bots-'))
const other = mkdtempSync(join(tmpdir(), 'fatiao-feishu-bots2-'))

const bot = (over = {}) => ({ label: '工作助理', appId: 'cli_a', appSecret: 's3cret-a', ...over })

check('missing store reads as empty', () => {
  assert.deepEqual(listBots(dir), [])
  assert.deepEqual(readStore(dir), { version: 1, bots: [] })
})

check('add stores the bot with contract defaults and a stable id', () => {
  const b = addBot(dir, bot(), { id: 'btest1', now: 1000 })
  assert.equal(b.id, 'btest1')
  assert.equal(b.enabled, true)
  assert.deepEqual(b.secret, { appId: 'cli_a', appSecret: 's3cret-a' })
  assert.equal(b.dmPolicy, 'allowlist')
  assert.equal(b.groupPolicy, 'mention')
  assert.equal(b.chunkChars, 4000)
  assert.equal(b.chunkDelayMs, 1200)
  assert.equal(b.maxFileMB, 25)
  assert.deepEqual(b.allowedUserIds, [])
  assert.equal(b.createdAt, 1000)
})

check('adding a second bot with the same id is refused', () => {
  assert.throws(() => addBot(dir, bot({ label: 'dup' }), { id: 'btest1' }), /id 重复/)
})

check('newBotId avoids collisions and is deterministic under an injected rand', () => {
  const seq = [0.1, 0.1, 0.2]
  let i = 0
  const rand = () => seq[Math.min(i++, seq.length - 1)]
  const first = newBotId([], rand)
  const second = newBotId([first], rand)
  assert.notEqual(first, second)
  assert.match(first, /^b[0-9a-z]{5}$/)
})

check('validation: appId / appSecret / label are enforced', () => {
  assert.throws(() => addBot(dir, { appId: '', appSecret: 'x' }, { id: 'x1' }), /appId/)
  assert.throws(() => addBot(dir, { appId: 'cli_x', appSecret: '' }, { id: 'x2' }), /appSecret/)
  assert.throws(() => addBot(dir, { label: 'x'.repeat(81), appId: 'cli_x', appSecret: 's' }, { id: 'x3' }), /80/)
  assert.equal(listBots(dir).length, 1, 'nothing was written by the failed adds')
})

check('the UI only ever sees the mask, and the file holds the real secret', () => {
  const pub = listPublicBots(dir)[0]
  assert.equal(pub.appSecret, SECRET_MASK)
  assert.ok(!JSON.stringify(pub).includes('s3cret-a'), 'the secret must not appear in the public shape')
  assert.ok(readFileSync(botsFile(dir), 'utf8').includes('s3cret-a'), 'stored on disk for the backend')
  assert.equal(isMaskedSecret(SECRET_MASK), true)
  assert.equal(isMaskedSecret(''), true)
  assert.equal(isMaskedSecret('s3cret-a'), false)
})

check('update with the mask keeps the stored secret (never overwrites with dots)', () => {
  const before = getBot(dir, 'btest1')
  const after = updateBot(dir, 'btest1', { label: '改名', appSecret: SECRET_MASK })
  assert.equal(after.label, '改名')
  assert.equal(after.secret.appSecret, before.secret.appSecret)
  const alsoEmpty = updateBot(dir, 'btest1', { appSecret: '' })
  assert.equal(alsoEmpty.secret.appSecret, before.secret.appSecret)
})

check('update with a real secret replaces it, partial patches keep the rest', () => {
  const after = updateBot(dir, 'btest1', { appSecret: 'rotated' })
  assert.equal(after.secret.appSecret, 'rotated')
  assert.equal(after.secret.appId, 'cli_a', 'appId survives a secret-only patch')
  const labelled = updateBot(dir, 'btest1', { label: '还是我' })
  assert.equal(labelled.secret.appSecret, 'rotated')
  assert.equal(labelled.appId, undefined)
})

check('update on an unknown id throws instead of creating a bot', () => {
  assert.throws(() => updateBot(dir, 'nope', { label: 'x' }), /找不到机器人/)
})

check('allowlist accepts a string or an array and de-dupes', () => {
  assert.deepEqual(parseAllowedUserIds('ou_a\nou_b, ou_a'), ['ou_a', 'ou_b'])
  assert.deepEqual(parseAllowedUserIds(['ou_a', ' ou_a ', '']), ['ou_a'])
  const b = updateBot(dir, 'btest1', { allowedUserIds: 'ou_a\nou_b' })
  assert.deepEqual(b.allowedUserIds, ['ou_a', 'ou_b'])
})

check('touchBot updates diagnostics without touching credentials', () => {
  const b = touchBot(dir, 'btest1', { lastError: 'boom', lastErrorAt: 42, lastInboundAt: 7 })
  assert.equal(b.lastError, 'boom')
  assert.equal(b.secret.appSecret, 'rotated')
  assert.equal(touchBot(dir, 'nope', {}), null)
})

check('enable / disable is per bot and enabledBots filters', () => {
  const off = setBotEnabled(dir, 'btest1', false)
  assert.equal(off.enabled, false)
  assert.deepEqual(enabledBots(dir).map((b) => b.id), [])
  setBotEnabled(dir, 'btest1', true)
  assert.deepEqual(enabledBots(dir).map((b) => b.id), ['btest1'])
})

check('cap = 5 bots', () => {
  while (listBots(dir).length < MAX_BOTS) {
    addBot(dir, bot({ label: `b${listBots(dir).length}` }), { id: `cap${listBots(dir).length}` })
  }
  assert.equal(listBots(dir).length, MAX_BOTS)
  assert.throws(() => addBot(dir, bot({ label: 'sixth' })), /最多只能添加 5 个机器人/)
})

check('writes are atomic (no tmp leftovers)', () => {
  const leftovers = readdirSync(dir).filter((f) => f.includes('.tmp'))
  assert.deepEqual(leftovers, [])
})

check('removeBot deletes only the requested bot', () => {
  const ids = listBots(dir).map((b) => b.id)
  const victim = ids[ids.length - 1]
  assert.equal(removeBot(dir, 'nope'), false)
  assert.equal(removeBot(dir, victim), true)
  assert.equal(getBot(dir, victim), null)
  assert.equal(listBots(dir).length, ids.length - 1)
  assert.ok(getBot(dir, ids[0]), 'the others survive')
})

check('brand round-trips: default, explicit lark, unknown → feishu, mask keeps it', () => {
  // Own fixture dir: this check rewrites the store on purpose.
  const brandDir = mkdtempSync(join(tmpdir(), 'fatiao-feishu-bots-brand-'))
  addBot(brandDir, { id: 'bot-brand', label: '品牌', appId: 'cli_brand', appSecret: 's-brand' })
  // No brand on the record reads as the default brand.
  const stored = getBot(brandDir, 'bot-brand')
  writeFileSync(
    botsFile(brandDir),
    JSON.stringify({ version: 1, bots: [{ ...stored, brand: undefined }] }, null, 2),
    'utf8',
  )
  assert.equal(publicBot(getBot(brandDir, 'bot-brand')).brand, 'feishu', 'a pre-merge record reads as feishu')
  // Explicit lark survives normalization and is visible in the masked shape.
  updateBot(brandDir, 'bot-brand', { brand: 'lark' })
  assert.equal(getBot(brandDir, 'bot-brand').brand, 'lark', 'lark stored')
  assert.equal(publicBot(getBot(brandDir, 'bot-brand')).brand, 'lark', 'lark exposed')
  // Unknown values must never select a foreign service.
  updateBot(brandDir, 'bot-brand', { brand: 'wechat' })
  assert.equal(getBot(brandDir, 'bot-brand').brand, 'feishu', 'unknown brand → feishu')
  // A masked secret patch keeps the stored secret and the brand.
  updateBot(brandDir, 'bot-brand', { appSecret: SECRET_MASK })
  assert.equal(getBot(brandDir, 'bot-brand').secret.appSecret, 's-brand', 'mask keeps the secret')
  rmSync(brandDir, { recursive: true, force: true })
})

check('room key: the same chat under two bots is two conversations', () => {
  const a = roomKey('botA', 'chat:oc_1')
  const b = roomKey('botB', 'chat:oc_1')
  assert.notEqual(a, b)
  assert.equal(a, 'botA|chat:oc_1')
  const idA = sessionIdForPeer(a)
  const idB = sessionIdForPeer(b)
  assert.notEqual(idA, idB)
  assert.match(idA, /^plugin_sess_feishu_[0-9a-f]{16}$/)
  assert.equal(sessionIdForPeer(a), idA, 'deterministic')
  // The prefix follows the bot's brand so a Feishu room and a Lark room stay
  // distinguishable; the hash itself is brand-independent (same room).
  assert.match(sessionIdForPeer(a, 'lark'), /^plugin_sess_lark_[0-9a-f]{16}$/)
  assert.equal(sessionIdForPeer(a, 'lark'), sessionIdForPeer(a, 'lark'), 'deterministic per brand')
  assert.equal(sessionIdForPeer(a, 'junk').slice(0, 19), 'plugin_sess_feishu_', 'unknown brand → feishu prefix')
})

check('session records round-trip with botId and the room key', () => {
  const id = sessionIdForPeer(roomKey('botA', 'chat:oc_1'))
  writeSession(dir, id, { botId: 'botA', peerId: 'chat:oc_1', chatId: 'oc_1', roomKey: roomKey('botA', 'chat:oc_1') })
  const rec = readSession(dir, id)
  assert.equal(rec.botId, 'botA')
  assert.equal(peerForSession(dir, id), 'botA|chat:oc_1')
  writeSession(dir, id, { lastSenderOpenId: 'ou_x' })
  assert.equal(readSession(dir, id).botId, 'botA', 'patch merges')
  assert.equal(clearSessionsForBot(dir, 'botA'), 1)
  assert.equal(readSession(dir, id), null)
  assert.equal(clearSessionsForBot(dir, 'botA'), 0)
})

check('a second dataDir stays isolated', () => {
  assert.deepEqual(listBots(other), [])
  assert.ok(listBots(dir).length > 0)
  assert.ok(existsSync(botsFile(dir)))
})

// Last: this one wrecks the store on purpose.
check('a corrupt store reads as empty instead of throwing', () => {
  writeFileSync(botsFile(dir), '{ not json', 'utf8')
  assert.deepEqual(listBots(dir), [])
  assert.deepEqual(listPublicBots(dir), [])
})

rmSync(dir, { recursive: true, force: true })
rmSync(other, { recursive: true, force: true })

console.log(`\nbots.selfcheck: ${pass} passed, ${fail} failed`)
process.exit(fail === 0 ? 0 : 1)
