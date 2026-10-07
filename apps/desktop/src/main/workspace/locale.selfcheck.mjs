#!/usr/bin/env node
/**
 * workspace/locale.selfcheck.mjs — R3+R5 gate: the app language AND theme seed the
 * slides editor, and the editor chrome the app owns is hidden.
 *
 * Run: node --import tsx apps/desktop/src/main/workspace/locale.selfcheck.mjs
 *
 * Two-pronged (the real wiring lives in electron-bound `ipc.ts`):
 *   A) PURE: `workspaceLocaleFor` maps zh* → 'zh-CN', every other tag → 'en';
 *      `workspaceThemeFor` maps only 'light' to light. The injected script
 *      writes both keys, reloads once when either changed, and carries the four
 *      hide rules (language / theme / Download / Copy link + version badge).
 *   B) SOURCE GUARD: `ipc.ts` installs the script on every tab load and re-seeds
 *      every open workspace tab when the app language or theme changes; the
 *      renderer pushes both on mount and on change.
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const {
  workspaceLocaleFor,
  workspaceThemeFor,
  buildWorkspaceLocaleScript,
  editorChromeHideCss,
  EDITOR_LOCALE_STORAGE_KEY,
  EDITOR_THEME_STORAGE_KEY,
  LANGUAGE_TOGGLE_ARIA_LABELS,
  THEME_TOGGLE_ARIA_LABELS,
  DOWNLOAD_ARIA_LABELS,
  COPY_LINK_ARIA_LABELS,
  VERSION_BADGE_SELECTOR,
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

// ── A) theme mapping (R5) ───────────────────────────────────────────────────
check('light → light', workspaceThemeFor('light') === 'light')
check('dark → dark', workspaceThemeFor('dark') === 'dark')
check('undefined → dark (app default backdrop)', workspaceThemeFor(undefined) === 'dark')
check('system (never passed) → dark', workspaceThemeFor('system') === 'dark')

// The hide loops below iterate the exported lists, so an accidentally emptied
// list would silently skip its checks — pin the sizes.
check('language labels cover en + zh-CN', LANGUAGE_TOGGLE_ARIA_LABELS.length === 2)
check('theme labels cover all 4 editor locales', THEME_TOGGLE_ARIA_LABELS.length === 4)
check('download labels cover all 4 editor locales', DOWNLOAD_ARIA_LABELS.length === 4)
check('copy-link labels cover all 4 editor locales', COPY_LINK_ARIA_LABELS.length === 4)

// ── A) injected script, executed against stubs ──────────────────────────────
function makeDocument(dom) {
  return {
    getElementById: (id) => (dom.style && dom.style.id === id ? dom.style : null),
    createElement: () => {
      const el = {
        id: '',
        set textContent(v) {
          dom.css = v
        },
      }
      dom.style = el
      return el
    },
    head: { appendChild: () => { dom.appended++ } },
    documentElement: { appendChild: () => { dom.appended++ } },
  }
}

/** Run the injected script against a keyed localStorage stub. */
function runScript(script, seed = {}) {
  const store = new Map(Object.entries(seed))
  const setCalls = []
  const localStorage = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => {
      setCalls.push([k, v])
      store.set(k, v)
    },
  }
  const location = {
    reloads: 0,
    reload() {
      this.reloads++
    },
  }
  const dom = { style: null, appended: 0, css: '' }
  // eslint-disable-next-line no-new-func
  new Function('localStorage', 'location', 'document', script)(localStorage, location, makeDocument(dom))
  return { store, setCalls, location, dom }
}

