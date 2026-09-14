import assert from 'node:assert/strict'
import {
  parseCsv, serializeCsv, csvEscapeCell, detectLineEnding,
  parseTsv, serializeTsv, getRegion, setRegion,
  insertRowAt, deleteRowAt, insertColAt, deleteColAt,
  moveRowAt, moveColAt,
  gridFromDraft, draftFromGrid, normalizeGrid,
} from './csvModel.ts'

let pass=0,fail=0
function ok(name, fn){ try{ fn(); pass++; console.log('PASS',name)}catch(e){ fail++; console.error('FAIL',name, e.message); console.error(e.stack)} }

// escaping round-trip
ok('csv escape comma',()=>{ assert.equal(csvEscapeCell('a,b'), '"a,b"') })
ok('csv escape quote',()=>{ assert.equal(csvEscapeCell('a"b'), '"a""b"') })
ok('csv escape newline',()=>{ assert.equal(csvEscapeCell('a\nb'), '"a\nb"') })
ok('csv escape plain',()=>{ assert.equal(csvEscapeCell('abc'), 'abc') })
ok('csv escape empty',()=>{ assert.equal(csvEscapeCell(''), '') })
ok('csv roundtrip with commas/quotes/newlines',()=>{
  const grid = [['a,b','c"d','e\nf'],['plain','"quoted"','a,b\nc']]
  const s = serializeCsv(grid)
  const g2 = parseCsv(s)
  assert.deepEqual(g2, grid)
})
ok('parse empty',()=>{ assert.deepEqual(parseCsv(''), []) })
ok('parse trailing empty cols',()=>{
  const g = parseCsv('a,b,\n1,2,3\n')
  assert.deepEqual(g, [['a','b',''],['1','2','3']])
})
ok('parse quoted tail empty',()=>{
  const g = parseCsv('a,""\n')
  assert.deepEqual(g, [['a','']])
})
ok('CRLF preserve',()=>{
  const text = 'a,b\r\nc,d\r\n'
  assert.equal(detectLineEnding(text), '\r\n')
  const g = parseCsv(text)
  assert.deepEqual(g, [['a','b'],['c','d']])
  const s = serializeCsv(g, { lineEnding: '\r\n' })
  assert.ok(s.includes('\r\n'))
})
ok('LF detect',()=>{
  assert.equal(detectLineEnding('a,b\nc,d\n'), '\n')
})
ok('quoted newline inside field',()=>{
  const text = 'a,"b\nc",d\n'
  const g = parseCsv(text)
  assert.deepEqual(g, [['a','b\nc','d']])
})
ok('quoted comma inside field',()=>{
  const g = parseCsv('"a,b",c\n')
  assert.deepEqual(g, [['a,b','c']])
})
ok('doubled quote',()=>{
  const g = parseCsv('"a""b",c\n')
  assert.deepEqual(g, [['a"b','c']])
})

// TSV paste
ok('TSV paste basic',()=>{
  const region = parseTsv('a\tb\nc\td')
  assert.deepEqual(region, [['a','b'],['c','d']])
})
ok('TSV empty',()=>{
  assert.deepEqual(parseTsv(''), [[]])
})
ok('TSV quoted tab',()=>{
  const region = parseTsv('"a\tb"\tc\n')
  // quoted tab inside field
  assert.equal(region[0][0], 'a\tb')
})
ok('TSV roundtrip',()=>{
  const grid = [['a','b,c'],['d\ne','f']]
  const tsv = serializeTsv(grid)
  const g2 = parseTsv(tsv)
  assert.deepEqual(g2, grid)
})

// region
ok('getRegion',()=>{
  const g = [['a','b','c'],['d','e','f']]
  assert.deepEqual(getRegion(g,0,0,1,1), [['a','b'],['d','e']])
})
ok('setRegion expand',()=>{
  const g = [['a','b'],['c','d']]
  const n = setRegion(g, 1, 1, [['X','Y'],['Z','W']])
  assert.equal(n[1][1],'X'); assert.equal(n[2][2],'W'); assert.equal(n.length,3); assert.equal(n[0].length,3)
})
ok('setRegion overwrite',()=>{
  const g = [['a','b'],['c','d']]
  const n = setRegion(g, 0,0, [['x']])
  assert.equal(n[0][0],'x'); assert.equal(n[0][1],'b')
})

