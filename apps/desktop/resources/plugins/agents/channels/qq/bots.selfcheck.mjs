// bots.selfcheck.mjs — multi-bot store contract for bots.js.
//
// Pure node, no network. A temp dir stands in for the channel data dir. Asserts
// the multi-bot requirements: cap of 5, masked secrets that must survive an
// update round-trip, atomic writes, per-bot policy isolation, and stable ids
// that are never reused (a reused id would resurrect another bot's sessions).
// Persona/过程消息 are NOT bot fields any more — they live on the agent record.

import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  MASK,
  addBot,
  allowPeer,
  botCreds,
  botReady,
  findBot,
  isMasked,
  maskBot,
  maskBots,
  normalizeBot,
  parseAllowedIds,
  readBots,
  removeBot,
  setBotEnabled,
  updateBot,
  writeBots,
} from './bots.js'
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

const dir = mkdtempSync(join(tmpdir(), 'fatiao-qq-bots-'))

check('missing file reads as an empty list', () => {
  assert.deepEqual(readBots(dir), [])
})

check('addBot stores credentials and defaults', () => {
  const bot = addBot(dir, { label: '工作助理', appId: '102000001', appSecret: 'SECRET-1' })
  assert.ok(/^b[a-z0-9]{2,15}$/.test(bot.id), `stable id shape (got ${bot.id})`)
  assert.equal(bot.label, '工作助理')
  assert.equal(bot.dmPolicy, 'allowlist')
  assert.equal(bot.groupPolicy, 'mention')
  assert.equal(bot.chunkChars, 1500)
  assert.equal(bot.maxFileMB, 20)
  assert.equal(bot.enabled, true)
  assert.ok(bot.createdAt > 0)
})

check('addBot honors a caller-provided agent id, else allocates one', () => {
  const d2 = mkdtempSync(join(tmpdir(), 'fatiao-qq-bots-id-'))
  try {
    // The pack core binds one bot per agent and passes the agent id.
    const bound = addBot(d2, { id: 'a7', label: 'agent-bound', appId: 'a', appSecret: 's' })
    assert.equal(bound.id, 'a7', 'the agent id is the bot id')
    const dup = addBot(d2, { id: 'a7', label: 'same id again', appId: 'a', appSecret: 's' })
    assert.notEqual(dup.id, 'a7', 'a taken id falls back to an allocated one')
    const auto = addBot(d2, { label: 'auto', appId: 'a', appSecret: 's' })
    assert.match(auto.id, /^b[a-z0-9]{2,15}$/, 'no id → the allocated shape')
  } finally {
    rmSync(d2, { recursive: true, force: true })
  }
})

check('there is no account cap: N accounts are all accepted and each is validated', () => {
  const start = readBots(dir).length
  const target = start + 8
  while (readBots(dir).length < target) {
    const bot = addBot(dir, { label: `no-cap-${readBots(dir).length}`, appId: 'a', appSecret: 's' })
    assert.ok(bot.id, 'every account is accepted')
  }
  assert.equal(readBots(dir).length, target, 'every account beyond the old cap (5) was accepted')
  // ...and per-item validation still bites: a malformed id is never stored as-is.
  const bogus = addBot(dir, { id: 'Bad ID', label: 'bogus', appId: 'a', appSecret: 's' })
  assert.match(bogus.id, /^b[a-z0-9]{2,15}$/, 'a malformed id is replaced with a valid one')
  const ids = readBots(dir).map((b) => b.id)
  assert.equal(new Set(ids).size, ids.length, 'ids stay unique')
})

check('ids are unique and never reused after a delete', () => {
  const before = readBots(dir).map((b) => b.id)
  assert.equal(new Set(before).size, before.length)
  const victim = before[0]
  removeBot(dir, victim)
  const fresh = addBot(dir, { label: 'again', appId: 'a2', appSecret: 's2' })
  assert.ok(!before.includes(fresh.id) || fresh.id !== victim, 'a new bot must not take over the removed id')
  assert.equal(readBots(dir).find((b) => b.id === victim), undefined)
})

