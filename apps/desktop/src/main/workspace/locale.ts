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
 *  - the Download (⬇) trigger → KEPT VISIBLE in every locale (R11b reverted the
 *    R11 "hide the trigger" mistake; R13 made it actually visible at the panel
 *    widths the app uses). The app hides only the HTML + raster-image items
 *    INSIDE the menu it opens, and reroutes PDF/PPTX — so the reduced menu has
 *    exactly two entries (PDF, PPTX) while the trigger itself stays clickable.
 *    WHY IT WENT MISSING (R13 root cause): the third-party trigger carries
 *    Tailwind `hidden md:inline-flex` (slide.tsx). The workspace is a
 *    WebContentsView sized to the OutputPanel, so its viewport is usually
 *    NARROWER than Tailwind's `md` breakpoint (768px) — `hidden` then wins and
 *    the trigger is `display:none` before any of our rules run. Nothing in the
 *    hide stylesheet touched it (proved on a real editor @1280px). The injected
 *    script therefore force-shows the trigger by its exact aria-label (inline
 *    `display:inline-flex`, which outranks the utility class). Scoped to those
 *    four labels only, so nothing else on the editor OR the manager page is
 *    un-hidden;
 *  - the version badge        → hidden;
 *  - the agent-connection badge → hidden (both the "connected" and "disconnected"
 *    copy; text match);
 *  - the asset-toolbar "Search logos" (搜索 Logo / 搜尋 Logo / ロゴを検索) entry
 *    → hidden (text match). It opens a dialog that calls the third-party svgl
 *    service; the app ships no third-party-service features, so the entry — and
 *    with it the panel and its "couldn't reach svgl" error — is removed. The
 *    dialog is mounted ONLY from that button's onClick (the single
 *    `setLogoSearchOpen(true)` in `asset-view.tsx`), so a hidden entry makes the
 *    panel unreachable: no entry ⇒ no click ⇒ no dialog ⇒ no svgl fetch.
 *  - the version badge        → hidden;
 *  - the third-party logo `<img>` in the sidebar/header brand lockup → hidden
 *    (R10b; identity by `src` containing the brand, or by decorative-image +
 *    header/aside/nav position — never a blanket `img{display:none}`);
 *  - the version-update tooltip (`open-slide {version} is available`) → the
 *    leading brand token is replaced, but ONLY inside a known chrome overlay
 *    (`[data-slot="tooltip-content"]`) and only when the text STARTS with the
 *    brand — a stray "contains" occurrence elsewhere is never touched.
 *  - the inspector **Source** status chip (`Agent is watching` / `Agent 正在关注`
 *    and its tooltip) → the "agent" role is renamed to the app brand by exact
 *    text + structural identity (see `agentWording.ts`). This chip is KEPT
 *    VISIBLE (unlike the toolbar `Agent connected` badge, which is hidden);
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
 *  - theme toggle: `aria-label = themeToggle.toggleAria`; the hover tooltip prints
 *    `themeToggle.title` (the short label the zh-CN scanner saw as `主题`), so both
 *    forms are in the hide list (R11 — sourced from the 2.0.1 locale pack below);
 *  - language toggle: same two-key shape (`languageToggle.toggleAria` / `.title`)
 *  - download trigger aria-label: `Download` / `下载` / `下載` / `ダウンロード`
 *    (kept visible — NEVER added to the hide stylesheet, see `DOWNLOAD_ARIA_LABELS`)
 *  - copy-link aria-label: `Copy link` / `复制链接` / `複製連結` / `リンクをコピー`
 *  - export menu items (text): `Export as HTML` / `Export as PDF` / `Export as PPTX`
 *    / `Export as image PPTX` (+ zh-TW / zh-CN / ja twins)
 *  - agent badge (text): `Agent connected` / `Agent disconnected`
 *    (`Agent 已连接` / `Agent 已断开`, zh-TW, ja)
 *
 *  Value provenance (R11): every label below is copied verbatim from the pinned
 *  `@open-slide/core@2.0.1` locale pack — `src/locale/{en,ja,zh-cn,zh-tw}.ts`
 *  (bundled to `dist/zh-tw-DlZoAc2-.js`). The four `aria` labels come from
 *  `themeToggle.toggleAria` / `languageToggle.toggleAria`; the four short labels
 *  come from `.title`; `download` / `copyLink` / `agentConnected` /
 *  `agentDisconnected` / `exportAs*` live under `slide.*`. Do not invent values:
 *  a missing entry here is a silent no-op (leak), never a crash.
 *  - version badge: first child of the manager footer
 *    (`<div class="… justify-between … tabular-nums">v2.0.1 …>`)
 */

