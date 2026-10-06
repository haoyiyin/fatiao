// sessiontitle.selfcheck.mjs — the pack-side titler (pure compose + host port).
//
// Runs on plain node: a REAL temp dataDir (agents.json / sessions.json /
// channels/<ch>/bots.json) plus a FAKE hostCall that records its calls. No
// Electron, no channel runtimes — `discoverChannels` only imports the channel
// MODULES (never `createRuntime`), which is exactly what the titler does.
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { addAgent } from './agents.js'
import { rememberSessionContext } from './sessionmap-core.js'
import {
  DEFAULT_LABELS,
  TITLE_MAX,
  TITLE_SEP,
  channelLabelOf,
  composeSessionTitle,
  createTitler,
} from './sessiontitle.js'

const here = dirname(fileURLToPath(import.meta.url))

let pass = 0
let fail = 0
async function check(name, fn) {
  try {
    await fn()
    pass++
    console.log('ok -', name)
  } catch (e) {
    fail++
    console.error('FAIL -', name + ':', e && e.message ? e.message : e)
  }
}

// ── a hermetic fake pack: two real labels, one brand-aware, one missing ──

const packDir = mkdtempSync(join(tmpdir(), 'fatiao-agentbot-title-'))
const dataDir = join(packDir, 'data')

function writeChannel(id, source) {
  mkdirSync(join(packDir, 'channels', id), { recursive: true })
  writeFileSync(join(packDir, 'channels', id, 'index.js'), source)
}
const CAPS = `export const caps = { multiAccount: true }`
const RT = `export function createRuntime() { return {} }`
writeChannel('telegram', `export const id = 'telegram'\nexport const label = { zh: 'Telegram', en: 'Telegram' }\n${CAPS}\n${RT}\n`)
writeChannel('wechat', `export const id = 'wechat'\nexport const label = { zh: '微信', en: 'WeChat' }\n${CAPS}\n${RT}\n`)
writeChannel(
  'feishu',
  `export const id = 'feishu'\nexport const label = { zh: '飞书 / Lark', en: 'Feishu / Lark' }\nexport function labelForBrand(brand, lang) { return brand === 'lark' ? 'Lark' : (lang === 'zh' ? '飞书' : 'Feishu') }\n${CAPS}\n${RT}\n`,
)

const aZh = addAgent(dataDir, { name: '工作助理', locale: 'zh' })
const aEn = addAgent(dataDir, { name: 'Work assistant', locale: 'en' })
const aJa = addAgent(dataDir, { name: 'Japanese', locale: 'ja' })

await check('composeSessionTitle joins with the frozen separator', () => {
  assert.equal(TITLE_SEP, ' · ')
  assert.equal(TITLE_MAX, 60)
  assert.equal(composeSessionTitle('工作助理', '微信'), '工作助理 · 微信')
})

await check('composeSessionTitle: one side alone, both blank → empty', () => {
  assert.equal(composeSessionTitle('', '微信'), '微信')
  assert.equal(composeSessionTitle('  ', '微信'), '微信', 'whitespace reads as empty')
  assert.equal(composeSessionTitle('小发', ''), '小发')
  assert.equal(composeSessionTitle('', ''), '')
  assert.equal(composeSessionTitle('  ', '   '), '')
})

await check('composeSessionTitle caps at 60 and keeps the label visible', () => {
  const long = 'x'.repeat(120)
  const title = composeSessionTitle(long, '微信')
  assert.equal(title.length, TITLE_MAX)
  assert.ok(title.endsWith(`${TITLE_SEP}微信`), 'the name gives way first')
  // A pathological label still never overflows and never returns empty.
  const wide = composeSessionTitle('n', 'y'.repeat(120))
  assert.ok(wide.length <= TITLE_MAX && wide.length > 0)
  assert.equal(composeSessionTitle('名字', '').length, 2)
})

await check('channelLabelOf is the frozen last-resort table', () => {
  assert.equal(channelLabelOf('wechat', 'en'), 'WeChat')
  assert.equal(channelLabelOf('feishu', 'en'), 'Feishu')
  assert.equal(channelLabelOf('feishu', 'zh'), '飞书')
  assert.equal(channelLabelOf('lark', 'zh'), 'Lark')
  assert.equal(channelLabelOf('unknown-channel', 'zh'), 'unknown-channel', 'unknown ids fall back to the id')
  assert.equal(Object.isFrozen(DEFAULT_LABELS), true)
})

function makeHost({ answer } = {}) {
  const calls = []
  const hostCall = async (name, args) => {
    calls.push([name, args])
    if (typeof answer === 'function') return answer(name, args)
    return { ok: true, value: { changed: true, title: args.title } }
  }
  return { calls, hostCall }
}

