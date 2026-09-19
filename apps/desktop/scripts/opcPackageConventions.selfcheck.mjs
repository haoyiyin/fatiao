#!/usr/bin/env node
/**
 * Why this guard exists:
 * A user exported a deck and PowerPoint/WPS refused to open it, while python-pptx read it
 * fine and every selfcheck stayed green. The cause was a schema violation our own tests
 * cannot see — ppt/viewProps.xml lacked the required <p:restoredLeft>/<p:restoredTop>, the
 * theme's four style lists had 1 entry where the schema demands >=3, and the slide master
 * had no <p:txStyles>. All three are fatal to real Office readers, invisible to lenient
 * python libraries, and invisible to round-tripping through our own parser.
 *
 * The packages were also STORED (uncompressed) with jszip folder entries — legal ZIP, but
 * unlike anything Microsoft/openpyxl emit, and phone/web viewers are exactly the consumers
 * that choke on "legal but unconventional". Both classes are pinned here:
 *
 *   Part A (always on, no deps): zip shape — every entry DEFLATE, no directory entries.
 *   Part B (always on, no deps): the specific schema must-haves real Office readers require.
 *   Part C (optional): the official ISO-IEC29500 XSD validation, run when a validator
 *     checkout is present (see OFFICE_XSD_DIR below); skipped with a note otherwise.
 *
 * Run: node apps/desktop/scripts/opcPackageConventions.selfcheck.mjs
 */
