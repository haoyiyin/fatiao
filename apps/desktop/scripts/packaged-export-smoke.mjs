#!/usr/bin/env node
/**
 * P0-B5 · packaged (out-of-repo) export smoke.
 *
 * WHY THIS EXISTS
 * Every other export check runs inside the repo against the dev bundle or against our own writers
 * at both ends. Nothing proved that the thing we actually SHIP still exports: the app.asar layout,
 * the extraResource engine payload, and the "no network / no repo files" environment of a real
 * install were all unverified after `electron-builder`. This script takes a packaged directory and
 * runs two independent layers against it, out of the repo:
 *
 *   (a) ENGINE  — the packaged `resources/office/bin/dsoffice` really converts docx→pdf
 *                 (no display needed).
 *   (b) ELECTRON — the packaged Electron binary really runs the three export roads through the
 *                 FATIAO_E2E_ENTRY=packagedExportE2e hook and writes real files
 *                 (md→pdf printToPDF, csv→xlsx pure JS, deck(html)→pptx pure JS).
 *
 * Both layers report separately, and the produced files are re-validated here (independently of the
 * entry's own PASS lines) with Python's stdlib `zipfile` for the OOXML packages + a PDF header/
 * trailer check — no new pip/npm dependency.
 *
 * FAIL-CLOSED, NOT SKIP
 * A smoke that SKIPs when its input is missing is worse than no smoke: it reports green while
 * verifying nothing, and the missing artifact is exactly the failure it should catch. So:
 *   - FATIAO_PACKAGED_DIR set (or no --allow-skip) and the directory does not exist  → exit 2
 *   - the directory exists but the executable / resources/app.asar / office launcher is missing
 *                                                                                    → exit 1
 *   - no xvfb-run AND no DISPLAY                                                      → exit 1
 *   - python3 unavailable (needed for stdlib-only OOXML validation)                   → exit 1
 * The single exception is a *package-script tail step* (`--allow-skip`), which may run on a host
 * that cannot produce or execute the just-built target (e.g. `pnpm package:dir` on Linux builds a
 * Windows tree). That case prints an explicit `SKIP (本平台跳过 …)` line and exits 0 — it never
 * prints PASS and is never counted as a verification.
 *
 * USAGE
 *   node apps/desktop/scripts/packaged-export-smoke.mjs                       # strict, host dir
 *   FATIAO_PACKAGED_DIR=/path/to/linux-unpacked node …/packaged-export-smoke.mjs
 *   node …/packaged-export-smoke.mjs --target win32-x64 --allow-skip
 *
 * ENV
 *   FATIAO_PACKAGED_DIR   packaged app dir (overrides --target / host default). Strict.
 *   FATIAO_E2E_DOCX       docx fixture for layer (a) (default: synthesized, no repo dependency)
 *   FATIAO_E2E_NO_SANDBOX=1  pass --no-sandbox to the packaged Electron (see the comment below)
 *   FATIAO_E2E_TIMEOUT_MS  per-layer timeout (default 300000)
 *
 * THE OUT-OF-REPO RUN IS THE POINT (P0-B5 / P1-C4)
 * Run this smoke on a hard-link copy of the build placed OUTSIDE the repository:
 *
 *   cp -al apps/desktop/dist-electron/linux-unpacked /tmp/fatiao-outside
 *   FATIAO_PACKAGED_DIR=/tmp/fatiao-outside node apps/desktop/scripts/packaged-export-smoke.mjs
 *
 * Inside the repo Node's module walk escapes `dist-electron/…` and reaches the monorepo's
 * node_modules, so an engine layer that is really broken passes anyway (this was measured: the
 * packaged `dsoffice` died with `ERR_MODULE_NOT_FOUND: Cannot find package 'fflate'` outside the
 * repo while the exact same artifact succeeded inside it). Every layer here must therefore be run
 * from a directory with no ancestor node_modules — that is what makes this an acceptance test
 * rather than a self-consistent fixture.
 */
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { assertPeMachine, readPeHeader } from './lib/packagingGates.mjs'

