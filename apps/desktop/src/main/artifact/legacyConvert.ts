/**
 * legacyConvert.ts — P1-D2: the ONE road an OLE Office file (`.doc/.xls/.ppt`) takes into the app.
 *
 * WHY NORMALIZE TO OOXML FIRST, INSTEAD OF LETTING THE ENGINE PRODUCE THE AI-READABLE PRODUCT
 * ---------------------------------------------------------------------------------------------
 * The engine can already answer `→txt` (Writer) and `→csv` (Calc) directly, and that is exactly what
 * we must NOT do (user decision 2026-10-01, plan §5 P1-D2 / §7.3):
 *   • `→txt` is a different *document model*, not a cheaper one: measured on a small docx it emits
 *     `ExportTitle\r Body line with bold\r    • a\r` — BOM + CR, and every markdown marker gone. Our
 *     `convertToMd` emits `# ExportTitle` / `**bold**` / `- a` for the same token cost, and THAT is
 *     what the model reads and what the card renders. Substituting the engine's txt would be a
 *     silent quality regression, not a shortcut.
 *   • `→csv` bypasses `parseSheet`, so the whole SheetModel (per-tab names, dimensions, styles,
 *     every worksheet beyond the first) would be thrown away and rebuilt from a flat text blob.
 *   • The md/csv/html layer is the app's Source of Record, and the token budget argument (§7.2,
 *     OOXML-in-context ≈ ×18 the CSV) already made that layer load-bearing. Rewriting a `.doc` as
 *     its own separate parse road would fork it.
 * So the engine is used for the ONE thing it alone can do — read the OLE container — and its product
 * is the *format-normalization* step: `.doc → .docx`, `.xls → .xlsx`, `.ppt → .pptx`. That OOXML is
 * then handed to the SAME `convertToMd` / `convertXlsxToSheets` / `convertPptxToHtml` that a native
 * `.docx/.xlsx/.pptx` import already uses. One parser, one SoR shape, one set of warnings.
 *
 * WHY A PRIVATE TEMP DIR + AN ATOMIC PROMOTE
 * ------------------------------------------
 * The engine writes its own output and refuses an EXISTING output path, so:
 *   • the dir is a fresh 0700 `fatiao-` dir per conversion (`withPrivateTempDir`) — the output path
 *     cannot pre-exist, and the whole dir (source-shape bytes + product) is torn down on every exit
 *     path, success, failure or cancel. A cancelled import therefore leaves NO half-written OOXML
 *     anywhere a later import could mistake for a real file;
 *   • the engine's product is verified non-empty and then PROMOTED atomically (`copyFileAtomicSync`)
 *     to the path the parsers read. The engine signalling success with a zero-byte product is a real
 *     observed failure mode (the wasm build can exit cleanly having written nothing), and a parser
 *     handed a truncated OOXML would report "corrupt document" instead of "engine produced nothing".
 *
 * FAIL-CLOSED: an engine that is not staged / refuses the conversion answers with a FatiaoErrorCode
 * (`E_OFFICE_BINARY_MISSING` / `E_OFFICE_UNSUPPORTED` / `E_OFFICE_ENGINE`) and NO temp dir survives.
 * An abort still throws — the caller's cancellation is not an engine failure.
 */
import { statSync } from 'node:fs'
import { join } from 'node:path'
import { FatiaoErrorCode } from '@fatiao/shared'
import { convertWithEngine, type ConverterRequest } from './officeEngine'
import { withPrivateTempDir } from './privateTemp'
import { copyFileAtomicSync } from './writeAtomic'

/** The three OOXML extensions an import can actually parse. */
export type OoxmlExt = '.docx' | '.xlsx' | '.pptx'

/** The three OLE (BIFF8 / Word 97-2003 / PowerPoint 97-2003) extensions the engine reads. */
export const LEGACY_OFFICE_EXTS: readonly string[] = ['.doc', '.xls', '.ppt']

const LEGACY_TO_OOXML: Record<string, OoxmlExt> = {
  '.doc': '.docx',
  '.xls': '.xlsx',
  '.ppt': '.pptx',
}

/** Is this a legacy OLE extension we must normalize before the existing parsers can read it? */
export function isLegacyOfficeExt(ext: string): boolean {
  return Object.prototype.hasOwnProperty.call(LEGACY_TO_OOXML, String(ext ?? '').toLowerCase())
}

/** `.doc → '.docx'` etc., or null when the extension is not one of the three legacy families. */
export function legacyNormalizeTarget(ext: string): OoxmlExt | null {
  return LEGACY_TO_OOXML[String(ext ?? '').toLowerCase()] ?? null
}

