// WHY this selfcheck exists: a Windows run recorded the Language select's
// innerText as `Arabic|Arabic` (and `Japanese|Japanese`) while the same select
// contained exactly ONE `.ant-select-selection-item`. The duplicate was real but
// not a second row: rc-select renders an `aria-live="polite"` span inside
// `.ant-select` carrying the selected label, gated on `mockFocused && !open`, so
// only a focused control contributes a second text node to innerText. This
// selfcheck therefore renders the REAL SettingsPanel under a DOM implementation,
// walks every text node, and counts how many carry the locale's display name —
// unfocused and after focus — for all nine offered locales. The fixed row keeps
// the built-in label empty (`labelRender`) and draws the name once in a sibling
// `<label htmlFor>`, so the count stays 1 in both states and the control still
// has an accessible name.
//
// Run from the repo root:
//   node --import tsx apps/desktop/src/renderer/src/layout/settingsLocaleSingleLabel.selfcheck.mjs
//
// No electron import: the renderer panel is rendered in a linkedom document and
// every main-process API is a stub. The scratch directory is removed in finally.

import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { parseHTML } from 'linkedom'

const scratchDir = mkdtempSync(join(tmpdir(), 'fatiao-locale-label-'))
const CODES = ['zh', 'zh-hant', 'en', 'ja', 'ko', 'ru', 'vi', 'ar', 'es']

let passed = 0
let failed = 0
async function check(name, fn) {
  try {
    await fn()
    passed += 1
    console.log(`ok ${passed} - ${name}`)
  } catch (error) {
    failed += 1
    console.error(`FAIL - ${name}: ${error?.message ?? error}`)
  }
}

/** Resolve a module specifier the way the renderer bundler does for `.ts` import paths. */
async function bootstrapDom() {
  const { window, document } = parseHTML(
    '<!DOCTYPE html><html><body><div id="root"></div></body></html>',
  )
  window.location = { protocol: 'file:', href: 'file:///index.html', origin: 'null' }
  const g = globalThis
  g.window = window
  g.location = window.location
  g.document = document
  g.HTMLElement = window.HTMLElement
  g.Element = window.Element
  g.Node = window.Node
  g.Event = window.Event
  g.MutationObserver = window.MutationObserver
  g.ShadowRoot = class ShadowRoot {}
  g.DocumentFragment = window.DocumentFragment
  g.SVGElement = window.SVGElement
  g.getComputedStyle =
    window.getComputedStyle?.bind(window) ?? (() => ({ getPropertyValue: () => '' }))
  g.requestAnimationFrame = (cb) => setTimeout(() => cb(Date.now()), 0)
  g.cancelAnimationFrame = (id) => clearTimeout(id)
  g.matchMedia = () => ({
    matches: false,
    addEventListener() {},
    removeEventListener() {},
    addListener() {},
    removeListener() {},
  })
  g.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  g.IntersectionObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  Object.defineProperty(g, 'navigator', { value: window.navigator, configurable: true })
  // SettingsContext persists through bare `localStorage`; Node 22 exposes a
  // read-only one, so install a plain store instead of relying on the platform.
  const store = new Map()
  const localStorageStub = {
    getItem: (key) => (store.has(key) ? store.get(key) : null),
    setItem: (key, value) => store.set(key, String(value)),
    removeItem: (key) => store.delete(key),
    clear: () => store.clear(),
    key: (index) => Array.from(store.keys())[index] ?? null,
    get length() {
      return store.size
    },
  }
  Object.defineProperty(g, 'localStorage', { value: localStorageStub, configurable: true })
  try {
    Object.defineProperty(window, 'localStorage', { value: localStorageStub, configurable: true })
  } catch {
    // linkedom may mark the property read-only; the global stub is what matters.
  }
  // Every main-process API the panel touches, answered with an inert success so
  // the panel reaches its first paint without an electron bridge.
  window.api = new Proxy(
    {},
    {
      get: (_target, key) => {
        if (key === 'platform') return 'linux'
        if (key === 'workspace') return { setLocale: async () => ({ ok: true }) }
        return async () => ({ ok: true, value: {} })
      },
    },
  )
  const React = (await import('react')).default
  g.React = React
  return { window, document, React, localStorageStub }
}

/** Every non-empty text node inside root, in document order. */
function textNodes(root) {
  const out = []
  const walker = root.ownerDocument.createTreeWalker(root, 4 /* SHOW_TEXT */)
  let node = walker.nextNode()
  while (node) {
    const value = String(node.nodeValue ?? '').trim()
    if (value) out.push({ value, parentClass: node.parentElement?.className ?? '' })
    node = walker.nextNode()
  }
  return out
}

