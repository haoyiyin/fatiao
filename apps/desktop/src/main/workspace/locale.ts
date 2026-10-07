/**
 * workspace/locale.ts — seed the slides editor's UI language + theme from the
 * app, and mask the editor chrome the app owns.
 *
 * The third-party editor (`@open-slide/core`, MIT) stores its UI language in
 * `localStorage['open-slide:locale']` and reads it ONCE at module init
 * (locale-store.ts: `readStored()` → `configLocale ?? en`). Its theme goes
 * through `next-themes` (`attribute="class"`, `defaultTheme="system"`) whose
 * storage key is the library default `theme` (see the pre-paint script in the
 * editor's `index.html`). The host therefore seeds those keys inside the
 * workspace `WebContentsView` and reloads when a value had to change.
 *
 * R7 chrome policy (supersedes the R5 "hide Download + Copy link" rule):
 *  - the language toggle      → hidden (the app owns the language);
 *  - the theme toggle         → hidden (the theme follows the app);
 *  - the Copy link (🔗) button → hidden (it copies a `http://localhost:<port>/s/<id>`
 *    URL that only resolves on this machine), and its menu/command-palette twins
 *    are hidden by text match (they are `DropdownMenuItem` / `cmdk-item`, i.e.
 *    they carry NO aria-label — see the fragility note below);
 *  - the Download (⬇) menu    → KEPT, but reduced to PDF + PPTX and rerouted to the
 *    app's own export (the editor's HTML + raster-image items are hidden);
 *  - the agent-connection badge → hidden (both the "connected" and "disconnected"
 *    copy; text match);
 *  - the version badge        → hidden.
 *
 * The reduction/reroute is done in-page with one coalesced MutationObserver + one
 * capture-phase click listener:
 *  - every menu item / command item whose collapsed text matches a known
 *    editor label is either hidden (HTML, image, Copy link, agent badge) or
 *    tagged with `data-fatiao-export-item="pdf|pptx"`;
 *  - a capture listener intercepts clicks on the tagged items, stops the
 *    third-party export handler, and signals the host through a console marker
 *    (`fatiao-ws-export:<format>`) which `ipc.ts` forwards to the app's own
 *    `workspace:export` path. There is exactly ONE export implementation.
 *  - the host writes `data-fatiao-export-state="ready|busy|off"` on `<html>`;
 *    the injected CSS disables the tagged items while the editor is not ready,
 *    so a not-ready project never shows a clickable-but-dead export item.
 *
 * Pure module (no electron/fs) so a plain-node selfcheck can verify the mapping
 * and the injected script verbatim — same discipline as `workspaceTitle.ts`.
 *
 * Pinned editor facts (verified against @open-slide/core 2.0.1):
 *  - locale storage key: `open-slide:locale`; ids: `en` | `zh-TW` | `zh-CN` | `ja`
 *  - theme storage key: `theme` (next-themes default); values: `light` | `dark` | `system`
 *  - language toggle aria-label: `Change language` (en) / `切换语言` (zh-CN)
 *  - theme toggle aria-label: `Toggle theme` / `切换主题` / `切換主題` / `テーマを切り替え`
 *  - download menu aria-label: `Download` / `下载` / `下載` / `ダウンロード`
 *  - copy-link aria-label: `Copy link` / `复制链接` / `複製連結` / `リンクをコピー`
 *  - export menu items (text): `Export as HTML` / `Export as PDF` / `Export as PPTX`
 *    / `Export as image PPTX` (+ zh-TW / zh-CN / ja twins)
 *  - agent badge (text): `Agent connected` / `Agent disconnected`
 *    (`Agent 已连接` / `Agent 已断开`, zh-TW, ja)
 *  - version badge: first child of the manager footer
 *    (`<div class="… justify-between … tabular-nums">v2.0.1 …>`)
 */

/** The only two locale ids we ever write: zh-CN for a zh* app UI, en otherwise. */
export type WorkspaceLocale = 'zh-CN' | 'en'

/** The app theme resolved to the two concrete values the editor understands. */
export type WorkspaceTheme = 'light' | 'dark'

/** Host-visible export readiness written onto the editor's `<html>` element. */
export type WorkspaceExportState = 'ready' | 'busy' | 'off'

export const EDITOR_LOCALE_STORAGE_KEY = 'open-slide:locale'

/** next-themes' default storage key (`ThemeProvider` sets no `storageKey`). */
export const EDITOR_THEME_STORAGE_KEY = 'theme'

