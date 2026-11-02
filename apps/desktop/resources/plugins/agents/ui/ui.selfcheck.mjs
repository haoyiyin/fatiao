// ui.selfcheck.mjs — the agents page contract (v7).
//
// Driven through the host wrapper `new Function('React','antd', src)` with a tiny
// hook runtime and inert antd tags. Each component gets its own hook namespace
// (keyed by component + call-site order) so a component that appears or
// disappears between renders can never read another component's state.
//
// Locks (each fails without the v7 behaviour):
//   * seat registrations + the stroke robot nav glyph (no emoji anywhere);
//   * LIST first: rows are full width, no split layout, no Empty block, no
//     auto-selection; clicking a row (or the pencil) opens EDIT; ← 返回 comes
//     back; deleting the selected agent goes back to the list;
//   * 过程消息 is an antd Select with the three levels (no Radio there);
//   * CREATE = channel first, agent last: EVERY channel is multi-account, so
//     nothing is ever greyed out; picking one shows that channel's panel INSIDE
//     the same modal with NO agent (agent: null); the agent is created ONLY once
//     an account reports ready, bound to THAT account's botId (a paired account
//     can also be explicitly 选用'd); the success line replaces the QR;
//     dismissing before ready creates nothing and binds nothing; a failed create
//     leaves the paired account visible and rebindable;
//   * 移除渠道 renders only for a bound AND configured channel;
//   * no proactive onboarding: the page never asks a channel to message first,
//     the three questions are not in this file, agentOnboardStart is called once
//     after a create (record pending) and never from the edit view;
//   * a not-allowed drop is never an error: it renders as the denied hint line
//     with 允许 TA, never under 最近错误;
//   * channel radio calls channelSet, the inline form calls botsUpdate(botId);
//   * a channel another agent uses is still selectable (no owner, no cap);
//   * 多账号 = one bot per agent, NOT a pool: wechat / signal render ONLY this
//     agent's own record (state dot + text + enable switch + 重连 + 删除) with a
//     single scan-to-pair entry while it owns nothing — no account list, no
//     「添加账号」, no 「可选用」/「未绑定」, and no channel-level logout;
//   * cancelling a create drops the draft record the pairing wrote (wechat /
//     signal), so no unowned account survives; re-scanning an identity another
//     agent owns hands the channel's adopted id over so the account transfers;
//   * every channel panel keeps its primary action visible with 手动填写/高级
//     collapsed and carries the 快去 … 联系 Fatiao 吧 post-pair line;
//   * a stale QR never survives: it clears the moment ITS account connects;
//   * v7 copy: 复用全局技能 / 随时随地联系Fatiao and none of the deleted strings.
//   * the copy follows a LIVE host locale: the pack reads `settings.locale` while
//     rendering (no snapshot, no memo), so a getter-shaped ctx flips the labels
//     with no remount — see the PACK-LOCK checks at the bottom.
import assert from 'node:assert/strict'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { firstEmojiGlyph } from '../emojiVoiceRule.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const packRoot = join(here, '..')
const source = readFileSync(join(here, 'client.js'), 'utf8')

let pass = 0
let fail = 0
async function check(name, fn) {
  try {
    await fn()
    pass++
    console.log('ok -', name)
  } catch (e) {
    fail++
    console.error('FAIL -', name + ':', e && e.stack ? e.stack : e)
  }
}

// ── tiny React + antd stubs ──

const hookState = { cursor: 0, effects: [], key: 'root', counts: new Map(), namespaces: new Map() }
function namespace() {
  let ns = hookState.namespaces.get(hookState.key)
  if (!ns) {
    ns = { slots: [] }
    hookState.namespaces.set(hookState.key, ns)
  }
  return ns
}
function slotAt(i, make) {
  const ns = namespace()
  if (!ns.slots[i]) ns.slots[i] = make()
  return ns.slots[i]
}
/** Calls one function component inside its own hook namespace (per type +
 * index-in-this-round, so one component appearing or disappearing can never
 * shift another component's state). */
function callComponent(type, props) {
  const name = type.name || 'Anonymous'
  const idx = hookState.counts.get(name) || 0
  hookState.counts.set(name, idx + 1)
  const key = `${name}#${idx}`
  const prevKey = hookState.key
  const prevCursor = hookState.cursor
  hookState.key = key
  hookState.cursor = 0
  try {
    return type(props)
  } finally {
    hookState.key = prevKey
    hookState.cursor = prevCursor
  }
}
const React = {
  // Function components are invoked eagerly (like React): the tests walk the
  // resulting element tree, so a component that never runs would be invisible.
  createElement: (type, props, ...children) => {
    const merged = { ...(props || {}), children }
    if (typeof type === 'function') return callComponent(type, merged)
    return { type, props: merged, children }
  },
  useState: (init) => {
    const i = hookState.cursor++
    const slot = slotAt(i, () => ({ value: typeof init === 'function' ? init() : init }))
    return [
      slot.value,
      (v) => {
        slot.value = typeof v === 'function' ? v(slot.value) : v
      },
    ]
  },
  useEffect: (fn) => {
    hookState.effects.push(fn)
  },
  useCallback: (fn) => fn,
  useRef: (v) => {
    const i = hookState.cursor++
    const slot = slotAt(i, () => ({ ref: { current: v } }))
    return slot.ref
  },
}

const Text = (props) => ({ type: 'span', props: props || {}, children: (props && props.children) || [] })
const inert = (tag) => (props) => ({ type: tag, props: props || {}, children: (props && props.children) || [] })
const Card = (props) => ({
  type: 'div',
  props: props || {},
  children: [props && props.title ? { type: 'div', props: {}, children: [props.title] } : null, props && props.children],
})
// The Alert message is a prop in antd; project it as a child so text assertions
// can see it (the create success / failure lines live there).
const Alert = (props) => ({ type: 'div', props: props || {}, children: [props && props.message] })
// The modal renders its body ONLY while open (antd does not mount a closed one).
const Modal = (props) => ({ type: 'div', props: props || {}, children: props && props.open ? props.children : [] })
// Select projects its options as children so the labels are walkable.
const Select = (props) => ({ type: 'select', props: props || {}, children: (props && props.children) || [] })
Select.Option = (props) => ({ type: 'option', props: props || {}, children: (props && props.children) || [] })
// Collapse keeps its panels in the tree (the stub has no lazy rendering); the
// real "collapsed by default" is asserted by the DOM suite.
const Collapse = (props) => ({ type: 'div', props: props || {}, children: (props && props.children) || [] })
Collapse.Panel = (props) => ({ type: 'div', props: props || {}, children: [props && props.header, props && props.children] })
const antd = new Proxy(
  {
    Typography: { Text, Title: inert('h5'), Paragraph: inert('p') },
    Button: 'button',
    Input: 'input',
    Switch: 'input',
    Select,
    Popconfirm: 'div',
    Tag: 'span',
    Space: 'div',
    Card,
    Alert,
    Modal,
    Collapse,
    Radio: { Group: 'div', Button: 'button' },
  },
  { get: (target, prop) => (prop in target ? target[prop] : inert(String(prop))) },
)

// ── host stub ──

const calls = []
const OWNER = { id: 'a9', name: '别的助手', persona: '', reuseFatiaoSkills: true, replyProgress: 'verbose' }
const AGENT = {
  id: 'a1',
  name: '工作助理',
  persona: '你是小发。',
  reuseFatiaoSkills: false,
  replyProgress: 'chat',
}
const CHANNEL_LABELS = {
  wechat: { zh: '微信', en: 'WeChat' },
  telegram: { zh: 'Telegram', en: 'Telegram' },
  qq: { zh: 'QQ', en: 'QQ' },
  feishu: { zh: '飞书 / Lark', en: 'Feishu / Lark' },
  signal: { zh: 'Signal', en: 'Signal' },
}
const CHANNELS = ['wechat', 'telegram', 'qq', 'feishu', 'signal'].map((id) => ({
  channel: id,
  label: CHANNEL_LABELS[id],
  // v14: every channel is multi-account (the cap is gone; 0 = no limit).
  caps: { multiAccount: true },
  enabled: true,
  connected: 0,
  error: '',
}))
const MATRIX = { size: 3, rows: ['111', '101', '111'] }
// One agent's own long-term store (PORT A `agentMemory`). a1 has two entries,
// a9 none — so the same suite covers the list, the empty hint and the clear.
const MEMORY = {
  a1: [
    { id: 'm1', target: 'user', content: '他喜欢在早上开会', category: 'preference', room: 'feishu:ou_x', createdAt: 1750000000000 },
    { id: 'm2', target: 'failure', content: '动手前先确认文件路径', room: 'feishu:ou_x', createdAt: 1750000000000 },
  ],
  a9: [],
}
// One agent's own scheduled tasks (PORT A `agentCron`, jobs are created by
// chatting with the agent). a1 has two — one named, one named only by its
// prompt's first line — and a9 none, so one suite covers the count line, the row
// content, the actions and the "no jobs ⇒ no block" case.
const JOBS = {
  a1: [
    { id: 'c1', name: '每日简报', prompt: '总结今天的消息', scheduleText: '每天 09:00', enabled: true, nextRunAt: '2026-10-02 09:00', lastRunAt: '2026-10-01 09:00', lastStatus: 'ok', lastMessage: '', channel: 'feishu' },
    { id: 'c2', name: '', prompt: '每周复盘\n第二行不该出现', scheduleText: '每周一 09:00', enabled: false, nextRunAt: '', lastRunAt: '', lastStatus: 'skipped', lastMessage: '错过了触发时间', channel: 'feishu' },
  ],
  a9: [],
}

const state = {
  agents: [AGENT, OWNER],
  bindings: [
    { agentId: 'a9', channel: 'qq', botId: 'qq-a9' },
    { agentId: 'a1', channel: 'feishu', botId: 'fb1' },
  ],
  onboard: [],
  connectedBot: '', // bot id whose channel status reports connected
  connectedChannel: '', // channel-wide connection (wechat / signal)
  events: [], // status().events — the diagnostics line / reason codes
  denied: null, // the bot record's rejected sender
  configured: { feishu: true, wechat: true, telegram: false, qq: false, signal: false },
  bots: {}, // channel -> bot records allocated by the channel itself
  pairs: {}, // channel -> { status, botId }
  pairing: {}, // channel -> the channel's resolved pairing (adopted id wins)
  createFails: false,
  channelRejects: null, // 'channel.method' -> { message, code } thrown by the stub
  memory: {}, // agentId -> memory entries (the agent's own store)
  cron: {}, // agentId -> scheduled jobs (the agent's own cron store)
}

const botRecords = (channel, botId) => {
  const stored = state.bots[channel] && state.bots[channel].length ? state.bots[channel] : [{ id: botId || channel }]
  return stored.map((b) => ({
    ...b,
    enabled: b.enabled === undefined ? state.configured[channel] === true : b.enabled,
    hasToken: b.hasToken === undefined ? state.configured[channel] === true : b.hasToken,
    hasSecret: b.hasSecret === undefined ? state.configured[channel] === true : b.hasSecret,
    appId: b.appId === undefined ? (state.configured[channel] ? 'cli_x' : '') : b.appId,
    connected: state.connectedChannel === channel || (state.connectedBot !== '' && String(b.id) === String(state.connectedBot)),
  }))
}

const channelStatus = (channel, botId) => {
  const bots = botRecords(channel, botId)
  const anyConnected = bots.some((b) => b.connected)
  // `pairing` is the channel's resolved pairing surface: while a QR is in flight
  // it names the draft, and once the scan confirmed it names the record that
  // actually owns the account (the SAME identity on file under another agent ⇒
  // `adopted: true` and THAT id, which the create flow must adopt).
  const pairing = state.pairing[channel] || null
  if (channel === 'wechat') {
    return { enabled: true, state: anyConnected ? 'connected' : 'logged-out', connected: anyConnected, bots: bots, botCount: bots.length, totalPeers: 0, outbox: 0, config: {}, pairing: pairing }
  }
  if (channel === 'signal') {
    return { enabled: true, state: anyConnected ? 'connected' : 'logged-out', connected: anyConnected, bots: bots, botCount: bots.length, totalPeers: 0, outbox: 0, config: {}, runtime: { ready: true, supported: true }, pairing: pairing }
  }
  if (channel === 'feishu') {
    return { enabled: true, state: anyConnected ? 'online' : 'off', bots: bots.map((b) => ({ ...b, state: b.connected ? 'online' : 'off', denied: state.denied })), botCount: bots.length, totalPeers: 0, outbox: 0, config: {} }
  }
  return { enabled: true, bots: bots.map((b) => ({ ...b, state: b.connected ? 'online' : 'idle', denied: state.denied })), botCount: bots.length, totalPeers: 0, outbox: 0, config: {} }
}

function makeCtx(registered, locale) {
  return {
    ctx: {
      slots: {
        register: (meta, comp) => {
          registered.push({ meta, comp })
          return () => {}
        },
      },
      t: (k) => k,
      chrome: { get: () => true },
      config: {},
      assets: { readCache: async () => ({ ok: false }), writeCache: () => {}, read: async () => ({}) },
      fatiao: { on: () => () => {}, off: () => {} },
      // `locale` is a string in the historical call shape, or a whole settings
      // object — the object form lets a test hand in a LIVE `locale` getter, which
      // is what the fixed host exposes for this field.
      settings: locale && typeof locale === 'object' ? locale : { locale: locale || 'zh' },
      net: { fetch: async () => ({ ok: false }) },
      host: {
        call: async (method, args) => {
          args = args || {}
          calls.push({ method, args })
          if (method === 'agentsList') return { max: 20, agents: state.agents }
          if (method === 'agentsUpdate') {
            const hit = state.agents.find((a) => a.id === args.agentId)
            if (hit) Object.assign(hit, args.patch || {})
            return { agent: hit, agents: state.agents }
          }
          if (method === 'agentsRemove') {
            state.agents = state.agents.filter((a) => a.id !== args.agentId)
            state.bindings = state.bindings.filter((b) => b.agentId !== args.agentId)
            return { agents: state.agents, bindings: state.bindings }
          }
          if (method === 'agentCreateWithChannel') {
            // A test can park the create in flight (state.createHold) to drive the
            // “modal dismissed while the call was still pending” path: the draft's
            // fate is decided by the outcome — success keeps it, failure clears it.
            if (state.createHold) return state.createHold.promise
            if (state.createFails) throw new Error('模拟创建失败')
            const label = args.channel === 'feishu' && args.brand === 'lark' ? 'Lark' : CHANNEL_LABELS[args.channel].zh
            const id = 'a2'
            const name = `${label} agent`
            state.agents = [...state.agents, { id, name, persona: '', reuseFatiaoSkills: true, replyProgress: 'verbose' }]
            state.bindings = [...state.bindings, { agentId: id, channel: args.channel, botId: args.botId || id }]
            return { agentId: id, channel: args.channel, botId: args.botId || id, name }
          }
          if (method === 'agentOnboardStart') {
            state.onboard.push({ ...args })
            return { ok: true, sent: false, askedAt: 0, done: false }
          }
          if (method === 'agentMemory') {
            const mine = state.memory[args.agentId] || []
            if (args.op === 'clear') {
              state.memory[args.agentId] = []
              return { agentId: args.agentId, count: 0, used: 0, max: 50, removed: mine.length, entries: [] }
            }
            return { agentId: args.agentId, count: mine.length, used: 0, max: 50, entries: mine.map((e) => ({ ...e })) }
          }
          if (method === 'agentCron') {
            const mine = () => state.cron[args.agentId] || []
            const hit = (id) => mine().find((j) => String(j.id) === String(id))
            const op = String(args.op || 'list')
            if (op === 'toggle') {
              const j = hit(args.jobId)
              if (j) j.enabled = j.enabled !== true
            } else if (op === 'remove') {
              state.cron[args.agentId] = mine().filter((j) => String(j.id) !== String(args.jobId))
            } else if (op === 'run') {
              // Fire-and-forget on the backend: just mark it so the next list shows it.
              const j = hit(args.jobId)
              if (j) j.lastStatus = 'running'
            }
            const list = mine()
            return { agentId: args.agentId, count: list.length, max: 20, jobs: list.map((j) => ({ ...j })) }
          }
          if (method === 'bindingsList') return { bindings: state.bindings, channels: [] }
          if (method === 'skillsList') return { agentId: args.agentId, skills: [] }
          if (method === 'skillsRemove') return { agentId: args.agentId, skills: [] }
          if (method === 'skillsReveal') return { ok: true, dir: '/tmp/x' }
          if (method === 'status') {
            return {
              enabled: true,
              agents: state.agents.length,
              bindings: state.bindings.length,
              channels: CHANNELS.map((c) => {
                const b = state.bindings.find((x) => x.channel === c.channel)
                return { ...c, connected: b && (state.connectedChannel === c.channel || String(b.botId) === String(state.connectedBot)) ? 1 : 0, bots: [] }
              }),
              events: state.events,
            }
          }
          if (method === 'globalGet') return { enabled: true }
          if (method === 'globalSet') return { enabled: true }
          if (method === 'channelSet') {
            const botId = args.botId || args.agentId
            state.bindings = [...state.bindings.filter((b) => b.agentId !== args.agentId), { agentId: args.agentId, channel: args.channel, botId }]
            return { agentId: args.agentId, channel: args.channel, botId }
          }
          if (method === 'channelClear') {
            state.bindings = state.bindings.filter((b) => b.agentId !== args.agentId)
            return { agentId: args.agentId, channel: '', botId: '' }
          }
          if (method === 'channelCall') {
            const ch = args.channel
            const m = args.method
            const a = args.args || {}
            if (state.channelRejects && state.channelRejects[ch + '.' + m]) {
              const r = state.channelRejects[ch + '.' + m]
              const err = new Error(r.message)
              if (r.code) err.code = r.code
              throw err
            }
            const bound = (state.bindings.find((b) => b.channel === ch) || {}).botId || ''
            if (m === 'status') return channelStatus(ch, bound)
            if (m === 'botsList') return { max: 0, bots: state.bots[ch] || [{ id: bound || '', label: 'B', hasToken: false, enabled: false }] }
            if (m === 'botsAdd') {
              const id = ch === 'wechat' ? 'wx-draft' : ch === 'signal' ? 'sg-draft' : `${ch}-draft`
              const row = { id, label: (a.bot && a.bot.label) || 'B', hasToken: false, enabled: a.bot ? a.bot.enabled === true : true }
              if (ch === 'wechat') row.accountId = `wxid_${id}`
              if (ch === 'signal') row.phone = '+8613800000000'
              state.bots[ch] = [...(state.bots[ch] || []), row]
              // wechat/signal: botsAdd starts a login/link — it answers with the
              // draft record id AND that account's QR (spec §2).
              if (ch === 'wechat') return { bot: { id }, qr: MATRIX, expiresInMs: 300000, bots: state.bots[ch] }
              // signal's botsAdd answers with the STATUS + botId (D7 shape).
              if (ch === 'signal') return { ...channelStatus('signal', id), botId: id, qr: MATRIX, expiresInMs: 300000 }
              return { bots: state.bots[ch] }
            }
            if (m === 'botsUpdate') return { ok: true, bots: state.bots[ch] || [] }
            if (m === 'botsSetEnabled') {
              state.bots[ch] = (state.bots[ch] || []).map((b) => (String(b.id) === String(a.botId) ? { ...b, enabled: a.enabled === true } : b))
              return { bots: state.bots[ch] }
            }
            if (m === 'botsReconnect') return { bots: state.bots[ch] || [] }
            if (m === 'botsRemove') {
              state.bots[ch] = (state.bots[ch] || []).filter((b) => String(b.id) !== String(a.botId))
              return { bots: state.bots[ch] }
            }
            if (m === 'loginStart' && ch === 'wechat') return { botId: a.botId || '', qr: MATRIX, expiresInMs: 300000 }
            if (m === 'allowlistText') return { text: '' }
            if (m === 'pairStart' && (ch === 'feishu' || ch === 'qq' || ch === 'signal')) {
              state.pairs[ch] = { status: 'pending', botId: a.botId || '', qr: MATRIX, expiresInMs: 300000 }
              return ch === 'feishu'
                ? { status: 'pending', qr: MATRIX, intervalMs: 10 }
                : { status: 'pending', botId: a.botId || '', qr: MATRIX, expiresInMs: 300000 }
            }
            if (m === 'pairPoll' && ch === 'feishu') return state.pairs.feishu ? { ...state.pairs.feishu } : { status: 'polling' }
            if (m === 'pairPoll' && ch === 'qq') return { ...(state.pairs.qq || { status: 'pending' }) }
            if (m === 'pairCancel') return { status: 'cancelled' }
            if (m === 'botsAllowPeer') {
              state.denied = null
              return { ok: true }
            }
            return {}
          }
          return {}
        },
      },
    },
  }
}

