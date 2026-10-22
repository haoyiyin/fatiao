/**
 * exportDialogMessage.ts — user-facing, locale-resolved copy for the two REFUSALS/RELEASES of the
 * "where do you want it?" save dialog.
 *
 * issue #154: a second export while a panel is already open used to answer
 * `导出已取消：该窗口已有导出对话框。` — it claimed to have CANCELLED an export that in fact never
 * started, and it was Chinese under every UI locale. Both strings below are the frozen zh copy
 * (punctuation byte-identical to the historical literals, so the on-device QA and the older asserts
 * still read the same bytes) plus an en twin raised by the same `readUiLocale()` the dialog caption
 * already uses (`exportDialogTitle.ts`).
 *
 * `busy` must never say 取消 / cancel: nothing was started, so nothing was cancelled. The coded
 * refusal is `E_ARTIFACT_EXPORT_BUSY` (see `packages/shared/src/errors.ts`).
 *
 * Plain-node safe on purpose (no electron): `exportDialogMessage` is driven directly by
 * `ipcExportDialog.selfcheck.mjs` and `exportCancel.selfcheck.mjs`.
 */
import { readUiLocale } from '../agent/bashGuard'

/** `busy` = rule 2 refusal (another dialog open); `windowClosed` = the owning window died. */
export type ExportDialogMessageKind = 'busy' | 'windowClosed'

/** Frozen copy table: zh first (the historical strings), en second. Do not reword. */
const MESSAGES: Record<ExportDialogMessageKind, { zh: string; en: string }> = {
  // Was: 导出已取消：该窗口已有导出对话框。 — "已取消" was a lie (no export was in flight) AND zh-only.
  busy: {
    zh: '该窗口已有导出对话框，请先完成或关闭它。',
    en: 'Another export dialog is already open in this window. Finish or close it first.',
  },
  // Kept byte-identical: this one IS a genuine cancel (the window went away mid-panel).
  windowClosed: {
    zh: '导出已取消：窗口已关闭。',
    en: 'Export canceled: the window was closed.',
  },
}

/** `zh*` (any script/region) → zh; everything else → en. Mirrors the `/^zh/i` rule used app-side. */
function isChinese(locale: string): boolean {
  return /^zh/i.test(String(locale ?? ''))
}

export function exportDialogMessage(
  kind: ExportDialogMessageKind,
  locale: string = readUiLocale(),
): string {
  const entry = MESSAGES[kind]
  if (!entry) {
    // Unreachable through the type; fail loudly rather than showing a blank message.
    throw new Error(`exportDialogMessage: unknown kind ${String(kind)}`)
  }
  return isChinese(locale) ? entry.zh : entry.en
}
