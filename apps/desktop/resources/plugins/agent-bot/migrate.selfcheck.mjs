// migrate.selfcheck.mjs — the one-shot import of the five standalone channel
// packs (migrate.js), driven against a fixture dataRoot.
//
// Locks, all offline (plain fs fixture, no host, no network):
//   * full migration: files copied, agents created (name + persona +
//     replyProgress), bots bound, sticky session ids remapped to the new room
//     key, old pack dirs deleted, tombstones + chrome pins updated;
//   * second run: marker gate → no-op, nothing changes on disk;
//   * partial state (progress file + pre-existing agent-bot data) heals without
//     duplicating agents and without overwriting existing data;
//   * room key parsing round-trip (rotation suffix, single-account channels).
//
// Mutation testing seam: FATIAO_MIGRATE_COPY=keep leaves the old dirs in place
// (the delete assertion must go red); FATIAO_MIGRATE_OVERWRITE=1 flips the copy
// to overwrite (the "existing data survives" assertion must go red).

import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { LEGACY_CHANNEL_PACKS, migrateLegacyChannels, parseLegacyRoomKey } from './migrate.js'
import { createStickyStore, roomKeyFor } from './sessionmap-core.js'

const here = dirname(fileURLToPath(import.meta.url))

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

const write = (file, value) => {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value, null, 2), 'utf8')
}
const read = (file) => JSON.parse(readFileSync(file, 'utf8'))

function fixtureRoot() {
  const root = mkdtempSync(join(tmpdir(), 'fatiao-agent-bot-migrate-'))
  const pack = (slug) => join(root, 'agent', 'plugins', slug)
  const data = (slug) => join(pack(slug), 'data')

  write(join(pack('telegram-channel'), 'config.json'), { enabled: true, replyProgress: 'chat' })
  write(join(data('telegram-channel'), 'bots.json'), {
    version: 1,
    bots: [
      { id: 'b1', label: 'T1', persona: '你是 TT' },
      { id: 'b2', label: 'T2' },
    ],
  })
  write(join(data('telegram-channel'), 'session-ids.json'), { 'b1|chat:7': 'plugin_sess_tg_aaaaaaaaaaaaaaaa' })
  write(join(data('telegram-channel'), 'rooms.json'), { 'b1|chat:7': 1 })
  write(join(data('telegram-channel'), 'outbox.json'), [])
  write(join(data('telegram-channel'), 'delivered.json'), { ids: ['1'] })

  write(join(pack('wechat-channel'), 'config.json'), { enabled: true, replyProgress: 'off', persona: '微信人设', botToken: 'tok-secret' })
  write(join(data('wechat-channel'), 'session-ids.json'), {
    'peer@im.wechat': 'plugin_sess_wx_1111111111111111',
    // Real-world shape: ensureSessionDir can hand back a rebound id that is NOT
    // plugin_sess_* (a tombstoned session). It must survive verbatim.
    'peer2@im.wechat': 'aa1dd372-9dc2-4fd9-b038-c32b4d37c23b',
  })
  write(join(data('wechat-channel'), 'account.json'), { accountId: 'peer@im.bot', userId: 'u1', savedAt: 1 })

  write(join(pack('qq-channel'), 'config.json'), { enabled: true, replyProgress: 'verbose' })
  write(join(data('qq-channel'), 'bots.json'), { version: 1, bots: [{ id: 'q1', label: 'Q1', persona: 'QQ人设' }] })
  write(join(data('qq-channel'), 'session-ids.json'), { 'q1|peer1#2': 'plugin_sess_qq_2222222222222222' })

  write(join(pack('feishu-channel'), 'config.json'), { enabled: true })
  write(join(data('feishu-channel'), 'bots.json'), { version: 1, bots: [{ id: 'f1', label: 'F1', persona: '飞书人设', brand: 'lark' }] })

  write(join(pack('signal-channel'), 'config.json'), { enabled: true, persona: 'Signal人设' })
  write(join(data('signal-channel'), 'session-ids.json'), { '+8613800000000': 'plugin_sess_signal_3333333333333333' })

  write(join(root, 'agent', 'plugins', 'uninstalled.json'), ['desktop-pet'])
  write(join(root, 'agent', 'plugins', 'chrome.json'), {
    'telegram-channel': { 'shell.nav.item': true },
    'agent-bot': { 'shell.nav.item': true },
  })
  return root
}

