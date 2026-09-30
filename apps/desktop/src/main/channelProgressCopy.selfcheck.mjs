#!/usr/bin/env node
// channelProgressCopy.selfcheck — the 「过程消息」 (replyProgress) contract,
// now AGENT-level.
//
// The five channel packs each carried their own replyProgress option (four copy
// slots + three defaults per pack). The agent-bot pack moved it onto the AGENT
// record: one setting per agent, shared by every channel the agent owns. The
// user-facing contract is unchanged:
//
//   label    过程消息 / Progress messages
//   off      只发最终回复 / Final reply only
//   chat     只发进度 / Progress only
//   verbose  详细（每步） / Verbose (every step)      ← the default everywhere
//   hint     工具在跑时是否在聊天里显示进度；「详细」连中间叙述和每个工具都会发。
//   hint     Whether tool progress shows up in the chat; “verbose” also sends narration and every tool.
//
// What is asserted:
//   (a) agents.js declares the three levels with 'verbose' as the fallback;
//   (b) the pack UI carries the four canonical strings + the hint, zh and en;
//   (c) every fallback in the pack (store default, backend routing, UI seed) is
//     'verbose' and no per-channel/per-bot replyProgress survives anywhere;
//   (d) the four old channel packs (with their replyProgress options) are gone.
//
// Fully offline: reads pack sources; nothing evaluates, nothing connects.
//
// Run: node apps/desktop/src/main/channelProgressCopy.selfcheck.mjs
// Mutation testing seam: FATIAO_AGENT_BOT_DIR points the scan at a /tmp copy.

import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const PACKS_DIR = resolve(HERE, '..', '..', 'resources', 'plugins')
const PACK = process.env.FATIAO_AGENT_BOT_DIR || join(PACKS_DIR, 'agent-bot')

const CANON = {
  zh: { label: '过程消息', off: '只发最终回复', chat: '只发进度', verbose: '详细（每步）' },
  en: { label: 'Progress messages', off: 'Final reply only', chat: 'Progress only', verbose: 'Verbose (every step)' },
}
const HINT_ZH = '工具在跑时是否在聊天里显示进度；「详细」连中间叙述和每个工具都会发。'
const HINT_EN = 'Whether tool progress shows in the chat; “verbose” also sends narration and every tool.'

let failed = 0
function check(label, fn) {
  try {
    fn()
    console.log('ok -', label)
  } catch (e) {
    failed++
    console.error('FAIL -', label, ':', e && e.message ? e.message : e)
  }
}

const read = (rel) => readFileSync(join(PACK, rel), 'utf8')
const squash = (s) => s.replace(/\s+/g, ' ')
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/** Every .js file in the pack, channel dirs included (selfchecks excluded). */
function packJs(rel = '') {
  const out = []
  const dir = join(PACK, rel)
  for (const name of readdirSync(dir)) {
    const abs = join(dir, name)
    if (name === 'node_modules' || name === 'data') continue
    if (existsSync(abs) && !name.endsWith('.js')) continue
    if (name.endsWith('.js')) out.push([join(rel, name), readFileSync(abs, 'utf8')])
  }
  return out
}

const CHANNEL_DIR = join(PACK, 'channels')
const channelJs = () => {
  const out = []
  for (const channel of readdirSync(CHANNEL_DIR, { withFileTypes: true })) {
    if (!channel.isDirectory()) continue
    for (const [rel, src] of packJs(join('channels', channel.name))) out.push([rel, src])
  }
  return out
}

// ── (a) the store owns the default ──────────────────────────────────────────

check('agents.js declares off/chat/verbose with verbose as the fallback', () => {
  const src = read('agents.js')
  if (!/export const PROGRESS_LEVELS = \['off', 'chat', 'verbose'\]/.test(src)) throw new Error('PROGRESS_LEVELS changed')
  if (!/export const DEFAULT_PROGRESS = 'verbose'/.test(src)) throw new Error('DEFAULT_PROGRESS is not verbose')
  if (!/PROGRESS_LEVELS\.includes\(str\(r\.replyProgress\)\) \? str\(r\.replyProgress\) : DEFAULT_PROGRESS/.test(squash(src))) {
    throw new Error('normalizeAgent does not fall back to DEFAULT_PROGRESS')
  }
})

// ── (b) canonical copy in the single UI ─────────────────────────────────────

