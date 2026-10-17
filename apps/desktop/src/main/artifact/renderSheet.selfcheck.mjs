/**
 * Run: node apps/desktop/src/main/artifact/renderSheet.selfcheck.mjs
 *       or: cd /c/Users/example/fatiao && node C:/Users/example/fatiao-preview-fix/apps/desktop/src/main/artifact/renderSheet.selfcheck.mjs
 */
import { createRequire } from 'module'
const require = createRequire(import.meta.url)
const { createJiti } = require('jiti')
import { dirname, join } from 'path'
import { fileURLToPath } from 'url'
import { existsSync } from 'fs'

const here = dirname(fileURLToPath(import.meta.url))
// `@fatiao/shared` must load the WORKTREE copy: npm links node_modules/@fatiao/shared
// to a tree outside this worktree, so the runtime import in renderSheet.ts would miss
// F5's formatter. Same redirect as apps/desktop/src/renderer/src/i18n/i18n.selfcheck.mjs.
const sharedIndex =
  [
    join(here, '../../../../../packages/shared/src/index.ts'),
    join(process.cwd(), 'packages/shared/src/index.ts'),
  ].find((p) => existsSync(p)) ?? ''
const jiti = createJiti(here, sharedIndex ? { alias: { '@fatiao/shared': sharedIndex } } : undefined)
const { renderSheet, renderSheetTab } = await jiti.import('./renderSheet.ts')
const { collectDegradations } = await jiti.import('./exportFormats.ts')
const { SHEET_MAX_COLS } = await jiti.import('./officeHtmlSanitize.ts')

let parseSheet = null
try {
  const m = await jiti.import('./parseSheet.ts')
  parseSheet = m.parseSheet
} catch {}

function assert(cond, label) {
  if (!cond) { console.error('FAIL:', label); process.exit(1) }
  console.log('PASS:', label)
}

function countTag(html, tag) {
  const re = new RegExp('<'+tag+'(?:\\s|>|/)', 'gi')
  return (html.match(re) || []).length
}

// 1) 2x3 含中文
{
  const model = {
    version: 1,
    sheets: [{
      name: 'S1',
      maxRow: 2, maxCol: 3,
      cells: [
        { ref: 'A1', row: 0, col: 0, value: { t: 's', v: '姓名' } },
        { ref: 'B1', row: 0, col: 1, value: { t: 's', v: '分数' } },
        { ref: 'C1', row: 0, col: 2, value: { t: 's', v: '备注' } },
        { ref: 'A2', row: 1, col: 0, value: { t: 's', v: '张三' } },
        { ref: 'B2', row: 1, col: 1, value: { t: 'n', v: 90 } },
        { ref: 'C2', row: 1, col: 2, value: { t: 's', v: '优秀' } },
      ]
    }]
  }
  const html = renderSheet(model)
  assert(html.includes('<table'), '1 html contains <table')
  assert(html.includes('<td'), '1 html contains <td')
  const thCount = countTag(html, 'th')
  const tdCount = countTag(html, 'td')
  assert(thCount === 3, `1 th count 3 got ${thCount}`)
  assert(tdCount === 3, `1 td count 3 (body) got ${tdCount}`)
  assert(thCount + tdCount === 6, `1 total cells 6 got ${thCount+tdCount}`)
  assert(html.includes('张三'), '1 contains 张三')
  assert(html.includes('90'), '1 contains 90')
}

// 2) escape
{
  const model = {
    version: 1,
    sheets: [{
      name: 'S1',
      maxRow: 1, maxCol: 2,
      cells: [
        { ref: 'A1', row: 0, col: 0, value: { t: 's', v: '<script>alert(1)</script>' } },
        { ref: 'B1', row: 0, col: 1, value: { t: 's', v: 'a & b "c"' } },
      ]
    }]
  }
  const html = renderSheet(model)
  assert(!html.includes('<script'), '2 no <script')
  assert(html.includes('&lt;script&gt;'), '2 contains &lt;script&gt;')
  assert(html.includes('&amp;'), '2 contains &amp;')
  assert(html.includes('&quot;'), '2 contains &quot;')
}

// 3) 空模型
{
  const r = renderSheet({ version: 1, sheets: [] })
  assert(r === '', '3 empty sheets -> empty string')
  const r2 = renderSheet(null)
  assert(r2 === '', '3 null model -> empty string no throw')
}

