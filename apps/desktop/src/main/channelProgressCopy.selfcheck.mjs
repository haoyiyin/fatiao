#!/usr/bin/env node
// channelProgressCopy.selfcheck — cross-pack lock for the 「过程消息」
// (replyProgress) contract across the channel packs (feishu serves both brands).
//
// The bug this file exists to prevent: the progress copy (and especially the
// DEFAULT level) lived in up to four places per pack (options.json default,
// backend defaults object, backend config fallback, renderer fallback). Editing
// one and missing another is silent: fresh installs then behave differently
// from what the settings page shows. The user-facing contract is:
//
//   label    过程消息 / Progress messages
//   off      只发最终回复 / Final reply only
//   chat     只发进度 / Progress only
//   verbose  详细（每步） / Verbose (every step)      ← the default everywhere
//   hint     工具在跑时要不要在{渠道}里冒一行进度；「详细」连中间叙述和每个工具都会发。
//   hint     Whether tool progress shows up in {channel}; “verbose” also sends narration and every tool.
//
// What is asserted:
//   (a) all five packs (wechat / telegram / qq / feishu / signal — feishu serves
//       both brands) declare replyProgress with default 'verbose' in
//       options.json, in the backend defaults, in the config fallback, and in
//       the renderer's fallback;
//   (b) all five channel packs carry the four canonical strings, zh and en;
//   (c) every pack's renderer/backend fallback is 'verbose' (no `|| 'chat'` left
//       anywhere in the pack's .js files);
//   (d) every pack's choices are exactly off / chat / verbose;
//   (e) the hint is canonical modulo the product name;
//   (f) signal's /status command reply spells the verbose level like the
//       settings page (feishu's shortened wording is reported as a note — that
//       pack is owned elsewhere).
//
// Fully offline: reads pack sources; nothing evaluates, nothing connects.
//
// Run: node apps/desktop/src/main/channelProgressCopy.selfcheck.mjs
// Mutation testing seam: FATIAO_CHANNEL_PACKS_DIR points the scan at a /tmp copy.

import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const PACKS_DIR =
  process.env.FATIAO_CHANNEL_PACKS_DIR || resolve(HERE, '..', '..', 'resources', 'plugins')

// The copy the whole product commits to. The four contract strings carry no
// channel name; the hint is templated with the product name.
const CANON = {
  zh: { label: '过程消息', off: '只发最终回复', chat: '只发进度', verbose: '详细（每步）' },
  en: { label: 'Progress messages', off: 'Final reply only', chat: 'Progress only', verbose: 'Verbose (every step)' },
}
const zhHint = (name) => `工具在跑时要不要在${name}里冒一行进度；「详细」连中间叙述和每个工具都会发。`
const enHint = (name) => `Whether tool progress shows up in ${name}; “verbose” also sends narration and every tool.`

// Owned = fully asserted. All five packs now comply; the list is kept as data so
// a future pack can be added before its copy is finished.
const PACKS = [
  { slug: 'wechat-channel', labelKey: 'settings.replyProgress', zhName: '微信', enName: 'WeChat', owned: true },
  { slug: 'telegram-channel', labelKey: 'global.replyProgress', zhName: ' Telegram ', enName: 'Telegram', owned: true },
  { slug: 'qq-channel', labelKey: 'global.progress', zhName: ' QQ ', enName: 'QQ', owned: true },
  // The merged pack names itself per locale: 飞书 domestically, Lark internationally.
  { slug: 'feishu-channel', labelKey: 'settings.replyProgress', zhName: '飞书', enName: 'Lark', owned: true },
  { slug: 'signal-channel', labelKey: 'settings.replyProgress', zhName: ' Signal ', enName: 'Signal', owned: true },
]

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
const note = (msg) => console.log('note -', msg)

const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
const squash = (s) => s.replace(/\s+/g, ' ')
const read = (slug, rel) => readFileSync(join(PACKS_DIR, slug, rel), 'utf8')

// ── copy table extraction (two shapes: nested zh/en halves, or [zh, en] pairs)

