#!/usr/bin/env node
/**
 * officeContentTypes.selfcheck — every Default/Override ContentType emitted by the
 * three OOXML writers must belong to the ECMA-376 (ISO/IEC 29500) / OPC content-type
 * vocabulary. A single typo makes the whole package rejectable by strict importers
 * (macOS QuickLook/Numbers/Pages, Apple's importer) even though lenient readers
 * (python-pptx/openpyxl, LibreOffice) open it fine — see the 2026-09 xlsx bug where
 * xl/styles.xml was declared as `application/vnd.openxmlformats-officedocument.styles+xml`
 * (missing `spreadsheetml.`), which Apple's importer used to refuse the entire package.
 *
 * The vocabulary is an explicit constant table (not a regex) so a new unknown value
 * cannot sneak through. Sources are annotated inline per group.
 *
 * Run: node apps/desktop/scripts/officeContentTypes.selfcheck.mjs
 * (auto-discovered by scripts/run-selfchecks.mjs — any *.selfcheck.mjs in this dir runs)
 */
import { dirname, join } from 'path'
import { fileURLToPath } from 'url'
import { createRequire } from 'module'
import { inflateRawSync } from 'zlib'

const here = dirname(fileURLToPath(import.meta.url)) // apps/desktop/scripts
const require = createRequire(import.meta.url)
const { createJiti } = require('jiti')
const jiti = createJiti(here)

let failures = 0
function check(cond, label) {
  if (cond) console.log('PASS', label)
  else {
    console.error('FAIL', label)
    failures += 1
  }
}

// ── Content-type vocabulary (explicit table, sources inline) ────────────────────
// OPC package level — ISO/IEC 29500-2 (Open Packaging Conventions), Part 2 §10 +
// the [Content_Types].xml markup model. These four are the Default/Override values the
// three writers share for the package shell.
const OPC_CONTENT_TYPES = new Set([
  'application/vnd.openxmlformats-package.relationships+xml', // Default rels
  'application/xml', // Default xml (fallback for any non-media XML part)
  'application/vnd.openxmlformats-package.core-properties+xml', // docProps/core.xml
  'application/vnd.openxmlformats-officedocument.extended-properties+xml', // docProps/app.xml
])

// SpreadsheetML part content types — ISO/IEC 29500-1 §12 (SpreadsheetML).
const SPREADSHEETML_CONTENT_TYPES = new Set([
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml', // xl/workbook.xml
  'application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml', // xl/worksheets/sheetN.xml
  'application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml', // xl/styles.xml
])

// WordprocessingML part content types — ISO/IEC 29500-1 §11 (WordprocessingML).
const WORDPROCESSINGML_CONTENT_TYPES = new Set([
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml', // word/document.xml
  'application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml', // word/styles.xml
  'application/vnd.openxmlformats-officedocument.wordprocessingml.numbering+xml', // word/numbering.xml
])

// PresentationML part content types — ISO/IEC 29500-1 §13 (PresentationML).
const PRESENTATIONML_CONTENT_TYPES = new Set([
  'application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml', // ppt/presentation.xml
  'application/vnd.openxmlformats-officedocument.presentationml.slide+xml', // ppt/slides/slideN.xml
  'application/vnd.openxmlformats-officedocument.presentationml.slideMaster+xml', // ppt/slideMasters/slideMaster1.xml
  'application/vnd.openxmlformats-officedocument.presentationml.slideLayout+xml', // ppt/slideLayouts/slideLayout1.xml
  'application/vnd.openxmlformats-officedocument.presentationml.presProps+xml', // ppt/presProps.xml
  'application/vnd.openxmlformats-officedocument.presentationml.viewProps+xml', // ppt/viewProps.xml
  'application/vnd.openxmlformats-officedocument.presentationml.tableStyles+xml', // ppt/tableStyles.xml
])

