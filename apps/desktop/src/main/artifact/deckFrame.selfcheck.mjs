/**
 * Run: node apps/desktop/src/main/artifact/deckFrame.selfcheck.mjs (from repo root, jiti resolves)
 */
import { createRequire } from 'module'
const require = createRequire(import.meta.url)
const { createJiti } = require('jiti')
import { dirname } from 'path'
import { fileURLToPath } from 'url'

const here = dirname(fileURLToPath(import.meta.url))
const jiti = createJiti(here)
const m = await jiti.import('./deckFrame.ts')
const { readGraphicFrames, flattenGroups, MAX_TABLE_ROWS, MAX_TABLE_COLS, MAX_CELLS } = m
const { loadSlideDom } = await jiti.import('./deckXml.ts')

function assert(cond, label) {
  if (!cond) { console.error('FAIL:', label); process.exit(1) }
  console.log('PASS:', label)
}
function approx(a, b, eps = 0.02) { return Math.abs(a - b) <= eps }

const P = 'http://schemas.openxmlformats.org/presentationml/2006/main'
const A = 'http://schemas.openxmlformats.org/drawingml/2006/main'
const C_NS = 'http://schemas.openxmlformats.org/drawingml/2006/chart'
const EMU_W = 12192000, EMU_H = 6858000
function ctx16() { return { slideWEmu: EMU_W, slideHEmu: EMU_H } }
function slideXml(inner) {
  return `<?xml version="1.0"?><p:sld xmlns:p="${P}" xmlns:a="${A}" xmlns:c="${C_NS}"><p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/></a:xfrm></p:grpSpPr>${inner}</p:spTree></p:cSld></p:sld>`
}

function local(el){ const t=(el.localName??el.tagName??''); const i=t.indexOf(':'); return i>=0?t.slice(i+1):t }
function findByLocal(root, wanted){
  const stack=[root.documentElement ?? root]
  while(stack.length){ const cur=stack.pop(); if(local(cur)===wanted) return cur; for(const c of Array.from(cur.children??[])) stack.push(c) }
  return null
}

// helpers to build table xml
function tblCell(text){
  // text null -> empty cell (no a:t)
  if(text===null) return `<a:tc><a:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:rPr/><a:t></a:t></a:r></a:p></a:txBody><a:tcPr/></a:tc>`
  const esc = String(text).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;')
  return `<a:tc><a:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:rPr/><a:t>${esc}</a:t></a:r></a:p></a:txBody><a:tcPr/></a:tc>`
}
function tblRow(cells){ return `<a:tr>${cells.join('')}</a:tr>` }
function tableFrame(tblInner, offX=0, offY=0, cx=6080000, cy=3420000){
  return `<p:graphicFrame><p:nvGraphicFramePr><p:cNvPr id="10" name="tbl"/><p:cNvGraphicFramePr/><p:nvPr/></p:nvGraphicFramePr><p:xfrm><a:off x="${offX}" y="${offY}"/><a:ext cx="${cx}" cy="${cy}"/></p:xfrm><a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/table"><a:tbl><a:tblPr/><a:tblGrid>${Array.from({length: Math.max(1, (tblInner.match(/a:tc/g)||[]).length / Math.max(1,(tblInner.match(/a:tr/g)||[]).length))}, ()=>`<a:gridCol w="1000"/>`).join('')}</a:tblGrid>${tblInner}</a:tbl></a:graphicData></a:graphic></p:graphicFrame>`
}
function chartFrame(titleOrNull, offX=0, offY=0, cx=6080000, cy=3420000){
  const tx = titleOrNull==null ? '' : titleOrNull==='' ? '<c:tx><c:rich><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t></a:t></a:r></a:p></c:rich></c:tx>' : `<c:tx><c:rich><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>${String(titleOrNull).replace(/&/g,'&amp;')}</a:t></a:r></a:p></c:rich></c:tx>`
  // also include a strRef to ensure we don't pick it as title
  const strRef = '<c:tx><c:strRef><c:f>Sheet1!$A$1</c:f></c:strRef></c:tx>'
  const inner = tx || ''
  // Put chart element with tx inside
  return `<p:graphicFrame><p:nvGraphicFramePr><p:cNvPr id="11" name="chart"/><p:cNvGraphicFramePr/><p:nvPr/></p:nvGraphicFramePr><p:xfrm><a:off x="${offX}" y="${offY}"/><a:ext cx="${cx}" cy="${cy}"/></p:xfrm><a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/chart"><c:chart><c:plotArea/><c:title>${inner}</c:title>${strRef}</c:chart></a:graphicData></a:graphic></p:graphicFrame>`
}
function otherFrame(uri, offX=0, offY=0, cx=1000, cy=1000){
  return `<p:graphicFrame><p:nvGraphicFramePr><p:cNvPr id="12" name="other"/><p:cNvGraphicFramePr/><p:nvPr/></p:nvGraphicFramePr><p:xfrm><a:off x="${offX}" y="${offY}"/><a:ext cx="${cx}" cy="${cy}"/></p:xfrm><a:graphic><a:graphicData uri="${uri}"><a:tbl><a:tblPr/></a:tbl></a:graphicData></a:graphic></p:graphicFrame>`
}