const HERE = dirname(fileURLToPath(import.meta.url)) // apps/desktop/scripts
const DESKTOP = resolve(HERE, '..') // apps/desktop
const DIST = join(DESKTOP, 'dist-electron')

// ── args ────────────────────────────────────────────────────────────────────
const argv = process.argv.slice(2)
const allowSkip = argv.includes('--allow-skip')
const targetIdx = argv.indexOf('--target')
const target = targetIdx >= 0 ? (argv[targetIdx + 1] ?? '') : ''

/** electron-builder output dir(s) per target, newest layout first. */
const TARGET_DIRS = {
  'linux-x64': ['linux-unpacked'],
  'win32-x64': ['win-unpacked'],
  'win32-arm64': ['win-arm64-unpacked'],
  'darwin-arm64': ['mac-arm64/Fatiao.app', 'mac-arm64', 'mac/Fatiao.app', 'mac'],
  'darwin-x64': ['mac/Fatiao.app', 'mac'],
}
const HOST_TARGET =
  process.platform === 'win32'
    ? process.arch === 'arm64'
      ? 'win32-arm64'
      : 'win32-x64'
    : process.platform === 'darwin'
      ? process.arch === 'arm64'
        ? 'darwin-arm64'
        : 'darwin-x64'
      : 'linux-x64'

const envDir = (process.env.FATIAO_PACKAGED_DIR ?? '').trim()
const explicitDir = envDir !== ''
const resolvedTarget = target || HOST_TARGET
const candidateDirs = envDir ? [envDir] : (TARGET_DIRS[resolvedTarget] ?? []).map((p) => join(DIST, p))

const timeoutMs = Number(process.env.FATIAO_E2E_TIMEOUT_MS) > 0 ? Number(process.env.FATIAO_E2E_TIMEOUT_MS) : 300_000

/**
 * How many exports `src/main/packagedExportE2e.ts` must report. md→pdf, csv→xlsx, deck→pptx and
 * docx→pdf through the host engine API (P1-C4). Pinned here so a road that stops running fails the
 * smoke instead of quietly shrinking the report.
 */
const EXPECTED_ENTRY_JOBS = 4

// ── tiny reporting helpers ──────────────────────────────────────────────────
function say(line) {
  console.log(line)
}
function fail(msg, code) {
  say(`FAIL ${msg}`)
  say(`SMOKE SUMMARY: FAIL — packaged export smoke did not verify anything (${msg})`)
  process.exit(code)
}

// ── resolve the packaged dir (fail-closed) ──────────────────────────────────
const packagedDir = candidateDirs.find((d) => existsSync(d))
if (!packagedDir) {
  const looked = candidateDirs.length ? candidateDirs.join(', ') : '(none)'
  // An explicitly requested directory that is not there is ALWAYS a hard failure (exit 2), even for
  // a package tail step: the caller named it, so its absence is a broken build, not a platform gap.
  if (explicitDir || !allowSkip) {
    fail(
      `packaged directory does not exist: ${looked}. ` +
        'Build it first (e.g. `node ../../node_modules/electron-builder/cli.js --linux dir`) or set FATIAO_PACKAGED_DIR. ' +
        'A missing packaged directory is a FAILURE, never a SKIP.',
      2,
    )
  }
  say(`SKIP (本平台跳过): target ${resolvedTarget} was not produced on this host — looked for ${looked}`)
  say('SKIP is explicit and is NOT a pass: no export was verified here.')
  process.exit(0)
}

// ── required pieces ─────────────────────────────────────────────────────────
const exeCandidates = [
  join(packagedDir, 'fatiao-desktop'),
  join(packagedDir, 'fatiao-desktop.exe'),
  join(packagedDir, 'Fatiao.exe'),
  join(packagedDir, 'Fatiao.app', 'Contents', 'MacOS', 'Fatiao'),
  join(packagedDir, 'Contents', 'MacOS', 'Fatiao'),
]
const exe = exeCandidates.find((p) => existsSync(p))
const asar = join(packagedDir, 'resources', 'app.asar')
const officeLauncher = [
  join(packagedDir, 'resources', 'office', 'bin', 'dsoffice'),
  join(packagedDir, 'resources', 'office', 'bin', 'dsoffice.cmd'),
].find((p) => existsSync(p))