// 4) 稀疏单元格 (1,1) and (3,3) -> use count 4x4=16
{
  const model = {
    version: 1,
    sheets: [{
      name: 'S1',
      maxRow: 4, maxCol: 4,
      cells: [
        { ref: 'B2', row: 1, col: 1, value: { t: 's', v: 'mid' } },
        { ref: 'D4', row: 3, col: 3, value: { t: 's', v: 'corner' } },
      ]
    }]
  }
  const html = renderSheet(model)
  const thCount = countTag(html, 'th')
  const tdCount = countTag(html, 'td')
  assert(thCount === 4, `4 th 4 got ${thCount}`)
  assert(tdCount === 16, `4 td 16 got ${tdCount}`)
  assert(html.includes('mid'), '4 contains mid')
  assert(html.includes('corner'), '4 contains corner')
  assert(html.includes('<td data-bp-row="0" data-bp-col="0"></td>'), '4 empty td at 0,0')
}

// 5) 表头判定
{
  const modelA = {
    version: 1,
    sheets: [{
      name: 'S1',
      maxRow: 2, maxCol: 2,
      cells: [
        { ref: 'A1', row: 0, col: 0, value: { t: 's', v: '姓名' } },
        { ref: 'B1', row: 0, col: 1, value: { t: 's', v: '年龄' } },
        { ref: 'A2', row: 1, col: 0, value: { t: 's', v: '张三' } },
        { ref: 'B2', row: 1, col: 1, value: { t: 'n', v: 20 } },
      ]
    }]
  }
  const htmlA = renderSheet(modelA)
  assert(htmlA.includes('<thead>'), '5a has thead')
  assert(htmlA.includes('>姓名<') && htmlA.includes('>年龄<'), '5a th contains header text')
  assert(htmlA.includes('<th>姓名</th>') || htmlA.includes('<th>姓名'), '5a th 姓名')

  const modelB = {
    version: 1,
    sheets: [{
      name: 'S1',
      maxRow: 2, maxCol: 2,
      cells: [
        { ref: 'A1', row: 0, col: 0, value: { t: 'n', v: 1 } },
        { ref: 'B1', row: 0, col: 1, value: { t: 'n', v: 2 } },
        { ref: 'A2', row: 1, col: 0, value: { t: 'n', v: 3 } },
        { ref: 'B2', row: 1, col: 1, value: { t: 'n', v: 4 } },
      ]
    }]
  }
  const htmlB = renderSheet(modelB)
  assert(htmlB.includes('<th>A</th>'), '5b th A')
  assert(htmlB.includes('<th>B</th>'), '5b th B')
}

// 6) data-bp 属性
{
  const model = {
    version: 1,
    sheets: [{
      name: 'S1',
      maxRow: 3, maxCol: 2,
      cells: [
        { ref: 'A1', row: 0, col: 0, value: { t: 'n', v: 1 } },
        { ref: 'B3', row: 2, col: 1, value: { t: 's', v: 'x' } },
      ]
    }]
  }
  const html = renderSheet(model)
  assert(html.includes('data-bp-row="2"'), '6 has data-bp-row 2')
  assert(html.includes('data-bp-col="1"'), '6 has data-bp-col 1')
  assert(html.includes('data-bp-row="2" data-bp-col="1"'), '6 has combined attr')
  assert(html.includes('class="bp-sheet"'), '6 table has class bp-sheet')
}

// 7) b/e
{
  const model = {
    version: 1,
    sheets: [{
      name: 'S1',
      maxRow: 2, maxCol: 3,
      cells: [
        { ref: 'A1', row: 0, col: 0, value: { t: 'n', v: 1 } },
        { ref: 'B1', row: 0, col: 1, value: { t: 'n', v: 2 } },
        { ref: 'C1', row: 0, col: 2, value: { t: 'n', v: 3 } },
        { ref: 'A2', row: 1, col: 0, value: { t: 'b', v: true } },
        { ref: 'B2', row: 1, col: 1, value: { t: 'b', v: false } },
        { ref: 'C2', row: 1, col: 2, value: { t: 'e' } },
      ]
    }]
  }
  const html = renderSheet(model)
  assert(html.includes('TRUE'), '7 TRUE')
  assert(html.includes('FALSE'), '7 FALSE')
  // 2026-10-15 (F5): error cells now render the same text in every road — renderSheet used to emit
  // '' here while the editor grid (sheetModelView.cellText) and the CSV export
  // (convertSpreadsheet.cellString) both emitted '#ERR'. formatCellForDisplay unified them on '#ERR';
  // this pin follows the unified contract (an error cell must not look empty in a PDF).
  assert(html.includes('data-bp-row="1" data-bp-col="2">#ERR</td>'), '7 e renders #ERR')
  assert(html.includes('>1<') || html.includes('>1</td>'), '7 number raw')
}

// 8) 真实链路
{
  const real = 'C:/Users/example/AppData/Roaming/Fatiao/sessions/20260909102014/Fatiao_自我介绍_配套数据.xlsx'
  if (!existsSync(real) || !parseSheet) {
    console.log('SKIP: 8 real file not found or parseSheet unavailable')
  } else {
    const m = await parseSheet(real)
    if (!m) {
      console.log('SKIP: 8 parseSheet returned null')
    } else {
      const html = renderSheet(m)
      assert(html.includes('<table'), '8 real -> <table')
      console.log(`  real sheets=${m.sheets.map(s=>s.name).join(',')} htmlLen=${html.length}`)
    }
  }
}