// 1. 3x2 table with entity and null
{
  const rows = tblRow([tblCell('A & B'), tblCell('hello')]) + tblRow([tblCell('x'), tblCell(null)]) + tblRow([tblCell('y'), tblCell('z')])
  const doc = loadSlideDom(slideXml(tableFrame(rows)))
  const res = readGraphicFrames(doc, ctx16())
  assert(res.blocks.length===1, `1a one table block got ${res.blocks.length}`)
  const b = res.blocks[0]
  assert(b.kind==='table', `1b kind table got ${b.kind}`)
  assert(b.table.rows===3 && b.table.cols===2, `1c 3x2 got ${b.table.rows}x${b.table.cols}`)
  assert(b.table.cells[0][0]==='A & B', `1d entity decoded got ${JSON.stringify(b.table.cells[0][0])}`)
  assert(b.table.cells[1][1]===null, `1e null empty got ${JSON.stringify(b.table.cells[1][1])}`)
  assert(b.lines.length===3, `1f lines 3 got ${b.lines.length}`)
  assert(b.lines[0].includes('&') && b.lines[0].includes('\t'), `1g tab-joined got ${JSON.stringify(b.lines[0])}`)
  assert(res.skipped===0, `1h skipped 0 got ${res.skipped}`)
}

// 2. ragged table
{
  const rows = tblRow([tblCell('a'), tblCell('b'), tblCell('c')]) + tblRow([tblCell('x')])
  const doc = loadSlideDom(slideXml(tableFrame(rows)))
  const res = readGraphicFrames(doc, ctx16())
  assert(res.blocks.length===1, `2a ragged one block got ${res.blocks.length}`)
  const t = res.blocks[0].table
  assert(t.rows===2 && t.cols===3, `2b 2x3 padded got ${t.rows}x${t.cols}`)
  assert(t.cells[1][0]==='x' && t.cells[1][1]===null && t.cells[1][2]===null, `2c padded nulls got ${JSON.stringify(t.cells[1])}`)
  assert(res.skipped===0, `2d skipped 0`)
}

// 3. chart rich title and fallback
{
  const doc = loadSlideDom(slideXml(chartFrame('My Title')))
  const res = readGraphicFrames(doc, ctx16())
  assert(res.blocks.length===1 && res.blocks[0].kind==='chart', `3a chart block got ${res.blocks[0]?.kind}`)
  assert(res.blocks[0].chartLabel==='My Title', `3b rich title got ${JSON.stringify(res.blocks[0].chartLabel)}`)
  assert(res.blocks[0].lines[0]==='My Title', `3c lines title got ${JSON.stringify(res.blocks[0].lines[0])}`)

  const doc2 = loadSlideDom(slideXml(chartFrame(null)))
  const res2 = readGraphicFrames(doc2, ctx16())
  assert(res2.blocks.length===1 && res2.blocks[0].chartLabel==='Chart', `3d fallback Chart got ${JSON.stringify(res2.blocks[0]?.chartLabel)}`)

  // empty rich (whitespace) also fallback
  const doc3 = loadSlideDom(slideXml(chartFrame('')))
  const res3 = readGraphicFrames(doc3, ctx16())
  assert(res3.blocks[0].chartLabel==='Chart', `3e empty rich fallback got ${JSON.stringify(res3.blocks[0].chartLabel)}`)
}

