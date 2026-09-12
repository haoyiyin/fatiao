// Run: node --import tsx apps/desktop/src/renderer/src/output/editors/sheetStyleEdits.selfcheck.mjs
import assert from 'node:assert/strict'
import { readFileSync, existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
let n = 0
function ok(cond, label) { assert.ok(cond, label); n++; console.log('PASS', label) }
function eq(a, b, label) { assert.deepStrictEqual(a, b, label); n++; console.log('PASS', label) }

const mod = await import('./sheetStyleEdits.ts')
const { NUMBER_FORMAT_PRESETS, setBold, setItalic, setUnderline, setStrike, setFontSize, setFontName, setFontColor, setFillColor, setHorizontalAlignment, setNumberFormat, clearFormatting, formatCellDisplay, readableTextColor } = mod

ok(existsSync(join(here, 'sheetStyleEdits.ts')), 'sheetStyleEdits.ts exists')
{
  const src = readFileSync(join(here, 'sheetStyleEdits.ts'), 'utf8')
  ok(!/from\s+'react'/.test(src), 'no React import')
  ok(!/document\s*\./.test(src) && !/window\s*\./.test(src), 'no DOM access')
  ok(/export const NUMBER_FORMAT_PRESETS/.test(src), 'exports NUMBER_FORMAT_PRESETS')
  ok(/export function setBold/.test(src), 'exports setBold')
  ok(/export function clearFormatting/.test(src), 'exports clearFormatting')
  ok(/export function readableTextColor/.test(src), 'exports readableTextColor (filled-cell contrast)')
  ok(/ponytail:/.test(src), 'has ponytail note')
  const ponytailLines = src.split('\n').filter(l => /ponytail:/.test(l))
  ok(ponytailLines.every(l => /^\s*\/\//.test(l)), 'every ponytail line is a comment (//)')
  ok(/Sentinel/.test(src) && /createStylesWriter/.test(src), 'documents sentinel choice for writer')
}

function cell(style, extra = {}) {
  const base = { ref: 'A1', row: 0, col: 0, value: { t: 's', v: 'x' }, ...extra }
  if (style !== undefined) base.style = style
  return base
}
function staleStyle() {
  return { xf: 5, numFmtId: 2, fontId: 3, fillId: 4, borderId: 6, font: { bold: true }, fill: { pattern: 'solid', fgColor: '#FF0000' }, numFmt: '0.00' }
}
function hasNoIndices(s) {
  if (!s) return true
  return s.xf == null && s.numFmtId == null && s.fontId == null && s.fillId == null && s.borderId == null
}

// 1. number-format presets shape + round-trip
{
  ok(Array.isArray(NUMBER_FORMAT_PRESETS), 'presets is array')
  ok(NUMBER_FORMAT_PRESETS.length >= 6, 'presets has at least 6 entries')
  const codes = NUMBER_FORMAT_PRESETS.map(p => p.code)
  ok(codes.includes('General'), 'presets includes General/常规')
  ok(codes.includes('0.00'), 'presets includes 0.00')
  ok(codes.includes('0.00%'), 'presets includes 0.00%')
  ok(codes.includes('#,##0'), 'presets includes #,##0')
  ok(codes.includes('@'), 'presets includes @ / 文本')
  const hasDate = NUMBER_FORMAT_PRESETS.some(p => /y/.test(p.code) && /m/.test(p.code) && /d/.test(p.code))
  ok(hasDate, 'presets includes a date format')
  // round-trip via setNumberFormat with preset code and with id
  for (const p of NUMBER_FORMAT_PRESETS) {
    const c1 = setNumberFormat(cell(undefined), p.code)
    eq(c1.style.numFmt, p.code, `preset round-trip via code: ${p.label} -> ${p.code}`)
    ok(hasNoIndices(c1.style), `preset ${p.label} invalidates indices`)
    if (p.id != null) {
      const c2 = setNumberFormat(cell(undefined), p.id)
      eq(c2.style.numFmt, p.code, `preset round-trip via id ${p.id} -> ${p.code}`)
    }
  }
  // custom code not in presets
  const custom = setNumberFormat(cell(undefined), '0.000')
  eq(custom.style.numFmt, '0.000', 'custom numFmt code stored verbatim')
}

// 2. applying each attribute on a cell with no style
{
  const b = setBold(cell(undefined), true)
  eq(b.style.font, { bold: true }, 'setBold true on no-style -> font {bold:true}')
  ok(hasNoIndices(b.style), 'setBold invalidates indices (no-style has none anyway)')

  const it = setItalic(cell(undefined), true)
  eq(it.style.font, { italic: true }, 'setItalic true on no-style')

  const ul = setUnderline(cell(undefined), true)
  eq(ul.style.font, { underline: true }, 'setUnderline true on no-style')

  const st = setStrike(cell(undefined), true)
  eq(st.style.font, { strike: true }, 'setStrike true on no-style')

  const sz = setFontSize(cell(undefined), 14)
  eq(sz.style.font, { size: 14 }, 'setFontSize 14 on no-style')

  const fn = setFontName(cell(undefined), 'Arial')
  eq(fn.style.font, { name: 'Arial' }, 'setFontName Arial on no-style')

  const fc = setFontColor(cell(undefined), '#112233')
  eq(fc.style.font, { color: '#112233' }, 'setFontColor #112233 on no-style')

  const fill = setFillColor(cell(undefined), '#AABBCC')
  eq(fill.style.fill, { pattern: 'solid', fgColor: '#AABBCC' }, 'setFillColor -> solid+fgColor')

  const al = setHorizontalAlignment(cell(undefined), 'center')
  eq(al.style.alignment, { horizontal: 'center' }, 'setHorizontalAlignment center on no-style')

  const nf = setNumberFormat(cell(undefined), '0.00')
  eq(nf.style.numFmt, '0.00', 'setNumberFormat 0.00 on no-style')
}

// 3. applying second attribute preserves first
{
  const a = setBold(cell(undefined), true)
  const b = setItalic(a, true)
  eq(b.style.font, { bold: true, italic: true }, 'second attr preserves first: bold+italic')
  ok(hasNoIndices(b.style), 'second attr still invalidates indices')

  const c = setFillColor(b, '#FF0000')
  eq(c.style.font, { bold: true, italic: true }, 'fill does not clobber font')
  eq(c.style.fill, { pattern: 'solid', fgColor: '#FF0000' }, 'fill set after font')

  const d = setHorizontalAlignment(c, 'right')
  eq(d.style.font, { bold: true, italic: true }, 'align preserves font+fill')
  eq(d.style.fill, { pattern: 'solid', fgColor: '#FF0000' }, 'align preserves fill')
  eq(d.style.alignment, { horizontal: 'right' }, 'align set')

  const e = setNumberFormat(d, '0.00%')
  eq(e.style.numFmt, '0.00%', 'numFmt added preserves prior')
  eq(e.style.font, { bold: true, italic: true }, 'numFmt preserves font')
}

// 4. toggling same attribute off (and dedicated clear per-attr)
{
  const base = setBold(cell(undefined), true)
  const off = setBold(base, false)
  ok(off.style == null, 'setBold false removes bold and drops empty style')
  // toggle via null as well
  const base2 = setFontSize(cell(undefined), 12)
  const off2 = setFontSize(base2, null)
  ok(off2.style == null, 'setFontSize null clears size and drops empty style')

  const base3 = setFontColor(cell(undefined), '#112233')
  const off3 = setFontColor(base3, null)
  ok(off3.style == null, 'setFontColor null clears and drops style')

  const base4 = setFillColor(cell(undefined), '#AABBCC')
  const off4 = setFillColor(base4, null)
  ok(off4.style == null, 'setFillColor null clears fill')

  const base5 = setHorizontalAlignment(cell(undefined), 'center')
  const off5 = setHorizontalAlignment(base5, null)
  ok(off5.style == null, 'setHorizontalAlignment null clears')

  const base6 = setNumberFormat(cell(undefined), '0.00')
  const off6 = setNumberFormat(base6, null)
  ok(off6.style == null, 'setNumberFormat null clears')

  const base7 = setItalic(cell(undefined), true)
  eq(setItalic(base7, false).style, undefined, 'setItalic false clears')

  const base8 = setUnderline(cell(undefined), true)
  eq(setUnderline(base8, false).style, undefined, 'setUnderline false clears')

  const base9 = setStrike(cell(undefined), true)
  eq(setStrike(base9, false).style, undefined, 'setStrike false clears')

  const base10 = setFontName(cell(undefined), 'Calibri')
  eq(setFontName(base10, '').style, undefined, 'setFontName empty clears')
}

// clearing one attr preserves sibling
{
  const both = setItalic(setBold(cell(undefined), true), true)
  eq(both.style.font, { bold: true, italic: true }, 'setup bold+italic')
  const onlyItalic = setBold(both, false)
  eq(onlyItalic.style.font, { italic: true }, 'clear bold preserves italic')
  ok(hasNoIndices(onlyItalic.style), 'clear bold invalidates indices')
}

// 5. clearFormatting
{
  const styled = setFillColor(setBold(cell(staleStyle()), true), '#00FF00')
  // staleStyle has indices; after edits they must be gone, but test clearFormatting removes style entirely
  const cleared = clearFormatting(styled)
  ok(cleared.style == null, 'clearFormatting removes style entirely')
  // also on no-style is no-op
  const noStyle = cell(undefined)
  const cleared2 = clearFormatting(noStyle)
  ok(cleared2.style == null, 'clearFormatting on no-style stays no-style')
  // immutability: input not mutated
  const before = cell({ xf: 1, fontId: 1, font: { bold: true } })
  const snap = JSON.parse(JSON.stringify(before))
  clearFormatting(before)
  eq(before, snap, 'clearFormatting does not mutate input')
}

// 6. immutability (input not mutated, new object identity)
{
  const src = cell({ xf: 2, fontId: 2, font: { italic: true } })
  const snap = JSON.parse(JSON.stringify(src))
  const out = setBold(src, true)
  eq(src, snap, 'setBold does not mutate input')
  ok(out !== src, 'setBold returns new cell object')
  ok(out.style !== src.style, 'setBold returns new style object')
  // also for no-style
  const src2 = cell(undefined)
  const snap2 = JSON.parse(JSON.stringify(src2))
  const out2 = setItalic(src2, true)
  eq(src2, snap2, 'setItalic on no-style does not mutate input')
  ok(out2 !== src2, 'setItalic on no-style returns new object')
}

// 7. stale-index invalidation (the writer protection)
{
  const s = staleStyle() // has xf/fontId/fillId/borderId/numFmtId, font bold true
  const src = cell(s)
  const out = setItalic(src, true) // italic not set before, so real edit -> must invalidate
  ok(out.style != null, 'stale-index: out has style')
  ok(out.style.xf == null, 'stale-index: xf invalidated (deleted)')
  ok(out.style.fontId == null, 'stale-index: fontId invalidated')
  ok(out.style.fillId == null, 'stale-index: fillId invalidated')
  ok(out.style.borderId == null, 'stale-index: borderId invalidated')
  ok(out.style.numFmtId == null, 'stale-index: numFmtId invalidated')
  // original not mutated
  eq(src.style.xf, 5, 'stale-index: input xf not mutated')
  // also verify setBold adding a new attr when bold already true is no-op (returns same) — not an invalidation case
  ok(setBold(src, true) === src, 'stale-index: no-op edit returns same object (no invalidation needed)')
  // every mutating path must invalidate — spot check others
  for (const fn of [() => setItalic(cell(s), true), () => setFillColor(cell(s), '#123456'), () => setNumberFormat(cell(s), '0.00%'), () => setHorizontalAlignment(cell(s), 'center'), () => setFontSize(cell(s), 20)]) {
    const o = fn()
    ok(hasNoIndices(o.style), 'stale-index: every edit path invalidates indices')
  }
}

// 8. behaviour on cell with no style (must not throw) — already covered above, but explicit null/undefined style
{
  let threw = false
  try {
    setBold(cell(undefined), true)
    setBold(cell(undefined), false)
    setItalic(cell(undefined), true)
    setFontSize(cell(undefined), null)
    setFillColor(cell(undefined), null)
    setNumberFormat(cell(undefined), null)
    clearFormatting(cell(undefined))
  } catch { threw = true }
  ok(!threw, 'no throw on cell with no style')
}

// 9. formatCellDisplay — pure display formatter
{
  ok(typeof formatCellDisplay === 'function', 'exports formatCellDisplay')
  const nFmt = (code) => ({ numFmt: code })
  const num = (v) => ({ t: 'n', v })
  const str = (v) => ({ t: 's', v })
  // each preset exact strings
  eq(formatCellDisplay(num(12.3456), nFmt('General')), '12.3456', 'General shows raw')
  eq(formatCellDisplay(num(12.3456), nFmt('0.00')), '12.35', '0.00 two decimals')
  eq(formatCellDisplay(num(0.1234), nFmt('0.00%')), '12.34%', '0.00% fraction')
  eq(formatCellDisplay(num(1234567), nFmt('#,##0')), '1,234,567', '#,##0 large with commas')
  eq(formatCellDisplay(num(44961), nFmt('yyyy-mm-dd')), '2023-02-04', 'date serial 44961')
  eq(formatCellDisplay(num(60), nFmt('yyyy-mm-dd')), '1900-02-29', 'date quirk serial 60')
  eq(formatCellDisplay(str('hello'), nFmt('@')), 'hello', '@ text passthrough for string')
  eq(formatCellDisplay(num(7), nFmt('@')), '7', '@ numeric falls back to raw')
  eq(formatCellDisplay(num(12.345), undefined), '12.345', 'missing style returns raw')
  // general no trailing .0
  eq(formatCellDisplay(num(12), nFmt('General')), '12', 'General int no trailing .0')
  // common imported codes
  eq(formatCellDisplay(num(0.1234), nFmt('0%')), '12%', '0% imported')
  eq(formatCellDisplay(num(1234.5), nFmt('#,##0.00')), '1,234.50', '#,##0.00 imported')
  eq(formatCellDisplay(num(1.26), nFmt('0.0')), '1.3', '0.0 imported')
  // negative, zero
  eq(formatCellDisplay(num(-12.345), nFmt('0.00')), '-12.35', '0.00 negative')
  eq(formatCellDisplay(num(0), nFmt('0.00')), '0.00', '0.00 zero')
  eq(formatCellDisplay(num(-0.1234), nFmt('0.00%')), '-12.34%', '0.00% negative fraction')
  eq(formatCellDisplay(num(-1234567), nFmt('#,##0')), '-1,234,567', '#,##0 negative large')
  eq(formatCellDisplay(num(-1234.5), nFmt('#,##0.00')), '-1,234.50', '#,##0.00 negative')
  // display formatter is coupled to presets: every preset code must format numerics (no silent no-op)
  for (const p of NUMBER_FORMAT_PRESETS) {
    const out = formatCellDisplay(num(1234.5), nFmt(p.code))
    ok(typeof out === 'string' && out.length > 0, `formatCellDisplay handles preset ${p.code}`)
    if (p.code === 'General' || p.code === '@') ok(out === '1234.5', `preset ${p.code} formats as raw`)
  }
  // unknown code fallback
  eq(formatCellDisplay(num(12.345), nFmt('m/d/yyyy')), '12.345', 'unknown code fallback raw')
  // ponytail: ceiling is 8 codes; fallback asserted above — add parser when custom codes needed.
  // malformed / non-numeric inputs
  eq(formatCellDisplay(str('hello'), nFmt('0.00')), 'hello', 'string with numeric format returns text')
  eq(formatCellDisplay({ t: 'b', v: true }, nFmt('0.00')), 'TRUE', 'boolean true')
  eq(formatCellDisplay({ t: 'b', v: false }, nFmt('0.00')), 'FALSE', 'boolean false')
  eq(formatCellDisplay({ t: 'e' }, nFmt('0.00')), '#REF!', 'error type')
  // Error text: the model keeps Excel's own error string when the import saw one (#DIV/0!, #N/A…) —
  // showing a blanket '#REF!' for every error made distinct failures indistinguishable.
  eq(formatCellDisplay({ t: 'e', v: '#DIV/0!' }, undefined), '#DIV/0!', 'error cell shows its own text')
  eq(formatCellDisplay({ t: 'e', v: '#N/A' }, undefined), '#N/A', 'error cell keeps #N/A distinct')
  eq(formatCellDisplay({ t: 'e', v: '' }, undefined), '#REF!', 'empty error text falls back to #REF!')
  eq(formatCellDisplay(null, nFmt('0.00')), '', 'null value empty')
  eq(formatCellDisplay(undefined, nFmt('0.00')), '', 'undefined value empty')
  let threw = false
  try { formatCellDisplay(null, undefined); formatCellDisplay({ t: 's', v: '' }, undefined); formatCellDisplay({ t: 'e' }, undefined) } catch { threw = true }
  ok(!threw, 'formatCellDisplay never throws on malformed')
  // purity: not mutating
  const v0 = num(1.5); const s0 = nFmt('0.00'); const snap = JSON.stringify({ v: v0, s: s0 })
  formatCellDisplay(v0, s0); eq(JSON.stringify({ v: v0, s: s0 }), snap, 'formatCellDisplay pure')
  // tie cases — half-away-from-zero (Excel-aligned)
  eq(formatCellDisplay(num(-1234.5), nFmt('#,##0')), '-1,235', '#,##0 tie negative')
  eq(formatCellDisplay(num(1234.5), nFmt('#,##0')), '1,235', '#,##0 tie positive')
  eq(formatCellDisplay(num(-0.125), nFmt('0.00')), '-0.13', '0.00 tie negative')
  eq(formatCellDisplay(num(0.125), nFmt('0.00')), '0.13', '0.00 tie positive')
  eq(formatCellDisplay(num(-0.125), nFmt('0.00%')), '-12.50%', '0.00% tie negative (-0.125*100=-12.5 -> -12.50%)')
  eq(formatCellDisplay(num(-0.005), nFmt('0.00%')), '-0.50%', '0.00% tie negative small (-0.005*100=-0.5 -> -0.50%)')
  eq(formatCellDisplay(num(-0.125), nFmt('0%')), '-13%', '0% tie negative (-0.125*100=-12.5 -> -13%)')
  eq(formatCellDisplay(num(0.125), nFmt('0%')), '13%', '0% tie positive (0.125*100=12.5 -> 13%)')
  eq(formatCellDisplay(num(-0.005), nFmt('0%')), '-1%', '0% tie small negative (-0.005*100=-0.5 -> -1%, JS Math.round gives 0%)')
  eq(formatCellDisplay(num(-1.25), nFmt('0.0')), '-1.3', '0.0 tie negative')
  eq(formatCellDisplay(num(1.25), nFmt('0.0')), '1.3', '0.0 tie positive')
  // non-tie negative unchanged
  eq(formatCellDisplay(num(-1234.4), nFmt('#,##0')), '-1,234', '#,##0 non-tie negative unchanged')
  eq(formatCellDisplay(num(-0.124), nFmt('0.00')), '-0.12', '0.00 non-tie negative unchanged')
  eq(formatCellDisplay(num(-0.124), nFmt('0.00%')), '-12.40%', '0.00% non-tie negative unchanged')
}

// ── readableTextColor: filled cells must not inherit the theme's (dark-mode white) text ──
{
  // The three fills that actually shipped a white-on-white cell: Excel's own white, the toolbar
  // swatch used by the click E2E, and a light grey from a real file.
  eq(readableTextColor('#FFFFFF'), '#111827', 'white fill → dark text')
  eq(readableTextColor('#FFEB3B'), '#111827', 'light yellow swatch (#FFEB3B) → dark text')
  eq(readableTextColor('#F3F4F6'), '#111827', 'light grey fill → dark text')
  eq(readableTextColor('#2563EB'), '#F9FAFB', 'saturated blue fill → light text')
  eq(readableTextColor('#111827'), '#F9FAFB', 'near-black fill → light text')
  eq(readableTextColor('#7F7F7F'), '#F9FAFB', 'mid-dark grey fill → light text')
  // No fill (or an unusable value) must fall through to the theme colour, not force one.
  eq(readableTextColor(undefined), undefined, 'no fill → theme text colour')
  eq(readableTextColor(null), undefined, 'null fill → theme text colour')
  eq(readableTextColor(''), undefined, 'empty fill → theme text colour')
  eq(readableTextColor('red'), undefined, 'named colour (not hex) → theme text colour')
  eq(readableTextColor('#FFF'), undefined, '3-digit hex → theme text colour (we only ever store #RRGGBB)')
  eq(readableTextColor('#ffeb3b'), '#111827', 'lowercase hex is accepted')
  // Mutation guard: the two constants must be opposites, otherwise "contrast" is a no-op.
  ok(readableTextColor('#FFFFFF') !== readableTextColor('#000000'), 'light and dark fills get different text colours')
}

console.log(`All sheetStyleEdits.selfcheck assertions passed: ${n}`)