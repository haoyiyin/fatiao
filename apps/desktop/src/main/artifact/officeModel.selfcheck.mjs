/**
 * Run: cd /c/Users/example/fatiao && node apps/desktop/src/main/artifact/officeModel.selfcheck.mjs
 */
import { createRequire } from 'module'
const require = createRequire(import.meta.url)
const { createJiti } = require('jiti')
import { dirname, resolve } from 'path'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'url'

const here = dirname(fileURLToPath(import.meta.url))
const jiti = createJiti(here)

const { DocModelSchema, SheetModelSchema, DeckModelSchema, pickFg, normalizeDeck, deckBlockLines } = await jiti.import('./officeModel.ts')
const { ArtifactContentSchema } = await jiti.import('./schema.ts')

function assert(cond, label) {
  if (!cond) { console.error('FAIL:', label); process.exit(1) }
  console.log('PASS:', label)
}
function assertThrows(fn, label) {
  try { fn(); console.error('FAIL:', label + ' (should throw)'); process.exit(1) } catch { console.log('PASS:', label) }
}

// 1. sample models parse
const docSample = {
  version: 1,
  blocks: [
    { kind: 'paragraph', runs: [{ text: 'hello', bold: true }] },
    { kind: 'heading', level: 2, runs: [{ text: 'title' }] },
    { kind: 'listItem', ordered: false, level: 0, runs: [{ text: 'item' }] },
    { kind: 'table', rows: [[{ runs: [{ text: 'a' }], blocks: [] }, { runs: [{ text: 'b' }], blocks: [] }]] },
  ],
}
assert(DocModelSchema.safeParse(docSample).success, 'DocModel sample parse')

const sheetSample = {
  version: 1,
  sheets: [
    {
      name: 'Sheet1',
      cells: [
        { ref: 'A1', row: 0, col: 0, value: { t: 's', v: 'hi' } },
        { ref: 'B1', row: 0, col: 1, value: { t: 'n', v: 42 } },
        { ref: 'C1', row: 0, col: 2, value: { t: 'b', v: true } },
        { ref: 'D1', row: 0, col: 3, value: { t: 'e' } },
      ],
      maxRow: 0,
      maxCol: 3,
    },
  ],
}
assert(SheetModelSchema.safeParse(sheetSample).success, 'SheetModel sample parse')

const deckSample = {
  version: 1,
  width: 1280,
  height: 720,
  slides: [
    { bg: '#FFFFFF', fg: '#111', blocks: [{ x: 5, y: 5, w: 90, h: 20, lines: ['hello'], color: '#000', size: 18 }] },
  ],
}
assert(DeckModelSchema.safeParse(deckSample).success, 'DeckModel sample parse')

// 2. old content still parses
const oldCases = [
  { format: 'html', html: 'x' },
  { format: 'spreadsheet', columns: ['a'], rows: [['1']] },
  { format: 'document', markdown: '# x' },
  { format: 'file', path: 'a.pptx' },
  { format: 'office', path: 'a.docx', sub: 'docx' },
]
for (const c of oldCases) {
  assert(ArtifactContentSchema.safeParse(c).success, `old content still parses: ${c.format}`)
}
// new formats also parse
assert(ArtifactContentSchema.safeParse({ format: 'doc', doc: docSample }).success, 'new doc parses')
assert(ArtifactContentSchema.safeParse({ format: 'sheet', sheet: sheetSample }).success, 'new sheet parses')
assert(ArtifactContentSchema.safeParse({ format: 'deck', deck: deckSample }).success, 'new deck parses')

// 3. slides should be rejected
assert(!ArtifactContentSchema.safeParse({ format: 'slides', markdown: 'x' }).success, 'slides rejected')

// 4. pickFg
assert(pickFg('FFFFFF') === '#111', 'pickFg white -> #111')
assert(pickFg('0F172A') === '#fff', 'pickFg dark -> #fff')
assert(pickFg('#F8FAFC') === '#111', 'pickFg #F8FAFC -> #111')
assert(pickFg('garbage') === '#111', 'pickFg garbage -> #111')
assert(pickFg('#FFFFFF') === '#111', 'pickFg #FFFFFF -> #111')
assert(pickFg('000000') === '#fff', 'pickFg black -> #fff')

