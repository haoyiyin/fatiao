/**
 * Selfcheck for the pure chat-card media sizing/classification helpers.
 *
 * Run: node --import tsx apps/desktop/src/renderer/src/chat/cardMediaSize.selfcheck.mjs
 *
 * Guards the compact media preview contract (280x220 box, no upscaling, tiny-image
 * minimum card footprint) and the file-bubble classification/name/size helpers.
 * Each regression family has a negative control that must fail BY NAME.
 */
import {
  MEDIA_CARD_MAX_W,
  MEDIA_CARD_MAX_H,
  MEDIA_CARD_MIN_W,
  MEDIA_CARD_MIN_H,
  computeMediaCardSize,
  isImageExtension,
  classifyChatCardMode,
  formatArtifactBytes,
  resolveBubbleFileName,
} from './cardMediaSize.ts'

let n = 0
const assert = (cond, msg) => {
  n++
  if (!cond) {
    console.error(`FAIL: ${msg}`)
    process.exit(1)
  }
}

assert(MEDIA_CARD_MAX_W === 280, 'MEDIA_CARD_MAX_W must be 280')
assert(MEDIA_CARD_MAX_H === 220, 'MEDIA_CARD_MAX_H must be 220')
assert(MEDIA_CARD_MIN_W === 120, 'MEDIA_CARD_MIN_W must be 120')
assert(MEDIA_CARD_MIN_H === 48, 'MEDIA_CARD_MIN_H must be 48')

function boxProblems(size, naturalW, naturalH, maxW = MEDIA_CARD_MAX_W, maxH = MEDIA_CARD_MAX_H) {
  const fails = []
  if (!size) return ['returned null for positive dimensions']
  for (const k of ['imgW', 'imgH', 'boxW', 'boxH']) {
    if (!Number.isFinite(size[k]) || size[k] <= 0) fails.push(`${k} is not a positive finite number`)
  }
  if (size.imgW > naturalW + 1e-9 || size.imgH > naturalH + 1e-9) {
    fails.push(`upscaled the media (${size.imgW}x${size.imgH} > natural ${naturalW}x${naturalH})`)
  }
  if (size.imgW > maxW + 1e-9 || size.imgH > maxH + 1e-9) {
    fails.push(`exceeds the max preview box (${size.imgW}x${size.imgH} > ${maxW}x${maxH})`)
  }
  if (size.boxW > maxW + 1e-9 || size.boxH > maxH + 1e-9) {
    fails.push(`box exceeds max preview box (${size.boxW}x${size.boxH})`)
  }
  const boxW = Math.min(maxW, Math.max(size.imgW, Math.min(maxW, MEDIA_CARD_MIN_W)))
  const boxH = Math.min(maxH, Math.max(size.imgH, Math.min(maxH, MEDIA_CARD_MIN_H)))
  if (size.boxW !== boxW) fails.push(`boxW mismatch (got ${size.boxW}, expected ${boxW})`)
  if (size.boxH !== boxH) fails.push(`boxH mismatch (got ${size.boxH}, expected ${boxH})`)
  if (size.imgW > size.boxW || size.imgH > size.boxH) {
    fails.push(`image does not fit its box (${size.imgW}x${size.imgH} in ${size.boxW}x${size.boxH})`)
  }
  return fails
}