function mountFresh(locale) {
  hookState.namespaces = new Map()
  hookState.effects = []
  calls.length = 0
  state.agents = [{ ...AGENT }, { ...OWNER }]
  state.bindings = [
    { agentId: 'a9', channel: 'qq', botId: 'qq-a9' },
    { agentId: 'a1', channel: 'feishu', botId: 'fb1' },
  ]
  state.onboard = []
  state.connectedBot = ''
  state.connectedChannel = ''
  state.events = []
  state.denied = null
  state.configured = { feishu: true, wechat: true, telegram: false, qq: false, signal: false }
  state.bots = {}
  state.pairs = {}
  state.pairing = {}
  state.createFails = false
  state.channelRejects = null
  state.memory = Object.fromEntries(Object.entries(MEMORY).map(([id, list]) => [id, list.map((e) => ({ ...e }))]))
  // No jobs by default: the cron block must not render unless an agent has some
  // (and its reads must never leak into the memory/list assertions above).
  state.cron = {}
  const registered = []
  const { ctx } = makeCtx(registered, locale)
  const disposer = new Function('React', 'antd', source)(React, antd)(ctx)
  const comp = (name) => {
    const e = registered.find((r) => r.meta.name === name)
    if (!e) throw new Error(`no seat ${name}; have ${registered.map((r) => r.meta.name).join(',') || '(none)'}`)
    return e.comp
  }
  return { registered, disposer, comp, page: comp('shell.main.plugin'), config: comp('plugin.config'), nav: comp('shell.nav.item') }
}

async function render(comp, props) {
  let tree = null
  for (let round = 0; round < 7; round++) {
    hookState.key = 'root'
    hookState.counts = new Map()
    hookState.cursor = 0
    hookState.effects = []
    tree = comp(props || {})
    const pending = hookState.effects.splice(0)
    for (const fn of pending) fn()
    await new Promise((r) => setTimeout(r, 5))
  }
  return tree
}

function walk(node, out = []) {
  if (node === null || node === undefined || typeof node === 'boolean') return out
  if (Array.isArray(node)) {
    for (const child of node) walk(child, out)
    return out
  }
  if (typeof node === 'object' && 'type' in node) {
    out.push(node)
    walk(node.children, out)
    return out
  }
  out.push({ type: '#text', props: {}, children: [node] })
  return out
}
const textOf = (n) => walk(n).filter((x) => x.type === '#text').map((x) => String(x.children[0])).join('')
const findByText = (tree, text) => walk(tree).find((n) => textOf(n) === text && n.props && typeof n.props.onClick === 'function')
const hasText = (tree, text) => walk(tree).some((n) => textOf(n) === text)
const hasLabel = (tree, label) => walk(tree).some((n) => n.props && n.props['aria-label'] === label)
const findLabel = (tree, label) => walk(tree).find((n) => n.props && n.props['aria-label'] === label)
const hasTextContaining = (tree, text) => walk(tree).some((n) => textOf(n).includes(text))
const callsOf = (method) => calls.filter((c) => c.method === method)
const channelCalls = (channel, method) => calls.filter((c) => c.method === 'channelCall' && c.args.channel === channel && c.args.method === method)
const findInput = (tree, match) => walk(tree).find((n) => n.type === 'input' && n.props && match(n.props))
// Source checks ignore comments (the header legitimately names removed paths).
const code = source
  .split('\n')
  .map((line) => line.replace(/\/\/.*$/, ''))
  .join('\n')

// ── checks ──

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
// A copy key leaking through tk() would render as e.g. 'qq.pair.connect'.
const rawKeyPattern = /(?:^|[^A-Za-z0-9.])(?:tg|wx|qq|fs|sg|ch|basic|state|create|pair|list|reason|onboard)\.[a-z][A-Za-z.]*/
// The row element is the clickable box that contains the agent name.
const findRow = (tree, name) => walk(tree).find((n) => n.props && typeof n.props.onClick === 'function' && textOf(n).includes(name))
// Immediate parent of a node (used to prove the rows are NOT inside a split flex).
const findParent = (node, target) => {
  if (!node || typeof node !== 'object') return null
  const children = Array.isArray(node) ? node : node.children || []
  for (const c of children) {
    if (c === target) return node
    const hit = findParent(c, target)
    if (hit) return hit
  }
  return null
}
const editViewOpen = (tree) => hasText(tree, '← 返回')
const qrOf = (tree) => walk(tree).find((n) => n.type === 'svg' && n.props && n.props.role === 'img')
async function openEdit(page, name) {
  let tree = await render(page)
  const row = findRow(tree, name)
  if (!row) throw new Error(`no row for ${name}`)
  row.props.onClick()
  return await render(page)
}
async function openCreate(page) {
  let tree = await render(page)
  findByText(tree, '创建智能体').props.onClick()
  return await render(page)
}
/** Clicks the 保存 button that follows `after` in tree order. */
function clickSaveAfter(tree, after) {
  const nodes = walk(tree)
  const at = nodes.indexOf(after)
  const save = nodes.find((n, i) => i > at && textOf(n) === '保存' && n.props && typeof n.props.onClick === 'function')
  assert.ok(save, 'no 保存 button after the given control')
  save.props.onClick()
  return save
}

await check('registers the config card, the page and the nav item with id agents', () => {
  const { registered, disposer } = mountFresh()
  const names = registered.map((r) => r.meta.name).sort()
  assert.deepEqual(names, ['plugin.config', 'shell.main.plugin', 'shell.nav.item'])
  for (const entry of registered) assert.equal(entry.meta.id, 'agents')
  assert.equal(typeof disposer, 'function')
})

await check('create is a modal now: antd.Modal is used and window.confirm never is', () => {
  assert.ok(/antd\.Modal\b/.test(source), 'the create dialog must be an antd Modal')
  assert.equal(/window\.confirm/.test(source), false)
  assert.equal(code.includes('ChannelPicker'), false, 'the removed inline picker survives')
})

await check('nav item: stroke robot glyph, 养龙虾 label only when expanded, selects THIS page', async () => {
  const { nav } = mountFresh()
  let view = null
  let event = null
  globalThis.window = { dispatchEvent: (e) => { event = e } }
  try {
    const expanded = await render(nav, { mainView: 'chat', onMainViewChange: (v) => { view = v } })
    assert.ok(hasText(expanded, '养龙虾'), 'expanded nav shows the label')
    const item = walk(expanded).find((n) => n.props && n.props.className && String(n.props.className).includes('ft-nav-item'))
    assert.ok(item, 'nav item rendered')
    const svg = walk(expanded).find((n) => n.type === 'svg')
    assert.ok(svg, 'robot glyph is an inline svg')
    assert.equal(svg.props.viewBox, '0 0 24 24')
    assert.equal(svg.props.stroke, 'currentColor')
    assert.equal(svg.props.fill, 'none')
    const shapes = walk(svg)
    const byKey = (k) => shapes.find((n) => n.props && n.props.key === k)
    assert.ok(byKey('antenna'), 'antenna stub missing')
    assert.ok(byKey('head') && Number(byKey('head').props.rx) > 0, 'rounded head missing')
    for (const k of ['eye-l', 'eye-r']) {
      const eye = byKey(k)
      assert.ok(eye && eye.type === 'circle' && eye.props.fill === 'currentColor', `${k} must be a filled circle`)
    }
    assert.ok(byKey('mouth'), 'mouth missing')
    const ears = shapes.filter((n) => n.props && (n.props.key === 'ear-l' || n.props.key === 'ear-r'))
    assert.equal(ears.length, 2, 'two ear stubs expected')
    item.props.onClick()

    const collapsed = await render(nav, { mainView: 'plugin', pluginPageId: 'agents', onMainViewChange: () => {}, collapsed: true })
    assert.equal(hasText(collapsed, '养龙虾'), false, 'collapsed nav is icon only')
  } finally {
    delete globalThis.window
  }
  assert.ok(event && event.detail && event.detail.pluginId === 'agents')
  assert.equal(view, 'plugin')
})

await check('no avatar emoji in the source, the copy table or the list rows', async () => {
  assert.equal(/emoji/i.test(source), false, 'emoji field/key survives')
  assert.equal(source.includes('🦞'), false, 'emoji glyph survives')
  const { page } = mountFresh()
  const tree = await render(page)
  assert.ok(hasText(tree, '工作助理'), 'the row renders the name')
  assert.ok(!/[\u{1F300}-\u{1FAFF}]/u.test(textOf(tree)), 'the page renders an emoji')
})

await check('LIST view first: full-width rows, row click opens EDIT, ← 返回 closes it', async () => {
  const { page } = mountFresh()
  let tree = await render(page)
  assert.ok(hasText(tree, '工作助理') && hasText(tree, '别的助手'), 'both agents render')
  assert.equal(rawKeyPattern.test(textOf(tree)), false, `a raw copy key leaked: ${textOf(tree).match(rawKeyPattern)}`)
  assert.equal(editViewOpen(tree), false, 'the list view must not show the editor')
  const row = findRow(tree, '工作助理')
  assert.ok(row, 'the whole row must be clickable')
  assert.equal(row.props.style.width, '100%', 'rows must be full width')
  assert.equal(code.includes("flex: '0 0 280px'"), false, 'the left/right split layout survives')
  row.props.onClick()
  tree = await render(page)
  assert.ok(editViewOpen(tree), 'the edit view needs the ← 返回 control')
  assert.ok(hasText(tree, '身份（加到灵魂末尾，只对这个智能体生效）'), 'the editor must open')
  findByText(tree, '← 返回').props.onClick()
  tree = await render(page)
  assert.equal(editViewOpen(tree), false, 'back must return to the list')
  assert.ok(hasText(tree, '工作助理'), 'the list is back')
})

await check('list rows: pencil opens the editor, trash asks (Popconfirm) then agentsRemove', async () => {
  const { page } = mountFresh()
  let tree = await render(page)
  const pencil = walk(tree).find((n) => n.props && n.props['aria-label'] === '编辑' && typeof n.props.onClick === 'function')
  assert.ok(pencil, 'pencil icon button missing')
  pencil.props.onClick({ stopPropagation() {} })
  tree = await render(page)
  assert.equal(callsOf('agentsRemove').length, 0, 'clicking the pencil must not delete')
  assert.ok(editViewOpen(tree), 'the pencil must open the editor')
  findByText(tree, '← 返回').props.onClick()
  tree = await render(page)
  const confirm = walk(tree).find((n) => n.props && typeof n.props.onConfirm === 'function' && String(n.props.title).includes('删除'))
  assert.ok(confirm, 'trash Popconfirm missing')
  confirm.props.onConfirm()
  await sleep(10)
  assert.equal(callsOf('agentsRemove').length, 1)
  assert.equal(callsOf('agentsRemove')[0].args.agentId, 'a1')
  tree = await render(page)
  assert.equal(editViewOpen(tree), false, 'deleting the open agent must go back to the list')
  const last = walk(tree).find((n) => n.props && typeof n.props.onConfirm === 'function' && String(n.props.title).includes('删除'))
  assert.ok(last, 'the remaining agent needs its trash Popconfirm')
  last.props.onConfirm()
  await sleep(10)
  tree = await render(page)
  assert.equal(callsOf('agentsRemove').length, 2, 'both agents were deleted')
  assert.equal(editViewOpen(tree), false, 'deleting the last agent must land on the list')
  assert.equal(findRow(tree, '别的助手'), undefined, 'no row survives the last delete')
  assert.ok(findByText(tree, '创建智能体'), 'the create button stays on the empty list')
})

await check('an empty list renders no empty-state block (header button is the affordance)', async () => {
  const { page } = mountFresh()
  await openEdit(page, '工作助理')
  state.agents = []
  state.bindings = []
  const tree = await render(page)
  assert.equal(editViewOpen(tree), false, 'a vanished agent must close the editor')
  assert.equal(walk(tree).filter((n) => n.type === 'textarea').length, 0, 'no editor fields on the empty list')
  assert.equal(hasText(tree, '工作助理'), false)
  assert.equal(hasTextContaining(tree, '还没有智能体'), false, 'the deleted empty-state copy is back')
  assert.equal(code.includes('list.empty'), false, 'the dead empty-state key survives')
  assert.equal(code.includes('antd.Empty'), false, 'the antd Empty import survives')
  assert.equal(code.includes('h(Empty'), false, 'the Empty block survives')
  assert.ok(findByText(tree, '创建智能体'), 'the header button must stay')
})

await check('过程消息 is an antd Select with the three levels (no Radio there)', async () => {
  const { page } = mountFresh()
  let tree = await openEdit(page, '工作助理')
  const progress = walk(tree).find((n) => n.type === 'select' && walk(n).some((o) => o.type === 'option' && o.props && o.props.value === 'verbose'))
  assert.ok(progress, 'the progress control must be a Select')
  for (const v of ['off', 'chat', 'verbose']) {
    assert.ok(walk(progress).some((o) => o.type === 'option' && o.props && o.props.value === v), `option ${v} missing`)
  }
  assert.ok(walk(progress).some((o) => o.type === 'option' && textOf(o) === '只发进度'), 'the option label is rendered')
  assert.equal(code.includes("h(Radio.Button, { value: 'off' }, tk('basic.progress.off'))"), false, 'the progress Radio.Button survives')
  progress.props.onChange('verbose')
  tree = await render(page)
  const again = walk(tree).find((n) => n.type === 'select' && walk(n).some((o) => o.type === 'option' && o.props && o.props.value === 'verbose'))
  assert.equal(again.props.value, 'verbose', 'picking a value must update the form')
})