// row/col ops
ok('insertRowAt middle',()=>{
  const g = [['a','b'],['c','d']]
  const n = insertRowAt(g,1)
  assert.deepEqual(n, [['a','b'],['',''],['c','d']])
})
ok('insertRowAt bounds',()=>{
  const g = [['a']]
  assert.equal(insertRowAt(g,-5).length,2)
  assert.equal(insertRowAt(g,99).length,2)
})
ok('deleteRowAt',()=>{
  const g = [['a'],['b'],['c']]
  assert.deepEqual(deleteRowAt(g,1), [['a'],['c']])
})
ok('deleteRowAt single -> null',()=>{
  assert.equal(deleteRowAt([['a']],0), null)
})
ok('insertColAt',()=>{
  const g = [['a','b'],['c','d']]
  const n = insertColAt(g,1)
  assert.deepEqual(n, [['a','','b'],['c','','d']])
})
ok('deleteColAt',()=>{
  const g = [['a','b','c']]
  assert.deepEqual(deleteColAt(g,1), [['a','c']])
})
ok('deleteColAt single -> null',()=>{
  assert.equal(deleteColAt([['a']],0), null)
})
ok('deleteColAt pads ragged',()=>{
  const g = [['a','b'],['c']]
  const n = deleteColAt(g,0)
  assert.deepEqual(n, [['b'],['']]) // second row padded then delete
})

ok('gridFromDraft/draft roundtrip',()=>{
  const columns=['h1','h2']; const rows=[['a','b'],['c','d']]
  const grid = gridFromDraft(columns, rows)
  const d = draftFromGrid(grid)
  assert.deepEqual(d.columns, columns); assert.deepEqual(d.rows, rows)
})
ok('normalizeGrid pads',()=>{
  assert.deepEqual(normalizeGrid([['a','b'],['c']]), [['a','b'],['c','']])
})

// perf 1000x20 relaxed <1s
ok('perf 1000x20 serialize+parse',()=>{
  const grid = Array.from({length:1000},(_,r)=> Array.from({length:20},(_,c)=> `r${r}c${c}`))
  const t0 = Date.now()
  const s = serializeCsv(grid)
  const g2 = parseCsv(s)
  const dt = Date.now()-t0
  assert.equal(g2.length, 1000); assert.equal(g2[0].length, 20)
  assert.ok(dt < 1000, `too slow ${dt}ms`)
})

ok('moveRowAt middle',()=>{ const g=[['a'],['b'],['c']]; assert.deepEqual(moveRowAt(g,0,1), [['b'],['a'],['c']]) })
ok('moveRowAt to end',()=>{ const g=[['a'],['b'],['c']]; assert.deepEqual(moveRowAt(g,0,2), [['b'],['c'],['a']]) })
ok('moveRowAt no-op same index',()=>{ const g=[['a'],['b']]; const n=moveRowAt(g,1,1); assert.deepEqual(n,g); assert.notEqual(n,g); assert.notEqual(n[0],g[0]) })
ok('moveRowAt out-of-range returns equal grid',()=>{ const g=[['a'],['b']]; assert.deepEqual(moveRowAt(g,5,0), g); assert.deepEqual(moveRowAt(g,-1,0), g); const n=moveRowAt(g,5,0); assert.notEqual(n,g) })
ok('moveColAt middle',()=>{ const g=[['a','b','c'],['d','e','f']]; assert.deepEqual(moveColAt(g,0,1), [['b','a','c'],['e','d','f']]) })
ok('mutation: swapping two distinct rows changes order',()=>{ const g=[['a'],['b'],['c']]; const n=moveRowAt(g,0,2); assert.deepEqual(n, [['b'],['c'],['a']]); assert.deepEqual(g, [['a'],['b'],['c']]) })

// mutation: missing quote escaping must fail this check
ok('mutation: doubled quote required',()=>{
  const s = serializeCsv([['a"b']])
  // if csvEscapeCell forgot to double quotes, parse would split
  assert.ok(s.includes('""'), 'must double quotes')
  const g = parseCsv(s)
  assert.equal(g[0][0], 'a"b')
})

console.log(`\n${pass} pass, ${fail} fail`)
if(fail) process.exit(1)