import { AGENT_WORDING_TABLE, HINT_WORDING_TABLE, buildAgentWordingRewriterSource } from './agentWording'

/** The only two locale ids we ever write: zh-CN for a zh* app UI, en otherwise. */
export type WorkspaceLocale = 'zh-CN' | 'en'

/** The app theme resolved to the two concrete values the editor understands. */
export type WorkspaceTheme = 'light' | 'dark'

/** Host-visible export readiness written onto the editor's `<html>` element. */
export type WorkspaceExportState = 'ready' | 'busy' | 'off'

/** Vendor locale key (`locale-store.ts` still reads this at module init). */
export const EDITOR_LOCALE_STORAGE_KEY = 'open-slide:locale'

/** Canonical locale key the host writes first (D2). Mirrored to the vendor key. */
export const FATIAO_LOCALE_STORAGE_KEY = 'fatiao-slides:locale'

/** Host prefix for mirrored extras; vendor still reads `open-slide:*`. */
export const FATIAO_STORAGE_PREFIX = 'fatiao-slides:'
export const VENDOR_STORAGE_PREFIX = 'open-slide:'

/**
 * Extra keys the vendor stores under `open-slide:*`. The injected seed writes
 * `fatiao-slides:*` first, then copies the same value to the old key so vendor
 * code that still reads `open-slide:*` keeps working. `locale` is in the list
 * so the seed loop and the WANT write share one suffix table; theme stays the
 * next-themes default `theme` (not mirrored).
 */
export const EDITOR_MIRRORED_STORAGE_SUFFIXES = [
  'locale',
  'thumbnail-rail-width',
  'home-sort',
  'notes-drawer-open',
  'presenter-notes-font-size',
] as const

/** next-themes' default storage key (`ThemeProvider` sets no `storageKey`). */
export const EDITOR_THEME_STORAGE_KEY = 'theme'

/** Vendor update-check endpoints the injected fetch patch must swallow. */
export const UPDATE_CHECK_PATH = '/__update-check'
export const UPDATE_PACKAGE_PATH = '/__update-package'

/**
 * `home.updateAvailable` verbatim from @open-slide/core 2.0.1 (all 4 locales).
 * `{version}` is the vendor format token — rendered copy substitutes a number.
 */
export const UPDATE_AVAILABLE_LABELS = [
  'open-slide {version} is available',
  'open-slide {version} 已发布',
  'open-slide {version} 已發布',
  'open-slide {version} が利用可能です',
] as const

/** `home.updatePackage` verbatim. zh-CN / zh-TW / ja share `更新`. */
export const UPDATE_PACKAGE_LABELS = ['Update', '更新'] as const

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
// languageToggle.toggleAria (aria-label) + languageToggle.title (short tooltip label), per locale.
export const LANGUAGE_TOGGLE_ARIA_LABELS = [
  'Change language',
  'Language',
  '切换语言',
  '语言',
  '切換語言',
  '語言',
  '言語を切り替え',
  '言語',
] as const
// themeToggle.toggleAria + themeToggle.title, per locale (the zh-CN scanner leaked
// the short `主题` form that R7's aria-only list did not carry).
export const THEME_TOGGLE_ARIA_LABELS = [
  'Toggle theme',
  'Theme',
  '切换主题',
  '主题',
  '切換主題',
  '主題',
  'テーマを切り替え',
  'テーマ',
] as const
export const COPY_LINK_ARIA_LABELS = ['Copy link', '复制链接', '複製連結', 'リンクをコピー'] as const
// asset.searchLogos — the asset-toolbar "Search logos" entry, which opens a
// dialog that calls the third-party svgl service (`/__svgl/search`). Hidden
// outright: the app ships no third-party-service features. The dialog is mounted
// only by this button's onClick, so hiding the entry also removes the panel and
// its "couldn't reach svgl" error (no other open path exists). Matched by
// collapsed text: the button carries no aria-label.
export const LOGO_SEARCH_LABELS = ['Search logos', '搜索 Logo', '搜尋 Logo', 'ロゴを検索'] as const
// slide.download — the wide toolbar (⬇) trigger. KEPT VISIBLE in every locale.
// The app hides only the HTML / raster-image items inside the menu it opens and
// reroutes PDF / PPTX (R11b reverted R11's "hide the trigger" regression). R13:
// the trigger is not merely absent from the hide stylesheet — the injected script
// force-shows it, because the third-party `hidden md:inline-flex` class leaves it
// `display:none` while the workspace panel is narrower than `md` (768px). This
// list is the ONLY surface `showFatiaoDownloadTriggers` matches, so manager-page
// controls are never touched; never feed it to `editorChromeHideCss`.
export const DOWNLOAD_ARIA_LABELS = ['Download', '下载', '下載', 'ダウンロード'] as const
// The display the trigger must end up with. `inline-flex` matches the class the
// third-party applies at `md`+, so the desktop layout is byte-identical there.
export const DOWNLOAD_TRIGGER_DISPLAY = 'inline-flex'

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
 * NOTE (R10b): the gallery card title is an `<h3>` inside a `<Link>` (`<a>`),
 * so it also matches the bare-heading arm here — the `a` entry in
 * `BRAND_CONTENT_EXCLUDE_SELECTOR` is what keeps a slide literally named
 * `open-slide` (card title) from being renamed. Card titles are content side.
 */
