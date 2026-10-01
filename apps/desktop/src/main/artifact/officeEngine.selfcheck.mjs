#!/usr/bin/env node
// officeEngine.selfcheck.mjs — P1-C2: engine resolution (the NODE_PATH contract), the error-code
// mapping, and one REAL `.docx → PDF` conversion through the wasm payload C1 stages.
//
// run: node --import tsx apps/desktop/src/main/artifact/officeEngine.selfcheck.mjs
//
// What is covered, and why each part is here rather than in a unit test:
//   1 pure: platform → staged directory / engine package (linux-x64 MUST map to the `-wasm` package)
//   2 pure: kit failure category → E_OFFICE_* + a timeout message that is not the generic one
//   3 pure: the unsupported-format gate (.wps) answers BEFORE the engine is looked for
//   4 drift: our format copy == the installed kit's CONVERSION_FORMATS
//   5 fail-closed: missing root → E_OFFICE_BINARY_MISSING without throwing; an existing output path
//     is refused and left alone; engineFontInventory() is undefined (never an invented empty set)
//   6 the NODE_PATH contract: a probe anchored in a tree that has no engine fails before and resolves
//     after `ensureEngineResolvable`; a second call does not grow NODE_PATH; an environment that
//     already resolves is not touched at all
//   7 the real thing: a hand-made minimal .docx rendered by the staged wasm engine → `%PDF-`, non-empty,
//     backend 'wasm', missingFonts an array; then the engine's missing-font report through the shared
//     FontInventory seam
//
// Fixtures: mkdtemp(<tmp>/fatiao-…), removed in a finally (repo convention). The 146 MB wasm payload
// is NOT copied — the staged root links to the installed package, so the layout under test is a real
// node_modules tree without a second copy of the engine.

import assert from 'node:assert/strict'
import Module, { createRequire } from 'node:module'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import JSZip from 'jszip'
import { missingFonts as sharedMissingFonts } from '@fatiao/shared'
import {
  CONVERSION_MATRIX,
  classifyConversion,
  convertWithEngine,
  disposeConverter,
  engineFailureMessage,
  engineFontFallbacks,
  engineFontInventory,
  engineFormatMatrix,
  engineMissingFonts,
  engineTargetFor,
  ensureEngineResolvable,
  getConverter,
  mapEngineErrorCode,
  recordEngineFontObservation,
  resetEngineFontObservations,
  resolveEngineRoot,
  setEngineRootOverride,
} from './officeEngine.ts'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO = resolve(HERE, '../../../../..')
const WASM_PKG = join(REPO, 'node_modules', '@deepseek-ai', 'libreoffice-kit-wasm')
const KIT_ENTRY = join(REPO, 'node_modules', '@deepseek-ai', 'libreoffice-kit', 'lib', 'index.js')

let n = 0
function ok(cond, label) {
  assert.ok(cond, label)
  n++
  console.log('PASS', label)
}

// NODE_PATH starts empty for this process so "was it injected?" is a question with a deterministic
// answer (nothing here leaks to the parent: the env change dies with this process).
delete process.env.NODE_PATH

// ── 1. platform → staged directory / engine package ─────────────────────────────────────────────

{
  const expect = {
    'win32-x64': '@deepseek-ai/libreoffice-kit-win32-x64',
    'win32-arm64': '@deepseek-ai/libreoffice-kit-win32-arm64',
    'darwin-arm64': '@deepseek-ai/libreoffice-kit-darwin-arm64',
    'darwin-x64': '@deepseek-ai/libreoffice-kit-darwin-x64',
  }
  for (const [platform, pkg] of Object.entries(expect)) {
    const t = engineTargetFor(platform)
    ok(t?.target === platform && t?.enginePackage === pkg && t?.backend === 'native', `${platform} → ${pkg} (native)`)
  }
  // Linux ships wasm: the DIRECTORY is the platform id, the PACKAGE is the wasm one. Getting this
  // pair wrong is the one mistake that makes a Linux build resolve nothing at runtime.
  const linux = engineTargetFor('linux-x64')
  ok(linux?.target === 'linux-x64', 'linux-x64 keeps the platform id as its staged directory')
  ok(linux?.enginePackage === '@deepseek-ai/libreoffice-kit-wasm' && linux?.backend === 'wasm', 'linux-x64 → the -wasm engine package (backend wasm)')
  ok(engineTargetFor('linux-arm64') === undefined, 'an unsupported host has no engine target')
}

