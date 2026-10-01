#!/usr/bin/env node
// fontFallback selfcheck — run: node packages/shared/src/office/fontFallback.selfcheck.mjs
// Also auto-discovered by apps/desktop/scripts/run-selfchecks.mjs (walk src/**/*.selfcheck.mjs).
// Pure functions only: the injected FontInventory means this NEVER depends on the host's fonts.
import assert from 'node:assert/strict'
import {
  CJK_UI_FAMILIES,
  DECK_SLIDE_STACK,
  EMOJI_UI_FAMILIES,
  FONT_FALLBACK,
  UI_CJK_STACK,
  categoryOf,
  composeStack,
  fontStackOf,
  inventoryFromNames,
  isCjkStackFamily,
  missingFonts,
  resolveFamily,
} from './fontFallback.ts'

let n = 0
function ok(c, l) { assert.ok(c, l); n++; console.log('PASS', l) }
function eq(a, b, l) { assert.deepEqual(a, b, l); n++; console.log('PASS', l) }

const CJK_CHAIN = CJK_UI_FAMILIES.map((f) => `"${f}"`).join(', ')

// ── 1. LibreOffice default substitution group (VCL.xcu) ────────────────────────────────────────
// Basis: officecfg/registry/data/org/openoffice/VCL.xcu <prop oor:name="SubstFonts"> — calibri →
// carlito, cambria → caladea. Carlito/Caladea are metric-compatible with Calibri/Cambria.
{
  ok(FONT_FALLBACK['calibri'].candidates[0] === 'Carlito', 'calibri → Carlito (first substitute)')
  ok(FONT_FALLBACK['calibri'].category === 'sans', 'calibri is sans')
  eq(FONT_FALLBACK['calibri light'].candidates, ['Carlito', 'Calibri'], 'calibri light → Carlito then Calibri')
  ok(FONT_FALLBACK['cambria'].candidates[0] === 'Caladea', 'cambria → Caladea')
  ok(FONT_FALLBACK['cambria'].category === 'serif', 'cambria is serif')
  ok(FONT_FALLBACK['carlito'].candidates[0] === 'Calibri', 'carlito → Calibri (reverse group)')
  ok(FONT_FALLBACK['caladea'].candidates[0] === 'Cambria', 'caladea → Cambria (reverse group)')
  // cross-platform CJK faces are in the table
  for (const f of ['simsun', 'pingfang sc', 'microsoft yahei', 'noto sans sc']) {
    ok(!!FONT_FALLBACK[f] && FONT_FALLBACK[f].category === 'cjk', `${f} is a CJK table entry`)
  }
  ok(FONT_FALLBACK['microsoft yahei'].candidates.includes('Noto Sans SC'), 'Microsoft YaHei → Noto Sans SC on other platforms')
  ok(FONT_FALLBACK['simsun'].candidates.includes('NSimSun'), 'SimSun → NSimSun')
}

// ── 2. categoryOf ─────────────────────────────────────────────────────────────────────────────
{
  eq(categoryOf('Calibri'), 'sans', 'categoryOf Calibri = sans')
  eq(categoryOf('Cambria'), 'serif', 'categoryOf Cambria = serif')
  eq(categoryOf('Consolas'), 'mono', 'categoryOf Consolas = mono')
  eq(categoryOf('SimSun'), 'cjk', 'categoryOf SimSun = cjk')
  eq(categoryOf('Times New Roman'), 'serif', 'categoryOf Times New Roman = serif')
  eq(categoryOf('Courier New'), 'mono', 'categoryOf Courier New = mono')
  // heuristic path (not in the table)
  eq(categoryOf('Some Serif Face'), 'serif', 'unknown *Serif* → serif')
  eq(categoryOf('Fira Mono'), 'mono', 'unknown *Mono* → mono')
  eq(categoryOf('Songti SC'), 'cjk', 'unknown Songti → cjk')
  eq(categoryOf('Whatever Sans'), 'sans', 'unknown → sans default')
}

// ── 3. resolveFamily ──────────────────────────────────────────────────────────────────────────
{
  // no inventory: the table's best substitute
  eq(resolveFamily('Calibri'), 'Carlito', 'resolveFamily(Calibri) with no inventory → Carlito')
  eq(resolveFamily('Cambria'), 'Caladea', 'resolveFamily(Cambria) with no inventory → Caladea')
  eq(resolveFamily('Nonexistent Face'), 'Nonexistent Face', 'unknown family resolves to itself')
  // inventory present: the declaration itself wins
  eq(resolveFamily('Calibri', inventoryFromNames(['Calibri', 'Arial'])), 'Calibri', 'installed declaration wins')
  // declaration missing, a substitute installed: alias hit
  eq(resolveFamily('Calibri', inventoryFromNames(['Carlito'])), 'Carlito', 'missing Calibri resolves to installed Carlito')
  // nothing available: keep the declaration (caller reports it via missingFonts)
  eq(resolveFamily('Calibri', inventoryFromNames(['Helvetica'])), 'Calibri', 'nothing available → declaration unchanged')
  // Set / predicate forms both accepted
  eq(resolveFamily('Calibri', new Set(['carlito'])), 'Carlito', 'Set availability is case-insensitive')
  eq(resolveFamily('Calibri', (f) => f.toLowerCase() === 'carlito'), 'Carlito', 'predicate availability')
}

