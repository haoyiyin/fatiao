// Test-only helpers for the office round-trip fidelity harness (officeRoundTrip.selfcheck.mjs).
// These are NOT product code paths: they exist solely to pin import→export→re-import fidelity for the
// three office formats (doc/sheet/deck) so future changes to the real writers (docToDocx/sheetToXlsx/
// deckToPptx) or the real parsers (parseDoc/parseSheet/parseDeck) cannot silently lose data.
//
// The harness builds a fixture exercising every feature we CLAIM to support, exports it with the real
// writer to a temp file, re-imports it with the real parser, and diffs. Any loss of a claimed feature is a
// FINDING (reported as a printed warning — never a red test). Two kinds of non-findings are tagged with
// `ceilingRef` so the runner prints them as CEILING, not FINDING:
//   (a) a DOCUMENTED ceiling elsewhere in the codebase (a feature the writers/parsers never claimed), and
//   (b) a REPRESENTATION-level difference that is visually equivalent — e.g. the source model left a run
//       property unset, the writer expressed it through the paragraph style, and the parser materializes that
//       style's rPr onto the run on import. The ceiling explanation names both code paths involved.
// A difference that loses or alters content or appearance always stays a FINDING.

import { writeFileSync, mkdtempSync, rmSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import type {
  DocBlock,
  DocModel,
  DocRun,
  CellValue,
  SheetCell,
  SheetCellStyle,
  SheetMerge,
  SheetModel,
  SheetTab,
  DeckBlock,
  DeckFill,
  DeckModel,
  DeckPara,
  DeckRun,
  DeckSlide,
} from './officeModel'
import { parseDocStyles, resolveStyleRuns } from './docxTheme'
import type { DocRunDefaults as DocStyleRunDefaults } from './docxTheme'
import { docToDocx } from './docxOoxml'
import { sheetToXlsx } from './xlsxOoxml'
import { deckToPptx } from './pptxOoxml'
import { parseDoc } from './parseDoc'
import { parseSheet } from './parseSheet'
import { parseDeck } from './parseDeck'

// ── issue model ────────────────────────────────────────────────────────────────

export type RoundTripIssue = {
  format: 'doc' | 'sheet' | 'deck'
  path: string
  expected: unknown
  actual: unknown
  // Present when this loss is a DOCUMENTED ceiling elsewhere (the runner prints CEILING, not FINDING).
  ceilingRef?: string
}

// ── documented ceilings (referenced by RoundTripIssue.ceilingRef) ──────────────
// Each references the exact comment/file where the ceiling is declared so a future reader can reconcile.

// F4: docxOoxml.ts now emits listItem.ordered as <w:numPr><w:numId w:val="2"/> (decimal abstractNum,
// lvlText "%1.") and unordered as numId 1 (bullet), so ordered numbering survives export→Word and
// export→convertDocxToMarkdown (docxOoxml.selfcheck 8+9 / exportFormats.selfcheck 9+10). This harness
// re-imports with parseDoc.ts, which detects a list by w:numPr presence only (no numFmt resolution), so
// ordered/level still come back false/0 HERE. The list text itself round-trips. Upgrade when parseDoc.ts
// resolves numbering.
const DOC_LIST_CEILING =
  'parseDoc.ts has no numbering resolution (w:numPr presence only → ordered/level false/0); the writer now emits numId 2 decimal / numId 1 bullet and convertDocxToMarkdown re-imports ordered as "1."'

// ponytail: xlsxOoxml.ts writes formulas with no cached <v> (fullCalcOnLoad) and parseSheet.ts maps a formula
// cell with no cached value to an empty-string placeholder, so a formula cell's cached VALUE does not
// round-trip (the formula string itself does). Upgrade when a headless evaluator exists to recompute values.
const SHEET_FORMULA_VALUE_CEILING =
  'xlsxOoxml.ts "formulas (no cached <v>, fullCalcOnLoad)" + parseSheet.ts "formula cell with no cached value gets an empty-string placeholder"'

// ponytail: deckToPptx.ts emits only a solid slide background (normalizeHex6 → <a:srgbClr>) and never writes a
// p:bg blipFill, so a slide's bgMediaRef (background picture) does not round-trip even though parseDeck.ts reads
// it. Upgrade when background pictures need structured round-tripping.
const DECK_BGMEDIA_CEILING =
  'deckToPptx.ts emits only solid p:bg (no blipFill); parseDeck.ts reads bgMediaRef but the writer never emits it'

// ponytail: deckToPptx.ts declares "Ceiling: shadows/effects" (never writes them) and deckXml.ts detects effects
// only ("effects are detected only — never rendered"), so DeckBlock.hasEffects/unsupportedEffects are read-only
// signals that do not survive export→re-import. Upgrade when effects need structured emission.
const DECK_EFFECTS_CEILING =
  'pptxOoxml.ts "Ceiling: shadows/effects" + deckXml.ts "effects are detected only — never rendered"'

// ponytail: representation-level ceiling (visually equivalent, not a loss). docxOoxml.ts writes every heading as
// <w:pPr><w:pStyle w:val="Heading{n}"/></w:pPr> with the run properties baked into word/styles.xml
// (Heading{1,2,3}.rPr = <w:b/><w:sz w:val="28|26|24"/> → bold + 14/13/12 pt). parseDoc.ts extractRuns (via
// docxTheme.ts resolveStyleRuns) resolves that style's rPr and materializes it onto the run on import. So a run
// whose source model left bold/size unset comes back with an explicit bold/size — same appearance, different
// representation. Detect it (never suppress it) and label it CEILING with this explanation.
// Fail-loud on drift: DOCX_HEADING_STYLE_DEFAULTS below mirrors the writer's baked style, so if docxOoxml.ts
// changes those sizes the comparison stops matching and the difference re-surfaces as a FINDING, not a silent pass.
const DOC_HEADING_STYLE_CEILING =
  'representation-level, visually equivalent: docxOoxml.ts bakes the heading style (word/styles.xml Heading{1,2,3}.rPr <w:b/> + <w:sz w:val="28|26|24"/>) and parseDoc.ts extractRuns — via docxTheme.ts resolveStyleRuns — materializes that style rPr onto the run on import; the source run left the property unset, so the round-tripped run carries it explicitly (bold, 14/13/12 pt). Same appearance, different representation'

// Mirrors the rPr docxOoxml.ts bakes into Heading1/2/3 (half-points 28/26/24 → 14/13/12 pt).
const DOCX_HEADING_STYLE_DEFAULTS: Record<number, DocStyleRunDefaults> = {
  1: { bold: true, size: 14 },
  2: { bold: true, size: 13 },
  3: { bold: true, size: 12 },
}

// ── fixtures ───────────────────────────────────────────────────────────────────

export function buildDocFixture(): DocModel {
  const blocks: DocBlock[] = [
    {
      kind: 'paragraph',
      runs: [
        { text: 'plain ' },
        { text: 'bold', bold: true },
        { text: ' italic', italic: true },
        { text: ' underline', underline: true },
        { text: ' colored', color: '#FF0000' },
        { text: ' sized', size: 14 },
        { text: ' fonted', fontFamily: 'Arial' },
        { text: ' 中文测试段落' },
      ],
    },
    { kind: 'heading', level: 1, runs: [{ text: '一级标题' }] },
    { kind: 'heading', level: 2, runs: [{ text: '二级标题' }] },
    { kind: 'heading', level: 3, runs: [{ text: '三级标题' }] },
    // ordered is a documented ceiling *for this parseDoc-based harness*: the writer now emits numId 2
    // (decimal) for ordered and numId 1 (bullet) for unordered, but parseDoc resolves neither, so the
    // re-import is still false/0. level is likewise never resolved by parseDoc.
    { kind: 'listItem', ordered: true, level: 2, runs: [{ text: '列表项一', bold: true }, { text: ' 中文列表' }] },
    {
      kind: 'table',
      rows: [
        [{ runs: [{ text: 'A1' }] }, { runs: [{ text: 'B1' }] }],
        [{ runs: [{ text: 'A2' }] }, { runs: [] }],
      ],
    },
  ]
  return { version: 1, blocks }
}

export function buildSheetFixture(): SheetModel {
  const cells: SheetCell[] = [
    { ref: 'A1', row: 0, col: 0, value: { t: 's', v: 'hello' } },
    { ref: 'B1', row: 0, col: 1, value: { t: 'n', v: 42 } },
    { ref: 'C1', row: 0, col: 2, value: { t: 'b', v: true } },
    // formula cell: the formula string is claimed and must survive; the cached VALUE is a documented ceiling.
    { ref: 'D1', row: 0, col: 3, value: { t: 'n', v: 49 }, formula: '=SUM(B1:B2)' },
    { ref: 'E1', row: 0, col: 4, value: { t: 'n', v: 0.25 }, style: { numFmt: '0.00%' } },
    { ref: 'F1', row: 0, col: 5, value: { t: 's', v: 'styled' }, style: { font: { bold: true, size: 12, name: 'Arial', color: '#FF0000' } } },
    { ref: 'G1', row: 0, col: 6, value: { t: 's', v: 'filled' }, style: { fill: { pattern: 'solid', fgColor: '#FFFF00', bgColor: '#FF0000' } } },
    {
      ref: 'H1',
      row: 0,
      col: 7,
      value: { t: 's', v: 'bordered' },
      style: {
        border: {
          left: { style: 'thin', color: '#000000' },
          right: { style: 'thin', color: '#000000' },
          top: { style: 'thin', color: '#000000' },
          bottom: { style: 'thin', color: '#000000' },
        },
      },
    },
    { ref: 'I1', row: 0, col: 8, value: { t: 's', v: 'aligned' }, style: { alignment: { wrapText: true, horizontal: 'center', vertical: 'middle' } } },
    { ref: 'K1', row: 0, col: 10, value: { t: 's', v: 'merged' } },
    { ref: 'A2', row: 1, col: 0, value: { t: 'n', v: 3.5 } },
    { ref: 'B2', row: 1, col: 1, value: { t: 'n', v: 7 } },
    { ref: 'A3', row: 2, col: 0, value: { t: 's', v: '中文数据' } },
  ]

  const sheet1: SheetTab = {
    name: '第一页',
    cells,
    maxRow: 2,
    maxCol: 10,
    colWidths: { 0: 20, 4: 12 },
    rowHeights: { 0: 25 },
    merges: [{ r1: 0, c1: 10, r2: 1, c2: 11 }],
  }
  const sheet2: SheetTab = {
    name: '第二页',
    cells: [{ ref: 'A1', row: 0, col: 0, value: { t: 's', v: 'data' } }],
    maxRow: 0,
    maxCol: 0,
  }
  return { version: 1, sheets: [sheet1, sheet2] }
}

export function buildDeckFixture(): DeckModel {
  const slide1: DeckSlide = {
    // bg canonical round-trip form is 6-hex WITHOUT '#' (deckToPptx normalizeHex6 + parseDeck normalizeHex6).
    bg: '112233',
    fg: '#FFFFFF',
    blocks: [
      // block text: paras with run-level bold/italic/underline/color/size + CJK
      {
        x: 10,
        y: 10,
        w: 50,
        h: 20,
        kind: 'text',
        lines: ['标题文字', '普通加粗斜体下划线', '中文内容'],
        paras: [
          { runs: [{ text: '标题文字', bold: true, color: '#FF0000', size: 24 }] },
          { runs: [{ text: '普通' }, { text: '加粗', bold: true }, { text: '斜体', italic: true }, { text: '下划线', underline: true }] },
          { runs: [{ text: '中文内容' }] },
        ],
      },
      // solid fill + line
      {
        x: 20,
        y: 40,
        w: 40,
        h: 20,
        kind: 'text',
        lines: ['填充与边框'],
        paras: [{ runs: [{ text: '填充与边框' }] }],
        fill: { kind: 'solid', color: '#00FF00' },
        line: { color: '#0000FF', width: 2, dash: 'dash' },
        geom: 'roundRect',
      },
      // gradient fill
      {
        x: 20,
        y: 70,
        w: 40,
        h: 15,
        kind: 'text',
        lines: ['渐变'],
        paras: [{ runs: [{ text: '渐变' }] }],
        fill: { kind: 'gradient', color: '#FF0000', color2: '#0000FF', angle: 90 },
      },
      // decorative shape: none fill + effects flag (effects are a documented ceiling)
      {
        x: 5,
        y: 5,
        w: 5,
        h: 5,
        kind: 'text',
        lines: [],
        paras: [],
        fill: { kind: 'none' },
        hasEffects: true,
        unsupportedEffects: ['shadow'],
      },
    ],
  }
  const slide2: DeckSlide = {
    bg: 'FFFFFF',
    fg: '#111111',
    blocks: [
      { x: 10, y: 10, w: 50, h: 10, kind: 'text', lines: ['第二页'], paras: [{ runs: [{ text: '第二页' }] }] },
    ],
  }
  return { version: 2, width: 1280, height: 720, slides: [slide1, slide2] }
}

// ── round-trip runners ────────────────────────────────────────────────────────

async function roundTrip<T>(
  write: (model: T) => Promise<Buffer>,
  parse: (abs: string) => Promise<T | null>,
  model: T,
  ext: string,
  label: string,
): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), `fatiao-rt-${label}-`))
  try {
    const buf = await write(model)
    if (!Buffer.isBuffer(buf)) throw new Error(`${label} writer did not return a Buffer`)
    const p = join(dir, `roundtrip.${ext}`)
    writeFileSync(p, buf)
    const rt = await parse(p)
    if (rt === null) throw new Error(`${label} parser returned null for its own writer output`)
    return rt
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

export function roundTripDoc(model: DocModel): Promise<DocModel> {
  return roundTrip(docToDocx, parseDoc, model, 'docx', 'doc')
}
export function roundTripSheet(model: SheetModel): Promise<SheetModel> {
  return roundTrip(sheetToXlsx, parseSheet, model, 'xlsx', 'sheet')
}
export function roundTripDeck(model: DeckModel): Promise<DeckModel> {
  return roundTrip(deckToPptx, parseDeck, model, 'pptx', 'deck')
}

// ── deep equality (key-order independent) ─────────────────────────────────────

function deepEq(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true
  if (typeof a !== typeof b) return false
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return a === b
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false
    for (let i = 0; i < a.length; i++) if (!deepEq(a[i], b[i])) return false
    return true
  }
  const ka = Object.keys(a as object)
  const kb = Object.keys(b as object)
  if (ka.length !== kb.length) return false
  for (const k of ka) {
    if (!(k in (b as object))) return false
    if (!deepEq((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k])) return false
  }
  return true
}

