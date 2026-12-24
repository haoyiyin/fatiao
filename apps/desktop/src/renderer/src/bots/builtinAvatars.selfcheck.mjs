#!/usr/bin/env node
// why: the 100 bundled 3D clay bot avatars (`builtin:clay-001` .. `builtin:clay-100`)
//      must be present on disk, referenced by static `new URL(...)` literals so Vite
//      bundles every WebP, resolved through one renderer path (BotAvatar, A2aTraceRow),
//      and selectable through BotAvatarPicker without losing the existing AI-generate
//      action or the logo fallback for unknown tokens.
// run: node --import tsx apps/desktop/src/renderer/src/bots/builtinAvatars.selfcheck.mjs
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import React from 'react'

globalThis.React = React

const HERE = dirname(fileURLToPath(import.meta.url))
const load = (rel) => import(pathToFileURL(join(HERE, rel)).href)

const builtins = await load('./builtinAvatars.ts')
const mainBuiltins = await load('../../../main/bots/builtinAvatars.ts')
const { BotAvatar, FATIAO_LOGO_SRC, isImageAvatar } = await load('./BotAvatar.tsx')
const { BotAvatarPicker } = await load('./BotAvatarPicker.tsx')
const { A2aTraceRow } = await load('./A2aTraceRow.tsx')
const { renderToStaticMarkup } = await import('react-dom/server')

let passed = 0
let failed = 0
function check(name, fn) {
  try {
    fn()
    passed += 1
    console.log(`PASS  ${name}`)
  } catch (error) {
    failed += 1
    console.error(`FAIL  ${name} — ${error instanceof Error ? error.message : String(error)}`)
  }
}

const EXPECTED_IDS = Array.from(
  { length: 100 },
  (_, i) => `builtin:clay-${String(i + 1).padStart(3, '0')}`,
)

check('all 100 clay avatar WebP files exist and carry RIFF/WEBP headers', () => {
  for (let i = 1; i <= 100; i += 1) {
    const file = `clay-${String(i).padStart(3, '0')}.webp`
    const abs = join(HERE, '..', 'assets', 'avatars', file)
    assert.ok(existsSync(abs), `missing ${file}`)
    const bytes = readFileSync(abs)
    assert.ok(bytes.length > 12, `${file} is too small`)
    assert.equal(bytes.subarray(0, 4).toString('ascii'), 'RIFF', `${file} missing RIFF header`)
    assert.equal(bytes.subarray(8, 12).toString('ascii'), 'WEBP', `${file} missing WEBP magic`)
  }
})

check('renderer and main catalogs both enumerate clay-001..clay-100', () => {
  assert.equal(builtins.BUILTIN_AVATAR_PREFIX, 'builtin:')
  assert.equal(builtins.BUILTIN_AVATAR_COUNT, 100)
  assert.equal(builtins.BUILTIN_AVATARS.length, 100)
  assert.deepEqual(builtins.BUILTIN_AVATARS.map((item) => item.id), EXPECTED_IDS)
  assert.equal(new Set(builtins.BUILTIN_AVATARS.map((item) => item.id)).size, 100)
  for (const item of builtins.BUILTIN_AVATARS) {
    assert.ok(item.src.endsWith(`${item.id.slice('builtin:'.length)}.webp`), `bad src for ${item.id}: ${item.src}`)
  }
  assert.equal(mainBuiltins.BUILTIN_AVATAR_PREFIX, 'builtin:')
  assert.equal(mainBuiltins.BUILTIN_AVATAR_COUNT, 100)
  assert.deepEqual([...mainBuiltins.BUILTIN_AVATAR_IDS], EXPECTED_IDS)
  for (const id of EXPECTED_IDS) {
    assert.equal(builtins.isBuiltinAvatarId(id), true, `renderer reject ${id}`)
    assert.equal(mainBuiltins.isBuiltinAvatarId(id), true, `main reject ${id}`)
  }
  assert.equal(builtins.isBuiltinAvatarId('builtin:nope'), false)
  assert.equal(mainBuiltins.isBuiltinAvatarId('builtin:nope'), false)
})

check('resolveBuiltinAvatarSrc resolves builtin ids and rejects unknown ones', () => {
  const src = builtins.resolveBuiltinAvatarSrc('builtin:clay-001')
  assert.ok(typeof src === 'string' && src.endsWith('clay-001.webp'), `unexpected src: ${String(src)}`)
  assert.equal(builtins.resolveBuiltinAvatarSrc('builtin:clay-999'), null)
  assert.equal(builtins.resolveBuiltinAvatarSrc('preset:code'), null)
  assert.equal(builtins.resolveBuiltinAvatarSrc(undefined), null)
  assert.equal(isImageAvatar('builtin:clay-001'), true)
  assert.equal(isImageAvatar('builtin:clay-999'), false)
})