// ── 2. error mapping ────────────────────────────────────────────────────────────────────────────

{
  const E = (k) => `E_OFFICE_${k}`
  ok(mapEngineErrorCode('unavailable') === E('BINARY_MISSING'), 'unavailable → E_OFFICE_BINARY_MISSING')
  ok(mapEngineErrorCode('unsupported-format') === E('UNSUPPORTED'), 'unsupported-format → E_OFFICE_UNSUPPORTED')
  for (const code of ['invalid-document', 'timeout', 'input-too-large', 'output-too-large', 'invalid-output', 'failed']) {
    ok(mapEngineErrorCode(code) === E('ENGINE'), `${code} → E_OFFICE_ENGINE`)
  }
  ok(mapEngineErrorCode(undefined) === E('ENGINE') && mapEngineErrorCode('nonsense') === E('ENGINE'), 'an unknown/absent code falls back to E_OFFICE_ENGINE')

  const timeoutMsg = engineFailureMessage('timeout')
  ok(/超时/.test(timeoutMsg), `the timeout message names the timeout (${timeoutMsg})`)
  ok(timeoutMsg !== engineFailureMessage('failed'), 'a timeout is distinguishable from a generic engine failure')
  ok(/64 MiB/.test(engineFailureMessage('input-too-large')) && /128 MiB/.test(engineFailureMessage('output-too-large')), 'the size failures name their limit')
  ok(engineFailureMessage(undefined, 'boom').includes('boom'), 'the generic message keeps the engine text for diagnostics')
}

// ── 3. the unsupported-format gate is pure (it must answer with no engine at all) ───────────────

{
  const unsupported = (r) => r.ok === false && r.code === 'E_OFFICE_UNSUPPORTED'
  ok(classifyConversion('/x/a.docx', '/x/b.pdf', 'render').ok, '.docx → .pdf is a supported render')
  ok(classifyConversion('/x/a.pptx', '/x/b.pdf', 'render').ok, '.pptx → .pdf is a supported render')
  ok(classifyConversion('/x/a.xlsx', '/x/b.pdf', 'render').ok, '.xlsx → .pdf is a supported render')
  ok(unsupported(classifyConversion('/x/a.wps', '/x/b.pdf', 'render')), '.wps → E_OFFICE_UNSUPPORTED')
  ok(unsupported(classifyConversion('/x/a.docx', '/x/b.txt', 'render')), 'render only produces PDF')
  ok(classifyConversion('/x/a.docx', '/x/b.txt', 'convert').ok, 'convert can still produce txt for a writer document')
  ok(unsupported(classifyConversion('/x/a.pptx', '/x/b.csv', 'convert')), 'csv is not an impress output')
  ok(classifyConversion('/x/a.xlsx', '/x/b.xlsx', 'recalculate').ok, 'xlsx → xlsx recalculation is supported')
  ok(unsupported(classifyConversion('/x/a.docx', '/x/b.xlsx', 'recalculate')), 'recalculation needs a spreadsheet')
}

// ── 4. our format copy must not drift from the installed kit ───────────────────────────────────