// extra: renderSheet picks first sheet, maxRow/maxCol 0 edge
{
  const m = { version: 1, sheets: [{ name: 'S1', maxRow: 0, maxCol: 0, cells: [] }] }
  const html = renderSheet(m)
  assert(html.includes('<table'), 'extra 0x0 -> table')
}

// extra: renderSheetTab exported
{
  assert(typeof renderSheetTab === 'function', 'extra renderSheetTab exported')
}

// ══ Lane B (xlsx fidelity & safety) ═══════════════════════════════════════════════════════════════
// The wave's fixtures live outside the repo (read-only); when absent the same SHAPES are built in
// memory so these gates never silently skip.
const QA_FX = '/home/user/ff-e2e/qa14/fx'
const QA_FX2 = '/home/user/ff-e2e/qa14/fx2'

function wideModel() {
  const p = join(QA_FX2, 'wide80.xlsx')
  if (existsSync(p) && parseSheet) {
    const m = parseSheet(p)
    // parseSheet is async-only — fall through to the built model for this sync helper.
    void m
  }
  const cells = []
  for (let c = 0; c < 80; c++) {
    cells.push({ ref: `${colName(c)}1`, row: 0, col: c, value: { t: 's', v: `c${c + 1}` } })
    cells.push({ ref: `${colName(c)}2`, row: 1, col: c, value: { t: 'n', v: c + 1 } })
  }
  return { version: 1, sheets: [{ name: 'Wide', cells, maxRow: 1, maxCol: 79 }] }
}

function colName(i) {
  let n = i
  let s = ''
  do {
    s = String.fromCharCode(65 + (n % 26)) + s
    n = Math.floor(n / 26) - 1
  } while (n >= 0)
  return s
}

async function wideModelAsync() {
  const p = join(QA_FX2, 'wide80.xlsx')
  if (existsSync(p) && parseSheet) {
    const m = await parseSheet(p)
    if (m && m.sheets.length > 0) return m
  }
  return wideModel()
}

async function layoutModelAsync() {
  const p = join(QA_FX, 'layout.xlsx')
  if (existsSync(p) && parseSheet) {
    const m = await parseSheet(p)
    if (m && m.sheets.length >= 4) return m
  }
  return {
    version: 1,
    sheets: [
      {
        name: 'Layout',
        maxRow: 6,
        maxCol: 3,
        colWidths: { 0: 30, 3: 13 },
        hiddenCols: [3],
        hiddenRows: [5],
        merges: [{ r1: 0, c1: 0, r2: 0, c2: 2 }],
        cells: [
          { ref: 'A1', row: 0, col: 0, value: { t: 's', v: 'Merged title (A1:C1)' } },
          { ref: 'D1', row: 0, col: 3, value: { t: 's', v: 'hidden column value' } },
          { ref: 'A2', row: 1, col: 0, value: { t: 's', v: 'A2' } },
          { ref: 'A6', row: 5, col: 0, value: { t: 's', v: 'hidden row value' } },
          { ref: 'A7', row: 6, col: 0, value: { t: 's', v: 'after hidden row' } },
        ],
      },
      { name: 'ColFreeze', maxRow: 4, maxCol: 0, cells: [{ ref: 'A5', row: 4, col: 0, value: { t: 's', v: 'comment target' } }] },
      { name: 'Protected', maxRow: 0, maxCol: 0, cells: [{ ref: 'A1', row: 0, col: 0, value: { t: 's', v: 'protected cell value' } }] },
      { name: 'VeryHidden', hidden: true, maxRow: 0, maxCol: 0, cells: [{ ref: 'A1', row: 0, col: 0, value: { t: 's', v: 'very hidden content' } }] },
    ],
  }
}

// B2r. Hide Rows/Columns are NOT printed (Excel's own print output): their cells never reach the grid.
{
  const model = {
    version: 1,
    sheets: [{
      name: 'S1',
      maxRow: 2, maxCol: 2,
      hiddenRows: [1],
      hiddenCols: [1],
      cells: [
        { ref: 'A1', row: 0, col: 0, value: { t: 's', v: 'keep-a' } },
        { ref: 'B1', row: 0, col: 1, value: { t: 's', v: 'hidden col text' } },
        { ref: 'C1', row: 0, col: 2, value: { t: 's', v: 'keep-c' } },
        { ref: 'A2', row: 1, col: 0, value: { t: 's', v: 'hidden row text' } },
        { ref: 'A3', row: 2, col: 0, value: { t: 's', v: 'keep-row3' } },
      ],
    }],
  }
  const html = renderSheet(model)
  assert(!html.includes('hidden col text'), 'B2r hidden column cell not rendered')
  assert(!html.includes('hidden row text'), 'B2r hidden row cell not rendered')
  assert(html.includes('keep-a') && html.includes('keep-c') && html.includes('keep-row3'), 'B2r visible cells still rendered')
  assert(!html.includes('data-bp-col="1"'), 'B2r hidden column produces no cell at that index')
}