const missing = []
if (!exe) missing.push(`executable (looked for ${exeCandidates.map((p) => p.replace(packagedDir, '.')).join(', ')})`)
if (!existsSync(asar)) missing.push(`resources/app.asar`)
if (!officeLauncher) missing.push(`resources/office/bin/dsoffice[.cmd] (the bundled office engine launcher)`)
if (missing.length) {
  fail(`packaged dir ${packagedDir} is incomplete — missing ${missing.join('; ')}`, 1)
}
if (resolvedTarget.startsWith('win32-')) {
  const archProblems = assertPeMachine(readPeHeader(exe), resolvedTarget)
  if (archProblems.length) fail(archProblems.join('; '), 1)
}
if (allowSkip && !exeRunnable()) {
  say(`SKIP (本平台跳过): ${exe} cannot be executed on this host (wrong platform/arch for ${resolvedTarget})`)
  say('SKIP is explicit and is NOT a pass: no export was verified here.')
  process.exit(0)
}

function exeRunnable() {
  // A file named `fatiao-desktop` on a Windows tree, or Fatiao.exe on Linux, is a platform gap,
  // not a packaging bug. Only relevant when the caller opted into --allow-skip.
  if (process.platform === 'linux' && /\.(exe|app)$/i.test(exe)) return false
  if (process.platform === 'win32' && !/\.exe$/i.test(exe)) return false
  if (process.platform === 'darwin' && !/MacOS\/Fatiao$/.test(exe)) return false
  return true
}

// ── python3 (stdlib only) — required for the independent OOXML/PDF validation ──
const PY = ['python3', 'python'].find((c) => spawnSync(c, ['-c', 'print(1)']).status === 0)
if (!PY) fail('python3/python not found: the smoke validates xlsx/pptx with the stdlib `zipfile` module (no pip deps allowed)', 1)

// ── temp dirs (data isolation; cleaned in finally) ──────────────────────────
const cleanup = []
function mkTmp(prefix) {
  const d = mkdtempSync(join(tmpdir(), prefix))
  cleanup.push(d)
  return d
}

function runFilePython(program, args, cwd) {
  const res = spawnSync(PY, ['-c', program, ...args], { encoding: 'utf8', cwd, timeout: timeoutMs })
  return { status: res.status, out: `${res.stdout ?? ''}${res.stderr ?? ''}`, error: res.error }
}

const results = [] // { layer, ok, detail }