const agentBotData = (root) => join(root, 'agent', 'plugins', 'agent-bot', 'data')
const logs = []

// ── parseLegacyRoomKey ─────────────────────────────────────────────────────

check('parseLegacyRoomKey understands both key shapes and the #n rotation', () => {
  assert.deepEqual(parseLegacyRoomKey('telegram', 'b1|chat:7#3'), { botId: 'b1', peerKey: 'chat:7', rot: 3 })
  assert.deepEqual(parseLegacyRoomKey('qq', 'q1|peer'), { botId: 'q1', peerKey: 'peer', rot: 0 })
  assert.deepEqual(parseLegacyRoomKey('wechat', 'peer@im.wechat'), { botId: 'account', peerKey: 'peer@im.wechat', rot: 0 })
  assert.deepEqual(parseLegacyRoomKey('signal', '+86138#2'), { botId: 'default', peerKey: '+86138', rot: 2 })
  assert.equal(parseLegacyRoomKey('telegram', 'no-separator'), null)
  assert.equal(parseLegacyRoomKey('feishu', '|peer'), null)
})

// ── full migration ─────────────────────────────────────────────────────────

const root = fixtureRoot()
let result = migrateLegacyChannels({ dataRoot: root, dataDir: agentBotData(root), log: (l) => logs.push(l) })

check('full migration reports every channel and writes the marker', () => {
  assert.equal(result.migrated, true)
  assert.ok(existsSync(result.marker), 'marker exists')
  for (const { channel } of LEGACY_CHANNEL_PACKS) {
    assert.ok(result.channels[channel], `summary has ${channel}`)
    assert.ok(!result.channels[channel].error, `${channel} imported without error`)
  }
})

check('one agent per old BOT, with the old persona and progress level', () => {
  const agents = read(join(agentBotData(root), 'agents.json')).agents
  assert.equal(agents.length, 6, 'one agent per migrated bot (telegram ran two bots)')
  const byName = Object.fromEntries(agents.map((a) => [a.name, a]))
  assert.equal(byName['微信助手'].persona, '微信人设')
  assert.equal(byName['微信助手'].replyProgress, 'off')
  assert.equal(byName['Telegram 助手'].persona, '你是 TT')
  assert.equal(byName['Telegram 助手'].replyProgress, 'chat')
  assert.equal(byName['Telegram 助手 2'].persona, '你是 TT', 'the second bot folds in the pack persona')
  assert.equal(byName['Telegram 助手 2'].replyProgress, 'chat', 'and the pack progress level')
  assert.equal(byName['QQ 助手'].persona, 'QQ人设')
  assert.equal(byName['QQ 助手'].replyProgress, 'verbose')
  assert.equal(byName['飞书助手'].persona, '飞书人设')
  assert.equal(byName['Signal 助手'].persona, 'Signal人设')
  for (const a of agents) assert.equal(a.reuseFatiaoSkills, false)
})

check('every migrated bot is bound to the agent of ITS OWN bot', () => {
  const agents = read(join(agentBotData(root), 'agents.json')).agents
  const idFor = (name) => agents.find((a) => a.name === name).id
  const bindings = read(join(agentBotData(root), 'bindings.json')).bindings
  const key = (b) => `${b.channel}:${b.botId}`
  const map = Object.fromEntries(bindings.map((b) => [key(b), b.agentId]))
  assert.equal(map['telegram:b1'], idFor('Telegram 助手'))
  assert.equal(map['telegram:b2'], idFor('Telegram 助手 2'), 'one bot, one agent (v2 invariant)')
  assert.equal(bindings.filter((b) => b.agentId === idFor('Telegram 助手')).length, 1)
  assert.equal(map['wechat:account'], idFor('微信助手'))
  assert.equal(map['qq:q1'], idFor('QQ 助手'))
  assert.equal(map['feishu:f1'], idFor('飞书助手'))
  assert.equal(map['signal:default'], idFor('Signal 助手'))
})

