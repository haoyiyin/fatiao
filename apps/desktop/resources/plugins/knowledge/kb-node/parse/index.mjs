// kb-node/parse/index.mjs — format dispatcher for the pure-Node knowledge runtime.
//
//   parseFile(absPath, { dataRoot?, vendorDir?, onLog? }) -> { text, warnings }
//
// Every extension in types.mjs SUPPORTED_EXTENSIONS is routed. A file we cannot
// decode/parse throws a KbError with a frozen code — never a silent ''.
//
// Shipped-code budget: node:* + pack-relative imports only. Native OCR/whisper
// inference goes through kb-node/vendor.cjs; the payload (onnx + dict) is read
// from opts.vendorDir ?? <pack>/vendor.

import { existsSync, readFileSync, statSync } from 'node:fs'
import { extname } from 'node:path'
import { kbError, KB_ERROR, asKbError } from '../errors.mjs'
import { SUPPORTED_EXTENSIONS, AUDIO_EXTENSIONS } from '../types.mjs'
import { readZip } from './zip.mjs'
import { extractZipFormat } from './ooxml.mjs'
import { decodeBytes, readCsv, readJson, readIpynb, readYaml, readRtf, readHtml } from './text.mjs'
import { extractPdf } from './pdf.mjs'

const TEXT_EXTS = new Set(['txt', 'md'])
const ZIP_EXTS = new Set(['docx', 'pptx', 'xlsx', 'xlsm', 'epub'])
const IMAGE_PNG_BMP = new Set(['png', 'bmp'])
const IMAGE_UNSUPPORTED = new Set(['jpg', 'jpeg', 'tiff', 'webp'])
const AUDIO_ALL = new Set(AUDIO_EXTENSIONS)

async function handleImage(absPath, ext, opts, warnings) {
  if (IMAGE_UNSUPPORTED.has(ext)) {
    throw kbError(
      KB_ERROR.KB_TESSERACT_FAILED,
      `image: no stdlib decoder for .${ext} (only PNG/BMP decode without a host library)`,
    )
  }
  if (!IMAGE_PNG_BMP.has(ext)) {
    throw kbError(KB_ERROR.KB_TESSERACT_FAILED, `unsupported image extension .${ext}`)
  }
  const { imageToText } = await import('./ocr.mjs')
  const text = await imageToText(absPath, opts)
  // #125: a decoded image with no recognised text is a VALID file, not an empty
  // one. Throw the dedicated code here so the generic empty-text branch in
  // service/index.mjs can never misreport it as E_KB_PARSE_FAILED
  // '文件内容为空' ("file content is empty").
  if (!text.trim()) {
    throw kbError(
      KB_ERROR.KB_OCR_EMPTY,
      `ocr: no text recognised in ${extname(absPath)} (image is valid but contains no recognisable text)`,
    )
  }
  return text
}

async function handleAudio(absPath, ext, opts, warnings) {
  // WAV is decoded hand-rolled; mp3/flac/ogg by the pack-vendored permissive codecs;
  // m4a (AAC) has no permissive decoder and raises E_KB_AUDIO_UNSUPPORTED (a
  // permanent, actionable format rejection). An undecodable container or a missing
  // codec package throws E_KB_AUDIO_UNAVAILABLE (naming the format + package) — never empty text.
  const { transcribeAudio } = await import('./audio.mjs')
  const res = await transcribeAudio(absPath, ext, opts)
  for (const w of res.warnings) warnings.push(w)
  const text = res.text ? `[${res.lang}] ${res.text}` : `[${res.lang}]`
  return text
}

async function handlePdf(absPath) {
  const buf = readFileSync(absPath)
  let res
  try {
    res = extractPdf(buf)
  } catch (err) {
    throw asKbError(err, KB_ERROR.KB_PARSE_FAILED)
  }
  if (!res.text.trim()) {
    // No text layer at all (scan or otherwise text-less PDF). Rasterising a
    // page needs a PDF renderer (host pymupdf/pdfjs); the pure-Node runtime
    // has none, so fail loudly with the dedicated code (the generic empty
    // branch in service/index.mjs stays the fallback for every other format).
    // Any non-whitespace extraction ingests — the per-page sparse constant
    // must never gate the whole document.
    throw kbError(
      KB_ERROR.KB_PDF_NO_TEXT,
      'pdf: no extractable text found — the document has no text layer (e.g. scanned pages), and OCR rasterisation is not available in the pure-Node runtime',
    )
  }
  return { text: res.text, sparsePages: res.sparsePages, pages: res.pages }
}

/**
 * Extract plain text from one file.
 * @param {string} absPath
 * @param {{ dataRoot?: string, vendorDir?: string, onLog?: (m: string) => void }} [opts]
 * @returns {Promise<{ text: string, warnings: string[] }>}
 */
export async function parseFile(absPath, opts = {}) {
  const warnings = []
  const ext = extname(absPath).toLowerCase().replace(/^\./, '')
  if (!ext || !SUPPORTED_EXTENSIONS.includes(ext)) {
    throw kbError(KB_ERROR.KB_UNSUPPORTED_FORMAT, `unsupported file extension: ${ext || '(none)'}`)
  }
  if (!existsSync(absPath)) {
    throw kbError(KB_ERROR.KB_PARSE_FAILED, `file not found: ${absPath}`)
  }
  try {
    if (!statSync(absPath).isFile()) throw new Error('not a regular file')

    let text
    if (TEXT_EXTS.has(ext)) {
      text = decodeBytes(readFileSync(absPath))
    } else if (ext === 'csv') {
      text = readCsv(readFileSync(absPath))
    } else if (ext === 'json') {
      text = readJson(readFileSync(absPath))
    } else if (ext === 'ipynb') {
      text = readIpynb(readFileSync(absPath))
    } else if (ext === 'yaml' || ext === 'yml') {
      text = readYaml(readFileSync(absPath))
    } else if (ext === 'html' || ext === 'htm') {
      text = readHtml(readFileSync(absPath))
    } else if (ext === 'rtf') {
      text = readRtf(readFileSync(absPath))
    } else if (ZIP_EXTS.has(ext)) {
      text = extractZipFormat(readZip(readFileSync(absPath)), ext)
    } else if (ext === 'pdf') {
      const res = await handlePdf(absPath)
      text = res.text
      if (res.sparsePages && res.sparsePages.length) {
        warnings.push(`pdf: ${res.sparsePages.length} page(s) look like scans; OCR of PDF pages is unavailable`)
      }
    } else if (ext === 'msg') {
      throw kbError(
        KB_ERROR.KB_PARSE_FAILED,
        'msg: OLE/CFB compound-file parsing is not implemented in the pure-Node runtime',
      )
    } else if (IMAGE_PNG_BMP.has(ext) || IMAGE_UNSUPPORTED.has(ext)) {
      text = await handleImage(absPath, ext, opts, warnings)
    } else if (AUDIO_ALL.has(ext)) {
      text = await handleAudio(absPath, ext, opts, warnings)
    } else {
      throw kbError(KB_ERROR.KB_UNSUPPORTED_FORMAT, `unsupported file extension: ${ext}`)
    }
    if (typeof text !== 'string') text = text == null ? '' : String(text)
    return { text, warnings }
  } catch (err) {
    throw asKbError(err, KB_ERROR.KB_PARSE_FAILED)
  }
}

export default parseFile
export { asKbError }