check('ui/client.js carries the four canonical strings + the hint (zh/en)', () => {
  const src = read('ui/client.js')
  const start = src.indexOf('const COPY = {')
  const end = src.indexOf('const copy = (')
  if (start < 0 || end < 0) throw new Error('COPY table not found')
  const table = src.slice(start, end)
  const zhStart = table.search(/\n\s+zh:\s*\{/)
  const enStart = table.search(/\n\s+en:\s*\{/)
  if (zhStart < 0 || enStart <= zhStart) throw new Error('COPY table has no zh/en halves')
  const slices = { zh: table.slice(zhStart, enStart), en: table.slice(enStart) }
  for (const lang of ['zh', 'en']) {
    for (const [key, expected] of [
      ['basic.progress', CANON[lang].label],
      ['basic.progress.off', CANON[lang].off],
      ['basic.progress.chat', CANON[lang].chat],
      ['basic.progress.verbose', CANON[lang].verbose],
    ]) {
      const m = slices[lang].match(new RegExp(`'${esc(key)}'\\s*:\\s*'((?:[^'\\\\]|\\\\.)*)'`))
      if (!m) throw new Error(`${lang}: copy key '${key}' not found`)
      if (m[1] !== expected) throw new Error(`${lang} ${key}: '${m[1]}' !== '${expected}'`)
    }
  }
  const zhHint = slices.zh.match(/'basic\.progressHint'\s*:\s*'((?:[^'\\]|\\.)*)'/)
  const enHint = slices.en.match(/'basic\.progressHint'\s*:\s*'((?:[^'\\]|\\.)*)'/)
  if (!zhHint || zhHint[1] !== HINT_ZH) throw new Error(`zh hint drift → '${zhHint && zhHint[1]}'`)
  if (!enHint || enHint[1] !== HINT_EN) throw new Error(`en hint drift → '${enHint && enHint[1]}'`)
})

// ── (c) every fallback is verbose; no per-channel copy survives ─────────────

check('backend + UI fallbacks are verbose', () => {
  const registry = squash(read('channels/registry.js'))
  if (!registry.includes("progressLevelFor: (agent) => (agent && str(agent.replyProgress)) || 'verbose'")) {
    throw new Error('channels/registry.js progressLevelFor fallback is not verbose')
  }
  const ui = squash(read('ui/client.js'))
  if (!ui.includes("replyProgress: agent.replyProgress || 'verbose'")) throw new Error('the UI seed fallback is not verbose')
  // v6: the control is an antd Select ({ value } per option), not a Radio.Group.
  for (const level of ['off', 'chat', 'verbose']) {
    if (!new RegExp(`Select\\.Option, \\{ value: '${level}' \\}`).test(ui)) {
      throw new Error(`the UI no longer offers the '${level}' level`)
    }
  }
  if (!/Select,\s*\{ value: form\.replyProgress/.test(ui)) throw new Error('the progress control is not bound to the agent value')
})

check('no 过程消息 setting survives inside the channel adapters', () => {
  // Reading the AGENT's level in hooks (`hookCtx.agent.replyProgress`) is the
  // contract; anything else (a channel config/status field) is a per-channel
  // setting that must not come back.
  const offenders = []
  for (const [file, src] of channelJs()) {
    const withoutHookReads = src
      .split('\n')
      .filter((line) => !/hookCtx/.test(line) && !line.trim().startsWith('//'))
      .join('\n')
    if (/replyProgress/.test(withoutHookReads)) offenders.push(file)
  }
  if (offenders.length > 0) throw new Error(`per-channel replyProgress survives in: ${offenders.join(', ')}`)
  const stale = ["replyProgress: 'chat'", "replyProgress) || 'chat'", "? 'verbose' : 'chat'", ": 'verbose' : 'chat'"]
  for (const [file, src] of [...packJs(), ...channelJs()]) {
    const squashed = squash(src)
    for (const needle of stale) if (squashed.includes(needle)) throw new Error(`${file}: stale 'chat' fallback (${needle})`)
  }
})

// ── (d) the old per-pack options are gone ───────────────────────────────────

check('the five old channel packs are gone', () => {
  for (const slug of ['wechat-channel', 'telegram-channel', 'qq-channel', 'feishu-channel', 'signal-channel']) {
    if (existsSync(join(PACKS_DIR, slug))) throw new Error(`${slug} still exists`)
  }
})

console.log(`\nchannelProgressCopy: ${failed === 0 ? 'all passed' : `${failed} failed`}`)
process.exit(failed === 0 ? 0 : 1)
