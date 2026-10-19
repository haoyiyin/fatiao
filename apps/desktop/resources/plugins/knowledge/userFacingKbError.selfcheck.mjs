// Plain-node selfcheck for userFacingKbError (R4: PDF failure misrendered as image error).
// Extracts `const E` + `function userFacingKbError` from backend.js source and
// evals them in a VM — no electron, no worker, no model.
// Run: node apps/desktop/resources/plugins/knowledge/userFacingKbError.selfcheck.mjs

import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'

const SRC = fileURLToPath(new URL('./backend.js', import.meta.url))
const src = readFileSync(SRC, 'utf8')

let failures = 0
function check(label, cond, detail) {
  if (cond) {
    console.log(`PASS  ${label}`)
  } else {
    failures++
    console.log(`FAIL  ${label}${detail ? '  -> ' + detail : ''}`)
  }
}

/** Brace-match the first `{...}` block starting at/after idx; returns full slice. */
function extractBraceBlock(fromIdx) {
  let i = src.indexOf('{', fromIdx)
  if (i < 0) throw new Error('no brace block found')
  let depth = 0
  for (let j = i; j < src.length; j++) {
    if (src[j] === '{') depth++
    else if (src[j] === '}') {
      if (--depth === 0) return { open: i, close: j }
    }
  }
  throw new Error('unbalanced braces')
}

const IMAGE_STR = '这张图片暂时无法识别'

// ── extract `const E = {...}` (faithful values, no hand stub) ──
const eDecl = src.indexOf('const E =')
if (eDecl < 0) throw new Error('source missing const E')
const eBlock = extractBraceBlock(eDecl)
const eSrc = src.slice(eDecl, eBlock.close + 1)

// ── extract `function userFacingKbError(...)` (plain JS, no TS sig) ──
const fnDecl = src.indexOf('function userFacingKbError')
if (fnDecl < 0) throw new Error('source missing function userFacingKbError')
const fnBlock = extractBraceBlock(fnDecl)
const fnSrc = src.slice(fnDecl, fnBlock.close + 1)

const userFacingKbError = vm.runInNewContext(`${eSrc}\n${fnSrc}\nuserFacingKbError`, {})
if (typeof userFacingKbError !== 'function') throw new Error('extraction did not yield a function')

// ── R4 core: PDF failure whose raw text mentions "OCR rasterisation" ──
const pdfRaw = 'pdf: little or no extractable text — OCR rasterisation is not available on this platform'
const pdfOut = userFacingKbError({ code: 'E_KB_PARSE_FAILED', error: pdfRaw }, '解析失败')
check('pdf-failure-with-OCR-word is NOT the image string', pdfOut !== IMAGE_STR, JSON.stringify(pdfOut))
check('pdf-failure returns its raw reason (parse default)', pdfOut === pdfRaw, JSON.stringify(pdfOut))

// ── tesseract code still maps to the image string ──
check(
  'tesseract code -> image string',
  userFacingKbError({ code: 'E_KB_TESSERACT_FAILED', error: 'tesseract init failed' }, 'x') === IMAGE_STR,
)
// ── #125: OCR-empty has its own code and its own wording (never the parse default) ──
const OCR_EMPTY_STR = '图片中没有识别到文字'
check(
  'ocr-empty code -> dedicated wording',
  userFacingKbError({ code: 'E_KB_OCR_EMPTY', error: 'ocr: no text recognised in .png' }, 'x') === OCR_EMPTY_STR,
)
check(
  'ocr-empty is not the tesseract string and not the fallback',
  userFacingKbError({ code: 'E_KB_OCR_EMPTY', error: 'raw' }, 'fb') !== IMAGE_STR &&
    userFacingKbError({ code: 'E_KB_OCR_EMPTY', error: 'raw' }, 'fb') !== 'raw',
)
// ── R3: a scanned PDF (no text layer) has its OWN code and its OWN copy ──
// The three families must stay separate: a text-less PDF → the scan sentence,
// a text-less image → the image sentence, every other parse failure → its raw
// reason. Merging any two turns these red.
const PDF_NO_TEXT_STR =
  '这份 PDF 是扫描件（没有文字层），当前版本还无法识别其中的文字；请上传可复制的 PDF 或图片'
