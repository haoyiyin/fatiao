#!/usr/bin/env node
/**
 * workspace/locale.selfcheck.mjs — R3+R5+R7 gate: the app language AND theme seed
 * the slides editor, and the editor chrome the app owns is masked.
 *
 * Run: node --import tsx apps/desktop/src/main/workspace/locale.selfcheck.mjs
 *
 * Three-pronged (the real wiring lives in electron-bound `ipc.ts`):
 *   A) PURE: `workspaceLocaleFor` maps zh* → 'zh-CN', every other tag → 'en';
 *      `workspaceThemeFor` maps only 'light' to light. The injected script
 *      writes both keys, reloads once when either changed, and carries the hide rules.
 *   B) CHROME MASK (R7): the item classifier hides the agent badge, Copy link and
 *      the HTML / raster-image export items, and tags PDF / PPTX for rerouting —
 *      proven by running the generated classifier AND the full injected script
 *      against a mini-DOM stub (no jsdom). Includes the narrow-window surfaces
 *      (`[role="menuitem"]` / `[cmdk-item]`, which carry no aria-label).
 *   C) SOURCE GUARD: `ipc.ts` installs the script on every tab load, re-seeds on
 *      language/theme change, parses the page export marker into the SAME host
 *      export path, and gates the in-page items on the dev-server ready state.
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
  buildWorkspaceRafFallbackSource,
  buildWorkspaceRafFallbackScript,
  RAF_FALLBACK_TIMEOUT_MS,
  buildWorkspaceExportStateScript,
  buildMenuItemClassifierSource,
  buildBrandRewriterSource,
  buildBrandPrefixRewriterSource,
  buildLogoHiderSource,
  brandReplacementFor,
  normalizeBrandText,
  isEditorBrandText,
  editorChromeHideCss,
  EDITOR_BRAND_TEXT,
  EDITOR_BRAND_TEXT_ZH,
  EDITOR_BRAND_TEXT_EN,
  EDITOR_BRAND_LEADING_PATTERN,
  BRAND_CHROME_SELECTOR,
  BRAND_CONTENT_EXCLUDE_SELECTOR,
  BRAND_OVERLAY_CHROME_SELECTOR,
  BRAND_LOGO_POSITION_SELECTOR,
  EDITOR_LOCALE_STORAGE_KEY,
  FATIAO_LOCALE_STORAGE_KEY,
  FATIAO_STORAGE_PREFIX,
  VENDOR_STORAGE_PREFIX,
  EDITOR_MIRRORED_STORAGE_SUFFIXES,
  UPDATE_CHECK_PATH,
  UPDATE_PACKAGE_PATH,
  UPDATE_AVAILABLE_LABELS,
  UPDATE_PACKAGE_LABELS,
  isUpdateAvailableText,
  buildUpdateFetchGuardSource,
  buildStorageSeedSource,
  EDITOR_THEME_STORAGE_KEY,
  EDITOR_MENU_SCAN_SELECTOR,
  FATIAO_EXPORT_CONSOLE_PREFIX,
  FATIAO_EXPORT_ITEM_ATTR,
  FATIAO_EXPORT_STATE_ATTR,
  FATIAO_HIDDEN_ATTR,
  LANGUAGE_TOGGLE_ARIA_LABELS,
  THEME_TOGGLE_ARIA_LABELS,
  COPY_LINK_ARIA_LABELS,
  LOGO_SEARCH_LABELS,
  DOWNLOAD_ARIA_LABELS,
  DOWNLOAD_TRIGGER_DISPLAY,
  buildDownloadTriggerShowerSource,
  AGENT_BADGE_LABELS,
  EXPORT_HTML_LABELS,
  EXPORT_IMAGE_LABELS,
  EXPORT_PDF_LABELS,
  EXPORT_PPTX_LABELS,
  VERSION_BADGE_SELECTOR,
} = await import('./locale.ts')
const { buildWorkspaceTitleScript, WORKSPACE_DOCUMENT_TITLE } = await import('./workspaceTitle.ts')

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
check('language labels cover aria + short title for all 4 editor locales', LANGUAGE_TOGGLE_ARIA_LABELS.length === 8)
check('theme labels cover aria + short title for all 4 editor locales', THEME_TOGGLE_ARIA_LABELS.length === 8)
check('copy-link labels cover all 4 editor locales', COPY_LINK_ARIA_LABELS.length === 4)
check('logo-search labels cover all 4 editor locales', LOGO_SEARCH_LABELS.length === 4)
check('download labels cover all 4 editor locales', DOWNLOAD_ARIA_LABELS.length === 4)
check('agent badge labels cover en + zh-CN + zh-TW + ja', AGENT_BADGE_LABELS.length === 8)
check('HTML export labels cover all 4 editor locales', EXPORT_HTML_LABELS.length === 4)
check('image-PPTX labels cover all 4 editor locales', EXPORT_IMAGE_LABELS.length === 4)
check('PDF export labels cover all 4 editor locales', EXPORT_PDF_LABELS.length === 4)
check('PPTX export labels cover all 4 editor locales', EXPORT_PPTX_LABELS.length === 4)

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
  check('script targets fatiao-slides:locale (canonical)', script.includes(FATIAO_LOCALE_STORAGE_KEY))
  check('script targets the next-themes key', script.includes(EDITOR_THEME_STORAGE_KEY))
  check('script references localStorage.setItem', script.includes('localStorage.setItem'))
  check('script reloads when a stored value changed', script.includes('location.reload()'))
  check('script injects a hide stylesheet', script.includes('display:none !important'))
  check('separator pass also covers the ⌘K palette', script.includes('[cmdk-separator]'))

  // R5/R7: chrome hidden outright — language, theme, Copy link, version badge.
  for (const label of LANGUAGE_TOGGLE_ARIA_LABELS) {
    check(`hide rule matches language aria-label "${label}"`, script.includes(`aria-label=\\"${label}\\"`))
  }
  for (const label of THEME_TOGGLE_ARIA_LABELS) {
    check(`hide rule matches theme aria-label "${label}"`, script.includes(`aria-label=\\"${label}\\"`))
  }
  for (const label of COPY_LINK_ARIA_LABELS) {
    check(`hide rule matches copy-link aria-label "${label}"`, script.includes(`aria-label=\\"${label}\\"`))
  }
  check('hide rule matches the version badge', css.includes(VERSION_BADGE_SELECTOR))
  // R10b: brand lockup logo hidden by src identity, never by a blanket img rule.
  check('R10b: css hides the logo by src identity', css.includes(`img[src*="${EDITOR_BRAND_TEXT}" i]`))
  check('R10b: css has no blanket img hide rule', !/(^|,)\s*img\s*\{/.test(css) && !css.includes('img{display:none'))
  // R11b reverts R11: the Download (⬇) trigger stays VISIBLE in every locale. The
  // app hides only the HTML / image items INSIDE the menu it opens (classifier
  // section below) and reroutes PDF / PPTX. The trigger aria-labels must NOT be
  // in the hide stylesheet.
  for (const label of DOWNLOAD_ARIA_LABELS) {
    const needle = ['aria-label=', String.fromCharCode(92), '"', label, String.fromCharCode(92), '"'].join('')
    check(`download trigger "${label}" is NOT hidden (⬇ trigger stays visible)`, !script.includes(needle))
  }
  // R13: not being in the hide stylesheet is not enough — the third-party
  // `hidden md:inline-flex` class hides the trigger whenever the workspace panel
  // is narrower than `md` (768px), which is the normal case. The script therefore
  // force-shows it by its exact labels; the shower is scoped to aria-label ONLY.
  check('R13: script wires the ⬇ trigger shower', script.includes('showFatiaoDownloadTriggers(root,'))
  check(
    'R13: script carries the exact download label list',
    script.includes(JSON.stringify(DOWNLOAD_ARIA_LABELS)),
  )
  const shower = buildDownloadTriggerShowerSource()
  check(
    'R13: shower matches by aria-label only (no container / class rule)',
    shower.includes(`querySelectorAll('button[aria-label]')`) && !/\[class/.test(shower),
  )

  // R7: readiness gate + hidden-item stylesheet.
  check('css hides tagged chrome elements', css.includes(`[${FATIAO_HIDDEN_ATTR}]{display:none !important;}`))
  check(
    'css disables the rerouted items unless the host says ready',
    css.includes(`html:not([${FATIAO_EXPORT_STATE_ATTR}="ready"]) [${FATIAO_EXPORT_ITEM_ATTR}]`),
  )

  const zh = runScript(script, {})
  check(
    'zh-CN/dark: writes canonical locale, vendor locale, then theme',
    JSON.stringify(zh.setCalls) ===
      JSON.stringify([
        [FATIAO_LOCALE_STORAGE_KEY, 'zh-CN'],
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
    'locale unchanged / theme changed: mirrors canonical locale then writes theme',
    JSON.stringify(en.setCalls) ===
      JSON.stringify([
        [FATIAO_LOCALE_STORAGE_KEY, 'en'],
        [EDITOR_THEME_STORAGE_KEY, 'light'],
      ]),
  )
  check('locale unchanged / theme changed: reloads once', en.location.reloads === 1)

  const both = runScript(buildWorkspaceLocaleScript('en', 'dark'), {
    [FATIAO_LOCALE_STORAGE_KEY]: 'en',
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
    'theme omitted: only the locale keys are written (canonical + vendor)',
    JSON.stringify(noTheme.setCalls) ===
      JSON.stringify([
        [FATIAO_LOCALE_STORAGE_KEY, 'zh-CN'],
        [EDITOR_LOCALE_STORAGE_KEY, 'zh-CN'],
      ]),
  )

  // Idempotence: a second run in the same document must not append again.
  const dom2 = { style: null, appended: 0, css: '' }
  const noopStorage = { getItem: () => 'en', setItem: () => { throw new Error('should not write') } }
  const fn = new Function('localStorage', 'location', 'document', buildWorkspaceLocaleScript('en'))
  fn(noopStorage, { reload() { throw new Error('should not reload') } }, makeDocument(dom2))
  check('hide stylesheet is injected at most once (idempotent)', dom2.appended === 1)
}

// ── B) item classifier: hide / tag decision ─────────────────────────────────
{
  // eslint-disable-next-line no-new-func
  const classify = new Function(`${buildMenuItemClassifierSource()}; return classifyFatiaoItem;`)()
  check('classifier: agent badge (en) hides', JSON.stringify(classify('Agent connected')) === '{"hide":true}')
  check('classifier: agent badge (zh) hides', JSON.stringify(classify('Agent 已连接')) === '{"hide":true}')
  check('classifier: agent disconnected hides', JSON.stringify(classify('Agent 已断开')) === '{"hide":true}')
  check('classifier: copy link (en) hides', JSON.stringify(classify('Copy link')) === '{"hide":true}')
  check('classifier: copy link (zh) hides', JSON.stringify(classify('复制链接')) === '{"hide":true}')
  check('classifier: updatePackage (en) hides', JSON.stringify(classify('Update')) === '{"hide":true}')
  check('classifier: updatePackage (zh) hides', JSON.stringify(classify('更新')) === '{"hide":true}')
  check('classifier: updateAvailable (en template) hides', JSON.stringify(classify('open-slide {version} is available')) === '{"hide":true}')
  check('classifier: updateAvailable (en rendered) hides', JSON.stringify(classify('open-slide 2.0.1 is available')) === '{"hide":true}')
  check('classifier: updateAvailable (zh-CN rendered) hides', JSON.stringify(classify('open-slide 2.0.1 已发布')) === '{"hide":true}')
  for (const label of LOGO_SEARCH_LABELS) {
    check(`classifier: logo-search entry "${label}" hides`, JSON.stringify(classify(label)) === '{"hide":true}')
  }
  check('classifier: HTML export (en) hides', JSON.stringify(classify('Export as HTML')) === '{"hide":true}')
  check('classifier: HTML export (zh) hides', JSON.stringify(classify('导出为 HTML')) === '{"hide":true}')
  check('classifier: image PPTX (zh) hides', JSON.stringify(classify('导出图片 PPTX')) === '{"hide":true}')
  check('classifier: PDF export (en) routes', JSON.stringify(classify('Export as PDF')) === '{"export":"pdf"}')
  check('classifier: PDF export (zh) routes', JSON.stringify(classify('导出为 PDF')) === '{"export":"pdf"}')
  check('classifier: PPTX export (zh) routes', JSON.stringify(classify('导出 PPTX')) === '{"export":"pptx"}')
  check('classifier: whitespace collapse tolerated', JSON.stringify(classify('  Export   as   PDF ')) === '{"export":"pdf"}')
  check('classifier: unrelated item untouched', classify('Present') === null)
  check('classifier: empty untouched', classify('') === null)
  check(
    'classifier covers both wide-menu and narrow/⌘K containers',
    EDITOR_MENU_SCAN_SELECTOR.includes('[role="menuitem"]') &&
      EDITOR_MENU_SCAN_SELECTOR.includes('[cmdk-item]'),
  )
}

// ── B) full mask against a mini-DOM: hide + tag + reroute + readiness ───────
{
  const makeEl = (text) => {
    const attrs = new Map()
    const el = {
      textContent: text,
      style: {},
      previousElementSibling: null,
      nextElementSibling: null,
      setAttribute: (k, v) => attrs.set(k, v),
      getAttribute: (k) => (attrs.has(k) ? attrs.get(k) : null),
      closest: (sel) => (sel.includes(FATIAO_EXPORT_ITEM_ATTR) && attrs.has(FATIAO_EXPORT_ITEM_ATTR) ? el : null),
    }
    return el
  }
  const nodes = {
    cmd: makeEl('Run command'),
    copy: makeEl('复制链接'),
    html: makeEl('导出为 HTML'),
    pdf: makeEl('导出为 PDF'),
    sep1: makeEl(''),
    pptx: makeEl('导出 PPTX'),
    image: makeEl('导出图片 PPTX'),
    agent: makeEl('Agent 已连接'),
  }
  // Order the separator neighbours: [copy, sep1, html].
  nodes.sep1.previousElementSibling = nodes.copy
  nodes.sep1.nextElementSibling = nodes.html
  const all = [nodes.cmd, nodes.copy, nodes.html, nodes.pdf, nodes.sep1, nodes.pptx, nodes.image, nodes.agent]
  const seps = [nodes.sep1]

  const listeners = {}
  const stateAttrs = new Map()
  const logs = []
  const documentStub = {
    documentElement: {
      getAttribute: (k) => (stateAttrs.has(k) ? stateAttrs.get(k) : null),
      setAttribute: (k, v) => stateAttrs.set(k, v),
    },
    getElementById: () => null,
    createElement: () => ({ id: '', set textContent(_v) {} }),
    head: { appendChild() {} },
    querySelectorAll: (sel) => (sel.includes('separator') ? seps : all),
    addEventListener: (type, fn, capture) => {
      listeners[type] = { fn, capture }
    },
    dispatchEvent: () => {},
  }
  const windowStub = { requestAnimationFrame: (fn) => fn(), __fatiaoEditorChrome: false }
  class MutationObserverStub {
    constructor(cb) {
      this.cb = cb
    }
    observe() {}
  }
  const consoleStub = { log: (...args) => logs.push(args.join(' ')) }
  class KeyboardEventStub {
    constructor() {}
  }
  const localStorageStub = { getItem: () => 'en', setItem: () => {} }

  // eslint-disable-next-line no-new-func
  new Function(
    'localStorage',
    'location',
    'document',
    'window',
    'MutationObserver',
    'requestAnimationFrame',
    'console',
    'KeyboardEvent',
    buildWorkspaceLocaleScript('zh-CN', 'dark'),
  )(
    localStorageStub,
    { reload() {} },
    documentStub,
    windowStub,
    MutationObserverStub,
    windowStub.requestAnimationFrame,
    consoleStub,
    KeyboardEventStub,
  )

  check('mask: agent badge hidden', nodes.agent.style.display === 'none' && nodes.agent.getAttribute(FATIAO_HIDDEN_ATTR) === '1')
  check('mask: Copy link item hidden (narrow/⌘K)', nodes.copy.style.display === 'none')
  check('mask: HTML export hidden', nodes.html.style.display === 'none')
  check('mask: image export hidden', nodes.image.style.display === 'none')
  check('mask: PDF item tagged (not hidden)', nodes.pdf.getAttribute(FATIAO_EXPORT_ITEM_ATTR) === 'pdf' && !nodes.pdf.style.display)
  check('mask: PPTX item tagged (not hidden)', nodes.pptx.getAttribute(FATIAO_EXPORT_ITEM_ATTR) === 'pptx' && !nodes.pptx.style.display)
  check('mask: separator next to a hidden item is hidden', nodes.sep1.style.display === 'none')
  check('mask: installs one capture click listener', listeners.click && listeners.click.capture === true)

  const click = (el) => listeners.click.fn({ target: el, preventDefault() {}, stopPropagation() {} })
  stateAttrs.set(FATIAO_EXPORT_STATE_ATTR, 'ready')
  click(nodes.pdf)
  click(nodes.pptx)
  click(nodes.html)
  click(nodes.cmd)
  check(
    'mask: ready items signal the host with one marker per format',
    logs[0] === `${FATIAO_EXPORT_CONSOLE_PREFIX}pdf` && logs[1] === `${FATIAO_EXPORT_CONSOLE_PREFIX}pptx`,
  )
  check('mask: hidden / unrelated items never signal', logs.length === 2)

  stateAttrs.set(FATIAO_EXPORT_STATE_ATTR, 'off')
  click(nodes.pdf)
  check('mask: not-ready items are inert (no third-party fallthrough, no signal)', logs.length === 2)

  // The readiness push script only writes the attribute.
  const readyScript = buildWorkspaceExportStateScript('ready')
  stateAttrs.set(FATIAO_EXPORT_STATE_ATTR, 'off')
  // eslint-disable-next-line no-new-func
  new Function('document', readyScript)(documentStub)
  check('readiness script writes the ready attribute', stateAttrs.get(FATIAO_EXPORT_STATE_ATTR) === 'ready')
}

assert.ok(editorChromeHideCss().length > 0)

// ── D) brand rewrite: chrome renamed / content untouched / idempotent ────────
{
  // Pure predicates (shared with the injected script's source).
  check('brand: exact match (en)', isEditorBrandText('open-slide'))
  check('brand: case-insensitive', isEditorBrandText('Open-Slide'))
  check('brand: space form', isEditorBrandText('open slide'))
  check('brand: underscore form', isEditorBrandText('OPEN_SLIDE'))
  check('brand: surrounding whitespace', isEditorBrandText('  open-slide  '))
  check('brand: contains-only is NOT a match', !isEditorBrandText('open-slide is great'))
  check('brand: prefix is NOT a match', !isEditorBrandText('openslides'))
  check('brand: empty is NOT a match', !isEditorBrandText(''))
  check('brand normalize strips separators', normalizeBrandText('Open_Slide') === 'openslide')
  check(
    'brand replacement follows the locale',
    brandReplacementFor('zh-CN') === EDITOR_BRAND_TEXT_ZH &&
      brandReplacementFor('en') === EDITOR_BRAND_TEXT_EN,
  )
  check('brand chrome selector targets headings/header/footer/aside/nav', /h1/.test(BRAND_CHROME_SELECTOR) && /aside/.test(BRAND_CHROME_SELECTOR))
  check(
    'brand content selector excludes canvas/slide-loc/os-page/os-stage/pre/code',
    ['data-osd-canvas', 'data-slide-loc', '.os-page', '.os-stage', 'pre', 'code'].every((s) =>
      BRAND_CONTENT_EXCLUDE_SELECTOR.includes(s),
    ),
  )
  check(
    'R10b: brand content selector excludes <a> (gallery card titles are links)',
    BRAND_CONTENT_EXCLUDE_SELECTOR.split(',').includes('a'),
  )
  check(
    'R10b: leading pattern is anchored/separator-tolerant, not a bare contains',
    EDITOR_BRAND_LEADING_PATTERN === 'open[\\s\\-_]*slide',
  )
  check('R10b: overlay chrome selector is the pinned tooltip slot', BRAND_OVERLAY_CHROME_SELECTOR === '[data-slot="tooltip-content"]')
  check(
    'R10b: logo position fallback covers aside/header/nav only',
    ['aside', 'header', 'nav'].every((s) => BRAND_LOGO_POSITION_SELECTOR.includes(s)) &&
      !BRAND_LOGO_POSITION_SELECTOR.includes('main'),
  )

  const makeEl = (tag, text, opts = {}) => {
    const tn = { nodeType: 3, nodeValue: text, nextSibling: null }
    const children = opts.children || []
    const el = {
      nodeType: 1,
      tagName: tag.toUpperCase(),
      style: {},
      children,
      childNodes: children.length ? children : [tn],
      firstChild: children.length ? children[0] : tn,
      _content: opts.content === true,
      _parent: opts.parent || null,
      closest() {
        let n = el
        while (n) {
          if (n._content) return n
          n = n._parent
        }
        return null
      },
      get textContent() {
        return el.childNodes.map((c) => (c.nodeType === 3 ? c.nodeValue : c.textContent || '')).join('')
      },
      set textContent(v) {
        const next = { nodeType: 3, nodeValue: v, nextSibling: null }
        el.childNodes = [next]
        el.children = []
        el.firstChild = next
      },
    }
    return el
  }

  /** Fresh graph per run, so the two-language cases do not share state. */
  function buildChrome() {
    const sidebarH1 = makeEl('h1', EDITOR_BRAND_TEXT)
    const spacedH1 = makeEl('h1', '  Open Slide  ')
    const containsHeader = makeEl('header', 'open-slide is a tool')
    const bodySpan = makeEl('span', EDITOR_BRAND_TEXT)
    const page = makeEl('div', '', { content: true })
    const contentH1 = makeEl('h1', EDITOR_BRAND_TEXT, { parent: page })
    const canvas = makeEl('div', '', { content: true })
    const canvasH1 = makeEl('h1', EDITOR_BRAND_TEXT, { parent: canvas })
    const chrome = [sidebarH1, spacedH1, containsHeader, contentH1, canvasH1]
    let created = 0
    const root = {
      querySelectorAll: (sel) => (sel.includes('h1') ? chrome : []),
      createElement: () => {
        created++
        return { nodeType: 1, id: '', set textContent(_v) {} }
      },
    }
    return { root, chrome, sidebarH1, spacedH1, containsHeader, bodySpan, contentH1, canvasH1, createdCount: () => created }
  }

  const rewrite = new Function(`${buildBrandRewriterSource()}; return rewriteFatiaoBrand;`)()

  const zh = buildChrome()
  rewrite(zh.root, EDITOR_BRAND_TEXT_ZH)
  check('brand(zh): sidebar h1 renamed', zh.sidebarH1.textContent === EDITOR_BRAND_TEXT_ZH)
  check('brand(zh): whitespace/hyphen-insensitive h1 renamed', zh.spacedH1.textContent === EDITOR_BRAND_TEXT_ZH)
  check('brand(zh): contains-only header untouched', zh.containsHeader.textContent === 'open-slide is a tool')
  check('brand(zh): slide-canvas content untouched', zh.contentH1.textContent === EDITOR_BRAND_TEXT)
  check('brand(zh): card-thumbnail content untouched', zh.canvasH1.textContent === EDITOR_BRAND_TEXT)
  check('brand(zh): non-chrome span untouched', zh.bodySpan.textContent === EDITOR_BRAND_TEXT)
  check('brand: never creates elements', zh.createdCount() === 0)

  // Idempotence: a second pass changes nothing and keeps the SAME text node.
  const keptNode = zh.sidebarH1.firstChild
  rewrite(zh.root, EDITOR_BRAND_TEXT_ZH)
  check('brand: second pass is a no-op', keptNode.nodeValue === EDITOR_BRAND_TEXT_ZH && zh.sidebarH1.firstChild === keptNode)
  check('brand: second pass creates no elements', zh.createdCount() === 0)

  const en = buildChrome()
  rewrite(en.root, EDITOR_BRAND_TEXT_EN)
  check('brand(en): sidebar h1 renamed to the English brand', en.sidebarH1.textContent === EDITOR_BRAND_TEXT_EN)
  check('brand(en): content still untouched', en.contentH1.textContent === EDITOR_BRAND_TEXT)

  // Wiring: the injected script carries the rewriter + the locale replacement.
  const zhScript = buildWorkspaceLocaleScript('zh-CN', 'dark')
  const enScript = buildWorkspaceLocaleScript('en', 'dark')
  check('script wires the brand rewriter', zhScript.includes('rewriteFatiaoBrand(root, BRAND_REPLACEMENT)'))
  check('script carries the zh brand replacement', zhScript.includes(JSON.stringify(EDITOR_BRAND_TEXT_ZH)))
  check('script carries the en brand replacement', enScript.includes(JSON.stringify(EDITOR_BRAND_TEXT_EN)))
  check('script observes characterData (re-assert after in-place text edits)', zhScript.includes('characterData: true'))
}

