// channels/feishu/bots.selfcheck.mjs — bot-list contract for bots.js + the
// channel's own session records.
//
// Ported from the standalone pack. Two changes the adapter contract forces:
//   * the per-bot `persona` is gone — the persona belongs to the AGENT record, so
//     this suite asserts the bot shape has NO persona;
//   * the sticky session-id derivation moved to the pack core
//     (sessionmap-core.selfcheck.mjs covers it); what stays here is the
//     chat-specific record (chatType / lastSenderOpenId) the hooks read.
//
// Pure node: temp dataDir, no network.

import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  SECRET_MASK,
  addBot,
  botsFile,
  enabledBots,
  getBot,
  healOwnerAllowlist,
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
  withAllowedUserId,
} from './bots.js'
import { clearSessionsForBot, readSession, writeSession } from './sessionmap.js'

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

check('withAllowedUserId appends the scanner and keeps the existing list', () => {
  // Scan-to-create: the person who scanned must land on the allowlist or their
  // very first DM is dropped (dmPolicy defaults to fail-closed allowlist).
  assert.deepEqual(withAllowedUserId([], 'ou_scanner'), ['ou_scanner'])
  assert.deepEqual(withAllowedUserId(['ou_a'], 'ou_scanner'), ['ou_a', 'ou_scanner'], 'existing entries stay, in order')
  assert.deepEqual(withAllowedUserId(['ou_scanner'], 'ou_scanner'), ['ou_scanner'], 'no duplicate')
  assert.deepEqual(withAllowedUserId(['ou_a'], ''), ['ou_a'], 'no scanner id (platform omitted it) → list unchanged')
  assert.deepEqual(withAllowedUserId(['ou_a'], '  ou_b  '), ['ou_a', 'ou_b'], 'whitespace trimmed')
  assert.equal(withAllowedUserId([], 'x'.repeat(201)).length, 0, 'over-long ids are not stored')
  const b = addBot(dir, bot({ label: 'scan', appId: 'cli_scan', appSecret: 's-scan' }), { id: 'bscan' })
  const updated = updateBot(dir, b.id, { allowedUserIds: withAllowedUserId(b.allowedUserIds, 'ou_scanner') })
  assert.deepEqual(updated.allowedUserIds, ['ou_scanner'], 'the write path keeps the appended id')
  removeBot(dir, b.id)
})

