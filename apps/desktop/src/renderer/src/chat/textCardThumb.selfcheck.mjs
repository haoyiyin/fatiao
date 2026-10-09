// Selfcheck for the text/code chat-card thumbnail (lane L1).
// Functional assertions on the REAL builder + source guards on docCardThumb.ts with
// negative controls that must turn red by name.
// Run: node --import tsx apps/desktop/src/renderer/src/chat/textCardThumb.selfcheck.mjs
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const thumbFile = join(here, 'docCardThumb.ts')
const src = readFileSync(thumbFile, 'utf8')

const mod = await import('./docCardThumb.ts')
const {
  textCardThumbHtml,
  docCardThumbHtml,
  buildDocCardThumbSrcDoc,
  TEXT_THUMB_MAX_LINES,
  TEXT_THUMB_MAX_COLS,
  TEXT_THUMB_FONT_PX,
  TEXT_THUMB_LINE_RATIO,
  TEXT_THUMB_LINE_PX,
  TEXT_THUMB_FONT_STACK,
  DOC_THUMB_FONT_PX,
  DOC_THUMB_LINE_RATIO,
  DOC_THUMB_W,
  DOC_THUMB_H,
  DOC_THUMB_PAD_TOP,
  DOC_THUMB_PAD_X,
  DOC_THUMB_PAD_BOTTOM,
} = mod

let n = 0
const assert = (cond, msg) => {
  n++
  if (!cond) {
    console.error(`FAIL: ${msg}`)
    process.exit(1)
  }
}

/** Source guards, runnable on a mutated string so the negative control can prove them. */
function checkSource(s) {
  const fails = []
  if (!s.includes('export function textCardThumbHtml')) fails.push('missing export function textCardThumbHtml')
  if (!s.includes("content['previewText']")) fails.push("textCardThumbHtml never reads content['previewText']")
  // The file branch may hydrate from `previewHtml` first; it must still end at
  // textCardThumbHtml for the text/code face. Scan the whole branch, not just
  // the next line.
  if (!/case 'file':[\s\S]{0,500}?textCardThumbHtml\(content\)/.test(s)) {
    fails.push('docCardThumbHtml never routes the file family to textCardThumbHtml')
  }
  if (!s.includes(".replace(/&/g, '&amp;')")) fails.push('esc no longer escapes &')
  if (!s.includes(".replace(/</g, '&lt;')")) fails.push('esc no longer escapes <')
  if (!s.includes(".replace(/>/g, '&gt;')")) fails.push('esc no longer escapes >')
  if (!s.includes('.slice(0, TEXT_THUMB_MAX_LINES)')) fails.push('textCardThumbHtml does not cap the line count')
  if (!s.includes('.slice(0, TEXT_THUMB_MAX_COLS)')) fails.push('textCardThumbHtml does not cap the column count')
  // F2 regression guard: the monospace stack is interpolated into a double-quoted
  // `style="..."` attribute. An ASCII double quote would close the attribute, drop the
  // whole font declaration, and let the <pre> inherit the 20px body font while the line
  // budget still assumes the declared size — the last rendered line then clips.
  if (s.includes('"Liberation Mono"')) {
    fails.push('font stack uses ASCII double quotes — it closes the style="..." attribute and drops the font')
  }
  if (!s.includes("'Liberation Mono'")) fails.push("font stack must single-quote 'Liberation Mono'")
  if (!s.includes('font-family:${TEXT_THUMB_FONT_STACK}')) fails.push('pre no longer sets font-family from TEXT_THUMB_FONT_STACK')
  if (!s.includes('font-size:${TEXT_THUMB_FONT_PX}px')) fails.push('pre no longer sets font-size from TEXT_THUMB_FONT_PX')
  if (!s.includes('line-height:${TEXT_THUMB_LINE_RATIO}')) fails.push('pre no longer sets line-height from TEXT_THUMB_LINE_RATIO')
  if (/\binnerHTML\b|dangerouslySetInnerHTML/.test(s)) fails.push('docCardThumb.ts must not inject raw markup')
  return fails
}

// ---- 0. source guards on the real file ----
const srcFails = checkSource(src)
assert(srcFails.length === 0, `docCardThumb.ts source guards: ${srcFails.join('; ')}`)

// ---- 1. the padding constants really match the frozen CSS literal ----
assert(
  src.includes(`padding:${DOC_THUMB_PAD_TOP}px ${DOC_THUMB_PAD_X}px ${DOC_THUMB_PAD_BOTTOM}px`),
  'DOC_THUMB_PAD_* constants drifted from the DOC_THUMB_CSS padding literal',
)