await check('titleFor uses the agent name + the channel module label (agent locale)', async () => {
  const { hostCall } = makeHost()
  const titler = createTitler({ dataDir, packDir, hostCall, log: () => {} })
  assert.equal(await titler.titleFor({ sessionId: 's1', channel: 'telegram', botId: 'b1', agentId: aEn.id }), 'Work assistant · Telegram')
  assert.equal(await titler.titleFor({ sessionId: 's2', channel: 'wechat', botId: 'b1', agentId: aZh.id }), '工作助理 · 微信')
  assert.equal(await titler.titleFor({ sessionId: 's3', channel: 'wechat', botId: 'b1', agentId: aEn.id }), 'Work assistant · WeChat')
  assert.equal(await titler.titleFor({ sessionId: 's4', channel: 'wechat', botId: 'b1', agentId: aJa.id }), 'Japanese · WeChat', 'non-zh locales render English')
})

await check('titleFor returns "" when the agent is gone', async () => {
  const { hostCall } = makeHost()
  const titler = createTitler({ dataDir, packDir, hostCall, log: () => {} })
  assert.equal(await titler.titleFor({ sessionId: 's', channel: 'telegram', botId: 'b1', agentId: 'a999' }), '')
  assert.equal(await titler.titleFor({ sessionId: 's', channel: 'telegram', botId: 'b1' }), '')
})

await check('the brand-aware feishu label wins, read from the bot record', async () => {
  mkdirSync(join(dataDir, 'channels', 'feishu'), { recursive: true })
  writeFileSync(join(dataDir, 'channels', 'feishu', 'bots.json'), JSON.stringify({ version: 1, bots: [{ id: 'bf1', brand: 'lark' }, { id: 'bf2', brand: 'feishu' }] }))
  const { hostCall } = makeHost()
  const titler = createTitler({ dataDir, packDir, hostCall, log: () => {} })
  assert.equal(await titler.titleFor({ sessionId: 's', channel: 'feishu', botId: 'bf1', agentId: aZh.id }), '工作助理 · Lark')
  assert.equal(await titler.titleFor({ sessionId: 's', channel: 'feishu', botId: 'bf2', agentId: aEn.id }), 'Work assistant · Feishu')
  assert.equal(await titler.titleFor({ sessionId: 's', channel: 'feishu', botId: 'missing', agentId: aZh.id }), '工作助理 · 飞书 / Lark', 'no brand → the module label (labelForBrand is only for a real brand)')
  // #1: feishu's inbound passes the brand inline — it must win without a bot row.
  assert.equal(await titler.titleFor({ sessionId: 's', channel: 'feishu', botId: 'missing', agentId: aZh.id, brand: 'lark' }), '工作助理 · Lark')
})

await check('a missing channel module falls back to DEFAULT_LABELS', async () => {
  const { hostCall } = makeHost()
  const titler = createTitler({ dataDir, packDir, hostCall, log: () => {} })
  // 'signal' has no module in this fake pack ⇒ the frozen table.
  assert.equal(await titler.titleFor({ sessionId: 's', channel: 'signal', botId: 'b1', agentId: aZh.id }), '工作助理 · Signal')
  assert.equal(await titler.titleFor({ sessionId: 's', channel: 'wechat', botId: 'b1', agentId: aEn.id }), 'Work assistant · WeChat')
})

await check('apply unwraps the host envelope and reports changed', async () => {
  const { calls, hostCall } = makeHost({ answer: (name, args) => ({ ok: true, value: { changed: true, title: args.title } }) })
  const titler = createTitler({ dataDir, packDir, hostCall, log: () => {} })
  const res = await titler.apply({ sessionId: 'sess-apply-1', channel: 'telegram', botId: 'b1', agentId: aEn.id })
  assert.deepEqual(res, { ok: true, changed: true, title: 'Work assistant · Telegram' })
  assert.equal(calls.length, 1)
  assert.deepEqual(calls[0], ['setSessionTitle', { sessionId: 'sess-apply-1', title: 'Work assistant · Telegram' }])
})

await check('apply reports changed:false (idempotent host write)', async () => {
  const { hostCall } = makeHost({ answer: () => ({ ok: true, value: { changed: false, title: 'whatever' } }) })
  const titler = createTitler({ dataDir, packDir, hostCall, log: () => {} })
  const res = await titler.apply({ sessionId: 'sess-apply-2', channel: 'telegram', botId: 'b1', agentId: aEn.id })
  assert.equal(res.ok, true)
  assert.equal(res.changed, false)
  assert.equal(res.title, 'whatever', 'the host answer is authoritative')
})

await check('apply: gone agent is a no-op and never calls the host', async () => {
  const { calls, hostCall } = makeHost()
  const titler = createTitler({ dataDir, packDir, hostCall, log: () => {} })
  const res = await titler.apply({ sessionId: 's', channel: 'telegram', botId: 'b1', agentId: 'a999' })
  assert.deepEqual(res, { ok: false, message: 'agent not found' })
  assert.equal(calls.length, 0, 'a deleted agent never renames its old rooms')
})