// ── layer (a): packaged engine, docx → pdf (no display needed) ──────────────
function layerEngine(sandboxDir) {
  const docx = (process.env.FATIAO_E2E_DOCX ?? '').trim() || join(sandboxDir, 'smoke.docx')
  const pdf = join(sandboxDir, 'engine-smoke.pdf')
  if (!(process.env.FATIAO_E2E_DOCX ?? '').trim()) {
    const mk = runFilePython(
      [
        'import sys, zipfile',
        'out = sys.argv[1]',
        'CT = """<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
        '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>"""',
        'RELS = """<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>"""',
        'DOC = """<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
        '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>Fatiao packaged smoke pack 打包冒烟</w:t></w:r></w:p><w:sectPr/></w:body></w:document>"""',
        'with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as z:',
        '    z.writestr("[Content_Types].xml", CT)',
        '    z.writestr("_rels/.rels", RELS)',
        '    z.writestr("word/document.xml", DOC)',
      ].join('\n'),
      [docx],
      packagedDir,
    )
    if (mk.status !== 0) {
      results.push({ layer: 'engine(dsoffice docx→pdf)', ok: false, detail: `docx fixture synthesis failed: ${mk.out.trim()}` })
      return
    }
  }

  const res = spawnSync(officeLauncher, ['convert', '--input', docx, '--output', pdf], {
    encoding: 'utf8',
    cwd: packagedDir,
    timeout: timeoutMs,
    shell: /\.cmd$/i.test(officeLauncher),
    // Deliberately NOT setting FATIAO_OFFICE_ELECTRON here, i.e. we use the launcher's own
    // resolution — the same resolution a real install gets (P1-C4: the POSIX launcher now prefers
    // the binary next to <resources>, so a packaged Linux tree runs its own Electron as Node and
    // needs no system `node`). The old note here said forcing the packaged binary failed with
    // `Cannot find module 'xmlchars/xml/1.0/ed5'`: that was the app.asar.unpacked-kit vs
    // app.asar-dependencies split, which no longer exists — the kit and its whole ESM closure ship
    // in resources/office/<platform>/node_modules/ and resolve inside that one tree.
    env: { ...process.env },
  })
  const out = `${res.stdout ?? ''}${res.stderr ?? ''}`.trim()
  if (res.error) {
    results.push({ layer: 'engine(dsoffice docx→pdf)', ok: false, detail: `spawn error: ${res.error.message}` })
    return
  }
  if (res.status !== 0) {
    results.push({ layer: 'engine(dsoffice docx→pdf)', ok: false, detail: `exit ${res.status}: ${out.slice(0, 300)}` })
    return
  }
  if (!existsSync(pdf)) {
    results.push({ layer: 'engine(dsoffice docx→pdf)', ok: false, detail: `engine reported success but wrote no file: ${out.slice(0, 200)}` })
    return
  }
  const bytes = statSync(pdf).size
  const head = readFileSync(pdf).subarray(0, 5).toString('latin1')
  if (head !== '%PDF-' || bytes <= 0) {
    results.push({ layer: 'engine(dsoffice docx→pdf)', ok: false, detail: `bad output: ${bytes} bytes, magic ${JSON.stringify(head)}` })
    return
  }
  results.push({ layer: 'engine(dsoffice docx→pdf)', ok: true, detail: `${bytes} bytes %PDF- | ${out.slice(0, 160)}` })
}

