#!/usr/bin/env node
// officeCli.selfcheck.mjs — P1-C3: the bundled engine CLI, its launcher, and the two
// backends the skills' Python chooses between.
//
// run: node apps/desktop/resources/skills/fatiao-docs/officeCli.selfcheck.mjs
//
// WHAT IS COVERED, AND WHY HERE
//   1 the Python behaviour suite (tests/officeCliBehaviour.py): precedence, the
//     cross-backend argv guard, recalc.py / pptx_render.py argv shapes, the
//     "nothing available" error, and the static call gate. Those assertions need no
//     engine, so they run on every host.
//   2 the REAL wasm engine on this host, four ways over:
//        a. the kit's own CLI directly (`capabilities --json` with NODE_PATH only)
//        b. the shipped launcher (resources/office/bin/dsoffice) in a repo-shaped temp
//           tree, resolving both the kit body and the staged payload by itself
//        c. the repo's own staged tree through the launcher as it ships
//        d. a real `recalculate` through the launcher: the output must be a non-empty
//           xlsx whose C1 formula now carries a cached <v>5</v>
//   3 fail-closed: the same launcher without a staged payload must exit non-zero with a
//     message naming what is missing (no silent success), and a kit that exists ONLY in
//     the repo/dev node_modules must be REFUSED rather than silently preferred — the
//     single-copy invariant P1-C4 established (the kit body + its whole runtime closure
//     live in the staged tree, because Node's ESM resolver ignores NODE_PATH and cannot
//     read app.asar; a second copy would resolve differently in the packaged app).
//
// Fixtures: mkdtemp(<tmp>/fatiao-…), removed in a finally (repo convention). Requires
// the @deepseek-ai/libreoffice-kit optional platform packages to be installed (pnpm
// installs every supportedArchitecture); if they are missing this FAILS rather than
// skipping — a silent skip here is how a build ships without an engine.

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import JSZip from 'jszip'

const HERE = dirname(fileURLToPath(import.meta.url))
const SKILLS = dirname(HERE)
const RESOURCES = dirname(SKILLS)
const REPO = resolve(RESOURCES, '..', '..', '..')
const KIT_CLI = join(REPO, 'node_modules', '@deepseek-ai', 'libreoffice-kit', 'lib', 'cli.js')

let passed = 0
let skipped = 0
const failures = []
function ok(cond, label) {
  if (cond) {
    passed++
    console.log('PASS', label)
  } else {
    failures.push(label)
    console.log('FAIL', label)
  }
}
function report(label) {
  skipped++
  console.log('SKIP', label)
}
function run(cmd, args, opts = {}) {
  const { timeout = 300_000, ...rest } = opts
  return spawnSync(cmd, args, { encoding: 'utf8', timeout, maxBuffer: 32 * 1024 * 1024, ...rest })
}
function json(text) {
  try { return JSON.parse(text) } catch { return null }
}

// ── python (the behaviour suite is python; a host without it cannot run these skills) ──
function resolvePython() {
  for (const name of ['python3', 'python']) {
    const probe = spawnSync(name, ['-c', 'import sys'], { encoding: 'utf8' })
    if (!probe.error) return name
    if (probe.error.code !== 'ENOENT') return name
  }
  return null
}

// ── the staged platform directory + engine package, derived the way the launcher and
//    officeEngine.ts derive them (linux ships the wasm payload under linux-x64) ────────
function hostTarget() {
  if (process.platform === 'linux') return 'linux-x64'
  if (process.platform === 'darwin') return process.arch === 'arm64' ? 'darwin-arm64' : 'darwin-x64'
  if (process.platform === 'win32') return process.arch === 'arm64' ? 'win32-arm64' : 'win32-x64'
  return null
}
const TARGET = hostTarget()
const ENGINE_PKG = TARGET === 'linux-x64' ? 'libreoffice-kit-wasm' : `libreoffice-kit-${TARGET}`
const ENGINE_DIR = join(REPO, 'node_modules', '@deepseek-ai', ENGINE_PKG)
const LAUNCHER_SRC = join(RESOURCES, 'office', 'bin', process.platform === 'win32' ? 'dsoffice.cmd' : 'dsoffice')
// The payload lives next to the app's node_modules in dev; that level is what NODE_PATH
// must name (each entry is searched as if it were a node_modules directory).
const NODE_MODULES_ENTRY = join(REPO, 'node_modules')

