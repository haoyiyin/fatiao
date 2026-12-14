#!/usr/bin/env node
/**
 * Locale normalization + settings/session persistence gate.
 * Run: node --import tsx apps/desktop/src/renderer/src/i18n/localeNormalize.selfcheck.mjs
 *
 * Why: `zh-CN` fell through to English (strict `locale === 'zh'`), settings
 * dropped lastPermissionMode/agentMemory/agentSelfImprove, sessions dropped botId.
 * Each defect gets a negative control.
 */
import assert from 'node:assert/strict'
import { installTsHooks } from '../../../../scripts/selfcheckHarness.mjs'
installTsHooks()

class MemStorage {
  constructor() { this.m = new Map() }
  getItem(k) { return this.m.has(k) ? this.m.get(k) : null }
  setItem(k, v) { this.m.set(k, String(v)) }
  removeItem(k) { this.m.delete(k) }
  clear() { this.m.clear() }
}
globalThis.localStorage = new MemStorage()
globalThis.window = globalThis
globalThis.document = globalThis.document ?? { body: { appendChild() {} }, createElement() { return { style: {}, remove() {}, set textContent(v) { this._t = v } } }, documentElement: { dir: 'ltr', lang: '' } }

const { normalizeLocale, t, localeDisplayName, setCurrentLocale } = await import('./i18n.ts')
const storage = await import('../state/storage.ts')

let pass = 0, fail = 0
const check = (name, fn) => { try { fn(); pass++ } catch (e) { fail++; console.log(`FAIL ${name}: ${e.message}`) } }

check("normalizeLocale('zh-CN') === 'zh'", () => assert.equal(normalizeLocale('zh-CN'), 'zh'))
check("normalizeLocale('zh_TW') === 'zh-hant'", () => assert.equal(normalizeLocale('zh_TW'), 'zh-hant'))
check("normalizeLocale('zh-Hant') === 'zh-hant'", () => assert.equal(normalizeLocale('zh-Hant'), 'zh-hant'))
check("normalizeLocale('en-US') === 'en'", () => assert.equal(normalizeLocale('en-US'), 'en'))
check("normalizeLocale('ja-JP') === 'ja'", () => assert.equal(normalizeLocale('ja-JP'), 'ja'))
check("normalizeLocale('ko-KR') === 'ko'", () => assert.equal(normalizeLocale('ko-KR'), 'ko'))
check("normalizeLocale('ar-SA') === 'ar'", () => assert.equal(normalizeLocale('ar-SA'), 'ar'))
check("normalizeLocale('  ZH-CN ') === 'zh'", () => assert.equal(normalizeLocale('  ZH-CN '), 'zh'))
check("NEG: normalizeLocale('zh-CN') is not 'en' (old strict-equality bug)", () => assert.notEqual(normalizeLocale('zh-CN'), 'en'))
check("t('zh-CN','nav.settings') returns Chinese", () => assert.equal(t('zh-CN', 'nav.settings'), '设置'))
check("t('zh-CN', renamed) uses frozen copy", () => assert.equal(t('zh-CN', 'chat.warn.E_UPLOAD_WARN_RENAMED', { from: 'a', to: 'b' }), '“a” 的文件名已规范化为“b”上传'))
check("en renamed copy accurate", () => assert.equal(t('en', 'chat.warn.E_UPLOAD_WARN_RENAMED', { from: 'a', to: 'b' }), 'Filename “a” was normalized to “b” on upload'))
check("localeDisplayName('zh-CN') === '中文'", () => { setCurrentLocale('zh'); assert.equal(localeDisplayName('zh-CN'), '中文') })
check("localeDisplayName('zh-TW') not raw", () => assert.notEqual(localeDisplayName('zh-TW'), 'zh-TW'))
check("en rail singular: 1 step", () => assert.equal(t('en', 'chat.rail.summaryNoDuration', { count: 1 }), 'Thought and ran 1 step'))
check("en rail plural: 3 steps", () => assert.equal(t('en', 'chat.rail.summaryNoDuration', { count: 3 }), 'Thought and ran 3 steps'))
check("NEG: en rail 1 is not '1 steps'", () => assert.notEqual(t('en', 'chat.rail.summaryNoDuration', { count: 1 }), 'Thought and ran 1 steps'))
check("search placeholder shortened EN", () => assert.equal(t('en', 'search.placeholder'), 'Search chats...'))
check("search placeholder shortened ZH", () => assert.equal(t('zh', 'search.placeholder'), '搜索会话...'))

check('loadSettings restores lastPermissionMode/agentMemory/agentSelfImprove + normalizes locale', () => {
  localStorage.clear()
  localStorage.setItem('fatiao.settings.v1', JSON.stringify({ version: 1, theme: 'dark', locale: 'zh-CN', agentSandbox: false, agentMemory: false, agentSelfImprove: false, lastPermissionMode: { approvals: 'skip' }, lastChatModel: { providerId: 'p', modelId: 'm' } }))
  const s = storage.loadSettings()
  assert.equal(s.locale, 'zh')
  assert.deepEqual(s.lastPermissionMode, { approvals: 'skip' })
  assert.equal(s.agentMemory, false)
  assert.equal(s.agentSelfImprove, false)
  assert.equal(s.agentSandbox, false)
})
check('NEG: loadSettings does not drop lastPermissionMode to null', () => {
  localStorage.setItem('fatiao.settings.v1', JSON.stringify({ version: 1, locale: 'en', lastPermissionMode: { approvals: 'auto' } }))
  assert.deepEqual(storage.loadSettings().lastPermissionMode, { approvals: 'auto' })
})
check('loadSettings invalid lastPermissionMode falls back safely', () => {
  localStorage.setItem('fatiao.settings.v1', JSON.stringify({ version: 1, locale: 'en', lastPermissionMode: { approvals: 'bogus' }, agentMemory: 'no' }))
  const s = storage.loadSettings()
  assert.equal(s.lastPermissionMode, null)
  assert.equal(s.agentMemory, true)
})
check('storage preserves botId on save + load', () => {
  localStorage.clear()
  storage.saveSessions({ version: 1, activeSessionId: 's1', sessions: [{ id: 's1', botId: 'bot-42', title: 't', createdAt: 1, updatedAt: 2, messages: [], artifacts: [], sessionDir: 'd/s1', folderName: 's1' }] })
  const raw = JSON.parse(localStorage.getItem('fatiao.sessions.v1'))
  assert.equal(raw.sessions[0].botId, 'bot-42')
  const loaded = storage.loadSessions()
  assert.equal(loaded.sessions[0].botId, 'bot-42')
})
check('NEG: botId survives shrink migration rewrite', () => {
  localStorage.clear()
  localStorage.setItem('fatiao.sessions.v1', JSON.stringify({ version: 1, activeSessionId: 's1', sessions: [{ id: 's1', botId: 'bot-9', title: 't', createdAt: 1, updatedAt: 2, messages: [{ id: 'm1', role: 'user', content: 'x', createdAt: 1 }], artifacts: [], sessionDir: 'd/s1', folderName: 's1' }] }))
  const loaded = storage.loadSessions()
  assert.equal(loaded.sessions[0].botId, 'bot-9')
  const raw = JSON.parse(localStorage.getItem('fatiao.sessions.v1'))
  assert.equal(raw.sessions[0].botId, 'bot-9')
})

console.log(`${pass} passed, ${fail} failed`)
process.exit(fail === 0 ? 0 : 1)