export const BRAND_CHROME_SELECTOR =
  'h1,h2,h3,h4,h5,h6,[role="heading"],header,footer,aside,nav,[role="banner"],[role="contentinfo"]'

/**
 * Slide / deck content the brand rewriter must never touch: the editor canvas
 * and the gallery card thumbnails (`[data-osd-canvas]`), per-element slide tags
 * (`[data-slide-loc]`), the inspector canvas, the exported-HTML page/stage
 * wrappers, code samples, and any `<a>` (gallery cards are links — a card title
 * that happens to equal the brand is a user slide title, not chrome).
 */
export const BRAND_CONTENT_EXCLUDE_SELECTOR =
  '[data-osd-canvas],[data-slide-loc],[data-inspector-root],.os-page,.os-stage,pre,code,iframe,a'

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
 * The brand as a leading-token regex fragment: `open-slide` → `open[\s\-_]*slide`,
 * so `open-slide`, `Open Slide` and `open_slide` all lead-match (see
 * `buildBrandPrefixRewriterSource`). Built from `EDITOR_BRAND_TEXT` so a rename
 * here cannot drift from the equality rewriter.
 */
export const EDITOR_BRAND_LEADING_PATTERN = String(EDITOR_BRAND_TEXT)
  .trim()
  .split(/[\s\-_]+/)
  .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
  .join('[\\s\\-_]*')

/**
 * Chrome overlay containers that live OUTSIDE the layout tree (portals), so the
 * structural `BRAND_CHROME_SELECTOR` cannot reach them. The version-update
 * tooltip is the only chrome string that carries the brand as a *prefix*
 * (`open-slide {version} is available`), so the prefix rewriter is scoped to
 * this selector — a general chrome text that merely CONTAINS the brand stays
 * untouched (R10 boundary: `open-slide is a tool` must not be rewritten).
 * Pinned: `@open-slide/core` 2.0.1 `app/components/ui/tooltip.tsx` sets
 * `data-slot="tooltip-content"` on the popup.
 */
export const BRAND_OVERLAY_CHROME_SELECTOR = '[data-slot="tooltip-content"]'

/**
 * Header/rail positions where a decorative image is the brand lockup logo.
 * Used only as a FALLBACK when the image identity (`src`) is inconclusive
 * (e.g. the logo inlined as a data URI). Content images never live here.
 */
export const BRAND_LOGO_POSITION_SELECTOR =
  'aside,header,nav,[role="banner"],[role="contentinfo"]'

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
    // R10b: the sidebar/header brand lockup logo. Identity by src only — never a
    // blanket `img` rule (card thumbnails / user images must survive).
    `img[src*="${EDITOR_BRAND_TEXT}" i],` +
    `${ariaSelector(LANGUAGE_TOGGLE_ARIA_LABELS)},` +
    `${ariaSelector(THEME_TOGGLE_ARIA_LABELS)},` +
    `${ariaSelector(COPY_LINK_ARIA_LABELS)},` +
    // NOTE: no DOWNLOAD_ARIA_LABELS rule — the ⬇ trigger stays visible (R11b).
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
 * The page-side logo hider, emitted as JS source so the injected script and its
 * selfcheck share ONE definition. Identity is decisive:
 *   - `src` contains the brand (`/src/app/assets/open-slide.png`, the built
 *     `assets/open-slide-<hash>.png`), separators/case-insensitive; OR
 *   - a decorative image (`aria-hidden` / empty `alt`) sitting in a header /
 *     aside / nav rail — the fallback for a data-URI-inlined logo.
 * A content image (card thumbnail, user upload) satisfies neither and is left
 * alone; there is deliberately NO blanket `img` rule.
 */
