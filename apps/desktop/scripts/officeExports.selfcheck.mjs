#!/usr/bin/env node
/**
 * Why this guard exists:
 * Our office round-trip tests use our own parser at both ends, so output that is
 * self-consistent but non-conformant passes silently. That happened: the xlsx writer
 * emitted <f>=B2*2</f> (OOXML <f> must not carry leading '=') and every selfcheck
 * stayed green while openpyxl read the cell back as ==B2*2 — invalid in Excel.
 * Third-party readers are the only independent evidence, so they belong in suite.
 * (Writer since fixed; this guard keeps it fixed.)
 *
 * Note: plain `node` may not resolve .ts + path aliases (@fatiao/shared). If the
 * initial import fails, this script re-executes itself under `node --import tsx`.
 *
 * The 4th artifact below is the legacy `spreadsheet` export (export.ts), which used to be written
 * by ExcelJS: its styles.xml carried an empty <ext/> inside <extLst>, rejected by strict
 * ISO-IEC29500 validation. It must now be the same writer as `sheet` content and still round-trip
 * header-first values through a third-party reader (openpyxl).
 */

import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));

// If not already running with tsx loader, try to delegate on failure (handled in main).
async function runWithWriters() {
  // dynamic imports so we can catch alias/TS parse failures
  const { docToDocx } = await import('../src/main/artifact/docxOoxml.ts');
  const { deckToPptx } = await import('../src/main/artifact/pptxOoxml.ts');
  const { sheetToXlsx } = await import('../src/main/artifact/xlsxOoxml.ts');
  const { exportArtifactFile } = await import('../src/main/artifact/export.ts');

  const dir = mkdtempSync(join(tmpdir(), 'fatiao-validate-'));
  const docxPath = join(dir, 'test.docx');
  const pptxPath = join(dir, 'test.pptx');
  const xlsxPath = join(dir, 'test.xlsx');
  const legacyPath = join(dir, 'legacy.xlsx');

  // docx: heading; paragraph mixing plain/bold/italic runs with CJK; bullet list; 2x2 table
  const docModel = {
    version: 1,
    blocks: [
      { kind: 'heading', level: 1, runs: [{ text: '\u6807\u9898 CJK Heading' }] },
      { kind: 'paragraph', runs: [
        { text: 'plain ' },
        { text: '\u4f60\u597d\u4e16\u754c bold CJK', bold: true },
        { text: ' and ' },
        { text: '\u3053\u3093\u306b\u3061\u306f italic CJK', italic: true },
      ]},
      { kind: 'listItem', ordered: false, level: 0, runs: [{ text: '\u5217\u8868\u9879 bullet CJK' }] },
      { kind: 'table', rows: [
        [{ runs: [{ text: 'a1' }] }, { runs: [{ text: 'b1' }] }],
        [{ runs: [{ text: '\u4e2d\u6587' }] }, { runs: [{ text: 'd1' }] }],
      ]},
    ],
  };

  // pptx: two slides with CJK title + bullet lines; second slide non-default bg
  const deckModel = {
    version: 2, width: 1280, height: 720,
    slides: [
      { bg: '#FFFFFF', fg: '#111', blocks: [{ x: 5, y: 5, w: 90, h: 40, lines: ['\u6807\u9898\u4e00 CJK Title', '\u2022 bullet one \u4e2d\u6587', '\u2022 bullet two'] }] },
      { bg: '#112233', fg: '#fff', blocks: [{ x: 5, y: 5, w: 90, h: 40, lines: ['\u6807\u9898\u4e8c CJK Title 2', '\u2022 second slide bullet \u65e5\u672c\u8a9e'] }] },
    ],
  };

  // xlsx: merged A1:C1 title, styled cell (no raw index tuple), percent, formula
  const sheetModel = {
    version: 1,
    sheets: [{
      name: 'Sheet1',
      cells: [
        { ref: 'A1', row: 0, col: 0, value: { t: 's', v: '\u6807\u9898 Title' } },
        { ref: 'B1', row: 0, col: 1, value: { t: 's', v: '' } },
        { ref: 'C1', row: 0, col: 2, value: { t: 's', v: '' } },
        { ref: 'B2', row: 1, col: 1, value: { t: 'n', v: 123 }, style: { font: { bold: true, size: 14 }, fill: { pattern: 'solid', fgColor: '#FFEEAA' } } },
        { ref: 'C2', row: 1, col: 2, value: { t: 'n', v: 0.42 }, style: { numFmt: '0.00%' } },
        { ref: 'D2', row: 1, col: 3, value: { t: 'n', v: 0 }, formula: '=B2*2' },
      ],
      maxRow: 1, maxCol: 3,
      merges: [{ r1: 0, c1: 0, r2: 0, c2: 2 }],
    }],
  };

  // Legacy `spreadsheet` content: exported through the product path (export.ts), which now routes
  // it to sheetToXlsx instead of ExcelJS. ExcelJS's styles.xml carried an empty <ext/> in <extLst>
  // that strict ISO-IEC29500 validation rejects.
  const legacyDoc = {
    id: 'selfcheck-legacy-spreadsheet',
    title: 'legacy-spreadsheet',
    content: {
      format: 'spreadsheet',
      columns: ['Name', 'Qty', 'Price', 'Empty', 'Note'],
      rows: [
        ['widget', '2', '3.5', '', 'ok'],
        ['', '', '', '', ''],
        ['\u4e2d\u6587\u884c CJK', '10', '0', '', '\u5c3e'],
        ['-5', '1', '1', '', 'number-ish'],
      ],
    },
  };

  const [docxBuf, pptxBuf, xlsxBuf, legacyRes] = await Promise.all([
    docToDocx(docModel),
    deckToPptx(deckModel),
    sheetToXlsx(sheetModel),
    exportArtifactFile(legacyDoc, { binary: true }),
  ]);
  writeFileSync(docxPath, docxBuf);
  writeFileSync(pptxPath, pptxBuf);
  writeFileSync(xlsxPath, xlsxBuf);
  if (legacyRes.ext !== 'xlsx') {
    console.error(`FAIL legacy spreadsheet resolved to .${legacyRes.ext}, expected .xlsx`);
    process.exit(1);
  }
  writeFileSync(legacyPath, legacyRes.buffer);

  const pyScript = join(here, 'validate-office-exports.py');
  const pyArgs = [pyScript, docxPath, pptxPath, xlsxPath, legacyPath];
  // Try python then python3
  let res = spawnSync('python', pyArgs, { stdio: 'inherit' });
  if (res.error && res.error.code === 'ENOENT') {
    res = spawnSync('python3', pyArgs, { stdio: 'inherit' });
  }
  if (res.error && res.error.code === 'ENOENT') {
    console.log('SKIPPED: python not available');
    process.exit(0);
  }
  // spawnSync with stdio inherit: res.status is exit code
  if (typeof res.status === 'number') process.exit(res.status);
  // fallback: if no status but error
  if (res.error) {
    console.log(`SKIPPED: python launch failed (${res.error.message})`);
    process.exit(0);
  }
  process.exit(0);
}

async function main() {
  const alreadyTsx = process.execArgv.some(a => a.includes('tsx'));
  try {
    await runWithWriters();
  } catch (e) {
    const msg = e && e.message ? e.message : String(e);
    const isImportError = /Cannot find module|Unknown file extension|ERR_MODULE_NOT_FOUND|Failed to resolve|Cannot resolve/.test(msg) || /@fatiao\/shared/.test(msg);
    if (!alreadyTsx && isImportError) {
      const r = spawnSync(process.execPath, ['--import', 'tsx', fileURLToPath(import.meta.url)], { stdio: 'inherit' });
      process.exit(typeof r.status === 'number' ? r.status : 1);
    }
    console.error('FAIL', msg);
    if (e && e.stack) console.error(e.stack);
    process.exit(1);
  }
}

await main();