const tmpdirs = []
function makeTmp(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tmpdirs.push(dir)
  return dir
}

/**
 * A repo-shaped <tmp>/{node_modules,apps/desktop/resources} tree, so the launcher's own
 * discovery is exercised with no FATIAO_OFFICE_* override — an override would hide a
 * broken default.
 *
 * Per P1-C4 the kit body is staged where it ships: `<resources>/office/<platform>/
 * node_modules/@deepseek-ai/libreoffice-kit`, next to the engine payload and inside the
 * same `node_modules` that carries its runtime closure. `stageKit: false` reproduces the
 * OLD shape (kit only in the repo-level node_modules) so the harness can assert that the
 * launcher refuses it instead of silently running a second, differently-resolved copy.
 *
 * Everything else is symlinked back to the repo, as the real staged tree carries a real
 * copy: the assertions that matter here are about WHERE the launcher loads the kit from,
 * and the payload assertions only mean something if the engine can be reached through
 * the staged tree alone (no NODE_PATH, no upward walk out of the temp root).
 */
async function makeRepoShapedTree({ payload = true, stageKit = true } = {}) {
  const root = makeTmp('fatiao-officecli-tree-')
  const repoModules = join(REPO, 'node_modules')
  const topLevel = () => readdirSync(repoModules)
    .filter((entry) => entry !== '@deepseek-ai' && !entry.startsWith('.'))
    .filter((entry) => { try { return statSync(join(repoModules, entry)).isDirectory() } catch { return false } })

  mkdirSync(join(root, 'node_modules'), { recursive: true })
  for (const entry of topLevel()) {
    symlinkSync(join(repoModules, entry), join(root, 'node_modules', entry), 'dir')
  }

  const binDir = join(root, 'apps', 'desktop', 'resources', 'office', 'bin')
  mkdirSync(binDir, { recursive: true })
  cpSync(LAUNCHER_SRC, join(binDir, 'dsoffice'))
  chmodSync(join(binDir, 'dsoffice'), 0o755)

  // The staged tree: the engine payload AND the kit body's dependency closure live in
  // this one node_modules (that is what makes the tree self-resolving).
  const stagedModules = join(root, 'apps', 'desktop', 'resources', 'office', TARGET, 'node_modules')
  mkdirSync(join(stagedModules, '@deepseek-ai'), { recursive: true })
  for (const entry of topLevel()) {
    symlinkSync(join(repoModules, entry), join(stagedModules, entry), 'dir')
  }
  if (payload) {
    symlinkSync(ENGINE_DIR, join(stagedModules, '@deepseek-ai', ENGINE_PKG), 'dir')
  }

  const kitSrc = join(repoModules, '@deepseek-ai', 'libreoffice-kit')
  if (stageKit) {
    cpSync(kitSrc, join(stagedModules, '@deepseek-ai', 'libreoffice-kit'), { recursive: true })
  } else {
    mkdirSync(join(root, 'node_modules', '@deepseek-ai'), { recursive: true })
    cpSync(kitSrc, join(root, 'node_modules', '@deepseek-ai', 'libreoffice-kit'), { recursive: true })
  }
  return { root, launcher: join(binDir, 'dsoffice'), stagedModules }
}

/** A minimal single-sheet xlsx: A1=2, B1=3, C1==A1+B1 (with no cached value yet). */
async function minimalXlsx(path) {
  const zip = new JSZip()
  zip.file('[Content_Types].xml', '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>')
  zip.folder('_rels').file('.rels', '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>')
  zip.folder('xl').file('workbook.xml', '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Sheet1" sheetId="1" r:id="rId1"/></sheets></workbook>')
  zip.folder('xl').folder('_rels').file('workbook.xml.rels', '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>')
  zip.folder('xl').folder('worksheets').file('sheet1.xml', '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1"><v>2</v></c><c r="B1"><v>3</v></c><c r="C1"><f>A1+B1</f></c></row></sheetData></worksheet>')
  writeFileSync(path, await zip.generateAsync({ type: 'nodebuffer' }))
}