check('channel data + credentials are copied into data/channels/<channel>/', () => {
  const ch = (name, file) => join(agentBotData(root), 'channels', name, file)
  assert.equal(read(ch('telegram', 'bots.json')).bots.length, 2)
  assert.equal(read(ch('wechat', 'config.json')).botToken, 'tok-secret')
  assert.equal(read(ch('wechat', 'account.json')).accountId, 'peer@im.bot')
  assert.equal(read(ch('telegram', 'delivered.json')).ids[0], '1')
  assert.ok(existsSync(ch('qq', 'bots.json')))
})

check('sticky session ids survive under the new room key (rotation included)', () => {
  const agents = read(join(agentBotData(root), 'agents.json')).agents
  const idFor = (name) => agents.find((a) => a.name === name).id
  const ch = (name, file) => join(agentBotData(root), 'channels', name, file)
  const tgIds = read(ch('telegram', 'session-ids.json'))
  const tgRooms = read(ch('telegram', 'rooms.json'))
  const tgKey = `${idFor('Telegram 助手')}|telegram|b1|chat:7`
  assert.equal(tgIds[tgKey], 'plugin_sess_tg_aaaaaaaaaaaaaaaa')
  assert.equal(tgRooms[tgKey], 1)
  // The legacy-shaped keys copied along with the file must be rewritten away.
  assert.ok(
    Object.keys(tgIds).every((k) => k.includes('|telegram|')),
    `legacy telegram keys survive: ${Object.keys(tgIds).filter((k) => !k.includes('|telegram|')).join(', ')}`,
  )
  assert.ok(
    Object.keys(tgRooms).every((k) => k.includes('|telegram|')),
    `legacy telegram room keys survive: ${Object.keys(tgRooms).filter((k) => !k.includes('|telegram|')).join(', ')}`,
  )

  const qqIds = read(ch('qq', 'session-ids.json'))
  const qqRooms = read(ch('qq', 'rooms.json'))
  const qqKey = `${idFor('QQ 助手')}|qq|q1|peer1`
  assert.equal(qqIds[qqKey], 'plugin_sess_qq_2222222222222222')
  assert.equal(qqRooms[qqKey], 2)

  const wxIds = read(ch('wechat', 'session-ids.json'))
  assert.equal(wxIds[`${idFor('微信助手')}|wechat|account|peer@im.wechat`], 'plugin_sess_wx_1111111111111111')
  assert.equal(
    wxIds[`${idFor('微信助手')}|wechat|account|peer2@im.wechat`],
    'aa1dd372-9dc2-4fd9-b038-c32b4d37c23b',
    'a rebound (non plugin_sess_*) sticky id survives verbatim',
  )
  const sgIds = read(ch('signal', 'session-ids.json'))
  assert.equal(sgIds[`${idFor('Signal 助手')}|signal|default|+8613800000000`], 'plugin_sess_signal_3333333333333333')
})

check('migrated sticky ids are handed back by the runtime store (history matches)', () => {
  const idFor = (name) => read(join(agentBotData(root), 'agents.json')).agents.find((a) => a.name === name).id
  const chDir = (name) => join(agentBotData(root), 'channels', name)
  const wxStore = createStickyStore({
    sessionIdsFile: join(chDir('wechat'), 'session-ids.json'),
    roomsFile: join(chDir('wechat'), 'rooms.json'),
  })
  assert.equal(
    wxStore.sessionId(roomKeyFor(idFor('微信助手'), 'wechat', 'account', 'peer2@im.wechat')),
    'aa1dd372-9dc2-4fd9-b038-c32b4d37c23b',
  )
  const tgStore = createStickyStore({
    sessionIdsFile: join(chDir('telegram'), 'session-ids.json'),
    roomsFile: join(chDir('telegram'), 'rooms.json'),
  })
  const tgKey = roomKeyFor(idFor('Telegram 助手'), 'telegram', 'b1', 'chat:7')
  assert.equal(tgStore.sessionId(tgKey), 'plugin_sess_tg_aaaaaaaaaaaaaaaa')
  assert.equal(tgStore.rotation(tgKey), 1, 'the /new rotation counter is usable by the runtime')
})