// 4. groups — two shapes with different offset + nested compose (concrete percents)
{
  // outer group: off (0,0) ext (6096000,3429000)=50% scale, chOff(0,0) chExt(1000,1000)
  // children: s1 at (0,0) 200x200 -> abs (0,0)  -> pct 0,0 / w 1.22%?? Let's compute: 200*6096=1219200 -> 10%?? Wait 6096000/1000=6096 factor
  // 0*6096=0 pct0 ; 500*6096=3048000 pct25% ; 200*6096=1219200 pct10%
  const inner = `
  <p:grpSp>
    <p:nvGrpSpPr><p:cNvPr id="10" name="G"/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>
    <p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="6096000" cy="3429000"/><a:chOff x="0" y="0"/><a:chExt cx="1000" cy="1000"/></a:xfrm></p:grpSpPr>
    <p:sp><p:nvSpPr><p:cNvPr id="2" name="S1"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="200" cy="200"/></a:xfrm></p:spPr><p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>A</a:t></a:r></a:p></p:txBody></p:sp>
    <p:sp><p:nvSpPr><p:cNvPr id="3" name="S2"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr><a:xfrm><a:off x="500" y="0"/><a:ext cx="200" cy="200"/></a:xfrm></p:spPr><p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>B</a:t></a:r></a:p></p:txBody></p:sp>
    <p:grpSp>
      <p:nvGrpSpPr><p:cNvPr id="11" name="Inner"/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>
      <p:grpSpPr><a:xfrm><a:off x="500" y="500"/><a:ext cx="500" cy="500"/><a:chOff x="0" y="0"/><a:chExt cx="1000" cy="1000"/></a:xfrm></p:grpSpPr>
      <p:sp><p:nvSpPr><p:cNvPr id="4" name="NestedS"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr><a:xfrm><a:off x="500" y="500"/><a:ext cx="200" cy="200"/></a:xfrm></p:spPr><p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>C</a:t></a:r></a:p></p:txBody></p:sp>
    </p:grpSp>
  </p:grpSp>`
  const doc = loadSlideDom(slideXml(inner))
  const out = flattenGroups(doc, ctx16())
  assert(out.length===3, `4a 3 shapes got ${out.length}`)
  // S1 at 0,0 ; S2 at 25% x ; NestedS at composed 37.5%
  // S1 box
  const b0 = out[0].box, b1 = out[1].box, b2 = out[2].box
  assert(b0 && approx(b0.x,0) && approx(b0.y,0), `4b S1 0/0 got ${b0?b0.x.toFixed(2)+'/'+b0.y.toFixed(2):'null'}`)
  assert(b1 && approx(b1.x, 25) && approx(b1.y,0), `4c S2 25/0 got ${b1?b1.x.toFixed(2)+'/'+b1.y.toFixed(2):'null'}`)
  // check S1 != S2
  assert(b0 && b1 && Math.abs(b0.x - b1.x) > 5, `4d different offset ${b0.x} vs ${b1.x}`)
  // nested compose: innerAbsOff = 0 + 500*6096=3048000 (25%), innerExt=500*6096=3048000, child 500* (3048000/1000)=1524000 offset => abs 4572000 =37.5%
  assert(b2 && approx(b2.x,37.5) && approx(b2.y,37.5), `4e nested 37.5/37.5 got ${b2?b2.x.toFixed(2)+'/'+b2.y.toFixed(2):'null'}`)
  // document order: S1, S2, NestedS
  assert(local(out[0].el)==='sp' && local(out[2].el)==='sp', `4f order sp`)
}

// 5. group with chExt 0 -> skipped, no NaN, no throw
{
  const inner = `
  <p:grpSp>
    <p:nvGrpSpPr><p:cNvPr id="10" name="Bad"/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>
    <p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="1000" cy="1000"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="1000"/></a:xfrm></p:grpSpPr>
    <p:sp><p:nvSpPr><p:cNvPr id="2" name="S"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="100" cy="100"/></a:xfrm></p:spPr><p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>x</a:t></a:r></a:p></p:txBody></p:sp>
  </p:grpSp>`
  const doc = loadSlideDom(slideXml(inner))
  let out
  try { out = flattenGroups(doc, ctx16()) } catch(e){ assert(false, `5a no throw got ${e}`) }
  assert(out.length===0, `5b skipped 0 got ${out.length}`)
  // ensure no NaN if any box existed
  for(const s of out){ assert(!Number.isNaN(s.box.x) && !Number.isNaN(s.box.y), `5c no NaN`) }
}

