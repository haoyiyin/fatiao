/**
 * exportDialogTitle.ts — localized caption for the native "where do you want it?" save dialogs.
 *
 * H50: five save-dialog titles were hardcoded zh (`导出产物` / `另存文件`), so with UI locale `en`
 * the Windows/macOS dialog caption still read Chinese. Every dialog call site now asks this module
 * instead of inlining a literal — the copy below is FROZEN (short caption, must stay byte-identical:
 * existing asserts and the on-device QA read these exact strings).
 *
 * Locale source = `agent/bashGuard`'s `readUiLocale()` (file `<FATIAO_DATA_ROOT>/ui-locale` wins
 * over the spawn-time `FATIAO_UI_LOCALE` env, default `zh`). That module is plain-node safe (no
 * electron), so this one is too — which is exactly how `exportDialogTitle.selfcheck.mjs` drives it.
 */
import { readUiLocale } from '../agent/bashGuard'

export type ExportDialogKind = 'export' | 'saveAs'

/** Frozen copy table: zh first (the historical strings), en second. Do not reword. */
const TITLES: Record<ExportDialogKind, { zh: string; en: string }> = {
  export: { zh: '导出产物', en: 'Export file' },
  saveAs: { zh: '另存文件', en: 'Save as' },
}

/** `zh*` (any script/region) → zh; everything else → en. Mirrors the `/^zh/i` rule used app-side. */
function isChinese(locale: string): boolean {
  return /^zh/i.test(String(locale ?? ''))
}

export function exportDialogTitle(kind: ExportDialogKind, locale: string = readUiLocale()): string {
  const entry = TITLES[kind]
  if (!entry) {
    // Unreachable through the type; fail loudly rather than showing a blank caption.
    throw new Error(`exportDialogTitle: unknown kind ${String(kind)}`)
  }
  return isChinese(locale) ? entry.zh : entry.en
}
