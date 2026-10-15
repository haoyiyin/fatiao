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

console.log('renderSheet.selfcheck: all passed')