const CASES = [
  { label: 'landscape 1920x1080', w: 1920, h: 1080, expect: { imgW: 280, imgH: 158, boxW: 280, boxH: 158 } },
  { label: '4:3 800x600', w: 800, h: 600, expect: { imgW: 280, imgH: 210, boxW: 280, boxH: 210 } },
  { label: 'square 1000x1000', w: 1000, h: 1000, expect: { imgW: 220, imgH: 220, boxW: 220, boxH: 220 } },
  { label: 'portrait A4 PDF 595x842', w: 595, h: 842, expect: { imgW: 155, imgH: 220, boxW: 155, boxH: 220 } },
  { label: 'tall phone 900x2400', w: 900, h: 2400, expect: { imgW: 83, imgH: 220, boxW: 120, boxH: 220 } },
  { label: 'small 100x80 (no upscale)', w: 100, h: 80, expect: { imgW: 100, imgH: 80, boxW: 120, boxH: 80 } },
  { label: 'tiny icon 24x24', w: 24, h: 24, expect: { imgW: 24, imgH: 24, boxW: 120, boxH: 48 } },
]
for (const c of CASES) {
  const got = computeMediaCardSize(c.w, c.h)
  const fails = boxProblems(got, c.w, c.h)
  assert(fails.length === 0, `${c.label}: ${fails.join('; ')}`)
  for (const [k, v] of Object.entries(c.expect)) {
    assert(got[k] === v, `${c.label}: ${k}=${got[k]} expected ${v}`)
  }
}
// No-upscale is called out explicitly for the small/tiny cases.
{
  const small = computeMediaCardSize(100, 80)
  assert(small.imgW === 100 && small.imgH === 80, 'small image must keep 100x80 (never upscale)')
  const tiny = computeMediaCardSize(24, 24)
  assert(tiny.imgW === 24 && tiny.imgH === 24, 'tiny icon must stay 24x24 (never upscale)')
}

// Degenerate inputs → null.
for (const [w, h] of [
  [0, 100],
  [100, 0],
  [-1, 100],
  [100, -1],
  [NaN, 100],
  [100, Infinity],
]) {
  assert(computeMediaCardSize(w, h) === null, `computeMediaCardSize(${w},${h}) must be null`)
}
assert(computeMediaCardSize(100, 100, 0, 100) === null, 'non-positive maxW must return null')
assert(computeMediaCardSize(100, 100, 100, NaN) === null, 'non-finite maxH must return null')
// maxW < MIN_W clamps box to maxW rather than overflowing the requested max.
{
  const s = computeMediaCardSize(100, 50, 80, 60)
  assert(s && s.imgW === 80 && s.imgH === 40 && s.boxW === 80 && s.boxH === 48, `small maxW clamp got ${JSON.stringify(s)}`)
}

// ---- classification ----
const MEDIA_CASES = [
  { format: 'image' },
  { format: 'pdf' },
  { format: 'file', sourcePath: 'a/photo.png' },
  { format: 'file', fileName: 'icon.SVG' },
  { format: 'file', sourcePath: 'index.tsx', hasThumbDataUrl: true },
  { format: 'deck', hasThumbDataUrl: true },
]
for (const c of MEDIA_CASES) {
  assert(classifyChatCardMode(c) === 'media', `${JSON.stringify(c)} must classify as media`)
}
const BUBBLE_CASES = [
  { format: 'document' },
  { format: 'word' },
  { format: 'doc' },
  { format: 'spreadsheet' },
  { format: 'sheet' },
  { format: 'html' },
  { format: 'deck' },
  { format: 'office' },
  { format: 'app' },
  { format: 'file', sourcePath: 'a/code.ts' },
  { format: 'file', sourcePath: 'notes.md' },
  { format: 'file', sourcePath: 'archive.zip' },
  { format: 'file', sourcePath: 'movie.mp4' },
  { format: 'file', sourcePath: 'slides/x/index.tsx' },
  { format: undefined },
]
for (const c of BUBBLE_CASES) {
  assert(classifyChatCardMode(c) === 'bubble', `${JSON.stringify(c)} must classify as bubble`)
}
for (const [name, expected] of [
  ['a.png', true],
  ['a.JPG', true],
  ['a.jpeg', true],
  ['a.gif', true],
  ['a.webp', true],
  ['a.bmp', true],
  ['a.svg', true],
  ['a.svgz', false],
  ['a.txt', false],
  ['noext', false],
  [undefined, false],
]) {
  assert(isImageExtension(name) === expected, `isImageExtension(${String(name)}) must be ${expected}`)
}