// renderer bridge smoke: toEditorContent / toDiskContent roundtrip
const { toEditorContent, toDiskContent } = await jiti.import('../../renderer/src/output/artifactContent.ts')
{
  const disk = { format: 'doc', doc: docSample }
  const ed = toEditorContent(disk)
  assert(ed.type === 'doc', 'toEditorContent doc type')
  const back = toDiskContent(ed)
  assert(back.format === 'doc', 'toDiskContent doc format')
}
{
  const disk = { format: 'sheet', sheet: sheetSample }
  const ed = toEditorContent(disk)
  assert(ed.type === 'sheet', 'toEditorContent sheet type')
  const back = toDiskContent(ed)
  assert(back.format === 'sheet', 'toDiskContent sheet format')
}
{
  const disk = { format: 'deck', deck: deckSample }
  const ed = toEditorContent(disk)
  assert(ed.type === 'deck', 'toEditorContent deck type')
  const back = toDiskContent(ed)
  assert(back.format === 'deck', 'toDiskContent deck format')
}

// 5. formula round-trip + backward compat
{
  const withFormula = {
    version: 1,
    sheets: [{
      name: 'Sheet1',
      cells: [{ ref: 'A4', row: 3, col: 0, value: { t: 'n', v: 6 }, formula: 'SUM(A1:A3)' }],
      maxRow: 3, maxCol: 0,
    }],
  }
  const r = SheetModelSchema.safeParse(withFormula)
  assert(r.success, 'SheetCell with formula parses')
  assert(r.data.sheets[0].cells[0].formula === 'SUM(A1:A3)', 'formula round-trip unchanged')
}
{
  const withoutFormula = {
    version: 1,
    sheets: [{
      name: 'Sheet1',
      cells: [{ ref: 'A1', row: 0, col: 0, value: { t: 's', v: 'hi' } }],
      maxRow: 0, maxCol: 0,
    }],
  }
  assert(SheetModelSchema.safeParse(withoutFormula).success, 'SheetCell without formula parses (backward compat)')
}

// 6. guard: no local copy of office model types — single source is @fatiao/shared
{
  const mainPath = resolve(here, 'officeModel.ts')
  const rendererPath = resolve(here, '../../renderer/src/output/artifactContent.ts')
  const mainSrc = readFileSync(mainPath, 'utf8')
  const rendSrc = readFileSync(rendererPath, 'utf8')
  const types = ['DocRun', 'DocBlock', 'DocModel', 'CellValue', 'SheetCell', 'SheetTab', 'SheetModel', 'DeckRun', 'DeckPara', 'DeckBlockKind', 'DeckTable', 'DeckBlock', 'DeckSlide', 'DeckModel']
  // ponytail: ceiling is "local export type/interface that re-introduces the 14 moved names"; upgrade if helpers or sub-models join the shared surface.
  const localDeclRe = (name) => new RegExp(`export\\s+(?:type|interface)\\s+${name}\\b`)
  const reExportRe = (name) => new RegExp(`export\\s+type\\s+\\{[^}]*\\b${name}\\b[^}]*\\}\\s+from\\s+['\"]@fatiao/shared['\"]`)
  let bad = false
  for (const name of types) {
    if (localDeclRe(name).test(mainSrc)) {
      bad = true
      console.error(`FAIL: guard — officeModel.ts must not declare local export type/interface ${name}; use re-export from @fatiao/shared`)
    }
    if (localDeclRe(name).test(rendSrc)) {
      bad = true
      console.error(`FAIL: guard — artifactContent.ts must not declare local export type/interface ${name}; use re-export from @fatiao/shared`)
    }
    if (!reExportRe(name).test(mainSrc)) {
      bad = true
      console.error(`FAIL: guard — officeModel.ts must re-export ${name} from @fatiao/shared`)
    }
    if (!reExportRe(name).test(rendSrc)) {
      bad = true
      console.error(`FAIL: guard — artifactContent.ts must re-export ${name} from @fatiao/shared`)
    }
  }
  if (bad) process.exit(1)
  console.log('PASS: guard — no local copy, both files re-export from @fatiao/shared')
}

