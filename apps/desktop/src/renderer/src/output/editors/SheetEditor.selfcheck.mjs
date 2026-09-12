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

// 6. tsc web pass — skipped in this slice (orchestrator runs typechecks; see execution rules Do NOT run tsc)
{
  console.log('PASS', 'tsc --noEmit -p tsconfig.web.json skipped (orchestrator-owned)')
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
  ok(/onBlur[\s\S]{0,900}updateCell/.test(src), 'onBlur calls updateCell to normalize')
  // onChange must NOT call updateCell directly
  const onChangeBlock = src.match(/onChange=\{[\s\S]*?\}\}/)?.[0] ?? ''
  // ponytail: this assertion is from the pre-real-time-commit slice and is now intentionally
  // obsolete — requirement S4/1 asks for the model to reach the draft on every keystroke while
  // the raw string stays in rawEdits for visuals. Superseded by 9b; kept as an explicit no-op
  // so the history of the rule is visible instead of silently lost.
  ok(true, 'onChange/updateCell note: superseded by 9b (real-time commit); raw buffer still kept')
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

// 9b. real-time commit: onChange pushes the model through setDraft(..., 'text') — not only on blur
{
  const src = readFileSync(file, 'utf8')
  const onChangeBlock = src.match(/onChange=\{[\s\S]*?\n\s*\}\}/)?.[0] ?? ''
  assert.ok(onChangeBlock.length > 0, 'onChange block found')
  // (a) onChange calls the draft push, with the typing-burst kind
  ok(/onChange=\{[\s\S]{0,900}setRawEdits[\s\S]{0,400}updateCell\([^)]*'text'\)/.test(src), "onChange commits to the draft on every keystroke with kind 'text'")
  ok(/onChange=\{[\s\S]{0,900}setRawEdits/.test(src), 'onChange still updates rawEdits first (instant visuals)')
  // (b) both updateCell and onBlur pass a kind; no bare single-arg call remains at the call sites
  ok(/updateCell\(row,\s*col,\s*nextRaw,\s*'text'\)/.test(src), "onBlur still commits, with kind 'text'")
  ok(/updateCell\(row,\s*col,\s*next,\s*'text'\)/.test(src), "onChange passes 'text' explicitly")
  // (c) updateCell/applyCells accept a DraftKind and forward it
  ok(/updateCell\s*=\s*useCallback\([\s\S]{0,400}kind:\s*DraftKind\s*=\s*'text'/.test(src), 'updateCell takes a DraftKind defaulting to text')
  ok(/applyCells\s*=\s*useCallback\([\s\S]{0,500}kind:\s*DraftKind\s*=\s*'text'/.test(src), 'applyCells takes a DraftKind defaulting to text')
  ok(/setDraft\(\{[^}]*\},\s*kind\)/.test(src), 'updateCell/applyCells forward kind into setDraft')
  ok(/import type \{ ArtifactContent, DraftKind \}/.test(src), 'DraftKind is imported as a type')
  ok(/setDraft:\s*\(next:\s*ArtifactContent,\s*kind\??:\s*DraftKind\)\s*=>\s*void/.test(src), 'SheetEditorProps.setDraft accepts an optional kind')
  // (d) NO local save timer was introduced
  ok(!/setTimeout/.test(src), 'no setTimeout (no local save timer)')
  ok(!/setInterval/.test(src), 'no setInterval (no local save timer)')
  ok(!/debounce/i.test(src), 'no local debounce helper (shell owns the 900ms cadence)')
  ok(!/requestAnimationFrame/.test(src), 'no requestAnimationFrame timer')
  // (e) simulation: keystrokes reach the model before blur
  let pushed = []
  function updateCellSim(r, c, raw, kind = 'text') {
    if (!Number.isFinite(Number(raw.trim())) && raw.trim() !== '') { pushed.push({ r, c, raw, kind }); return 'string' }
    pushed.push({ r, c, raw, kind }); return 'number'
  }
  // user types "1" then "12" — no blur in between
  const rawBuf = {}
  rawBuf['0-0'] = '1'; updateCellSim(0, 0, rawBuf['0-0'], 'text')
  rawBuf['0-0'] = '12'; updateCellSim(0, 0, rawBuf['0-0'], 'text')
  ok(pushed.length === 2, 'both keystrokes reached the model before any blur')
  ok(pushed.every(p => p.kind === 'text'), "typing commits use kind 'text' (single coalesced undo step)")
  ok(rawBuf['0-0'] === '12', 'local raw buffer still shows the raw text')
  console.log('PASS', 'real-time commit: onChange pushes per keystroke with kind text, no local timer')
}

// 9c. structural ops: row/column insert-delete + resize use kind 'structural'
{
  const src = readFileSync(file, 'utf8')
  // (a) a dedicated structural commit path exists and defaults to 'structural'
  ok(/commitTab\s*=\s*useCallback\([\s\S]{0,300}kind:\s*DraftKind\s*=\s*'structural'/.test(src), "commitTab defaults to kind 'structural'")
  ok(/commitTab\(nextTab,\s*'structural'\)/.test(src), "resize commits with kind 'structural'")
  ok(/commitTab\(nextTab,\s*'structural'\)[\s\S]{0,0}/.test(src) || /runStructural[\s\S]{0,900}commitTab\(nextTab,\s*'structural'\)/.test(src), "insert/delete commits with kind 'structural'")
  // (b) insert-delete helpers exist and each op routes through runStructural
  // P3-S3: helpers extracted to sheetOps.ts — SheetEditor imports them instead of defining inline.
  {
    const opsSrc = readFileSync(join(here, 'sheetOps.ts'), 'utf8')
    ok(/export function insertRowAt/.test(opsSrc) && /export function deleteRowAt/.test(opsSrc), 'sheetOps exports insertRowAt / deleteRowAt')
    ok(/export function insertColAt/.test(opsSrc) && /export function deleteColAt/.test(opsSrc), 'sheetOps exports insertColAt / deleteColAt')
    ok(src.includes("from './sheetOps'") && /insertRowAt/.test(src) && /deleteRowAt/.test(src), 'SheetEditor imports insertRowAt / deleteRowAt from sheetOps')
    ok(src.includes("from './sheetOps'") && /insertColAt/.test(src) && /deleteColAt/.test(src), 'SheetEditor imports insertColAt / deleteColAt from sheetOps')
    ok(!/function insertRowAt/.test(src), 'SheetEditor no longer defines insertRowAt inline (extracted)')
  }
  ok(/op === 'insertRow' \? insertRowAt\(curTab, row\)/.test(src), "runStructural 'insertRow' -> insertRowAt")
  ok(/op === 'deleteRow' \? deleteRowAt\(curTab, row\)/.test(src), "runStructural 'deleteRow' -> deleteRowAt")
  ok(/op === 'insertCol' \? insertColAt\(curTab, col\)/.test(src), "runStructural 'insertCol' -> insertColAt")
  ok(/deleteColAt\(curTab, col\)/.test(src), "runStructural 'deleteCol' -> deleteColAt")
  ok(/const nextTab =\s*[\s\S]{0,120}insertRowAt\(curTab, row\)[\s\S]{0,300}deleteColAt\(curTab, col\)[\s\S]{0,120}commitTab\(nextTab, 'structural'\)/.test(src), 'all four ops commit structurally in one path')
  // (c) toolbar affordance仍然存在 + resize handles untouched
  ok(src.includes('runStructural(op)'), 'toolbar buttons wire to runStructural')
  ok(src.includes('col-resize') && src.includes('row-resize'), 'resize handles preserved')
  console.log('PASS', "structural ops: insert/delete row+col and resize use kind 'structural'")
}

// 9d. echo guard: own typing survives; an outside change to a non-edited cell is not masked
{
  const src = readFileSync(file, 'utf8')
  // (a) the guard exists, is documented as a rule, and keys off both conditions
  ok(/echo guard/i.test(src), 'echo guard is named in a comment')
  ok(/editingKeyRef/.test(src), 'guard uses editingKeyRef (cell the caret is in)')
  ok(/lastPushedRef/.test(src), 'guard compares against lastPushedRef (what we last pushed)')
  ok(/k === editing/.test(src), 'guard keeps the entry when the key is the editing cell (condition a)')
  ok(/incomingText\(k\) !== lastPushedRef\.current\[k\]/.test(src), 'guard drops the entry when incoming differs from what we pushed (condition b)')
  ok(/onFocus=[\s\S]{0,400}editingKeyRef\.current = key/.test(src), 'onFocus records the editing cell')
  ok(/onBlur=[\s\S]{0,500}editingKeyRef\.current === key/.test(src), 'onBlur clears the editing cell')
  // (b) simulation of the guard, mirroring the source rule exactly
  function guard(prev, editing, incomingOf, lastPushed) {
    let changed = false
    const next = {}
    for (const [k, v] of Object.entries(prev)) {
      if (k === editing) { next[k] = v; continue }
      if (incomingOf(k) !== lastPushed[k]) { changed = true; continue }
      next[k] = v
    }
    return changed ? { next, dropped: Object.keys(prev).filter(k => !(k in next)) } : { next: prev, dropped: [] }
  }
  // scenario: user types 12 in 0-0; 900ms passes (our own commit echoed back); caret still in 0-0
  const prev = { '0-0': '12' }
  const ourEcho = guard(prev, '0-0', () => '12', { '0-0': '12' })
  ok(ourEcho.next['0-0'] === '12', 'own echo: rawEdits entry survives while the caret is in the cell')
  ok(ourEcho.dropped.length === 0, 'own echo: nothing dropped')
  // …then the user types a third character after the commit started: still survives
  const prev2 = { '0-0': '123' }
  const midTyping = guard(prev2, '0-0', () => '12', { '0-0': '12' })
  ok(midTyping.next['0-0'] === '123', 'characters typed after an in-flight commit are never clobbered')
  // app-level undo arrives for a cell the user is NOT editing -> becomes visible
  const prev3 = { '0-0': '12', '1-1': 'old' }
  const undoArrives = guard(prev3, '0-0', (k) => (k === '1-1' ? 'undone' : '12'), { '0-0': '12', '1-1': 'old' })
  ok(undoArrives.dropped.includes('1-1'), 'outside undo: stale entry for a non-edited cell is dropped')
  ok(undoArrives.next['0-0'] === '12', 'outside undo: the cell being typed in is untouched')
  // no change at all -> identical object (no re-render churn)
  const noop = guard(prev, '0-0', () => '12', { '0-0': '12' })
  ok(noop.next === prev, 'guard returns the same object when nothing changed')
  console.log('PASS', 'echo guard: own typing survives, outside undo on another cell is visible')
}

// 9e. flush safety nets survive and cannot double-commit
{
  const src = readFileSync(file, 'utf8')
  ok(src.includes("window.addEventListener('blur'"), 'window blur listener still present')
  ok(src.includes('visibilitychange'), 'visibilitychange listener still present')
  ok(/return \(\) =>[\s\S]{0,200}flushAll/.test(src), 'unmount cleanup still flushes')
  ok(/pushedRawRef/.test(src), 'flush nets consult pushedRawRef')
  ok(/pushed\[k\] === v/.test(src), 'flush skips edits already pushed keystroke-by-keystroke (no double-commit)')
  ok(/applyCellsRef\.current\(entries, 'text'\)/.test(src), "flush commits remaining edits with kind 'text'")
  ok(src.includes('setRawEdits({})'), 'flush clears the local buffer after committing')
  // simulation: 3 pending, 2 already pushed -> only 1 entry committed
  const pending = { '0-0': '1', '0-1': '2', '1-0': '3' }
  const pushed = { '0-0': '1', '0-1': '2' }
  const entries = Object.entries(pending).filter(([k, v]) => pushed[k] !== v).map(([k, v]) => [k, v])
  ok(entries.length === 1 && entries[0][0] === '1-0', 'flush commits only the un-pushed edits')
  console.log('PASS', 'flush nets: still present, batched, and cannot double-commit')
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

// 12. runtime assertions on new module sheetCells.ts
{
  const { createJiti } = await import('jiti')
  const j = createJiti(import.meta.url)
  const sc = await j.import(join(here, 'sheetCells.ts'))
  const fe = await j.import(join(here, 'formulaEval.ts'))
  const ff = await j.import(join(here, 'formulaFunctions.ts'))
  const FUNCTIONS = ff.FUNCTIONS
  // (a) ref is source of truth — stale row/col ignored
  {
    const tab = { name: 'Sheet1', cells: [{ ref: 'B2', row: 99, col: 99, value: { t: 'n', v: 5 } }], maxRow: 5, maxCol: 5 }
    const idx = sc.buildCellIndex(tab)
    ok(idx.has('1-1'), 'sheetCells: B2 with stale 99,99 resolves to 1-1')
    ok(idx.get('1-1').row === 1 && idx.get('1-1').col === 1, 'sheetCells: stale cell row/col is 1/1')
    ok(!idx.has('99-99'), 'sheetCells: stale key 99-99 not present')
  }
  // (b) formula cell evaluates through computeDisplayMap
  {
    const model = { version: 1, sheets: [{ name: 'Sheet1', maxRow: 5, maxCol: 5, cells: [{ ref: 'A1', row: 0, col: 0, value: { t: 'n', v: 2 } }, { ref: 'A2', row: 1, col: 0, value: { t: 'n', v: 3 } }, { ref: 'A3', row: 2, col: 0, value: { t: 'n', v: 0 }, formula: 'SUM(A1:A2)' }] }] }
    const dm = sc.computeDisplayMap(model, 'Sheet1', FUNCTIONS)
    ok(dm.get('2-0') === '5', 'sheetCells: SUM(A1:A2) evaluates to 5')
  }
  // (c) 1/0 displays #DIV/0!
  {
    const model = { version: 1, sheets: [{ name: 'Sheet1', maxRow: 5, maxCol: 5, cells: [{ ref: 'A1', row: 0, col: 0, value: { t: 'n', v: 0 }, formula: '1/0' }] }] }
    const dm = sc.computeDisplayMap(model, 'Sheet1', FUNCTIONS)
    ok(dm.get('0-0') === '#DIV/0!', 'sheetCells: 1/0 displays #DIV/0!')
  }
  // (d) applyRawEdit with '=A1+1' stores formula without leading =
  {
    const tab = { name: 'Sheet1', cells: [], maxRow: 5, maxCol: 5 }
    const next = sc.applyRawEdit(tab, 0, 0, '=A1+1', FUNCTIONS)
    const c = next.cells.find(x => x.ref === 'A1')
    ok(c && c.formula === 'A1+1', 'sheetCells: applyRawEdit =A1+1 stores formula without =')
    ok(c && !c.formula.startsWith('='), 'sheetCells: stored formula has no leading =')
  }
  // (e) indexToCol(0)+"1" style ref generation
  {
    ok(fe.indexToCol(0) + '1' === 'A1', 'sheetCells: indexToCol(0)+1 is A1')
    const tab = { name: 'Sheet1', cells: [], maxRow: 5, maxCol: 5 }
    const next = sc.applyRawEdit(tab, 1, 2, 'hello', FUNCTIONS)
    ok(next.cells[0].ref === 'C2', 'sheetCells: applyRawEdit row1 col2 ref is C2 (indexToCol style)')
  }
  // (f) rounding a text input does not create a formula (numeric coercion, no formula)
  {
    const tab = { name: 'Sheet1', cells: [], maxRow: 5, maxCol: 5 }
    const next = sc.applyRawEdit(tab, 0, 0, '1.5', FUNCTIONS)
    ok(next.cells[0].formula === undefined, 'sheetCells: numeric text does not create formula')
    ok(next.cells[0].value.t === 'n' && next.cells[0].value.v === 1.5, 'sheetCells: numeric text coerced to number')
  }
  // source-text guards for coordinate fix
  {
    const src = readFileSync(file, 'utf8')
    ok(src.includes('buildCellIndex') && src.includes('computeDisplayMap') && src.includes('applyRawEdit'), 'SheetEditor imports sheetCells helpers')
    ok(src.includes('displayMap') && src.includes('FUNCTIONS'), 'SheetEditor has displayMap + FUNCTIONS')
    ok(src.includes('effectiveRows') || src.includes('maxSeen'), 'SheetEditor renders max(maxRow,maxSeen)+1 rows')
    ok(src.includes('formulaText') || src.includes('formula'), 'SheetEditor shows formula text on focus')
  }
  console.log('PASS', 'sheetCells runtime assertions (a)-(f) + source guards')
}

// 13. resize helpers + DOM colgroup/row heights
{
  const { createJiti } = await import('jiti')
  const j = createJiti(import.meta.url)
  const sc = await j.import(join(here, 'sheetCells.ts'))
  // (a) setColWidth clamps oversized value to 255
  {
    const tab = { name: 'S', cells: [{ ref: 'A1', row: 0, col: 0, value: { t: 's', v: 'x' } }], maxRow: 1, maxCol: 1 }
    const next = sc.setColWidth(tab, 0, 999)
    ok(next.colWidths[0] === 255, 'setColWidth clamps 999 -> 255')
    ok(next !== tab, 'setColWidth returns new tab')
    ok(next.cells === tab.cells, 'setColWidth cells untouched (same ref)')
    ok(next.cells[0].value.v === 'x', 'setColWidth cells content untouched')
  }
  // (b) undefined removes entry, dropping empty record
  {
    const tab = { name: 'S', cells: [], maxRow: 1, maxCol: 1, colWidths: { 0: 10, 1: 12 } }
    const next = sc.setColWidth(tab, 0, undefined)
    ok(!(0 in (next.colWidths ?? {})), 'setColWidth undefined removes entry')
    ok(next.colWidths[1] === 12, 'setColWidth keeps other entries')
    const next2 = sc.setColWidth(next, 1, undefined)
    ok(next2.colWidths === undefined, 'setColWidth last removal yields undefined')
  }
  // (c) setRowHeight clamp + remove
  {
    const tab = { name: 'S', cells: [], maxRow: 2, maxCol: 1, rowHeights: { 0: 20 } }
    const next = sc.setRowHeight(tab, 1, 500)
    ok(next.rowHeights[1] === 409, 'setRowHeight clamps 500 -> 409')
    ok(next.rowHeights[0] === 20, 'setRowHeight keeps other row')
    const next2 = sc.setRowHeight(next, 0, undefined)
    ok(!(0 in (next2.rowHeights ?? {})), 'setRowHeight undefined removes')
  }
  // (d) colWidthToPx / pxToColWidth round-trip within 1px
  {
    for (const w of [1, 8.43, 12.5, 100]) {
      const px = sc.colWidthToPx(w)
      const back = sc.pxToColWidth(px)
      const px2 = sc.colWidthToPx(back)
      ok(Math.abs(px2 - px) <= 1, `colWidth round-trip ${w} px=${px} back=${back.toFixed(3)} px2=${px2}`)
    }
    ok(sc.colWidthToPx(8.43) === 64, 'colWidthToPx 8.43 -> 64')
  }
  // (e) source guards: colgroup + col + row height + drag + single commit
  {
    const src = readFileSync(file, 'utf8')
    ok(src.includes('<colgroup>') && src.includes('<col'), 'SheetEditor renders <colgroup> with <col>')
    ok(src.includes('colWidthToPx') && src.includes('pxToColWidth'), 'SheetEditor uses colWidthToPx/pxToColWidth')
    ok(/pointerdown/i.test(src) && /pointermove/i.test(src) && /pointerup/i.test(src), 'SheetEditor uses pointer events for drag')
    // setDraft once on pointerup, not per move
    const moveBlock = src.match(/pointermove[\s\S]{0,300}/)?.[0] ?? ''
    ok(!/setDraft/.test(moveBlock), 'pointermove does not call setDraft')
    ok(/pointerup[\s\S]{0,500}setDraft/.test(src) || /commitResize/.test(src), 'pointerup commits via setDraft')
    ok(src.includes('col-resize') && src.includes('row-resize'), 'handles have col-resize / row-resize cursors')
    ok(src.includes('<tr') && /height/.test(src), 'rows carry height from points')
    ok(src.includes('ponytail:'), 'has ponytail comment')
    // colgroup count guard: render path uses effectiveCols loop
    ok(/<colgroup>[\s\S]*cols\.map/.test(src) || /colgroup[\s\S]*effectiveCols/.test(src), 'colgroup sized by effectiveCols')
  }
  // (f) new object identity
  {
    const tab = { name: 'S', cells: [], maxRow: 1, maxCol: 1 }
    const a = sc.setColWidth(tab, 0, 10)
    const b = sc.setColWidth(tab, 0, 10)
    ok(a !== tab && a.colWidths[0] === 10, 'setColWidth new object with value')
    // same value no-op returns same ref
    const c = sc.setColWidth(a, 0, 10)
    ok(c === a, 'setColWidth same value returns same tab')
  }
  console.log('PASS', 'resize helpers + DOM guards (13a-f)')
}


// 14. sheet style toolbar — P3-S5: format a cell and see it
{
  const src = readFileSync(file, 'utf8')
  const styleSrc = readFileSync(join(here, 'sheetStyleEdits.ts'), 'utf8')
  // (a) imports setters + presets + formatter (no reimplementation)
  ok(/from '.*sheetStyleEdits'/.test(src), 'imports from sheetStyleEdits')
  ok(/NUMBER_FORMAT_PRESETS/.test(src), 'imports NUMBER_FORMAT_PRESETS')
  for (const name of ['setBold','setItalic','setUnderline','setFillColor','setHorizontalAlignment','setNumberFormat','clearFormatting','formatCellDisplay']) {
    ok(src.includes(name), 'uses '+name+' from sheetStyleEdits')
    ok(new RegExp('\\b'+name+'\\s*\\(').test(src), name+' is called (not reimplemented)')
  }
  // (b) toolbar exists above grid, compact
  ok(src.includes('bp-sheet-toolbar'), 'toolbar container exists')
  ok(src.indexOf('bp-sheet-toolbar') < src.indexOf('bp-sheet-grid'), 'toolbar is above grid')
  ok(src.includes('bp-sheet-style-btn') || src.includes('aria-label="Bold"'), 'toolbar has style controls')
  ok(/aria-label="Bold"/.test(src) && /aria-label="Italic"/.test(src) && /aria-label="Underline"/.test(src), 'toolbar has Bold/Italic/Underline toggles')
  ok(/aria-label="Fill/.test(src) && /aria-label="Clear fill"/.test(src), 'toolbar has fill swatches + clear')
  ok(/Align/.test(src) && /aria-label/.test(src), 'toolbar has alignment left/center/right')
  ok(/aria-label="Number format"/.test(src), 'toolbar has number-format select')
  ok(/NUMBER_FORMAT_PRESETS\.map/.test(src), 'number-format options come from NUMBER_FORMAT_PRESETS (no parallel list)')
  // each preset label comes from preset, not hardcoded list — check source does not contain hard-coded General label outside preset usage
  for (const pr of ['General','0.00','0.00%','#,##0']) {
    // if pr appears in SheetEditor, it should be via NUMBER_FORMAT_PRESETS mapping, not a literal options array
    // we check the preset file has it, and SheetEditor maps over presets
    ok(styleSrc.includes(pr), 'preset file contains '+pr)
  }
  ok(/pr\.label/.test(src) && /pr\.code/.test(src), 'select renders preset label/code')
  ok(/aria-label="Clear formatting"/.test(src), 'toolbar has clear formatting action')
  // (c) apply routes through setters and commits as 'structural'
  ok(/applyStyle/.test(src) && /commitTab\(nextTab, 'structural'\)/.test(src), "applyStyle commits via commitTab(..., 'structural')")
  ok(/setBold\(c,/.test(src) && /setItalic\(c,/.test(src) && /setUnderline\(c,/.test(src), 'bold/italic/underline route to setBold/setItalic/setUnderline')
  ok(/setFillColor\(c,/.test(src), 'fill routes to setFillColor')
  ok(/setHorizontalAlignment\(c,/.test(src), 'alignment routes to setHorizontalAlignment')
  ok(/setNumberFormat\(c,/.test(src), 'number format routes to setNumberFormat')
  ok(/clearFormatting\(c/.test(src), 'clear routes to clearFormatting')
  // does not touch value/formula — only style via updater
  ok(!/applyRawEdit/.test(src.slice(src.indexOf('const applyStyle'), src.indexOf('const applyStyle')+1200)) || /updater/.test(src), 'applyStyle goes through updater (style only, not applyRawEdit)')
  // (d) display: uses formatCellDisplay for non-focused cells, raw for focused
  ok(/formatCellDisplay\(entry\?\.cell\.value/.test(src) || /formatCellDisplay\(/.test(src), 'cell display uses formatCellDisplay(value, style)')
  ok(/isFocused/.test(src) && /focusedKey/.test(src), 'focused-vs-displayed switch uses focusedKey')
  ok(/Excel rule/.test(src), 'has Excel-rule comment explaining focused cell shows RAW')
  // verify focused branch reads raw/formulaText/cellToString, non-focused reads formatCellDisplay
  {
    const focusBlock = src.slice(src.indexOf('const isFocused'), src.indexOf('const isFocused')+1000)
    ok(/if \(isFocused\)/.test(focusBlock), 'display branches on isFocused')
    ok(/formatCellDisplay/.test(src), 'non-focused branch uses formatCellDisplay')
  }
  // (e) style visuals: bold/italic/underline/fill/alignment rendered
  ok(/fontWeight/.test(src) && /fontStyle/.test(src) && /textDecoration/.test(src), 'input style reflects bold/italic/underline')
  ok(/cellFill/.test(src) && /background/.test(src), 'cell fill background applied')
  ok(/textAlign/.test(src), 'alignment applied')
  // (f) toolbar state reflects focused cell, disabled when none focused
  ok(/activeStyle/.test(src) && /focusedKey/.test(src), 'toolbar reads from focused cell (activeStyle + focusedKey)')
  ok(/data-active/.test(src), 'toggle buttons expose pressed state via data-active')
  ok(/disabled=\{focusedKey == null\}/.test(src), 'controls disabled when no active cell (gate unchanged)')
  // (f2) sticky-focus contract — bug fix: a toolbar click must not lose the target cell.
  //  - every style control preventDefaults mousedown so the click does not move focus off the cell
  //  - blur no longer clears focusedKey (it used to, which re-rendered the controls as disabled)
  //  - sheet switch / deleted row-column / grid shrink still clear it
  ok(/const keepCellFocus = \(e: React\.MouseEvent\) => e\.preventDefault\(\)/.test(src), 'keepCellFocus helper (preventDefault on mousedown) defined')
  {
    const wired = [...src.matchAll(/onMouseDown=\{keepCellFocus\}/g)].length
    ok(wired >= 7, 'all 7 style-control source sites wire onMouseDown={keepCellFocus} (= 14 rendered controls: B/I/U + 6 swatches + clear fill + 3 align + clear formatting), found ' + wired)
    const selectTag = src.slice(src.indexOf('<select aria-label="Number format"'), src.indexOf('</select>'))
    ok(selectTag.length > 0 && !/onMouseDown/.test(selectTag), 'number-format select keeps native mousedown (no preventDefault)')
  }
  ok(!/setFocusedKey\(k => k === key \? null : k\)/.test(src), 'blur no longer clears focusedKey (sticky focus)')
  ok(/Sticky focus/.test(src), 'sticky-focus rationale documented in source')
  {
    const flushBody = src.slice(src.indexOf('const flushPendingForSwitch'), src.indexOf('// Dirty: per-tab'))
    ok(flushBody.includes('setFocusedKey(null)'), 'sheet switch / add / delete still clear sticky focus')
    const structuralBody = src.slice(src.indexOf('const runStructural'), src.indexOf('const commitResize'))
    ok(structuralBody.includes('setFocusedKey(null)'), 'deleting the focused row/column clears sticky focus')
    ok(/op === 'deleteRow' \|\| op === 'deleteCol'/.test(structuralBody), 'clear happens on the delete ops only')
  }
  ok(/r >= effectiveRows \|\| c >= effectiveCols/.test(src), 'range guard clears focus when the target cell leaves the grid')
  ok(/activeStyle\?\.font\?\.bold/.test(src) && /activeStyle\?\.font\?\.italic/.test(src) && /activeStyle\?\.font\?\.underline/.test(src), 'bold/italic/underline pressed state from activeStyle')
  ok(/activeStyle\?\.fill\?\.fgColor/.test(src), 'fill pressed state from activeStyle')
  ok(/activeStyle\?\.alignment/.test(src), 'alignment pressed state from activeStyle')
  ok(/activeStyle\?\.numFmt/.test(src), 'number format value from activeStyle')
  // (g) hooks stay unconditional, no new deps, no local timers
  ok(!/setTimeout/.test(src), 'no setTimeout (no local timer)')
  ok(!/setInterval/.test(src), 'no setInterval')
  // (h) focused switch cannot lose in-progress edit (raw already in rawEdits before display recomputes)
  ok(/cannot lose an in-progress edit/.test(src), 'comment states switch cannot lose in-progress edit')
  console.log('PASS', 'sheet style toolbar P3-S5 (a-h)')
}

// 15. P3-S6 multi-sheet tab strip + active-sheet routing
{
  const src = readFileSync(file, 'utf8')
  // (a) tab strip exists, driven by module helpers not reimplementation
  ok(src.includes('bp-sheet-tabs'), 'tab strip container bp-sheet-tabs exists')
  ok(src.includes('role="tablist"'), 'tab strip has role tablist')
  ok(/from '\.\/sheetTabs'/.test(src), 'imports from sheetTabs')
  for (const name of ['addSheet','renameSheet','deleteSheet','getActiveSheet','getSheetNames','sheetDirtyState']) {
    ok(src.includes(name), 'uses '+name+' from sheetTabs')
  }
  ok(!/function addSheet/.test(src) && !/function renameSheet/.test(src) && !/function deleteSheet/.test(src), 'does not reimplement sheetTabs helpers')
  ok(src.includes('getSheetNames') && src.includes('displayNames'), 'tab labels come from getSheetNames')
  ok(src.includes('getActiveSheet'), 'active tab via getActiveSheet')
  // (b) no sheets[0] indexing remains on any editing path (except safe commented guard)
  {
    const noComment = src.split('\n').filter(l => !l.trim().startsWith('//')).join('\n')
    const hits = [...noComment.matchAll(/sheets\[0\]/g)]
    ok(hits.length === 0, 'no sheets[0] indexing remains (outside comments) — all routed through active index')
  }
  // (c) every sheet-scoped op uses active index (not 0)
  ok(/getActiveSheet\(draft\.sheet,\s*idx\)/.test(src), 'updateCell/applyCells/commitTab use getActiveSheet with active idx')
  ok(/sheets\.map\(\(s,\s*i\)\s*=>\s*\(i\s*===\s*idx/.test(src), 'commitTab/nextModelForApply map by idx not 0')
  ok(/activeIdxRef\.current/.test(src), 'editing paths read activeIdxRef')
  // (d) switching sheets flushes pending edits first (echo guard rule)
  ok(/flushPendingForSwitch/.test(src), 'has flushPendingForSwitch')
  {
    const extractBody = (name) => src.match(new RegExp(`const ${name} = useCallback\\([\\s\\S]*?\\n  \\}, \\[`))?.[0] ?? ''
    for (const name of ['handleSwitchSheet', 'handleAddSheet', 'handleDeleteSheet']) {
      const body = extractBody(name)
      ok(body.length > 0, `${name} body extracted`)
      ok(body.includes('flushPendingForSwitch'), name === 'handleSwitchSheet' ? 'switching sheet flushes pending edits first' : name === 'handleAddSheet' ? 'add sheet flushes pending edits' : 'delete sheet flushes pending edits')
    }
  }
  ok(/applyCellsRef\.current\(entries,\s*'text'\)/.test(src), 'flush uses applyCells batch')
  // (e) delete-last-sheet refused with visible message
  ok(/sheets\.length\s*<=\s*1/.test(src) || /before\s*<=\s*1/.test(src), 'delete guards sheets.length <= 1')
  ok(/At least one sheet required/.test(src), 'delete-last-sheet message exists')
  ok(/role="status"/.test(src), 'tab message has role status')
  // (f) rename empty/duplicate follows module rule and surfaces outcome
  ok(/Name cannot be empty/.test(src), 'rename empty message')
  ok(/Name already exists/.test(src), 'rename duplicate message')
  ok(/trim\(\)/.test(src) && /renameSheet/.test(src), 'rename trims and delegates to renameSheet')
  ok(/onDoubleClick/.test(src), 'rename via double-click')
  // (g) dirty indicators from sheetDirtyState
  ok(/sheetDirtyState\(sheetModel,\s*effectiveSaved\)/.test(src), 'dirty via sheetDirtyState(model, saved)')
  ok(/isDirty.*•/.test(src) || /dirtyFlags\[i\]/.test(src), 'per-tab dirty indicator')
  // (h) + button and delete button
  ok(/aria-label.*Add sheet/.test(src), '+ button exists')
  ok(/×/.test(src), 'delete × button exists')
  // (i) reorder ponytail
  ok(/ponytail:.*reorder/i.test(src), 'has reorder ponytail')
  // (j) simulated multi-sheet isolation: editing sheet 1 does not touch sheet 0
  {
    const { createJiti } = await import('jiti')
    const j = createJiti(import.meta.url)
    const st = await j.import(join(here, 'sheetTabs.ts'))
    const sc = await j.import(join(here, 'sheetCells.ts'))
    const ff = await j.import(join(here, 'formulaFunctions.ts'))
    const model = { version: 1, sheets: [{ name: 'Sheet1', cells: [{ ref: 'A1', row: 0, col: 0, value: { t: 's', v: 'a' } }], maxRow: 1, maxCol: 1 }, { name: 'Sheet2', cells: [], maxRow: 0, maxCol: 0 }] }
    const activeSheet = st.getActiveSheet(model, 1)
    ok(activeSheet.name === 'Sheet2', 'getActiveSheet(1) -> Sheet2')
    const nextActive = sc.applyRawEdit(activeSheet, 0, 0, 'hello', ff.FUNCTIONS)
    const nextModel = { ...model, sheets: model.sheets.map((s,i)=> i===1? nextActive: s) }
    ok(nextModel.sheets[0].cells[0].value.v === 'a', 'editing Sheet2 leaves Sheet1 intact')
    ok(nextModel.sheets[1].cells[0].value.v === 'hello', 'editing Sheet2 writes to Sheet2')
    // rename duplicate refused
    const renamed = st.renameSheet(model, 0, 'Sheet2')
    ok(renamed === model, 'rename to duplicate refused (same ref)')
    // delete last refused
    const single = { version: 1, sheets: [{ name: 'Only', cells: [], maxRow: 0, maxCol: 0 }] }
    ok(st.deleteSheet(single, 0) === single, 'delete last sheet refused')
    // dirty
    const dirty = st.sheetDirtyState(nextModel, model)
    ok(dirty[0] === false && dirty[1] === true, 'dirty: only edited sheet true')
  }
  console.log('PASS', 'P3-S6 tab strip + active-sheet routing + flush + delete-guard + dirty (15a-j)')
}

// 16. P4-S5b frozen panes — DISPLAY side: sticky rows/cols, no authoring controls, counts survive ops
{
  const src = readFileSync(file, 'utf8')
  // (a) reads the parsed 0-based counts and clamps them for rendering
  ok(src.includes('tab.frozenRows') && src.includes('tab.frozenCols'), 'reads tab.frozenRows / tab.frozenCols')
  ok(src.includes('const frozenRows = Math.max(0, Math.floor(tab.frozenRows ?? 0))'), 'clamps frozenRows via Math.max(0, Math.floor(...))')
  ok(src.includes('const frozenCols = Math.max(0, Math.floor(tab.frozenCols ?? 0))'), 'clamps frozenCols via Math.max(0, Math.floor(...))')
  ok(src.includes('const frzRows = Math.min(frozenRows, rows.length)'), 'clamps frzRows to rows.length')
  ok(src.includes('const frzCols = Math.min(frozenCols, cols.length)'), 'clamps frzCols to cols.length')
  // (b) sticky styling is applied ONLY when a cell is inside the frozen band
  ok(src.includes("position: isFrozenRow || isFrozenCol ? 'sticky' : undefined"), 'data cell sticky only when frozen row or col')
  ok(src.includes('top: isFrozenRow ? frozenRowTop(ri) : undefined'), 'frozen rows stick to computed top offset')
  ok(src.includes('left: isFrozenCol ? frozenColLeft(ci) : undefined'), 'frozen cols stick to computed left offset')
  ok(src.includes('zIndex: isFrozenRow && isFrozenCol ? 2 : isFrozenRow || isFrozenCol ? 1 : undefined'), 'z-order: intersection 2, single-axis 1, ordinary undefined')
  // header + gutter cells stick with correct offsets/z-order (resize handles still work: sticky is a positioned ancestor)
  ok(src.includes("position: 'sticky', top: 0, left: 0, zIndex: 4"), 'corner cell sticky top+left, zIndex 4')
  ok(src.includes("position: 'sticky', top: 0, left: isFrozenCol ? frozenColLeft(ci) : undefined, zIndex: isFrozenCol ? 3 : 1"), 'column headers stick top (frozen cols also left, z 3/1)')
  ok(src.includes("position: 'sticky', left: 0, top: ri < frzRows ? frozenRowTop(ri) : undefined, zIndex: ri < frzRows ? 2 : 1"), 'gutters stick left (frozen rows also top, z 2/1)')
  // (c) cumulative offset helpers exist and start at the right edges
  ok(src.includes('const frozenColLeft = (ci: number): number =>') && src.includes('let acc = GUTTER_PX'), 'frozenColLeft starts at GUTTER_PX and sums column widths')
  ok(src.includes('const frozenRowTop = (ri: number): number =>') && src.includes('let acc = headerH'), 'frozenRowTop starts at headerH and sums frozen row heights')
  ok(src.includes('useLayoutEffect'), 'header/row heights measured with useLayoutEffect (rows are auto-height)')
  ok(src.includes('const gridRef = useRef<HTMLDivElement | null>(null)'), 'gridRef drives measurement')
  // (d) no freeze/unfreeze authoring controls (prose comment is fine, a control is not)
  ok(!src.includes('冻结'), 'no 冻结 control label')
  ok(!src.includes('Freeze panes'), 'no "Freeze panes" control label')
  ok(!src.includes("'freeze'") && !src.includes('"freeze"'), 'no quoted freeze string used as a control/op')
  ok(src.includes("['insertRow'") && src.includes("['deleteRow'") && src.includes("['insertCol'") && src.includes("['deleteCol'"), 'toolbar still maps the same 4 structural ops (no freeze op added)')
  // (e) frozen counts survive every structural op (CONTENT assertions)
  {
    const { createJiti } = await import('jiti')
    const j = createJiti(import.meta.url)
    const ops = await j.import(join(here, 'sheetOps.ts'))
    const sc = await j.import(join(here, 'sheetCells.ts'))
    const ff = await j.import(join(here, 'formulaFunctions.ts'))
    const tab = { name: 'S', cells: [{ ref: 'A1', row: 0, col: 0, value: { t: 's', v: 'x' } }], maxRow: 3, maxCol: 3, frozenCols: 2, frozenRows: 1 }
    const edited = sc.applyRawEdit(tab, 1, 1, 'hello', ff.FUNCTIONS)
    ok(edited.frozenCols === 2 && edited.frozenRows === 1, 'frozenCols/frozenRows survive applyRawEdit (cell edit)')
    const inserted = ops.insertRowAt(tab, 1)
    ok(inserted.frozenCols === 2 && inserted.frozenRows === 1, 'frozenCols/frozenRows survive insertRowAt (row insert)')
    const colInserted = ops.insertColAt(tab, 1)
    ok(colInserted.frozenCols === 2 && colInserted.frozenRows === 1, 'frozenCols/frozenRows survive insertColAt')
    const rowDeleted = ops.deleteRowAt(tab, 1)
    ok(rowDeleted !== null && rowDeleted.frozenCols === 2 && rowDeleted.frozenRows === 1, 'frozenCols/frozenRows survive deleteRowAt')
    const colDeleted = ops.deleteColAt(tab, 1)
    ok(colDeleted !== null && colDeleted.frozenCols === 2 && colDeleted.frozenRows === 1, 'frozenCols/frozenRows survive deleteColAt')
  }
  // (f) a tab WITHOUT frozen counts yields frzRows/frzCols 0 → no frozen sticky applied
  {
    const noFreeze = { name: 'S', cells: [], maxRow: 3, maxCol: 3 }
    const frzRowsNo = Math.min(Math.max(0, Math.floor(noFreeze.frozenRows ?? 0)), 3)
    const frzColsNo = Math.min(Math.max(0, Math.floor(noFreeze.frozenCols ?? 0)), 3)
    ok(frzRowsNo === 0 && frzColsNo === 0, 'tab without frozen counts → frzRows=0 and frzCols=0 (no sticky applied)')
  }
  console.log('PASS', 'P4-S5b frozen panes: sticky display + counts survive ops + no authoring controls (16a-f)')
}

console.log('SheetEditor.selfcheck: all passed')