// ── 4. fontStackOf / composeStack ─────────────────────────────────────────────────────────────
{
  // Backwards compatibility: a family the table does not know produces exactly the string the
  // preview+PDF pipeline shipped before (declared, then the shared CJK chain, then sans-serif).
  eq(
    fontStackOf('Nonexistent Face'),
    `"Nonexistent Face", ${CJK_CHAIN}, sans-serif`,
    'unknown family stack == the historical renderDoc output',
  )
  const cal = fontStackOf('Calibri')
  ok(cal.startsWith('"Calibri", "Carlito"'), `Calibri stack starts with the declaration + Carlito (got ${cal})`)
  ok(cal.endsWith(', sans-serif'), 'Calibri stack ends with the generic')
  ok(cal.includes('"Microsoft YaHei"') && cal.includes('"PingFang SC"') && cal.includes('"Noto Sans SC"'), 'Calibri stack keeps the CJK chain')
  // dedupe: a declared family that is also in the CJK chain is not repeated
  eq(fontStackOf('Microsoft YaHei'), `"Microsoft YaHei", "Noto Sans SC", "PingFang SC", "SimSun", sans-serif`, 'declared CJK family appears once, its substitutes follow')
  // multiple declarations (latin, ea, cs) compose in order
  const multi = composeStack(['Calibri', 'SimSun'])
  ok(multi.indexOf('"Calibri"') === 0 && multi.indexOf('"SimSun"') > multi.indexOf('"Calibri"'), `latin then ea ordering (got ${multi})`)
  // an inventory only lists substitutes known to be present
  const withInv = fontStackOf('Calibri', inventoryFromNames(['Calibri', 'Carlito']))
  ok(withInv.startsWith('"Calibri", "Carlito"'), 'inventory: present substitute listed')
  const withoutInv = fontStackOf('Calibri', inventoryFromNames(['Calibri']))
  eq(withoutInv, `"Calibri", ${CJK_CHAIN}, sans-serif`, 'inventory: absent substitute not listed')
  // CSS quoting of an embedded quote (renderDoc escapes it one level further)
  ok(fontStackOf('Foo"Bar').startsWith('"Foo\\"Bar"'), 'embedded quote is backslash-escaped')
  // empty input never throws
  eq(fontStackOf(''), `${CJK_CHAIN}, sans-serif`, 'empty family → the CJK chain + generic')
}

// ── 5. shared preview/print stacks are the exact deployed strings ──────────────────────────────
{
  ok(UI_CJK_STACK.startsWith('-apple-system,"Segoe UI","Microsoft YaHei","PingFang SC","Noto Sans SC","SimSun"'), 'UI_CJK_STACK prefix')
  ok(EMOJI_UI_FAMILIES.every((f) => UI_CJK_STACK.includes(`"${f}"`)), 'UI_CJK_STACK carries the emoji faces')
  ok(UI_CJK_STACK.endsWith(',sans-serif'), 'UI_CJK_STACK ends with the generic')
  eq(
    DECK_SLIDE_STACK,
    "-apple-system,'Segoe UI','Microsoft YaHei','PingFang SC','Noto Sans SC','SimSun',sans-serif",
    'DECK_SLIDE_STACK is the exact renderDeck section stack',
  )
  ok(isCjkStackFamily('Noto Sans SC') && isCjkStackFamily('Source Han Sans SC'), 'CJK webfont hints recognised')
  ok(!isCjkStackFamily('Inter'), 'a latin webfont is not a CJK hint')
}

// ── 6. missingFonts ───────────────────────────────────────────────────────────────────────────
{
  // empty input
  eq(missingFonts([], inventoryFromNames(['Arial'])), [], 'no declarations → no missing fonts')
  // all missing
  eq(missingFonts(['Foo', 'Bar'], inventoryFromNames(['Arial'])), ['Foo', 'Bar'], 'all declarations missing')
  // partial
  eq(missingFonts(['Arial', 'Foo'], inventoryFromNames(['Arial'])), ['Foo'], 'only the absent declaration is reported')
  // alias hit is NOT missing (LibreOffice substitution semantics)
  eq(missingFonts(['Calibri'], inventoryFromNames(['Carlito'])), [], 'Calibri satisfied by installed Carlito (alias)')
  eq(missingFonts(['Calibri', 'Cambria'], inventoryFromNames(['Carlito'])), ['Cambria'], 'Cambria still missing when Caladea absent')
  // case-insensitive + dedupe, order preserved
  eq(missingFonts(['Foo', 'foo', 'Bar'], inventoryFromNames([])), ['Foo', 'Bar'], 'dedupe case-insensitively, keep order')
  // a declared family present by exact name
  eq(missingFonts(['Arial'], inventoryFromNames(['arial'])), [], 'inventory match is case-insensitive')
}

console.log(`\nfontFallback.selfcheck: ALL PASS (${n} assertions)`)