/** Injected stylesheet id (idempotence guard for the hide rules). */
export const EDITOR_CHROME_HIDE_STYLE_ID = 'fatiao-hide-editor-chrome'

/** Console marker the page writes; `ipc.ts` parses it to trigger the host export. */
export const FATIAO_EXPORT_CONSOLE_PREFIX = 'fatiao-ws-export:'

/** Attributes the injected script and the host readiness push agree on. */
export const FATIAO_EXPORT_ITEM_ATTR = 'data-fatiao-export-item'
export const FATIAO_EXPORT_STATE_ATTR = 'data-fatiao-export-state'

/** Marker the injected script sets on `<html>` for elements it has already hidden. */
export const FATIAO_HIDDEN_ATTR = 'data-fatiao-hidden'

/**
 * The elements scanned for editor chrome: Radix menu items (`[role="menuitem"]`),
 * cmdk command items (`[cmdk-item]`) and plain buttons (the agent badge; the wide
 * Copy link button is caught by aria-label CSS, but the badge has no label).
 * Separators (`[role="separator"]`, `[cmdk-separator]`) are hidden when adjacent
 * to a hidden item so the reduced menus do not keep dangling dividers.
 */
export const EDITOR_MENU_SCAN_SELECTOR = '[role="menuitem"],[cmdk-item],button'

/**
 * aria-labels for the editor controls we hide outright, per locale the editor ships.
 * FRAGILE-BY-NATURE: these are text/aria matches, not stable classes — a future
 * @open-slide/core rename of a label (or dropping the aria-label) makes the
 * corresponding hide rule a silent no-op (the control reappears, nothing breaks).
 * The version badge has no label at all, so it is matched by the one class
 * combination only that footer uses (also fragile to a Tailwind rewrite).
 *
 * Upgrade plan when a rule goes stale: re-read the label from the pinned editor
 * version's `src/locale/{en,zh-cn,zh-tw,ja}.ts` and extend the table; the
 * selfcheck pins each table length so an emptied list fails loudly instead of
 * silently skipping its coverage.
 */
export const LANGUAGE_TOGGLE_ARIA_LABELS = ['Change language', '切换语言'] as const
export const THEME_TOGGLE_ARIA_LABELS = [
  'Toggle theme',
  '切换主题',
  '切換主題',
  'テーマを切り替え',
] as const
export const COPY_LINK_ARIA_LABELS = ['Copy link', '复制链接', '複製連結', 'リンクをコピー'] as const

/** Text labels hidden by the MutationObserver (menu items + command items). */
export const AGENT_BADGE_LABELS = [
  'Agent connected',
  'Agent disconnected',
  'Agent 已连接',
  'Agent 已断开',
  'Agent 已連線',
  'Agent 已斷線',
  'エージェント接続中',
  'エージェント切断',
] as const
export const EXPORT_HTML_LABELS = [
  'Export as HTML',
  '导出为 HTML',
  '匯出為 HTML',
  'HTML として書き出し',
] as const
export const EXPORT_IMAGE_LABELS = [
  'Export as image PPTX',
  '导出图片 PPTX',
  '匯出圖片 PPTX',
  '画像 PPTX として書き出し',
] as const
export const EXPORT_PDF_LABELS = ['Export as PDF', '导出为 PDF', '匯出為 PDF', 'PDF として書き出し'] as const
export const EXPORT_PPTX_LABELS = ['Export as PPTX', '导出 PPTX', '匯出 PPTX', 'PPTX として書き出し'] as const

/** The manager footer row (version + toggles); its first child is the version badge. */
export const VERSION_BADGE_SELECTOR =
  'div[class~="justify-between"][class~="tabular-nums"] > :first-child'

/**
 * The third-party product name the manager chrome prints as plain text
 * (`t.home.appTitle` in all four editor locales → the sidebar `<h1>` and the
 * mobile home-shell `<h1>`). The host renames it to the app brand in place.
 */
export const EDITOR_BRAND_TEXT = 'open-slide'

/** App-brand replacement per workspace locale (see `brandReplacementFor`). */
export const EDITOR_BRAND_TEXT_ZH = '发条幻灯片'
export const EDITOR_BRAND_TEXT_EN = 'Fatiao Slides'

/**
 * Structural chrome elements that may carry the brand as a title / section
 * heading. Deliberately narrow: a stray `<span>open-slide</span>` in the page
 * body is never a candidate — only titles, headers, footers and rails are.
 */