// DrawingML shared part — ISO/IEC 29500-1 §20 (a:theme). Used by xlsx, pptx (and docx).
const DRAWINGML_CONTENT_TYPES = new Set([
  'application/vnd.openxmlformats-officedocument.theme+xml', // */theme/theme1.xml
])

// Media parts are declared via Default Extension. PowerPoint/openpyxl emit these exact
// raster/vector MIME types for the image extensions the deck writer supports; EMF/WMF are
// Microsoft's own content-type values for those binary vector parts (not in ECMA-376, but
// the values real Office writes and every consumer accepts for media Defaults).
const IMAGE_MEDIA_TYPES = new Set([
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/bmp',
  'image/webp',
  'image/svg+xml',
  'image/x-emf',
  'image/x-wmf',
  'image/tiff',
])

const ALLOWED_CONTENT_TYPES = new Set([
  ...OPC_CONTENT_TYPES,
  ...SPREADSHEETML_CONTENT_TYPES,
  ...WORDPROCESSINGML_CONTENT_TYPES,
  ...PRESENTATIONML_CONTENT_TYPES,
  ...DRAWINGML_CONTENT_TYPES,
  ...IMAGE_MEDIA_TYPES,
])

// ── writers ────────────────────────────────────────────────────────────────────
const { docToDocx } = await jiti.import('../src/main/artifact/docxOoxml.ts')
const { deckToPptx } = await jiti.import('../src/main/artifact/pptxOoxml.ts')
const { sheetToXlsx } = await jiti.import('../src/main/artifact/xlsxOoxml.ts')

// ── minimal ZIP central-directory reader (no deps) ─────────────────────────────
function readZip(buf) {
  const EOCD = 0x06054b50
  let eocd = -1
  for (let i = buf.length - 22; i >= 0 && i > buf.length - 66000; i--) {
    if (buf.readUInt32LE(i) === EOCD) {
      eocd = i
      break
    }
  }
  if (eocd < 0) throw new Error('no EOCD record — not a zip')
  const count = buf.readUInt16LE(eocd + 10)
  let off = buf.readUInt32LE(eocd + 16)
  const entries = []
  for (let n = 0; n < count; n++) {
    if (buf.readUInt32LE(off) !== 0x02014b50) throw new Error(`bad central directory header at ${off}`)
    const method = buf.readUInt16LE(off + 10)
    const compressedSize = buf.readUInt32LE(off + 20)
    const nameLen = buf.readUInt16LE(off + 28)
    const extraLen = buf.readUInt16LE(off + 30)
    const commentLen = buf.readUInt16LE(off + 32)
    const localOffset = buf.readUInt32LE(off + 42)
    const name = buf.toString('utf8', off + 46, off + 46 + nameLen)
    const localNameLen = buf.readUInt16LE(localOffset + 26)
    const localExtraLen = buf.readUInt16LE(localOffset + 28)
    entries.push({ name, method, compressedSize, dataOffset: localOffset + 30 + localNameLen + localExtraLen })
    off += 46 + nameLen + extraLen + commentLen
  }
  return entries
}

function part(buf, entries, name) {
  const e = entries.find((x) => x.name === name)
  if (!e) return null
  const raw = buf.subarray(e.dataOffset, e.dataOffset + e.compressedSize)
  const bytes = e.method === 0 ? raw : inflateRawSync(raw)
  return bytes.toString('utf8')
}