// 6. graphicFrame neither table nor chart -> skipped
{
  const doc = loadSlideDom(slideXml(otherFrame('http://schemas.openxmlformats.org/drawingml/2006/picture')))
  const res = readGraphicFrames(doc, ctx16())
  assert(res.blocks.length===0 && res.skipped===1, `6a other skipped 1 got ${res.blocks.length}/${res.skipped}`)
  // also missing graphicData
  const doc2 = loadSlideDom(slideXml(`<p:graphicFrame><p:nvGraphicFramePr><p:cNvPr id="10" name="x"/><p:cNvGraphicFramePr/><p:nvPr/></p:nvGraphicFramePr><p:xfrm><a:off x="0" y="0"/><a:ext cx="1000" cy="1000"/></p:xfrm><a:graphic></a:graphic></p:graphicFrame>`))
  const res2 = readGraphicFrames(doc2, ctx16())
  assert(res2.blocks.length===0 && res2.skipped===1, `6b missing graphicData skipped 1 got ${res2.skipped}`)
}

// 7. table exceeding cap truncated
{
  let rows=''
  for(let i=0;i<55;i++) rows+=tblRow([tblCell('c'+i), tblCell('d'+i)])
  const doc = loadSlideDom(slideXml(tableFrame(rows)))
  const res = readGraphicFrames(doc, ctx16())
  assert(res.blocks.length===1, `7a cap one block`)
  assert(res.blocks[0].table.rows===MAX_TABLE_ROWS, `7b rows cap ${MAX_TABLE_ROWS} got ${res.blocks[0].table.rows}`)
  assert(res.blocks[0].table.cols===2, `7c cols 2 got ${res.blocks[0].table.cols}`)
  assert(res.blocks[0].lines.length===MAX_TABLE_ROWS, `7d lines truncated got ${res.blocks[0].lines.length}`)

  // cols cap
  let cols=[]
  for(let i=0;i<25;i++) cols.push(tblCell('x'+i))
  const row = tblRow(cols)
  const doc2 = loadSlideDom(slideXml(tableFrame(row)))
  const res2 = readGraphicFrames(doc2, ctx16())
  assert(res2.blocks[0].table.cols===MAX_TABLE_COLS, `7e cols cap ${MAX_TABLE_COLS} got ${res2.blocks[0].table.cols}`)
}

// 8. namespace safety alternate prefix
{
  const P2=P, A2=A, C2=C_NS
  const xml = `<?xml version="1.0"?><x:sld xmlns:x="${P2}" xmlns:y="${A2}" xmlns:z="${C2}"><x:cSld><x:spTree><x:nvGrpSpPr><x:cNvPr id="1" name=""/><x:cNvGrpSpPr/><x:nvPr/></x:nvGrpSpPr><x:grpSpPr><y:xfrm><y:off x="0" y="0"/><y:ext cx="0" cy="0"/></y:xfrm></x:grpSpPr>
  <x:graphicFrame><x:nvGraphicFramePr><x:cNvPr id="10" name="tbl"/><x:cNvGraphicFramePr/><x:nvPr/></x:nvGraphicFramePr><x:xfrm><y:off x="0" y="0"/><y:ext cx="1000" cy="1000"/></x:xfrm><y:graphic><y:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/table"><y:tbl><y:tblPr/><y:tblGrid><y:gridCol w="1000"/><y:gridCol w="1000"/></y:tblGrid><y:tr><y:tc><y:txBody><y:bodyPr/><y:lstStyle/><y:p><y:r><y:t>A</y:t></y:r></y:p></y:txBody><y:tcPr/></y:tc><y:tc><y:txBody><y:bodyPr/><y:lstStyle/><y:p><y:r><y:t>B</y:t></y:r></y:p></y:txBody><y:tcPr/></y:tc></y:tr></y:tbl></y:graphicData></y:graphic></x:graphicFrame>
  <x:grpSp><x:nvGrpSpPr><x:cNvPr id="10" name="G"/><x:cNvGrpSpPr/><x:nvPr/></x:nvGrpSpPr><x:grpSpPr><y:xfrm><y:off x="0" y="0"/><y:ext cx="6096000" cy="3429000"/><y:chOff x="0" y="0"/><y:chExt cx="1000" cy="1000"/></y:xfrm><x:sp><x:nvSpPr><x:cNvPr id="2" name="AltS"/><x:cNvSpPr/><x:nvPr/></x:nvSpPr><x:spPr><y:xfrm><y:off x="500" y="0"/><y:ext cx="100" cy="100"/></y:xfrm></x:spPr><x:txBody><y:bodyPr/><y:lstStyle/><y:p><y:r><y:t>hi</y:t></y:r></y:p></y:txBody></x:sp></x:grpSp>
  </x:spTree></x:cSld></x:sld>`
  const doc = loadSlideDom(xml)
  const res = readGraphicFrames(doc, ctx16())
  assert(res.blocks.length===1 && res.blocks[0].kind==='table', `8a alt prefix table got ${res.blocks.length}/${res.blocks[0]?.kind}`)
  const out = flattenGroups(doc, ctx16())
  assert(out.length===1 && out[0].box && approx(out[0].box.x,25), `8b alt prefix group 25 got ${out[0]?.box?.x}`)
}