{
  const css = editorChromeHideCss()
  const script = buildWorkspaceLocaleScript('zh-CN', 'dark')
  check('script targets open-slide:locale', script.includes(EDITOR_LOCALE_STORAGE_KEY))
  check('script targets the next-themes key', script.includes(EDITOR_THEME_STORAGE_KEY))
  check('script references localStorage.setItem', script.includes('localStorage.setItem'))
  check('script reloads when a stored value changed', script.includes('location.reload()'))
  check('script injects a hide stylesheet', script.includes('display:none !important'))

  // R5: four chrome pieces hidden — language, theme, Download, Copy link, version.
  for (const label of LANGUAGE_TOGGLE_ARIA_LABELS) {
    check(`hide rule matches language aria-label "${label}"`, script.includes(`aria-label=\\"${label}\\"`))
  }
  for (const label of THEME_TOGGLE_ARIA_LABELS) {
    check(`hide rule matches theme aria-label "${label}"`, script.includes(`aria-label=\\"${label}\\"`))
  }
  for (const label of DOWNLOAD_ARIA_LABELS) {
    check(`hide rule matches download aria-label "${label}"`, script.includes(`aria-label=\\"${label}\\"`))
  }
  for (const label of COPY_LINK_ARIA_LABELS) {
    check(`hide rule matches copy-link aria-label "${label}"`, script.includes(`aria-label=\\"${label}\\"`))
  }
  check('hide rule matches the version badge', css.includes(VERSION_BADGE_SELECTOR))

  const zh = runScript(script, {})
  check(
    'zh-CN/dark: writes both keys',
    JSON.stringify(zh.setCalls) ===
      JSON.stringify([
        [EDITOR_LOCALE_STORAGE_KEY, 'zh-CN'],
        [EDITOR_THEME_STORAGE_KEY, 'dark'],
      ]),
  )
  check('zh-CN/dark: reloads exactly once when seeded', zh.location.reloads === 1)

  const en = runScript(buildWorkspaceLocaleScript('en', 'light'), {
    [EDITOR_LOCALE_STORAGE_KEY]: 'en',
    [EDITOR_THEME_STORAGE_KEY]: 'dark',
  })
  check(
    'locale unchanged / theme changed: writes only the theme',
    JSON.stringify(en.setCalls) === JSON.stringify([[EDITOR_THEME_STORAGE_KEY, 'light']]),
  )
  check('locale unchanged / theme changed: reloads once', en.location.reloads === 1)

  const both = runScript(buildWorkspaceLocaleScript('en', 'dark'), {
    [EDITOR_LOCALE_STORAGE_KEY]: 'en',
    [EDITOR_THEME_STORAGE_KEY]: 'dark',
  })
  check('both already stored: no write / no reload', both.setCalls.length === 0 && both.location.reloads === 0)
  check(
    'both already stored: hide stylesheet injected once',
    both.dom.appended === 1 && both.dom.css.includes('aria-label="Change language"'),
  )
  check('hide css covers the zh language label', both.dom.css.includes('aria-label="切换语言"'))

  const noTheme = runScript(buildWorkspaceLocaleScript('zh-CN'), {})
  check(
    'theme omitted: only the locale key is written',
    JSON.stringify(noTheme.setCalls) === JSON.stringify([[EDITOR_LOCALE_STORAGE_KEY, 'zh-CN']]),
  )

  // Idempotence: a second run in the same document must not append again.
  const dom2 = { style: null, appended: 0, css: '' }
  const noopStorage = { getItem: () => 'en', setItem: () => { throw new Error('should not write') } }
  const fn = new Function('localStorage', 'location', 'document', buildWorkspaceLocaleScript('en'))
  fn(noopStorage, { reload() { throw new Error('should not reload') } }, makeDocument(dom2))
  fn(noopStorage, { reload() { throw new Error('should not reload') } }, makeDocument(dom2))
  check('hide stylesheet is injected at most once (idempotent)', dom2.appended === 1)
}

// ── B) source guard: ipc.ts + renderer ──────────────────────────────────────
{
  const ipc = readFileSync(join(here, 'ipc.ts'), 'utf8')
  check('ipc.ts imports the locale module', ipc.includes("from './locale'"))
  check('ipc.ts uses workspaceLocaleFor', ipc.includes('workspaceLocaleFor('))
  check('ipc.ts uses workspaceThemeFor', ipc.includes('workspaceThemeFor('))
  check('ipc.ts injects buildWorkspaceLocaleScript on load', ipc.includes('executeJavaScript(buildWorkspaceLocaleScript('))
  check(
    'ipc.ts passes the theme into the injected script',
    ipc.includes('buildWorkspaceLocaleScript(workspaceLocaleTarget, workspaceThemeTarget)'),
  )
  check('ipc.ts defines the workspace:setLocale channel', ipc.includes("'workspace:setLocale'"))
  check('ipc.ts re-seeds open tabs when the locale changes', /function applyWorkspaceLocale\(/.test(ipc))
  check('ipc.ts accepts an optional theme on setLocale', /SetLocaleParams[\s\S]{0,200}theme:\s*z\.enum/.test(ipc))

  const settings = readFileSync(join(here, '..', '..', 'renderer', 'src', 'state', 'SettingsContext.tsx'), 'utf8')
  check('renderer pushes the app locale to the workspace', /workspace[\s\S]{0,120}\.setLocale\(/.test(settings))
  check(
    'renderer pushes the resolved theme too',
    /workspace[\s\S]{0,120}setLocale\(\{[\s\S]{0,80}theme:\s*effectiveTheme/.test(settings),
  )
  assert.ok(ipc.length > 0 && settings.length > 0)
}

console.log(`\nworkspace/locale.selfcheck: ${failed === 0 ? 'ALL PASSED' : failed + ' FAILED'}`)
if (failed) process.exit(1)
