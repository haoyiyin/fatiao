/**
 * workspace/locale.ts — seed the slides editor's UI language from the app UI
 * language, and hide the editor's own language switcher.
 *
 * The third-party editor (`@open-slide/core`, MIT) stores its UI language in
 * `localStorage['open-slide:locale']` and reads it ONCE at module init
 * (locale-store.ts: `readStored()` → `configLocale ?? en`). The host therefore
 * seeds that key inside the workspace `WebContentsView` and reloads when the
 * value had to change; the editor's own "Change language" button is hidden
 * because this is Fatiao's internal editor and the app owns the language.
 *
 * Pure module (no electron/fs) so a plain-node selfcheck can verify the mapping
 * and the injected script verbatim — same discipline as `workspaceTitle.ts`.
 *
 * Pinned editor facts (verified against @open-slide/core 2.0.1):
 *  - storage key: `open-slide:locale`
 *  - accepted ids: `en` | `zh-TW` | `zh-CN` | `ja`
 *  - toggle trigger: `<button aria-label="Change language">` (en) /
 *    `aria-label="切换语言"` (zh-CN)
 */

/** The only two locale ids we ever write: zh-CN for a zh* app UI, en otherwise. */
export type WorkspaceLocale = 'zh-CN' | 'en'

export const EDITOR_LOCALE_STORAGE_KEY = 'open-slide:locale'

/** Injected stylesheet id (idempotence guard for the hide rule). */
export const EDITOR_LANGUAGE_HIDE_STYLE_ID = 'fatiao-hide-editor-language'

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
 * aria-labels of the editor's language toggle, for the two locales we allow.
 * FRAGILE-BY-NATURE: this is a text/aria match, not a stable class — a future
 * @open-slide/core rename of the label (or dropping the aria-label) makes the
 * hide rule a silent no-op (the button reappears, nothing breaks).
 */
export const LANGUAGE_TOGGLE_ARIA_LABELS = ['Change language', '切换语言'] as const

/** CSS that hides the editor's language toggle (both locales we allow). */
export function editorLanguageHideCss(
  labels: readonly string[] = LANGUAGE_TOGGLE_ARIA_LABELS,
): string {
  return labels.map((label) => `button[aria-label="${label}"]`).join(',') + '{display:none !important;}'
}

/**
 * JS evaluated inside the workspace page. It:
 *  1. hides the editor's own language switcher (injected unconditionally);
 *  2. writes the desired locale and — because the editor reads it at module
 *     init — reloads ONCE when the stored value had to change.
 * Idempotent: after the reload the stored value matches and the second run only
 * re-checks the already-present stylesheet.
 */
export function buildWorkspaceLocaleScript(target: WorkspaceLocale = 'en'): string {
  const key = JSON.stringify(EDITOR_LOCALE_STORAGE_KEY)
  const want = JSON.stringify(target)
  const styleId = JSON.stringify(EDITOR_LANGUAGE_HIDE_STYLE_ID)
  const css = JSON.stringify(editorLanguageHideCss())
  return `(() => {
  var KEY = ${key}, WANT = ${want};
  var changed = false;
  try {
    if (localStorage.getItem(KEY) !== WANT) { localStorage.setItem(KEY, WANT); changed = true; }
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