export const BRAND_CHROME_SELECTOR =
  'h1,h2,h3,h4,h5,h6,[role="heading"],header,footer,aside,nav,[role="banner"],[role="contentinfo"]'

/**
 * Slide / deck content the brand rewriter must never touch: the editor canvas
 * and the gallery card thumbnails (`[data-osd-canvas]`), per-element slide tags
 * (`[data-slide-loc]`), the inspector canvas, the exported-HTML page/stage
 * wrappers, and code samples.
 */
export const BRAND_CONTENT_EXCLUDE_SELECTOR =
  '[data-osd-canvas],[data-slide-loc],[data-inspector-root],.os-page,.os-stage,pre,code,iframe'

/**
 * App UI locale → the editor's locale id.
 *   zh / zh-CN / zh-hant / zh-Hant / zh_*  → 'zh-CN'
 *   everything else (en/ja/ko/es/ru/vi/ar/…) → 'en'
 */
export function workspaceLocaleFor(appLocale: string | undefined | null): WorkspaceLocale {
  const tag = String(appLocale ?? '')
    .trim()
    .toLowerCase()
  return tag === 'zh' || tag.startsWith('zh-') || tag.startsWith('zh_') ? 'zh-CN' : 'en'
}

/**
 * App theme → the editor's theme id. The caller passes the RESOLVED theme
 * (`SettingsContext.effectiveTheme`), never `'system'`; anything that is not
 * exactly `'light'` maps to `'dark'` (the app's own default backdrop).
 */
export function workspaceThemeFor(appTheme: string | undefined | null): WorkspaceTheme {
  return String(appTheme ?? '') === 'light' ? 'light' : 'dark'
}

/**
 * App UI locale → the brand text the chrome should read. Chinese app UI uses
 * the Chinese product name; every other locale falls back to the English one.
 */
export function brandReplacementFor(locale: WorkspaceLocale): string {
  return locale === 'zh-CN' ? EDITOR_BRAND_TEXT_ZH : EDITOR_BRAND_TEXT_EN
}

/**
 * Normalize a candidate text for the brand comparison: drop every whitespace /
 * hyphen / underscore run and lowercase, so `open-slide`, `open slide`,
 * `Open_Slide` and `OPENSLIDE` all collapse to the same key. Used by both the
 * injected script and the selfcheck (see `buildBrandRewriterSource`).
 */
export function normalizeBrandText(raw: unknown): string {
  return String(raw ?? '')
    .replace(/[\s\-_]+/g, '')
    .toLowerCase()
}

/** True when `raw` (whitespace/hyphen/case-insensitively) EQUALS the brand. */
export function isEditorBrandText(raw: unknown): boolean {
  return normalizeBrandText(raw) === normalizeBrandText(EDITOR_BRAND_TEXT)
}

function ariaSelector(labels: readonly string[]): string {
  return labels.map((label) => `button[aria-label="${label}"]`).join(',')
}

/**
 * CSS hiding the chrome the app owns, plus the readiness gate for the rerouted
 * export items. Kept as one injected stylesheet so it applies to SPA remounts.
 */
export function editorChromeHideCss(): string {
  return (
    `${ariaSelector(LANGUAGE_TOGGLE_ARIA_LABELS)},` +
    `${ariaSelector(THEME_TOGGLE_ARIA_LABELS)},` +
    `${ariaSelector(COPY_LINK_ARIA_LABELS)},` +
    `${VERSION_BADGE_SELECTOR}{display:none !important;}` +
    `[${FATIAO_HIDDEN_ATTR}]{display:none !important;}` +
    `html:not([${FATIAO_EXPORT_STATE_ATTR}="ready"]) [${FATIAO_EXPORT_ITEM_ATTR}]` +
    `{opacity:.45;pointer-events:none;cursor:default;}`
  )
}

/**
 * The page-side brand rewriter, emitted as JS source so the injected script and
 * its selfcheck share ONE definition. Renames the third-party product name that
 * the manager chrome prints as plain text (`t.home.appTitle` → the sidebar and
 * home-shell `<h1>` titles) to the app's own brand. Deliberately narrow:
 *   - only structural chrome (headings / header / footer / aside / nav) is a
 *     candidate — a stray `<span>open-slide</span>` in the page body is not;
 *   - only an element whose OWN text (whitespace/hyphen/case insensitive)
 *     EQUALS the brand is rewritten — "open-slide is great" is not;
 *   - an element with element children is skipped (its own text is not its full
 *     text), so no nested structure is ever flattened;
 *   - slide content (`[data-osd-canvas]`, `[data-slide-loc]`, `.os-page`,
 *     `.os-stage`, `pre`, `code`, `iframe`) is excluded at every level.
 * The text node is updated in place (no wrapper element), so a second run is a
 * no-op: the text no longer equals the brand.
 */