check('maskBot hides both credentials and never leaks them', () => {
  // A dedicated bot with realistic-length values: a one-character secret would
  // trivially "appear" inside unrelated JSON keys and make the assertion lie.
  const bot = normalizeBot({ id: 'babc12', label: 'masked', appId: '10200000042', appSecret: 'SEKRET-abcdef' })
  const masked = maskBot(bot)
  assert.equal(masked.appId, MASK)
  assert.equal(masked.appSecret, MASK)
  assert.ok(!JSON.stringify(masked).includes(bot.appSecret), 'no secret in the masked payload')
  assert.ok(!masked.appIdHint.includes(bot.appId), 'the hint must not contain the whole AppID')
  assert.equal(masked.hasSecret, true)
  assert.equal(maskBots([bot]).length, 1)
  assert.equal(isMasked(MASK), true)
  assert.equal(isMasked('abc'), false)
})

check('updateBot keeps the stored secret when it receives a mask', () => {
  const bot = readBots(dir)[0]
  const updated = updateBot(dir, bot.id, { appId: MASK, appSecret: MASK, label: '改名' })
  assert.equal(updated.appId, bot.appId, 'masked AppID must not overwrite the real one')
  assert.equal(updated.appSecret, bot.appSecret, 'masked secret must not overwrite the real one')
  assert.equal(updated.label, '改名')
  assert.equal(updated.persona, undefined, 'persona lives on the agent record now, not the bot')
  assert.equal(updated.id, bot.id)
  assert.equal(updated.createdAt, bot.createdAt, 'the id and creation time are stable across edits')
})

check('updateBot replaces credentials when a real value arrives', () => {
  const bot = readBots(dir)[0]
  const updated = updateBot(dir, bot.id, { appSecret: 'SECRET-2' })
  assert.equal(updated.appSecret, 'SECRET-2')
})

check('a partial update never resets the other fields', () => {
  const bot = readBots(dir)[0]
  const updated = updateBot(dir, bot.id, { chunkChars: 400 })
  assert.equal(updated.chunkChars, 400)
  assert.equal(updated.label, bot.label, 'label survives an unrelated save')
  assert.deepEqual(updated.allowedUserIds, bot.allowedUserIds)
})

check('unknown keys are dropped and numbers are clamped', () => {
  const bot = readBots(dir)[0]
  const updated = updateBot(dir, bot.id, { nonsense: true, chunkChars: 99999, maxFileMB: 0, chunkDelayMs: -5 })
  assert.equal(Object.hasOwn(updated, 'nonsense'), false)
  assert.equal(updated.chunkChars, 2000)
  assert.equal(updated.maxFileMB, 1, 'a non-positive cap clamps to the 1 MB floor')
  assert.equal(updated.chunkDelayMs, 0)
})

check('allowlist accepts a string from the UI and normalizes to an array', () => {
  assert.deepEqual(parseAllowedIds('a\nb, c;d'), ['a', 'b', 'c', 'd'])
  assert.deepEqual(parseAllowedIds(['a', ' a ', '']), ['a', 'a'])
  const bot = readBots(dir)[0]
  const updated = updateBot(dir, bot.id, { allowedUserIds: 'u1\nu2' })
  assert.deepEqual(updated.allowedUserIds, ['u1', 'u2'])
})

check('policies reject unknown values', () => {
  const bot = readBots(dir)[0]
  const updated = updateBot(dir, bot.id, { dmPolicy: 'whatever', groupPolicy: 'nope' })
  assert.equal(updated.dmPolicy, 'allowlist')
  assert.equal(updated.groupPolicy, 'mention')
})

check('allowPeer appends once and clears the recorded denial', () => {
  const bot = readBots(dir)[0]
  updateBot(dir, bot.id, { lastDenied: { id: 'PEER-9', at: 1 } })
  const first = allowPeer(dir, bot.id, 'PEER-9')
  assert.deepEqual(first.allowedUserIds, ['u1', 'u2', 'PEER-9'])
  assert.equal(first.lastDenied, null)
  const again = allowPeer(dir, bot.id, 'PEER-9')
  assert.deepEqual(again.allowedUserIds, ['u1', 'u2', 'PEER-9'], 'adding twice must not duplicate')
})