// ── create flow (v7): channel first, agent last ─────────────────────────────

await check('create step 1: channel list first — every channel is offered and NONE is greyed (multi-account)', async () => {
  const { page } = mountFresh()
  let tree = await render(page)
  assert.equal(hasText(tree, '选一个要连接的渠道'), false, 'a closed modal renders no picker')
  tree = await openCreate(page)
  const modal = walk(tree).find((n) => n.type === 'div' && n.props && n.props.open === true && n.props.title === '创建智能体')
  assert.ok(modal, 'the create modal must be open')
  assert.ok(hasText(tree, '选一个要连接的渠道'), 'the picker lives in the modal')
  assert.ok(
    hasText(tree, 'Telegram') && hasText(tree, '飞书') && hasText(tree, 'Lark') && hasText(tree, '微信') && hasText(tree, 'Signal'),
    'the five channels and both feishu brands are offered',
  )
  // No channel is ever "owned" any more (the single-account notion is gone).
  assert.equal(hasTextContaining(tree, '已被'), false, 'no channel may be greyed as owned')
  const wechat = findByText(tree, '微信')
  assert.ok(wechat, 'the wechat entry must be present')
  assert.equal(wechat.props.disabled, false, 'wechat is clickable: every channel is multi-account')
  wechat.props.onClick()
  tree = await render(page)
  // 多账号 = one bot per agent: the create panel offers ONE scan-to-pair entry
  // and NOTHING else — no account list, no 添加账号, no 可选用.
  assert.ok(hasText(tree, '连接微信'), 'the wechat pair-a-new-account entry renders inside the modal')
  assert.equal(hasTextContaining(tree, '添加账号'), false, 'the create panel must not offer an account pool')
  assert.equal(hasText(tree, '选用'), false, 'the create panel must not offer 选用')
  assert.equal(hasTextContaining(tree, '未绑定'), false, 'the create panel must not offer unbound leftovers')
  assert.equal(callsOf('agentCreateWithChannel').length, 0, 'nothing is created before an account is ready')
  assert.equal(callsOf('channelSet').length, 0, 'nothing is bound while pairing')
  assert.ok(channelCalls('wechat', 'status').length >= 1, 'the panel only talks to the channel (status poll)')
})

await check('create step 2: the panel runs with agent: null — nothing is created or bound while pairing', async () => {
  const { page } = mountFresh()
  let tree = await openCreate(page)
  findByText(tree, 'Telegram').props.onClick()
  tree = await render(page)
  assert.equal(callsOf('agentCreateWithChannel').length, 0, 'no agent before the channel is ready')
  assert.equal(callsOf('channelSet').length, 0, 'no binding before the channel is ready')
  assert.equal(callsOf('channelClear').length, 0)
  assert.ok(hasText(tree, '把下面这个渠道配好，连通后就会创建智能体。'), 'the wait line explains what happens next')
  assert.ok(findInput(tree, (p) => p.placeholder === '123456789:AA…（从 @BotFather 复制）'), 'the channel panel renders with no agent')
  assert.ok(channelCalls('telegram', 'status').length >= 1, 'the panel only talks to the channel (status poll)')
  assert.equal(hasText(tree, '选择渠道'), false, 'the edit-page picker must not render inside the create flow')
  assert.equal(editViewOpen(tree), false, 'the create flow must never navigate to the edit view')
})

await check('create step 3: telegram writes the channel record, then the agent is created (name = channel + agent, botId carried)', async () => {
  const { page } = mountFresh()
  let tree = await openCreate(page)
  findByText(tree, 'Telegram').props.onClick()
  tree = await render(page)
  const token = findInput(tree, (p) => p.placeholder === '123456789:AA…（从 @BotFather 复制）')
  token.props.onChange({ target: { value: '123:abc' } })
  tree = await render(page)
  clickSaveAfter(tree, findInput(tree, (p) => p.placeholder === '123456789:AA…（从 @BotFather 复制）'))
  await sleep(10)
  tree = await render(page)
  assert.equal(callsOf('agentCreateWithChannel').length, 0, 'a saved credential is not a ready channel yet')
  const add = channelCalls('telegram', 'botsAdd')
  assert.equal(add.length, 1, 'the channel must write its own bot record')
  assert.equal(add[0].args.args.bot.secret.token, '123:abc')
  assert.equal(add[0].args.args.bot.enabled, true)
  assert.equal(channelCalls('telegram', 'botsUpdate').length, 0, 'no record existed yet — no update path')
  // The channel reports the draft bot connected.
  state.connectedBot = 'telegram-draft'
  tree = await render(page)
  const created = callsOf('agentCreateWithChannel')
  assert.equal(created.length, 1, 'the agent is created exactly once, when the channel is ready')
  assert.deepEqual(created[0].args, { channel: 'telegram', locale: 'zh', botId: 'telegram-draft' })
  assert.equal(callsOf('channelSet').length, 0, 'binding is the create call’s job, not a second one')
  assert.ok(hasTextContaining(tree, '智能体「Telegram agent」已创建'), 'the success line names the created agent')
  assert.ok(hasTextContaining(tree, '快去 Telegram 联系 Fatiao 吧'), 'the post-pair line points at the channel')
  assert.ok(findByText(tree, '完成'), 'the 完成 button closes the modal')
  assert.equal(hasTextContaining(tree, '123456789:AA…（从 @BotFather 复制）'), false, 'the panel (and its form) is gone from the success state')
  assert.equal(editViewOpen(tree), false, 'create must NOT navigate to the edit view')
  assert.equal(callsOf('agentOnboardStart').length, 1, 'the record is marked pending exactly once')
  assert.deepEqual(callsOf('agentOnboardStart')[0].args, { agentId: 'a2', locale: 'zh' })
  // Re-renders / the status poll must not repeat the create.
  await render(page)
  assert.equal(callsOf('agentCreateWithChannel').length, 1, 'the create guard must keep it at one call')
  findByText(tree, '完成').props.onClick()
  tree = await render(page)
  assert.equal(hasText(tree, '把下面这个渠道配好，连通后就会创建智能体。'), false, 'the modal closed')
  assert.ok(hasText(tree, 'Telegram agent'), 'the new agent is in the list')
})

await check('create: feishu carries the picked brand + the scan-created botId, and drops the QR once ready', async () => {
  const { page } = mountFresh()
  let tree = await openCreate(page)
  findByText(tree, 'Lark').props.onClick()
  tree = await render(page)
  assert.equal(callsOf('agentCreateWithChannel').length, 0, 'no agent while the code is on screen')
  findByText(tree, '扫码创建应用').props.onClick()
  await sleep(10)
  tree = await render(page)
  const start = channelCalls('feishu', 'pairStart')
  assert.equal(start.length, 1, 'the panel starts the scan')
  assert.equal(start[0].args.args.brand, 'lark', 'the brand must ride along')
  assert.ok(qrOf(tree), 'the QR matrix is rendered while pairing')
  // The platform completes the scan: the SAME render must not need the local 完成 click.
  state.pairs.feishu = { status: 'completed', botId: 'fs-new' }
  await sleep(400) // the panel polls on its own timer (setTimeout floor 200ms)
  tree = await render(page)
  const created = callsOf('agentCreateWithChannel')
  assert.equal(created.length, 1, 'a completed scan is a ready channel')
  assert.deepEqual(created[0].args, { channel: 'feishu', brand: 'lark', locale: 'zh', botId: 'fs-new' })
  assert.ok(hasTextContaining(tree, '智能体「Lark agent」已创建'), 'the default name is the channel label + agent')
  assert.equal(qrOf(tree), undefined, 'the QR must be gone in the success state')
  assert.ok(hasTextContaining(tree, '快去 Lark 联系 Fatiao 吧'), 'the post-pair line names the brand variant')
})

await check('create: dismissing before ready creates NOTHING and binds NOTHING', async () => {
  const { page } = mountFresh()
  let tree = await openCreate(page)
  findByText(tree, 'QQ').props.onClick()
  tree = await render(page)
  assert.ok(hasTextContaining(tree, '扫码绑定'), 'the qq panel is open inside the modal')
  const agentsBefore = state.agents.length
  findByText(tree, '取消').props.onClick()
  tree = await render(page)
  assert.equal(hasTextContaining(tree, '扫码绑定'), false, 'the modal closed')
  assert.equal(callsOf('agentCreateWithChannel').length, 0, 'a dismissal must not create an agent')
  assert.equal(callsOf('channelSet').length, 0, 'a dismissal must not bind a channel')
  assert.equal(callsOf('channelClear').length, 0, 'a dismissal must not clear anything either')
  assert.equal(channelCalls('qq', 'botsRemove').length, 0, 'nothing to clean up: the channel record only exists once paired')
  assert.equal(state.agents.length, agentsBefore, 'no agent appeared')
  // Reopening must start from the channel list, not the abandoned panel.
  tree = await openCreate(page)
  assert.ok(hasText(tree, '选一个要连接的渠道'), 'the picker is back')
  assert.equal(hasTextContaining(tree, '扫码绑定'), false, 'the abandoned panel is gone')
})

await check('create: a failed create shows the failure line + 重试 and leaves no agent behind', async () => {
  const { page } = mountFresh()
  state.createFails = true
  let tree = await openCreate(page)
  findByText(tree, 'Telegram').props.onClick()
  tree = await render(page)
  const token = findInput(tree, (p) => p.placeholder === '123456789:AA…（从 @BotFather 复制）')
  token.props.onChange({ target: { value: '123:abc' } })
  tree = await render(page)
  clickSaveAfter(tree, findInput(tree, (p) => p.placeholder === '123456789:AA…（从 @BotFather 复制）'))
  await sleep(10)
  state.connectedBot = 'telegram-draft'
  tree = await render(page)
  assert.equal(callsOf('agentCreateWithChannel').length, 1, 'the create ran once and failed')
  assert.ok(hasTextContaining(tree, '创建失败，没有创建任何东西。'), 'the failure line says nothing was created')
  assert.ok(findByText(tree, '重试'), 'the retry button is offered')
  assert.equal(findRow(tree, 'undefined agent'), undefined)
  state.createFails = false
  findByText(tree, '重试').props.onClick()
  tree = await render(page)
  assert.equal(callsOf('agentCreateWithChannel').length, 2, 'retry re-runs the create')
  assert.ok(hasTextContaining(tree, '智能体「Telegram agent」已创建'), 'the retry succeeds')
})

// ── edit page ───────────────────────────────────────────────────────────────

await check('移除渠道 renders ONLY for a bound AND configured channel', async () => {
  const { page } = mountFresh()
  let tree = await openEdit(page, '工作助理')
  // feishu fb1 is configured → the unbind control is there.
  assert.ok(hasLabel(tree, '移除渠道'), 'a configured bound channel offers the clear action')
  const clearBtn = findLabel(tree, '移除渠道')
  assert.equal(typeof clearBtn.children, 'object', 'the clear action is an icon, not copy')
  assert.ok(textOf(clearBtn) === '', 'the clear action must not carry visible text')
  // Same binding, now a bare shell: the panel must show, the button must not.
  state.configured.feishu = false
  tree = await render(page)
  assert.equal(hasLabel(tree, '移除渠道'), false, 'an unconfigured channel must not offer the clear action')
  assert.ok(hasTextContaining(tree, '扫码创建应用'), 'the pairing UI is shown instead')
  // Unbound: no button either (the picker renders).
  state.configured.feishu = true
  state.bindings = state.bindings.filter((b) => b.agentId !== 'a1')
  tree = await render(page)
  assert.equal(hasLabel(tree, '移除渠道'), false, 'an unbound channel has nothing to remove')
  assert.ok(hasText(tree, '选择渠道'), 'the picker is back')
})

await check('channel ready → no onboarding call at all; agentOnboardStart only after a create', async () => {
  const { page } = mountFresh()
  state.connectedChannel = 'feishu'
  const tree = await openEdit(page, '工作助理')
  await render(page)
  assert.equal(callsOf('agentOnboardStart').length, 0, 'a ready channel must NOT trigger a proactive guidance call')
  assert.equal(hasTextContaining(tree, '三个问题'), false, 'no three-question hint in the UI')
  assert.equal(hasTextContaining(tree, '你先给它发一条消息'), false, 'no “send it a message first” promise')
  assert.equal(hasTextContaining(tree, '这个渠道没法主动发消息'), false, 'no “cannot message first” promise')
  assert.ok(hasTextContaining(tree, '快去 飞书 / Lark 联系 Fatiao 吧'), 'the connected panel carries the post-pair line')
  // The source must call it exactly once, from the create success path.
  assert.equal((code.match(/agentOnboardStart/g) || []).length, 1, 'agentOnboardStart must have exactly one call site')
  assert.equal(code.includes('onboard.hint') || code.includes('onboard.pending') || code.includes('onboard.failed'), false, 'the deleted onboarding copy keys survive')
})

await check('channel radio calls channelSet; the inline form calls botsUpdate(botId)', async () => {
  const { page } = mountFresh()
  let tree = await openEdit(page, '工作助理')
  const clearBtn = walk(tree).find((n) => n.props && typeof n.props.onConfirm === 'function' && String(n.props.title).includes('移除这个渠道'))
  assert.ok(clearBtn, 'the 解绑 control must be there while bound+configured')
  clearBtn.props.onConfirm()
  await sleep(10)
  tree = await render(page)
  const group = walk(tree).find(
    (n) => n.props && typeof n.props.onChange === 'function' && (n.children || []).flat(Infinity).some((c) => c && c.props && c.props.value === 'feishu'),
  )
  assert.ok(group, 'the channel Radio.Group is rendered (unbound: no value yet)')
  group.props.onChange({ target: { value: 'qq' } })
  await sleep(10)
  tree = await render(page)
  assert.equal(callsOf('channelSet').length, 1)
  assert.deepEqual(callsOf('channelSet')[0].args, { agentId: 'a1', channel: 'qq' })
  assert.ok(hasTextContaining(tree, '扫码绑定'), 'the qq primary action renders inline')
  assert.equal(rawKeyPattern.test(textOf(tree)), false, `a raw copy key leaked: ${textOf(tree).match(rawKeyPattern)}`)

  // The telegram panel's own save must patch the ONE bot record of this agent.
  state.bindings = [...state.bindings.filter((b) => b.agentId !== 'a1'), { agentId: 'a1', channel: 'telegram', botId: 'a1' }]
  await render(page)
  tree = await render(page)
  const token = findInput(tree, (p) => p.placeholder === '123456789:AA…（从 @BotFather 复制）')
  assert.ok(token, 'telegram token input missing')
  token.props.onChange({ target: { value: '123:abc' } })
  tree = await render(page)
  clickSaveAfter(tree, findInput(tree, (p) => p.placeholder === '123456789:AA…（从 @BotFather 复制）'))
  await sleep(10)
  assert.equal(callsOf('agentsUpdate').length, 0, 'the wrong 保存 button was clicked')
  const upd = channelCalls('telegram', 'botsUpdate')
  assert.equal(upd.length, 1)
  assert.equal(upd[0].args.args.botId, 'a1')
  assert.equal(upd[0].args.args.patch.secret.token, '123:abc')
  assert.equal(upd[0].args.args.patch.enabled, true, 'saving the token must enable the bot (no per-bot switch)')
  assert.equal(upd[0].args.args.patch.dmPolicy, undefined, 'advanced fields must not ride along with the token save')
  assert.equal(rawKeyPattern.test(textOf(tree)), false, `a raw copy key leaked: ${textOf(tree).match(rawKeyPattern)}`)
})

await check('telegram keeps the DM policy + allowlist up front, and warns while the allowlist is empty', async () => {
  // Telegram is manual-only: the token is the primary action, and who may talk
  // to the bot is part of the same decision — an empty allowlist under the
  // allowlist policy silently mutes the bot, so it must be visible AND warned.
  const { page } = mountFresh()
  state.bindings = [...state.bindings.filter((b) => b.agentId !== 'a1'), { agentId: 'a1', channel: 'telegram', botId: 'a1' }]
  const tree = await openEdit(page, '工作助理')
  // Walk with a fold flag: a field merely PRESENT in the tree proves nothing —
  // it must be reachable while every 手动填写/高级 layer is collapsed.
  const outside = (node, folded, test, hit) => {
    const acc = hit || []
    if (node === null || node === undefined || typeof node === 'boolean') return acc
    if (Array.isArray(node)) {
      for (const c of node) outside(c, folded, test, acc)
      return acc
    }
    if (typeof node !== 'object') return acc
    if ('type' in node) {
      const isFold = node.props && typeof node.props.header === 'string'
      if (!folded && test(node)) acc.push(node)
      for (const c of node.children || []) outside(c, folded || isFold, test, acc)
      return acc
    }
    for (const c of node.children || []) outside(c, folded, test, acc)
    return acc
  }
  const ta = outside(tree, false, (n) => n.type === 'textarea' && n.props && String(n.props.placeholder || '').startsWith('123456789\n@someone'), [])[0]
  assert.ok(ta, 'the allowlist field must be reachable with 高级 collapsed')
  const warnNodes = outside(tree, false, (n) => String(n.children || '').includes('白名单是空的'), [])
  assert.ok(warnNodes.length > 0, 'an empty allowlist must warn (outside 高级) that nobody can DM it')
  ta.props.onChange({ target: { value: '123456789' } })
  const after = await render(page)
  assert.equal(textOf(after).includes('白名单是空的'), false, 'a filled allowlist drops the warning')
  assert.ok(textOf(after).includes('每行一个'), 'the normal hint is back once the list is filled')
})