{
  const theirs = await engineFormatMatrix()
  const same = theirs.length === CONVERSION_MATRIX.length &&
    theirs.every((t, i) => t.inputs.join() === CONVERSION_MATRIX[i].inputs.join() && t.outputs.join() === CONVERSION_MATRIX[i].outputs.join())
  ok(same, `CONVERSION_MATRIX matches the installed kit's CONVERSION_FORMATS (${theirs.map((t) => t.inputs.join('/')).join(' | ')})`)
  const groups = engineFontFallbacks()
  ok(groups.length > 0 && groups.every((g) => g.length >= 2 && typeof g[0] === 'string'), `the shared fallback table became ${groups.length} ordered family groups`)
  ok(groups.some((g) => g[0].toLowerCase() === 'calibri' && g.includes('Carlito')), 'Calibri → Carlito survives the reshape')
}

// ── fixtures ───────────────────────────────────────────────────────────────────────────────────

const tmp = mkdtempSync(join(tmpdir(), 'fatiao-office-engine-'))
const stagedRoot = join(tmp, 'office', 'linux-x64')
const engineDir = join(stagedRoot, 'node_modules', '@deepseek-ai', 'libreoffice-kit-wasm')
const missingRoot = join(tmp, 'not-staged', 'linux-x64')
// An anchor inside a tree that contains NO engine: this is what makes "did NODE_PATH do it?" a real
// question (a probe anchored in the repo would find the repo's own install of the same package).
const probeAnchor = join(tmp, 'app', 'node_modules', '@deepseek-ai', 'libreoffice-kit', 'lib', 'index.js')