check('old pack dirs are gone, tombstones merged, pins cleared', () => {
  for (const { pack } of LEGACY_CHANNEL_PACKS) {
    assert.ok(!existsSync(join(root, 'agent', 'plugins', pack)), `${pack} deleted`)
  }
  const tomb = read(join(root, 'agent', 'plugins', 'uninstalled.json'))
  for (const { pack } of LEGACY_CHANNEL_PACKS) assert.ok(tomb.includes(pack), `tombstone ${pack}`)
  assert.ok(tomb.includes('desktop-pet'), 'existing tombstone kept')
  const chrome = read(join(root, 'agent', 'plugins', 'chrome.json'))
  assert.ok(!('telegram-channel' in chrome), 'old pin removed')
  assert.deepEqual(chrome['agent-bot'], { 'shell.nav.item': true }, 'unrelated pin kept')
})

// ── second run is a no-op ──────────────────────────────────────────────────

check('a second run changes nothing (marker gate)', () => {
  const snap = (file) => readFileSync(file, 'utf8')
  const before = snap(join(agentBotData(root), 'agents.json'))
  const beforeBindings = snap(join(agentBotData(root), 'bindings.json'))
  const mtimeBefore = statSync(join(agentBotData(root), 'agents.json')).mtimeMs
  const second = migrateLegacyChannels({ dataRoot: root, dataDir: agentBotData(root), log: () => {} })
  assert.equal(second.migrated, false)
  assert.equal(snap(join(agentBotData(root), 'agents.json')), before)
  assert.equal(snap(join(agentBotData(root), 'bindings.json')), beforeBindings)
  assert.equal(statSync(join(agentBotData(root), 'agents.json')).mtimeMs, mtimeBefore)
})

// ── partial state heals ────────────────────────────────────────────────────

check('a partially migrated state heals without duplicating agents or data', () => {
  const root2 = fixtureRoot()
  const data2 = agentBotData(root2)
  // Simulate: the wechat channel was already imported (agent exists, data
  // copied) and its old folder already deleted; the progress file survived.
  // Telegram was NOT imported yet and already has newer agent-bot data on disk.
  const agents = [{ id: 'a1', name: '微信助手', emoji: '', persona: '老微信人设', reuseFatiaoSkills: false, replyProgress: 'off', createdAt: 1 }]
  write(join(data2, 'agents.json'), { version: 1, nextNum: 2, agents })
  write(join(data2, 'channels', 'wechat', 'bots.json'), { version: 1, bots: [{ id: 'account', label: '已存在' }] })
  write(join(data2, 'channels', 'telegram', 'bots.json'), { version: 1, bots: [{ id: 'b1', label: '不覆盖' }] })
  write(join(data2, 'migration-progress.json'), { version: 1, agents: { wechat: 'a1' }, done: ['wechat'], pendingCleanup: [] })
  rmSync(join(root2, 'agent', 'plugins', 'wechat-channel'), { recursive: true, force: true })

  const third = migrateLegacyChannels({ dataRoot: root2, dataDir: data2, log: () => {} })
  assert.equal(third.migrated, true)
  const after = read(join(data2, 'agents.json')).agents
  assert.equal(after.length, 6, 'no duplicate 微信助手')
  assert.equal(after.find((a) => a.name === '微信助手').id, 'a1', 'the recorded agent is reused')
  assert.equal(read(join(data2, 'channels', 'wechat', 'bots.json')).bots[0].label, '已存在', 'existing channel data survives')
  assert.equal(read(join(data2, 'channels', 'telegram', 'bots.json')).bots[0].label, '不覆盖', 'copy-if-absent never overwrites existing channel data')
  assert.ok(existsSync(join(data2, 'migrated.json')))
  assert.ok(!existsSync(join(root2, 'agent', 'plugins', 'telegram-channel')), 'the other channels still migrated')
})