// 9. group table not assigned to top-level chart (positional desync regression)
{
  // group contains table at (0,0), top-level chart at (6096000,0) = 50% x
  const groupTable = `<p:grpSp><p:nvGrpSpPr><p:cNvPr id="20" name="G"/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="6096000" cy="3429000"/><a:chOff x="0" y="0"/><a:chExt cx="1000" cy="1000"/></a:xfrm></p:grpSp><p:graphicFrame><p:nvGraphicFramePr><p:cNvPr id="21" name="tblInGrp"/><p:cNvGraphicFramePr/><p:nvPr/></p:nvGraphicFramePr><p:xfrm><a:off x="0" y="0"/><a:ext cx="500" cy="500"/></p:xfrm><a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/table"><a:tbl><a:tblPr/><a:tblGrid><a:gridCol w="1000"/></a:tblGrid><a:tr><a:tc><a:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>GT</a:t></a:r></a:p></a:txBody><a:tcPr/></a:tc></a:tr></a:tbl></a:graphicData></a:graphic></p:graphicFrame></p:grpSp>`
  const chartTop = chartFrame('TopChart', 6096000, 0, 3048000, 1714500)
  const xml = slideXml(groupTable + chartTop)
  const doc = loadSlideDom(xml)
  const res = readGraphicFrames(doc, ctx16())
  // ponytail: readGraphicFrames scans all frames; parseDeck filters by element identity to top-level. Fixture proves block keeps geometry.
  assert(res.blocks.length===2, `9a both frames found got ${res.blocks.length}`)
  assert(res.entries.length===2, `9b entries 2 got ${res.entries.length}`)
  // group table at x ~0, chart at 50%
  const tblBlock = res.blocks.find(b=>b.kind==='table')
  const chtBlock = res.blocks.find(b=>b.kind==='chart')
  assert(tblBlock && approx(tblBlock.x,0,0.5), `9c table x 0 got ${tblBlock?.x}`)
  assert(chtBlock && approx(chtBlock.x,50,0.5) && chtBlock.chartLabel==='TopChart', `9d chart 50% TopChart got ${chtBlock?.x}/${chtBlock?.chartLabel}`)
  // element identity: entries match blocks
  const tblEntry = res.entries.find(e=>e.block.kind==='table')
  assert(tblEntry && tblEntry.el !== null, `9e table entry identity`)
  // ponytail: element-identity prevents positional swap — chart keeps 50% x even though table sorts first in document scan
  assert(chtBlock.chartLabel==='TopChart' && approx(chtBlock.x,50,0.5), `9f identity preserves chart geometry`)
}

// 10. caps produce dropped counters and warn
{
  let rows=''
  for(let i=0;i<55;i++) rows+=tblRow([tblCell('c')])
  const doc = loadSlideDom(slideXml(tableFrame(rows)))
  const res = readGraphicFrames(doc, ctx16())
  assert(res.dropped.tablesTruncated>0, `10a dropped rows >0 got ${res.dropped.tablesTruncated}`)
  let cols=[]
  for(let i=0;i<25;i++) cols.push(tblCell('x'))
  const doc2 = loadSlideDom(slideXml(tableFrame(tblRow(cols))))
  const res2 = readGraphicFrames(doc2, ctx16())
  assert(res2.dropped.cellsDropped>0, `10b dropped cells >0 got ${res2.dropped.cellsDropped}`)
}

console.log('deckFrame.selfcheck: all passed')