// ── layer (b): packaged Electron, three exports via FATIAO_E2E_ENTRY ─────────
function layerElectron(dataRoot, outDir) {
  const xvfb = !spawnSync('xvfb-run', ['--help'], { stdio: 'ignore', timeout: 5000 }).error
  const display = (process.env.DISPLAY ?? '').trim() || (process.env.WAYLAND_DISPLAY ?? '').trim()
  let cmd
  let args
  if (xvfb) {
    cmd = 'xvfb-run'
    args = ['-a', exe]
  } else if (display) {
    cmd = exe
    args = []
  } else {
    results.push({
      layer: 'electron(packagedExportE2e)',
      ok: false,
      detail:
        'no xvfb-run AND no DISPLAY/WAYLAND_DISPLAY: the packaged Electron cannot be started headless. ' +
        'Install Xvfb or run with a display — a silent pass here would hide that nothing was exported.',
    })
    return
  }

  // Chromium's setuid/user-namespace sandbox is frequently unavailable inside containers, and the
  // packaged smoke only asserts export BYTES — the sandbox is orthogonal to what is under test.
  // So: opt-in via FATIAO_E2E_NO_SANDBOX=1, automatically when running as root (Chromium refuses
  // its sandbox as uid 0), and one automatic retry if the first launch dies sandbox-style.
  const wantNoSandbox = process.env.FATIAO_E2E_NO_SANDBOX === '1' || (typeof process.getuid === 'function' && process.getuid() === 0)

  const env = {
    ...process.env,
    FATIAO_DATA_ROOT: dataRoot,
    FATIAO_E2E_ENTRY: 'packagedExportE2e',
    FATIAO_E2E_OUT_DIR: outDir,
    ELECTRON_DISABLE_SECURITY_WARNINGS: '1',
  }

  const attempt = (noSandbox) => {
    const runArgs = [...args, ...(noSandbox ? ['--no-sandbox'] : [])]
    const res = spawnSync(cmd, runArgs, { encoding: 'utf8', cwd: packagedDir, env, timeout: timeoutMs })
    return { status: res.status, out: `${res.stdout ?? ''}${res.stderr ?? ''}`, error: res.error }
  }

  let noSandbox = wantNoSandbox
  let res = attempt(noSandbox)
  if (res.error && res.error.code === 'ENOEXEC') {
    results.push({ layer: 'electron(packagedExportE2e)', ok: false, detail: `cannot exec ${exe}: ${res.error.message}` })
    return
  }
  const sandboxish = /SUID sandbox|sandbox helper|Failed to move to new namespace|namespace sandbox/i.test(res.out)
  if (!noSandbox && res.status !== 0 && sandboxish) {
    say('[smoke] sandbox failure detected → retrying with --no-sandbox (see the comment in packaged-export-smoke.mjs)')
    noSandbox = true
    res = attempt(true)
  }

  // Print the entry's own PASS/FAIL lines so the raw evidence is visible in the smoke log.
  const entryLines = res.out.split('\n').filter((l) => /^(PASS|FAIL) |^=== SUMMARY|^\[packagedExportE2e\]|^\[e2e-entry\]/.test(l))
  for (const l of entryLines) say(`  | ${l}`)

  if (res.error && res.error.code === 'ETIMEDOUT') {
    results.push({ layer: 'electron(packagedExportE2e)', ok: false, detail: `timeout after ${timeoutMs}ms` })
    return
  }
  if (res.status !== 0) {
    const tail = res.out.trim().split('\n').slice(-12).join(' / ').slice(0, 600)
    results.push({ layer: 'electron(packagedExportE2e)', ok: false, detail: `exit ${res.status}${noSandbox ? ' (--no-sandbox)' : ''}: ${tail}` })
    return
  }

  // Independent re-validation of the produced files (do NOT trust the entry's own verdict alone).
  const reportPath = join(outDir, 'e2e-report.json')
  if (!existsSync(reportPath)) {
    results.push({ layer: 'electron(packagedExportE2e)', ok: false, detail: `exit 0 but no ${reportPath}` })
    return
  }
  let report
  try {
    report = JSON.parse(readFileSync(reportPath, 'utf8'))
  } catch (e) {
    results.push({ layer: 'electron(packagedExportE2e)', ok: false, detail: `unreadable report: ${e.message}` })
    return
  }
  // The entry reports every road it ran; a road silently dropped (e.g. the host engine API) must
  // fail here rather than shrink the pass count. EXPECTED_ENTRY_JOBS is the contract.
  if (!report.ok || report.fail !== 0 || report.total !== EXPECTED_ENTRY_JOBS || report.pass !== EXPECTED_ENTRY_JOBS) {
    results.push({ layer: 'electron(packagedExportE2e)', ok: false, detail: `entry report not clean: ${JSON.stringify({ ok: report.ok, pass: report.pass, fail: report.fail, total: report.total, expected: EXPECTED_ENTRY_JOBS })}` })
    return
  }

  const validation = runFilePython(
    [
      'import re, sys, zipfile, os',
      'pdf, xlsx, pptx, engine_pdf = sys.argv[1], sys.argv[2], sys.argv[3], sys.argv[4]',
      'bad = []',
      'def want(c, m):',
      '    if not c: bad.append(m)',
      'def check_zip(path, label, required, slide_re, slide_msg):',
      '    if not os.path.isfile(path): bad.append(f"{label}: missing {path}"); return',
      '    if not zipfile.is_zipfile(path): bad.append(f"{label}: not a zip: {path}"); return',
      '    names = set(zipfile.ZipFile(path).namelist())',
      '    for r in required: want(r in names, f"{label}: missing {r}")',
      '    want(any(slide_re.match(n) for n in names), f"{label}: {slide_msg}")',
      'def check_pdf(path, label):',
      '    if not os.path.isfile(path): bad.append(f"{label}: missing {path}"); return',
      '    with open(path, "rb") as f: data = f.read()',
      '    want(data[:5] == b"%PDF-", f"{label}: bad magic {data[:5]!r}")',
      '    want(len(data) > 0, f"{label}: empty")',
      '    want(b"%%EOF" in data[-2048:], f"{label}: no %%EOF trailer")',
      'check_pdf(pdf, "pdf(printToPDF)")',
      'check_pdf(engine_pdf, "pdf(host engine API)")',
      'check_zip(xlsx, "xlsx", ["[Content_Types].xml", "xl/workbook.xml"], re.compile(r"^xl/worksheets/sheet[0-9]+\\.xml$"), "no xl/worksheets/sheetN.xml")',
      'check_zip(pptx, "pptx", ["[Content_Types].xml", "ppt/presentation.xml"], re.compile(r"^ppt/slides/slide[0-9]+\\.xml$"), "no ppt/slides/slideN.xml")',
      'print("VALIDATION PASS (python stdlib zipfile + PDF header)" if not bad else "VALIDATION FAIL: " + "; ".join(bad))',
      'sys.exit(1 if bad else 0)',
    ].join('\n'),
    [join(outDir, 'notes.pdf'), join(outDir, 'data.xlsx'), join(outDir, 'deck.pptx'), join(outDir, 'engine.pdf')],
    packagedDir,
  )
  const pdfBytes = existsSync(join(outDir, 'notes.pdf')) ? statSync(join(outDir, 'notes.pdf')).size : 0
  const xlsxBytes = existsSync(join(outDir, 'data.xlsx')) ? statSync(join(outDir, 'data.xlsx')).size : 0
  const pptxBytes = existsSync(join(outDir, 'deck.pptx')) ? statSync(join(outDir, 'deck.pptx')).size : 0
  const enginePdfBytes = existsSync(join(outDir, 'engine.pdf')) ? statSync(join(outDir, 'engine.pdf')).size : 0
  results.push({
    layer: 'electron(packagedExportE2e)',
    ok: validation.status === 0,
    detail:
      `${validation.out.trim().split('\n').pop()} | notes.pdf=${pdfBytes}B data.xlsx=${xlsxBytes}B deck.pptx=${pptxBytes}B engine.pdf=${enginePdfBytes}B` +
      (noSandbox ? ' | ran with --no-sandbox' : ''),
  })
}