// ── doc diff ───────────────────────────────────────────────────────────────────

type DocRunProp = 'bold' | 'italic' | 'underline' | 'color' | 'size' | 'fontFamily'

// Compared in this order so report lines stay stable; `bool` props are normalized with !! (undefined === false).
const DOC_RUN_PROPS: ReadonlyArray<{ key: DocRunProp; bool: boolean }> = [
  { key: 'bold', bool: true },
  { key: 'italic', bool: true },
  { key: 'underline', bool: true },
  { key: 'color', bool: false },
  { key: 'size', bool: false },
  { key: 'fontFamily', bool: false },
]

function diffRuns(a: DocRun[], b: DocRun[], path: string, issues: RoundTripIssue[], styleDefaults?: DocStyleRunDefaults): void {
  if (a.length !== b.length) {
    issues.push({ format: 'doc', path: `${path}.length`, expected: a.length, actual: b.length })
    return
  }
  for (let i = 0; i < a.length; i++) {
    const x = a[i]
    const y = b[i]
    if (x.text !== y.text) issues.push({ format: 'doc', path: `${path}[${i}].text`, expected: x.text, actual: y.text })
    for (const spec of DOC_RUN_PROPS) {
      const raw = x[spec.key]
      const expected = spec.bool ? !!raw : (raw ?? null)
      const actual = spec.bool ? !!y[spec.key] : (y[spec.key] ?? null)
      if (deepEq(expected, actual)) continue
      // The SOURCE model left this property unset and the imported run carries exactly the paragraph style's
      // value for it → the writer expressed it via the style, the parser materialized it onto the run.
      // Visually identical, representationally different: CEILING. Anything else (including an explicitly
      // falsy source value that came back truthy) changed content/appearance and stays a FINDING.
      const styleDefault = styleDefaults?.[spec.key]
      if (raw == null && styleDefault != null && deepEq(actual, spec.bool ? !!styleDefault : styleDefault)) {
        issues.push({ format: 'doc', path: `${path}[${i}].${spec.key}`, expected, actual, ceilingRef: DOC_HEADING_STYLE_CEILING })
        continue
      }
      issues.push({ format: 'doc', path: `${path}[${i}].${spec.key}`, expected, actual })
    }
    // F4: link is content-level. parseDoc.ts never emits it (extractRuns descends only into direct w:r
    // children, so w:hyperlink-wrapped runs are dropped) — that is a FINDING when a source run carries a
    // link, never a ceiling (docx-importer gap reported as BLOCKER; writer side is pinned by
    // docxOoxml.selfcheck 9 via convertDocxToMarkdown).
    const linkA = x.link ?? null
    const linkB = y.link ?? null
    if (linkA !== linkB) issues.push({ format: 'doc', path: `${path}[${i}].link`, expected: linkA, actual: linkB })
  }
}

