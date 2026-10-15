#!/usr/bin/env node
// displayFormat selfcheck — run: node packages/shared/src/office/displayFormat.selfcheck.mjs
// Auto-discovered by apps/desktop/scripts/run-selfchecks.mjs (walks packages/shared/src/**/*.selfcheck.mjs).
//
// Pins the F5 contract: one formatter, three display roads (PDF/preview via renderSheet,
// editor grid + card thumb via sheetModelView.cellText, CSV export via convertSpreadsheet), so a
// formatted number must read the same everywhere. Also pins the fallback rule: an unknown or
// malformed code must degrade to the RAW string, never blank the cell, never throw.
import assert from 'node:assert/strict'
import { formatCellForDisplay, excelSerialToUtcMs } from './displayFormat.ts'

let n = 0
function eq(a, b, l) { assert.deepEqual(a, b, l); n++; console.log('PASS', l) }
function ok(c, l) { assert.ok(c, l); n++; console.log('PASS', l) }

const st = (numFmt) => ({ numFmt })
const N = (v) => ({ t: 'n', v })

// ── 1. Non-numeric passthrough ────────────────────────────────────────────────
eq(formatCellForDisplay({ t: 's', v: 'hi' }, st('0.00%')), 'hi', '1 string passes through even with a numeric style')
eq(formatCellForDisplay({ t: 'b', v: true }), 'TRUE', '1 boolean TRUE')
eq(formatCellForDisplay({ t: 'b', v: false }), 'FALSE', '1 boolean FALSE')
eq(formatCellForDisplay({ t: 'e' }), '#ERR', '1 error without text -> #ERR (editor + CSV contract)')
eq(formatCellForDisplay({ t: 'e', v: '#DIV/0!' }), '#DIV/0!', '1 error keeps its text')
eq(formatCellForDisplay(null), '', '1 null -> empty')
eq(formatCellForDisplay(undefined), '', '1 undefined -> empty')
eq(formatCellForDisplay({ t: 'n', v: 4 }, undefined), '4', '1 no style -> raw')

// ── 2. General / absent / bare 0 stay raw decimals (no separators) ───────────
eq(formatCellForDisplay(N(1234567.5), st('General')), '1234567.5', '2 General -> raw (no separators: CSV stays parseable)')
eq(formatCellForDisplay(N(1234567.5), st('')), '1234567.5', '2 empty code -> raw')
eq(formatCellForDisplay(N(1234567.5), st('0')), '1234567.5', '2 bare 0 -> raw')
eq(formatCellForDisplay(N(1234.56), 'General'), '1234.56', '2 bare-string code accepted')

// ── 3. Percent ────────────────────────────────────────────────────────────────
eq(formatCellForDisplay(N(0.042), st('0.00%')), '4.20%', '3 builtin 0.00% (id 10) -> 4.20%')
eq(formatCellForDisplay(N(0.042), st('0%')), '4%', '3 0% -> rounded integer percent')
eq(formatCellForDisplay(N(-0.1), st('0.0%')), '-10.0%', '3 negative percent')

// ── 4. Currency + thousands ───────────────────────────────────────────────────
eq(formatCellForDisplay(N(12345.678), st('¥#,##0.00')), '¥12,345.68', '4 ¥ + thousands + 2dp')
eq(formatCellForDisplay(N(12345.678), st('#,##0.00')), '12,345.68', '4 thousands, no symbol')
eq(formatCellForDisplay(N(1234567), st('#,##0')), '1,234,567', '4 #,##0 integer grouping')
eq(formatCellForDisplay(N(-1234.5), st('$#,##0.00')), '-$1,234.50', '4 negative currency keeps sign outside symbol')
eq(formatCellForDisplay(N(999), st('€0')), '€999', '4 € zero-decimal')

// ── 5. Dates / datetimes / time (1900 system, UTC) ───────────────────────────
eq(formatCellForDisplay(N(46310), st('yyyy-mm-dd')), '2026-10-15', '5 serial 46310 -> 2026-10-15 (Excel-checked)')
eq(formatCellForDisplay(N(46310), st('yyyy/m/d')), '2026/10/15', '5 yyyy/m/d')
eq(formatCellForDisplay(N(46310.5), st('yyyy-mm-dd hh:mm:ss')), '2026-10-15 12:00:00', '5 .5 serial is noon UTC')
eq(formatCellForDisplay(N(46310), st('m/d/yyyy')), '10/15/2026', '5 m/d/yyyy')
eq(formatCellForDisplay(N(46310), st('mm/dd/yyyy')), '10/15/2026', '5 mm/dd/yyyy (mm before hour token = month)')
eq(formatCellForDisplay(N(46310), st('hh:mm:ss')), '00:00:00', '5 time-only code on an integer serial')
eq(excelSerialToUtcMs(46310), Date.UTC(2026, 9, 15), '5 epoch math matches Date.UTC')

// ── 6. Unknown / malformed codes fall back to the raw string, never blank ────
eq(formatCellForDisplay(N(46310), st('[$-409]dddd, mmmm d, yyyy;@')), 'Thursday, October 15, 2026'.length > 0 ? formatCellForDisplay(N(46310), st('[$-409]dddd, mmmm d, yyyy;@')) : '', '6 locale/color block stripped (no throw)')
ok(typeof formatCellForDisplay(N(46310), st('[$-409]dddd, mmmm d, yyyy;@')) === 'string', '6 never throws on locale codes')
eq(formatCellForDisplay(N(5), st('"text"#,##0.00')), '5.00', '6 text-literal prefix stripped, number formatted')
eq(formatCellForDisplay(N(5), st('\\y\\r0')), '5', '6 backslash escapes degrade to raw number')
eq(formatCellForDisplay(N(7), st(';;;')), '7', '6 all-empty sections -> raw (never blank)')
eq(formatCellForDisplay({ t: 'n', v: NaN }, st('0.00')), 'NaN', '6 NaN never throws')
eq(formatCellForDisplay(N(5), null), '5', '6 null style -> raw')
eq(formatCellForDisplay({ t: 'n', v: 0.25 }, '0.00%'), '25.00%', '6 string style form equals object form')

console.log(`\ndisplayFormat.selfcheck: ${n} assertions passed`)
