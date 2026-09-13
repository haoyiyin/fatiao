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
eq(getImportRoute('.docx', true).deleteSource,true,'docx inSession delete')
eq(getImportRoute('.docx', false).deleteSource,false,'docx outSession keep')
eq(getImportRoute('.DOCX', true).target,'markdown','case insensitive')
eq(getImportRoute('.doc', true).via,'convertToMd','.doc via')
eq(getImportRoute('.xlsx', true).target,'csv','xlsx→csv')
eq(getImportRoute('.xls', true).target,'csv','xls→csv')
eq(getImportRoute('.csv', true).office,false,'csv not office')
eq(getImportRoute('.csv', true).deleteSource,false,'csv never delete')
eq(getImportRoute('.pptx', true).target,'html','pptx→html')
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

// mutation: removing doc/ppt entries must fail
let mutated = {...(await jiti.import('./importRouting.ts'))}
// Simulate mutation by checking table completeness: ensure all 7 office/mapped exts present
const needed=['.docx','.doc','.xlsx','.xls','.csv','.pptx','.ppt','.html','.htm','.md']
for(const e of needed) assert.notEqual(getImportRoute(e,true).target,'passthrough',`need ${e}`)
console.log('importRouting.selfcheck PASS')