function occurrencesOf(nodes, text) {
  return nodes.filter((node) => node.value === text).length
}

const { window, document, React, localStorageStub } = await bootstrapDom()
const { createRoot } = await import('react-dom/client')
const { ConfigProvider } = await import('antd')
const { SettingsProvider } = await import('../state/SettingsContext.tsx')
const { localeDisplayName, registerLocaleStrings, resetLocaleOverlays } = await import('../i18n/i18n.ts')
// The panel builds its option list from `listLocales()`, which starts as the two
// base languages and grows as locale packs register. In a running app the host
// locale packs register all nine, which is why the Windows run could select
// Japanese and Arabic at all; the harness registers the same nine so the option
// labels exist instead of falling back to raw codes.
for (const code of CODES) registerLocaleStrings(code, { 'settings.language': 'Language' })
const SettingsPanel = (await import('./SettingsPanel.tsx')).default

try {
  for (const code of CODES) {
    // Seed the persisted settings so the panel starts on this locale, exactly as
    // a user whose UI language is `code` would see it.
    localStorageStub.clear()
    localStorageStub.setItem(
      'fatiao.settings.v1',
      JSON.stringify({ version: 1, theme: 'system', locale: code, agentSandbox: false }),
    )
    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)
    root.render(
      React.createElement(
        ConfigProvider,
        null,
        React.createElement(
          SettingsProvider,
          null,
          React.createElement(SettingsPanel, { tab: 'general', onTabChange: () => {} }),
        ),
      ),
    )
    await new Promise((resolve) => setTimeout(resolve, 250))

    // SettingsProvider already applied this persisted locale to the live UI
    // locale during its own initialization, so the panel and this expectation
    // read the same name. Resolving it AFTER render keeps the expectation tied to
    // what the row is supposed to show.
    const label = localeDisplayName(code)
    const selects = Array.from(container.querySelectorAll('.ant-select'))
    // Prefer the row's own id, but fall back to the single select so a mutated
    // file reports the DUPLICATE it produces instead of a missing-id error.
    const languageSelect = container.querySelector('#ft-settings-locale')?.closest('.ant-select') ?? selects[0]
    const count = () => occurrencesOf(textNodes(container), label)

    await check(`${code}: the panel renders exactly one select (no duplicated language row)`, () => {
      assert.equal(selects.length, 1, `expected 1 select, found ${selects.length}`)
      assert.ok(languageSelect, 'no select rendered at all')
    })

    await check(`${code}: exactly one .ant-select-selection-item inside the row`, () => {
      // This is the node the Windows measurement counted, and it was always one:
      // the duplicate came from the aria-live span, not from a second item.
      const items = languageSelect.querySelectorAll('.ant-select-selection-item')
      assert.equal(items.length, 1, `expected 1 selection item, found ${items.length}`)
    })

    await check(`${code}: the display name appears once while unfocused`, () => {
      const found = count()
      assert.equal(found, 1, `expected 1 "${label}" text node, found ${found}`)
    })

    await check(`${code}: the display name still appears once while focused`, async () => {
      // rc-select mounts its aria-live Polite span on container focus and that
      // span carries the selected label, which is exactly what made the Windows
      // innerText read `label|label`. The span is state-driven, so the count is
      // taken after React has flushed the focus update rather than synchronously.
      languageSelect.dispatchEvent(new window.Event('focusin', { bubbles: true }))
      await new Promise((resolve) => setTimeout(resolve, 80))
      const live = languageSelect.querySelector('[aria-live]')
      const found = count()
      assert.equal(
        found,
        1,
        `expected 1 "${label}" text node while focused, found ${found}` +
          (live ? ` (aria-live span text ${JSON.stringify(live.textContent)})` : ' (no aria-live span)'),
      )
    })

    await check(`${code}: the row still exposes the name as the control's label`, () => {
      const labelEl = container.querySelector('label[for="ft-settings-locale"]')
      assert.ok(labelEl, 'no <label for="ft-settings-locale"> in the row')
      assert.equal(labelEl.textContent.trim(), label)
      const input = container.querySelector('input#ft-settings-locale')
      assert.ok(input, 'the select no longer carries id ft-settings-locale on its input')
    })

    writeFileSync(
      join(scratchDir, `${code}.html`),
      `<!-- focused-state dump for ${code} -->\n${container.innerHTML}\n`,
    )
    root.unmount()
    container.remove()
  }

  console.log(
    `settingsLocaleSingleLabel.selfcheck: ${passed} passed, ${failed} failed, ` +
      `${passed + failed} assertions across ${CODES.length} locales`,
  )
  if (failed > 0) process.exitCode = 1
} finally {
  resetLocaleOverlays()
  rmSync(scratchDir, { recursive: true, force: true })
}
