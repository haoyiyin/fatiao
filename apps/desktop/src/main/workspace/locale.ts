/**
 * workspace/locale.ts — seed the slides editor's UI language + theme from the
 * app, and hide editor chrome the app owns.
 *
 * The third-party editor (`@open-slide/core`, MIT) stores its UI language in
 * `localStorage['open-slide:locale']` and reads it ONCE at module init
 * (locale-store.ts: `readStored()` → `configLocale ?? en`). Its theme goes
 * through `next-themes` (`attribute="class"`, `defaultTheme="system"`) whose
 * storage key is the library default `theme` (see the pre-paint script in the
 * editor's `index.html`). The host therefore seeds those keys inside the
 * workspace `WebContentsView` and reloads when a value had to change.
 *
 * It also hides four pieces of editor chrome with one injected stylesheet:
 *  - the language toggle  → the app owns the language;
 *  - the theme toggle     → the theme follows the app;
 *  - the Download (⬇) menu → the app's own Export PDF / PPTX is the only export
 *    path (the editor menu also offers HTML and a raster-image PPTX);
 *  - the Copy link (🔗) button → it copies a `http://localhost:<port>/s/<id>`
 *    URL that only resolves on this machine;
 *  - the version badge at the bottom of the manager sidebar.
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
 *  - version badge: first child of the manager footer
 *    (`<div class="… justify-between … tabular-nums">v2.0.1 …>`)
 */

/** The only two locale ids we ever write: zh-CN for a zh* app UI, en otherwise. */
export type WorkspaceLocale = 'zh-CN' | 'en'

/** The app theme resolved to the two concrete values the editor understands. */
export type WorkspaceTheme = 'light' | 'dark'

export const EDITOR_LOCALE_STORAGE_KEY = 'open-slide:locale'

/** next-themes' default storage key (`ThemeProvider` sets no `storageKey`). */
export const EDITOR_THEME_STORAGE_KEY = 'theme'

/** Injected stylesheet id (idempotence guard for the hide rules). */
export const EDITOR_CHROME_HIDE_STYLE_ID = 'fatiao-hide-editor-chrome'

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
 * aria-labels for the editor controls we hide, per locale the editor ships.
 * FRAGILE-BY-NATURE: these are text/aria matches, not stable classes — a future
 * @open-slide/core rename of a label (or dropping the aria-label) makes the
 * corresponding hide rule a silent no-op (the control reappears, nothing
 * breaks). The version badge has no label at all, so it is matched by the one
 * class combination only that footer uses (also fragile to a Tailwind rewrite).
 */
export const LANGUAGE_TOGGLE_ARIA_LABELS = ['Change language', '切换语言'] as const
export const THEME_TOGGLE_ARIA_LABELS = [
  'Toggle theme',
  '切换主题',
  '切換主題',
  'テーマを切り替え',
] as const
export const DOWNLOAD_ARIA_LABELS = ['Download', '下载', '下載', 'ダウンロード'] as const
export const COPY_LINK_ARIA_LABELS = ['Copy link', '复制链接', '複製連結', 'リンクをコピー'] as const

/** The manager footer row (version + toggles); its first child is the version badge. */
export const VERSION_BADGE_SELECTOR =
  'div[class~="justify-between"][class~="tabular-nums"] > :first-child'

function ariaSelector(labels: readonly string[]): string {
  return labels.map((label) => `button[aria-label="${label}"]`).join(',')
}

/** CSS hiding the four chrome pieces (all of it, from every locale we allow). */
export function editorChromeHideCss(): string {
  return (
    `${ariaSelector(LANGUAGE_TOGGLE_ARIA_LABELS)},` +
    `${ariaSelector(THEME_TOGGLE_ARIA_LABELS)},` +
    `${ariaSelector(DOWNLOAD_ARIA_LABELS)},` +
    `${ariaSelector(COPY_LINK_ARIA_LABELS)},` +
    `${VERSION_BADGE_SELECTOR}{display:none !important;}`
  )
}

/**
 * JS evaluated inside the workspace page. It:
 *  1. hides the editor chrome the app owns (injected unconditionally);
 *  2. writes the app locale and — because the editor reads it at module init —
 *     also the app theme, reloading ONCE when either stored value had to change.
 * Idempotent: after the reload the stored values match and the next run only
 * re-checks the already-present stylesheet.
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
  if (changed) location.reload();
})();`
}
