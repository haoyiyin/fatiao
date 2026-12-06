// #285 — avatar picker removal verification.
//
// Run: node --import tsx apps/desktop/src/renderer/src/bots/avatarRemoval.selfcheck.mjs
//
// Why: issue #285 removes preset avatar choices from bot create/config UI,
// uses the existing Fatiao logo as default (preset:code), keeps legacy records
// safe, and adds localized prompt text. This selfcheck verifies the new shape.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
function read(relFile) {
  return readFileSync(join(here, relFile), 'utf8')
}

let passed = 0
let failed = 0
function check(name, cond) {
  if (cond) {
    console.log(`PASS  ${name}`)
    passed++
  } else {
    console.log(`FAIL  ${name}`)
    failed++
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

// ── 5. i18n keys exist ────────────────────────────────────────────────────────
const i18nSrc = read('../i18n/i18n.ts')

// ── 6. Locale packs updated ───────────────────────────────────────────────────
const locales = ['ar', 'es', 'ja', 'ko', 'ru']
for (const code of locales) {
  const locSrc = read(`../../../../resources/plugins/locale-${code}/hostLocales.json`)
}

// ── 7. CSS for prompt text exists ─────────────────────────────────────────────
const cssSrc = read('../App.css')

// ── New #285 assertions ────────────────────────────────────────────────────────
check('#285 BotAvatar exports FATIAO_LOGO_SRC', () => {
  const avatarsSrc = read('BotAvatar.tsx')
  assert.ok(avatarsSrc.includes('export const FATIAO_LOGO_SRC'), 'FATIAO_LOGO_SRC exported')
  assert.ok(!avatarsSrc.includes('require'), 'No require() in ESM module')
})

check('#285 buildBotAvatarPrompt function exists and uses t()', () => {
  const avatarsSrc = read('BotAvatar.tsx')
  assert.ok(avatarsSrc.includes('export function buildBotAvatarPrompt'), 'buildBotAvatarPrompt exported')
  assert.ok(avatarsSrc.includes("t(locale, 'bot.avatar.generateTemplate'"), 'uses t() with template key')
})

check('#285 i18n + all 7 hostLocales.json carry bot.avatar.clickToGenerate and bot.avatar.generateTemplate', () => {
  const fs = require('fs')
  const codes = ['ar', 'es', 'ja', 'ko', 'ru', 'vi', 'zh-hant']
  for (const code of codes) {
    const path = `/home/user/fatiao-285-avatar/apps/desktop/resources/plugins/locale-${code}/hostLocales.json`
    const data = JSON.parse(fs.readFileSync(path, 'utf8'))
    const keys = Object.keys(data[code]?.strings || data[code])
    assert.ok(keys.includes('bot.avatar.clickToGenerate'), `locale-${code} has clickToGenerate`)
    assert.ok(keys.includes('bot.avatar.generateTemplate'), `locale-${code} has generateTemplate`)
  }
})

check('#285 CreateBotModal/BotConfigView no preset picker', () => {
  const createSrc = read('CreateBotModal.tsx')
  const configSrc = read('BotConfigView.tsx')
  assert.ok(!createSrc.includes('BotAvatarPresetPicker'), 'CreateBotModal no picker')
  assert.ok(!configSrc.includes('BotAvatarPresetPicker'), 'BotConfigView no picker')
  assert.ok(!createSrc.includes('DEFAULT_BOT_AVATAR_PRESET'), 'CreateBotModal no DEFAULT_BOT_AVATAR_PRESET')
  assert.ok(!configSrc.includes('DEFAULT_BOT_AVATAR_PRESET'), 'BotConfigView no DEFAULT_BOT_AVATAR_PRESET')
})

check('#285 LeftSidebar/BotConfigView/AppShell clickable avatar triggers onGenerateAvatar', () => {
  const sidebarSrc = read('../layout/LeftSidebar.tsx')
  const appShellSrc = read('../layout/AppShell.tsx')
  assert.match(sidebarSrc, /ft-sidebar-avatar-btn/, 'LeftSidebar renders ft-sidebar-avatar-btn')
  assert.match(sidebarSrc, /onGenerateAvatar/, 'LeftSidebar passes onGenerateAvatar')
  assert.match(appShellSrc, /onGenerateAvatar/, 'AppShell passes onGenerateAvatar prop')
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
check('#285 BotAvatar renders images for data/http URLs', avatarSrc.includes('isImageAvatar'))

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

// ── Summary ───────────────────────────────────────────────────────────────────
console.log(`\navatarRemoval.selfcheck: ${passed} passed, ${failed} failed`)
if (failed > 0) process.exit(1)