// ── C) source guard: ipc.ts + renderer ──────────────────────────────────────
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

  // R7 bridge: the page marker must reach the SAME export implementation.
  check('ipc.ts parses the page export console marker', ipc.includes('FATIAO_EXPORT_CONSOLE_PREFIX'))
  check('ipc.ts pushes the export result to the renderer', ipc.includes('WORKSPACE_EXPORT_RESULT_CHANNEL'))
  check('ipc.ts pushes the export start to the renderer', ipc.includes('WORKSPACE_EXPORT_STARTED_CHANNEL'))
  check(
    'ipc.ts routes BOTH triggers through one export function',
    (ipc.match(/performWorkspaceExport\(/g) || []).length >= 3,
  )
  // Readiness: only a ready dev-server state may enable the in-page items.
  check(
    'ipc.ts gates the in-page export on the ready state',
    /pushExportState\(key,\s*state\.status === 'ready' \? 'ready' : 'off'\)/.test(ipc),
  )
  check('ipc.ts writes the readiness attribute into the page', ipc.includes('buildWorkspaceExportStateScript('))
  check('ipc.ts attaches the console listener once per tab', /titlePinnedTabs\.has\(tabId\)/.test(ipc))

  const preload = readFileSync(join(here, '..', '..', 'preload', 'index.ts'), 'utf8')
  check('preload exposes workspace.onExportResult', preload.includes("'workspace:exportResult'"))
  check('preload exposes workspace.onExportStarted', preload.includes("'workspace:exportStarted'"))

  const panel = readFileSync(join(here, '..', '..', 'renderer', 'src', 'output', 'WorkspacePanel.tsx'), 'utf8')
  check('renderer panel subscribes to the page export result', panel.includes('onExportResult'))
  check('renderer panel subscribes to the page export start', panel.includes('onExportStarted'))

  const settings = readFileSync(join(here, '..', '..', 'renderer', 'src', 'state', 'SettingsContext.tsx'), 'utf8')
  check('renderer pushes the app locale to the workspace', /workspace[\s\S]{0,120}\.setLocale\(/.test(settings))
  check(
    'renderer pushes the resolved theme too',
    /workspace[\s\S]{0,120}setLocale\(\{[\s\S]{0,80}theme:\s*effectiveTheme/.test(settings),
  )
  assert.ok(ipc.length > 0 && settings.length > 0)
}

// ── E) R10b: logo <img> identity + brand-prefix tooltip ──────────────────────
{
  /** Tiny selector matcher: tag / .class / [attr] / [attr="value"] / *. */
  function matchesSimple(el, sel) {
    const p = sel.trim()
    if (!p) return false
    if (p === '*') return el.nodeType === 1
    if (p.startsWith('[')) {
      const m = p.match(/^\[([^\]=]+)(?:=(["']?)(.*?)\2)?\]$/)
      if (!m) return false
      return m[3] === undefined ? el.hasAttribute(m[1]) : el.getAttribute(m[1]) === m[3]
    }
    if (p.startsWith('.')) return el.classes.includes(p.slice(1))
    return el.tagName === p.toUpperCase()
  }
  /** Minimal DOM: matches/closest/querySelectorAll over a tag/attr/class subset. */
  function miniDom() {
    const make = (tag, opts = {}) => {
      const attrs = new Map()
      for (const [k, v] of Object.entries(opts.attrs || {})) attrs.set(k, v === true ? '' : String(v))
      const el = {
        nodeType: 1,
        tagName: String(tag).toUpperCase(),
        classes: opts.classes || [],
        style: {},
        _children: [],
        parentNode: null,
        get children() {
          return el._children.filter((c) => c.nodeType === 1)
        },
        get firstChild() {
          return el._children[0] || null
        },
        get textContent() {
          return el._children.map((c) => (c.nodeType === 3 ? c.nodeValue : c.textContent)).join('')
        },
        set textContent(v) {
          el._children = [{ nodeType: 3, nodeValue: String(v), nextSibling: null }]
        },
        appendChild(c) {
          c.parentNode = el
          el._children.push(c)
          return c
        },
        setAttribute(k, v) {
          attrs.set(k, String(v))
        },
        getAttribute(k) {
          return attrs.has(k) ? attrs.get(k) : null
        },
        hasAttribute(k) {
          return attrs.has(k)
        },
        matches(sel) {
          return String(sel)
            .split(',')
            .some((part) => matchesSimple(el, part))
        },
        closest(sel) {
          let n = el
          while (n) {
            if (n.nodeType === 1 && n.matches(sel)) return n
            n = n.parentNode
          }
          return null
        },
        querySelectorAll(sel) {
          const out = []
          const walk = (n) => {
            for (const c of n._children) {
              if (c.nodeType !== 1) continue
              if (c.matches(sel)) out.push(c)
              walk(c)
            }
          }
          walk(el)
          return out
        },
      }
      if (opts.text != null) el._children.push({ nodeType: 3, nodeValue: String(opts.text), nextSibling: null })
      for (const c of opts.children || []) el.appendChild(c)
      return el
    }

    // A fresh chrome graph mirroring the real editor (sidebar+logo, mobile h1,
    // card link+thumb, slide canvas, version tooltip, plus an R10 contains-only
    // header that must stay untouched).
    const build = () => {
      const body = make('div')
      const aside = make('aside')
      const logo = make('img', { attrs: { src: '/src/app/assets/open-slide.png', alt: '', 'aria-hidden': true } })
      const dataLogo = make('img', { attrs: { src: 'data:image/png;base64,iVBORw0KGgo=', alt: '', 'aria-hidden': true } })
      const sidebarH1 = make('h1', { text: 'open-slide' })
      aside.appendChild(logo)
      aside.appendChild(dataLogo)
      aside.appendChild(sidebarH1)

      const mobileH1 = make('h1', { text: 'open-slide' })
      const containsHeader = make('header', { text: 'open-slide is a tool' })

      const cardLink = make('a')
      const cardTitle = make('h3', { text: 'open-slide' })
      cardLink.appendChild(cardTitle)
      const cardThumb = make('img', { attrs: { src: '/uploads/user-photo.png', alt: '' } })
      const card = make('article')
      card.appendChild(cardThumb)
      card.appendChild(cardLink)

      const canvas = make('div', { attrs: { 'data-osd-canvas': true } })
      const canvasText = make('h3', { text: 'open-slide' })
      canvas.appendChild(canvasText)

      const tooltip = make('div', { attrs: { 'data-slot': 'tooltip-content' } })
      const tooltipSpan = make('span', { text: 'open-slide {version} is available' })
      tooltip.appendChild(tooltipSpan)

      const bodySpan = make('span', { text: 'open-slide' }) // non-chrome, never touched

      for (const n of [aside, mobileH1, containsHeader, card, canvas, tooltip, bodySpan]) body.appendChild(n)
      return { body, aside, logo, dataLogo, sidebarH1, mobileH1, containsHeader, cardTitle, cardThumb, canvasText, tooltipSpan, bodySpan }
    }

    return { make, build }
  }

  /** Build stubs for one document; `run` may be called repeatedly (idempotence). */
  function makeInjectionEnv(dom) {
    const listeners = {}
    const htmlAttrs = new Map()
    const appended = []
    let styleEl = null
    const documentStub = {
      title: 'open-slide',
      documentElement: {
        getAttribute: (k) => (htmlAttrs.has(k) ? htmlAttrs.get(k) : null),
        setAttribute: (k, v) => htmlAttrs.set(k, v),
      },
      querySelectorAll: (sel) => dom.body.querySelectorAll(sel),
      getElementById: (id) => (styleEl && styleEl.id === id ? styleEl : null),
      createElement: () => {
        styleEl = { id: '', set textContent(_v) {} }
        return styleEl
      },
      head: { appendChild: (el) => appended.push(el) },
      addEventListener: (t, fn, capture) => {
        listeners[t] = { fn, capture }
      },
      dispatchEvent: () => {},
    }
    const windowStub = { __fatiaoEditorChrome: false, requestAnimationFrame: (fn) => fn() }
    class MO {
      observe() {}
    }
    const logs = []
    const run = (locale, theme) => {
      // eslint-disable-next-line no-new-func
      new Function(
        'localStorage',
        'location',
        'document',
        'window',
        'MutationObserver',
        'requestAnimationFrame',
        'console',
        'KeyboardEvent',
        buildWorkspaceLocaleScript(locale, theme),
      )(localStorageStub, { reload() {} }, documentStub, windowStub, MO, windowStub.requestAnimationFrame, { log: (...a) => logs.push(a.join(' ')) }, class {})
    }
    return { documentStub, listeners, htmlAttrs, appended, logs, countAppended: () => appended.length, run }
  }
  /** One-shot helper: fresh env, one run. */
  function runInjected(locale, theme, dom) {
    const env = makeInjectionEnv(dom)
    env.run(locale, theme)
    return env
  }
  const localStorageStub = { getItem: () => 'en', setItem: () => {} }

  // ── positive: the walk-through the brief asks for ──
  const d = miniDom()
  const t = d.build()
  runInjected('zh-CN', 'dark', t)
  const zhBrand = EDITOR_BRAND_TEXT_ZH
  check('R10b: sidebar <h1> renamed', t.sidebarH1.textContent === zhBrand)
  check('R10b: mobile <h1> renamed', t.mobileH1.textContent === zhBrand)
  check('R10b: chrome text no longer carries the brand', !t.sidebarH1.textContent.includes('open-slide') && !t.mobileH1.textContent.includes('open-slide'))
  check(
    'R10b: version tooltip rewritten, leading token only + {version} kept',
    t.tooltipSpan.textContent === `${zhBrand} {version} is available`,
  )
  check('R10b: logo <img> (src identity) hidden', t.logo.getAttribute(FATIAO_HIDDEN_ATTR) === '1' && t.logo.style.display === 'none')
  check('R10b: data-URI logo (structural fallback) hidden', t.dataLogo.getAttribute(FATIAO_HIDDEN_ATTR) === '1')
  check('R10b: card thumbnail NOT hidden (no blanket img rule)', t.cardThumb.getAttribute(FATIAO_HIDDEN_ATTR) === null && !t.cardThumb.style.display)
  check('R10b: card title exactly = brand is content side, untouched', t.cardTitle.textContent === 'open-slide')
  check('R10b: slide-canvas text untouched', t.canvasText.textContent === 'open-slide')
  check('R10b: contains-only chrome header still untouched (R10 boundary)', t.containsHeader.textContent === 'open-slide is a tool')
  check('R10b: non-chrome span untouched', t.bodySpan.textContent === 'open-slide')

  // Tab title is the sibling R9 path; prove it too (brief lists it as chrome).
  const titleDoc = { title: 'open-slide' }
  // eslint-disable-next-line no-new-func
  new Function('document', buildWorkspaceTitleScript())(titleDoc)
  check('R10b: document.title pinned by the title script', titleDoc.title === WORKSPACE_DOCUMENT_TITLE)

  // ── idempotence: two injections create no wrapper / no second stylesheet ──
  const d2 = miniDom()
  const t2 = d2.build()
  const before = t2.body.querySelectorAll('*').length
  const env2 = makeInjectionEnv(t2)
  env2.run('zh-CN', 'dark')
  const after1 = t2.body.querySelectorAll('*').length
  env2.run('zh-CN', 'dark')
  const after2 = t2.body.querySelectorAll('*').length
  check('R10b: injection creates no wrapper element', after1 === before && after2 === after1)
  check('R10b: second injection in the same document does not append a second stylesheet', env2.countAppended() === 1)
  check('R10b: rewrite is idempotent on text', t2.tooltipSpan.textContent === `${zhBrand} {version} is available`)

  // ── negative (a): a blanket img rule WOULD hide the card thumbnail ──
  const dA = miniDom()
  const tA = dA.build()
  runInjected('zh-CN', 'dark', tA) // real rule first
  const realLeftThumb = tA.cardThumb.getAttribute(FATIAO_HIDDEN_ATTR) === null
  // eslint-disable-next-line no-new-func
  const hideAll = new Function(
    `function hideAllFatiaoImages(root, hide){ var imgs = root.querySelectorAll('img'); for (var i = 0; i < imgs.length; i++) hide(imgs[i]); return imgs.length; } return hideAllFatiaoImages;`,
  )()
  const dB = miniDom()
  const tB = dB.build()
  const markHidden = (el) => el.setAttribute(FATIAO_HIDDEN_ATTR, '1')
  hideAll(tB.body, markHidden)
  check('R10b negative(a): real identity gate leaves the card thumbnail visible', realLeftThumb)
  check(
    'R10b negative(a): a blanket img rule WOULD hide the card thumbnail (identity gate required)',
    tB.cardThumb.getAttribute(FATIAO_HIDDEN_ATTR) === '1',
  )

  // ── negative (b): a bare "contains → rewrite" WOULD touch content/card title ──
  const dC = miniDom()
  const tC = dC.build()
  // eslint-disable-next-line no-new-func
  const containsRewrite = new Function(
    `function rewriteFatiaoBrandContains(root, replacement){
  if (!root || !root.querySelectorAll) return;
  var all = root.querySelectorAll('*');
  for (var i = 0; i < all.length; i++) {
    var el = all[i];
    if (!el || !el.children || el.children.length) continue;
    var txt = String(el.textContent == null ? '' : el.textContent).replace(/[\\s\\-_]+/g, '').toLowerCase();
    if (txt.indexOf('openslide') === -1) continue;
    var f = el.firstChild;
    if (f && f.nodeType === 3 && !f.nextSibling) f.nodeValue = replacement; else el.textContent = replacement;
  }
} return rewriteFatiaoBrandContains;`,
  )()
  containsRewrite(tC.body, '发条幻灯片')
  check('R10b negative(b): real gate keeps the card title', tA.cardTitle.textContent === 'open-slide')
  check('R10b negative(b): real gate keeps the canvas text', tA.canvasText.textContent === 'open-slide')
  check(
    'R10b negative(b): a contains-anywhere rule WOULD rewrite the card title (narrow gate required)',
    tC.cardTitle.textContent === '发条幻灯片',
  )
  check('R10b negative(b): the same broad rule WOULD rewrite slide-canvas text', tC.canvasText.textContent === '发条幻灯片')

  // ── wiring guards ──
  const wScript = buildWorkspaceLocaleScript('zh-CN', 'dark')
  check('R10b: script wires the prefix rewriter', wScript.includes('rewriteFatiaoBrandPrefix(root, BRAND_REPLACEMENT)'))
  check('R10b: script wires the logo hider', wScript.includes('hideFatiaoEditorLogos(root, hide)'))
  check('R10b: script carries the overlay chrome selector', wScript.includes(JSON.stringify(BRAND_OVERLAY_CHROME_SELECTOR)))
  check('R10b: script carries the logo position selector', wScript.includes(JSON.stringify(BRAND_LOGO_POSITION_SELECTOR)))
}

// ── F) R13 per-locale chrome visibility (real language-pack values) ───────────
// Every value below is copied verbatim from the pinned @open-slide/core@2.0.1
// locale pack (src/locale/{en,ja,zh-cn,zh-tw}.ts). For each locale we build a DOM
// carrying that locale's real chrome (aria controls + menu-item texts), start the
// ⬇ trigger in the state the third-party `hidden md:inline-flex` class produces
// on a narrow workspace panel (`display:none`), run the REAL injected script, and
// assert: the trigger is force-shown (VISIBLE); the opened menu keeps exactly
// PDF + PPTX; HTML / image / Copy-link / agent badge / language / theme / version
// are not visible — aria controls via the emitted stylesheet selectors, menu items
// via the classifier's hide verdict. An unrelated hidden control must stay hidden
// (the manager page has its own toolbar; the shower must not un-hide it).
{
  const LOCALES = [
    {
      id: 'en',
      // themeToggle.toggleAria / .title
      themeAria: ['Toggle theme', 'Theme'],
      // languageToggle.toggleAria / .title
      langAria: ['Change language', 'Language'],
      download: 'Download',
      copyLink: 'Copy link',
      logoSearch: 'Search logos',
      upload: 'Upload',
      agent: ['Agent connected', 'Agent disconnected'],
      html: 'Export as HTML',
      image: 'Export as image PPTX',
      pdf: 'Export as PDF',
      pptx: 'Export as PPTX',
    },
    {
      id: 'zh-CN',
      themeAria: ['切换主题', '主题'],
      langAria: ['切换语言', '语言'],
      download: '下载',
      copyLink: '复制链接',
      logoSearch: '搜索 Logo',
      upload: '上传',
      agent: ['Agent 已连接', 'Agent 已断开'],
      html: '导出为 HTML',
      image: '导出图片 PPTX',
      pdf: '导出为 PDF',
      pptx: '导出 PPTX',
    },
    {
      id: 'zh-TW',
      themeAria: ['切換主題', '主題'],
      langAria: ['切換語言', '語言'],
      download: '下載',
      copyLink: '複製連結',
      logoSearch: '搜尋 Logo',
      upload: '上傳',
      agent: ['Agent 已連線', 'Agent 已斷線'],
      html: '匯出為 HTML',
      image: '匯出圖片 PPTX',
      pdf: '匯出為 PDF',
      pptx: '匯出 PPTX',
    },
    {
      id: 'ja',
      themeAria: ['テーマを切り替え', 'テーマ'],
      langAria: ['言語を切り替え', '言語'],
      download: 'ダウンロード',
      copyLink: 'リンクをコピー',
      logoSearch: 'ロゴを検索',
      upload: 'アップロード',
      agent: ['エージェント接続中', 'エージェント切断'],
      html: 'HTML として書き出し',
      image: '画像 PPTX として書き出し',
      pdf: 'PDF として書き出し',
      pptx: 'PPTX として書き出し',
    },
  ]

  const makeEl = (tag, { text = '', aria = null } = {}) => {
    const attrs = new Map()
    if (aria !== null) attrs.set('aria-label', aria)
    const el = {
      tagName: String(tag).toUpperCase(),
      textContent: text,
      style: {},
      setAttribute: (k, v) => attrs.set(String(k), String(v)),
      getAttribute: (k) => (attrs.has(k) ? attrs.get(k) : null),
      closest: () => null,
    }
    return el
  }

  /** Run the real injected script on a page carrying one locale's chrome. */
  function probeLocale(locale, hideCss) {
    const agent = locale.agent.map((t) => makeEl('button', { text: t }))
    const htmlItem = makeEl('div', { text: locale.html })
    const imageItem = makeEl('div', { text: locale.image })
    const pdfItem = makeEl('div', { text: locale.pdf })
    const pptxItem = makeEl('div', { text: locale.pptx })
    const copyItem = makeEl('div', { text: locale.copyLink })
    const themeBtn = makeEl('button', { aria: locale.themeAria[0] })
    const themeShortBtn = makeEl('button', { aria: locale.themeAria[1] })
    const langBtn = makeEl('button', { aria: locale.langAria[0] })
    const langShortBtn = makeEl('button', { aria: locale.langAria[1] })
    const downloadBtn = makeEl('button', { aria: locale.download })
    // Simulate the third-party `hidden md:inline-flex` class on a narrow panel.
    downloadBtn.style.display = 'none'
    const copyBtn = makeEl('button', { aria: locale.copyLink })
    // R14: the asset-toolbar "Search logos" entry (opens the svgl dialog) and its
    // visible neighbour (the Upload button) — the entry must be hidden, the
    // neighbour must survive (no blanket toolbar rule).
    const logoEntry = makeEl('button', { text: locale.logoSearch })
    const uploadBtn = makeEl('button', { text: locale.upload })
    // A non-editor control hidden by its own page (e.g. the manager toolbar) must
    // survive the shower untouched.
    const otherBtn = makeEl('button', { aria: 'More actions' })
    otherBtn.style.display = 'none'
    const nodes = [agent[0], agent[1], htmlItem, imageItem, pdfItem, pptxItem, copyItem, themeBtn, themeShortBtn, langBtn, langShortBtn, downloadBtn, copyBtn, otherBtn, logoEntry, uploadBtn]

    let styleText = ''
    const htmlAttrs = new Map()
    const documentStub = {
      documentElement: {
        getAttribute: (k) => (htmlAttrs.has(k) ? htmlAttrs.get(k) : null),
        setAttribute: (k, v) => htmlAttrs.set(k, v),
      },
      querySelectorAll: (sel) => {
        if (sel === EDITOR_MENU_SCAN_SELECTOR) return nodes
        // R13: the trigger shower queries every labelled button.
        if (sel === 'button[aria-label]') return [downloadBtn, otherBtn, copyBtn, themeBtn, themeShortBtn, langBtn, langShortBtn]
        return [] // separators, img, brand chrome/overlay: nothing to match here
      },
      getElementById: () => null,
      createElement: () => ({
        id: '',
        set textContent(v) {
          styleText = v
        },
      }),
      head: { appendChild() {} },
      addEventListener() {},
      dispatchEvent() {},
    }
    const windowStub = { __fatiaoEditorChrome: false, requestAnimationFrame: (fn) => fn() }
    class MO {
      observe() {}
    }
    const localStorage = {
      getItem: (k) => (k === EDITOR_LOCALE_STORAGE_KEY ? locale.id : 'dark'),
      setItem: () => {},
    }
    // eslint-disable-next-line no-new-func
    new Function(
      'localStorage',
      'location',
      'document',
      'window',
      'MutationObserver',
      'requestAnimationFrame',
      'console',
      'KeyboardEvent',
      buildWorkspaceLocaleScript(locale.id, 'dark'),
    )(localStorage, { reload() {} }, documentStub, windowStub, MO, windowStub.requestAnimationFrame, { log() {} }, class {})

    // `hideCss` is what the injected script actually wrote into the <style> tag.
    const ariaHidden = (label) => hideCss.includes(`button[aria-label="${label}"]`)
    const hid = (el) => el.style.display === 'none' && el.getAttribute(FATIAO_HIDDEN_ATTR) === '1'
    const tagged = (el, format) => el.getAttribute(FATIAO_EXPORT_ITEM_ATTR) === format && !el.style.display
    return {
      themeAria: locale.themeAria.every(ariaHidden),
      langAria: locale.langAria.every(ariaHidden),
      // R13: behavioral, not constant-level — the trigger STARTS hidden (the
      // class state) and must be force-shown VISIBLE by the injected script.
      downloadVisible: downloadBtn.style.display === DOWNLOAD_TRIGGER_DISPLAY,
      managerUntouched: otherBtn.style.display === 'none',
      copyLinkAria: ariaHidden(locale.copyLink),
      copyLinkItem: hid(copyItem),
      logoSearch: hid(logoEntry),
      uploadVisible: uploadBtn.style.display !== 'none' && !uploadBtn.getAttribute(FATIAO_HIDDEN_ATTR),
      agent: agent.every(hid),
      html: hid(htmlItem),
      image: hid(imageItem),
      pdf: tagged(pdfItem, 'pdf'),
      pptx: tagged(pptxItem, 'pptx'),
      versionBadge: hideCss.includes(VERSION_BADGE_SELECTOR),
      styleText,
    }
  }

  const css = editorChromeHideCss()
  for (const locale of LOCALES) {
    const r = probeLocale(locale, css)
    const tag = locale.id
    check(`R13 ${tag}: download trigger starts hidden and is force-shown (visible)`, r.downloadVisible)
    check(`R13 ${tag}: unrelated hidden control stays hidden (manager safe)`, r.managerUntouched)
    check(`R11b ${tag}: theme toggle (aria + short label) hidden`, r.themeAria)
    check(`R11b ${tag}: language toggle (aria + short label) hidden`, r.langAria)
    check(`R11b ${tag}: copy-link hidden (aria trigger + menu item)`, r.copyLinkAria && r.copyLinkItem)
    check(`R11b ${tag}: agent badge hidden`, r.agent)
    check(`R11b ${tag}: export-as-HTML item hidden`, r.html)
    check(`R11b ${tag}: export-as-image-PPTX item hidden`, r.image)
    check(`R11b ${tag}: reduced menu keeps only PDF + PPTX`, r.pdf && r.pptx)
    check(`R11b ${tag}: version badge hidden`, r.versionBadge)
    check(`R14 ${tag}: logo-search entry hidden (svgl dialog unreachable)`, r.logoSearch)
    check(`R14 ${tag}: asset-toolbar sibling (Upload) stays visible (no blanket hide)`, r.uploadVisible)
  }

  // Negative control (real mutation, restored): drop the zh-CN short theme label —
  // the very value the macOS scan leaked — rebuild the stylesheet, and require the
  // locale probe to catch it. Restore afterwards so nothing downstream drifts.
  const zhThemeIdx = THEME_TOGGLE_ARIA_LABELS.indexOf('主题')
  check('R11b: zh-CN short theme label is in the list before the negative control', zhThemeIdx !== -1)
  const [removedTheme] = THEME_TOGGLE_ARIA_LABELS.splice(zhThemeIdx, 1)
  const brokenCss = editorChromeHideCss()
  const broken = probeLocale(LOCALES[1], brokenCss)
  check('R11b negative: removing zh-CN 主题 leaks the theme control (probe catches it)', broken.themeAria === false)
  THEME_TOGGLE_ARIA_LABELS.splice(zhThemeIdx, 0, removedTheme)
  const restored = probeLocale(LOCALES[1], editorChromeHideCss())
  check('R11b negative restored: zh-CN 主题 back → theme control hidden again', restored.themeAria === true)

  // Negative control (real mutation, restored): drop the zh-CN HTML item label and
  // require the probe to catch the leak — the classifier is built from the list,
  // so the HTML item stops being hidden. Run for EVERY locale so a locale that
  // silently loses its label fails its own assertion.
  for (const locale of LOCALES) {
    const idx = EXPORT_HTML_LABELS.indexOf(locale.html)
    check(`R13 ${locale.id}: HTML label is in the list before the negative control`, idx !== -1)
    const [removed] = EXPORT_HTML_LABELS.splice(idx, 1)
    const brokenHtml = probeLocale(locale, editorChromeHideCss())
    check(
      `R13 negative ${locale.id}: removing “${locale.html}” leaks the HTML item (probe catches it)`,
      brokenHtml.html === false,
    )
    EXPORT_HTML_LABELS.splice(idx, 0, removed)
    const restoredHtml = probeLocale(locale, editorChromeHideCss())
    check(`R13 negative restored ${locale.id}: HTML item hidden again`, restoredHtml.html === true)
  }

  // Negative control (real mutation, restored): drop each locale's logo-search
  // entry label — the classifier is built from the list, so the entry stops being
  // hidden and the third-party svgl panel (and its "couldn't reach svgl" error)
  // becomes reachable again. Run for EVERY locale.
  for (const locale of LOCALES) {
    const idx = LOGO_SEARCH_LABELS.indexOf(locale.logoSearch)
    check(`R14 ${locale.id}: logo-search label is in the list before the negative control`, idx !== -1)
    const [removed] = LOGO_SEARCH_LABELS.splice(idx, 1)
    const brokenLogo = probeLocale(locale, editorChromeHideCss())
    check(
      `R14 negative ${locale.id}: removing “${locale.logoSearch}” leaks the logo-search entry (probe catches it)`,
      brokenLogo.logoSearch === false,
    )
    LOGO_SEARCH_LABELS.splice(idx, 0, removed)
    const restoredLogo = probeLocale(locale, editorChromeHideCss())
    check(`R14 negative restored ${locale.id}: logo-search entry hidden again`, restoredLogo.logoSearch === true)
  }

  // Negative control (real mutation, restored): drop the zh-CN download label —
  // the shower is built from the same list, so the trigger would stay hidden.
  const zhDlIdx = DOWNLOAD_ARIA_LABELS.indexOf('下载')
  check('R13: zh-CN download label is in the list before the negative control', zhDlIdx !== -1)
  const [removedDl] = DOWNLOAD_ARIA_LABELS.splice(zhDlIdx, 1)
  const brokenDl = probeLocale(LOCALES[1], editorChromeHideCss())
  check('R13 negative: removing zh-CN “下载” leaves the trigger hidden (probe catches it)', brokenDl.downloadVisible === false)
  DOWNLOAD_ARIA_LABELS.splice(zhDlIdx, 0, removedDl)
  const restoredDl = probeLocale(LOCALES[1], editorChromeHideCss())
  check('R13 negative restored: zh-CN “下载” back → trigger force-shown again', restoredDl.downloadVisible === true)
}

// ── D1) kill update check: fetch patch + hide labels ────────────────────────
{
  check('D1: update-check path is /__update-check', UPDATE_CHECK_PATH === '/__update-check')
  check('D1: update-package path is /__update-package', UPDATE_PACKAGE_PATH === '/__update-package')
  check('D1: updateAvailable covers all 4 locales', UPDATE_AVAILABLE_LABELS.length === 4)
  check('D1: updatePackage covers Update + 更新', UPDATE_PACKAGE_LABELS.length === 2)
  const script = buildWorkspaceLocaleScript('en', 'dark')
  check('D1: injected source contains /__update-check', script.includes(UPDATE_CHECK_PATH))
  check('D1: injected source contains /__update-package', script.includes(UPDATE_PACKAGE_PATH))
  check('D1: injected source installs the fetch guard', script.includes('installFatiaoUpdateFetchGuard()'))
  for (const label of UPDATE_AVAILABLE_LABELS) {
    check(`D1: hide list includes updateAvailable "${label}"`, script.includes(JSON.stringify(label)))
  }
  check('D1: hide list includes Update', script.includes(JSON.stringify('Update')))
  check('D1: hide list includes 更新', script.includes(JSON.stringify('更新')))
  check('D1: template matches', isUpdateAvailableText('open-slide {version} is available'))
  check('D1: rendered en matches', isUpdateAvailableText('open-slide 2.0.1 is available'))
  check('D1: rendered zh-CN matches', isUpdateAvailableText('open-slide 2.0.1 已发布'))
  check('D1: rendered zh-TW matches', isUpdateAvailableText('open-slide 2.0.1 已發布'))
  check('D1: rendered ja matches', isUpdateAvailableText('open-slide 2.0.1 が利用可能です'))
  check('D1: unrelated chrome is not an update line', !isUpdateAvailableText('open-slide is a tool'))

  const origCalls = []
  const windowStub = {
    fetch(input) {
      origCalls.push(String(input))
      return Promise.resolve(new Response('{"outdated":true}', { status: 200 }))
    },
  }
  const locationStub = { href: 'http://localhost:5173/' }
  // eslint-disable-next-line no-new-func
  const install = new Function(
    'window',
    'location',
    'Response',
    `${buildUpdateFetchGuardSource()}; installFatiaoUpdateFetchGuard(); return window.fetch;`,
  )(windowStub, locationStub, Response)
  const checkRes = await install('/__update-check')
  const checkBody = await checkRes.json()
  check('D1: /__update-check returns outdated:false', checkBody.outdated === false && checkBody.latest === null)
  const packRes = await install('/__update-package', { method: 'POST' })
  const packBody = await packRes.json()
  check('D1: /__update-package never hits the original fetch', origCalls.length === 0 && packBody.ok === true)
  await install('http://localhost:5173/s/coffee')
  check('D1: other fetches still reach the original', origCalls.length === 1)
}

// ── D2) fatiao-slides:* canonical keys, mirrored to open-slide:* ────────────
{
  check('D2: canonical locale key', FATIAO_LOCALE_STORAGE_KEY === 'fatiao-slides:locale')
  check('D2: prefixes', FATIAO_STORAGE_PREFIX === 'fatiao-slides:' && VENDOR_STORAGE_PREFIX === 'open-slide:')
  check(
    'D2: mirrored suffixes pin locale + extras',
    JSON.stringify([...EDITOR_MIRRORED_STORAGE_SUFFIXES]) ===
      JSON.stringify(['locale', 'thumbnail-rail-width', 'home-sort', 'notes-drawer-open', 'presenter-notes-font-size']),
  )
  const script = buildWorkspaceLocaleScript('zh-CN', 'dark')
  for (const suf of EDITOR_MIRRORED_STORAGE_SUFFIXES) {
    check(`D2: script pins fatiao-slides:${suf}`, script.includes(`fatiao-slides:${suf}`))
    check(`D2: script pins open-slide:${suf}`, script.includes(`open-slide:${suf}`))
  }
  check('D2: theme stays the next-themes default (not a fatiao-slides:theme key)', !script.includes('fatiao-slides:theme'))
  check('D2: script seeds via seedFatiaoStorageKeys', script.includes('seedFatiaoStorageKeys(WANT)'))

  // Seed: new key first, then old. Empty store → locale WANT written to both.
  const seeded = runScript(buildWorkspaceLocaleScript('en', 'dark'), {})
  check('D2: empty store writes fatiao-slides:locale first', seeded.setCalls[0][0] === FATIAO_LOCALE_STORAGE_KEY && seeded.setCalls[0][1] === 'en')
  check('D2: empty store mirrors open-slide:locale second', seeded.setCalls[1][0] === EDITOR_LOCALE_STORAGE_KEY && seeded.setCalls[1][1] === 'en')

  // Fallback: old key only → copy into new, keep old, no reload (vendor already has WANT).
  const fromOld = runScript(buildWorkspaceLocaleScript('en', 'dark'), {
    [EDITOR_LOCALE_STORAGE_KEY]: 'en',
    [EDITOR_THEME_STORAGE_KEY]: 'dark',
  })
  check(
    'D2: old-only locale is copied into the new key (no vendor rewrite, no reload)',
    JSON.stringify(fromOld.setCalls) === JSON.stringify([[FATIAO_LOCALE_STORAGE_KEY, 'en']]) &&
      fromOld.location.reloads === 0,
  )

  // Extra key: new wins, mirrored to old.
  const extras = runScript(buildWorkspaceLocaleScript('en', 'dark'), {
    [FATIAO_LOCALE_STORAGE_KEY]: 'en',
    [EDITOR_LOCALE_STORAGE_KEY]: 'en',
    [EDITOR_THEME_STORAGE_KEY]: 'dark',
    [`${FATIAO_STORAGE_PREFIX}home-sort`]: 'title-asc',
  })
  check(
    'D2: extra new-key value is mirrored onto the vendor key',
    extras.setCalls.some(([k, v]) => k === `${VENDOR_STORAGE_PREFIX}home-sort` && v === 'title-asc'),
  )
}

// ── G) rAF fallback watchdog (issue #140 LOADING ASSETS deadlock) ───────────
{
  check('raf: fallback timeout is the bounded 120ms budget', RAF_FALLBACK_TIMEOUT_MS === 120)
  const rafSrc = buildWorkspaceRafFallbackSource()
  const rafScript = buildWorkspaceRafFallbackScript()
  check('raf: source wraps window.requestAnimationFrame', rafSrc.includes('w.requestAnimationFrame = function'))
  check('raf: source wraps window.cancelAnimationFrame', rafSrc.includes('w.cancelAnimationFrame = function'))
  check('raf: source installs a 120ms timer per callback', rafSrc.includes('TIMEOUT_MS = 120') && rafSrc.includes('}, TIMEOUT_MS);'))
  check('raf: source is idempotent via window.__fatiaoRafFallback', rafSrc.includes('window.__fatiaoRafFallback'))
  check('raf: standalone script calls installFatiaoRafFallback', rafScript.includes('installFatiaoRafFallback()'))
  const localeScript = buildWorkspaceLocaleScript('en', 'dark')
  check('raf: locale script includes the fallback install', localeScript.includes('installFatiaoRafFallback()'))
  check('raf: locale script carries the fallback source', localeScript.includes('w.requestAnimationFrame = function'))
  check('raf: icon reload guard lives in locale script', localeScript.includes('__fatiaoLocaleReloading'))

  /** Stub env: manual native-rAF queue + manual timer queue + fixed clock. */
  function makeRafEnv() {
    let nextNative = 0
    let nextTimer = 0
    const nativeQueue = new Map()
    const timerQueue = new Map()
    const nativeCancelled = []
    const timerCleared = []
    const win = {
      requestAnimationFrame(cb) {
        const id = ++nextNative
        nativeQueue.set(id, cb)
        return id
      },
      cancelAnimationFrame(id) {
        nativeCancelled.push(id)
        nativeQueue.delete(id)
      },
    }
    const setTimeoutStub = (fn, ms) => {
      const id = ++nextTimer
      timerQueue.set(id, { fn, ms })
      return id
    }
    const clearTimeoutStub = (id) => {
      timerCleared.push(id)
      timerQueue.delete(id)
    }
    const perf = { now: () => 777.5 }
    // eslint-disable-next-line no-new-func
    const runInstall = new Function(
      'window',
      'setTimeout',
      'clearTimeout',
      'performance',
      `${rafSrc}; return installFatiaoRafFallback;`,
    )
    const install = runInstall(win, setTimeoutStub, clearTimeoutStub, perf)
    check('raf: first install returns true', install() === true)
    check('raf: second install is idempotent (returns false)', install() === false)
    return {
      win,
      nativeQueue,
      timerQueue,
      nativeCancelled,
      timerCleared,
      fireNative(id) {
        const cb = nativeQueue.get(id)
        nativeQueue.delete(id)
        if (cb) cb(123)
      },
      fireTimer(id) {
        const t = timerQueue.get(id)
        timerQueue.delete(id)
        if (t) t.fn()
      },
    }
  }

  // (a) native rAF wins → timer cancelled, callback runs exactly once with performance.now().
  {
    const env = makeRafEnv()
    const calls = []
    const id = env.win.requestAnimationFrame((ts) => calls.push(ts))
    check('raf(a): schedules one native frame + one fallback timer', env.nativeQueue.size === 1 && env.timerQueue.size === 1)
    check('raf(a): fallback timer is bounded to 120ms', [...env.timerQueue.values()][0].ms === 120)
    const nativeId = [...env.nativeQueue.keys()][0]
    const timerId = [...env.timerQueue.keys()][0]
    env.fireNative(nativeId)
    check('raf(a): native frame runs callback once with performance.now()', calls.length === 1 && calls[0] === 777.5)
    check('raf(a): native win cancels the fallback timer', env.timerCleared.includes(timerId) && env.timerQueue.size === 0)
    env.fireTimer(timerId) // already cleared; manual stale fire must not run twice
    check('raf(a): stale fallback fire cannot run the callback twice', calls.length === 1)
  }

  // (b) native rAF never fires (hidden/throttled view) → timer drains once, cancels native.
  {
    const env = makeRafEnv()
    const calls = []
    env.win.requestAnimationFrame((ts) => calls.push(ts))
    const nativeId = [...env.nativeQueue.keys()][0]
    const timerId = [...env.timerQueue.keys()][0]
    const nativeCb = env.nativeQueue.get(nativeId)
    env.fireTimer(timerId)
    check('raf(b): stalled native rAF falls back via timer once', calls.length === 1 && calls[0] === 777.5)
    check('raf(b): timer win cancels the native handle', env.nativeCancelled.includes(nativeId))
    nativeCb(999) // native callback arriving late must be ignored
    check('raf(b): late native callback cannot double-invoke', calls.length === 1)
  }

  // (c) cancelAnimationFrame cancels both native + timer handles, callback never runs.
  {
    const env = makeRafEnv()
    const calls = []
    const id = env.win.requestAnimationFrame((ts) => calls.push(ts))
    const nativeId = [...env.nativeQueue.keys()][0]
    const timerId = [...env.timerQueue.keys()][0]
    const nativeCb = env.nativeQueue.get(nativeId)
    env.win.cancelAnimationFrame(id)
    check('raf(c): cancelAnimationFrame cancels the native handle', env.nativeCancelled.includes(nativeId))
    check('raf(c): cancelAnimationFrame clears the fallback timer', env.timerCleared.includes(timerId))
    check('raf(c): both queues are empty after cancel', env.nativeQueue.size === 0 && env.timerQueue.size === 0)
    env.fireTimer(timerId)
    nativeCb(1)
    check('raf(c): cancelled callback never runs', calls.length === 0)
  }

  // Locale script reload guard: a second injection in the SAME document must
  // not call location.reload() again (dom-ready + did-finish-load race).
  {
    const dom = { style: null, appended: 0, css: '' }
    const win = {}
    const location = {
      reloads: 0,
      reload() {
        this.reloads++
      },
    }
    const storage = new Map()
    const localStorage = {
      getItem: (k) => (storage.has(k) ? storage.get(k) : null),
      setItem: (k, v) => storage.set(k, v),
    }
    // eslint-disable-next-line no-new-func
    const inject = new Function(
      'localStorage',
      'location',
      'document',
      'window',
      'performance',
      buildWorkspaceLocaleScript('zh-CN', 'dark'),
    )
    // Simulate a storage that fails to persist (write ignored) so `changed` stays true.
    localStorage.setItem = (k) => storage.set(k, undefined)
    inject(localStorage, location, makeDocument(dom), win, { now: () => 1 })
    inject(localStorage, location, makeDocument(dom), win, { now: () => 1 })
    check('locale: double injection in one document reloads only once', location.reloads === 1)
  }
}

console.log(`\nworkspace/locale.selfcheck: ${failed === 0 ? 'ALL PASSED' : failed + ' FAILED'}`)
if (failed) process.exit(1)
