#!/usr/bin/env node
/**
 * workspace/locale.selfcheck.mjs — R3 gate: the app language seeds the slides
 * editor's UI language, and the editor's own "Change language" control is hidden.
 *
 * Run: node --import tsx apps/desktop/src/main/workspace/locale.selfcheck.mjs
 *
 * Two-pronged (the real wiring lives in electron-bound `ipc.ts`):
 *   A) PURE: `workspaceLocaleFor` maps zh* → 'zh-CN', every other tag → 'en';
 *      the injected script writes the key, reloads once when it changed, and
 *      carries the hide rule for both aria labels the editor can render.
 *   B) SOURCE GUARD: `ipc.ts` installs the locale script on every tab load and
 *      re-seeds every open workspace tab when the app language changes; the
 *      renderer pushes the current app locale on mount and on change.
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const {
  workspaceLocaleFor,
  buildWorkspaceLocaleScript,
  EDITOR_LOCALE_STORAGE_KEY,
  LANGUAGE_TOGGLE_ARIA_LABELS,
} = await import('./locale.ts')

let failed = 0
function check(label, cond) {
  if (cond) console.log('PASS:', label)
  else {
    failed++
    console.error('FAIL:', label)
  }
}

// ── A) locale mapping ───────────────────────────────────────────────────────
check('zh → zh-CN', workspaceLocaleFor('zh') === 'zh-CN')
check('zh-CN → zh-CN', workspaceLocaleFor('zh-CN') === 'zh-CN')
check('zh-hant → zh-CN', workspaceLocaleFor('zh-hant') === 'zh-CN')
check('zh-Hant (case/underscore) → zh-CN', workspaceLocaleFor('zh_Hant') === 'zh-CN')
check('en → en', workspaceLocaleFor('en') === 'en')
check('ja → en (only zh* is special)', workspaceLocaleFor('ja') === 'en')
check('ko → en', workspaceLocaleFor('ko') === 'en')
check('ar → en', workspaceLocaleFor('ar') === 'en')
check('empty → en', workspaceLocaleFor('') === 'en')
check('undefined → en', workspaceLocaleFor(undefined) === 'en')

// ── A) injected script, executed against stubs ──────────────────────────────
function runScript(script, storedValue) {
  const box = { value: storedValue, setCalls: [] }
  const localStorage = {
    getItem: () => box.value,
    setItem: (k, v) => {
      box.setCalls.push([k, v])
      box.value = v
    },
  }
  const location = { reloads: 0, reload() { this.reloads++ } }
  const dom = { style: null, appended: 0, css: '' }
  const document = {
    getElementById: (id) => (dom.style && dom.style.id === id ? dom.style : null),
    createElement: () => {
      const el = {
        id: '',
        set textContent(v) { dom.css = v },
      }
      dom.style = el
      return el
    },
    head: { appendChild: () => { dom.appended++ } },
    documentElement: { appendChild: () => { dom.appended++ } },
  }
  // eslint-disable-next-line no-new-func
  new Function('localStorage', 'location', 'document', script)(localStorage, location, document)
  return { box, location, dom }
}

{
  const script = buildWorkspaceLocaleScript('zh-CN')
  check('script targets open-slide:locale', script.includes(EDITOR_LOCALE_STORAGE_KEY))
  check('script references localStorage.setItem', script.includes('localStorage.setItem'))
  check('script reloads when the stored value changed', script.includes('location.reload()'))
  check('script injects a hide stylesheet', script.includes('display:none !important'))
  for (const label of LANGUAGE_TOGGLE_ARIA_LABELS) {
    check(`hide rule matches aria-label "${label}"`, script.includes(`aria-label=\\"${label}\\"`))
  }

  const zh = runScript(script, null)
  check('zh-CN: writes the key', JSON.stringify(zh.box.setCalls) === JSON.stringify([[EDITOR_LOCALE_STORAGE_KEY, 'zh-CN']]))
  check('zh-CN: reloads exactly once when seeded', zh.location.reloads === 1)

  const en = runScript(buildWorkspaceLocaleScript('en'), 'en')
  check('en (already stored): does not write', en.box.setCalls.length === 0)
  check('en (already stored): does not reload', en.location.reloads === 0)
  check('en (already stored): injects the hide stylesheet once', en.dom.appended === 1 && en.dom.css.includes('aria-label="Change language"'))

  const zm = runScript(buildWorkspaceLocaleScript('zh-CN'), 'zh-CN')
  check('zh-CN (already stored): no re-write / no reload', zm.box.setCalls.length === 0 && zm.location.reloads === 0)
  check('zh-CN (already stored): hide rule covers the zh label', zm.dom.css.includes('aria-label="切换语言"'))

  // Idempotence: a second run in the same document must not append again.
  const dom2 = { style: null, appended: 0, css: '' }
  const stubDoc = {
    getElementById: (id) => (dom2.style && dom2.style.id === id ? dom2.style : null),
    createElement: () => {
      const el = { id: '', set textContent(v) { dom2.css = v } }
      dom2.style = el
      return el
    },
    head: { appendChild: () => { dom2.appended++ } },
    documentElement: { appendChild: () => { dom2.appended++ } },
  }
  const noopStorage = { getItem: () => 'en', setItem: () => { throw new Error('should not write') } }
  const fn = new Function('localStorage', 'location', 'document', buildWorkspaceLocaleScript('en'))
  fn(noopStorage, { reload() { throw new Error('should not reload') } }, stubDoc)
  fn(noopStorage, { reload() { throw new Error('should not reload') } }, stubDoc)
  check('hide stylesheet is injected at most once (idempotent)', dom2.appended === 1)
}

// ── B) source guard: ipc.ts + renderer ──────────────────────────────────────
{
  const ipc = readFileSync(join(here, 'ipc.ts'), 'utf8')
  check('ipc.ts imports the locale module', ipc.includes("from './locale'"))
  check('ipc.ts uses workspaceLocaleFor', ipc.includes('workspaceLocaleFor('))
  check('ipc.ts injects buildWorkspaceLocaleScript on load', ipc.includes('executeJavaScript(buildWorkspaceLocaleScript('))
  check('ipc.ts defines the workspace:setLocale channel', ipc.includes("'workspace:setLocale'"))
  check('ipc.ts re-seeds open tabs when the locale changes', /function applyWorkspaceLocale\(/.test(ipc))

  const settings = readFileSync(join(here, '..', '..', 'renderer', 'src', 'state', 'SettingsContext.tsx'), 'utf8')
  check('renderer pushes the app locale to the workspace', settings.includes('workspace.setLocale('))
  assert.ok(ipc.length > 0 && settings.length > 0)
}

console.log(`\nworkspace/locale.selfcheck: ${failed === 0 ? 'ALL PASSED' : failed + ' FAILED'}`)
if (failed) process.exit(1)