// ---- 2. line/col budgets derive from the surface, never hardcoded ----
const boxH = DOC_THUMB_H - DOC_THUMB_PAD_TOP - DOC_THUMB_PAD_BOTTOM
const linePx = TEXT_THUMB_FONT_PX * TEXT_THUMB_LINE_RATIO
const expectedLines = Math.floor(boxH / linePx)
assert(TEXT_THUMB_LINE_PX === linePx, `TEXT_THUMB_LINE_PX=${TEXT_THUMB_LINE_PX} must be font*ratio (${linePx})`)
assert(TEXT_THUMB_MAX_LINES === expectedLines, `TEXT_THUMB_MAX_LINES=${TEXT_THUMB_MAX_LINES} must derive from the surface (${expectedLines})`)
assert(TEXT_THUMB_MAX_LINES > 1 && TEXT_THUMB_MAX_LINES < 100, `TEXT_THUMB_MAX_LINES=${TEXT_THUMB_MAX_LINES} implausible`)
// F2 gate: the whole visible line stack must fit the padded box — no half line.
assert(
  TEXT_THUMB_MAX_LINES * linePx <= boxH,
  `F2: visible lines (${TEXT_THUMB_MAX_LINES}) x line-height (${linePx}px) = ${TEXT_THUMB_MAX_LINES * linePx}px must fit the ${boxH}px box`,
)
// The text face shares the doc body's type scale (the rendered 20px/1.5 the user signed off on).
assert(
  TEXT_THUMB_FONT_PX === DOC_THUMB_FONT_PX && TEXT_THUMB_LINE_RATIO === DOC_THUMB_LINE_RATIO,
  `text face type (${TEXT_THUMB_FONT_PX}/${TEXT_THUMB_LINE_RATIO}) must match the doc body (${DOC_THUMB_FONT_PX}/${DOC_THUMB_LINE_RATIO})`,
)

// ---- 3. escaping: the srcdoc must contain entities, never live markup ----
const ATTACK = '<script>alert(1)</script>\n& "quoted" & <b>bold</b>'
const escapedHtml = textCardThumbHtml({ format: 'file', path: 'notes.txt', previewText: ATTACK })
assert(escapedHtml.length > 0, 'textCardThumbHtml returned nothing for a non-empty previewText')
assert(!escapedHtml.includes('<script'), 'live <script> leaked into the text preview')
assert(!escapedHtml.includes('<b>'), 'live <b> leaked into the text preview')
assert(escapedHtml.includes('&lt;script&gt;'), 'text preview does not escape < as &lt;')
assert(escapedHtml.includes('&amp;'), 'text preview does not escape & as &amp;')
assert(escapedHtml.includes('&quot;'), 'text preview does not escape " as &quot;')
const attackSrcDoc = buildDocCardThumbSrcDoc(escapedHtml)
assert(attackSrcDoc.length > 0, 'buildDocCardThumbSrcDoc returned nothing for the text preview')
const liveMarkup = (attackSrcDoc.match(/<script/gi) || []).length + (attackSrcDoc.match(/<b>/gi) || []).length
assert(liveMarkup === 0, `live-markup=${liveMarkup} (must be 0)`)
assert(attackSrcDoc.includes('640px') && attackSrcDoc.includes('360px'), 'text preview does not ride the 640x360 surface')
// F2: the emitted <pre> must carry the full font declaration — proof the style attribute
// was not truncated by a stray double quote.
assert(escapedHtml.includes(`font-family:${TEXT_THUMB_FONT_STACK}`), 'pre style is missing the full monospace stack')
assert(escapedHtml.includes(`font-size:${TEXT_THUMB_FONT_PX}px`), `pre style is missing font-size:${TEXT_THUMB_FONT_PX}px`)
assert(escapedHtml.includes(`line-height:${TEXT_THUMB_LINE_RATIO}`), `pre style is missing line-height:${TEXT_THUMB_LINE_RATIO}`)
assert(!escapedHtml.includes('"Liberation Mono"'), 'pre style grew a raw double quote that closes the attribute')

// ---- 4. caps: first screen only ----
const manyLines = Array.from({ length: TEXT_THUMB_MAX_LINES * 5 }, (_, i) => `line-${i}`).join('\n')
const manyHtml = textCardThumbHtml({ format: 'file', path: 'big.log', previewText: manyLines })
const body = manyHtml.slice(manyHtml.indexOf('>') + 1, manyHtml.lastIndexOf('</pre>'))
assert(body.split('\n').length === TEXT_THUMB_MAX_LINES, `rendered ${body.split('\n').length} lines, expected TEXT_THUMB_MAX_LINES=${TEXT_THUMB_MAX_LINES}`)
const longLine = textCardThumbHtml({ format: 'file', path: 'wide.txt', previewText: 'x'.repeat(5000) })
const longBody = longLine.slice(longLine.indexOf('>') + 1, longLine.lastIndexOf('</pre>'))
assert(longBody.length === TEXT_THUMB_MAX_COLS, `rendered ${longBody.length} cols, expected TEXT_THUMB_MAX_COLS=${TEXT_THUMB_MAX_COLS}`)

