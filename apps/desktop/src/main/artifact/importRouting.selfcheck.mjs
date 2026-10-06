import assert from 'node:assert/strict'
import { createJiti } from 'jiti'
import { fileURLToPath } from 'node:url'
import { dirname } from 'node:path'
const here = dirname(fileURLToPath(import.meta.url))
const jiti = createJiti(here)
const m = await jiti.import('./importRouting.ts')
const { getImportRoute, normalizeExt, isOfficeExt, importResultMessage } = m

function eq(a,b,l){ assert.equal(a,b,l); console.log('PASS',l) }

// table
eq(getImportRoute('.docx', true).target,'markdown','.docx→md')
eq(getImportRoute('.docx', true).office,true,'docx office')
eq(getImportRoute('.docx', true).deleteSource,false,'docx inSession: source is KEPT now (2026-10-01, no delete-on-import)')
eq(getImportRoute('.docx', false).deleteSource,false,'docx outSession keep')
eq(getImportRoute('.DOCX', true).target,'markdown','case insensitive')
eq(getImportRoute('.doc', true).via,'convertToMd','.doc via')
eq(getImportRoute('.xlsx', true).target,'sheet','xlsx→sheet (all worksheets, not csv)')
eq(getImportRoute('.xls', true).target,'sheet','xls→sheet (all worksheets, not csv)')
eq(getImportRoute('.xlsx', true).office,true,'xlsx still office (a copy is preserved for the engine PDF road)')
eq(getImportRoute('.xlsx', true).via,'convertSpreadsheet','xlsx via convertSpreadsheet')
eq(getImportRoute('.XLSX', true).target,'sheet','xlsx case insensitive')
eq(getImportRoute('.csv', true).office,false,'csv not office')
eq(getImportRoute('.csv', true).deleteSource,false,'csv never delete')
// 2026-10-01: NO extension deletes its source any more — every Office ext keeps it (and stores a copy).
for (const e of ['.docx','.doc','.xlsx','.xls','.pptx','.ppt','.csv','.md','.html']) {
  eq(getImportRoute(e, true).deleteSource, false, `no delete-on-import for ${e}`)
}
eq(getImportRoute('.pptx', true).target,'workspace','pptx→workspace (editable open-slide page, RULING R1-A)')
eq(getImportRoute('.pptx', true).via,'convertPptxToWorkspace','pptx via convertPptxToWorkspace')
eq(getImportRoute('.ppt', true).target,'workspace','ppt→workspace')
eq(getImportRoute('.ppt', true).via,'convertPptxToWorkspace','ppt via convertPptxToWorkspace')
eq(getImportRoute('.ppt', true).legacyTo,'.pptx','ppt is engine-normalized to pptx first')
eq(getImportRoute('.ppt', true).office,true,'ppt office')
eq(getImportRoute('.html', true).target,'html','html passthrough not office')
eq(getImportRoute('.htm', true).target,'html','htm→html')
eq(getImportRoute('.md', true).target,'markdown','md')
eq(getImportRoute('.png', true).target,'passthrough','png passthrough')
eq(getImportRoute('', true).target,'passthrough','empty ext')
eq(normalizeExt(' .DOCX '),'.docx','normalize trim+lower')
eq(isOfficeExt('.docx'),true,'isOffice')
eq(isOfficeExt('.csv'),false,'csv not office')
eq(isOfficeExt('.png'),false,'png not office')
eq(getImportRoute('.pptx', true).lossy,true,'lossy true for office')
eq(getImportRoute('.md', true).lossy,false,'md not lossy')
eq(getImportRoute('.md', true).via,null,'md no converter')
eq(importResultMessage({converted:true, convertedTo:'markdown', deletedOriginal:true, lossy:true, warnings:[]}).includes('已转换为'),true,'msg converted')
eq(importResultMessage({converted:false, deletedOriginal:false, lossy:false, warnings:[], reason:'bad'}),'bad','msg reason')
eq(importResultMessage({converted:true, convertedTo:'csv', deletedOriginal:false, lossy:true, warnings:[]}).includes('CSV'),true,'msg csv')
// 2026-10-01: an Office import that stored a copy says so; a plain non-Office import just says "原件保留".
eq(importResultMessage({converted:true, convertedTo:'markdown', deletedOriginal:false, preservedCopy:true, lossy:true, warnings:[]}).includes('原件'),true,'msg keeps original')
eq(importResultMessage({converted:true, convertedTo:'markdown', deletedOriginal:false, preservedCopy:true, lossy:true, warnings:[]}).includes('副本'),true,'msg preserved copy is named')
eq(importResultMessage({converted:true, convertedTo:'markdown', deletedOriginal:false, lossy:false, warnings:[]}).includes('原件保留'),true,'msg non-office keeps original (no copy clause)')
// sheet route: names every worksheet and says the preview shows the first one (never silent)
{
  const msg = importResultMessage({converted:true, convertedTo:'sheet', deletedOriginal:true, lossy:true, warnings:[], sheetNames:['概览','明细','空表']})
  eq(msg.includes('表格'),true,'msg sheet noun')
  eq(msg.includes('3 张工作表'),true,'msg sheet count')
  eq(msg.includes('概览')&&msg.includes('明细')&&msg.includes('空表'),true,'msg sheet names')
  eq(msg.includes('预览显示第一张'),true,'msg sheet preview caveat')
  const single = importResultMessage({converted:true, convertedTo:'sheet', deletedOriginal:true, lossy:true, warnings:[], sheetNames:['Only']})
  eq(single.includes('张工作表'),false,'msg single sheet: no multi-tab clause')
}

// mutation: removing doc/ppt entries must fail
let mutated = {...(await jiti.import('./importRouting.ts'))}
// Simulate mutation by checking table completeness: ensure all 7 office/mapped exts present
const needed=['.docx','.doc','.xlsx','.xls','.csv','.pptx','.ppt','.html','.htm','.md']
for(const e of needed) assert.notEqual(getImportRoute(e,true).target,'passthrough',`need ${e}`)
console.log('importRouting.selfcheck PASS')