export function buildBrandRewriterSource(): string {
  return `function rewriteFatiaoBrand(root, replacement){
  if (!root || !root.querySelectorAll) return;
  var CONTENT = ${JSON.stringify(BRAND_CONTENT_EXCLUDE_SELECTOR)};
  var CHROME = ${JSON.stringify(BRAND_CHROME_SELECTOR)};
  var BRAND = ${JSON.stringify(normalizeBrandText(EDITOR_BRAND_TEXT))};
  var norm = function (raw) {
    return String(raw == null ? '' : raw).replace(/[\\s\\-_]+/g, '').toLowerCase();
  };
  var hosts = root.querySelectorAll(CHROME);
  for (var i = 0; i < hosts.length; i++) {
    var el = hosts[i];
    if (!el) continue;
    if (el.closest && el.closest(CONTENT)) continue;
    if (el.children && el.children.length) continue;
    if (norm(el.textContent) !== BRAND) continue;
    var first = el.firstChild;
    if (first && first.nodeType === 3 && !first.nextSibling) first.nodeValue = replacement;
    else el.textContent = replacement;
  }
}`
}

/**
 * The page-side item classifier, emitted as JS source so the injected script and
 * its selfcheck share ONE definition. Given collapsed element text it returns:
 *   `{hide:true}`               for labels the app hides (agent badge, Copy link,
 *                               HTML export, raster-image PPTX export);
 *   `{export:'pdf'|'pptx'}`     for the two export items that keep working;
 *   `null`                      for everything else (never touched).
 * Matching is by exact collapsed text, container-agnostic — so the same rules
 * cover the wide Download menu, the narrow overflow menu and the ⌘K command
 * palette (the latter two carry no aria-label).
 */
export function buildMenuItemClassifierSource(): string {
  return `function classifyFatiaoItem(rawText){
  var text = String(rawText == null ? '' : rawText).replace(/\\s+/g, ' ').trim();
  if (!text) return null;
  if (${JSON.stringify(AGENT_BADGE_LABELS)}.indexOf(text) !== -1) return { hide: true };
  if (${JSON.stringify(COPY_LINK_ARIA_LABELS)}.indexOf(text) !== -1) return { hide: true };
  if (${JSON.stringify(EXPORT_HTML_LABELS)}.indexOf(text) !== -1) return { hide: true };
  if (${JSON.stringify(EXPORT_IMAGE_LABELS)}.indexOf(text) !== -1) return { hide: true };
  if (${JSON.stringify(EXPORT_PDF_LABELS)}.indexOf(text) !== -1) return { export: 'pdf' };
  if (${JSON.stringify(EXPORT_PPTX_LABELS)}.indexOf(text) !== -1) return { export: 'pptx' };
  return null;
}`
}

/**
 * In-page body of the export-ready push. Only sets one attribute on `<html>`;
 * the injected CSS turns "not ready" into a disabled look on the rerouted items.
 * Kept separate so `ipc.ts` can re-assert readiness after a reload without
 * re-running the whole locale/observer install.
 */
export function buildWorkspaceExportStateScript(state: WorkspaceExportState): string {
  const want = JSON.stringify(state)
  return `(() => { try {
  document.documentElement.setAttribute(${JSON.stringify(FATIAO_EXPORT_STATE_ATTR)}, ${want});
} catch (e) {} })();`
}

/**
 * JS evaluated inside the workspace page. It:
 *  1. writes the app locale and — because the editor reads it at module init —
 *     also the app theme, reloading ONCE when either stored value had to change;
 *  2. injects the hide/readiness stylesheet;
 *  3. (once) installs the chrome mask: MutationObserver that renames the
 *     third-party brand shown as a chrome title (see `buildBrandRewriterSource`),
 *     classifies menu / command items and hides or tags them, plus a capture
 *     click listener that reroutes the tagged PDF/PPTX items to the host through
 *     a console marker.
 * Idempotent: after the reload the stored values match; the mask is installed
 * at most once per document (guarded on `window.__fatiaoEditorChrome`).
 */