// ── main ────────────────────────────────────────────────────────────────────
say(`[smoke] packaged dir: ${packagedDir} (target=${resolvedTarget}${explicitDir ? ', from FATIAO_PACKAGED_DIR' : ''})`)
say(`[smoke] executable:   ${exe}`)

const sandboxDir = mkTmp('fatiao-packed-smoke-')
const dataRoot = mkTmp('fatiao-packed-smoke-data-')
const outDir = join(dataRoot, 'e2e-exports')
mkdirSync(outDir, { recursive: true })

try {
  layerEngine(sandboxDir)
  layerElectron(dataRoot, outDir)
} finally {
  for (const d of cleanup) {
    try {
      rmSync(d, { recursive: true, force: true, maxRetries: 3 })
    } catch {
      /* best effort */
    }
  }
}

const failedLayers = results.filter((r) => !r.ok)
say('')
say('── packaged export smoke ──')
for (const r of results) say(`${r.ok ? 'PASS' : 'FAIL'} ${r.layer} | ${r.detail}`)

if (failedLayers.length) {
  say(`SMOKE SUMMARY: FAIL (${failedLayers.length}/${results.length} layers failed)`)
  process.exit(1)
}
if (results.length === 0) {
  say('SMOKE SUMMARY: FAIL (no layer ran — nothing was verified)')
  process.exit(1)
}
say(`SMOKE SUMMARY: PASS (${results.length}/${results.length} layers)`)
process.exit(0)
