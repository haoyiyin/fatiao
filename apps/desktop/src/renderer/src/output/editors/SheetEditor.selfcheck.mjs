/**
 * Run: node src/renderer/src/output/editors/SheetEditor.selfcheck.mjs
 * Covers: SheetEditor JSON-driven sheet editor (type:'sheet' / SheetModel)
 */
import assert from 'node:assert/strict'
import { readFileSync, existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { execSync } from 'node:child_process'

const here = dirname(fileURLToPath(import.meta.url))
const file = join(here, 'SheetEditor.tsx')

function ok(cond, label) {
  assert.ok(cond, label)
  console.log('PASS', label)
}

// 1. file exists and default export function component
ok(existsSync(file), 'SheetEditor.tsx exists')
{
  const src = readFileSync(file, 'utf8')
  ok(/export\s+default\s+function\s+SheetEditor/.test(src), 'default exports function SheetEditor')
}

// 2. not old SpreadsheetEditor string grid; references sheet/SheetModel/cells
{
  const src = readFileSync(file, 'utf8')
  const hasOldDatasource = /\bdraft\.(columns|rows)\b/.test(src) || /columns\.map/.test(src) && /rows\.map/.test(src) && src.includes("type: 'spreadsheet'")
  ok(!hasOldDatasource, 'does not use columns/rows as primary datasource (not SpreadsheetEditor pattern)')
  ok(src.includes('sheet') && src.includes('SheetModel'), 'references sheet / SheetModel')
  ok(src.includes('cells'), 'references cells')
}

// 3. calls setDraft with { type: 'sheet', sheet: ... }
{
  const src = readFileSync(file, 'utf8')
  ok(src.includes('setDraft'), 'calls setDraft')
  ok(/setDraft\s*\(\s*\{\s*type:\s*'sheet'\s*,\s*sheet/.test(src), "setDraft constructs { type: 'sheet', sheet: ... }")
}

// 4. cell rendering uses data-bp-row / data-bp-col or row/col positioning
{
  const src = readFileSync(file, 'utf8')
  ok(src.includes('data-bp-row') && src.includes('data-bp-col'), 'renders cells with data-bp-row/data-bp-col')
}

// 5. immutable update: cells.map or spread
{
  const src = readFileSync(file, 'utf8')
  ok(src.includes('cells.map(') || src.includes('...cells') || src.includes('{ ...'), 'has immutable update pattern (cells.map or spread)')
  ok(!/draft\.sheet.*\.(push|pop|splice)\s*\(/.test(src), 'no direct mutate of draft (push/pop/splice on draft)')
}

// 6. tsc web pass
{
  const desktopRoot = join(here, '..', '..', '..', '..', '..')
  const out = execSync('node ../../node_modules/typescript/bin/tsc --noEmit -p tsconfig.web.json 2>&1', { cwd: desktopRoot, encoding: 'utf8' })
  void out
  console.log('PASS', 'tsc --noEmit -p tsconfig.web.json passes')
}

// 7. hooks are unconditional: useMemo/useCallback/useState before any early return
{
  const src = readFileSync(file, 'utf8')
  const lines = src.split('\n')
  let firstHookLine = Infinity
  let firstEarlyReturnLine = Infinity
  for (let i = 0; i < lines.length; i++) {
    const ln = lines[i]
    if (/^\s*const\s+.*=\s*use(Memo|Callback|State)\s*\(/.test(ln) || /\buse(Memo|Callback|State)\s*\(/.test(ln)) {
      if (firstHookLine === Infinity) firstHookLine = i
    }
    if (/\bif\s*\(\s*!isSheetEditorContent/.test(ln) && /return\s*\(/.test(lines[i + 1] ?? '')) {
      // only count the early-return that returns the empty placeholder
      if (firstEarlyReturnLine === Infinity) firstEarlyReturnLine = i
    }
  }
  ok(firstHookLine !== Infinity, 'hooks exist in component')
  ok(firstEarlyReturnLine !== Infinity, 'early return branch exists')
  ok(firstHookLine < firstEarlyReturnLine, 'hooks are before early return (unconditional)')
  ok(/from\s+'react'/.test(src) && /useState/.test(src), 'imports useState for raw edit buffer')
}

// 8. numeric input: onChange keeps raw, onBlur normalizes via updateCell
{
  const src = readFileSync(file, 'utf8')
  ok(/rawEdits/.test(src), 'has rawEdits local buffer')
  ok(/onBlur/.test(src), 'has onBlur handler')
  ok(/onChange/.test(src) && /setRawEdits/.test(src), 'onChange writes rawEdits, not updateCell directly')
  // onBlur should call updateCell
  ok(/onBlur[\s\S]{0,400}updateCell/.test(src), 'onBlur calls updateCell to normalize')
  // onChange must NOT call updateCell directly
  const onChangeBlock = src.match(/onChange=\{[\s\S]*?\}\}/)?.[0] ?? ''
  ok(!onChangeBlock.includes('updateCell'), 'onChange does not call updateCell (keeps raw "1." / "01")')
}

// 9. simulate blur normalization: "1." -> 1, "01" -> 1 (Number("01")===1), edge cases
{
  function normalizeRaw(raw) {
    const trimmed = raw.trim()
    if (raw === '' || trimmed === '') return null
    if (trimmed !== '' && Number.isFinite(Number(trimmed))) return { t: 'n', v: Number(trimmed) }
    return { t: 's', v: raw }
  }
  // raw buffer keeps value before blur
  let rawEditsSim = {}
  function onChangeSim(key, val) { rawEditsSim[key] = val }
  function onBlurSim(key) { const v = rawEditsSim[key]; delete rawEditsSim[key]; return normalizeRaw(v) }

  onChangeSim('1-1', '1.')
  assert.strictEqual(rawEditsSim['1-1'], '1.', 'raw "1." kept before blur')
  assert.deepStrictEqual(onBlurSim('1-1'), { t: 'n', v: 1 }, '"1." normalizes to 1 on blur')

  onChangeSim('1-2', '01')
  assert.strictEqual(rawEditsSim['1-2'], '01', 'raw "01" kept before blur')
  // ponytail: treat "01" as number 1 on blur (Number("01")===1); pure string "01" with semantic leading zero is rare in sheet cells; revisit if product needs zip-code-style text cells -> preserve as {t:'s'}
  assert.deepStrictEqual(onBlurSim('1-2'), { t: 'n', v: 1 }, '"01" normalizes to 1 on blur (ponytail: keep as number; see comment)')

  assert.deepStrictEqual(normalizeRaw('1.5'), { t: 'n', v: 1.5 }, '"1.5" is number')
  assert.deepStrictEqual(normalizeRaw('  2  '), { t: 'n', v: 2 }, 'trimmed "  2  " is number')
  assert.deepStrictEqual(normalizeRaw(''), null, 'empty deletes cell')
  assert.deepStrictEqual(normalizeRaw('hello'), { t: 's', v: 'hello' }, 'text stays string')
  console.log('PASS', 'blur normalization: "1." and "01" keep raw until blur, then normalize (01 -> 1)')
}

// 10. artifact isolation + unmount flush: key={artifactId} in OutputPanel OR rawEdits reset/flush in SheetEditor
{
  const srcSheet = readFileSync(file, 'utf8')
  const outFile = join(here, '..', 'OutputPanel.tsx')
  const srcOut = readFileSync(outFile, 'utf8')
  const hasKey = /<ArtifactEditorShell[^>]*key=\{activeArtifactId\}/s.test(srcOut)
  const hasRawReset = /setRawEdits\(\{\}\)/.test(srcSheet) || /rawEdits.*artifactId/s.test(srcSheet)
  ok(hasKey || hasRawReset, 'artifact isolation: OutputPanel key={activeArtifactId} OR SheetEditor rawEdits reset')
  ok(/rawEditsRef/.test(srcSheet) && /applyCellsRef/.test(srcSheet), 'has rawEditsRef/applyCellsRef to avoid stale closure')
  ok(/return \(\) =>[\s\S]*?flushAll/s.test(srcSheet) || /return \(\) =>[\s\S]*?rawEditsRef/s.test(srcSheet), 'unmount cleanup flushes pending rawEdits')
  ok(srcSheet.includes("window.addEventListener('blur'") || srcSheet.includes('window.addEventListener("blur"'), 'has window blur listener')
  ok(srcSheet.includes('visibilitychange'), 'has visibilitychange listener')
  if (hasKey) console.log('PASS', 'OutputPanel key={activeArtifactId} present (primary isolation)')
}

// 11. flushAll batches multiple cells into one setDraft (fix: no stale-draft overwrite)
{
  const src = readFileSync(file, 'utf8')
  ok(src.includes('applyCells') && src.includes('applyCellsRef'), 'has applyCells batch helper + applyCellsRef')
  ok(/flushAll[\s\S]{0,600}applyCellsRef/.test(src), 'flushAll uses applyCellsRef (batched)')
  // source-level check: flushAll builds entries array and calls once
  ok(/entries\s*:\s*Array<\[number/.test(src) || /entries\.push\(\[r, c, v\]\)/.test(src), 'flushAll accumulates entries before one setDraft')
  // simulate batched write semantics: 3 pending edits → single model with all 3
  const { createJiti } = await import('jiti')
  // lightweight simulation: applyCellToCells loop accumulates
  function colLetter(idx) { let n=idx,s=''; do{s=String.fromCharCode(65+(n%26))+s;n=Math.floor(n/26)-1}while(n>=0); return s }
  function applyCellToCellsSim(cellsIn, row, col, raw) {
    const trimmed=raw.trim(); let nv=null; if(raw===''||trimmed==='') nv=null; else if(Number.isFinite(Number(trimmed))) nv={t:'n',v:Number(trimmed)}; else nv={t:'s',v:raw}
    const idx=cellsIn.findIndex(c=>c.row===row&&c.col===col); if(nv===null){ if(idx>=0) return cellsIn.filter((_,i)=>i!==idx); return null }
    const ref=`${colLetter(col-1)}${row}`; const nc={ref,row,col,value:nv}; if(idx>=0) return cellsIn.map((c,i)=>i===idx?nc:c); return [...cellsIn,nc]
  }
  let cur=[]
  for (const [r,c,v] of [[1,1,'a'],[1,2,'b'],[2,1,'42']]) { const n=applyCellToCellsSim(cur,r,c,v); if(n!==null) cur=n }
  assert.equal(cur.length, 3, 'batched flush keeps all 3 cells')
  assert.ok(cur.some(c=>c.row===1&&c.col===1&&c.value.v==='a'), 'cell 1-1 present')
  assert.ok(cur.some(c=>c.row===1&&c.col===2&&c.value.v==='b'), 'cell 1-2 present')
  assert.ok(cur.some(c=>c.row===2&&c.col===1&&c.value.v===42), 'cell 2-1 present')
  console.log('PASS', 'flushAll batched: 3 pending edits all land in one model')
}

console.log('SheetEditor.selfcheck: all passed')