// Extract every Default/Override entry (ContentType + its part name or extension).
function extractContentTypes(xml) {
  const out = []
  const re = /<Default Extension="([^"]+)" ContentType="([^"]+)"\/>|<Override PartName="([^"]+)" ContentType="([^"]+)"\/>/g
  let m
  while ((m = re.exec(xml))) {
    if (m[1] !== undefined) out.push({ kind: 'Default', ext: m[1], contentType: m[2] })
    else out.push({ kind: 'Override', partName: m[3], contentType: m[4] })
  }
  return out
}

function validatePackage(label, buf) {
  const entries = readZip(buf)
  const ctXml = part(buf, entries, '[Content_Types].xml')
  if (!ctXml) {
    check(false, `${label}: package carries [Content_Types].xml`)
    return
  }
  const declared = extractContentTypes(ctXml)
  if (declared.length === 0) {
    check(false, `${label}: [Content_Types].xml has at least one Default/Override entry`)
    return
  }
  let allKnown = true
  const seen = new Set()
  for (const d of declared) {
    const where = d.kind === 'Default' ? `Default Extension="${d.ext}"` : `Override PartName="${d.partName}"`
    seen.add(d.contentType)
    if (!ALLOWED_CONTENT_TYPES.has(d.contentType)) {
      allKnown = false
      check(false, `${label}: UNKNOWN content type "${d.contentType}" on ${where} — not in the ECMA-376/OPC vocabulary`)
    }
  }
  if (allKnown) {
    check(true, `${label}: all ${declared.length} content-type entries are in the vocabulary (${[...seen].length} distinct)`)
  }
}

// ── fixtures (pptx includes a media image to exercise the Default image path) ────
const docModel = {
  version: 1,
  blocks: [
    { kind: 'heading', level: 1, runs: [{ text: '标题' }] },
    { kind: 'paragraph', runs: [{ text: '正文' }] },
  ],
}
const sheetModel = {
  version: 1,
  sheets: [
    {
      name: 'Sheet1',
      cells: [
        { ref: 'A1', row: 0, col: 0, value: { t: 's', v: 'x' } },
        { ref: 'B2', row: 1, col: 1, value: { t: 'n', v: 2 } },
      ],
      maxRow: 1,
      maxCol: 1,
      merges: [],
    },
  ],
}
// 40-hex-char ref + .png so the deck writer's REF_RE accepts it and the image Default
// path (image/png) is exercised through the real EXT_TO_CONTENT_TYPE map.
const PNG_REF = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.png'
const pngBytes = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360000002000154a24f5f0000000049454e44ae426082',
  'hex',
)
const deckModel = {
  version: 2,
  width: 960,
  height: 540,
  slides: [
    {
      bg: 'FFFFFF',
      blocks: [
        { kind: 'text', x: 40, y: 40, w: 400, h: 80, size: 28, paras: [{ runs: [{ text: '第一页' }] }] },
        { kind: 'image', mediaRef: PNG_REF, x: 10, y: 10, w: 200, h: 150 },
      ],
    },
  ],
}

const packages = [
  { label: 'docx', buf: Buffer.from(await docToDocx(docModel)) },
  { label: 'xlsx', buf: Buffer.from(await sheetToXlsx(sheetModel)) },
  { label: 'pptx', buf: Buffer.from(await deckToPptx(deckModel, { readMedia: async () => pngBytes })) },
]

// ── validate the real writer output ─────────────────────────────────────────────
for (const p of packages) {
  validatePackage(p.label, p.buf)
}

// ── pinned regression: the values that shipped (or could ship) broken must stay unknown ──
// The gate itself is only useful if it rejects the exact bug class. These must never be
// added to the vocabulary; each is a near-miss spelling of a real content type.
const KNOWN_BAD = [
  'application/vnd.openxmlformats-officedocument.styles+xml', // shipped bug: missing "spreadsheetml."
  'application/vnd.openxmlformats-officedocument.spreadsheetml.style+xml', // singular
  'application/vnd.openxmlformats-officedocument.wordprocessingml.style+xml', // singular
  'application/vnd.openxmlformats-officedocument.presentationml.slides+xml', // plural
  'application/vnd.openxmlformats-officedocument.themes+xml', // plural
]
for (const bad of KNOWN_BAD) {
  check(!ALLOWED_CONTENT_TYPES.has(bad), `vocabulary rejects known-bad "${bad}"`)
}

if (failures > 0) {
  console.error(`\nofficeContentTypes.selfcheck: ${failures} FAILURE(S)`)
  process.exit(1)
}
console.log('\nofficeContentTypes.selfcheck: all passed')
