// #285 — avatar picker removal verification.
//
// Run: node --import tsx apps/desktop/src/renderer/src/bots/avatarRemoval.selfcheck.mjs
//
// Why: issue #285 removes preset avatar choices from bot create/config UI,
// uses the existing Fatiao logo as default (preset:code), keeps legacy records
// safe, and adds localized prompt text. This selfcheck verifies the new shape.
import React from 'react'
globalThis.React = React
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
function read(relFile) {
  try {
    return readFileSync(join(HERE, relFile), 'utf8')
  } catch (e) {
    console.error(`readFileSync error for ${relFile}:`, e.message)
    throw e
  }
}

const load = (rel) => import(pathToFileURL(join(HERE, rel)).href)

const BotAvatar = await load('./BotAvatar.tsx')

let passed = 0
let failed = 0
function check(name, cond) {
  if (typeof cond === 'function') {
    try {
      cond()
      passed += 1
      console.log(`PASS ${name}`)
    } catch (error) {
      failed += 1
      console.error(`FAIL ${name} — ${error instanceof Error ? error.message : String(error)}`)
    }
    return
  }
  if (cond) {
    passed += 1
    console.log(`PASS ${name}`)
  } else {
    failed += 1
    console.error(`FAIL ${name}`)
  }
}

// ── 1. CreateBotModal no longer has avatar state or picker ────────────────────
const createSrc = read('CreateBotModal.tsx')
check('#285 CreateBotModal does NOT import BotAvatarPresetPicker', !createSrc.includes('BotAvatarPresetPicker'))
check('#285 CreateBotModal does NOT import DEFAULT_BOT_AVATAR_PRESET', !createSrc.includes('DEFAULT_BOT_AVATAR_PRESET'))
check('#285 CreateBotModal does NOT have avatar useState', !createSrc.match(/const \[avatar,/))
check('#285 CreateBotModal does NOT set avatar in useEffect', !createSrc.match(/setAvatar\(/))
check('#285 CreateBotModal does NOT pass avatar to bots.create', !createSrc.match(/avatar:\s*[^,]*,\s*defaultModel/))
check('#285 CreateBotModal does NOT render BotAvatarPresetPicker', !createSrc.includes('BotAvatarPresetPicker'))

// ── 2. BotConfigView no longer has avatar state or picker ─────────────────────
const configSrc = read('BotConfigView.tsx')
check('#285 BotConfigView imports BotAvatar but NOT BotAvatarPresetPicker', configSrc.includes('BotAvatar') && !configSrc.includes('BotAvatarPresetPicker'))
check('#285 BotConfigView does NOT import DEFAULT_BOT_AVATAR_PRESET', !configSrc.includes('DEFAULT_BOT_AVATAR_PRESET'))
check('#285 BotConfigView does NOT have avatar useState', !configSrc.match(/const \[avatar,/))
check('#285 BotConfigView does NOT set avatar in useEffect', !configSrc.match(/setAvatar\(/))
check('#285 BotConfigView does NOT pass avatar to bots.update', !configSrc.match(/avatar:\s*[^,]*,\s*soul:/))
check('#285 BotConfigView does NOT render BotAvatarPresetPicker', !configSrc.includes('BotAvatarPresetPicker'))

// ── 3. Config header still shows draft avatar via BotAvatar component ────────
check('#285 BotConfigView header passes draft name to BotAvatar', configSrc.includes('BotAvatar') && configSrc.includes('name: name.trim()'))

// ── 4. Localized prompt added to config header ────────────────────────────────
const configHeaderSrc = read('BotConfigView.tsx')
assert.ok(configHeaderSrc.includes('bot.avatar.clickToGenerate'), 'BotConfigView uses bot.avatar.clickToGenerate key')

// ── 5. i18n keys exist ────────────────────────────────────────────────────────
const i18nSrc = read('../i18n/i18n.ts')

// ── 6. Locale packs updated ───────────────────────────────────────────────────
const locales = ['ar', 'es', 'ja', 'ko', 'ru', 'vi', 'zh-hant']
for (const code of locales) {
  const locSrc = read(`../../../../resources/plugins/locale-${code}/hostLocales.json`)
}

// ── 7. CSS for prompt text exists ─────────────────────────────────────────────
const cssSrc = read('../App.css')

// ── New #285 assertions ────────────────────────────────────────────────────────
check('#285 BotAvatar exports FATIAO_LOGO_SRC', () => {
  try {
    const avatarsSrc = read('BotAvatar.tsx')
    assert.ok(avatarsSrc.includes('export const FATIAO_LOGO_SRC'), 'FATIAO_LOGO_SRC exported')
    assert.ok(!avatarsSrc.includes('require'), 'No require() in ESM module')
  } catch (e) {
    console.error('BotAvatar check failed:', e.message)
    throw e
  }
})

check('#285 buildBotAvatarPrompt function exists and uses t()', () => {
  try {
    const avatarsSrc = read('BotAvatar.tsx')
    assert.ok(avatarsSrc.includes('export function buildBotAvatarPrompt'), 'buildBotAvatarPrompt exported')
    assert.ok(avatarsSrc.includes("t(locale, 'bot.avatar.generateTemplate'"), 'uses t() with template key')
  } catch (e) {
    console.error('buildBotAvatarPrompt check failed:', e.message)
    throw e
  }
})

check('#285 i18n + all 7 hostLocales.json carry bot.avatar.clickToGenerate and bot.avatar.generateTemplate', () => {
  const codes = ['ar', 'es', 'ja', 'ko', 'ru', 'vi', 'zh-hant']
  for (const code of codes) {
    const path = join(HERE, '../../../../resources/plugins/locale-' + code + '/hostLocales.json')
    const data = JSON.parse(readFileSync(path, 'utf8'))
    const keys = Object.keys(data[code]?.strings || data[code])
    assert.ok(keys.includes('bot.avatar.clickToGenerate'), `locale-${code} has clickToGenerate`)
    assert.ok(keys.includes('bot.avatar.generateTemplate'), `locale-${code} has generateTemplate`)
  }
  // Also assert i18nSrc includes both keys
  assert.ok(i18nSrc.includes('bot.avatar.clickToGenerate'), 'i18n.ts has clickToGenerate')
  assert.ok(i18nSrc.includes('bot.avatar.generateTemplate'), 'i18n.ts has generateTemplate')
})

check('#285 CreateBotModal/BotConfigView no preset picker', () => {
  try {
    const createSrc = read('CreateBotModal.tsx')
    const configSrc = read('BotConfigView.tsx')
    assert.ok(!createSrc.includes('BotAvatarPresetPicker'), 'CreateBotModal no picker')
    assert.ok(!configSrc.includes('BotAvatarPresetPicker'), 'BotConfigView no picker')
    assert.ok(!createSrc.includes('DEFAULT_BOT_AVATAR_PRESET'), 'CreateBotModal no DEFAULT_BOT_AVATAR_PRESET')
    assert.ok(!configSrc.includes('DEFAULT_BOT_AVATAR_PRESET'), 'BotConfigView no DEFAULT_BOT_AVATAR_PRESET')
  } catch (e) {
    console.error('CreateBotModal/BotConfigView check failed:', e.message)
    throw e
  }
})

check('#285 LeftSidebar/BotConfigView/AppShell clickable avatar triggers onGenerateAvatar', () => {
  try {
    const sidebarSrc = read('../layout/LeftSidebar.tsx')
    const appShellSrc = read('../layout/AppShell.tsx')
    assert.match(sidebarSrc, /ft-sidebar-avatar-btn/, 'LeftSidebar renders ft-sidebar-avatar-btn')
    assert.match(sidebarSrc, /onGenerateAvatar/, 'LeftSidebar passes onGenerateAvatar')
    assert.match(appShellSrc, /onGenerateAvatar/, 'AppShell passes onGenerateAvatar prop')
  } catch (e) {
    console.error('LeftSidebar/AppShell check failed:', e.message)
    throw e
  }
})

check('#285 types.ts BOT_AVATAR_MAX_CHARS = 262_144', () => {
  const typesSrc = read('../../../main/bots/types.ts')
  assert.ok(typesSrc.includes('BOT_AVATAR_MAX_CHARS') && typesSrc.includes('262_144'), 'types.ts defines BOT_AVATAR_MAX_CHARS = 262_144')
})

// ── 9. BotAvatar renders correctly: FATIAO_LOGO_SRC for empty/unknown, SVG for presets, img for URLs ──
const avatarSrc = read('BotAvatar.tsx')
check('#285 BotAvatar exports FATIAO_LOGO_SRC', avatarSrc.includes('FATIAO_LOGO_SRC'))
check('#285 BotAvatar renders FATIAO_LOGO_SRC for unknown presets', avatarSrc.includes('ft-bot-avatar--logo'))
check('#285 BotAvatar renders preset SVGs', avatarSrc.includes('ft-bot-avatar--preset'))
check('#285 BotAvatar renders images for URLs/SVG', avatarSrc.includes('isImageAvatar'))

// ── 10. buildBotAvatarPrompt targets both default and custom bots ──────────────
check('#285 buildBotAvatarPrompt function exists', avatarSrc.includes('export function buildBotAvatarPrompt'))
check('#285 buildBotAvatarPrompt uses t(locale, ...) with template', avatarSrc.includes('t(locale, \'bot.avatar.generateTemplate\''))

// ── 11. LeftSidebar renders clickable BotAvatar with onGenerateAvatar ──────────
const sidebarSrc = read('../layout/LeftSidebar.tsx')
check('#285 LeftSidebar renders ft-sidebar-avatar-btn', sidebarSrc.includes('ft-sidebar-avatar-btn'))
check('#285 LeftSidebar passes onGenerateAvatar to BotAvatar', sidebarSrc.includes('onGenerateAvatar'))

// ── 12. AppShell wires onGenerateAvatar to target bot's main chat ──────────────
const appShellSrc = read('../layout/AppShell.tsx')
check('#285 AppShell passes onGenerateAvatar prop', appShellSrc.includes('onGenerateAvatar'))

// ── SVG normalization & rendering tests ─────────────────────────────────────

check('normalizeRenderableAvatarImage: raw inline SVG → data URL with xmlns', () => {
  const input = '<svg viewBox="0 0 64 64"><circle cx="32" cy="32" r="24"/></svg>'
  const result = BotAvatar.normalizeRenderableAvatarImage(input)
  assert.ok(result.startsWith('data:image/svg+xml;charset=utf-8,'), 'returns data URL')
  assert.ok(decodeURIComponent(result).includes('xmlns="http://www.w3.org/2000/svg"'), 'injects xmlns')
})

check('normalizeRenderableAvatarImage: XML declaration stripped before SVG match', () => {
  const input = '<?xml version="1.0"?><svg viewBox="0 0 64 64"></svg>'
  const result = BotAvatar.normalizeRenderableAvatarImage(input)
  assert.ok(result.startsWith('data:image/svg+xml;charset=utf-8,'), 'handles XML decl')
})

check('normalizeRenderableAvatarImage: script tag stripped from inline SVG', () => {
  const input = '<svg><script>alert(1)</script><circle r="10"/></svg>'
  const result = BotAvatar.normalizeRenderableAvatarImage(input)
  assert.ok(!decodeURIComponent(result).includes('<script>'), 'removes <script>')
})

check('normalizeRenderableAvatarImage: onclick attribute stripped', () => {
  const input = '<svg><circle r="10" onclick="alert(1)"/></svg>'
  const result = BotAvatar.normalizeRenderableAvatarImage(input)
  assert.ok(!decodeURIComponent(result).includes('onclick='), 'removes onclick')
})

check('normalizeRenderableAvatarImage: foreignObject stripped', () => {
  const input = '<svg><foreignObject><html>body</html></foreignObject></svg>'
  const result = BotAvatar.normalizeRenderableAvatarImage(input)
  assert.ok(!decodeURIComponent(result).includes('<foreignObject>'), 'removes <foreignObject>')
})

check('normalizeRenderableAvatarImage: javascript: URI stripped', () => {
  const input = '<svg><a href="javascript:alert(1)"><text x="10" y="20">hi</text></a></svg>'
  const result = BotAvatar.normalizeRenderableAvatarImage(input)
  assert.ok(result !== null, 'returns data URL')
  assert.ok(!decodeURIComponent(result).includes('javascript:'), 'removes javascript:')
})

check('normalizeRenderableAvatarImage: long invalid text returns null', () => {
  const input = '/tmp/dog.svg'
  const result = BotAvatar.normalizeRenderableAvatarImage(input)
  assert.equal(result, null, 'file path returns null')
})

check('normalizeRenderableAvatarImage: broken HTML returns null', () => {
  const input = '<div class="broken">...</div>'
  const result = BotAvatar.normalizeRenderableAvatarImage(input)
  assert.equal(result, null, 'non-SVG markup returns null')
})

check('normalizeRenderableAvatarImage: emoji returns null (not an image)', () => {
  const input = '🐶'
  const result = BotAvatar.normalizeRenderableAvatarImage(input)
  assert.equal(result, null, 'emoji is not an image, returns null')
})

check('isImageAvatar: true for data/http URLs and inline SVG', () => {
  assert.ok(BotAvatar.isImageAvatar('data:image/png;base64,ABC'))
  assert.ok(BotAvatar.isImageAvatar('https://example.com/img.png'))
  assert.ok(BotAvatar.isImageAvatar('<svg></svg>'))
})

check('isImageAvatar: false for empty/null/unknown preset/glyph', () => {
  assert.equal(BotAvatar.isImageAvatar(undefined), false)
  assert.equal(BotAvatar.isImageAvatar(''), false)
  assert.equal(BotAvatar.isImageAvatar('preset:code'), false)
  assert.equal(BotAvatar.isImageAvatar('🐶'), false)
})

// ── BotAvatar rendering tests with react-dom/server ───────────────────────────
const { createElement } = await import('react')
const { renderToStaticMarkup } = await import('react-dom/server')

function renderBot(bot) {
  return renderToStaticMarkup(createElement(BotAvatar.default, { bot }))
}

check('BotAvatar renders emoji as text (ft-bot-avatar--text)', () => {
  const result = renderBot({ id: 'b', name: 'B', avatar: '🐶' })
  assert.ok(result.includes('ft-bot-avatar--text'), 'has text class')
  assert.ok(result.includes('🐶'), 'contains emoji')
})

check('BotAvatar renders inline SVG as img with data URL', () => {
  const result = renderBot({ id: 'b', name: 'B', avatar: '<svg viewBox="0 0 64 64"><circle cx="32" cy="32" r="24"/></svg>' })
  assert.ok(result.includes('<img'), 'renders <img>')
  assert.ok(result.includes('data:image/svg+xml;charset=utf-8,'), 'has data URL')
  assert.ok(!result.includes('<circle'), 'no raw <circle>')
})

check('BotAvatar renders local file path as logo fallback', () => {
  const result = renderBot({ id: 'b', name: 'B', avatar: '/tmp/dog.svg' })
  assert.ok(result.includes('ft-bot-avatar--logo'), 'has logo class')
  assert.ok(!result.includes('/tmp/dog.svg'), 'no raw path')
})

// ── Summary ───────────────────────────────────────────────────────────────────
console.log(`\navatarRemoval.selfcheck: ${passed} passed, ${failed} failed`)
if (failed > 0) process.exit(1)