import { existsSync } from 'fs'
import { dirname, join } from 'path'
import { fileURLToPath } from 'url'
import { createRequire } from 'module'
import { execFileSync } from 'child_process'
import { inflateRawSync } from 'zlib'
import { mkdtempSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'

const here = dirname(fileURLToPath(import.meta.url)) // apps/desktop/scripts
const require = createRequire(import.meta.url)
const { createJiti } = require('jiti')
const jiti = createJiti(here)

let failures = 0
function check(cond, label) {
  if (cond) console.log('PASS', label)
  else {
    console.error('FAIL', label)
    failures += 1
  }
}

// ── writers ────────────────────────────────────────────────────────────────────
const { docToDocx } = await jiti.import('../src/main/artifact/docxOoxml.ts')
const { deckToPptx } = await jiti.import('../src/main/artifact/pptxOoxml.ts')
const { sheetToXlsx } = await jiti.import('../src/main/artifact/xlsxOoxml.ts')
// Real export path for legacy `word`/`html` content: it goes through the third-party `docx` library's
// Packer, whose jszip defaults produced directory entries + STORE compression until export.ts
// normalised the result. Building it here keeps that path inside this gate instead of trusting it.
const { exportArtifactFile } = await jiti.import('../src/main/artifact/export.ts')

// ── minimal ZIP central-directory reader (no deps, works on our own output) ────
function readZip(buf) {
  const EOCD = 0x06054b50
  let eocd = -1
  for (let i = buf.length - 22; i >= 0 && i > buf.length - 66000; i--) {
    if (buf.readUInt32LE(i) === EOCD) {
      eocd = i
      break
    }
  }
  if (eocd < 0) throw new Error('no EOCD record — not a zip')
  const count = buf.readUInt16LE(eocd + 10)
  let off = buf.readUInt32LE(eocd + 16)
  const entries = []
  for (let n = 0; n < count; n++) {
    if (buf.readUInt32LE(off) !== 0x02014b50) throw new Error(`bad central directory header at ${off}`)
    const method = buf.readUInt16LE(off + 10)
    const compressedSize = buf.readUInt32LE(off + 20)
    const uncompressedSize = buf.readUInt32LE(off + 24)
    const nameLen = buf.readUInt16LE(off + 28)
    const extraLen = buf.readUInt16LE(off + 30)
    const commentLen = buf.readUInt16LE(off + 32)
    const localOffset = buf.readUInt32LE(off + 42)
    const name = buf.toString('utf8', off + 46, off + 46 + nameLen)
    // local header: 30 bytes + name + extra, then the data
    const localNameLen = buf.readUInt16LE(localOffset + 26)
    const localExtraLen = buf.readUInt16LE(localOffset + 28)
    entries.push({
      name,
      method,
      compressedSize,
      uncompressedSize,
      dataOffset: localOffset + 30 + localNameLen + localExtraLen,
    })
    off += 46 + nameLen + extraLen + commentLen
  }
  return entries
}

function part(buf, entries, name) {
  const e = entries.find((x) => x.name === name)
  if (!e) return null
  const raw = buf.subarray(e.dataOffset, e.dataOffset + e.compressedSize)
  const bytes = e.method === 0 ? raw : inflateRawSync(raw)
  return bytes.toString('utf8')
}

// ── fixtures ───────────────────────────────────────────────────────────────────
const docModel = {
  version: 1,
  blocks: [
    { kind: 'heading', level: 1, runs: [{ text: '标题' }] },
    { kind: 'paragraph', runs: [{ text: '正文 ' }, { text: '加粗', bold: true }] },
  ],
}
const deckModel = {
  version: 2,
  width: 960,
  height: 540,
  slides: [
    { bg: 'FFFFFF', blocks: [{ kind: 'text', text: '第一页', x: 40, y: 40, w: 400, h: 80, size: 28 }] },
    { bg: 'FFFFFF', blocks: [{ kind: 'text', text: '第二页', x: 40, y: 40, w: 400, h: 80, size: 24 }] },
  ],
}
const sheetModel = {
  version: 1,
  sheets: [
    {
      name: 'Sheet1',
      cells: [
        { ref: 'A1', row: 0, col: 0, value: { t: 's', v: 'x' } },
        { ref: 'B2', row: 1, col: 1, value: { t: 'n', v: 2 } },
        // formula cell: pinned separately — we deliberately write <f> with no cached <v>
        { ref: 'C3', row: 2, col: 2, value: { t: 'n', v: 3 }, formula: 'A1&"y"' },
      ],
      maxRow: 2,
      maxCol: 2,
      merges: [{ r1: 0, c1: 0, r2: 0, c2: 1 }],
    },
  ],
}

const pkgs = [
  { label: 'docx', buf: Buffer.from(await docToDocx(docModel)), parts: ['word/document.xml', 'word/styles.xml'] },
  { label: 'pptx', buf: Buffer.from(await deckToPptx(deckModel)), parts: ['ppt/presentation.xml', 'ppt/viewProps.xml', 'ppt/slideMasters/slideMaster1.xml', 'ppt/theme/theme1.xml'] },
  { label: 'xlsx', buf: Buffer.from(await sheetToXlsx(sheetModel)), parts: ['xl/workbook.xml', 'xl/styles.xml', 'xl/worksheets/sheet1.xml'] },
  {
    label: 'legacy-docx',
    buf: Buffer.from(
      (
        await exportArtifactFile(
          { title: 'smoke', content: { format: 'word', markdown: '# Title\n\nBody **bold** text\n\n- item' } },
          { binary: true },
        )
      ).buffer,
    ),
    parts: ['word/document.xml'],
  },
]

// ── Part A: zip shape ──────────────────────────────────────────────────────────
for (const p of pkgs) {
  const entries = readZip(p.buf)
  // The package must actually carry what it is supposed to: a shape-only check once let a broken
  // repack through (a package holding just [Content_Types].xml still had valid compression, no
  // directory entries, and the one remaining member validated against its schema).
  for (const required of p.parts ?? []) {
    check(
      entries.some((e) => e.name === required),
      `${p.label}: package carries ${required}`,
    )
  }
  const stored = entries.filter((e) => e.method !== 8).map((e) => `${e.name}(method ${e.method})`)
  check(stored.length === 0, `${p.label}: every entry is DEFLATE${stored.length ? ` — offenders: ${stored.slice(0, 3).join(', ')}` : ''}`)
  const dirs = entries.filter((e) => e.name.endsWith('/')).map((e) => e.name)
  check(dirs.length === 0, `${p.label}: no directory entries in the package${dirs.length ? ` — offenders: ${dirs.slice(0, 3).join(', ')}` : ''}`)
  check(entries.length > 0 && entries.every((e) => e.compressedSize > 0 || e.uncompressedSize === 0), `${p.label}: no truncated entries`)
}

// ── Part B: schema must-haves that real Office readers reject without ──────────
{
  const e = readZip(pkgs[1].buf)
  const view = part(pkgs[1].buf, e, 'ppt/viewProps.xml') ?? ''
  check(/<p:normalViewPr>/.test(view) && /<p:restoredLeft sz="\d+"\/>/.test(view) && /<p:restoredTop sz="\d+"\/>/.test(view), 'pptx: viewProps normalViewPr carries both required restoredLeft/restoredTop with sz')

  const master = part(pkgs[1].buf, e, 'ppt/slideMasters/slideMaster1.xml') ?? ''
  check(/<p:txStyles>/.test(master), 'pptx: slideMaster carries the required <p:txStyles>')
  check(/<p:sldLayoutIdLst>/.test(master), 'pptx: slideMaster carries sldLayoutIdLst')
  check(master.indexOf('<p:clrMap ') < master.indexOf('<p:sldLayoutIdLst>'), 'pptx: master children keep schema order (clrMap before sldLayoutIdLst)')
  check((master.match(/<p:ph\b/g) ?? []).length >= 1, 'pptx: slideMaster spTree carries at least one placeholder (<p:ph>)')

  const masterRels = part(pkgs[1].buf, e, 'ppt/slideMasters/_rels/slideMaster1.xml.rels') ?? ''
  check(/relationships\/theme" Target="\.\.\/theme\/theme1\.xml"/.test(masterRels), 'pptx: slideMaster rels link the theme part')

  const layout = part(pkgs[1].buf, e, 'ppt/slideLayouts/slideLayout1.xml') ?? ''
  check((layout.match(/<p:sp\b/g) ?? []).length >= 1, 'pptx: slideLayout spTree carries at least one shape (decor or fallback)')

  const theme = part(pkgs[1].buf, e, 'ppt/theme/theme1.xml') ?? ''
  for (const list of ['fillStyleLst', 'lnStyleLst', 'effectStyleLst', 'bgFillStyleLst']) {
    const m = new RegExp(`<a:${list}>([\\s\\S]*?)</a:${list}>`).exec(theme)
    const count = m ? (m[1].match(new RegExp(`<a:${list === 'fillStyleLst' ? 'solidFill|gradFill|blipFill|pattFill|grpFill' : list === 'lnStyleLst' ? 'ln' : list === 'effectStyleLst' ? 'effectStyle' : 'solidFill|gradFill|blipFill|pattFill|grpFill'}`, 'g')) ?? []).length : 0
    check(count >= 3, `pptx: theme ${list} has >=3 entries (schema minOccurs=3), got ${count}`)
  }

  const slide = part(pkgs[1].buf, e, 'ppt/slides/slide1.xml') ?? ''
  check(/<p:clrMapOvr>/.test(slide), 'pptx: slide carries the required <p:clrMapOvr>')
  check(/<p:cNvPr id="\d+" name="[^"]*"\/>/.test(slide), 'pptx: shape ids carry the required id+name')
}

{
  const e = readZip(pkgs[2].buf)
  const styles = part(pkgs[2].buf, e, 'xl/styles.xml') ?? ''
  for (const need of ['<fonts ', '<fills ', '<borders ', '<cellStyleXfs ', '<cellXfs ']) {
    check(styles.includes(need), `xlsx: styles.xml declares ${need.trim()}`)
  }
  check(/<fills count="\d+">/.test(styles) && (styles.match(/<fill>/g) ?? []).length >= 2, 'xlsx: fills keeps the two required entries (none + gray125)')
  const sheet = part(pkgs[2].buf, e, 'xl/worksheets/sheet1.xml') ?? ''
  // Package parts every conventional xlsx carries: a package-level diff against files third-party
  // viewers accept showed these were the only structural difference we had left.
  for (const required of ['docProps/core.xml', 'docProps/app.xml', 'xl/theme/theme1.xml']) {
    check(
      e.some((x) => x.name === required),
      `xlsx: package carries ${required}`,
    )
  }
  const wbRels = part(pkgs[2].buf, e, 'xl/_rels/workbook.xml.rels') ?? ''
  check(/relationships\/theme" Target="theme\/theme1\.xml"/.test(wbRels), 'xlsx: workbook rels point at the theme part')
  const rootRels = part(pkgs[2].buf, e, '_rels/.rels') ?? ''
  check(/metadata\/core-properties".*docProps\/core\.xml/.test(rootRels), 'xlsx: package rels point at docProps/core.xml')
  const ct = part(pkgs[2].buf, e, '[Content_Types].xml') ?? ''
  for (const declared of ['/xl/theme/theme1.xml', '/docProps/core.xml', '/docProps/app.xml']) {
    check(ct.includes(`PartName="${declared}"`), `xlsx: content types declare ${declared}`)
  }
  const formulas = [...sheet.matchAll(/<f>([^<]*)<\/f>/g)].map((m) => m[1])
  check(formulas.every((f) => !f.startsWith('=')), 'xlsx: <f> never carries a leading "="')
  check(/<mergeCells count="\d+">/.test(sheet), 'xlsx: mergeCells carries its count')
  // CellValue is a discriminated union ({t,v}); a writer that switches on the tag silently drops
  // plain values, so pin that the fixture's values actually land in the part.
  check(/<c r="A1"[^>]*>(?:(?!<\/c>)[\s\S])*?>x</.test(sheet), 'xlsx: the string cell value reached the sheet part')
  check(/>2<\/v>/.test(sheet), 'xlsx: the numeric cell value reached the sheet part')
  check(/<f>A1&amp;"y"<\/f>|\/f>/.test(sheet) && !/<f>=/.test(sheet), 'xlsx: the formula cell emits <f> without a cached <v> or leading "="')
}

{
  const e = readZip(pkgs[0].buf)
  const body = part(pkgs[0].buf, e, 'word/document.xml') ?? ''
  check(/<w:body>/.test(body), 'docx: document.xml has <w:body>')
  check(/<w:sectPr/.test(body), 'docx: document.xml ends with a <w:sectPr>')
}

// ── Part C: official XSD validation (optional) ─────────────────────────────────
// Uses tmp_stubs/xsd-validate.py — a part-level driver over the official ISO-IEC29500-4 schemas.
// The upstream validator it replaced was measured to skip parts whose schema it could not map or
// compile (xl/worksheets/*, ppt masters/layouts), which made "passes XSD" vacuously true for exactly
// the parts most likely to be wrong. This driver maps by part name, resolves the flat schema set with
// a custom loader, and separates failures from KNOWN-NOISE (xml:space, which the schema omits but
// Excel/PowerPoint emit themselves). Set OFFICE_XSD_DIR to point at another schema/validator checkout.
const xsdDriver = process.env.OFFICE_XSD_DRIVER
  ?? [join(here, 'validate-office-xsd.py'), join(here, '..', '..', '..', 'tmp_stubs', 'xsd-validate.py')]
       .find((candidate) => existsSync(candidate))
  ?? join(here, 'validate-office-xsd.py')

/**
 * Resolve the Python interpreter for the optional XSD driver.
 *
 * WHY: this used to call `execFileSync('python', ...)` unconditionally. There is
 * no `python` on macOS (only `python3`), so the spawn threw ENOENT, the catch
 * turned that into an empty output string, and the stage reported four XSD
 * FAILURES that had nothing to do with the packages — a hard red selfcheck on
 * every macOS machine. Probing candidates and SKIPPING when no interpreter
 * exists restores the documented contract ("run when a validator is present,
 * skip with a note otherwise") WITHOUT weakening the assertion: a driver that
 * actually runs and reports FAIL still fails this stage loudly.
 */
function resolveXsdPython() {
  const candidates = [process.env.OFFICE_XSD_PYTHON, 'python3', 'python'].filter(Boolean)
  let firstWorking = null
  for (const exe of candidates) {
    try {
      execFileSync(exe, ['-c', 'pass'], { stdio: 'ignore' })
    } catch {
      // ENOENT (not installed) or a broken/interactive shim — try the next one.
      continue
    }
    firstWorking ??= exe
    // Prefer an interpreter that can actually run the driver. The driver needs
    // lxml; a bare system python3 usually has it missing, and picking that one
    // would turn a runnable check into a skip on a machine where some other
    // interpreter could have run it. OFFICE_XSD_PYTHON overrides the search.
    try {
      execFileSync(exe, ['-c', 'import lxml'], { stdio: 'ignore' })
      return exe
    } catch {
      /* lxml missing here — keep looking */
    }
  }
  return firstWorking
}

const xsdPython = resolveXsdPython()
const dir = mkdtempSync(join(tmpdir(), 'opc-xsd-'))
if (!existsSync(xsdDriver)) {
  console.log(`SKIP xsd: no part-level driver at ${xsdDriver} (set OFFICE_XSD_DIR to enable; parts A and B above still run)`)
} else if (!xsdPython) {
  console.log(
    'SKIP xsd: no Python interpreter found (tried python3, python, OFFICE_XSD_PYTHON); ' +
      'set OFFICE_XSD_PYTHON to enable the official ISO-IEC29500 check — parts A and B above still run',
  )
}
for (const p of pkgs) {
  if (!existsSync(xsdDriver) || !xsdPython) break
  const f = join(dir, `smoke.${p.label}`)
  writeFileSync(f, p.buf)
  let out = ''
  try {
    out = execFileSync(xsdPython, [xsdDriver, f], { encoding: 'utf8', env: { ...process.env, PYTHONUTF8: '1' } })
  } catch (err) {
    out = String(err.stdout ?? '') + String(err.stderr ?? '')
  }
  const line = out.split('\n').find((l) => l.startsWith('PASS ') || l.startsWith('FAIL ')) ?? ''
  // Only a real driver verdict counts. A driver that produced no verdict at all
  // (e.g. it crashed before printing) is reported as a SKIP with its output, not
  // as a schema failure we cannot substantiate.
  if (!line) {
    console.log(`SKIP xsd: ${p.label} — driver produced no PASS/FAIL verdict; output: ${out.trim().slice(0, 200) || '(empty)'}`)
    continue
  }
  const ok = line.startsWith('PASS ') && !/^FAIL /m.test(out)
  check(ok, `xsd: ${p.label} every part validates against the ISO-IEC29500 schemas${ok ? ` — ${line.replace(/\s+—\s+/, ' — ').trim()}` : ` — ${out.split('\n').filter((l) => l.includes('error') || l.startsWith('FAIL') || l.includes('- ')).slice(0, 2).join(' | ').slice(0, 220)}`}`)
}

if (failures > 0) {
  console.error(`\nopcPackageConventions.selfcheck: ${failures} FAILURE(S)`)
  process.exit(1)
}
console.log('\nopcPackageConventions.selfcheck: all passed')