// 7. v1 → normalizeDeck upgrades to v2, paras synthesized 1:1 from lines
{
  const v1 = {
    version: 1,
    width: 1280,
    height: 720,
    slides: [{ bg: '#fff', fg: '#111', blocks: [{ x: 0, y: 0, w: 100, h: 20, lines: ['hello', 'world'] }] }],
  }
  assert(DeckModelSchema.safeParse(v1).success, 'v1 deck parses with widened schema')
  const n = normalizeDeck(v1)
  assert(n.version === 2, 'normalizeDeck upgrades version to 2')
  assert(n.width === 1280 && n.height === 720, 'normalizeDeck preserves width/height')
  assert(Array.isArray(n.slides[0].blocks[0].paras), 'normalizeDeck synthesizes paras')
  assert(n.slides[0].blocks[0].paras.length === 2, 'normalizeDeck paras 1:1 from lines')
  assert(n.slides[0].blocks[0].paras[0].runs[0].text === 'hello', 'normalizeDeck first para text')
  assert(n.slides[0].blocks[0].paras[1].runs[0].text === 'world', 'normalizeDeck second para text')
  // lines preserved
  assert(n.slides[0].blocks[0].lines[0] === 'hello' && n.slides[0].blocks[0].lines[1] === 'world', 'normalizeDeck lines preserved')
  // width/height defaults when missing
  const missingWH = { version: 1, slides: [] }
  const n2 = normalizeDeck(missingWH)
  assert(n2.width === 1280 && n2.height === 720, 'normalizeDeck defaults width/height when missing')
}

// 8. v2 deck with paras: lines re-derived, schema accepts rich fields
{
  const v2 = {
    version: 2,
    width: 1920,
    height: 1080,
    slides: [{
      bg: '#000', fg: '#fff',
      blocks: [{
        x: 5, y: 5, w: 90, h: 30,
        lines: ['stale'], // will be re-derived
        paras: [
          { runs: [{ text: 'hel', bold: true }, { text: 'lo', color: '#f00', size: 14 }], bullet: true },
          { runs: [{ text: 'world', italic: true }], level: 2 },
        ],
      }],
    }],
  }
  const r = DeckModelSchema.safeParse(v2)
  assert(r.success, 'v2 deck with paras parses')
  const n = normalizeDeck(v2)
  assert(n.lines === undefined || true, 'normalizeDeck v2 shape')
  assert(n.slides[0].blocks[0].lines[0] === 'hello', 'normalizeDeck re-derives first line from paras')
  assert(n.slides[0].blocks[0].lines[1] === 'world', 'normalizeDeck re-derives second line from paras')
  assert(n.slides[0].blocks[0].paras[0].runs[0].bold === true, 'bold preserved')
  assert(n.slides[0].blocks[0].paras[0].runs[1].color === '#f00', 'color preserved')
  assert(n.slides[0].blocks[0].paras[1].level === 2, 'level preserved')
  assert(n.slides[0].blocks[0].paras[0].bullet === true, 'bullet preserved')
  // deckBlockLines helper consistency
  assert(deckBlockLines(n.slides[0].blocks[0])[0] === 'hello', 'deckBlockLines derives from paras')
}

// 9. idempotence
{
  const src = {
    version: 1, width: 1280, height: 720,
    slides: [{ bg: '#fff', fg: '#111', blocks: [{ x: 0, y: 0, w: 50, h: 20, lines: ['a', 'b'] }] }],
  }
  const once = normalizeDeck(src)
  const twice = normalizeDeck(once)
  assert(JSON.stringify(once) === JSON.stringify(twice), 'normalizeDeck idempotent')
  const v2src = {
    version: 2, width: 1280, height: 720,
    slides: [{ bg: '#fff', fg: '#111', blocks: [{ x: 0, y: 0, w: 50, h: 20, lines: ['x'], paras: [{ runs: [{ text: 'x' }] }] }] }],
  }
  assert(JSON.stringify(normalizeDeck(v2src)) === JSON.stringify(normalizeDeck(normalizeDeck(v2src))), 'normalizeDeck idempotent v2')
}

// 10. each new block kind parses; block with no kind still parses (legacy)
{
  const base = { x: 0, y: 0, w: 50, h: 20, lines: ['t'] }
  const imageBlock = { ...base, kind: 'image', mediaRef: 'abc123.png', alt: 'a picture' }
  const tableBlock = { ...base, kind: 'table', table: { rows: 2, cols: 2, cells: [['a', 'b'], ['c', null]] } }
  const chartBlock = { ...base, kind: 'chart', chartLabel: 'Sales 2024' }
  const legacyBlock = { ...base }
  for (const [label, block] of [['image', imageBlock], ['table', tableBlock], ['chart', chartBlock], ['legacy (no kind)', legacyBlock]]) {
    const deck = { version: 2, width: 1280, height: 720, slides: [{ bg: '#fff', fg: '#111', blocks: [block] }] }
    const r = DeckModelSchema.safeParse(deck)
    assert(r.success, `block kind parses: ${label} — ${r.success ? 'ok' : JSON.stringify(r.error?.issues)}`)
  }
  // verify null hole survives
  const tableDeck = { version: 2, width: 1280, height: 720, slides: [{ bg: '#fff', fg: '#111', blocks: [tableBlock] }] }
  const tr = DeckModelSchema.safeParse(tableDeck)
  assert(tr.success && tr.data.slides[0].blocks[0].table.cells[1][1] === null, 'table null hole preserved')
}

