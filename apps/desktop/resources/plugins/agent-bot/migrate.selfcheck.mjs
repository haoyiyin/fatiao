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

import { LEGACY_CHANNEL_PACKS, MIGRATION_VERSION, migrateLegacyChannels, migrateV3Channels, parseLegacyRoomKey } from './migrate.js'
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
  assert.equal(read(ch('wechat', 'accounts/account/config.json')).botToken, 'tok-secret', 'v3 moved the credential into the account dir')
  assert.equal(read(ch('wechat', 'accounts/account/config.json')).userId, 'u1', 'v3 carried the owner id (account.json) across')
  assert.equal('botToken' in read(ch('wechat', 'config.json')), false, 'and cut it out of the channel config')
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
    assert.equal(read(join(data4, 'migrated.json')).version, MIGRATION_VERSION, 'the marker is upgraded')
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

// ── v3: the single wechat / signal account becomes a bot record ─────────────
//
// The hard case is a user ALREADY on this pack: migrated.json is at v2, so the
// import loop never runs again — without the v3 patch their one signed-in
// account would have no bots.json and the multi-account adapter would be mute.

const PHONE = '+491701234567'

/** A current (v2 marker) install with ONE signed-in wechat + signal account. */
function seedV2Install(root) {
  const data = agentBotData(root)
  write(join(data, 'migrated.json'), { version: 2, at: 1, channels: {} })
  write(join(data, 'bindings.json'), {
    version: 1,
    bindings: [
      { agentId: 'a1', channel: 'wechat', botId: 'account' },
      { agentId: 'a1', channel: 'signal', botId: 'default' },
    ],
  })
  const wx = join(data, 'channels', 'wechat')
  write(join(wx, 'config.json'), {
    enabled: true,
    botToken: 'tok-v2',
    accountId: 'peer@im.bot',
    baseUrl: 'https://base',
    dmPolicy: 'allowlist',
    allowedUserIds: ['u1'],
    chunkChars: 2000,
    chunkDelayMs: 1200,
    maxFileMB: 25,
  })
  write(join(wx, 'account.json'), { accountId: 'peer@im.bot', userId: 'u1', savedAt: 1 })
  write(join(wx, 'state.json'), { pausedUntil: 0, lastError: '' })
  write(join(wx, 'sync.json'), { getUpdatesBuf: 'cursor-1' })
  write(join(wx, 'delivered.json'), { ids: ['peer:1'] })
  write(join(wx, 'sessions', 's1.json'), { sessionId: 's1', peerId: 'peer@im.wechat' })
  write(join(wx, 'session-ids.json'), { 'a1|wechat|account|peer@im.wechat': 'plugin_sess_wx_v2v2v2v2v2v2v2v2' })
  write(join(wx, 'rooms.json'), { 'a1|wechat|account|peer@im.wechat': 1 })
  write(join(wx, 'outbox.json'), [])
  const sg = join(data, 'channels', 'signal')
  write(join(sg, 'config.json'), {
    enabled: true,
    account: PHONE,
    dmPolicy: 'allowlist',
    allowedUserIds: [PHONE],
    chunkChars: 1500,
    javaPath: '/j',
    cliPath: '/c',
  })
  write(join(sg, 'state.json'), { lastError: '' })
  write(join(sg, 'delivered.json'), { ids: ['env:1'] })
  write(join(sg, 'session-ids.json'), { 'a1|signal|default|+49138': 'plugin_sess_sg_v2v2v2v2v2v2v2v2' })
  write(join(sg, 'rooms.json'), { 'a1|signal|default|+49138': 2 })
  write(join(sg, 'outbox.json'), [])
  return root
}

/**
 * The invariants a real v3 run must satisfy — also the target of the negative
 * controls below: a mutant that renames the legacy id or skips the file moves
 * must make one of these assertions fail.
 */