// ---- 5. docCardThumbHtml routes the file family ----
const viaDoc = docCardThumbHtml({ format: 'file', path: 'notes.txt', previewText: 'HELLO-TEXT-MARKER' })
assert(viaDoc.includes('HELLO-TEXT-MARKER'), 'docCardThumbHtml does not route a file payload through textCardThumbHtml')

// ---- 6. empty / unsupported payloads stay empty (skeleton, never a crash) ----
assert(textCardThumbHtml({ format: 'file', path: 'notes.txt' }) === '', 'missing previewText must render nothing')
assert(textCardThumbHtml(null) === '' && textCardThumbHtml(undefined) === '', 'non-record payload must render nothing')
assert(docCardThumbHtml({ format: 'file', path: 'notes.txt' }) === '', 'file payload without previewText must stay a skeleton')
assert(docCardThumbHtml({ format: 'file', path: 'notes.txt', previewText: '   ' }) === '', 'whitespace-only previewText must stay a skeleton')

// ---- negative control #1: dropping the file branch must turn the guard red by name ----
const noFileBranch = src.replace(/case 'file':[\s\S]{0,500}?textCardThumbHtml\(content\)/, '')
assert(noFileBranch !== src, 'negative control #1 actually mutated the source')
const nc1 = checkSource(noFileBranch)
assert(nc1.some((f) => f.includes('file family')), `NC#1: dropped file branch must fail by name (got: ${nc1.join('; ')})`)

// ---- negative control #2: dropping the column cap must turn the guard red by name ----
const noColCap = src.replace('.slice(0, TEXT_THUMB_MAX_COLS)', '')
assert(noColCap !== src, 'negative control #2 actually mutated the source')
const nc2 = checkSource(noColCap)
assert(nc2.some((f) => f.includes('column count')), `NC#2: dropped column cap must fail by name (got: ${nc2.join('; ')})`)

// ---- negative control #3: dropping the `&` escape must turn the guard red by name ----
const noAmp = src.replace(/\.replace\(\/&\/g, '&amp;'\)/, '')
assert(noAmp !== src, 'negative control #3 actually mutated the source')
const nc3 = checkSource(noAmp)
assert(nc3.some((f) => f.includes('escapes &')), `NC#3: dropped & escape must fail by name (got: ${nc3.join('; ')})`)

// ---- negative control #4 (F2): double-quoting the font family must red by name ----
const dqFamily = src.replace("'Liberation Mono'", '"Liberation Mono"')
assert(dqFamily !== src, 'negative control #4 actually mutated the source')
const nc4 = checkSource(dqFamily)
assert(
  nc4.some((f) => f.includes('double quotes')),
  `NC#4: double-quoted font family must fail by name (got: ${nc4.join('; ')})`,
)

// ---- negative control #5 (F2): dropping the line-height must red by name ----
const noLineHeight = src.replace('line-height:${TEXT_THUMB_LINE_RATIO}', '')
assert(noLineHeight !== src, 'negative control #5 actually mutated the source')
const nc5 = checkSource(noLineHeight)
assert(
  nc5.some((f) => f.includes('line-height')),
  `NC#5: dropped line-height must fail by name (got: ${nc5.join('; ')})`,
)

console.log(`PASSED ${n} assertions`)
console.log(
  `NC#1 no-file-branch -> ${nc1.filter((f) => f.includes('file family')).join('; ')}`,
)
console.log(`NC#2 no-col-cap -> ${nc2.filter((f) => f.includes('column count')).join('; ')}`)
console.log(`NC#3 no-&-escape -> ${nc3.filter((f) => f.includes('escapes &')).join('; ')}`)
console.log(`NC#4 double-quoted-family -> ${nc4.filter((f) => f.includes('double quotes')).join('; ')}`)
console.log(`NC#5 no-line-height -> ${nc5.filter((f) => f.includes('line-height')).join('; ')}`)
console.log(`surface=${DOC_THUMB_W}x${DOC_THUMB_H} pad=${DOC_THUMB_PAD_TOP}/${DOC_THUMB_PAD_X}/${DOC_THUMB_PAD_BOTTOM} maxLines=${TEXT_THUMB_MAX_LINES} maxCols=${TEXT_THUMB_MAX_COLS} linePx=${linePx} fits=${TEXT_THUMB_MAX_LINES * linePx <= boxH}`)