// ── fresh install: nothing to import ────────────────────────────────────────

// ── v1 marker: the one-shot split patch ────────────────────────────────────

check('a v1 marker splits multi-bot agents (raw rows, not the collapsed view)', () => {
  const root4 = mkdtempSync(join(tmpdir(), 'fatiao-agent-bot-migrate-v1-'))
  const data4 = agentBotData(root4)
  write(join(data4, 'agents.json'), {
    version: 1,
    nextNum: 2,
    agents: [{ id: 'a1', name: '微信助手', persona: 'p1', reuseFatiaoSkills: true, replyProgress: 'chat', createdAt: 1 }],
  })
  // v1 bound BOTH telegram bots to the one agent. The second row is exactly what
  // listBindings() collapses away — the patch must read the file itself.
  write(join(data4, 'bindings.json'), {
    version: 1,
    bindings: [
      { agentId: 'a1', channel: 'telegram', botId: 'b1' },
      { agentId: 'a1', channel: 'telegram', botId: 'b2' },
    ],
  })
  write(join(data4, 'migrated.json'), { version: 1, at: 1, channels: {} })
  try {
    const res = migrateLegacyChannels({ dataRoot: root4, dataDir: data4, log: () => {} })
    assert.equal(res.migrated, true, 'the split patch reports a change')
    const agents = read(join(data4, 'agents.json')).agents
    assert.equal(agents.length, 2, 'one agent per bot after the split')
    const moved = agents.find((a) => a.id !== 'a1')
    assert.equal(moved.name, '微信助手 2', 'the new agent is suffixed')
    assert.equal(moved.persona, 'p1', 'it carries the persona over')
    assert.equal(moved.replyProgress, 'chat')
    assert.equal(moved.reuseFatiaoSkills, true)
    const rows = read(join(data4, 'bindings.json')).bindings
    assert.deepEqual(
      rows.map((b) => `${b.agentId}:${b.botId}`).sort(),
      ['a1:b1', `${moved.id}:b2`].sort(),
      'both bots stay bound, one agent each',
    )
    assert.equal(read(join(data4, 'migrated.json')).version, 2, 'the marker is upgraded')
    // Idempotent: the patch only ever runs once per marker version.
    const again = migrateLegacyChannels({ dataRoot: root4, dataDir: data4, log: () => {} })
    assert.equal(again.migrated, false)
    assert.equal(read(join(data4, 'agents.json')).agents.length, 2)
    assert.equal(read(join(data4, 'bindings.json')).bindings.length, 2)
  } finally {
    rmSync(root4, { recursive: true, force: true })
  }
})

check('a fresh install (no old packs) imports nothing and creates no agents', () => {
  const root3 = mkdtempSync(join(tmpdir(), 'fatiao-agent-bot-migrate-fresh-'))
  const data3 = agentBotData(root3)
  mkdirSync(join(data3), { recursive: true })
  const res = migrateLegacyChannels({ dataRoot: root3, dataDir: data3, log: () => {} })
  try {
    assert.equal(res.migrated, false, 'nothing was imported')
    for (const { channel } of LEGACY_CHANNEL_PACKS) assert.ok(res.channels[channel]?.skipped, `${channel} must be skipped`)
    assert.ok(!existsSync(join(data3, 'agents.json')), 'no empty agents are invented')
    assert.ok(!existsSync(join(data3, 'bindings.json')), 'no bindings are invented')
    assert.ok(existsSync(join(data3, 'migrated.json')), 'the marker still lands (no retry loop)')
  } finally {
    rmSync(root3, { recursive: true, force: true })
  }
})

console.log(`\nmigrate.selfcheck: ${pass} passed, ${fail} failed`)
process.exit(fail === 0 ? 0 : 1)