await check('apply turns a rejection / non-envelope / {ok:false} into {ok:false} (never throws)', async () => {
  const throwing = createTitler({ dataDir, packDir, hostCall: async () => { throw new Error('host down') }, log: () => {} })
  const r1 = await throwing.apply({ sessionId: 's', channel: 'telegram', botId: 'b1', agentId: aEn.id })
  assert.equal(r1.ok, false)
  assert.match(r1.message, /host down/)

  const junk = createTitler({ dataDir, packDir, hostCall: async () => undefined, log: () => {} })
  const r2 = await junk.apply({ sessionId: 's', channel: 'telegram', botId: 'b1', agentId: aEn.id })
  assert.equal(r2.ok, false)

  const refused = createTitler({ dataDir, packDir, hostCall: async () => ({ ok: false, message: 'session not found' }), log: () => {} })
  const r3 = await refused.apply({ sessionId: 's', channel: 'telegram', botId: 'b1', agentId: aEn.id })
  assert.deepEqual(r3, { ok: false, message: 'session not found' })
})

await check('apply accepts the inline agent (ensureSession trigger shape)', async () => {
  const { calls, hostCall } = makeHost()
  const titler = createTitler({ dataDir, packDir, hostCall, log: () => {} })
  const res = await titler.apply({ sessionId: 'sess-inline', channel: 'wechat', botId: 'b1', agent: { id: aEn.id, name: 'Work assistant', locale: 'en' } })
  assert.deepEqual(res, { ok: true, changed: true, title: 'Work assistant · WeChat' })
  assert.equal(calls[0][1].sessionId, 'sess-inline')
})

await check('backfillAgent touches only that agent, counting changed/failed', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'fatiao-agentbot-title-bf-'))
  try {
    const a1 = addAgent(dir, { name: 'A 一', locale: 'zh' })
    const a2 = addAgent(dir, { name: 'A 二', locale: 'zh' })
    rememberSessionContext(dir, { sessionId: 'plugin_sess_bot_bf1000000000001', channel: 'wechat', botId: 'b1', agentId: a1.id, lastInboundAt: 1 })
    rememberSessionContext(dir, { sessionId: 'plugin_sess_bot_bf1000000000002', channel: 'telegram', botId: 'b1', agentId: a1.id, lastInboundAt: 2 })
    rememberSessionContext(dir, { sessionId: 'plugin_sess_bot_bf2000000000001', channel: 'wechat', botId: 'b1', agentId: a2.id, lastInboundAt: 3 })
    const calls = []
    const hostCall = async (name, args) => {
      calls.push(args.sessionId)
      return { ok: true, value: { changed: args.sessionId.endsWith('0002') ? false : true, title: args.title } }
    }
    const titler = createTitler({ dataDir: dir, packDir, hostCall, log: () => {} })
    const out = await titler.backfillAgent(a1.id)
    assert.deepEqual(out, { considered: 2, changed: 1, failed: 0 }, 'only a1\'s two contexts, one already current')
    assert.equal(calls.length, 2)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

await check('backfillAll walks every known context', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'fatiao-agentbot-title-bfa-'))
  try {
    const a1 = addAgent(dir, { name: 'One', locale: 'en' })
    const a2 = addAgent(dir, { name: 'Two', locale: 'en' })
    rememberSessionContext(dir, { sessionId: 'plugin_sess_bot_all000000000001', channel: 'wechat', botId: 'b1', agentId: a1.id })
    rememberSessionContext(dir, { sessionId: 'plugin_sess_bot_all000000000002', channel: 'telegram', botId: 'b1', agentId: a2.id })
    // A context of a DELETED agent: enumerated but the apply fails, counted as failed.
    rememberSessionContext(dir, { sessionId: 'plugin_sess_bot_all000000000003', channel: 'wechat', botId: 'b1', agentId: 'a999' })
    const hostCall = async (name, args) => ({ ok: true, value: { changed: true, title: args.title } })
    const titler = createTitler({ dataDir: dir, packDir, hostCall, log: () => {} })
    const out = await titler.backfillAll()
    assert.deepEqual(out, { considered: 3, changed: 2, failed: 1 })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

await check('the real pack ships the labels this titler falls back to', async () => {
  const { hostCall } = makeHost()
  const titler = createTitler({ dataDir, packDir: here, hostCall, log: () => {} })
  assert.equal(await titler.titleFor({ sessionId: 's', channel: 'telegram', botId: 'b1', agentId: aEn.id }), 'Work assistant · Telegram')
  // A real wechat agent renders the module's own zh label, not the table copy.
  assert.equal(await titler.titleFor({ sessionId: 's', channel: 'wechat', botId: 'b1', agentId: aZh.id }), '工作助理 · 微信')
})

rmSync(packDir, { recursive: true, force: true })
console.log(`\nsessiontitle.selfcheck: ${pass} passed, ${fail} failed`)
process.exit(fail === 0 ? 0 : 1)