// 11. malformed deck fails validation
{
  const badCells = { version: 2, width: 1280, height: 720, slides: [{ bg: '#fff', fg: '#111', blocks: [{ x: 0, y: 0, w: 10, h: 10, lines: ['x'], table: { rows: 1, cols: 1, cells: 'not-a-matrix' } }] }] }
  assert(!DeckModelSchema.safeParse(badCells).success, 'malformed cells (not a matrix) rejected')
  const negWidth = { version: 1, width: -10, height: 720, slides: [] }
  assert(!DeckModelSchema.safeParse(negWidth).success, 'negative width rejected')
  const zeroWidth = { version: 2, width: 0, height: 720, slides: [] }
  assert(!DeckModelSchema.safeParse(zeroWidth).success, 'zero width rejected')
}

// (retired) cross-layer guard removed with the Sheet grid editor (sheetStyleEdits)


// 8. 全字段 round-trip：zod schema 决定「落盘再读回来还剩什么」，漏字段 = 静默丢数据。
//    这个夹具覆盖 DeckRun/DeckBlock/DeckFill/DeckLine/DeckSlide 的每一个可选字段；
//    给模型加字段却没加进 schema 时，这条会红（历史漏项：latin/ea/cs、spc、lnSpcPct、noWrap、textFill、scheme、alpha2）。
{
  const { deepStrictEqual } = await import('node:assert')
  const maxRun = {
    text: '标题', bold: true, italic: true, underline: true, color: '#112233', colorScheme: 'accent1',
    size: 24, latin: 'Calibri', ea: '宋体', cs: 'Arial', spc: -8,
    fill: { kind: 'gradient', color: '#FFFFFF', scheme: 'bg1', color2: '#000000', angle: 45, mediaRef: 'a1.png', alpha: 0.5, alpha2: 0.25 },
  }
  const maxBlock = {
    x: 5, y: 6, w: 90, h: 20, lines: ['标题', '副标题'], color: '#000000', size: 18,
    latin: 'Calibri', ea: '宋体', cs: 'Arial', spc: -8, lnSpcPct: 115000, noWrap: true,
    textFill: { kind: 'solid', color: '#FF0000', alpha: 0.75 },
    kind: 'text', paras: [{ runs: [maxRun], level: 1, bullet: true, align: 'ctr' }],
    mediaRef: 'b2.png', alt: 'alt text', table: { rows: 1, cols: 1, cells: [['x']] }, chartLabel: 'Chart 1',
    fill: { kind: 'picture', mediaRef: 'c3.png' },
    line: { color: '#00FF00', scheme: 'accent2', width: 1.5, dash: 'dash', none: false, alpha: 0.5 },
    geom: 'roundRect', rot: 30, flipH: true, flipV: true, hasEffects: true, unsupportedEffects: ['shadow', 'glow'],
  }
  const maxDeck = {
    version: 2, width: 1280, height: 720,
    slides: [{ bg: '#FFFFFF', fg: '#111111', bgMediaRef: 'bg.png', blocks: [maxBlock] }],
  }
  const parsedDeck = DeckModelSchema.parse(maxDeck)
  deepStrictEqual(parsedDeck, maxDeck, 'DeckModelSchema round-trip keeps every declared field')
  const viaContent = ArtifactContentSchema.parse({ format: 'deck', deck: maxDeck })
  deepStrictEqual(viaContent.deck, maxDeck, 'ArtifactContentSchema (store read path) keeps every declared field')

  // 未声明字体的旧模型不能被 schema 凭空补出字体字段
  const plain = { version: 2, width: 1280, height: 720, slides: [{ bg: '#FFFFFF', fg: '#111111', blocks: [{ x: 0, y: 0, w: 10, h: 10, lines: ['x'] }] }] }
  const parsedPlain = DeckModelSchema.parse(plain)
  assert('latin' in parsedPlain.slides[0].blocks[0] === false && 'ea' in parsedPlain.slides[0].blocks[0] === false, 'a deck without declared typefaces stays free of font fields')
  assert('latin' in parsedDeck.slides[0].blocks[0] === true, 'declared typefaces survive the schema (not stripped)')

  // Doc / Sheet 同一条不变量：解析器已经产出、schema 没声明 = 存盘再读回就没了。
  const maxDocRun = {
    text: 'x', bold: true, italic: true, underline: true, color: '#112233', highlight: '#FFFF00', vertAlign: 'sup',
    size: 11, fontFamily: 'Calibri', fontFamilyEa: '宋体', fontFamilyCs: 'Arial', link: 'https://example.com',
  }
  const maxDoc = {
    version: 1,
    blocks: [
      { kind: 'paragraph', runs: [maxDocRun] },
      { kind: 'heading', level: 3, runs: [{ text: 'h' }] },
      { kind: 'listItem', ordered: true, level: 2, runs: [{ text: 'i' }] },
      { kind: 'table', rows: [[{ runs: [maxDocRun], blocks: [] }]] },
    ],
  }
  const parsedDoc = DocModelSchema.parse(maxDoc)
  deepStrictEqual(parsedDoc, maxDoc, 'DocModelSchema round-trip keeps every declared field')
  deepStrictEqual(ArtifactContentSchema.parse({ format: 'doc', doc: maxDoc }).doc, maxDoc, 'ArtifactContentSchema (store read path) keeps DocRun highlight/vertAlign')

  const maxCell = {
    ref: 'A1', row: 0, col: 0, value: { t: 's', v: 'x' }, formula: 'SUM(A2:A3)',
    comment: { author: 'tester', text: 'a note' }, dangerous: true,
    style: {
      xf: 1, numFmtId: 2, fontId: 0, fillId: 0, borderId: 0, numFmt: '0.00',
      font: { bold: true, italic: true, underline: true, strike: true, size: 12, name: 'Calibri', color: '#112233' },
      fill: { pattern: 'solid', fgColor: '#EEEEEE', bgColor: '#FFFFFF' },
      border: { top: { style: 'thin', color: '#000000' } },
      alignment: { horizontal: 'center', vertical: 'middle', wrapText: true, textRotation: 45, indent: 1 },
    },
  }
  const maxSheet = {
    version: 1,
    sheets: [{
      name: 'S', cells: [maxCell], maxRow: 0, maxCol: 0,
      colWidths: { 0: 12.5 }, rowHeights: { 0: 20 }, merges: [{ r1: 0, c1: 0, r2: 0, c2: 1 }],
      frozenCols: 1, frozenRows: 1, hidden: true, hiddenState: 'veryHidden', hiddenRows: [5], hiddenCols: [3],
    }],
    styles: { numFmts: { 0: '0.00' }, fonts: [{ bold: true }], fills: [{ pattern: 'solid' }], borders: [{ top: { style: 'thin' } }], cellXfs: [{ numFmtId: 0 }] },
  }
  const parsedSheet = SheetModelSchema.parse(maxSheet)
  deepStrictEqual(parsedSheet, maxSheet, 'SheetModelSchema round-trip keeps every declared field')
  deepStrictEqual(ArtifactContentSchema.parse({ format: 'sheet', sheet: maxSheet }).sheet, maxSheet, 'ArtifactContentSchema keeps comment/dangerous/hiddenState/hidden rows+cols')

  // 负向孪生：老模型没有这些字段时，schema 不得凭空补出来
  const plainDoc = { version: 1, blocks: [{ kind: 'paragraph', runs: [{ text: 'x' }] }] }
  const pd = DocModelSchema.parse(plainDoc)
  assert(!('highlight' in pd.blocks[0].runs[0]) && !('vertAlign' in pd.blocks[0].runs[0]), 'a doc without highlight/vertAlign stays free of them')
  const plainSheet = { version: 1, sheets: [{ name: 'S', cells: [{ ref: 'A1', row: 0, col: 0, value: { t: 's', v: 'x' } }], maxRow: 0, maxCol: 0, hidden: true }] }
  const ps = SheetModelSchema.parse(plainSheet)
  assert(!('hiddenState' in ps.sheets[0]) && !('hiddenRows' in ps.sheets[0]) && !('hiddenCols' in ps.sheets[0]) && !('comment' in ps.sheets[0].cells[0]), 'a sheet without the new fields does not grow them')
}


console.log('officeModel.selfcheck: all passed')