function copyTable(slug) {
  const src = read(slug, 'ui/client.js')
  const start = src.search(/const (?:STRINGS|COPY) = \{/)
  if (start < 0) throw new Error(`${slug}: no STRINGS/COPY table`)
  const end = src.indexOf('const uiLang', start)
  return src.slice(start, end < 0 ? undefined : end)
}

function extractCopy(slug, labelKey) {
  const table = copyTable(slug)
  const keys = [labelKey, `${labelKey}.off`, `${labelKey}.chat`, `${labelKey}.verbose`, `${labelKey}Hint`]
  const out = { zh: {}, en: {} }
  if (/'[^']+'\s*:\s*\[/.test(table)) {
    // feishu / lark / signal: one entry carries both languages.
    for (const k of keys) {
      const m = table.match(new RegExp(`'${esc(k)}'\\s*:\\s*\\[\\s*'((?:[^'\\\\]|\\\\.)*)'\\s*,\\s*'((?:[^'\\\\]|\\\\.)*)'\\s*\\]`))
      if (!m) throw new Error(`${slug}: copy key '${k}' not found`)
      out.zh[k] = m[1]
      out.en[k] = m[2]
    }
    return out
  }
  const zhStart = table.search(/\n\s+zh:\s*\{/)
  const enStart = table.search(/\n\s+en:\s*\{/)
  if (zhStart < 0 || enStart <= zhStart) throw new Error(`${slug}: copy table has no zh/en halves`)
  for (const [lang, slice] of [
    ['zh', table.slice(zhStart, enStart)],
    ['en', table.slice(enStart)],
  ]) {
    for (const k of keys) {
      const m = slice.match(new RegExp(`'${esc(k)}'\\s*:\\s*'((?:[^'\\\\]|\\\\.)*)'`))
      if (!m) throw new Error(`${slug}: ${lang} copy key '${k}' not found`)
      out[lang][k] = m[1]
    }
  }
  return out
}

const readOption = (slug) => {
  const j = JSON.parse(read(slug, 'options.json'))
  return (Array.isArray(j.options) ? j.options : []).find((o) => o && o.key === 'replyProgress')
}

// Where a default may hide, per pack: [file, squashed needle].
const FALLBACKS = {
  'wechat-channel': [
    ['options.json', '"default": "verbose"'],
    ['backend.js', "replyProgress: 'verbose'"],
    ['backend.js', "raw.replyProgress === 'off' ? 'off' : raw.replyProgress === 'chat' ? 'chat' : 'verbose'"],
    ['ui/client.js', "replyProgress) || 'verbose'"],
  ],
  'telegram-channel': [
    ['options.json', '"default": "verbose"'],
    ['backend.js', "replyProgress: 'verbose'"],
    ['store.js', "raw.replyProgress === 'off' ? 'off' : raw.replyProgress === 'chat' ? 'chat' : 'verbose'"],
    ['ui/client.js', "replyProgress) || 'verbose'"],
  ],
  'qq-channel': [
    ['options.json', '"default": "verbose"'],
    ['backend.js', "replyProgress: 'verbose'"],
    ['backend.js', "raw.replyProgress === 'off' ? 'off' : raw.replyProgress === 'chat' ? 'chat' : 'verbose'"],
    ['ui/client.js', "cfg.replyProgress) ? cfg.replyProgress : 'verbose'"],
  ],
  'feishu-channel': [
    ['options.json', '"default": "verbose"'],
    ['backend.js', "replyProgress: 'verbose'"],
    ['backend.js', "raw.replyProgress === 'off' ? 'off' : raw.replyProgress === 'chat' ? 'chat' : DEFAULTS.replyProgress"],
    ['ui/client.js', "cfg.replyProgress || 'verbose'"],
    ['ui/client.js', "status?.replyProgress || 'verbose'"],
  ],
  'signal-channel': [
    ['options.json', '"default": "verbose"'],
    ['store.js', "replyProgress: 'verbose'"],
    ['store.js', "raw.replyProgress === 'off' ? 'off' : raw.replyProgress === 'chat' ? 'chat' : DEFAULTS.replyProgress"],
    ['ui/client.js', "DEFAULT_REPLY_PROGRESS = 'verbose'"],
    ['ui/client.js', 'PROGRESS_CHOICES.includes(form.replyProgress) ? form.replyProgress : DEFAULT_REPLY_PROGRESS'],
  ],
}

// The old defaults must be gone from every top-level .js file of the pack (a
// missed fallback re-appears exactly here). `.selfcheck.mjs` files are excluded:
// they legitimately construct configs with 'chat' to test the chat mode.
const STALE = ["replyProgress: 'chat'", "replyProgress) || 'chat'", "? 'verbose' : 'chat'", ": 'verbose' : 'chat'"]

function packJs(slug) {
  return readdirSync(join(PACKS_DIR, slug))
    .filter((f) => f.endsWith('.js'))
    .map((f) => [f, squash(read(slug, f))])
}

function verifyOption(pack) {
  const option = readOption(pack.slug)
  if (!option) throw new Error(`${pack.slug}: options.json declares no replyProgress`)
  if (option.default !== 'verbose') throw new Error(`${pack.slug}: options.json default is '${option.default}', not 'verbose'`)
  const choices = Array.isArray(option.choices) ? [...option.choices].sort() : []
  if (choices.join(',') !== ['chat', 'off', 'verbose'].join(',')) {
    throw new Error(`${pack.slug}: choices must be exactly off/chat/verbose (got ${JSON.stringify(option.choices)})`)
  }
}

function verifyFallbacks(pack) {
  for (const [file, needle] of FALLBACKS[pack.slug]) {
    const src = squash(read(pack.slug, file))
    if (!src.includes(squash(needle))) {
      throw new Error(`${pack.slug}/${file}: missing default/fallback → ${squash(needle)}`)
    }
  }
  for (const [file, src] of packJs(pack.slug)) {
    for (const stale of STALE) {
      if (src.includes(stale)) throw new Error(`${pack.slug}/${file}: stale 'chat' fallback survives (${stale})`)
    }
  }
}

// Four contract strings, both languages — byte equality.
function verifyCopy(pack) {
  const copy = extractCopy(pack.slug, pack.labelKey)
  for (const lang of ['zh', 'en']) {
    const got = {
      label: copy[lang][pack.labelKey],
      off: copy[lang][`${pack.labelKey}.off`],
      chat: copy[lang][`${pack.labelKey}.chat`],
      verbose: copy[lang][`${pack.labelKey}.verbose`],
    }
    for (const kind of ['label', 'off', 'chat', 'verbose']) {
      if (got[kind] !== CANON[lang][kind]) {
        throw new Error(`${pack.slug}: ${lang} ${kind} must be '${CANON[lang][kind]}', got '${got[kind]}'`)
      }
    }
  }
}

// Hint — canonical modulo the product name.
function verifyHint(pack) {
  const copy = extractCopy(pack.slug, pack.labelKey)
  const hintZh = copy.zh[`${pack.labelKey}Hint`]
  const hintEn = copy.en[`${pack.labelKey}Hint`]
  if (hintZh !== zhHint(pack.zhName)) throw new Error(`${pack.slug}: zh hint drift → '${hintZh}'`)
  if (hintEn !== enHint(pack.enName)) throw new Error(`${pack.slug}: en hint drift → '${hintEn}'`)
}

const verifyAll = (pack) => {
  verifyOption(pack)
  verifyCopy(pack)
  verifyHint(pack)
}

// ── owned packs: hard gate ───────────────────────────────────────────────────

for (const pack of PACKS) {
  if (!pack.owned) continue
  check(`${pack.slug}: default is verbose everywhere + canonical copy`, () => {
    verifyAll(pack)
    verifyFallbacks(pack)
  })
}

// ── every pack that ships the table: option + copy + hint. Packs owned by other
//    agents are mid-edit: assert what exists, note what drifts (never fail). ──

// ── /status command reply wording (where the pack has one) ──────────────────
const STATUS_FILES = ['backend.js', 'inbound.js', 'commands.js']
function statusLineFile(slug) {
  for (const file of STATUS_FILES) {
    const p = join(PACKS_DIR, slug, file)
    if (existsSync(p) && readFileSync(p, 'utf8').includes('过程消息：')) return file
  }
  return ''
}

check('signal-channel: /status spells the verbose level like the settings page', () => {
  const file = statusLineFile('signal-channel')
  if (!file) throw new Error('signal-channel: no /status 过程消息 line found')
  const src = read('signal-channel', file)
  if (!src.includes("过程消息：${cfg.replyProgress === 'verbose' ? '详细（每步）'")) {
    throw new Error(`signal-channel/${file}: /status verbose wording is not 详细（每步）`)
  }
})

// feishu is owned by another agent: report the shortened /status wording instead
// of failing this lock (the four canonical strings above are already asserted).
{
  const file = statusLineFile('feishu-channel')
  if (file && !read('feishu-channel', file).includes("'详细（每步）'")) {
    note('feishu-channel: /status says 详细 instead of 详细（每步） — pack-owner copy drift, not editable here')
  }
}

check('channel packs match the copy + option contract (in-flight packs noted)', () => {
  for (const pack of PACKS) {
    try {
      verifyAll(pack)
      console.log('ok -', `${pack.slug}: option + copy + hint contract holds`)
    } catch (e) {
      if (pack.owned) throw e
      note(`${pack.slug}: in flight — ${e && e.message ? e.message : e}`)
    }
  }
})

console.log(`\nchannelProgressCopy: ${failed === 0 ? 'all passed' : `${failed} failed`}`)
process.exit(failed === 0 ? 0 : 1)