export function buildLogoHiderSource(): string {
  return `function normFatiaoImageSrc(raw){
  return String(raw == null ? '' : raw).replace(/[\\s\\-_.]+/g, '').toLowerCase();
}
function isFatiaoEditorLogo(img){
  if (!img || !img.getAttribute) return false;
  var BRAND = ${JSON.stringify(normalizeBrandText(EDITOR_BRAND_TEXT))};
  var src = normFatiaoImageSrc(img.getAttribute('src'));
  if (src && src.indexOf(BRAND) !== -1) return true;
  var aria = img.getAttribute('aria-hidden');
  var alt = img.getAttribute('alt');
  var title = img.getAttribute('title');
  var decorative = aria === 'true' || aria === '' || ((alt === '' || alt === null) && (title === null || title === ''));
  if (!decorative) return false;
  return !!(img.closest && img.closest(${JSON.stringify(BRAND_LOGO_POSITION_SELECTOR)}));
}
function hideFatiaoEditorLogos(root, hide){
  if (!root || !root.querySelectorAll || typeof hide !== 'function') return 0;
  var imgs = root.querySelectorAll('img');
  var n = 0;
  for (var i = 0; i < imgs.length; i++) { if (isFatiaoEditorLogo(imgs[i])) { hide(imgs[i]); n++; } }
  return n;
}`
}

/**
 * The page-side brand *prefix* rewriter (R10b), emitted as JS source. Scoped to
 * `BRAND_OVERLAY_CHROME_SELECTOR` only: the version-update tooltip is the one
 * chrome string that carries the brand as a prefix (`open-slide {version} is
 * available`), and it lives in a portal the structural chrome selector cannot
 * reach. The match is anchored (`^open[\s\-_]*slide`) and boundary-checked, so
 * `openslides` is not a match; only the leading brand token is replaced (the
 * `{version}` remainder is preserved). A general chrome text that merely
 * CONTAINS the brand is never a candidate — that boundary is R10's.
 */
export function buildBrandPrefixRewriterSource(): string {
  return `function rewriteFatiaoBrandPrefix(root, replacement){
  if (!root || !root.querySelectorAll) return;
  var CONTENT = ${JSON.stringify(BRAND_CONTENT_EXCLUDE_SELECTOR)};
  var OVERLAY = ${JSON.stringify(BRAND_OVERLAY_CHROME_SELECTOR)};
  var LEADING = new RegExp('^' + ${JSON.stringify(EDITOR_BRAND_LEADING_PATTERN)}, 'i');
  var hosts = root.querySelectorAll(OVERLAY);
  for (var i = 0; i < hosts.length; i++) {
    var host = hosts[i];
    if (!host || !host.querySelectorAll) continue;
    var scope = [host];
    var kids = host.querySelectorAll('*');
    for (var k = 0; k < kids.length; k++) scope.push(kids[k]);
    for (var j = 0; j < scope.length; j++) {
      var el = scope[j];
      if (!el || !el.children || el.children.length) continue;
      if (el.closest && el.closest(CONTENT)) continue;
      var txt = el.textContent == null ? '' : String(el.textContent);
      var m = txt.match(LEADING);
      if (!m) continue;
      var after = txt.charAt(m[0].length);
      if (after && /[\\w]/.test(after)) continue;
      var next = replacement + txt.slice(m[0].length);
      var first = el.firstChild;
      if (first && first.nodeType === 3 && !first.nextSibling) first.nodeValue = next;
      else el.textContent = next;
    }
  }
}`
}

/**
 * The page-side trigger shower, emitted as JS source so the injected script and
 * its selfcheck share ONE definition. Sets an INLINE `display` on the ⬇ trigger
 * so the third-party `hidden md:inline-flex` utility (and any other class-level
 * `display:none`) loses to it — this is what makes the trigger visible when the
 * workspace viewport is narrower than the `md` breakpoint (R13). Matching is by
 * the exact `aria-label` list, nothing else: no container rule, no blanket
 * `[class~="hidden"]`, so unrelated hidden controls stay hidden.
 */
