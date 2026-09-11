/**
 * Run: node --import tsx apps/desktop/src/renderer/src/output/editors/sheetCells.selfcheck.mjs
 * Covers: sheetCells.ts formula canonical '=' handling (regression guard for 0d6fe73)
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))

function ok(cond, label) {
  assert.ok(cond, label)
  console.log('PASS', label)
}

// 1. source uses defensive single-=
{
  const src = readFileSync(join(here, 'sheetCells.ts'), 'utf8')
  ok(src.includes("c.formula.replace(/^=/, '')"), 'sheetCells.ts getCell uses defensive replace(/^=/, \'\')')
  ok(!src.includes('`=${c.formula}`') || src.includes("replace(/^=/"), 'no bare `=${c.formula}` without replace')
}

// 2. regression guard — exact string normalization
{
  function toEvalValue(formula) {
    // mirrors sheetCells.ts: `=${c.formula.replace(/^=/, '')}`
    return `=${formula.replace(/^=/, '')}`
  }
  const canonical = '=SUM(A1:A2)'
  const legacy = 'SUM(A1:A2)'
  const fromCanonical = toEvalValue(canonical)
  const fromLegacy = toEvalValue(legacy)
  assert.strictEqual(fromCanonical, '=SUM(A1:A2)', `canonical '=SUM(A1:A2)' normalizes to exactly '=SUM(A1:A2)' (got ${fromCanonical})`)
  console.log('PASS', `canonical '=SUM(A1:A2)' -> '${fromCanonical}' (exactly one '=')`)
  assert.strictEqual(fromLegacy, '=SUM(A1:A2)', `legacy 'SUM(A1:A2)' normalizes to exactly '=SUM(A1:A2)' (got ${fromLegacy})`)
  console.log('PASS', `legacy 'SUM(A1:A2)' -> '${fromLegacy}' (exactly one '=')`)
  ok(!fromCanonical.startsWith('=='), 'canonical does not produce ==')
  ok(!fromLegacy.startsWith('=='), 'legacy does not produce ==')
  ok(fromCanonical === fromLegacy, 'canonical and legacy normalize identically')
}

// 3. live computeDisplayMap — canonical formula evaluates, not #VALUE!
{
  const { computeDisplayMap } = await import('./sheetCells.ts')
  const model = {
    sheets: [{
      name: 'Sheet1',
      cells: [
        { ref: 'A1', row: 0, col: 0, value: { t: 'n', v: 1 } },
        { ref: 'A2', row: 1, col: 0, value: { t: 'n', v: 2 } },
        { ref: 'A3', row: 2, col: 0, value: { t: 'n', v: 0 }, formula: '=SUM(A1:A2)' },
      ],
      maxRow: 3, maxCol: 1,
    }],
  }
  const m = computeDisplayMap(model, 'Sheet1', {})
  const v = m.get('2-0')
  assert.strictEqual(v, '3', `computeDisplayMap canonical '=SUM(A1:A2)' evaluates to '3' (got ${v})`)
  console.log('PASS', `computeDisplayMap canonical '=SUM(A1:A2)' -> display '3'`)
  // legacy without = should also work
  const modelLegacy = {
    sheets: [{
      name: 'Sheet1',
      cells: [
        { ref: 'A1', row: 0, col: 0, value: { t: 'n', v: 1 } },
        { ref: 'A2', row: 1, col: 0, value: { t: 'n', v: 2 } },
        { ref: 'A3', row: 2, col: 0, value: { t: 'n', v: 0 }, formula: 'SUM(A1:A2)' },
      ],
      maxRow: 3, maxCol: 1,
    }],
  }
  const m2 = computeDisplayMap(modelLegacy, 'Sheet1', {})
  const v2 = m2.get('2-0')
  assert.strictEqual(v2, '3', `computeDisplayMap legacy 'SUM(A1:A2)' evaluates to '3' (got ${v2})`)
  console.log('PASS', `computeDisplayMap legacy 'SUM(A1:A2)' -> display '3'`)
}