await check('channel removal is record-by-record through the channel, and the config card stays a pointer', async () => {
  // The config page used to carry its own agent-independent channel list + a
  // disconnect per channel. That surface is GONE (user decision): removing the
  // channel inside the agent already clears that account's record and its
  // credential store, and the agent's channel panel lists records no agent owns
  // (each is a row with its own 删除), so a leftover record stays reachable.
  assert.equal(source.includes('ChannelConnections'), false, 'the agent-independent disconnect card must be gone')
  assert.equal(/config\.disconnect|config\.chState|config\.channels/.test(source), false,
    'and its copy must not linger in either locale table')
  // The invariants the removed surface used to assert, kept where they still apply:
  // single-account channels no longer disconnect through a channel-level logout —
  // EVERY channel is cleared record by record, by account id.
  assert.equal(source.includes('DISCONNECT_METHOD'), false, 'the channel-level logout table must be gone')
  assert.equal(/callChannel\('(wechat|signal)', 'logout'/.test(source), false, 'no channel-level logout call may survive')
  assert.ok(/callChannel\('wechat', 'botsRemove', \{ botId: id \}\)/.test(source) &&
    /callChannel\('signal', 'botsRemove', \{ botId: id \}\)/.test(source),
    'the per-account panels clear one record at a time (by account id)')
  // The config card is a pointer to the page and nothing else: it may not talk to
  // a channel at all (that is what made it a second, divergent surface).
  const cfg = source.slice(source.indexOf('const AgentBotConfig = () => {'))
  const cfgBody = cfg.slice(0, cfg.indexOf('\n  }\n'))
  assert.equal(cfgBody.includes('callChannel'), false, 'the config card must not call a channel itself')
  assert.ok(cfgBody.includes("fatiao:open-plugin-page"), 'the config card must be the doorway to the page')
})

await check('the draft panel ignores a record another agent already bound', async () => {
  const { page } = mountFresh()
  // Another agent already saved a Telegram token: the create flow must show a
  // fresh token field, never that record ("已保存的令牌" is the record-derived line).
  state.bots.telegram = [{ id: 'tg-bound', hasToken: true, enabled: true }]
  state.bindings = [...state.bindings, { agentId: 'a9', channel: 'telegram', botId: 'tg-bound' }]
  let tree = await openCreate(page)
  findByText(tree, 'Telegram').props.onClick()
  tree = await render(page)
  assert.equal(textOf(tree).includes('已保存的令牌'), false, 'a bound record must not surface in the create flow')
  assert.ok(textOf(tree).includes('机器人令牌'), 'the panel still renders its own form')
  // The record drives that panel: a record's `hasToken` enables the 验证 button.
  // No record (because the bound one is filtered out) → the button stays off.
  const verifyBtn = walk(tree).find((n) => n.type === 'button' && textOf(n) === '验证')
  assert.ok(verifyBtn, 'the token panel must offer 验证')
  assert.equal(verifyBtn.props.disabled, true, 'a bound record must not be adopted as this draft\'s credential')

})

await check('a draft panel never reads the shared channel status (it describes another agent)', () => {
  // The reported screenshot: picking QQ in the create flow showed 已连接 / 在线 /
  // 快去 QQ 联系 — the panel and the section line were reading the CHANNEL
  // status, which belongs to whatever bot another agent already bound.
  const gated = source.match(/const statusForState = draft === true \? null : status/g) || []
  assert.equal(gated.length, 5, 'all five channel panels (incl. wechat / signal) must gate their status on draft')
  assert.ok(/snapshotReady\(statusForState, botId\)/.test(source), 'the post-pair line uses the gated status')
  assert.ok(/statusForState && Array\.isArray\(statusForState\.bots\)/.test(source), 'the qq badge uses the gated status')
  assert.ok(/const online = bound && !\(draft === true && !draftBotId\)/.test(source), 'the section post-pair line is gated too')
  assert.ok(/draft: draft === true,/.test(source), 'ChannelSection hands the flag to the panel')
})

await check('the draft panel never falls back to a record another agent owns', () => {
  // The create-flow panel has no agent yet; `useBotRecord` used to fall back to
  // the channel FIRST record, which could be another agent's bot (the reported
  // "已绑定 agent 的 qq bot"). It must filter those out and, when the caller
  // names an excluded record, resolve to nothing rather than showing it.
  assert.ok(/const useBotRecord = \(channel, botId, excludeIds\) => \{/.test(source), 'useBotRecord takes an exclusion list')
  assert.ok(/const excluded = new Set\(\(excludeIds \|\| \[\]\)/.test(source), 'it builds the excluded set')
  assert.ok(
    /const bots = \(Array\.isArray\(r && r\.bots\) \? r\.bots : \[\]\)\.filter\(\(b\) => b && !excluded\.has\(String\(b\.id\)\)\)/.test(source),
    'the record list drops every excluded id',
  )
  assert.ok(
    /const hit = want \? bots\.find\(\(b\) => String\(b\.id\) === want\) \|\| null : bots\[0\] \|\| null/.test(source),
    'the fallback only ever considers the FILTERED list',
  )
  assert.ok(/const excludeBotIds = \(bindings \|\| \[\]\)/.test(source) && source.includes('excludeBotIds: excludeBotIds'),
    'ChannelSection computes the bound ids and passes them to the panel')
})

await check('bot resolution is by account id — no silent bots[0] fallback', async () => {
  assert.ok(/const botOf = \(snap, botId\) => \{/.test(source), 'botOf exists')
  const fn = source.slice(source.indexOf('const botOf = (snap, botId) => {'), source.indexOf('const snapshotReady'))
  assert.equal(/bots\[0\]/.test(fn), false, 'botOf must never fall back to the first record')
  assert.ok(/if \(!want\) return null/.test(fn), 'an empty id resolves to nothing')
  assert.ok(/String\(b\.id\) === want/.test(fn), 'it resolves by exact id')
  assert.equal(/bots\.find\(\(b\) => b && String\(b\.id\) === String\(botId\)\) \|\| bots\[0\]/.test(source), false,
    'the old bots[0] fallback must be gone')
})

await check('wechat / signal are ONE bot per agent: no account pool, every call is per record', async () => {
  for (const ch of ['wechat', 'signal']) {
    assert.ok(source.includes(`callChannel('${ch}', 'botsAdd'`), `${ch} must pair a NEW account through botsAdd`)
    assert.ok(source.includes(`callChannel('${ch}', 'botsRemove'`) && /'botsRemove', \{ botId:/.test(source), `${ch} must remove by botId`)
    assert.ok(source.includes(`callChannel('${ch}', 'botsSetEnabled'`), `${ch} must toggle THIS record`)
    assert.ok(source.includes(`callChannel('${ch}', 'botsReconnect'`), `${ch} must reconnect THIS record`)
    assert.equal(source.includes(`callChannel('${ch}', 'logout'`), false, `${ch} must not call a channel-level logout`)
  }
  assert.ok(source.includes("callChannel('wechat', 'loginStart', { botId:"), 'wechat signs ONE record in')
  assert.ok(source.includes("callChannel('signal', 'pairStart', { botId:"), 'signal links ONE record')
  // The pool surface is GONE: no shared row factory, no 选用 / 未绑定, no
  // 添加账号, and no leftover copy for them in either locale table.
  for (const dead of [
    'accountRows',
    'accountRowEl',
    "tk('ch.use')",
    "tk('ch.unbound')",
    "tk('wx.add')",
    "tk('sg.add')",
    "tk('wx.noAccounts')",
    "tk('sg.noAccounts')",
    "tk('wx.bound')",
    "tk('sg.bound')",
    "tk('wx.openLogin')",
  ]) {
    assert.equal(code.includes(dead), false, `the pool surface '${dead}' survives`)
  }
  // The cap copy is gone globally: the UI never renders an account limit.
  assert.equal(/maxBots/.test(source), false, 'no maxBots cap is rendered')
  assert.equal(/最多\s*\d+\s*个(账号|微信号|机器人|手机号)/.test(source), false, 'no “最多 N 个” account-cap copy survives')
  assert.equal(/账号已满|渠道已满|已达账号上限/.test(code), false, 'no “accounts full” copy survives')
})

await check('a channel another agent uses is still selectable — no single-account owner', async () => {
  const { page } = mountFresh()
  let tree = await openEdit(page, '工作助理')
  const clearBtn = walk(tree).find((n) => n.props && typeof n.props.onConfirm === 'function' && String(n.props.title).includes('移除这个渠道'))
  assert.ok(clearBtn, 'the 解绑 control must be there while bound')
  clearBtn.props.onConfirm()
  await sleep(10)
  // Another agent binds wechat: the edit-page radio must stay clickable.
  state.bindings = [...state.bindings, { agentId: 'a9', channel: 'wechat', botId: 'w-a9' }]
  tree = await render(page)
  const wechat = walk(tree).find((n) => n.type === 'button' && n.props && n.props.value === 'wechat')
  assert.ok(wechat, 'wechat radio missing')
  assert.equal(wechat.props.disabled, false, 'a channel another agent uses must stay selectable')
  assert.equal(textOf(wechat).includes('已被'), false, 'no owner name is attached to the radio')
  // The channel-level greying/owner logic is gone from the source too.
  assert.equal(/disabled: busy \|\| Boolean\(owner\)/.test(source), false, 'the owner-gated radio must be gone')
  assert.equal(/caps\.multiAccount === false \? ownerOf/.test(source), false, 'the single-account owner lookup must be gone')
})

await check('no status tab / master switch / 新增机器人 / per-bot switch / 新建技能', async () => {
  const tree = await render(mountFresh().page)
  for (const gone of ['运行状态', '新增机器人', '新建技能', '渠道总开关']) {
    assert.equal(hasText(tree, gone), false, `'${gone}' rendered`)
    assert.equal(source.includes(gone), false, `'${gone}' survives in the source`)
  }
  assert.equal(/antd\.Tabs\b/.test(code), false, 'Tabs survive')
  assert.equal(/globalSet[\s\S]{0,120}enabled/.test(code), false, 'a gateway master switch survives')
  assert.equal(code.includes('skillsAdd'), false, 'skillsAdd survives')
  assert.equal(code.includes('bindingsAdd') || code.includes('bindingsRemove'), false, 'bindings add/remove survive')
  assert.equal(typeof tree, 'object')
})

await check('the edit form saves through agentsUpdate', async () => {
  const { page } = mountFresh()
  let tree = await openEdit(page, '工作助理')
  const nameInput = walk(tree).find((n) => n.type === 'input' && n.props && typeof n.props.onChange === 'function' && n.props.value === '工作助理')
  assert.ok(nameInput, 'the name input missing')
  nameInput.props.onChange({ target: { value: '改名了' } })
  tree = await render(page)
  const saves = walk(tree).filter((n) => textOf(n) === '保存' && n.props && typeof n.props.onClick === 'function')
  saves[0].props.onClick()
  await sleep(10)
  const upd = callsOf('agentsUpdate')
  assert.equal(upd.length, 1)
  assert.equal(upd[0].args.agentId, 'a1')
  assert.equal(upd[0].args.patch.name, '改名了')
  assert.equal(upd[0].args.patch.reuseFatiaoSkills, false)
})

await check('the memory block: ONE line — the SELECTED agent’s own count, cleared behind a Popconfirm', async () => {
  const { page } = mountFresh()
  // The list view selects no agent: nothing to read.
  let tree = await render(page)
  assert.equal(callsOf('agentMemory').length, 0, 'the list must not read any memory')
  tree = await openEdit(page, '工作助理')
  const reads = callsOf('agentMemory')
  // The stub `useEffect` re-runs on every render round, so the read may repeat;
  // what matters is that every read targets the SELECTED agent and nothing else.
  assert.ok(reads.length >= 1, 'opening the editor must read the memory')
  assert.equal(reads.every((c) => c.args.agentId === 'a1' && c.args.op === 'list'), true, `reads=${JSON.stringify(reads.map((c) => c.args))}`)
  assert.ok(hasText(tree, '记忆'), 'the 记忆 title is missing')
  assert.ok(hasText(tree, '2 条'), 'the count line is missing')
  // Count only: the entries belong to the agent's store, not to this panel — no
  // entry content, no target label and no entry date may reach the view.
  assert.equal(hasTextContaining(tree, '他喜欢在早上开会'), false, 'the block must not list entry contents')
  assert.equal(hasText(tree, '对方'), false, 'the block must not render target labels')
  assert.equal(hasTextContaining(tree, '2025-06-15'), false, 'the block must not render entry dates')
  // Read-only: the only confirm in the block is the whole-store clear.
  const titles = walk(tree)
    .filter((n) => n.props && typeof n.props.onConfirm === 'function')
    .map((n) => String(n.props.title))
  assert.equal(titles.some((t) => t.includes('清空这个智能体的记忆')), true, 'the clear must be guarded by a Popconfirm')
  assert.equal(titles.every((t) => t.includes('清空这个智能体的记忆') || t.includes('移除这个渠道')), true,
    `unexpected confirm(s): ${JSON.stringify(titles)}`)
  assert.equal(walk(tree).filter((n) => n.type === 'button' && textOf(n) === '清空记忆').length, 1, 'exactly one 清空记忆')
  assert.equal(rawKeyPattern.test(textOf(tree)), false, `a raw copy key leaked: ${textOf(tree).match(rawKeyPattern)}`)
  // Inside the SAME view: right after the basic fields, above the channel block.
  const order = textOf(tree)
  assert.ok(order.indexOf('记忆') > order.indexOf('过程消息'), 'the memory block must sit below the basic fields')
  assert.ok(order.indexOf('记忆') < order.indexOf('飞书 / Lark'), 'the memory block must sit above the channel block')

  // The clear wipes the stored entries and the count follows immediately.
  walk(tree)
    .filter((n) => n.props && String(n.props.title).includes('清空这个智能体的记忆'))[0]
    .props.onConfirm()
  await sleep(10)
  const clears = callsOf('agentMemory').filter((c) => c.args.op === 'clear')
  assert.deepEqual(clears.map((c) => c.args), [{ agentId: 'a1', op: 'clear' }], 'the clear must carry the selected agent id')
  tree = await render(page)
  assert.ok(hasText(tree, '0 条'), 'the count must follow the clear')
  assert.equal(hasTextContaining(tree, '他喜欢在早上开会'), false, 'a cleared entry must never surface')
  assert.equal(walk(tree).filter((n) => n.type === 'button' && textOf(n) === '清空记忆').length, 0, 'an empty store has nothing to clear')

  // Another agent = another store (a9 has none): the count must follow the selection.
  findByText(tree, '← 返回').props.onClick()
  const other = await openEdit(page, '别的助手')
  assert.deepEqual(callsOf('agentMemory').slice(-1)[0].args, { agentId: 'a9', op: 'list' })
  assert.ok(hasText(other, '0 条'), 'the count must follow the selected agent')
  assert.equal(hasTextContaining(other, '他喜欢在早上开会'), false, 'the previous agent’s count must not linger')
})

await check('the memory block is localized (en) and reads nothing without an agent', async () => {
  const { page } = mountFresh('en')
  const tree = await openEdit(page, '工作助理')
  assert.ok(hasText(tree, 'Memory'), 'the en title is missing')
  assert.ok(hasText(tree, '2 entries'), 'the en count line is missing')
  assert.ok(hasText(tree, 'Clear memory'), 'the en clear action is missing')
  assert.equal(rawKeyPattern.test(textOf(tree)), false, `a raw copy key leaked: ${textOf(tree).match(rawKeyPattern)}`)

  // The create flow has no agent, so the block (and its read) must not exist.
  const { page: createPage } = mountFresh()
  const modal = await openCreate(createPage)
  assert.equal(callsOf('agentMemory').length, 0, 'the create flow must never read a memory')
  assert.equal(hasText(modal, '记忆'), false, 'the create flow must not render the memory block')
})

await check('the cron block: count-gated, reads only the SELECTED agent, one row per job', async () => {
  const { page } = mountFresh()
  // No jobs anywhere → the list AND the editor render no block and read nothing.
  let tree = await render(page)
  assert.equal(callsOf('agentCron').length, 0, 'the list must not read jobs')
  tree = await openEdit(page, '工作助理')
  assert.ok(callsOf('agentCron').length >= 1, 'opening the editor must read the jobs')
  assert.equal(
    callsOf('agentCron').every((c) => c.args.agentId === 'a1' && c.args.op === 'list'),
    true,
    `reads=${JSON.stringify(callsOf('agentCron').map((c) => c.args))}`,
  )
  assert.equal(hasText(tree, '定时任务'), false, 'an agent with no jobs must render no block')
  assert.equal(hasTextContaining(tree, '定时任务'), false, 'no cron copy with zero jobs')

  // a1 has jobs now: the count line + one row per job.
  state.cron = { a1: JOBS.a1.map((j) => ({ ...j })) }
  tree = await render(page)
  assert.ok(hasText(tree, '定时任务 · 2 条'), 'the count line is missing')
  assert.ok(hasText(tree, '每日简报'), 'the named job is missing')
  assert.ok(hasText(tree, '每周复盘'), 'a nameless job must show the prompt first line')
  assert.equal(hasTextContaining(tree, '第二行不该出现'), false, 'only the prompt FIRST line may render')
  assert.ok(hasTextContaining(tree, '每天 09:00') && hasTextContaining(tree, '每周一 09:00'), 'the human schedule text is missing')
  assert.ok(hasTextContaining(tree, '下次 2026-10-02 09:00'), 'the next-run stamp is missing')
  assert.ok(hasTextContaining(tree, '上次 2026-10-01 09:00 成功'), 'the last status is missing')
  assert.ok(hasTextContaining(tree, '下次 未运行') && hasTextContaining(tree, '上次 已跳过'), 'an unknown/empty stamp must fall back to 未运行 / the localized status')
  assert.equal(rawKeyPattern.test(textOf(tree)), false, `a raw copy key leaked: ${textOf(tree).match(rawKeyPattern)}`)
  // Placed next to the memory line: below memory, above the channel block.
  const order = textOf(tree)
  assert.ok(order.indexOf('定时任务') > order.indexOf('记忆'), 'the cron block must sit below the memory line')
  assert.ok(order.indexOf('定时任务') < order.indexOf('飞书 / Lark'), 'the cron block must sit above the channel block')

  // Another agent = another store (a9 has none): the block must follow the selection.
  findByText(tree, '← 返回').props.onClick()
  const other = await openEdit(page, '别的助手')
  assert.deepEqual(callsOf('agentCron').slice(-1)[0].args, { agentId: 'a9', op: 'list' })
  assert.equal(hasText(other, '定时任务'), false, 'the previous agent’s jobs must not linger')
})

await check('the cron block localizes to en (Scheduled · N)', async () => {
  const { page } = mountFresh('en')
  state.cron = { a1: JOBS.a1.map((j) => ({ ...j })) }
  const tree = await openEdit(page, '工作助理')
  assert.ok(hasText(tree, 'Scheduled · 2'), 'the en count line is missing')
  assert.ok(hasText(tree, 'Run now') && hasText(tree, 'Disable') && hasText(tree, 'Enable'), 'the en actions are missing')
  assert.ok(hasTextContaining(tree, 'Skipped'), 'the en status is missing')
  assert.equal(/[：、。「」]/.test(textOf(tree)), false, `Chinese punctuation in the en UI: ${textOf(tree).match(/[：、。「」]/g)}`)
})

await check('cron rows act through agentCron: toggle, run, and remove behind a Popconfirm', async () => {
  const { page } = mountFresh()
  state.cron = { a1: JOBS.a1.map((j) => ({ ...j })) }
  let tree = await openEdit(page, '工作助理')
  // The toggle shows the ACTION: an enabled job offers 停用, a disabled one 启用.
  const toggles = () => walk(tree).filter((n) => n.type === 'button' && (textOf(n) === '停用' || textOf(n) === '启用'))
  assert.equal(toggles().length, 2, 'one toggle per job')
  assert.equal(toggles().filter((b) => textOf(b) === '停用').length, 1, 'the enabled job offers 停用')
  assert.equal(toggles().filter((b) => textOf(b) === '启用').length, 1, 'the disabled job offers 启用')
  assert.equal(walk(tree).filter((n) => n.type === 'button' && textOf(n) === '立即执行').length, 2, 'one 立即执行 per job')

  // 立即执行 fires through the service (fire-and-forget on the backend).
  walk(tree).filter((n) => n.type === 'button' && textOf(n) === '立即执行')[0].props.onClick()
  await sleep(10)
  assert.deepEqual(
    callsOf('agentCron').filter((c) => c.args.op === 'run').map((c) => c.args),
    [{ agentId: 'a1', op: 'run', jobId: 'c1' }],
  )

  // Toggling the disabled job flips it.
  tree = await render(page)
  walk(tree).find((n) => n.type === 'button' && textOf(n) === '启用').props.onClick()
  await sleep(10)
  assert.deepEqual(
    callsOf('agentCron').filter((c) => c.args.op === 'toggle').map((c) => c.args),
    [{ agentId: 'a1', op: 'toggle', jobId: 'c2' }],
  )
  tree = await render(page)
  assert.equal(walk(tree).some((n) => n.type === 'button' && textOf(n) === '启用'), false, 'both jobs now offer 停用')

  // 删除 is a Popconfirm (the memory-clear pattern), never a confirm dialog.
  const dels = walk(tree).filter((n) => n.props && typeof n.props.onConfirm === 'function' && String(n.props.title).includes('删除这个定时任务'))
  assert.equal(dels.length, 2, 'every row must guard its delete with a Popconfirm')
  dels[0].props.onConfirm()
  await sleep(10)
  assert.deepEqual(
    callsOf('agentCron').filter((c) => c.args.op === 'remove').map((c) => c.args),
    [{ agentId: 'a1', op: 'remove', jobId: 'c1' }],
  )
  tree = await render(page)
  assert.ok(hasText(tree, '定时任务 · 1 条'), 'the count must follow the removal')
  assert.equal(hasText(tree, '每日简报'), false, 'a removed job must not render')
  assert.equal(
    walk(tree).filter((n) => n.props && String(n.props.title || '').includes('删除这个定时任务')).length,
    1,
    'the surviving job keeps its Popconfirm',
  )
})

await check('cron: zh+en copy keys present; no window.confirm / Modal.* helper, one Modal', () => {
  const zhBlock = source.slice(source.indexOf('    zh: {'), source.indexOf('    en: {'))
  const enEnd = source.indexOf('\n  }', source.indexOf('    en: {'))
  const enBlock = source.slice(source.indexOf('    en: {'), enEnd)
  for (const key of [
    'cron.title',
    'cron.count',
    'cron.untitled',
    'cron.next',
    'cron.last',
    'cron.never',
    'cron.enable',
    'cron.disable',
    'cron.run',
    'cron.delete',
    'cron.deleteConfirm',
    'cron.status.ok',
    'cron.status.fail',
    'cron.status.skipped',
    'cron.status.running',
  ]) {
    assert.ok(zhBlock.includes(`'${key}'`), `zh copy is missing '${key}'`)
    assert.ok(enBlock.includes(`'${key}'`), `en copy is missing '${key}'`)
  }
  assert.ok(source.includes("call('agentCron'"), 'the block must read the jobs through PORT A agentCron')
  assert.ok(/op: 'list'/.test(source), 'the list op is missing')
  assert.ok(source.includes('h(CronSection, {'), 'the edit view must render the cron block')
  assert.ok(source.includes("act('toggle'") && source.includes("act('run'") && source.includes("act('remove'"), 'the three row actions are missing')
  assert.equal(/window\.confirm/.test(source), false, 'window.confirm must not appear')
  assert.equal(/\bModal\s*\.\s*(?:confirm|info|success|error|warning|destroyAll)\b/.test(source), false, 'a Modal.* helper must not appear')
  assert.equal((source.match(/\bantd\.Modal\b/g) || []).length, 1, 'only the create flow may hold a Modal')
})

await check('a reason code renders through the copy table; detail appended; unknown codes verbatim', async () => {
  const { page } = mountFresh()
  await openEdit(page, '工作助理')
  state.events = [{ channel: 'feishu', kind: 'dropped', reason: 'run-failed', detail: '', at: 1 }]
  let tree = await render(page)
  assert.ok(hasTextContaining(tree, '最近错误'), 'a real reason must show under 最近错误')
  assert.ok(hasTextContaining(tree, '这次回复没有跑完'), 'the run-failed reason must be localized')
  assert.equal(rawKeyPattern.test(textOf(tree)), false, `a raw copy key leaked: ${textOf(tree).match(rawKeyPattern)}`)
  state.events = [{ channel: 'feishu', kind: 'dropped', reason: 'brand-new-code', detail: '', at: 2 }]
  tree = await render(page)
  assert.ok(hasTextContaining(tree, 'brand-new-code'), 'an unknown code must be shown verbatim')
  state.events = [{ channel: 'feishu', kind: 'dropped', reason: 'run-failed', detail: '驱动原文', at: 3 }]
  tree = await render(page)
  assert.ok(hasTextContaining(tree, '这次回复没有跑完'), 'the copy must survive a detail')
  assert.ok(hasTextContaining(tree, '驱动原文'), 'the raw detail must be appended after the copy')
  state.events = [{ channel: 'feishu', kind: 'dropped', reason: 'brand-new-code', detail: '原始报错', at: 4 }]
  tree = await render(page)
  assert.ok(hasTextContaining(tree, '原始报错'), 'the detail carries the unknown code case')
  assert.equal(hasTextContaining(tree, 'brand-new-code'), false, 'a bare unknown code leaked next to a detail')
})

await check('a not-allowed drop is never an error: denied hint line + 允许 TA, nothing under 最近错误', async () => {
  const { page } = mountFresh()
  await openEdit(page, '工作助理')
  state.events = [{ channel: 'feishu', kind: 'dropped', reason: 'not-allowed', detail: '驱动原文', at: 1 }]
  state.denied = { id: 'ou_abcdef123456' }
  const tree = await render(page)
  assert.ok(hasTextContaining(tree, '有陌生人来消息，已拦下'), 'the denied hint line must be the only place it shows')
  assert.equal(hasTextContaining(tree, '最近错误'), false, 'a not-allowed drop must never render under 最近错误')
  assert.equal(hasTextContaining(tree, 'not-allowed'), false, 'the bare code must not surface')
  assert.equal(hasTextContaining(tree, '对方不在白名单'), false, 'the not-allowed copy must not render as an error')
  assert.ok(hasTextContaining(tree, 'ou_***456'), 'the denied id must be shown (masked)')
  findByText(tree, '允许 TA').props.onClick()
  await sleep(10)
  const allow = channelCalls('feishu', 'botsAllowPeer')
  assert.equal(allow.length, 1, '允许 TA must append the sender through the channel')
  assert.deepEqual(allow[0].args.args, { botId: 'fb1', peer: 'ou_abcdef123456' })
  state.denied = null
  state.events = []
})

await check('v11: removing a channel clears it, and the clear action is an icon', () => {
  // The clear confirm must promise the wipe (v11), and the source must not keep
  // the removed v8.1 latch/notice path.
  assert.ok(source.includes('连接和配置会一起清除'), 'the clear confirm must say the configuration is cleared')
  assert.equal(/initialReady|create\.alreadyConnected|create\.confirm/.test(source), false,
    'the v8.1 already-connected latch and notice are gone')
  assert.ok(
    /const ready = Boolean\(pick && phase === 'pairing' && \(readySignal \|\| botReady\)\)/.test(source),
    'an already-connected channel is reused: the agent is created as soon as the channel is ready',
  )
  assert.ok(source.includes("'aria-label': tk('ch.clear')"), 'the clear button is labelled for a11y, not by copy')
});


await check('copy: zh/en parity, the v7 strings, and none of the deleted copy', () => {
  const zhBlock = source.slice(source.indexOf('    zh: {'), source.indexOf('    en: {'))
  const enEnd = source.indexOf('\n  }', source.indexOf('    en: {'))
  const enBlock = source.slice(source.indexOf('    en: {'), enEnd)
  const keys = (block) => new Set([...block.matchAll(/'([^']+)':/g)].map((m) => m[1]))
  const zh = keys(zhBlock)
  const en = keys(enBlock)
  assert.ok(zh.size > 55, `expected the full copy table, found ${zh.size} zh keys`)
  for (const k of zh) assert.ok(en.has(k), `en copy is missing '${k}'`)
  for (const k of en) assert.ok(zh.has(k), `zh copy is missing '${k}'`)
  // v7 strings.
  assert.ok(source.includes("'创建你的本地智能体，随时随地联系Fatiao。'"), 'zh header sentence missing')
  assert.ok(source.includes("'Create a local agent and reach Fatiao anywhere.'"), 'en header sentence missing')
  assert.ok(source.includes("'basic.reuse': '复用全局技能'"), 'the 复用全局技能 label missing')
  assert.ok(source.includes("'basic.reuseHint': '打开后，这个智能体也能用整个应用的技能；关掉则只用它自己的技能目录（目录为空就是没有技能）。'"), 'the reuse hint missing')
  assert.ok(source.includes("'pair.go': '快去 {channel} 联系 Fatiao 吧，它会接着问你几个问题。'"), 'the post-pair line missing')
  // Every Popconfirm goes through the copy table: a hardcoded English 'OK'
  // would leak into the zh UI (wechat logout / signal unlink / runtime delete).
  assert.equal(source.includes("okText: 'OK'"), false, 'a hardcoded English confirm button survives')
  assert.equal(source.includes("cancelText: 'Cancel'"), false, 'a hardcoded English cancel button survives')
  // Every deleted promise is gone, in both languages.
  for (const dead of [
    '复用发条技能',
    '通过外部应用联系它',
    '默认名字随机',
    '你先给它发一条消息',
    '这个渠道没法主动发消息',
    '已让机器人',
    'Reuse Fatiao skills',
    'Fatiao’s built-in skills',
    'the default name is random',
    'send it one message',
    'cannot start a chat on its own',
    'Your bot will ask you three questions',
  ]) {
    assert.equal(source.includes(dead), false, `deleted copy '${dead}' survives`)
  }
  // 多账号 = 多 bot: the account POOL died with the panel rewrite — no 添加账号,
  // no 选用 / 未绑定, no channel-wide account list, no channel-level logout.
  for (const dead of ['create.goal', 'create.hint', 'create.emoji', "'tab.", 'master', 'list.empty', 'qq.note', 'fs.note', 'qq.denied', 'qq.allow.btn', 'onboard.hint', 'onboard.pending', 'onboard.failed',
    'ch.use', 'ch.unbound', 'wx.add', 'wx.account', 'wx.noAccounts', 'wx.bound', 'wx.disconnect', 'wx.openLogin', 'wx.qrScaned',
    'sg.add', 'sg.account', 'sg.noAccounts', 'sg.bound', 'sg.pair.unlink', 'sg.pair.restart', 'sg.warn.allowlist']) {
    assert.equal(code.includes(dead), false, `dead copy/code '${dead}' survives`)
  }
  for (const code of ['not-allowed', 'group-policy', 'unbound-bot', 'bot-disabled', 'channel-off', 'stale-event', 'run-failed', 'pair-expired']) {
    assert.ok(zhBlock.includes(`'reason.${code}'`) && enBlock.includes(`'reason.${code}'`), `reason.${code} copy missing`)
  }
})

await check('copy: no dead key survives — every static string is rendered, both directions', () => {
  // tk('reason.' + code) and 'wx.state.' + state build their keys at runtime, so
  // those families are exempt (matched by prefix, not by literal reference).
  // 'channel.err.' + <CODE> is the same idiom (#199): errText() composes the key
  // from the rejection's own code, and locales.json ships the same family for
  // every locale.
  const dynamic = /^(?:reason|channel\.err|cron\.status|state|tg\.state|wx\.state|qq\.state|fs\.state|sg\.state)\./
  const declared = [...new Set([...source.matchAll(/'([a-z][A-Za-z0-9_.]*)':/g)].map((m) => m[1]))]
  // A key referenced only by its zh+en declarations (2) is never rendered.
  const dead = declared.filter((k) => !dynamic.test(k) && code.split(`'${k}'`).length - 1 < 3)
  assert.deepEqual(dead, [], `unused copy keys: ${dead.join(', ')}`)
})

await check('copy voice (v8): no emoji and no exclamation marks anywhere in the copy tables', () => {
  // Every string that can render is either in the agent-level table or in one
  // of the five channel `copy({zh}, {en})` calls. Comments are stripped: the
  // rule is about what a user sees, not about how the file is annotated.
  const strip = (text) => text.split('\n').map((line) => line.replace(/\/\/.*$/, '')).join('\n')
  const regions = [strip(source.slice(source.indexOf('const COPY = {'), source.indexOf('const copy = (')))]
  for (const m of source.matchAll(/copy\(\s*\{[\s\S]*?\},\s*\{[\s\S]*?\},\s*\)/g)) regions.push(strip(m[0]))
  assert.ok(regions.length >= 6, `expected the agent table + five channel blocks, found ${regions.length}`)
  for (const region of regions) {
    // Same predicate as onboarding.selfcheck.mjs (../emojiVoiceRule.mjs): a glyph
    // is an emoji iff EP AND Emoji, minus the shipped ☐ marker — NOT the old
    // EP-only test, which red-lit any EP-true / Emoji-false glyph.
    const glyph = firstEmojiGlyph(region)
    assert.equal(glyph, null, `emoji '${glyph}' in a copy string`)
    assert.equal(/[!！]/.test(region), false, 'an exclamation mark in a copy string')
  }
})

await check('the denied line uses the UI language’s punctuation (no CJK separators in English)', async () => {
  const { page } = mountFresh('en')
  await openEdit(page, '工作助理')
  state.denied = [{ id: 'ou_abcdef123456' }, { id: 'ou_zzzz999999' }]
  const tree = await render(page)
  const text = textOf(tree)
  assert.ok(text.includes('A stranger messaged; blocked: ou_***456, ou_***999'), `denied line=${JSON.stringify(text.slice(0, 240))}`)
  state.denied = null
})

await check('the English UI renders no Chinese punctuation at all', async () => {
  // The denied line is the one place the UI built a separator in code; any
  // hardcoded '：' or '、' (or a zh-only punctuation shipped inside an en
  // string) would show up in the English tree.
  const { page } = mountFresh('en')
  await openEdit(page, '工作助理')
  state.events = [{ channel: 'feishu', kind: 'dropped', reason: 'run-failed', detail: 'raw detail', at: 1 }]
  state.denied = [{ id: 'ou_abcdef123456' }, { id: 'ou_zzzz999999' }]
  const tree = await render(page)
  const text = textOf(tree)
  assert.ok(text.length > 100, 'the en edit view must render')
  assert.equal(/[：、。「」]/.test(text), false, `Chinese punctuation in the en UI: ${text.match(/[：、。「」]/g)}`)
  state.events = []
  state.denied = null
})

await check('a MAINTENANCE event never renders as 最近错误 (a real drop still does)', async () => {
  const { page } = mountFresh()
  await openEdit(page, '工作助理')
  // The account self-repair writes kind:'repair'. It is cosmetic maintenance, and
  // the user read it as a failure once —
  // 「最近错误: 渠道「wechat」回收未配对的空记录「w2」」.
  state.events = [
    { channel: 'feishu', kind: 'repair', reason: 'account-draft-retired', detail: '渠道「feishu」已清理未配对的空记录「w2」', at: 2 },
  ]
  let tree = await render(page)
  let text = textOf(tree)
  assert.equal(text.includes('最近错误'), false, `a repair event must not render as 最近错误: ${JSON.stringify(text.slice(0, 200))}`)
  assert.equal(text.includes('已清理未配对的空记录'), false, 'the maintenance detail must not surface as an error')
  // It must not MASK a real problem that came before it either.
  state.events = [
    { channel: 'feishu', kind: 'dropped', reason: 'run-failed', detail: 'raw detail', at: 1 },
    { channel: 'feishu', kind: 'repair', reason: 'account-merged', detail: '维护事件', at: 2 },
  ]
  tree = await render(page)
  text = textOf(tree)
  assert.ok(text.includes('最近错误'), `the real drop must still render: ${JSON.stringify(text.slice(0, 200))}`)
  assert.ok(text.includes('raw detail'), 'the real drop keeps its detail')
  // A repair entry written BEFORE the kind existed is recognised by its reason.
  state.events = [{ channel: 'feishu', reason: 'account-draft-retired', detail: '旧格式维护事件', at: 3 }]
  tree = await render(page)
  text = textOf(tree)
  assert.equal(text.includes('最近错误'), false, 'a legacy repair entry (no kind) is recognised by its reason')
  state.events = []
})

await check('every channel directory has a section marker, a real panel and the post-pair line', () => {
  assert.equal(source.includes('装配阶段接入'), false, 'placeholder copy survives')
  assert.equal(source.includes('CHANNEL_NOTES'), false, 'placeholder note table survives')
  const channelsDir = join(packRoot, 'channels')
  const dirs = readdirSync(channelsDir).filter((n) => {
    try {
      return statSync(join(channelsDir, n)).isDirectory() && statSync(join(channelsDir, n, 'index.js')).isFile()
    } catch {
      return false
    }
  })
  assert.ok(dirs.length > 0, 'at least one channel is shipped')
  for (const id of dirs) {
    assert.ok(source.includes(`// ── channel: ${id} ──`), `client.js needs a section marker for '${id}'`)
  }
  const panels = { telegram: 'TelegramPanel', wechat: 'WechatPanel', qq: 'QqPanel', feishu: 'FeishuPanel', signal: 'SignalPanel' }
  for (const [id, name] of Object.entries(panels)) {
    assert.ok(source.includes(`const ${name} = `), `${id}: panel component missing`)
    assert.ok(source.includes(`callChannel('${id}'`), `${id}: panel never calls its adapter`)
  }
  assert.ok(code.includes("agentCreateWithChannel") || code.includes("'agentCreateWithChannel'"), 'the create service must be called')
  const map = source.match(/const CHANNEL_PANELS = \{([\s\S]*?)\}/)
  assert.ok(map, 'CHANNEL_PANELS map missing')
  for (const id of Object.keys(panels)) assert.ok(map[1].includes(`${id}:`), `CHANNEL_PANELS has no ${id} entry`)
})

await check('every channel panel: primary action visible, everything else in 手动填写/高级, post-pair line present', () => {
  assert.ok(source.includes("fold('tg.advanced'") && source.includes("fold('wx.advanced'"), 'advanced layers missing')
  assert.ok(source.includes("fold('qq.manual'") && source.includes("fold('fs.manual'"), 'manual layers missing')
  assert.ok(source.includes("fold('qq.advanced'") && source.includes("fold('fs.advanced'") && source.includes("fold('sg.advanced'"), 'advanced layers missing')
  assert.ok(source.includes("tk('ch.advanced')"), 'the 高级 label is missing')
  const ids = ['telegram', 'wechat', 'qq', 'feishu', 'signal']
  const sections = {}
  for (let i = 0; i < ids.length; i++) {
    const at = source.indexOf(`// ── channel: ${ids[i]} ──`)
    assert.ok(at > 0, `no section marker for ${ids[i]}`)
    const next = i + 1 < ids.length ? source.indexOf(`// ── channel: ${ids[i + 1]} ──`) : source.indexOf('// Channel id -> panel')
    sections[ids[i]] = source.slice(at, next > at ? next : source.length)
  }
  for (const [id, primary] of Object.entries({
    wechat: "tk('wx.connect')",
    telegram: "tk('tg.form.token')",
    qq: "tk('qq.pair.connect')",
    feishu: "tk('fs.pair.start')",
    signal: "tk('sg.pair.start')",
  })) {
    assert.ok(sections[id].includes(primary), `${id}: primary action missing from its section`)
  }
  for (const id of ids) {
    assert.ok(sections[id].includes('fold('), `${id}: no collapsed layer`)
    assert.ok(sections[id].includes('PostPairLine'), `${id}: the post-pair line is missing`)
    // wechat / signal render ONE record per agent: the state line + the
    // per-record controls, never a list of accounts to pick from.
    if (id === 'wechat' || id === 'signal') {
      assert.ok(sections[id].includes('stateBadge('), `${id}: the single-record state line is missing`)
      assert.ok(sections[id].includes("callChannel('" + id + "', 'botsRemove'"), `${id}: no per-record removal`)
      assert.ok(sections[id].includes("callChannel('" + id + "', 'botsSetEnabled'"), `${id}: no per-record enable switch`)
      assert.ok(sections[id].includes("callChannel('" + id + "', 'botsReconnect'"), `${id}: no per-record reconnect`)
      assert.equal(sections[id].includes('accountRowEl('), false, `${id}: the account-pool row factory survives`)
    }
  }
  assert.ok(sections.wechat.includes("fold('wx.advanced'") && sections.telegram.includes("fold('tg.advanced'"), 'wechat/telegram advanced layer moved')
  assert.ok(sections.signal.includes("fold('sg.advanced'"), 'signal advanced layer moved')
  for (const dead of ['官方 QQ 机器人接口', '创建后请到开放平台确认两件事', '这是自建应用', '无封号风险', '不需要公网地址']) {
    assert.equal(source.includes(dead), false, `v6-deleted copy '${dead}' survives`)
  }
  assert.ok(source.includes("'fs.fallbackHint'"), 'the short fallback hint is missing')
})

await check('every panel keeps only the primary action visible while its layers are collapsed (rendered tree)', async () => {
  const { page } = mountFresh()
  const visibleControls = (tree) => {
    const out = []
    const visit = (n, folded) => {
      if (n === null || n === undefined || typeof n === 'boolean') return
      if (Array.isArray(n)) {
        for (const c of n) visit(c, folded)
        return
      }
      if (typeof n !== 'object' || !('type' in n)) return
      const isFold = n.props && typeof n.props.header === 'string'
      if (!folded && ['input', 'select', 'textarea', 'InputNumber'].includes(n.type)) out.push(n)
      for (const c of n.children || []) visit(c, folded || isFold)
    }
    visit(tree, false)
    return out
  }
  const bind = (channel, botId, bots) => {
    state.bindings = [...state.bindings.filter((b) => b.agentId !== 'a1'), { agentId: 'a1', channel: channel, botId: botId }]
    if (bots) state.bots[channel] = bots.map((b) => ({ ...b }))
  }
  const panelRoot = (tree, anchor) => {
    let node = anchor
    for (;;) {
      const parent = findParent(tree, node)
      if (!parent) return node
      const hasForm = walk(parent).some((n) => n.type === 'textarea' && n.props && String(n.props.placeholder || '').startsWith('例如：你是「小发」'))
      if (hasForm) return node
      node = parent
    }
  }
  const cases = [
    // telegram is manual-only: the DM policy + allowlist are part of the same
    // decision as the token, so they live in the primary area (3 controls), not
    // behind 高级 — an empty allowlist would otherwise mute the bot silently.
    { channel: 'telegram', botId: 'a1', controls: 3, primary: '123456789:AA…（从 @BotFather 复制）', placeholder: true },
    // wechat: 多账号 = one bot per agent, so an unpaired agent sees exactly ONE
    // control — the 连接微信 primary action. The record's dmPolicy / allowlist /
    // chunking stay behind 高级.
    { channel: 'wechat', botId: 'w-me', bots: [{ id: 'w-me', accountId: 'wxid_me', enabled: false, hasToken: false, connected: false }], controls: 0, primary: '连接微信' },
    { channel: 'qq', botId: 'a1', bots: [{ id: 'a1' }], controls: 0, primary: '扫码绑定' },
    { channel: 'feishu', botId: 'fb1', controls: 0, primary: '扫码创建应用' },
    // signal is the same shape: 生成二维码 pairs this agent's own phone, and the
    // DM policy + allowlist ride behind 高级 with the chunking / runtime wipe.
    { channel: 'signal', botId: 's-me', bots: [{ id: 's-me', phone: '+861****8001', enabled: false, hasToken: false, connected: false }], controls: 0, primary: '生成二维码' },
  ]
  for (const c of cases) {
    bind(c.channel, c.botId, c.bots)
    let tree = await render(page)
    if (!editViewOpen(tree)) tree = await openEdit(page, '工作助理')
    const anchor = c.placeholder
      ? findInput(tree, (p) => p.placeholder === c.primary)
      : findByText(tree, c.primary)
    assert.ok(anchor, `${c.channel}: primary action '${c.primary}' missing from the rendered tree`)
    const root = panelRoot(tree, anchor)
    const controls = visibleControls(root)
    assert.equal(
      controls.length,
      c.controls,
      `${c.channel}: ${controls.length} inputs/selects visible while collapsed :: ${JSON.stringify(controls.map((n) => ({ type: String(n.type), ph: n.props.placeholder || '', v: n.props.value || '' })))}`,
    )
    if (c.placeholder) {
      assert.equal(controls[0].props.placeholder, c.primary, `${c.channel}: the primary input must come first`)
      assert.ok(
        controls.some((n) => n.type === 'textarea' && String(n.props.placeholder || '').startsWith('123456789')),
        `${c.channel}: the allowlist field must be visible without opening 高级`,
      )
    }
    if (c.allowlistVisible) {
      assert.ok(
        controls.some((n) => n.type === 'textarea'),
        `${c.channel}: the allowlist field must be visible with 高级 collapsed`,
      )
      assert.ok(
        controls.some((n) => n.type === 'select'),
        `${c.channel}: the DM policy must be visible with 高级 collapsed`,
      )
    }
    assert.ok(
      walk(root).some((n) => n.props && typeof n.props.header === 'string'),
      `${c.channel}: no collapsed 手动填写/高级 layer in the tree`,
    )
  }
})

await check('list rows: one per agent, exactly two icon actions, no two-column container', async () => {
  const { page } = mountFresh()
  const tree = await render(page)
  const rows = ['工作助理', '别的助手'].map((name) => findRow(tree, name))
  for (const row of rows) {
    assert.ok(row, 'the row must be the clickable element holding the name')
    assert.equal(row.props.style.width, '100%', 'rows must be full width')
    const buttons = walk(row).filter((n) => n.type === 'button')
    assert.equal(buttons.length, 2, `each row must have exactly two actions, found ${buttons.length}`)
    assert.deepEqual(buttons.map((b) => b.props['aria-label']).sort(), ['删除', '编辑'], 'the two actions are edit + delete')
  }
  const parent = findParent(tree, rows[0])
  assert.ok(parent, 'the row has a container')
  assert.notEqual(parent.props && parent.props.style && parent.props.style.display, 'flex', 'a two-column flex container holds the rows')
  const agentRow = source.slice(source.indexOf('const AgentRow ='), source.indexOf('// ── basic section'))
  assert.equal((agentRow.match(/h\(\s*Btn\b/g) || []).length, 2, 'AgentRow must render exactly two buttons in the source')
})

await check('the edit form follows an external record update, but never clobbers a dirty form (v5 §12.2)', async () => {
  const { page } = mountFresh()
  const nameOf = (tree) => walk(tree).find((n) => n.type === 'input' && n.props && typeof n.props.onChange === 'function' && String(n.props.value || '').length > 0)
  let tree = await openEdit(page, '工作助理')
  assert.equal(nameOf(tree).props.value, '工作助理', 'the form starts on the stored name')
  state.agents = state.agents.map((a) => (a.id === 'a1' ? { ...a, name: '渠道答完的名字' } : a))
  tree = await render(page)
  assert.equal(nameOf(tree).props.value, '渠道答完的名字', 'the form must reseed from the stored record')
  nameOf(tree).props.onChange({ target: { value: '我改了一半' } })
  tree = await render(page)
  assert.equal(nameOf(tree).props.value, '我改了一半')
  state.agents = state.agents.map((a) => (a.id === 'a1' ? { ...a, name: '又一次外部更新' } : a))
  tree = await render(page)
  assert.equal(nameOf(tree).props.value, '我改了一半', 'a dirty form must not be overwritten')
})

await check('the QR helper draws a run-length matrix (no data: URL) and survives StrictMode', () => {
  assert.ok(source.includes('QrView'), 'QrView is kept for pairing panels')
  assert.ok(source.includes("row[x] !== '1'") && source.includes('rects.push'), 'run-length drawing gone')
  assert.equal(/data:image\/svg/.test(source), false, 'no data: URL QR survives in the page')
  const pair = source.slice(source.indexOf('const FeishuPair'), source.indexOf('const FeishuPanel'))
  assert.ok(/React\.useEffect\(\(\) => \{\s*aliveRef\.current = true/.test(pair), 'FeishuPair must re-arm aliveRef in an effect')
})

await check('a stale QR never survives: the code clears the moment ITS account connects', async () => {
  const { page } = mountFresh()
  // Let the create FAIL so the panel stays mounted after the account connects
  // (otherwise the success screen would hide the QR no matter what the local
  // state did).
  state.createFails = true
  let tree = await openCreate(page)
  findByText(tree, '微信').props.onClick()
  tree = await render(page)
  findByText(tree, '连接微信').props.onClick()
  await sleep(10)
  tree = await render(page)
  assert.ok(qrOf(tree), 'the login QR is rendered while waiting for the scan')
  // The account the QR belongs to connects → the code goes away.
  state.connectedChannel = 'wechat'
  tree = await render(page)
  assert.ok(hasTextContaining(tree, '创建失败，没有创建任何东西。'), 'the create ran and failed, so the panel is still mounted')
  assert.equal(qrOf(tree), undefined, 'the QR must clear the moment ITS account reports connected')
  // A later disconnect must not resurrect the stale code.
  state.connectedChannel = ''
  tree = await render(page)
  assert.equal(qrOf(tree), undefined, 'an offline account must not bring the stale QR back')
  // The retry path still works afterwards.
  state.createFails = false
  findByText(tree, '重试').props.onClick()
  state.connectedChannel = 'wechat'
  tree = await render(page)
  assert.ok(hasTextContaining(tree, '智能体「微信 agent」已创建'), 'the create still succeeds after the QR cleared')
  const wechatSection = source.slice(source.indexOf('// ── channel: wechat ──'), source.indexOf('// ── channel: qq ──'))
  assert.ok(/const row = botOf\(status, cur\.botId\)/.test(wechatSection), 'the QR clears per RECORD (botOf by id)')
  assert.ok(/qrRef\.current = rec/.test(wechatSection), 'the QR remembers WHICH record it belongs to')
  assert.ok(/botId: String\(id \|\| ''\)/.test(wechatSection), 'the QR carries that record’s id')
  assert.equal(/callChannel\('wechat', 'logout'/.test(wechatSection), false, 'no channel-level logout may clear the QR')
})

await check('wechat: the panel renders ONLY this agent’s own bot — never a list, never another record', async () => {
  const { page } = mountFresh()
  // Two records sit on the channel: w1 is a1's, w2 belongs to another agent.
  state.bots.wechat = [
    { id: 'w2', accountId: 'wxid_beta', enabled: false, hasToken: true, state: 'connected' },
    { id: 'w1', accountId: 'wxid_alpha', enabled: true, hasToken: true, state: 'connected', connected: true },
  ]
  state.bindings = [
    ...state.bindings.filter((b) => b.agentId !== 'a1'),
    { agentId: 'a1', channel: 'wechat', botId: 'w1' },
    { agentId: 'a9', channel: 'wechat', botId: 'w2' },
  ]
  let tree = await openEdit(page, '工作助理')
  assert.ok(hasText(tree, 'wxid_alpha'), 'this agent’s own account renders')
  assert.equal(hasTextContaining(tree, 'wxid_beta'), false, 'another agent’s account must NEVER render')
  assert.equal(hasTextContaining(tree, '添加账号'), false, 'no account-pool entry')
  assert.equal(hasText(tree, '选用'), false, 'no 选用 affordance')
  assert.equal(hasTextContaining(tree, '未绑定'), false, 'no 未绑定 leftover affordance')
  assert.equal(hasTextContaining(tree, '可选用'), false, 'no 「可选用」 rebound hint')
  // ONE record = ONE control set, all of it addressed by id.
  const switches = walk(tree).filter((n) => n.type === 'input' && typeof n.props.onChange === 'function' && n.props['aria-label'] === '启用')
  assert.equal(switches.length, 1, 'exactly one enable switch (this agent’s own bot)')
  assert.equal(switches[0].props.checked, true, 'the switch reflects its own record')
  switches[0].props.onChange(false)
  await sleep(10)
  const toggles = channelCalls('wechat', 'botsSetEnabled')
  assert.equal(toggles.length, 1, 'toggling calls botsSetEnabled once')
  assert.deepEqual(toggles[0].args.args, { botId: 'w1', enabled: false }, 'and it targets THIS record')
  tree = await render(page)
  const recons = walk(tree).filter((n) => n.type === 'button' && textOf(n) === '重连')
  assert.equal(recons.length, 1, 'exactly one 重连')
  recons[0].props.onClick()
  await sleep(10)
  assert.deepEqual(
    channelCalls('wechat', 'botsReconnect').map((c) => c.args.args.botId),
    ['w1'],
    '重连 targets THIS record (no channel-level call)',
  )
  tree = await render(page)
  // The panel’s own 删除 = 断开渠道 (channelClear of THIS agent). The section
  // header offers the same action, so the LAST confirm is the panel’s.
  const clears = walk(tree).filter((n) => typeof n.props.onConfirm === 'function' && String(n.props.title).includes('移除这个渠道'))
  assert.equal(clears.length, 2, 'the section header + the panel both offer 断开渠道')
  clears[1].props.onConfirm()
  await sleep(10)
  assert.deepEqual(callsOf('channelClear').map((c) => c.args.agentId), ['a1'], 'the panel’s 删除 clears THIS agent’s channel')
})

await check('signal: only THIS agent’s own number renders, dmPolicy/allowlist stay behind 高级', async () => {
  const { page } = mountFresh()
  state.bots.signal = [
    { id: 's2', phone: '+8613800130002', hasToken: true, enabled: true, state: 'connected' },
    { id: 's1', phone: '+8613800130001', hasToken: true, enabled: true, state: 'connected', connected: true },
  ]
  state.bindings = [
    ...state.bindings.filter((b) => b.agentId !== 'a1'),
    { agentId: 'a1', channel: 'signal', botId: 's1' },
    { agentId: 'a9', channel: 'signal', botId: 's2' },
  ]
  const tree = await openEdit(page, '工作助理')
  assert.ok(hasTextContaining(tree, '+8613800130001'), 'its own number renders')
  assert.equal(hasTextContaining(tree, '+8613800130002'), false, 'another agent’s number must NEVER render')
  assert.equal(walk(tree).filter((n) => n.type === 'input' && n.props['aria-label'] === '启用').length, 1, 'one enable switch')
  assert.ok(hasTextContaining(tree, '已连接'), 'the state text of its own record renders')
  assert.equal(hasTextContaining(tree, '添加账号'), false, 'no pool entry')
  assert.equal(hasTextContaining(tree, '未绑定'), false, 'no 未绑定 leftover affordance')
  assert.ok(walk(tree).some((n) => n.props && n.props.header === '高级'), 'the 高级 layer exists')
  assert.ok(walk(tree).some((n) => n.type === 'select'), 'dmPolicy lives inside the folded 高级 layer')
  assert.ok(walk(tree).some((n) => n.type === 'textarea'), 'the allowlist box lives inside the folded 高级 layer')
})

await check('create flow: wechat pairs a NEW account only, then adopts the id the channel reports', async () => {
  const { page } = mountFresh()
  // A leftover record sits on the channel: the create panel must NOT offer it.
  state.bots.wechat = [{ id: 'w-free', accountId: 'wxid_free', enabled: true, hasToken: true, state: 'connected' }]
  let tree = await openCreate(page)
  findByText(tree, '微信').props.onClick()
  tree = await render(page)
  assert.equal(hasText(tree, 'wxid_free'), false, 'an existing record is NEVER offered in the create flow')
  assert.equal(hasText(tree, '选用'), false, 'no 选用 in the create flow')
  assert.equal(hasTextContaining(tree, '未绑定'), false, 'no 未绑定 label in the create flow')
  assert.ok(hasText(tree, '连接微信'), 'the single pair-a-new-account entry is there')
  assert.equal(channelCalls('wechat', 'botsAdd').length, 0, 'nothing is allocated before the user pairs')
  findByText(tree, '连接微信').props.onClick()
  await sleep(10)
  tree = await render(page)
  const add = channelCalls('wechat', 'botsAdd')
  assert.equal(add.length, 1, 'pairing allocates exactly ONE new draft record')
  assert.equal(add[0].args.args.bot.enabled, false, 'the draft starts disabled')
  assert.ok(qrOf(tree), 'the QR is rendered for that draft')
  assert.equal(callsOf('agentCreateWithChannel').length, 0, 'pairing alone creates nothing')
  state.connectedBot = 'wx-draft'
  tree = await render(page)
  const creates = callsOf('agentCreateWithChannel')
  assert.equal(creates.length, 1, 'a ready record creates the agent once')
  assert.deepEqual(creates[0].args, { channel: 'wechat', locale: 'zh', botId: 'wx-draft' }, 'the agent is bound to the record the scan produced')
})

await check('TRANSFER: a re-scan of an identity another agent owns adopts THAT record', async () => {
  const { page } = mountFresh()
  // a9 already owns w-owner; the create flow scans the SAME identity again.
  state.bots.wechat = [{ id: 'w-owner', accountId: 'wxid_shared', enabled: true, hasToken: true, state: 'connected', connected: true }]
  state.bindings = [...state.bindings, { agentId: 'a9', channel: 'wechat', botId: 'w-owner' }]
  let tree = await openCreate(page)
  findByText(tree, '微信').props.onClick()
  tree = await render(page)
  findByText(tree, '连接微信').props.onClick()
  await sleep(10)
  tree = await render(page)
  assert.equal(channelCalls('wechat', 'botsAdd').length, 1, 'a fresh draft was allocated')
  // The channel dedupes by identity: the draft is retired and the EXISTING
  // record is reported as the resolved pairing (adopted: true).
  state.bots.wechat = state.bots.wechat.filter((b) => b.id !== 'wx-draft')
  state.pairing.wechat = { status: 'confirmed', botId: 'w-owner', draftId: 'wx-draft', adopted: true }
  state.connectedBot = 'w-owner'
  tree = await render(page)
  const creates = callsOf('agentCreateWithChannel')
  assert.equal(creates.length, 1, 'the adopted pairing creates the agent')
  assert.equal(creates[0].args.botId, 'w-owner', 'and adopts the EXISTING record (the account transfers, no second record)')
})

await check('cancelling mid-create leaves NOTHING behind: the draft record the flow made is dropped', async () => {
  // ── wechat: the modal footer 取消 dismisses before anything is ready ──
  let { page } = mountFresh()
  let tree = await openCreate(page)
  findByText(tree, '微信').props.onClick()
  tree = await render(page)
  findByText(tree, '连接微信').props.onClick()
  await sleep(10)
  tree = await render(page)
  assert.ok(qrOf(tree), 'the QR is up')
  assert.ok(state.bots.wechat.some((b) => b.id === 'wx-draft'), 'the draft record exists while pairing')
  const footers = walk(tree).filter((n) => textOf(n) === '取消' && n.props && typeof n.props.onClick === 'function')
  footers[footers.length - 1].props.onClick() // the modal footer (the panel’s 取消 comes first)
  await sleep(20)
  tree = await render(page)
  assert.equal(hasTextContaining(tree, '连接微信'), false, 'the modal closed')
  assert.equal(callsOf('agentCreateWithChannel').length, 0, 'nothing was created')
  assert.equal(state.bots.wechat.filter((b) => b.id === 'wx-draft').length, 0, 'the draft record the flow made is GONE')
  assert.deepEqual(channelCalls('wechat', 'botsRemove').map((c) => c.args.args), [{ botId: 'wx-draft' }], 'exactly the draft record went away')

  // ── signal: the same, and the link itself is stopped (pairCancel) ──
  ;({ page } = mountFresh())
  tree = await openCreate(page)
  findByText(tree, 'Signal').props.onClick()
  tree = await render(page)
  findByText(tree, '生成二维码').props.onClick()
  await sleep(10)
  tree = await render(page)
  assert.ok(qrOf(tree), 'the link QR is up')
  assert.ok(state.bots.signal.some((b) => b.id === 'sg-draft'), 'the signal draft record exists while linking')
  const sigFooters = walk(tree).filter((n) => textOf(n) === '取消' && n.props && typeof n.props.onClick === 'function')
  sigFooters[sigFooters.length - 1].props.onClick()
  await sleep(20)
  tree = await render(page)
  assert.equal(callsOf('agentCreateWithChannel').length, 0, 'nothing was created (signal)')
  assert.equal(state.bots.signal.filter((b) => b.id === 'sg-draft').length, 0, 'the signal draft record is GONE')
  assert.deepEqual(channelCalls('signal', 'pairCancel').map((c) => c.args.args), [{ botId: 'sg-draft' }], 'the link was stopped')
  assert.deepEqual(channelCalls('signal', 'botsRemove').map((c) => c.args.args), [{ botId: 'sg-draft' }], 'and the draft record was dropped')
})

await check('create: a dismissal while the create is IN FLIGHT still clears the account when it fails', async () => {
  // The draft record is not “added by the call” — the modal allocated it first — so
  // the backend rollback cannot cover this window. Success must keep it (the new
  // agent owns it); failure must clear it (nobody does).
  let settle = null
  const hold = () => new Promise((res, rej) => { settle = { res, rej } })

  // ── failure: dismiss mid-create, then the call fails → no unowned account ──
  let { page } = mountFresh()
  state.createHold = { promise: hold() }
  let tree = await openCreate(page)
  findByText(tree, '微信').props.onClick()
  tree = await render(page)
  findByText(tree, '连接微信').props.onClick()
  await sleep(10)
  tree = await render(page)
  assert.ok(qrOf(tree), 'the QR is up')
  assert.ok(state.bots.wechat.some((b) => b.id === 'wx-draft'), 'the draft record exists while pairing')
  state.connectedBot = 'wx-draft'
  tree = await render(page)
  assert.equal(callsOf('agentCreateWithChannel').length, 1, 'the scan started the create')
  const footers = walk(tree).filter((n) => textOf(n) === '取消' && n.props && typeof n.props.onClick === 'function')
  footers[footers.length - 1].props.onClick()
  await sleep(20)
  tree = await render(page)
  assert.equal(hasTextContaining(tree, '连接微信'), false, 'the modal closed')
  assert.ok(
    state.bots.wechat.some((b) => b.id === 'wx-draft'),
    'closing alone must NOT drop an account the in-flight create may still claim',
  )
  settle.rej(new Error('模拟创建失败'))
  await sleep(30)
  assert.equal(callsOf('agentCreateWithChannel').length, 1, 'the create really did run (and failed)')
  assert.equal(
    state.bots.wechat.filter((b) => b.id === 'wx-draft').length,
    0,
    'a failed create left NO unowned account behind',
  )
  assert.deepEqual(
    channelCalls('wechat', 'botsRemove').map((c) => c.args.args),
    [{ botId: 'wx-draft' }],
    'exactly the draft record went away',
  )

  // ── success: same dismissal, but the call succeeds → the account must stay ──
  state.createHold = { promise: hold() }
  ;({ page } = mountFresh())
  tree = await openCreate(page)
  findByText(tree, '微信').props.onClick()
  tree = await render(page)
  findByText(tree, '连接微信').props.onClick()
  await sleep(10)
  state.connectedBot = 'wx-draft'
  tree = await render(page)
  assert.equal(callsOf('agentCreateWithChannel').length, 1, 'the create is in flight')
  const f2 = walk(tree).filter((n) => textOf(n) === '取消' && n.props && typeof n.props.onClick === 'function')
  f2[f2.length - 1].props.onClick()
  await sleep(20)
  settle.res({ agentId: 'a2', channel: 'wechat', botId: 'wx-draft', name: '微信 agent' })
  await sleep(30)
  assert.ok(
    state.bots.wechat.some((b) => b.id === 'wx-draft'),
    'a create that SUCCEEDED keeps the account (dropping it would strand the new agent)',
  )
  assert.equal(channelCalls('wechat', 'botsRemove').length, 0, 'nothing was removed on the success path')
  state.createHold = null
})

// ── PACK-LOCK: the copy follows a LIVE host locale ──────────────────────────
//
// The host mounts a plugin half ONCE and hands it a ctx. It used to pass
// `settings: { locale: getCurrentLocale() }` — a frozen string — so every
// render-time read of `settings.locale` kept the language in force at mount.
// The host now exposes a getter; a pack that reads the field WHILE RENDERING
// therefore follows a zh ⇄ en switch with no remount and no re-registration.
// These checks pin the pack side of that contract: one mount, one ctx, only the
// underlying locale changes.

/** A LIVE settings object shaped like the fixed host's: reading `.locale` at
 * render time returns the current value, not a snapshot. */
function liveLocale(initial) {
  let value = initial
  return { settings: { get locale() { return value } }, set: (v) => { value = v } }
}

/** Comments and string *contents* blanked (quotes and newlines kept), so brace
 * counting and token matching cannot be fooled by copy strings that carry
 * `{placeholders}` or by the `// ── channel: x ──` section markers. */
function blankCommentsAndStrings(src) {
  let out = ''
  let i = 0
  while (i < src.length) {
    const c = src[i]
    const n = src[i + 1]
    if (c === '/' && n === '*') {
      const e = src.indexOf('*/', i + 2)
      const end = e === -1 ? src.length : e + 2
      out += src.slice(i, end).replace(/[^\n]/g, ' ')
      i = end
      continue
    }
    if (c === '/' && n === '/') {
      const e = src.indexOf('\n', i)
      const end = e === -1 ? src.length : e
      out += ' '.repeat(end - i)
      i = end
      continue
    }
    if (c === '"' || c === "'" || c === '`') {
      let j = i + 1
      while (j < src.length && src[j] !== c) {
        if (src[j] === '\\') j++
        j++
      }
      const end = Math.min(j + 1, src.length)
      out += c + src.slice(i + 1, end).replace(/[^\n]/g, ' ')
      i = end
      continue
    }
    out += c
    i++
  }
  return out
}

/** Every `const/let/var` initialiser sitting DIRECTLY in the once-per-mount
 * wrapper body (brace depth 1, i.e. not inside a component) whose value derives
 * from the copy table / locale. Such a capture freezes that copy's language for
 * the life of the mount — exactly the bug a getter-shaped ctx cannot fix. */
function mountBodyLocaleCaptures(src) {
  const start = src.indexOf('return (ctx) => {')
  assert.ok(start !== -1, 'wrapper `return (ctx) => {` not found')
  const body = src.slice(start)
  const cleanLines = blankCommentsAndStrings(body).split('\n')
  const rawLines = body.split('\n')
  const hits = []
  let depth = 0
  for (let li = 0; li < cleanLines.length; li++) {
    const line = cleanLines[li]
    const isDecl = /^\s{2}(?:const|let|var)\s+[A-Za-z_$][\w$]*\s*=/.test(line)
    const derives = /(?:tk|uiLang|reasonText|labelSep|listSep)\s*\(|COPY\s*\.|settings\s*\.\s*locale/.test(line)
    const isFn = line.includes('=>')
    if (depth === 1 && isDecl && derives && !isFn) hits.push((rawLines[li] || '').trim())
    for (const ch of line) {
      if (ch === '{') depth++
      else if (ch === '}') depth--
    }
  }
  return hits
}

await check('nav item + page title follow a LIVE locale on the SAME mount, SAME ctx (no re-registration)', async () => {
  const live = liveLocale('zh')
  const { nav, page } = mountFresh(live.settings)
  const navProps = { mainView: 'chat', onMainViewChange: () => {}, collapsed: false }

  let navTree = await render(nav, navProps)
  assert.ok(hasText(navTree, '养龙虾'), `zh nav label missing: ${textOf(navTree)}`)
  let pageTree = await render(page)
  assert.ok(hasText(pageTree, '养龙虾'), 'zh page title missing')

  // Flip the SOURCE of the getter — the ctx object and the registered component
  // are the very same ones (no new Function, no second register call).
  live.set('en')
  navTree = await render(nav, navProps)
  assert.ok(hasText(navTree, 'Agents'), `en nav label missing after the flip: ${textOf(navTree)}`)
  assert.equal(hasText(navTree, '养龙虾'), false, 'the zh nav label must be gone')
  pageTree = await render(page)
  assert.ok(hasText(pageTree, 'Agents'), 'en page title missing after the flip')
  assert.equal(hasText(pageTree, '养龙虾'), false, 'the zh page title must be gone')

  // …and back: the getter is not a one-way read either.
  live.set('zh')
  navTree = await render(nav, navProps)
  assert.ok(hasText(navTree, '养龙虾'), 'zh must come back')
  pageTree = await render(page)
  assert.ok(hasText(pageTree, '养龙虾'), 'zh page title must come back')
})

await check('HOST-BUG SHAPE: a frozen settings.locale still reads 养龙虾 on the second render', async () => {
  // This ctx is the PRE-FIX host (`settings: { locale: getCurrentLocale() }`): a
  // string captured at mount. The pack is not at fault — it reads the field at
  // render time — but a frozen string can never change, so a language switch
  // cannot reach it. The fix lives in the host (a getter), never here.
  const { nav, page } = mountFresh('zh')
  const navProps = { mainView: 'chat', onMainViewChange: () => {}, collapsed: false }
  let tree = await render(nav, navProps)
  assert.ok(hasText(tree, '养龙虾'), 'first render')
  tree = await render(nav, navProps) // nothing can have changed: no mutable source
  assert.equal(hasText(tree, 'Agents'), false, 'a frozen locale cannot follow a switch')
  assert.ok(hasText(tree, '养龙虾'), 'the frozen label stays')
  const pageTree = await render(page)
  assert.ok(hasText(pageTree, '养龙虾'), 'the frozen page title stays')
  assert.equal(hasText(pageTree, 'Agents'), false, 'the frozen page title cannot follow')
})

await check('the pack computes copy at render time: no memo, no state seed, no mount-body capture', () => {
  // No memoisation (a useMemo with a non-locale dep array would freeze the copy).
  assert.equal(/React\.useMemo\s*\(/.test(code), false, 'useMemo would freeze locale-derived copy')

  // No state seeded from the copy table / locale: a state initializer runs once.
  const stateCalls = code.match(/React\.useState\s*\((?:[^()]|\([^()]*\))*\)/g) || []
  assert.ok(stateCalls.length > 10, `the useState scan found only ${stateCalls.length} calls`)
  for (const call of stateCalls) {
    assert.equal(
      /(?:tk|uiLang|reasonText|labelSep|listSep)\s*\(|COPY\s*\.|settings\s*\.\s*locale/.test(call),
      false,
      `a useState initializer derives locale copy: ${call}`,
    )
  }

  // No locale-derived value hoisted into the once-per-mount wrapper body.
  assert.deepEqual(mountBodyLocaleCaptures(source), [], 'locale-derived copy captured at mount time')

  // Non-vacuous: the scanner must catch a planted capture…
  assert.deepEqual(
    mountBodyLocaleCaptures("return (ctx) => {\n  const frozen = tk('nav.title')\n  return frozen\n}"),
    ["const frozen = tk('nav.title')"],
    'the scanner must catch a planted mount-time capture',
  )
  // …and must NOT flag the helper definitions that recompute on every call.
  assert.deepEqual(
    mountBodyLocaleCaptures('return (ctx) => {\n  const uiLang = () => (settings.locale)\n  return uiLang\n}'),
    [],
    'the scanner must not flag a function definition',
  )

  // Nothing locale-derived cached at module scope either (the source before the
  // wrapper). Only declarations that derive from the copy table / locale are
  // flagged — a future module-scope constant of some other kind (an icon, a
  // channel list) is not a freeze and must not red this.
  const prefix = blankCommentsAndStrings(source.slice(0, source.indexOf('return (ctx) => {')))
  const prefixCaptures = prefix
    .split('\n')
    .filter(
      (line) =>
        /^\s*(?:const|let|var)\s/.test(line) &&
        /(?:tk|uiLang|reasonText|labelSep|listSep)\s*\(|COPY\s*\.|settings\s*\.\s*locale/.test(line),
    )
  assert.deepEqual(prefixCaptures, [], 'a module-scope declaration holds locale copy')
})

// The sidebar label's SOURCE is the host locale overlay (locales.json →
// `plugin.<slug>.<key>`), with the inline table only as the fallback: `uiLang()`
// collapses every non-zh locale to English, so without the overlay ja/ko/ru/… read
// English next to localised neighbours. The host returns the key verbatim when
// nothing is registered, which is the fallback signal.
await check('nav label reads the host locale overlay, inline table is the fallback', async () => {
  const mountWith = async (locale, overlay) => {
    hookState.namespaces = new Map()
    hookState.effects = []
    const registered = []
    const { ctx } = makeCtx(registered, locale)
    ctx.t = (k) => (Object.prototype.hasOwnProperty.call(overlay, k) ? overlay[k] : k)
    new Function('React', 'antd', source)(React, antd)(ctx)
    const nav = registered.find((r) => r.meta.name === 'shell.nav.item')
    if (!nav) throw new Error('no shell.nav.item seat')
    return render(nav.comp, { mainView: 'chat', onMainViewChange: () => {}, collapsed: false })
  }
  const overlayTree = await mountWith('ja', { 'plugin.agents.nav.title': 'エージェント' })
  assert.ok(hasText(overlayTree, 'エージェント'), `overlay label missing: ${textOf(overlayTree)}`)
  assert.equal(hasText(overlayTree, 'Agents'), false, 'the inline English label must not win over the overlay')

  // Key echoed back → no overlay registered → inline table (en for a non-zh locale).
  const fallbackTree = await mountWith('ja', {})
  assert.ok(hasText(fallbackTree, 'Agents'), `fallback label missing: ${textOf(fallbackTree)}`)

  // locales.json must carry nav.title for every shipped UI locale, same key set.
  const locales = JSON.parse(readFileSync(join(packRoot, 'locales.json'), 'utf8'))
  const shipped = ['zh', 'en', 'ja', 'ko', 'ru', 'vi', 'ar', 'es', 'zh-hant']
  assert.deepEqual(Object.keys(locales).sort(), [...shipped].sort(), 'locales.json locale set')
  for (const l of shipped) {
    const v = locales[l] && locales[l]['nav.title']
    assert.equal(typeof v === 'string' && v.length > 0, true, `${l} nav.title missing`)
  }
  assert.equal(locales.en['nav.title'], 'Agents', 'en nav.title')

  // QA-1101 B5 acceptance, BEHAVIOURALLY: mount the real nav seat with the real
  // zh table registered as the host overlay (exactly what the host does with
  // locales.json) and read the rendered label — “zh UI shows 代理 in the
  // sidebar”. The real-device sidebar read is still the parent's job.
  const zhOverlay = {}
  for (const [k, v] of Object.entries(locales.zh)) zhOverlay[`plugin.agents.${k}`] = v
  const zhNav = await mountWith('zh', zhOverlay)
  assert.ok(hasText(zhNav, '代理'), `zh sidebar reads 代理: got ${JSON.stringify(textOf(zhNav).slice(0, 120))}`)
  assert.equal(hasText(zhNav, '养龙虾'), false, 'the old 养龙虾 nav label is gone from the zh sidebar')

  // The pinned value (the same key, asserted literally so a future rename is loud).
  assert.equal(locales.zh['nav.title'], '代理', 'zh nav.title')
  assert.equal(locales['zh-hant']['nav.title'], '代理', 'zh-hant nav.title matches zh')
})

await check('page chrome reads the host locale overlay, inline table is the fallback', async () => {
  const mountWith = async (locale, overlay) => {
    hookState.namespaces = new Map()
    hookState.effects = []
    const registered = []
    const { ctx } = makeCtx(registered, locale)
    ctx.t = (k) => (Object.prototype.hasOwnProperty.call(overlay, k) ? overlay[k] : k)
    new Function('React', 'antd', source)(React, antd)(ctx)
    const page = registered.find((r) => r.meta.name === 'shell.main.plugin')
    if (!page) throw new Error('no shell.main.plugin seat')
    return render(page.comp, { mainView: 'plugin', onMainViewChange: () => {}, pluginPageId: 'agents' })
  }
  const overlayTree = await mountWith('ja', { 'plugin.agents.list.add': 'エージェントを作成' })
  assert.ok(hasText(overlayTree, 'エージェントを作成'), `overlay copy missing: ${textOf(overlayTree)}`)
  assert.equal(hasText(overlayTree, 'Create agent'), false, 'inline English copy must not win over overlay')
  const fallbackTree = await mountWith('ja', {})
  assert.ok(hasText(fallbackTree, 'Create agent'), `fallback copy missing: ${textOf(fallbackTree)}`)
})

await check('locales.json chrome keys exist for every shipped UI locale', async () => {
  const locales = JSON.parse(readFileSync(join(packRoot, 'locales.json'), 'utf8'))
  const navLocales = Object.keys(locales).filter((locale) => locales[locale] && locales[locale]['nav.title']).sort()
  assert.deepEqual(navLocales, ['ar', 'en', 'es', 'ja', 'ko', 'ru', 'vi', 'zh', 'zh-hant'])
  const keys = ['page.title', 'page.subtitle', 'list.heading', 'list.add', 'list.none', 'list.full']
  for (const locale of navLocales) {
    for (const key of keys) {
      const value = locales[locale][key]
      assert.equal(typeof value === 'string' && value.trim().length > 0, true, `${locale} ${key} missing`)
      assert.equal(value.startsWith('plugin.agents.'), false, `${locale} ${key} is raw key`)
    }
  }
})

// ── #199: a code-bearing channel rejection renders LOCALIZED copy ────────────
//
// The six telegram `bots.js` validations used to throw a hard-coded Chinese
// sentence, and the page rendered `err.message` verbatim — so an ENGLISH UI
// showed Chinese. The pack now marks the message with its code and the page
// resolves `channel.err.<CODE>` from the locale table. These checks drive a real
// rejection through the real telegram panel handler and assert the rendered
// line, then prove the fallback (unknown / uncoded) still shows the backend's
// own words.

const ZH_TOKEN_COPY = '机器人令牌格式不对，应该像 123456789:AA… （在 @BotFather 里复制）'
const EN_TOKEN_COPY =
  'That bot token is not the right shape — it should look like 123456789:AA… (copy it from @BotFather)'

/** One render pass, effects NOT drained: the page's own refresh effect clears
 *  `error` on success, so the rejected state must be read before that runs. */
function snapshot(comp) {
  hookState.key = 'root'
  hookState.counts = new Map()
  hookState.cursor = 0
  hookState.effects = []
  return comp({})
}

/** Opens 「创建智能体」, picks the channel, types a token and clicks its 保存. */
async function rejectToken(locale, rejection) {
  const { page } = mountFresh(locale)
  state.channelRejects = { 'telegram.botsAdd': rejection }
  let tree = await render(page)
  const add = findByText(tree, locale === 'en' ? 'Create agent' : '创建智能体')
  assert.ok(add, `the create entry point must render (${locale})`)
  add.props.onClick()
  tree = await render(page)
  findByText(tree, 'Telegram').props.onClick()
  tree = await render(page)
  const input = findInput(tree, (p) => String(p.placeholder || '').startsWith('123456789:AA'))
  assert.ok(input, `the token field must render (${locale})`)
  input.props.onChange({ target: { value: 'nope' } })
  const after = await render(page)
  const field = findInput(after, (p) => String(p.placeholder || '').startsWith('123456789:AA'))
  const nodes = walk(after)
  const at = nodes.indexOf(field)
  const save = nodes.find(
    (n, i) => i > at && n.type === 'button' && textOf(n) === (locale === 'en' ? 'Save' : '保存'),
  )
  assert.ok(save, `no 保存/Save button after the token field (${locale})`)
  save.props.onClick()
  await sleep(30)
  assert.ok(
    channelCalls('telegram', 'botsAdd').length >= 1,
    `the token save must reach the channel (${JSON.stringify(calls.map((c) => c.method))})`,
  )
  return textOf(snapshot(page))
}

await check('#199: an E_BOT_TOKEN rejection shows the ENGLISH sentence in an en UI', async () => {
  const out = await rejectToken('en', {
    message: `[E_BOT_TOKEN] ${ZH_TOKEN_COPY}`,
    code: 'E_BOT_TOKEN',
  })
  assert.ok(out.includes(EN_TOKEN_COPY), `the en sentence must render: ${JSON.stringify(out.slice(0, 400))}`)
  assert.equal(out.includes(ZH_TOKEN_COPY), false, 'the backend Chinese sentence must NOT surface in the en UI')
  assert.equal(out.includes('[E_BOT_TOKEN]'), false, 'the raw code marker must never surface')
})

await check('#199: the same E_BOT_TOKEN rejection shows the CHINESE sentence in a zh UI', async () => {
  const out = await rejectToken('zh', {
    message: `[E_BOT_TOKEN] ${ZH_TOKEN_COPY}`,
    code: 'E_BOT_TOKEN',
  })
  assert.ok(out.includes(ZH_TOKEN_COPY), `the zh sentence must render: ${JSON.stringify(out.slice(0, 400))}`)
  assert.equal(out.includes(EN_TOKEN_COPY), false, 'the en sentence must not render in a zh UI')
})

await check('#199: an UNKNOWN code keeps the backend message verbatim (never blank, never a raw key)', async () => {
  const out = await rejectToken('en', {
    message: '[E_BOT_FUTURE] 这是一个未来才有的错误',
    code: 'E_BOT_FUTURE',
  })
  assert.ok(out.includes('这是一个未来才有的错误'), `the backend message must survive: ${JSON.stringify(out.slice(0, 400))}`)
  assert.equal(out.includes('channel.err.E_BOT_FUTURE'), false, 'a raw copy key leaked')
  assert.equal(out.includes('[E_BOT_FUTURE]'), false, 'the marker must be stripped even on the fallback')
})

await check('#199: a code carried ONLY on err.code still localizes; a bare message stays verbatim', () => {
  // The marker is the transport (PORT A forwards `message` only), but the Error
  // object may also carry `code` — a caller that hands the Error straight to
  // errText must get the same copy. And a message with neither is untouched.
  const { page } = mountFresh('en')
  assert.ok(page, 'mount')
  const block = source.slice(source.indexOf('const ERR_CODE_RE'), source.indexOf('const fmtBytes'))
  assert.ok(/err && typeof err\.code === 'string'/.test(block), 'errText must also honour err.code')
  assert.ok(/return hit\.rest \|\| msg/.test(block), 'an unknown code falls back to the backend message')
  assert.ok(/const key = 'channel\.err\.' \+ hit\.code/.test(source), 'errText must compose the key from the CODE')
})

await check('#199: every produced code has copy in both inline tables AND every locales.json locale', () => {
  // bots.js throws exactly these codes; the parity gate sweeps the whole file,
  // this pins the two inline tables the UI falls back to when no overlay is
  // registered (the host returns the key verbatim in that case).
  const zhBlock = source.slice(source.indexOf('    zh: {'), source.indexOf('    en: {'))
  const enEnd = source.indexOf('\n  }', source.indexOf('    en: {'))
  const enBlock = source.slice(source.indexOf('    en: {'), enEnd)
  const locales = JSON.parse(readFileSync(join(packRoot, 'locales.json'), 'utf8'))
  for (const code of ['E_BOT_LABEL', 'E_BOT_TOKEN', 'E_BOT_TOKEN_DUPLICATE', 'E_BOT_NOT_FOUND']) {
    assert.ok(zhBlock.includes(`'channel.err.${code}'`), `zh copy missing channel.err.${code}`)
    assert.ok(enBlock.includes(`'channel.err.${code}'`), `en copy missing channel.err.${code}`)
    for (const loc of Object.keys(locales)) {
      const v = locales[loc][`channel.err.${code}`]
      assert.equal(typeof v === 'string' && v.trim().length > 0, true, `${loc} locales.json missing channel.err.${code}`)
    }
  }
  // The backend's own code list must match: a new `fail(..., 'E_X')` without copy
  // would otherwise ship the fallback (Chinese) into the English UI.
  const botsSrc = readFileSync(join(packRoot, 'channels', 'telegram', 'bots.js'), 'utf8')
  const produced = new Set([...botsSrc.matchAll(/fail\([^\n]*?'(E_[A-Z_]+)'/g)].map((m) => m[1]))
  assert.deepEqual([...produced].sort(), ['E_BOT_LABEL', 'E_BOT_TOKEN', 'E_BOT_TOKEN_DUPLICATE', 'E_BOT_NOT_FOUND'].sort(),
    `bots.js throws an uncovered code: ${[...produced].join(', ')}`)
})

console.log(`\nui.selfcheck: ${pass} passed, ${fail} failed`)
process.exit(fail === 0 ? 0 : 1)