export function buildDownloadTriggerShowerSource(): string {
  return `function showFatiaoDownloadTriggers(root, labels){
  if (!root || !root.querySelectorAll || !labels || !labels.length) return 0;
  var nodes = root.querySelectorAll('button[aria-label]');
  var n = 0;
  for (var i = 0; i < nodes.length; i++) {
    var el = nodes[i];
    if (!el || !el.getAttribute) continue;
    if (labels.indexOf(el.getAttribute('aria-label')) === -1) continue;
    try { if (el.style) el.style.display = ${JSON.stringify(DOWNLOAD_TRIGGER_DISPLAY)}; n++; } catch (e) {}
  }
  return n;
}`
}

/**
 * The page-side item classifier, emitted as JS source so the injected script and
 * its selfcheck share ONE definition. Given collapsed element text it returns:
 *   `{hide:true}`               for labels the app hides (agent badge, Copy link,
 *                               HTML export, raster-image PPTX export, the
 *                               third-party-service "Search logos" entry);
 *   `{export:'pdf'|'pptx'}`     for the two export items that keep working;
 *   `null`                      for everything else (never touched).
 * Matching is by exact collapsed text, container-agnostic — so the same rules
 * cover the wide Download menu, the narrow overflow menu and the ⌘K command
 * palette (the latter two carry no aria-label).
 */
/** True when collapsed text is a vendor update-available line (template or rendered). */
export function isUpdateAvailableText(raw: unknown): boolean {
  const text = String(raw ?? '')
    .replace(/\s+/g, ' ')
    .trim()
  if (!text) return false
  for (const tmpl of UPDATE_AVAILABLE_LABELS) {
    if (text === tmpl) return true
    const at = tmpl.indexOf('{version}')
    if (at === -1) continue
    const pre = tmpl.slice(0, at)
    const suf = tmpl.slice(at + '{version}'.length)
    if (text.startsWith(pre) && text.endsWith(suf) && text.length > pre.length + suf.length) return true
  }
  return false
}

/**
 * Monkey-patch `window.fetch` so `/__update-check` never reports an update and
 * `/__update-package` never hits npm / a package manager. Dummy JSON only.
 * Shared with the selfcheck so the path constants cannot drift.
 */
export function buildUpdateFetchGuardSource(): string {
  return `function installFatiaoUpdateFetchGuard(){
  if (typeof window === 'undefined' || window.__fatiaoUpdateFetch) return;
  var orig = window.fetch;
  if (typeof orig !== 'function') return;
  window.__fatiaoUpdateFetch = true;
  var CHECK = ${JSON.stringify(UPDATE_CHECK_PATH)};
  var PACK = ${JSON.stringify(UPDATE_PACKAGE_PATH)};
  var pathOf = function (input) {
    var url = '';
    try {
      if (typeof input === 'string') url = input;
      else if (input && typeof input.url === 'string') url = input.url;
      else if (input && typeof input.href === 'string') url = input.href;
    } catch (e) {}
    try { return new URL(url, location.href).pathname; } catch (e) { return url; }
  };
  var json = function (body) {
    return Promise.resolve(new Response(JSON.stringify(body), {
      status: 200,
      headers: { 'Content-Type': 'application/json' }
    }));
  };
  window.fetch = function (input, init) {
    var path = pathOf(input);
    if (path === CHECK || (typeof path === 'string' && path.indexOf(CHECK) !== -1)) {
      return json({ current: '0.0.0', latest: null, outdated: false });
    }
    if (path === PACK || (typeof path === 'string' && path.indexOf(PACK) !== -1)) {
      return json({ ok: true });
    }
    return orig.apply(this, arguments);
  };
}`
}

/**
 * Seed `fatiao-slides:*` first, then mirror into `open-slide:*` so vendor code
 * that still reads the old key keeps working. Locale WANT (host) always wins.
 * Theme stays the next-themes default `theme` — not in this table.
 */