// ---- byte formatting ----
const BYTE_CASES = [
  [null, ''],
  [undefined, ''],
  [NaN, ''],
  [-1, ''],
  [Infinity, ''],
  [0, '0 B'],
  [1023, '1023 B'],
  [1024, '1.0 KB'],
  [1536, '1.5 KB'],
  [1024 * 1024, '1.0 MB'],
  [1024 * 1024 * 1.5, '1.5 MB'],
  [1024 ** 3, '1.00 GB'],
  [1024 ** 3 * 2.5, '2.50 GB'],
]
for (const [bytes, expected] of BYTE_CASES) {
  const got = formatArtifactBytes(bytes)
  assert(got === expected, `formatArtifactBytes(${String(bytes)}) = ${JSON.stringify(got)}, expected ${JSON.stringify(expected)}`)
}

// ---- bubble filename extension preservation ----
assert(resolveBubbleFileName('report.md', '/tmp/report.md', 'attach.md') === 'attach.md', 'explicit fileName wins')
assert(resolveBubbleFileName('report.md', '/tmp/report.md', '  attach.md  ') === 'attach.md', 'explicit fileName trimmed')
assert(resolveBubbleFileName('', '/tmp/notes.txt') === 'notes.txt', 'placeholder title falls back to source basename')
assert(resolveBubbleFileName('untitled', 'dir/archive.zip') === 'archive.zip', 'untitled title gets source extension')
assert(resolveBubbleFileName('report', 'dir/report.md') === 'report.md', 'title lacking extension adopts same-stem source extension')
assert(resolveBubbleFileName('report', 'dir/other.md') === 'report', 'different-stem source must not replace the title')
assert(resolveBubbleFileName('report.md', 'dir/report.md') === 'report.md', 'extension on title is preserved')
assert(resolveBubbleFileName('notes.txt', undefined) === 'notes.txt', 'title preserved without source')
assert(resolveBubbleFileName('notes', 'dir/README') === 'notes', 'extensionless source must not append junk')

// ---- negative controls: regressions fail BY NAME ----
{
  const locked = { imgW: 440, imgH: 248, boxW: 440, boxH: 248 }
  const fails = boxProblems(locked, 1920, 1080)
  assert(fails.some((f) => f.includes('exceeds the max preview box')), `NC old 440x248 lock must fail by name (got ${fails.join('; ')})`)
  console.log(`NEGCTL old-440-lock -> ${fails.find((f) => f.includes('exceeds the max'))}`)
}
{
  const upscaled = { imgW: 120, imgH: 120, boxW: 120, boxH: 120 }
  const fails = boxProblems(upscaled, 24, 24)
  assert(fails.some((f) => f.includes('upscaled')), `NC tiny-image upscaling must fail by name (got ${fails.join('; ')})`)
  console.log(`NEGCTL upscale-tiny -> ${fails.find((f) => f.includes('upscaled'))}`)
}
{
  // Old GB-less formatter: 1 GiB printed as MB.
  const oldFormat = (b) => {
    if (b < 1024) return `${b} B`
    return `${(b / 1024 / 1024).toFixed(1)} MB`
  }
  const got = oldFormat(1024 ** 3)
  const expected = '1.00 GB'
  const fails = got === expected ? [] : [`formatArtifactBytes regression: got ${got}, expected ${expected}`]
  assert(fails.some((f) => f.includes('formatArtifactBytes regression')), 'NC no-GB formatter must fail by name')
  console.log(`NEGCTL no-GB-formatter -> ${fails[0]}`)
}
{
  // Regression: bubble name strips the extension.
  const oldName = (t) => t.replace(/\.[^.]+$/, '')
  const got = oldName('report.md')
  const expected = 'report.md'
  const fails = got === expected ? [] : [`resolveBubbleFileName regression: got ${JSON.stringify(got)}, expected ${JSON.stringify(expected)}`]
  assert(fails.some((f) => f.includes('resolveBubbleFileName regression')), 'NC extension-stripping name must fail by name')
  console.log(`NEGCTL stripped-extension-name -> ${fails[0]}`)
}

console.log(`PASSED ${n} assertions`)