/**
 * An extension WPS Office users hand us that is deliberately NOT in `CONVERSION_MATRIX`. The engine
 * cannot read `.wps` at all (plan §7.1), so we must say so — never route it to a zip parser, never
 * pretend it worked, never let it fall silently to a generic file card with no explanation.
 */
export const ENGINE_UNSUPPORTED_OFFICE_EXTS: readonly string[] = ['.wps']

export function isEngineUnsupportedOfficeExt(ext: string): boolean {
  return ENGINE_UNSUPPORTED_OFFICE_EXTS.includes(String(ext ?? '').toLowerCase())
}

/** The one sentence both the import warning and the reingest failure carry for `.wps`. */
export const WPS_NEEDS_ENGINE_MESSAGE =
  '这条 .wps 无法导入：随包 Office 引擎不支持 .wps（WPS 私有格式），不能伪装成能读。请在 WPS 里另存为 .doc/.xlsx/.pptx 后重新导入。'

/** Message shape for a legacy file whose normalization could not run at all. */
export function legacyNeedsEngineMessage(ext: string, code: FatiaoErrorCode, detail: string): string {
  return `这条 ${ext} 文件需要 Office 引擎先归一化成 OOXML 才能导入：${detail}`
}

export type LegacyNormalizeFailure = { ok: false; code: FatiaoErrorCode; message: string }
export type LegacyNormalizeSuccess<T> = { ok: true; value: T }
export type LegacyNormalizeResult<T> = LegacyNormalizeSuccess<T> | LegacyNormalizeFailure

export type NormalizeEngineOptions = ConverterRequest & {
  abs: string
  ext: string
  signal?: AbortSignal
}

/**
 * Normalize `opts.abs` (a `.doc/.xls/.ppt`) to its OOXML sibling inside a private temp dir, hand the
 * normalized path to `fn`, and remove the dir once `fn` settles.
 *
 * The callback runs INSIDE the temp dir's lifetime: callers use it to run the existing parser AND to
 * build the file-card preview from the same normalized bytes (the dir is gone afterwards, so a
 * preview built later would have nothing to read).
 *
 * Never throws for an engine condition; an abort propagates (see the module header).
 */
export async function withNormalizedOoxml<T>(
  opts: NormalizeEngineOptions,
  fn: (ooxmlAbs: string, ooxmlExt: OoxmlExt) => Promise<T>,
): Promise<LegacyNormalizeResult<T>> {
  const target = legacyNormalizeTarget(opts.ext)
  if (!target) {
    return {
      ok: false,
      code: FatiaoErrorCode.OFFICE_UNSUPPORTED,
      message: `不是旧格式（只接受 ${LEGACY_OFFICE_EXTS.join('/')}）：${opts.ext || '?'}`,
    }
  }
  return withPrivateTempDir('fatiao-legacy-ooxml-', async (dir): Promise<LegacyNormalizeResult<T>> => {
    // `op: 'convert'` — NOT 'render'. `render` only produces PDF (the human-readable road, P1-D1);
    // this one's product is OOXML, which the model never sees.
    const rawPath = join(dir, `engine-output${target}`)
    const res = await convertWithEngine({
      inputPath: opts.abs,
      outputPath: rawPath,
      op: 'convert',
      signal: opts.signal,
      engineRoot: opts.engineRoot,
      platform: opts.platform,
      probeFrom: opts.probeFrom,
      timeoutMs: opts.timeoutMs,
      fontFallbacks: opts.fontFallbacks,
    })
    if (!res.ok) return { ok: false, code: res.code, message: res.message }

    let size = 0
    try {
      size = statSync(rawPath).size
    } catch (e) {
      return {
        ok: false,
        code: FatiaoErrorCode.OFFICE_ENGINE,
        message: `引擎归一化产物不可读：${e instanceof Error ? e.message : String(e)}`,
      }
    }
    // A clean exit with an empty product is an engine failure, not an empty document to parse.
    if (size === 0) {
      return { ok: false, code: FatiaoErrorCode.OFFICE_ENGINE, message: '引擎归一化产物为空（未写出内容）。' }
    }

    // Atomic promote: the parsers only ever open a fully written, 0600 file.
    const normalizedPath = join(dir, `normalized${target}`)
    try {
      copyFileAtomicSync(rawPath, normalizedPath)
    } catch (e) {
      return {
        ok: false,
        code: FatiaoErrorCode.OFFICE_ENGINE,
        message: `引擎归一化产物落盘失败：${e instanceof Error ? e.message : String(e)}`,
      }
    }

    const value = await fn(normalizedPath, target)
    return { ok: true, value }
  })
}