function diffDocBlock(a: DocBlock, b: DocBlock, path: string, issues: RoundTripIssue[]): void {
  if (a.kind !== b.kind) {
    issues.push({ format: 'doc', path: `${path}.kind`, expected: a.kind, actual: b.kind })
    return
  }
  switch (a.kind) {
    case 'paragraph':
      diffRuns(a.runs, (b as Extract<DocBlock, { kind: 'paragraph' }>).runs, `${path}.runs`, issues)
      return
    case 'heading': {
      const bb = b as Extract<DocBlock, { kind: 'heading' }>
      if (a.level !== bb.level) issues.push({ format: 'doc', path: `${path}.level`, expected: a.level, actual: bb.level })
      // Heading runs get the writer's baked Heading{level} style rPr so style-materialized properties are
      // recognized as the representation-level ceiling above instead of being miscounted as losses.
      diffRuns(a.runs, bb.runs, `${path}.runs`, issues, DOCX_HEADING_STYLE_DEFAULTS[a.level])
      return
    }
    case 'listItem': {
      const bb = b as Extract<DocBlock, { kind: 'listItem' }>
      diffRuns(a.runs, bb.runs, `${path}.runs`, issues)
      // ordered/level are documented ceilings for the parseDoc re-import — see DOC_LIST_CEILING above.
      if (a.ordered !== bb.ordered) {
        issues.push({ format: 'doc', path: `${path}.ordered`, expected: a.ordered, actual: bb.ordered, ceilingRef: DOC_LIST_CEILING })
      }
      if (a.level !== bb.level) {
        issues.push({ format: 'doc', path: `${path}.level`, expected: a.level, actual: bb.level, ceilingRef: DOC_LIST_CEILING })
      }
      return
    }
    case 'table': {
      const bb = b as Extract<DocBlock, { kind: 'table' }>
      if (a.rows.length !== bb.rows.length) {
        issues.push({ format: 'doc', path: `${path}.rows.length`, expected: a.rows.length, actual: bb.rows.length })
        return
      }
      for (let ri = 0; ri < a.rows.length; ri++) {
        const ra = a.rows[ri]
        const rb = bb.rows[ri]
        if (ra.length !== rb.length) {
          issues.push({ format: 'doc', path: `${path}.rows[${ri}].length`, expected: ra.length, actual: rb.length })
          continue
        }
        for (let ci = 0; ci < ra.length; ci++) {
          const ca = ra[ci]
          const cb = rb[ci]
          // a cell that carries a nested table is compared structurally, not as text
          const ba = ca?.blocks ?? []
          const bb2 = cb?.blocks ?? []
          if (ba.length !== bb2.length) {
            issues.push({ format: 'doc', path: `${path}.rows[${ri}][${ci}].blocks.length`, expected: ba.length, actual: bb2.length })
          } else {
            for (let bi = 0; bi < ba.length; bi++) diffDocBlock(ba[bi], bb2[bi], `${path}.rows[${ri}][${ci}].blocks[${bi}]`, issues)
          }
          diffRuns(ca?.runs ?? [], cb?.runs ?? [], `${path}.rows[${ri}][${ci}]`, issues)
        }
      }
      return
    }
  }
}