const pdfNoTextOut = userFacingKbError({ code: 'E_KB_PDF_NO_TEXT', error: pdfRaw }, '解析失败')
check('pdf-no-text code -> scanned-PDF copy', pdfNoTextOut === PDF_NO_TEXT_STR, JSON.stringify(pdfNoTextOut))
check(
  'pdf-no-text copy names the scan and the next step, not the internal reason',
  pdfNoTextOut.includes('扫描件') && pdfNoTextOut.includes('可复制的 PDF') && !pdfNoTextOut.includes('OCR rasterisation'),
  JSON.stringify(pdfNoTextOut),
)
check(
  'pdf-no-text copy never reuses the image, parse-default or fallback wording',
  pdfNoTextOut !== IMAGE_STR &&
    pdfNoTextOut !== OCR_EMPTY_STR &&
    pdfNoTextOut !== pdfRaw &&
    pdfNoTextOut !== '解析失败',
  JSON.stringify(pdfNoTextOut),
)
// Code-first, like every other branch: the raw message alone must not map.
check(
  'pdf-no-text wording, no code -> NOT the scanned-PDF copy',
  userFacingKbError({ error: 'pdf: no extractable text found (E_KB_PDF_NO_TEXT)' }, 'fb') !== PDF_NO_TEXT_STR,
)
// Mirror contrast: the two neighbouring families are unchanged by this fix.
check(
  'contrast: parse failure still returns its raw reason',
  userFacingKbError({ code: 'E_KB_PARSE_FAILED', error: pdfRaw }, 'fb') === pdfRaw,
)
check(
  'contrast: OCR-empty still maps to the image sentence, not the scan sentence',
  userFacingKbError({ code: 'E_KB_OCR_EMPTY', error: 'ocr: no text recognised in .png' }, 'fb') === OCR_EMPTY_STR &&
    OCR_EMPTY_STR !== PDF_NO_TEXT_STR,
)

// ── real tesseract wording without a code still falls back to image string ──
check(
  'tesseract wording, no code -> image string',
  userFacingKbError({ error: 'tesseract failed to initialize language data' }, 'x') === IMAGE_STR,
)
check(
  'E_KB_TESSERACT_FAILED literal in raw, no code -> image string',
  userFacingKbError({ error: 'wrap E_KB_TESSERACT_FAILED here' }, 'x') === IMAGE_STR,
)
// ── bare word "OCR" alone must NOT trigger the image string ──
check(
  'bare OCR word, no code -> NOT image string',
  userFacingKbError({ error: 'OCR rasterisation is not available' }, 'fb') !== IMAGE_STR,
)
check(
  'bare OCR word returns raw/fallback passthrough',
  userFacingKbError({ error: 'OCR rasterisation is not available' }, 'fb') ===
    'OCR rasterisation is not available',
)

// ── source-level guard: the tesseract regex must not contain a bare OCR alternative ──
// (Reverting the fix reintroduces `|OCR|` on that line and must turn this red.)
const tessLine = src.split('\n').find((l) => /tesseract\/i\.test/.test(l)) || ''
check('tesseract regex line exists', tessLine.length > 0)
check('tesseract regex has no bare |OCR| alternative', !/\|OCR\|/.test(tessLine), tessLine.trim())
check(
  'image branch classifies by code first',
  /code === 'E_KB_TESSERACT_FAILED'/.test(tessLine) || /E_KB_TESSERACT_FAILED'\) return/.test(src),
  tessLine.trim(),
)

// ── neighbours untouched: audio + cloud code branches still exact ──
check(
  'audio code -> audio string',
  userFacingKbError({ code: 'E_KB_AUDIO_UNAVAILABLE', error: 'x' }, 'y') === '这段音频暂时无法识别',
)
check(
  'unsupported audio code -> permanent actionable string',
  userFacingKbError({ code: 'E_KB_AUDIO_UNSUPPORTED', error: 'x' }, 'y') ===
    '暂不支持该音频编码（AAC/M4A），请转成 WAV/MP3 后再导入。',
)
check(
  'cloud code -> cloud string',
  userFacingKbError({ code: 'E_KB_EMBED_CLOUD', error: 'x' }, 'y') ===
    '云端入库失败，请检查接口地址和密钥',
)
check(
  'unknown code + plain raw passes raw through',
  userFacingKbError({ code: 'E_KB_TIMEOUT', error: 'timed out' }, 'fb') === 'timed out',
)
check(
  'empty body falls back to fallback arg',
  userFacingKbError({}, 'my-fallback') === 'my-fallback',
)

if (failures > 0) {
  console.log(`\n${failures} assertion(s) FAILED`)
  process.exit(1)
}
console.log('\nAll userFacingKbError assertions passed.')