export function buildWorkspaceLocaleScript(
  target: WorkspaceLocale = 'en',
  theme?: WorkspaceTheme,
): string {
  const key = JSON.stringify(EDITOR_LOCALE_STORAGE_KEY)
  const want = JSON.stringify(target)
  const themeKey = JSON.stringify(EDITOR_THEME_STORAGE_KEY)
  const themeWant = theme === undefined ? null : JSON.stringify(theme)
  const styleId = JSON.stringify(EDITOR_CHROME_HIDE_STYLE_ID)
  const css = JSON.stringify(editorChromeHideCss())
  const classifier = buildMenuItemClassifierSource()
  const brandRewriter = buildBrandRewriterSource()
  const brandReplacement = JSON.stringify(brandReplacementFor(target))
  const scanSelector = JSON.stringify(EDITOR_MENU_SCAN_SELECTOR)
  const hiddenAttr = JSON.stringify(FATIAO_HIDDEN_ATTR)
  const itemAttr = JSON.stringify(FATIAO_EXPORT_ITEM_ATTR)
  const stateAttr = JSON.stringify(FATIAO_EXPORT_STATE_ATTR)
  const prefix = JSON.stringify(FATIAO_EXPORT_CONSOLE_PREFIX)
  return `(() => {
  var KEY = ${key}, WANT = ${want};
  var THEME_KEY = ${themeKey}, THEME_WANT = ${themeWant};
  var changed = false;
  try {
    if (localStorage.getItem(KEY) !== WANT) { localStorage.setItem(KEY, WANT); changed = true; }
    if (THEME_WANT !== null && localStorage.getItem(THEME_KEY) !== THEME_WANT) {
      localStorage.setItem(THEME_KEY, THEME_WANT); changed = true;
    }
  } catch (e) {}
  var ID = ${styleId};
  if (!document.getElementById(ID)) {
    var s = document.createElement('style');
    s.id = ID;
    s.textContent = ${css};
    (document.head || document.documentElement).appendChild(s);
  }
  ${classifier}
  ${brandRewriter}
  var BRAND_REPLACEMENT = ${brandReplacement};
  try {
    if (typeof window !== 'undefined' && !window.__fatiaoEditorChrome && typeof MutationObserver !== 'undefined') {
      window.__fatiaoEditorChrome = true;
      var HIDDEN = ${hiddenAttr}, ITEM = ${itemAttr}, STATE = ${stateAttr};
      var hide = function (el) {
        try { el.setAttribute(HIDDEN, '1'); el.style.display = 'none'; } catch (e) {}
      };
      var tag = function (el, format) {
        try { el.setAttribute(ITEM, format); } catch (e) {}
      };
      var scan = function (root) {
        if (!root || !root.querySelectorAll) return;
        try { rewriteFatiaoBrand(root, BRAND_REPLACEMENT); } catch (e) {}
        var nodes = root.querySelectorAll(${scanSelector});
        for (var i = 0; i < nodes.length; i++) {
          var el = nodes[i];
          var verdict = classifyFatiaoItem((el.textContent || ''));
          if (!verdict) continue;
          if (verdict.hide) hide(el);
          else if (verdict.export) tag(el, verdict.export);
        }
        var seps = root.querySelectorAll('[role="separator"],[cmdk-separator]');
        for (var j = 0; j < seps.length; j++) {
          var sep = seps[j];
          var prev = sep.previousElementSibling, next = sep.nextElementSibling;
          var prevGone = !prev || prev.getAttribute(HIDDEN) === '1';
          var nextGone = !next || next.getAttribute(HIDDEN) === '1';
          if (prevGone || nextGone) hide(sep);
        }
      };
      var scheduled = false;
      var schedule = function () {
        if (scheduled) return;
        scheduled = true;
        var run = function () { scheduled = false; try { scan(document); } catch (e) {} };
        if (typeof requestAnimationFrame === 'function') requestAnimationFrame(run);
        else setTimeout(run, 0);
      };
      var mo = new MutationObserver(schedule);
      mo.observe(document.documentElement, { childList: true, subtree: true, characterData: true });
      document.addEventListener('click', function (e) {
        var t = e.target;
        var el = t && t.closest ? t.closest('[' + ITEM + ']') : null;
        if (!el) return;
        e.preventDefault();
        e.stopPropagation();
        if (document.documentElement.getAttribute(STATE) !== 'ready') return;
        var format = el.getAttribute(ITEM);
        try { console.log(${prefix} + format); } catch (err) {}
        try { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); } catch (err) {}
      }, true);
      scan(document);
    }
  } catch (e) {}
  if (changed) location.reload();
})();`
}