function assertV3Invariants(root) {
  const data = agentBotData(root)
  const ch = (name, file) => join(data, 'channels', name, file)
  // wechat: ONE record, the LEGACY id, identity + enabled carried over.
  const wx = read(ch('wechat', 'bots.json'))
  assert.equal(wx.nextNum, 2, 'the next new account id starts at 2 (w2/s2)')
  assert.equal(wx.bots.length, 1)
  assert.equal(wx.bots[0].id, 'account', 'the legacy wechat bot id must survive (history)')
  assert.equal(wx.bots[0].accountId, 'peer@im.bot')
  assert.equal(wx.bots[0].enabled, true)
  assert.equal(wx.bots[0].label, 'peer@im.bot')
  // the account-private keys were cut out of the channel config…
  const wxAcc = read(ch('wechat', 'accounts/account/config.json'))
  assert.equal(wxAcc.botToken, 'tok-v2')
  assert.equal(wxAcc.accountId, 'peer@im.bot')
  assert.equal(wxAcc.baseUrl, 'https://base')
  assert.deepEqual(wxAcc.allowedUserIds, ['u1'])
  assert.equal(wxAcc.userId, 'u1', 'the owner id (from account.json) is carried into the account config')
  assert.equal('chunkChars' in wxAcc, false, 'channel-wide keys must not leak into the account config')
  const wxChan = read(ch('wechat', 'config.json'))
  assert.equal('botToken' in wxChan, false, 'the token was cut out of the channel config')
  assert.equal('accountId' in wxChan, false)
  assert.equal(wxChan.chunkChars, 2000, 'channel-wide keys stay in place')
  assert.equal(wxChan.enabled, true)
  // …and the per-account files were MOVED.
  assert.ok(!existsSync(ch('wechat', 'state.json')), 'state.json moved away')
  assert.ok(existsSync(ch('wechat', 'accounts/account/state.json')), 'state.json landed in the account dir')
  assert.ok(existsSync(ch('wechat', 'accounts/account/sync.json')), 'sync.json moved')
  assert.ok(existsSync(ch('wechat', 'accounts/account/delivered.json')), 'delivered.json moved')
  assert.ok(existsSync(ch('wechat', 'accounts/account/sessions/s1.json')), 'sessions/ moved')
  assert.ok(!existsSync(ch('wechat', 'sessions')), 'sessions/ is gone from the channel root')
  // legacy account.json stays put (it is read for the identity, not moved).
  assert.ok(existsSync(ch('wechat', 'account.json')), 'account.json stays at the channel level')
  // bindings + sticky maps are untouched: the legacy id keeps resolving.
  assert.deepEqual(
    read(join(data, 'bindings.json')).bindings.map((b) => b.channel + ':' + b.botId),
    ['wechat:account', 'signal:default'],
  )
  assert.equal(read(ch('wechat', 'session-ids.json'))['a1|wechat|account|peer@im.wechat'], 'plugin_sess_wx_v2v2v2v2v2v2v2v2')
  assert.equal(read(ch('wechat', 'rooms.json'))['a1|wechat|account|peer@im.wechat'], 1)
  // signal: same shape, no sessions/ dir.
  const sg = read(ch('signal', 'bots.json'))
  assert.equal(sg.bots.length, 1)
  assert.equal(sg.bots[0].id, 'default', 'the legacy signal bot id must survive')
  assert.equal(sg.bots[0].account, PHONE)
  const sgAcc = read(ch('signal', 'accounts/default/config.json'))
  assert.equal(sgAcc.account, PHONE)
  assert.equal('chunkChars' in sgAcc, false)
  assert.equal(read(ch('signal', 'config.json')).chunkChars, 1500, 'signal channel-wide keys stay')
  assert.equal(read(ch('signal', 'config.json')).javaPath, '/j')
  assert.ok(existsSync(ch('signal', 'accounts/default/state.json')))
  assert.ok(existsSync(ch('signal', 'accounts/default/delivered.json')))
  assert.equal(read(ch('signal', 'session-ids.json'))['a1|signal|default|+49138'], 'plugin_sess_sg_v2v2v2v2v2v2v2v2')
  // diagnosis markers + the monotonic marker bump.
  const wxMark = read(ch('wechat', '.migrated-v3.json'))
  assert.equal(wxMark.legacyId, 'account')
  assert.ok(wxMark.moved.includes('state.json') && wxMark.moved.includes('sessions/'), 'the marker names what moved')
  assert.equal(read(ch('signal', '.migrated-v3.json')).legacyId, 'default')
  assert.equal(read(join(data, 'migrated.json')).version, MIGRATION_VERSION, 'the marker is bumped to v3')
}