export function diffDoc(orig: DocModel, rt: DocModel): RoundTripIssue[] {
  const issues: RoundTripIssue[] = []
  const o = orig.blocks ?? []
  const r = rt.blocks ?? []
  if (o.length !== r.length) {
    issues.push({ format: 'doc', path: 'blocks.length', expected: o.length, actual: r.length })
    return issues
  }
  for (let i = 0; i < o.length; i++) diffDocBlock(o[i], r[i], `blocks[${i}]`, issues)
  return issues
}

// ── explicit run property vs style-derived property (Job 2 regression guard) ───

export type DocxOverrideProbe = {
  /** Heading1's resolved run defaults as read from the writer's own word/styles.xml. */
  heading1StyleRuns: DocStyleRunDefaults
  /** Runs of the Heading1 paragraph in document order: [inherited, explicitBoldOff, explicitSize, both]. */
  runs: DocRun[]
}

// Builds a docx with the REAL writer (so word/styles.xml is the shipped Heading1 = <w:b/> + <w:sz w:val="28"/>)
// and swaps only word/document.xml for a Heading1 paragraph whose runs carry explicit overrides:
//   [0] no run rPr            → inherits style bold + 14 pt (proves the style actually applies)
//   [1] <w:b w:val="0"/>     → must NOT be bold (explicit off beats the style)
//   [2] <w:sz w:val="40"/>   → must be 20 pt  (explicit size beats the style)
//   [3] both of the above     → must NOT be bold and be 20 pt
// In Word explicit run properties win over the paragraph style; this pins that our parser agrees.
export async function probeDocxRunOverride(): Promise<DocxOverrideProbe> {
  const { default: JSZip } = await import('jszip')
  const base = await docToDocx({
    version: 1,
    blocks: [{ kind: 'heading', level: 1, runs: [{ text: '占位标题' }] }],
  })
  const zip = await (JSZip as unknown as { loadAsync(b: Buffer): Promise<import('jszip')> }).loadAsync(base)
  const stylesFile = zip.file('word/styles.xml')
  const stylesXml = stylesFile ? await stylesFile.async('string') : ''
  const heading1StyleRuns: DocStyleRunDefaults = stylesXml ? resolveStyleRuns(parseDocStyles(stylesXml), 'Heading1') : {}
  const documentXml =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>' +
    '<w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr>' +
    '<w:r><w:rPr/><w:t>继承样式</w:t></w:r>' +
    '<w:r><w:rPr><w:b w:val="0"/></w:rPr><w:t>显式关闭加粗</w:t></w:r>' +
    '<w:r><w:rPr><w:sz w:val="40"/><w:szCs w:val="40"/></w:rPr><w:t>显式字号</w:t></w:r>' +
    '<w:r><w:rPr><w:b w:val="0"/><w:sz w:val="40"/><w:szCs w:val="40"/></w:rPr><w:t>两者都覆盖</w:t></w:r>' +
    '</w:p><w:sectPr><w:pgSz w:w="11906" w:h="16838"/></w:sectPr></w:body></w:document>'
  zip.file('word/document.xml', documentXml)
  const buf = await zip.generateAsync({ type: 'nodebuffer' })
  const dir = mkdtempSync(join(tmpdir(), 'fatiao-rt-doc-override-'))
  try {
    const p = join(dir, 'override.docx')
    writeFileSync(p, buf)
    const parsed = await parseDoc(p)
    if (parsed === null) throw new Error('parseDoc returned null for the explicit-override fixture')
    const block = parsed.blocks[0]
    if (!block || block.kind !== 'heading') throw new Error('explicit-override fixture did not re-import as a heading')
    return { heading1StyleRuns, runs: block.runs }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

// ── sheet diff ────────────────────────────────────────────────────────────────

function cellValueEqual(a: CellValue, b: CellValue): boolean {
  if (a.t !== b.t) return false
  if (a.t === 'e') return true
  return (a as { v: unknown }).v === (b as { v: unknown }).v
}

function diffSheetStyle(a: SheetCellStyle | undefined, b: SheetCellStyle | undefined, path: string, issues: RoundTripIssue[]): void {
  const sa: SheetCellStyle = a ?? {}
  const sb: SheetCellStyle = b ?? {}
  // Only the RESOLVED semantic fields are compared; the raw index tuple (xf/numFmtId/fontId/fillId/borderId)
  // is writer-allocated and may legitimately differ while the resolved style is identical.
  if ((sa.numFmt ?? null) !== (sb.numFmt ?? null)) issues.push({ format: 'sheet', path: `${path}.numFmt`, expected: sa.numFmt ?? null, actual: sb.numFmt ?? null })
  if (!deepEq(sa.font ?? null, sb.font ?? null)) issues.push({ format: 'sheet', path: `${path}.font`, expected: sa.font ?? null, actual: sb.font ?? null })
  if (!deepEq(sa.fill ?? null, sb.fill ?? null)) issues.push({ format: 'sheet', path: `${path}.fill`, expected: sa.fill ?? null, actual: sb.fill ?? null })
  if (!deepEq(sa.border ?? null, sb.border ?? null)) issues.push({ format: 'sheet', path: `${path}.border`, expected: sa.border ?? null, actual: sb.border ?? null })
  if (!deepEq(sa.alignment ?? null, sb.alignment ?? null)) issues.push({ format: 'sheet', path: `${path}.alignment`, expected: sa.alignment ?? null, actual: sb.alignment ?? null })
}

function diffSheetCell(a: SheetCell, b: SheetCell, path: string, issues: RoundTripIssue[]): void {
  const fa = typeof a.formula === 'string' && a.formula !== '' ? a.formula : undefined
  const fb = typeof b.formula === 'string' && b.formula !== '' ? b.formula : undefined
  if ((fa ?? null) !== (fb ?? null)) issues.push({ format: 'sheet', path: `${path}.formula`, expected: fa ?? null, actual: fb ?? null })

  const hasFormula = fa !== undefined
  if (!hasFormula) {
    if (!cellValueEqual(a.value, b.value)) issues.push({ format: 'sheet', path: `${path}.value`, expected: a.value, actual: b.value })
  } else if (!cellValueEqual(a.value, b.value)) {
    issues.push({ format: 'sheet', path: `${path}.value`, expected: a.value, actual: b.value, ceilingRef: SHEET_FORMULA_VALUE_CEILING })
  }
  diffSheetStyle(a.style, b.style, `${path}.style`, issues)
}

function mergeKey(m: SheetMerge): string {
  return `${m.r1},${m.c1},${m.r2},${m.c2}`
}

function diffMerges(a: SheetMerge[] | undefined, b: SheetMerge[] | undefined, path: string, issues: RoundTripIssue[]): void {
  const ka = (a ?? []).map(mergeKey).sort()
  const kb = (b ?? []).map(mergeKey).sort()
  if (JSON.stringify(ka) !== JSON.stringify(kb)) issues.push({ format: 'sheet', path, expected: ka, actual: kb })
}

function diffSparseRecord(a: Record<number, number> | undefined, b: Record<number, number> | undefined, path: string, issues: RoundTripIssue[]): void {
  const aa: Record<number, number> = a ?? {}
  const bb: Record<number, number> = b ?? {}
  const ka = Object.keys(aa).sort()
  const kb = Object.keys(bb).sort()
  if (JSON.stringify(ka) !== JSON.stringify(kb)) {
    issues.push({ format: 'sheet', path, expected: ka, actual: kb })
    return
  }
  for (const k of ka) {
    const key = Number(k)
    if (aa[key] !== bb[key]) issues.push({ format: 'sheet', path: `${path}[${k}]`, expected: aa[key], actual: bb[key] })
  }
}

function diffSheetTab(a: SheetTab, b: SheetTab, path: string, issues: RoundTripIssue[]): void {
  if (a.name !== b.name) issues.push({ format: 'sheet', path: `${path}.name`, expected: a.name, actual: b.name })
  const am = new Map(a.cells.map((c) => [c.ref, c]))
  const bm = new Map(b.cells.map((c) => [c.ref, c]))
  for (const [ref, ca] of am) {
    const cb = bm.get(ref)
    if (!cb) {
      issues.push({ format: 'sheet', path: `${path}.cells[${ref}]`, expected: ca.value, actual: undefined })
      continue
    }
    diffSheetCell(ca, cb, `${path}.cells[${ref}]`, issues)
  }
  for (const ref of bm.keys()) {
    if (!am.has(ref)) issues.push({ format: 'sheet', path: `${path}.cells[${ref}]`, expected: undefined, actual: (bm.get(ref) as SheetCell).value })
  }
  diffMerges(a.merges, b.merges, `${path}.merges`, issues)
  if (a.maxRow !== b.maxRow) issues.push({ format: 'sheet', path: `${path}.maxRow`, expected: a.maxRow, actual: b.maxRow })
  if (a.maxCol !== b.maxCol) issues.push({ format: 'sheet', path: `${path}.maxCol`, expected: a.maxCol, actual: b.maxCol })
  diffSparseRecord(a.colWidths, b.colWidths, `${path}.colWidths`, issues)
  diffSparseRecord(a.rowHeights, b.rowHeights, `${path}.rowHeights`, issues)
}

export function diffSheet(orig: SheetModel, rt: SheetModel): RoundTripIssue[] {
  const issues: RoundTripIssue[] = []
  if (orig.sheets.length !== rt.sheets.length) {
    issues.push({ format: 'sheet', path: 'sheets.length', expected: orig.sheets.length, actual: rt.sheets.length })
    return issues
  }
  for (let i = 0; i < orig.sheets.length; i++) diffSheetTab(orig.sheets[i], rt.sheets[i], `sheets[${i}]`, issues)
  return issues
}

// ── deck diff ────────────────────────────────────────────────────────────────

function diffDeckRuns(a: DeckRun[], b: DeckRun[], path: string, issues: RoundTripIssue[]): void {
  if (a.length !== b.length) {
    issues.push({ format: 'deck', path: `${path}.length`, expected: a.length, actual: b.length })
    return
  }
  for (let i = 0; i < a.length; i++) {
    const x = a[i]
    const y = b[i]
    if (x.text !== y.text) issues.push({ format: 'deck', path: `${path}[${i}].text`, expected: x.text, actual: y.text })
    if (!!x.bold !== !!y.bold) issues.push({ format: 'deck', path: `${path}[${i}].bold`, expected: !!x.bold, actual: !!y.bold })
    if (!!x.italic !== !!y.italic) issues.push({ format: 'deck', path: `${path}[${i}].italic`, expected: !!x.italic, actual: !!y.italic })
    if (!!x.underline !== !!y.underline) issues.push({ format: 'deck', path: `${path}[${i}].underline`, expected: !!x.underline, actual: !!y.underline })
    if ((x.color ?? null) !== (y.color ?? null)) issues.push({ format: 'deck', path: `${path}[${i}].color`, expected: x.color ?? null, actual: y.color ?? null })
    if ((x.size ?? null) !== (y.size ?? null)) issues.push({ format: 'deck', path: `${path}[${i}].size`, expected: x.size ?? null, actual: y.size ?? null })
  }
}

function diffDeckParas(a: DeckPara[] | undefined, b: DeckPara[] | undefined, path: string, issues: RoundTripIssue[]): void {
  const aa = a ?? []
  const bb = b ?? []
  if (aa.length !== bb.length) {
    issues.push({ format: 'deck', path: `${path}.length`, expected: aa.length, actual: bb.length })
    return
  }
  for (let i = 0; i < aa.length; i++) {
    const x = aa[i]
    const y = bb[i]
    if ((x.level ?? null) !== (y.level ?? null)) issues.push({ format: 'deck', path: `${path}[${i}].level`, expected: x.level ?? null, actual: y.level ?? null })
    if ((x.bullet ?? null) !== (y.bullet ?? null)) issues.push({ format: 'deck', path: `${path}[${i}].bullet`, expected: x.bullet ?? null, actual: y.bullet ?? null })
    if ((x.align ?? null) !== (y.align ?? null)) issues.push({ format: 'deck', path: `${path}[${i}].align`, expected: x.align ?? null, actual: y.align ?? null })
    diffDeckRuns(x.runs, y.runs, `${path}[${i}].runs`, issues)
  }
}

function diffDeckFill(a: DeckFill | undefined, b: DeckFill | undefined, path: string, issues: RoundTripIssue[]): void {
  if (a == null && b == null) return
  if (a == null || b == null) {
    issues.push({ format: 'deck', path, expected: a ?? null, actual: b ?? null })
    return
  }
  if (a.kind !== b.kind) {
    issues.push({ format: 'deck', path: `${path}.kind`, expected: a.kind, actual: b.kind })
    return
  }
  if ((a.color ?? null) !== (b.color ?? null)) issues.push({ format: 'deck', path: `${path}.color`, expected: a.color ?? null, actual: b.color ?? null })
  if ((a.color2 ?? null) !== (b.color2 ?? null)) issues.push({ format: 'deck', path: `${path}.color2`, expected: a.color2 ?? null, actual: b.color2 ?? null })
  if ((a.angle ?? null) !== (b.angle ?? null)) issues.push({ format: 'deck', path: `${path}.angle`, expected: a.angle ?? null, actual: b.angle ?? null })
  // ponytail: DeckFill.alpha/picture mediaRef are NOT round-tripped (deckToPptx emits no alpha and no
  // blipFill for picture fills without a resolvable media sidecar), so they are intentionally not compared
  // here. Upgrade when alpha or picture-fill round-tripping is claimed.
}

function diffDeckBlock(a: DeckBlock, b: DeckBlock, path: string, issues: RoundTripIssue[]): void {
  if ((a.kind ?? 'text') !== (b.kind ?? 'text')) issues.push({ format: 'deck', path: `${path}.kind`, expected: a.kind ?? 'text', actual: b.kind ?? 'text' })
  // geometry: integer percent values round-trip exactly through EMU (verified).
  if (a.x !== b.x) issues.push({ format: 'deck', path: `${path}.x`, expected: a.x, actual: b.x })
  if (a.y !== b.y) issues.push({ format: 'deck', path: `${path}.y`, expected: a.y, actual: b.y })
  if (a.w !== b.w) issues.push({ format: 'deck', path: `${path}.w`, expected: a.w, actual: b.w })
  if (a.h !== b.h) issues.push({ format: 'deck', path: `${path}.h`, expected: a.h, actual: b.h })
  diffDeckParas(a.paras, b.paras, `${path}.paras`, issues)
  diffDeckFill(a.fill, b.fill, `${path}.fill`, issues)
  if (!deepEq(a.line ?? null, b.line ?? null)) issues.push({ format: 'deck', path: `${path}.line`, expected: a.line ?? null, actual: b.line ?? null })
  // geom: only asserted when the fixture sets it. The writer always emits a prstGeom (default 'rect'), so
  // an unset geom normalizes to 'rect' on re-import — that is an addition, not a loss, and is not flagged.
  if (a.geom != null && a.geom !== b.geom) issues.push({ format: 'deck', path: `${path}.geom`, expected: a.geom, actual: b.geom })
  if (!!a.hasEffects !== !!b.hasEffects) issues.push({ format: 'deck', path: `${path}.hasEffects`, expected: !!a.hasEffects, actual: !!b.hasEffects, ceilingRef: DECK_EFFECTS_CEILING })
  if (!deepEq(a.unsupportedEffects ?? null, b.unsupportedEffects ?? null)) issues.push({ format: 'deck', path: `${path}.unsupportedEffects`, expected: a.unsupportedEffects ?? null, actual: b.unsupportedEffects ?? null, ceilingRef: DECK_EFFECTS_CEILING })
}

function diffDeckSlide(a: DeckSlide, b: DeckSlide, path: string, issues: RoundTripIssue[]): void {
  if (a.bg !== b.bg) issues.push({ format: 'deck', path: `${path}.bg`, expected: a.bg, actual: b.bg })
  // fg is derived (pickFg(bg)) and never stored on write — intentionally not compared.
  if ((a.bgMediaRef ?? null) !== (b.bgMediaRef ?? null)) {
    issues.push({ format: 'deck', path: `${path}.bgMediaRef`, expected: a.bgMediaRef ?? null, actual: b.bgMediaRef ?? null, ceilingRef: DECK_BGMEDIA_CEILING })
  }
  if (a.blocks.length !== b.blocks.length) {
    issues.push({ format: 'deck', path: `${path}.blocks.length`, expected: a.blocks.length, actual: b.blocks.length })
    return
  }
  for (let i = 0; i < a.blocks.length; i++) diffDeckBlock(a.blocks[i], b.blocks[i], `${path}.blocks[${i}]`, issues)
}

export function diffDeck(orig: DeckModel, rt: DeckModel): RoundTripIssue[] {
  const issues: RoundTripIssue[] = []
  if (orig.width !== rt.width) issues.push({ format: 'deck', path: 'width', expected: orig.width, actual: rt.width })
  if (orig.height !== rt.height) issues.push({ format: 'deck', path: 'height', expected: orig.height, actual: rt.height })
  if (orig.slides.length !== rt.slides.length) {
    issues.push({ format: 'deck', path: 'slides.length', expected: orig.slides.length, actual: rt.slides.length })
    return issues
  }
  for (let i = 0; i < orig.slides.length; i++) diffDeckSlide(orig.slides[i], rt.slides[i], `slides[${i}]`, issues)
  return issues
}