check('setBotEnabled flips exactly one bot', () => {
  const bots = readBots(dir)
  const [a, b] = bots
  setBotEnabled(dir, a.id, false)
  const after = readBots(dir)
  assert.equal(findBot(after, a.id).enabled, false)
  assert.equal(findBot(after, b.id).enabled, b.enabled)
  setBotEnabled(dir, a.id, true)
  assert.equal(findBot(readBots(dir), a.id).enabled, true)
})

check('removeBot throws for an unknown id', () => {
  assert.throws(() => removeBot(dir, 'nope'), /找不到机器人/)
  assert.throws(() => updateBot(dir, 'nope', { label: 'x' }), /找不到机器人/)
})

check('writes are atomic and leave no temp file behind', () => {
  const file = join(dir, 'bots.json')
  const parsed = JSON.parse(readFileSync(file, 'utf8'))
  assert.equal(parsed.version, 1)
  assert.ok(Array.isArray(parsed.bots))
  assert.deepEqual(readdirSync(dir).filter((f) => f.includes('.tmp')), [])
})

check('a corrupt file degrades to an empty list instead of throwing', () => {
  const file = join(dir, 'bots.json')
  const backup = readFileSync(file, 'utf8')
  writeFileSync(file, '{ not json', 'utf8')
  assert.deepEqual(readBots(dir), [])
  writeBots(dir, [])
  writeFileSync(file, backup, 'utf8')
})

check('botReady requires credentials and an enabled flag', () => {
  assert.equal(botReady({ enabled: true, appId: 'a', appSecret: 's' }), true)
  assert.equal(botReady({ enabled: false, appId: 'a', appSecret: 's' }), false)
  assert.equal(botReady({ enabled: true, appId: '', appSecret: 's' }), false)
  assert.equal(botReady(null), false)
})

check('botCreds shapes the outbound credentials', () => {
  const creds = botCreds({ appId: 'A', appSecret: 'S', botAgent: 'ua' }, 'https://api.bot.qq.com')
  assert.deepEqual(creds, { baseUrl: 'https://api.bot.qq.com', appId: 'A', appSecret: 'S', botAgent: 'ua' })
})

check('normalizeBot survives junk input and rejects malformed ids', () => {
  const bot = normalizeBot({ id: 'b1a2b3', allowedUserIds: null, chunkChars: 'x' })
  assert.equal(bot.id, 'b1a2b3')
  assert.deepEqual(bot.allowedUserIds, [])
  assert.equal(bot.chunkChars, 1500)
  // The pack core binds one bot per agent and passes the AGENT id (a1, a2, …),
  // so slug-shaped ids survive; junk/path ids are still dropped.
  assert.equal(normalizeBot({ id: 'a14' }).id, 'a14', 'agent ids survive')
  assert.equal(normalizeBot({ id: 'Bad ID' }).id, '', 'malformed ids are dropped')
  assert.equal(normalizeBot({ id: 'a1/../x' }).id, '', 'path-ish ids are dropped')
})

check('the same peer under two bots maps to two different sessions', () => {
  const a = newSessionId(roomKeyFor('a1', 'qq', 'b1', 'u:PEER'))
  const b = newSessionId(roomKeyFor('a1', 'qq', 'b2', 'u:PEER'))
  assert.notEqual(a, b, 'multi-bot isolation: same user, two bots, two sessions')
  assert.match(a, /^plugin_sess_bot_[0-9a-f]{16}$/)
  assert.equal(newSessionId(roomKeyFor('a1', 'qq', 'b1', 'u:PEER')), a, 'derivation is deterministic')
  assert.notEqual(
    a,
    newSessionId(roomKeyFor('a2', 'qq', 'b1', 'u:PEER')),
    'two agents driving the same bot never share a conversation',
  )
})

rmSync(dir, { recursive: true, force: true })
assert.equal(existsSync(dir), false)

console.log(`\nbots.selfcheck: ${pass} passed, ${fail} failed`)
process.exit(fail === 0 ? 0 : 1)