export function buildStorageSeedSource(): string {
  const newKeys = EDITOR_MIRRORED_STORAGE_SUFFIXES.map((s) => FATIAO_STORAGE_PREFIX + s)
  const oldKeys = EDITOR_MIRRORED_STORAGE_SUFFIXES.map((s) => VENDOR_STORAGE_PREFIX + s)
  return `function seedFatiaoStorageKeys(localeWant){
  var NEW_P = ${JSON.stringify(FATIAO_STORAGE_PREFIX)};
  var OLD_P = ${JSON.stringify(VENDOR_STORAGE_PREFIX)};
  var SUFFIXES = ${JSON.stringify(EDITOR_MIRRORED_STORAGE_SUFFIXES)};
  var NEW_KEYS = ${JSON.stringify(newKeys)};
  var OLD_KEYS = ${JSON.stringify(oldKeys)};
  var changed = false;
  try {
    for (var i = 0; i < SUFFIXES.length; i++) {
      var suf = SUFFIXES[i];
      var nk = NEW_KEYS[i] || (NEW_P + suf), ok = OLD_KEYS[i] || (OLD_P + suf);
      var nv = localStorage.getItem(nk);
      var ov = localStorage.getItem(ok);
      var v = suf === 'locale' && localeWant ? localeWant : (nv != null ? nv : ov);
      if (v == null) continue;
      if (nv !== v) { localStorage.setItem(nk, v); }
      if (ov !== v) { localStorage.setItem(ok, v); if (suf === 'locale') changed = true; }
    }
  } catch (e) {}
  return changed;
}`
}