try {
  ok(existsSync(WASM_PKG), 'the wasm engine package is installed (pnpm installs every supported arch)')
  mkdirSync(dirname(engineDir), { recursive: true })
  symlinkSync(WASM_PKG, engineDir, 'dir')

  // ── 5. fail-closed paths ─────────────────────────────────────────────────────────────────────

  const docxPath = join(tmp, 'in.docx')
  const pdfPath = join(tmp, 'out.pdf')
  const zip = new JSZip()
  zip.file('[Content_Types].xml', '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>')
  zip.folder('_rels').file('.rels', '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>')
  zip.folder('word').file('document.xml', '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>Hello Fatiao engine</w:t></w:r></w:p></w:body></w:document>')
  writeFileSync(docxPath, await zip.generateAsync({ type: 'nodebuffer' }))

  ok(resolveEngineRoot({ root: missingRoot }).root === null, 'an unstaged root resolves to null, not to "some engine"')

  // .wps must be refused by the gate even though the engine directory does not exist at all.
  const wps = await convertWithEngine({ inputPath: join(tmp, 'x.wps'), outputPath: join(tmp, 'x.pdf'), engineRoot: missingRoot })
  ok(wps.ok === false && wps.code === 'E_OFFICE_UNSUPPORTED', `.wps is refused as unsupported before the engine is looked for (${wps.code})`)
  const gone = await convertWithEngine({ inputPath: docxPath, outputPath: pdfPath, engineRoot: missingRoot })
  ok(gone.ok === false && gone.code === 'E_OFFICE_BINARY_MISSING', `an unstaged engine → E_OFFICE_BINARY_MISSING, no throw (${gone.code})`)
  const ensuredMissing = ensureEngineResolvable(missingRoot, { enginePackage: '@deepseek-ai/libreoffice-kit-wasm', probeFrom: probeAnchor })
  ok(ensuredMissing.ok === false && ensuredMissing.reason === 'root-missing' && ensuredMissing.injected === false, 'a missing root is not injected into NODE_PATH')

  const staleBefore = 'stale-document-that-must-survive'
  writeFileSync(pdfPath, staleBefore)
  const stale = await convertWithEngine({ inputPath: docxPath, outputPath: pdfPath, engineRoot: stagedRoot })
  ok(stale.ok === false && stale.code === 'E_OFFICE_ENGINE' && /已存在/.test(stale.message), `an existing output path is refused, not overwritten (${stale.code})`)
  ok(readFileSync(pdfPath, 'utf8') === staleBefore, 'the file we refused to overwrite is untouched')
  rmSync(pdfPath)

  setEngineRootOverride({ root: missingRoot, probeFrom: probeAnchor })
  ok(engineFontInventory() === undefined, 'engineFontInventory() is undefined when the engine is unavailable (no invented empty set)')
  ok(engineMissingFonts(['Arial']) === undefined, 'engineMissingFonts() is undefined when the engine is unavailable')
  setEngineRootOverride(null)

  // ── 6. the NODE_PATH contract ─────────────────────────────────────────────────────────────────

  const probe = () => {
    try {
      return createRequire(probeAnchor).resolve('@deepseek-ai/libreoffice-kit-wasm/package.json')
    } catch {
      return null
    }
  }
  ok(probe() === null, 'before injection the engine is NOT resolvable from the staged-less tree')

  // The exact NODE_PATH level is a measured fact, not a guess: entries are searched as
  // node_modules-style directories THEMSELVES (`<entry>/<pkg>`). The staged ROOT therefore does not
  // work, and this assertion is what keeps the C1 receipt's off-by-one from being re-introduced.
  process.env.NODE_PATH = stagedRoot
  Module._initPaths()
  ok(probe() === null, 'the staged ROOT as a NODE_PATH entry resolves nothing (entries are not walked into node_modules/)')
  delete process.env.NODE_PATH

  const first = ensureEngineResolvable(stagedRoot, { enginePackage: '@deepseek-ai/libreoffice-kit-wasm', probeFrom: probeAnchor })
  ok(first.ok === true && first.injected === true, `ensureEngineResolvable injected the resolution entry (${first.resolvedPath && first.resolvedPath.replace(REPO, '<repo>')})`)
  ok(first.entries?.length === 1 && first.entries[0] === join(stagedRoot, 'node_modules'), `it injected the staged root's node_modules (${first.entries?.[0]})`)
  const resolvedNow = probe()
  ok(resolvedNow !== null, 'after injection the engine resolves by package name')
  // require.resolve realpaths the link, so the answer points at the installed payload the staged tree
  // links to — that IS the staged payload, not a second copy of anything.
  ok(resolvedNow === join(realpathSync(WASM_PKG), 'package.json'), 'the resolved package is the staged payload itself')
  const listed = (process.env.NODE_PATH ?? '').split(':').filter(Boolean)
  ok(listed.length === 1 && listed[0] === join(stagedRoot, 'node_modules'), `NODE_PATH carries exactly that one entry (${process.env.NODE_PATH})`)

  const nodePathAfterFirst = process.env.NODE_PATH
  const second = ensureEngineResolvable(stagedRoot, { enginePackage: '@deepseek-ai/libreoffice-kit-wasm', probeFrom: probeAnchor })
  ok(second.ok === true && second.injected === false && process.env.NODE_PATH === nodePathAfterFirst, 'a second call does not append NODE_PATH again (idempotent)')
  ok((process.env.NODE_PATH ?? '').split(':').filter((p) => p === join(stagedRoot, 'node_modules')).length === 1, 'the entry appears exactly once after two calls')

  const noop = ensureEngineResolvable(stagedRoot, { enginePackage: '@deepseek-ai/libreoffice-kit-wasm', probeFrom: KIT_ENTRY })
  ok(noop.ok === true && noop.injected === false && process.env.NODE_PATH === nodePathAfterFirst, 'an environment that already resolves the engine is left untouched')

  // ── 6b. 注入必须穿透 `{ root: undefined }` ─────────────────────────────────────────────────────
  // 调用方（含 convertWithEngine 的默认路）经常把可选的 root 一路透传下来，于是
  // `resolveEngineRoot({ root: undefined })` 这种形状随处可见。裸展开会让这个 undefined 覆盖掉
  // `setEngineRootOverride()` 注入的值 —— 测试注入**静默失效**，而现场看起来像「引擎没 stage」。
  // 用 staged 根做断言：它不在任何 discovery 候选里，所以「仍然解析到它」才证明注入没被抹掉。
  {
    setEngineRootOverride({ root: stagedRoot, probeFrom: probeAnchor })
    const viaUndefined = resolveEngineRoot({ root: undefined })
    ok(
      viaUndefined.root === stagedRoot,
      `an explicit { root: undefined } does not erase the injected root (got ${String(viaUndefined.root)})`,
    )
    const explicitWins = resolveEngineRoot({ root: missingRoot })
    ok(explicitWins.root !== stagedRoot, 'an explicit root from the caller still wins over the injected one')
    setEngineRootOverride(null)
  }

  // ── 7. the real conversion (staged wasm payload) ──────────────────────────────────────────────

  const t0 = Date.now()
  const real = await convertWithEngine({ inputPath: docxPath, outputPath: pdfPath, engineRoot: stagedRoot, probeFrom: probeAnchor })
  ok(real.ok === true, `a real .docx → PDF conversion succeeded in ${Date.now() - t0} ms (${real.ok ? '' : `${real.code} ${real.message}`})`)
  const pdf = readFileSync(pdfPath)
  ok(pdf.length > 0 && pdf.subarray(0, 5).toString('latin1') === '%PDF-', `the output is a real, non-empty PDF (${pdf.length} bytes, magic ${pdf.subarray(0, 5).toString('latin1')})`)
  ok(real.backend === 'wasm', `the converter reported the wasm backend (${real.backend})`)
  ok(Array.isArray(real.missingFonts), `missingFonts is an array (${JSON.stringify(real.missingFonts)})`)

  // ── 8. missingFonts → the shared FontInventory seam ──────────────────────────────────────────

  setEngineRootOverride({ root: stagedRoot, probeFrom: probeAnchor })
  const inventory = engineFontInventory()
  ok(!!inventory && typeof inventory.has === 'function', 'engineFontInventory() answers once the engine is available')
  resetEngineFontObservations()
  recordEngineFontObservation(['Fatiao Missing Face (selfcheck)'])
  const reported = engineMissingFonts(['Fatiao Missing Face (selfcheck)', 'Arial', 'Calibri'])
  ok(
    Array.isArray(reported) && reported.length === 1 && reported[0] === 'Fatiao Missing Face (selfcheck)',
    `the engine's missing-font report becomes the shared "declared here, absent here" answer (${JSON.stringify(reported)})`,
  )
  ok(inventory.has('Arial') === true, 'a family the engine did not report absent answers present (no invented absences)')
  ok(
    sharedMissingFonts(['Fatiao Missing Face (selfcheck)'], inventory).length === 1,
    'the shared missingFonts() reads the engine inventory through the same seam',
  )
  setEngineRootOverride(null)

  // ── 9. one converter per process ─────────────────────────────────────────────────────────────

  const a = await getConverter({ engineRoot: stagedRoot, probeFrom: probeAnchor })
  const b = await getConverter({ engineRoot: stagedRoot, probeFrom: probeAnchor })
  ok(a.ok === true && b.ok === true && a.converter === b.converter, 'getConverter() hands back the same converter instance (singleton)')
  ok(b.reused === true, 'the second call reports the cached converter')
  const hostTarget = engineTargetFor(`${process.platform}-${process.arch}`)
  if (hostTarget) ok(a.converter.backend === hostTarget.backend, `the converter's own backend matches the target table (${a.converter.backend})`)

  await disposeConverter()
  const afterDispose = await getConverter({ engineRoot: missingRoot, probeFrom: probeAnchor })
  ok(
    afterDispose.ok === false && afterDispose.code === 'E_OFFICE_BINARY_MISSING',
    `after disposal an unstaged engine is still fail-closed (${afterDispose.ok ? 'ok' : `${afterDispose.code} ${afterDispose.message}`})`,
  )
} finally {
  try {
    await disposeConverter()
  } catch {
    /* nothing left to dispose */
  }
  setEngineRootOverride(null)
  rmSync(tmp, { recursive: true, force: true })
}

console.log(`\nofficeEngine.selfcheck: ${n} assertions passed`)
