/**
 * Run: node --import tsx apps/desktop/src/main/artifact/convertSpreadsheet.selfcheck.mjs
 */
import { createRequire } from 'module'
const require = createRequire(import.meta.url)
const { createJiti } = require('jiti')
import { dirname, join } from 'path'
import { fileURLToPath } from 'url'
import { mkdtempSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'

const here = dirname(fileURLToPath(import.meta.url))
const jiti = createJiti(here)
const { convertXlsxToCsv } = await jiti.import('./convertSpreadsheet.ts')
const { sheetToXlsx } = await jiti.import('./xlsxOoxml.ts')
const { default: JSZip } = await import('jszip')

function assert(cond, label) { if (!cond) { console.error('FAIL:', label); process.exit(1) } console.log('PASS:', label) }

async function tmpXlsxFromModel(model) {
  const buf = await sheetToXlsx(model)
  const dir = mkdtempSync(join(tmpdir(), 'fatiao-csv-'))
  const p = join(dir, 't.xlsx')
  writeFileSync(p, buf)
  return p
}

// 1. first sheet only
{
  const model = { version:1, sheets:[
    { name:'Sheet1', cells:[{ref:'A1',row:0,col:0,value:{t:'s',v:'H1'}},{ref:'B1',row:0,col:1,value:{t:'s',v:'H2'}},{ref:'A2',row:1,col:0,value:{t:'s',v:'a'}},{ref:'B2',row:1,col:1,value:{t:'s',v:'b'}}], maxRow:1, maxCol:1 },
    { name:'Extra', cells:[{ref:'A1',row:0,col:0,value:{t:'s',v:'drop'}}], maxRow:0, maxCol:0 },
    { name:'Third', cells:[], maxRow:0, maxCol:0 },
  ]}
  const p = await tmpXlsxFromModel(model)
  const r = await convertXlsxToCsv(p)
  assert(r.ok, '1 ok')
  assert(r.content.includes('H1,H2') || r.content.includes('H1'), '1 csv header')
  assert(r.content.includes('a,b'), '1 csv row')
  assert(r.droppedSheets.length===2 && r.droppedSheets.includes('Extra') && r.droppedSheets.includes('Third'), '1 droppedSheets 2')
  assert(r.warnings.some(w=>w.includes('Extra')), '1 warnings mention Extra')
  assert(!r.content.includes('drop'), '1 extra sheet not emitted')
}

// 2. malformed -> ok false not throw
{
  const r = await convertXlsxToCsv('C:/no/such/file.xlsx')
  assert(r.ok===false, '2 malformed ok false')
  assert(r.reason, '2 reason')
  const r2 = await convertXlsxToCsv('C:/Users/example/fatiao/apps/desktop/src/main/artifact/parseDoc.ts')
  assert(r2.ok===false, '2 non-zip not throw')
}

// 3. csv quoting: comma and quote
{
  const model = { version:1, sheets:[{ name:'S', cells:[
    {ref:'A1',row:0,col:0,value:{t:'s',v:'a,b'}},
    {ref:'B1',row:0,col:1,value:{t:'s',v:'c\"d'}},
    {ref:'A2',row:1,col:0,value:{t:'n',v:42}},
  ], maxRow:1, maxCol:1 }] }
  const p = await tmpXlsxFromModel(model)
  const r = await convertXlsxToCsv(p)
  assert(r.content.includes('"a,b"'), '3 comma quoted')
  assert(r.content.includes('"c""d"') || r.content.includes('c""d'), '3 quote escaped')
}

// 4. mutation: remove second sheet -> droppedSheets should change (empty vs 1)
{
  const model = { version:1, sheets:[{ name:'S', cells:[{ref:'A1',row:0,col:0,value:{t:'s',v:'x'}}], maxRow:0, maxCol:0 }] }
  const p = await tmpXlsxFromModel(model)
  const r = await convertXlsxToCsv(p)
  assert(r.droppedSheets.length===0, '4 no extra -> droppedSheets empty')
  assert(r.ok, '4 single sheet ok')
}

// 5. empty sheet -> empty csv not throw
{
  const model = { version:1, sheets:[{ name:'S', cells:[], maxRow:0, maxCol:0 }] }
  const p = await tmpXlsxFromModel(model)
  const r = await convertXlsxToCsv(p)
  assert(r.ok, '5 empty sheet ok')
  assert(r.content==='', '5 empty csv')
}

console.log('convertSpreadsheet.selfcheck PASS')