async function main() {
  // ── 1. the Python behaviour suite ───────────────────────────────────────────────────
  const python = resolvePython()
  if (!python) {
    ok(false, 'no python3/python on PATH — the skill behaviour suite could not be run')
  } else {
    const suite = run(python, [join(HERE, 'tests', 'officeCliBehaviour.py'), SKILLS], { timeout: 240_000 })
    const out = `${suite.stdout || ''}${suite.stderr || ''}`.trim()
    const passes = out.split('\n').filter((l) => l.startsWith('PASS')).length
    ok(suite.status === 0, `python behaviour suite passed (${passes} checks)` +
      (suite.status === 0 ? '' : `\n${out.split('\n').slice(-12).join('\n')}`))
  }

  // ── 2/3. the real engine ────────────────────────────────────────────────────────────
  if (!TARGET) {
    ok(false, `no engine target for ${process.platform}-${process.arch}`)
  } else if (!existsSync(join(ENGINE_DIR, 'package.json'))) {
    // Fail, do not skip: a missing optional package is exactly how a build ships without one.
    ok(false, `${ENGINE_PKG} is not installed at ${ENGINE_DIR} (pnpm installs every supported arch)`)
  } else if (process.platform === 'win32') {
    report('launcher execution on Windows (dsoffice.cmd needs cmd.exe; not covered by this harness)')
  } else {
    // (a) the kit's own CLI, the engine resolved purely through NODE_PATH.
    const direct = run(process.execPath, [KIT_CLI, 'capabilities', '--json'], {
      env: { ...process.env, NODE_PATH: NODE_MODULES_ENTRY },
    })
    const directJson = json(direct.stdout)
    ok(direct.status === 0 && directJson?.runtime?.backend === 'wasm',
      `the kit CLI resolves the engine through NODE_PATH alone (exit ${direct.status}, backend ${directJson?.runtime?.backend ?? '—'})`)
    ok(Array.isArray(directJson?.conversions) && directJson.conversions.length === 3,
      `capabilities lists all three conversion families (${(directJson?.conversions ?? []).map((c) => c.inputs.join('/')).join(' | ') || '—'})`)

    // (b) the shipped launcher in a repo-shaped tree, no overrides, NODE_PATH cleared:
    //     it must find BOTH the kit body and the payload in the one staged tree, and it
    //     must do so without NODE_PATH (Node's ESM resolver ignores it, P1-C4).
    const dev = await makeRepoShapedTree()
    const viaLauncher = run(dev.launcher, ['capabilities', '--json'], {
      env: { ...process.env, NODE_PATH: '' },
    })
    const launcherJson = json(viaLauncher.stdout)
    ok(viaLauncher.status === 0 && launcherJson?.runtime?.backend === 'wasm',
      `the bundled launcher runs the engine end to end (exit ${viaLauncher.status}, backend ${launcherJson?.runtime?.backend ?? '—'})`)
    ok((launcherJson?.runtime?.cliPath ?? '').startsWith(dev.stagedModules),
      `the launcher loaded the kit body from the ONE staged tree (cliPath ${launcherJson?.runtime?.cliPath ?? '—'})`)

    // (b2) the single-copy invariant. A kit that exists ONLY in the repo/dev
    //      node_modules (the pre-P1-C4 shape) must be REFUSED rather than silently
    //      preferred: two copies resolve their ESM closure differently, which is exactly
    //      the bug that made the packaged CLI die with ERR_MODULE_NOT_FOUND outside the
    //      repo while passing inside it.
    const repoOnly = await makeRepoShapedTree({ stageKit: false })
    const refused = run(repoOnly.launcher, ['capabilities', '--json'], {
      env: { ...process.env, NODE_PATH: '' },
    })
    ok(refused.status === 5 && /cannot locate the engine CLI in the staged tree/.test(refused.stderr || ''),
      `a kit that only exists in the repo/dev node_modules is refused (exit ${refused.status}: ${(refused.stderr || '').trim().slice(0, 90)})`)

    // (c) the repo's own staged tree, through the launcher exactly as it ships — no
    //     fixture at all. This is the tree the developer's machine and the packaged app
    //     both use, so it must be staged (a missing kit/payload is a failure, not a skip).
    const inRepo = run(LAUNCHER_SRC, ['capabilities', '--json'], { env: { ...process.env, NODE_PATH: '' } })
    const inRepoJson = json(inRepo.stdout)
    ok(inRepo.status === 0 && inRepoJson?.runtime?.backend === 'wasm',
      `the repo's own staged tree runs through the shipped launcher (exit ${inRepo.status}, backend ${inRepoJson?.runtime?.backend ?? '—'})`)
    ok((inRepoJson?.runtime?.cliPath ?? '').startsWith(join(RESOURCES, 'office', TARGET, 'node_modules')),
      `…and it is the repo's staged kit that answered (cliPath ${inRepoJson?.runtime?.cliPath ?? '—'})`)

    // (c) the packaged shape is covered elsewhere: the app.asar/asarUnpack branches that
    //     used to live here described the pre-P1-C4 layout (kit inside app.asar). Since
    //     P1-C4 the kit is NOT in app.asar at all — the staged tree above IS the packaged
    //     shape — so the packaging gate (`verify-bundled-payloads.mjs`, which asserts
    //     `app.asar holds no @deepseek-ai copy`) and the out-of-repo smoke
    //     (`scripts/packaged-export-smoke.mjs`) own those assertions. Duplicating them
    //     here against a synthetic asar would only re-test a layout that no longer ships.

    // (d) a REAL recalculate through the launcher: the cached formula value must land.
    const work = makeTmp('fatiao-officecli-work-')
    const input = join(work, 'in.xlsx')
    const output = join(work, 'out.xlsx')
    await minimalXlsx(input)
    const recalc = run(dev.launcher, ['recalculate', '--input', input, '--output', output], {
      env: { ...process.env, NODE_PATH: '' },
    })
    const produced = existsSync(output) ? readFileSync(output) : Buffer.alloc(0)
    ok(recalc.status === 0 && produced.length > 0 && produced.subarray(0, 2).toString('latin1') === 'PK',
      `a real recalculate through the launcher produced a non-empty xlsx (${produced.length} bytes, exit ${recalc.status})`)
    let recalculated = ''
    try {
      const zip = await JSZip.loadAsync(produced)
      recalculated = await zip.file('xl/worksheets/sheet1.xml').async('string')
    } catch { /* asserted below */ }
    ok(recalculated.includes('<v>5</v>') && recalculated.includes('A1+B1'),
      'the recalculated workbook keeps the formula AND carries its cached value (C1 = 5)')

    // (e) fail-closed: the same launcher with no staged payload -> non-zero + the reason.
    const empty = await makeRepoShapedTree({ payload: false })
    const missing = run(empty.launcher, ['capabilities', '--json'], { env: { ...process.env, NODE_PATH: '' } })
    ok(missing.status !== 0 && /not staged/i.test(missing.stderr || ''),
      `an unstaged payload exits non-zero with the reason (exit ${missing.status}: ${(missing.stderr || '').trim().slice(0, 100)})`)
  }
}

try {
  await main()
} catch (err) {
  failures.push(`harness error: ${err?.stack ?? err}`)
  console.log('FAIL', `harness error: ${err?.message ?? err}`)
} finally {
  for (const dir of tmpdirs) {
    try { rmSync(dir, { recursive: true, force: true }) } catch { /* best effort */ }
  }
}

const total = passed + failures.length + skipped
console.log(`\nofficeCli.selfcheck: ${passed}/${total} assertions passed` +
  (skipped ? `, ${skipped} not applicable on this host` : '') +
  (failures.length ? `, ${failures.length} failed` : ''))
process.exit(failures.length ? 1 : 0)