check('lastDenied round-trips so the UI can offer "allow this one" (qq shape)', () => {
  const b = updateBot(dir, 'btest1', { lastDenied: { id: 'ou_stranger', at: 42 } })
  assert.deepEqual(b.lastDenied, { id: 'ou_stranger', at: 42 })
  // A partial UI edit must not wipe it (it is diagnostics, not a secret).
  const edited = updateBot(dir, 'btest1', { label: '还是我2' })
  assert.deepEqual(edited.lastDenied, { id: 'ou_stranger', at: 42 }, 'kept across a label edit')
  // Junk normalizes to null instead of leaking a broken row.
  assert.equal(updateBot(dir, 'btest1', { lastDenied: { id: '' } }).lastDenied, null)
  assert.equal(updateBot(dir, 'btest1', { lastDenied: 'nope' }).lastDenied, null)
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

check('there is no account cap: N apps are all accepted and each is validated', () => {
  const start = listBots(dir).length
  const firstId = `nocap${start}`
  const target = start + 8
  while (listBots(dir).length < target) {
    const n = listBots(dir).length
    addBot(dir, bot({ label: `n${n}`, appId: `cli_n${n}`, appSecret: `s-n${n}` }), { id: `nocap${n}` })
  }
  assert.equal(listBots(dir).length, target, 'every app beyond the old cap (5) was accepted')
  const ids = listBots(dir).map((b) => b.id)
  assert.equal(new Set(ids).size, ids.length, 'ids stay unique')
  // ...and per-item validation still bites.
  assert.throws(() => addBot(dir, { appId: '', appSecret: 'x' }, { id: 'ncap-x1' }), /appId/, 'a missing appId is still rejected')
  assert.throws(() => addBot(dir, { appId: 'cli_x', appSecret: '' }, { id: 'ncap-x2' }), /appSecret/, 'a missing appSecret is still rejected')
  assert.throws(() => addBot(dir, bot({ label: 'dup-id' }), { id: firstId }), /id 重复/, 'a duplicate id is still rejected')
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

check('the bot record carries no persona — the agent owns it', () => {
  const pub = publicBot(getBot(dir, 'btest1'))
  assert.equal('persona' in pub, false, 'a persona on a bot would shadow the agent record')
  assert.equal('persona' in getBot(dir, 'btest1'), false)
  updateBot(dir, 'btest1', { persona: '偷偷加的' })
  assert.equal('persona' in getBot(dir, 'btest1'), false, 'a legacy patch cannot reintroduce it')
})

check('setupCheck round-trips (the post-create event-subscription self-check)', () => {
  const patch = {
    at: 123,
    ok: false,
    steps: [{ step: 'credentials', ok: true, detail: 'ok' }, { step: 'long-connection', ok: false, detail: 'code=1 boom' }],
    error: 'code=1 boom',
    hint: '订阅方式必须选长连接',
  }
  touchBot(dir, 'btest1', { setupCheck: patch })
  const pub = publicBot(getBot(dir, 'btest1')).setupCheck
  assert.equal(pub.ok, false)
  assert.equal(pub.steps.length, 2)
  assert.equal(pub.error, 'code=1 boom')
  assert.match(pub.hint, /长连接/)
  assert.equal(getBot(dir, 'btest1').setupCheck.hint, '订阅方式必须选长连接')
})

check('room key: the same chat under two bots is two conversations', () => {
  const a = roomKey('botA', 'chat:oc_1')
  const b = roomKey('botB', 'chat:oc_1')
  assert.notEqual(a, b)
  assert.equal(a, 'botA|chat:oc_1')
})

check('the channel session record round-trips the chat facts the hooks need', () => {
  writeSession(dir, 'plugin_sess_bot_aaaaaaaaaaaaaaaa', { botId: 'botA', peerId: 'chat:oc_1', chatId: 'oc_1', chatType: 'group', lastSenderOpenId: 'ou_x', roomKey: 'a1|feishu|botA|chat:oc_1' })
  const rec = readSession(dir, 'plugin_sess_bot_aaaaaaaaaaaaaaaa')
  assert.equal(rec.botId, 'botA')
  assert.equal(rec.chatType, 'group')
  assert.equal(rec.lastSenderOpenId, 'ou_x', 'group replies @ the asker')
  writeSession(dir, 'plugin_sess_bot_aaaaaaaaaaaaaaaa', { lastSenderOpenId: 'ou_y' })
  assert.equal(readSession(dir, 'plugin_sess_bot_aaaaaaaaaaaaaaaa').botId, 'botA', 'patch merges')
  assert.equal(clearSessionsForBot(dir, 'botA'), 1)
  assert.equal(readSession(dir, 'plugin_sess_bot_aaaaaaaaaaaaaaaa'), null)
  assert.equal(clearSessionsForBot(dir, 'botA'), 0)
})

check('a second dataDir stays isolated', () => {
  assert.deepEqual(listBots(other), [])
  assert.ok(listBots(dir).length > 0)
  assert.ok(existsSync(botsFile(dir)))
})

// v7 owner safety: the paired owner must never be locked out.
check('v7: the owner is appended on every write (a UI patch cannot lock them out)', () => {
  const target = listBots(dir)[0]
  const b = updateBot(dir, target.id, { ownerOpenId: 'ou_owner' })
  assert.ok(b.allowedUserIds.includes('ou_owner'), 'owner appended on write')
  assert.equal(b.allowedUserIds.filter((id) => id === 'ou_owner').length, 1, 'exactly once')
  const patched = updateBot(dir, target.id, { allowedUserIds: [] })
  assert.deepEqual(patched.allowedUserIds, ['ou_owner'], 'an empty UI patch cannot remove the owner')
  const kept = updateBot(dir, target.id, { allowedUserIds: ['ou_a', 'ou_b'] })
  assert.deepEqual(kept.allowedUserIds, ['ou_a', 'ou_b', 'ou_owner'], 'existing entries survive, owner kept last')
  assert.equal(getBot(dir, target.id).ownerOpenId, 'ou_owner', 'the owner marker survives')
})

check('v7: healOwnerAllowlist appends a missing owner once and never rewrites a matching list', () => {
  const file = botsFile(dir)
  const bots = listBots(dir)
  const target = bots[0]
  const plain = bots[1]
  // Simulate a record paired before the scanner-append existed (`planned` has an
  // owner with an empty allowlist; `plain` has no owner at all).
  writeFileSync(
    file,
    JSON.stringify(
      {
        version: 1,
        bots: bots.map((b) =>
          b.id === target.id
            ? { ...b, ownerOpenId: 'ou_heal', allowedUserIds: [] }
            : b.id === plain.id
              ? { ...b, ownerOpenId: '', allowedUserIds: ['ou_plain'] }
              : b,
        ),
      },
      null,
      2,
    ),
  )
  const old = new Date(Date.now() - 60_000)
  utimesSync(file, old, old)
  const healed = healOwnerAllowlist(dir, getBot(dir, target.id))
  assert.deepEqual(healed.allowedUserIds, ['ou_heal'], 'missing owner appended')
  assert.notEqual(statSync(file).mtime.getTime(), old.getTime(), 'and persisted')
  // Idempotent: a matching list is never rewritten.
  utimesSync(file, old, old)
  const again = healOwnerAllowlist(dir, getBot(dir, target.id))
  assert.deepEqual(again.allowedUserIds, ['ou_heal'], 'idempotent result')
  assert.equal(statSync(file).mtime.getTime(), old.getTime(), 'no write when it already matches')
  // No owner on the record → nothing to heal, nothing written.
  utimesSync(file, old, old)
  healOwnerAllowlist(dir, getBot(dir, plain.id))
  assert.equal(statSync(file).mtime.getTime(), old.getTime(), 'no ownerOpenId = no write')
  assert.equal(healOwnerAllowlist(dir, null), null, 'a missing record is a no-op')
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