export function buildMenuItemClassifierSource(): string {
  return `function isFatiaoUpdateAvailableText(raw){
  var text = String(raw == null ? '' : raw).replace(/\\s+/g, ' ').trim();
  if (!text) return false;
  var labels = ${JSON.stringify(UPDATE_AVAILABLE_LABELS)};
  for (var i = 0; i < labels.length; i++) {
    var tmpl = labels[i];
    if (text === tmpl) return true;
    var at = tmpl.indexOf('{version}');
    if (at === -1) continue;
    var pre = tmpl.slice(0, at);
    var suf = tmpl.slice(at + 9);
    if (text.indexOf(pre) === 0 && text.slice(text.length - suf.length) === suf && text.length > pre.length + suf.length) return true;
  }
  return false;
}
function classifyFatiaoItem(rawText){
  var text = String(rawText == null ? '' : rawText).replace(/\\s+/g, ' ').trim();
  if (!text) return null;
  if (${JSON.stringify(AGENT_BADGE_LABELS)}.indexOf(text) !== -1) return { hide: true };
  if (${JSON.stringify(COPY_LINK_ARIA_LABELS)}.indexOf(text) !== -1) return { hide: true };
  if (${JSON.stringify(LOGO_SEARCH_LABELS)}.indexOf(text) !== -1) return { hide: true };
  if (${JSON.stringify(EXPORT_HTML_LABELS)}.indexOf(text) !== -1) return { hide: true };
  if (${JSON.stringify(EXPORT_IMAGE_LABELS)}.indexOf(text) !== -1) return { hide: true };
  if (${JSON.stringify(UPDATE_PACKAGE_LABELS)}.indexOf(text) !== -1) return { hide: true };
  if (isFatiaoUpdateAvailableText(text)) return { hide: true };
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
 * Page-side rAF fallback watchdog (issue #140). `@open-slide/core`'s
 * `SlidePreloadLayer` mounts each page strictly inside `requestAnimationFrame`
 * and waits until `mountedCount >= order.length` with NO timeout. In a
 * `WebContentsView` that is unattached / hidden / background-throttled, or on a
 * Windows compositor frame stall, rAF never fires and the editor deadlocks on
 * `LOADING ASSETS` with zero `[data-osd-canvas]` nodes (and `workspace.export`
 * times out).
 *
 * The wrapper registers each callback on the native rAF AND a bounded 120ms
 * timer; whichever wins cancels the other and runs the callback exactly once
 * with `performance.now()`. A visible 60fps page still paints through native
 * rAF (zero visual change); a throttled view drains through the timer.
 * Idempotent via `window.__fatiaoRafFallback`.
 */
export const RAF_FALLBACK_TIMEOUT_MS = 120

export function buildWorkspaceRafFallbackSource(): string {
  return `function installFatiaoRafFallback(){
  if (typeof window === 'undefined' || !window || window.__fatiaoRafFallback) return false;
  var w = window;
  var nativeRaf = w.requestAnimationFrame;
  var nativeCaf = w.cancelAnimationFrame;
  var hasNativeRaf = typeof nativeRaf === 'function';
  var hasNativeCaf = typeof nativeCaf === 'function';
  var TIMEOUT_MS = ${RAF_FALLBACK_TIMEOUT_MS};
  var nextId = 0;
  var pending = {};
  var nowFn = function () {
    try {
      if (typeof performance !== 'undefined' && performance && typeof performance.now === 'function') return performance.now();
    } catch (e) {}
    return Date.now ? Date.now() : 0;
  };
  var fire = function (entry, ts) {
    if (!entry || entry.done) return;
    entry.done = true;
    if (entry.timer !== null) {
      try { clearTimeout(entry.timer); } catch (e) {}
    }
    if (entry.nativeId !== null && hasNativeCaf) {
      try { nativeCaf.call(w, entry.nativeId); } catch (e) {}
    }
    entry.nativeId = null;
    entry.timer = null;
    delete pending[entry.id];
    try { entry.cb(ts); } catch (e) {}
  };
  w.requestAnimationFrame = function (cb) {
    if (typeof cb !== 'function') return 0;
    var id = ++nextId;
    var entry = { id: id, cb: cb, nativeId: null, timer: null, done: false };
    pending[id] = entry;
    try {
      entry.timer = setTimeout(function () {
        entry.timer = null;
        fire(entry, nowFn());
      }, TIMEOUT_MS);
    } catch (e) {
      entry.timer = null;
    }
    if (!entry.done && hasNativeRaf) {
      try {
        var nid = nativeRaf.call(w, function () {
          entry.nativeId = null;
          fire(entry, nowFn());
        });
        if (entry.done) {
          if (hasNativeCaf) { try { nativeCaf.call(w, nid); } catch (e) {} }
        } else {
          entry.nativeId = nid;
        }
      } catch (e) {
        entry.nativeId = null;
      }
    }
    if (!entry.done && entry.nativeId === null && entry.timer === null) {
      fire(entry, nowFn());
    }
    return id;
  };
  w.cancelAnimationFrame = function (id) {
    var entry = pending[id];
    if (!entry) return;
    entry.done = true;
    if (entry.nativeId !== null && hasNativeCaf) {
      try { nativeCaf.call(w, entry.nativeId); } catch (e) {}
    }
    if (entry.timer !== null) {
      try { clearTimeout(entry.timer); } catch (e) {}
    }
    entry.nativeId = null;
    entry.timer = null;
    delete pending[id];
  };
  w.__fatiaoRafFallback = true;
  return true;
}`
}

/** Lightweight standalone page script injected as early as `dom-ready`. */
export function buildWorkspaceRafFallbackScript(): string {
  return `(() => { try { ${buildWorkspaceRafFallbackSource()}; installFatiaoRafFallback(); } catch (e) {} })();`
}

/**
 * JS evaluated inside the workspace page. It:
 *  1. writes the app locale and — because the editor reads it at module init —
 *     also the app theme, reloading ONCE when either stored value had to change;
 *  2. injects the hide/readiness stylesheet;
 *  3. (once) installs the chrome mask: MutationObserver that renames the
 *     third-party brand shown as a chrome title (see `buildBrandRewriterSource`),
 *     replaces the leading brand token in the version tooltip
 *     (`buildBrandPrefixRewriterSource`), hides the brand lockup logo
 *     (`buildLogoHiderSource`), classifies menu / command items and hides or
 *     tags them, plus a capture click listener that reroutes the tagged
 *     PDF/PPTX items to the host through a console marker.
 * Idempotent: after the reload the stored values match; the mask is installed
 * at most once per document (guarded on `window.__fatiaoEditorChrome`).
 */
export function buildWorkspaceLocaleScript(
  target: WorkspaceLocale = 'en',
  theme?: WorkspaceTheme,
): string {
  const want = JSON.stringify(target)
  const themeKey = JSON.stringify(EDITOR_THEME_STORAGE_KEY)
  const themeWant = theme === undefined ? null : JSON.stringify(theme)
  const styleId = JSON.stringify(EDITOR_CHROME_HIDE_STYLE_ID)
  const css = JSON.stringify(editorChromeHideCss())
  const classifier = buildMenuItemClassifierSource()
  const downloadShower = buildDownloadTriggerShowerSource()
  const downloadLabels = JSON.stringify(DOWNLOAD_ARIA_LABELS)
  const brandRewriter = buildBrandRewriterSource()
  const brandPrefixRewriter = buildBrandPrefixRewriterSource()
  const logoHider = buildLogoHiderSource()
  const agentWordingRewriter = buildAgentWordingRewriterSource()
  const storageSeed = buildStorageSeedSource()
  const updateFetchGuard = buildUpdateFetchGuardSource()
  const agentWordingTable = JSON.stringify(AGENT_WORDING_TABLE)
  const hintWordingTable = JSON.stringify(HINT_WORDING_TABLE)
  const brandReplacement = JSON.stringify(brandReplacementFor(target))
  const scanSelector = JSON.stringify(EDITOR_MENU_SCAN_SELECTOR)
  const overlaySelector = JSON.stringify(BRAND_OVERLAY_CHROME_SELECTOR)
  const hiddenAttr = JSON.stringify(FATIAO_HIDDEN_ATTR)
  const itemAttr = JSON.stringify(FATIAO_EXPORT_ITEM_ATTR)
  const stateAttr = JSON.stringify(FATIAO_EXPORT_STATE_ATTR)
  const prefix = JSON.stringify(FATIAO_EXPORT_CONSOLE_PREFIX)
  const updatePackageLabels = JSON.stringify(UPDATE_PACKAGE_LABELS)
  return `(() => {
  var WANT = ${want};
  var THEME_KEY = ${themeKey}, THEME_WANT = ${themeWant};
  ${storageSeed}
  ${updateFetchGuard}
  ${buildWorkspaceRafFallbackSource()}
  try { installFatiaoRafFallback(); } catch (e) {}
  try { installFatiaoUpdateFetchGuard(); } catch (e) {}
  var changed = false;
  try { if (seedFatiaoStorageKeys(WANT)) changed = true; } catch (e) {}
  try {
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
  ${downloadShower}
  ${brandRewriter}
  ${brandPrefixRewriter}
  ${logoHider}
  ${agentWordingRewriter}
  var AGENT_WORDING = ${agentWordingTable};
  var HINT_WORDING = ${hintWordingTable};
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
        try { rewriteFatiaoBrandPrefix(root, BRAND_REPLACEMENT); } catch (e) {}
        try { hideFatiaoEditorLogos(root, hide); } catch (e) {}
        try { rewriteFatiaoAgentWording(root, AGENT_WORDING, HINT_WORDING); } catch (e) {}
        try {
          var overlays = root.querySelectorAll(${overlaySelector});
          for (var o = 0; o < overlays.length; o++) {
            var host = overlays[o];
            if (!host || !host.querySelectorAll) continue;
            var scope = [host];
            var kids = host.querySelectorAll('*');
            for (var k = 0; k < kids.length; k++) scope.push(kids[k]);
            for (var u = 0; u < scope.length; u++) {
              var leaf = scope[u];
              if (!leaf || (leaf.children && leaf.children.length)) continue;
              var leafText = String(leaf.textContent || '').replace(/\s+/g, ' ').trim();
              if (isFatiaoUpdateAvailableText(leafText)) hide(leaf);
              else if (${updatePackageLabels}.indexOf(leafText) !== -1) {
                var btn = leaf.closest ? leaf.closest('button') : null;
                hide(btn || leaf);
              }
            }
          }
        } catch (e) {}
        var nodes = root.querySelectorAll(${scanSelector});
        for (var i = 0; i < nodes.length; i++) {
          var el = nodes[i];
          var verdict = classifyFatiaoItem((el.textContent || ''));
          if (!verdict) continue;
          if (verdict.hide) hide(el);
          else if (verdict.export) tag(el, verdict.export);
        }
        // R13: the third-party ⬇ trigger is hidden md:inline-flex; the workspace
        // panel is usually narrower than md, so force it back on by exact label.
        try { showFatiaoDownloadTriggers(root, ${downloadLabels}); } catch (e) {}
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
  if (changed) {
    // Reload at most once per document even if the script is injected twice
    // before navigation (e.g. dom-ready + did-finish-load race).
    try {
      var alreadyReloading = typeof window !== 'undefined' && window && window.__fatiaoLocaleReloading;
      if (!alreadyReloading) {
        if (typeof window !== 'undefined' && window) window.__fatiaoLocaleReloading = true;
        location.reload();
      }
    } catch (e) {
      try { location.reload(); } catch (e2) {}
    }
  }
})();`
}