check('BotAvatar renders builtin clay avatars as <img> and unknown builtin falls back to logo', () => {
  const good = renderToStaticMarkup(
    React.createElement(BotAvatar, { bot: { id: 'b', name: 'B', avatar: 'builtin:clay-001' }, size: 40 }),
  )
  assert.match(good, /^<img class="ft-bot-avatar"/)
  assert.ok(good.includes('clay-001.webp'), 'resolved WebP src missing')
  assert.ok(!good.includes('ft-bot-avatar--logo'), 'valid builtin avatar fell back to logo')

  const unknown = renderToStaticMarkup(
    React.createElement(BotAvatar, { bot: { id: 'b', name: 'B', avatar: 'builtin:clay-999' } }),
  )
  assert.match(unknown, /class="ft-bot-avatar ft-bot-avatar--logo"/)
  assert.ok(!unknown.includes('builtin:clay-999'), 'unknown builtin token leaked to markup')
  assert.ok(FATIAO_LOGO_SRC.endsWith('logo.png'), 'logo fallback constant missing')
})

check('A2aTraceRow renders builtin clay avatars as <img> elements', () => {
  const html = renderToStaticMarkup(
    React.createElement(A2aTraceRow, {
      traces: [
        { id: 't1', callerBotId: 'bot_a', targetBotId: 'bot_b', hopDepth: 0, status: 'ok', requestSummary: 'please check', summary: 'done' },
      ],
      locale: 'en',
      bots: [
        { id: 'bot_a', name: 'Alpha', avatar: 'builtin:clay-001' },
        { id: 'bot_b', name: 'Beta', avatar: 'builtin:clay-002' },
      ],
      defaultOpen: true,
    }),
  )
  assert.ok(html.includes('<img class="ft-a2a-trace-avatar"'), 'trace avatar did not resolve to <img>')
  assert.ok(html.includes('clay-001.webp') && html.includes('clay-002.webp'), 'trace clay sources missing')
})

check('pickRandomBuiltinAvatar avoids used and excluded avatars until exhaustion', () => {
  const original = Math.random
  try {
    Math.random = () => 0
    assert.equal(builtins.pickRandomBuiltinAvatar(), 'builtin:clay-001')
    assert.equal(builtins.pickRandomBuiltinAvatar(undefined, 'builtin:clay-001'), 'builtin:clay-002')
    const used99 = builtins.BUILTIN_AVATARS.slice(0, 99).map((item) => item.id)
    assert.equal(builtins.pickRandomBuiltinAvatar(used99), 'builtin:clay-100')
    assert.equal(builtins.pickRandomBuiltinAvatar(used99, 'builtin:clay-100'), 'builtin:clay-001')
    assert.equal(mainBuiltins.pickRandomBuiltinAvatar(used99, () => 0), 'builtin:clay-100')
    const allUsed = builtins.BUILTIN_AVATARS.map((item) => item.id)
    assert.ok(builtins.isBuiltinAvatarId(builtins.pickRandomBuiltinAvatar(allUsed)))
    assert.ok(mainBuiltins.isBuiltinAvatarId(mainBuiltins.pickRandomBuiltinAvatar(allUsed, () => 0)))
  } finally {
    Math.random = original
  }
})

check('BotAvatarPicker renders collapsed by default with optional AI generate button', () => {
  const props = {
    value: 'builtin:clay-001',
    botName: 'Alpha',
    botId: 'bot_a',
    locale: 'zh',
    onChange: () => {},
  }
  const withoutAi = renderToStaticMarkup(React.createElement(BotAvatarPicker, props))
  assert.ok(withoutAi.includes('ft-avatar-picker-bar'))
  assert.ok(withoutAi.includes('ft-avatar-picker-preview'))
  assert.ok(withoutAi.includes('ft-avatar-picker-actions'))
  assert.ok(withoutAi.includes('选择头像'))
  assert.ok(!withoutAi.includes('随机'), 'randomize button must be removed')
  assert.ok(withoutAi.includes('clay-001.webp'), 'preview did not render the clay avatar')
  assert.ok(!withoutAi.includes('ft-avatar-picker-grid'), 'grid must be collapsed by default')
  assert.ok(!withoutAi.includes('ft-avatar-picker-item'), 'grid items must not render while collapsed')
  assert.ok(!withoutAi.includes('生成头像'), 'generate must be omitted without onGenerateAvatar')

  const withAi = renderToStaticMarkup(
    React.createElement(BotAvatarPicker, { ...props, onGenerateAvatar: () => {} }),
  )
  assert.ok(withAi.includes('生成头像'), 'generate missing when onGenerateAvatar is supplied')
  assert.ok(!withAi.includes('ft-avatar-picker-grid'), 'grid still collapsed with AI generate')
})

check('BotAvatarPicker source renders all 100 options in the accessible collapsible grid', () => {
  const src = readFileSync(join(HERE, 'BotAvatarPicker.tsx'), 'utf8')
  assert.match(src, /BUILTIN_AVATARS\.map/)
  assert.match(src, /role="listbox"/)
  assert.match(src, /role="option"/)
  assert.match(src, /aria-selected=\{selected\}/)
  assert.match(src, /data-avatar-id=\{item\.id\}/)
  assert.match(src, /loading="lazy"/)
  assert.match(src, /decoding="async"/)
  assert.match(src, /bot\.avatar\.choose/)
  assert.match(src, /bot\.avatar\.collapse/)
  assert.match(src, /bot\.avatar\.generate/)
  assert.ok(!src.includes('bot.avatar.randomize'), 'randomize key must not be used')
})

console.log(`\nbuiltinAvatars.selfcheck: ${passed} passed, ${failed} failed`)
if (failed > 0) process.exit(1)