check('v2→v3: an already-migrated install gets its single account a bot record', () => {
  const root = seedV2Install(mkdtempSync(join(tmpdir(), 'fatiao-agent-bot-migrate-v3-')))
  const res = migrateLegacyChannels({ dataRoot: root, dataDir: agentBotData(root), log: () => {} })
  try {
    assert.equal(res.migrated, true, 'the v3 patch reports a change')
    assertV3Invariants(root)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

check('v3 never touches bindings / sticky maps (the legacy id keeps resolving)', () => {
  const root = seedV2Install(mkdtempSync(join(tmpdir(), 'fatiao-agent-bot-migrate-v3-bind-')))
  const data = agentBotData(root)
  const files = [
    'bindings.json',
    'channels/wechat/session-ids.json',
    'channels/wechat/rooms.json',
    'channels/signal/session-ids.json',
    'channels/signal/rooms.json',
  ]
  const before = files.map((p) => readFileSync(join(data, p), 'utf8'))
  migrateV3Channels({ dataDir: data, log: () => {} })
  try {
    assert.deepEqual(files.map((p) => readFileSync(join(data, p), 'utf8')), before, 'bindings + sticky maps are byte-identical')
    const ids = read(join(data, 'channels', 'wechat', 'session-ids.json'))
    assert.ok(
      Object.keys(ids).every((k) => k.includes('|wechat|account|')),
      'every sticky key keeps the legacy id segment',
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

check('v3 is idempotent: a second run changes nothing', () => {
  const root = seedV2Install(mkdtempSync(join(tmpdir(), 'fatiao-agent-bot-migrate-v3-idem-')))
  const data = agentBotData(root)
  migrateLegacyChannels({ dataRoot: root, dataDir: data, log: () => {} })
  const botsFile = join(data, 'channels', 'wechat', 'bots.json')
  const before = readFileSync(botsFile, 'utf8')
  const mtime = statSync(botsFile).mtimeMs
  const again = migrateLegacyChannels({ dataRoot: root, dataDir: data, log: () => {} })
  try {
    assert.equal(again.migrated, false, 'the second run is a no-op')
    assert.equal(readFileSync(botsFile, 'utf8'), before, 'the bot list is byte-identical')
    assert.equal(statSync(botsFile).mtimeMs, mtime, 'and was not rewritten')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

check('v3 skips a channel that already has a multi-account bots.json', () => {
  const root = seedV2Install(mkdtempSync(join(tmpdir(), 'fatiao-agent-bot-migrate-v3-skip-')))
  const data = agentBotData(root)
  const existing = { version: 1, nextNum: 3, bots: [{ id: 'account', label: '老账号' }, { id: 'w2', label: '新账号' }] }
  write(join(data, 'channels', 'wechat', 'bots.json'), existing)
  const res = migrateV3Channels({ dataDir: data, log: () => {} })
  try {
    assert.equal(res.channels.wechat.skipped, true, 'wechat is skipped')
    assert.deepEqual(read(join(data, 'channels', 'wechat', 'bots.json')), existing, 'the list is never clobbered')
    assert.equal(read(join(data, 'channels', 'wechat', 'config.json')).botToken, 'tok-v2', 'nothing is split')
    assert.ok(existsSync(join(data, 'channels', 'wechat', 'state.json')), 'nothing is moved either')
    assert.equal(res.channels.signal.migrated, true, 'the other channel is still adopted')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

check('v3 is a no-op on a fresh install (no legacy files)', () => {
  const root = mkdtempSync(join(tmpdir(), 'fatiao-agent-bot-migrate-v3-fresh-'))
  const data = agentBotData(root)
  mkdirSync(data, { recursive: true })
  const res = migrateV3Channels({ dataDir: data, log: () => {} })
  try {
    assert.equal(res.migrated, false)
    assert.equal(res.channels.wechat.empty, true)
    assert.equal(res.channels.signal.empty, true)
    assert.ok(!existsSync(join(data, 'channels')), 'no channel dirs / bots.json / accounts are invented')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

check('v3 tolerates a corrupt config: record + account dir are made, the file is not clobbered', () => {
  const root = mkdtempSync(join(tmpdir(), 'fatiao-agent-bot-migrate-v3-corrupt-'))
  const data = agentBotData(root)
  const chDir = join(data, 'channels', 'wechat')
  write(join(chDir, 'config.json'), '{ not json')
  write(join(chDir, 'delivered.json'), { ids: ['peer:1'] })
  const res = migrateV3Channels({ dataDir: data, log: () => {} })
  try {
    assert.equal(res.channels.wechat.migrated, true, 'the account is still adopted')
    assert.equal(readFileSync(join(chDir, 'config.json'), 'utf8'), '{ not json', 'the corrupt channel config is left alone')
    assert.deepEqual(read(join(chDir, 'accounts', 'account', 'config.json')), {}, 'an empty account config is written')
    const rec = read(join(chDir, 'bots.json')).bots[0]
    assert.equal(rec.id, 'account')
    assert.equal(rec.label, '账号 1', 'the label falls back when the identity is unreadable')
    assert.ok(existsSync(join(chDir, 'accounts', 'account', 'delivered.json')), 'a readable sibling file is still moved')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

// Negative controls: a mutant that renames the id or moves nothing MUST fail.
check('negative control: renaming the legacy id fails the invariants', () => {
  const root = seedV2Install(mkdtempSync(join(tmpdir(), 'fatiao-agent-bot-migrate-v3-mutid-')))
  process.env.FATIAO_MIGRATE_V3_RENAME = '1'
  try {
    migrateLegacyChannels({ dataRoot: root, dataDir: agentBotData(root), log: () => {} })
  } finally {
    delete process.env.FATIAO_MIGRATE_V3_RENAME
  }
  try {
    assert.throws(() => assertV3Invariants(root), /legacy wechat bot id/, 'a renamed id must be caught')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

check('negative control: moving nothing fails the invariants', () => {
  const root = seedV2Install(mkdtempSync(join(tmpdir(), 'fatiao-agent-bot-migrate-v3-mutmove-')))
  process.env.FATIAO_MIGRATE_V3_NOMOVE = '1'
  try {
    migrateLegacyChannels({ dataRoot: root, dataDir: agentBotData(root), log: () => {} })
  } finally {
    delete process.env.FATIAO_MIGRATE_V3_NOMOVE
  }
  try {
    assert.throws(() => assertV3Invariants(root), /moved away/, 'an unmoved file must be caught')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

console.log(`\nmigrate.selfcheck: ${pass} passed, ${fail} failed`)
process.exit(fail === 0 ? 0 : 1)