// B2r (real workbook): layout.xlsx D column / row 6 are hidden in Excel.
{
  const model = await layoutModelAsync()
  const html = renderSheet(model)
  assert(!html.includes('hidden column value'), 'B2r layout.xlsx: hidden D column value absent from the print HTML')
  assert(!html.includes('hidden row value'), 'B2r layout.xlsx: hidden row value absent from the print HTML')
  assert(html.includes('after hidden row'), 'B2r layout.xlsx: visible row after the hidden one still printed')
}

// B3. A wide sheet keeps EVERY column (no 64-column truncation) and declares the auto-layout +
// shrunk type that let it fit the page instead of running off the right edge.
{
  const model = await wideModelAsync()
  assert(model.sheets[0].maxCol >= 79, `B3 fixture/model has 80 columns (got maxCol ${model.sheets[0].maxCol})`)
  const html = renderSheet(model)
  const cols = [...html.matchAll(/data-bp-col="(\d+)"/g)].map((m) => Number(m[1]))
  assert(cols.length > 0, 'B3 body cells carry data-bp-col')
  const maxCol = Math.max(...cols)
  assert(maxCol === 79, `B3 all 80 columns rendered (max data-bp-col = ${maxCol})`)
  assert(new Set(cols).size === 80, `B3 every column index present (got ${new Set(cols).size} distinct)`)
  assert(html.includes('c80') && html.includes('>80<'), 'B3 first and last column values both printed')
  assert(html.includes('table-layout:auto'), 'B3 table uses table-layout:auto (columns size to content, nothing clipped)')
  assert(/<table class="bp-sheet" style="font-size:8px">/.test(html), 'B3 wide sheet shrinks the type')
  // the cap tracks the parser (SHEET_MAX_COLS = 256), not the old preview-only 64
  const over = { version: 1, sheets: [{ name: 'Wide', maxRow: 0, maxCol: SHEET_MAX_COLS + 44, cells: Array.from({ length: SHEET_MAX_COLS + 44 }, (_, c) => ({ ref: `${colName(c)}1`, row: 0, col: c, value: { t: 'n', v: c } })) }] }
  const overCols = [...renderSheet(over).matchAll(/data-bp-col="(\d+)"/g)].map((m) => Number(m[1]))
  assert(overCols.length === SHEET_MAX_COLS && Math.max(...overCols) === SHEET_MAX_COLS - 1, `B3 cap is ${SHEET_MAX_COLS} cols, not 64 (got ${overCols.length})`)
}

// B4. Every visible worksheet, each on its own page with its name; hidden sheets are skipped AND
// reported as a render degradation (never a silent drop).
{
  const model = await layoutModelAsync()
  const { result: html, degradations } = await collectDegradations(async () => renderSheet(model))
  assert(html.includes('>Layout<') && html.includes('>ColFreeze<') && html.includes('>Protected<'), 'B4 all three visible sheet names printed')
  assert(!html.includes('VeryHidden') && !html.includes('very hidden content'), 'B4 the veryHidden sheet is not printed')
  assert(html.includes('Merged title (A1:C1)') && html.includes('comment target') && html.includes('protected cell value'), 'B4 every visible sheet\'s cells printed')
  assert(countTag(html, 'h2') === 3, `B4 one heading per visible sheet (got ${countTag(html, 'h2')})`)
  assert((html.match(/break-before:page/g) || []).length === 2, 'B4 each sheet after the first breaks onto a new page')
  assert(html.includes('class="bp-sheet-name"'), 'B4 headings carry bp-sheet-name')
  assert(
    degradations.some((d) => d.kind === 'engine' && d.count === 1),
    `B4 the skipped hidden sheet is counted as a degradation (got ${JSON.stringify(degradations)})`,
  )

  // single-sheet regression: byte-identical shape (no heading, no page rules)
  const one = renderSheet({ version: 1, sheets: [{ name: 'Only', maxRow: 0, maxCol: 0, cells: [{ ref: 'A1', row: 0, col: 0, value: { t: 'n', v: 7 } }] }] })
  assert(!one.includes('<h2 class="bp-sheet-name"') && !one.includes('break-before:page"'), 'B4 single sheet keeps the old output (no heading, no page break)')
}

console.log('renderSheet.selfcheck: all passed')
