/**
 * Run: node apps/desktop/src/main/artifact/artifactImport.selfcheck.mjs
 * Node only. Temp dataRoot + session index. No electron.
 */
import { createRequire } from 'module'
import { mkdtempSync, writeFileSync, mkdirSync, rmSync, existsSync } from 'fs'
import { join, dirname } from 'path'
import { fileURLToPath } from 'url'
import { tmpdir } from 'os'
import { createJiti } from 'jiti'

const require = createRequire(import.meta.url)
const here = dirname(fileURLToPath(import.meta.url))
const jiti = createJiti(here)

function assert(cond, label) {
  if (!cond) {
    console.error('FAIL:', label)
    process.exit(1)
  }
  console.log('PASS:', label)
}

const { setArtifactDataRoot } = await jiti.import('./store.ts')
const { setSessionsDataRoot } = await jiti.import('../session/store.ts')
const { registerArtifactImportTools } = await jiti.import('../tools/artifactImportTools.ts')
const { invokeTool } = await jiti.import('../tools/registry.ts')
const { withAgentSessionId } = await jiti.import('../agent/runContext.ts')

const root = mkdtempSync(join(tmpdir(), 'fatiao-artifact-import-'))
process.env.FATIAO_DATA_ROOT = root
setArtifactDataRoot(root)
setSessionsDataRoot(root)

registerArtifactImportTools()

const sessionId = 'sess_artifact_import_1'
const cwd = join(root, 'sessions', '20260824', '120000')
mkdirSync(cwd, { recursive: true })
mkdirSync(join(root, 'sessions'), { recursive: true })
writeFileSync(
  join(root, 'sessions', 'index.json'),
  JSON.stringify({
    version: 1,
    items: [
      {
        sessionId,
        relativeDir: '20260824/120000',
        createdDate: '20260824',
        folderName: '120000',
        createdAt: Date.now(),
      },
    ],
  }),
)

try {
  // prepare files
  writeFileSync(join(cwd, 'note.md'), '# hello\n')
  writeFileSync(join(cwd, '.secret'), 'hidden')
  // file outside cwd: sibling dir under sessions/20260824
  const outsidePath = join(cwd, '..', 'outside.bin')
  writeFileSync(outsidePath, 'outside-bytes')
  // absolute outside file at dataRoot level
  const absOutside = join(root, 'outside-abs.bin')
  writeFileSync(absOutside, 'abs-outside')

  // 1. Happy
  const happy = await withAgentSessionId(sessionId, () =>
    invokeTool('artifact.import', { path: 'note.md' }),
  )
  assert(happy && happy.ok === true, `happy ok true (got ${JSON.stringify(happy)})`)
  assert(
    happy.value && typeof happy.value.id === 'string' && happy.value.id.length > 0,
    `happy value.id string (got ${JSON.stringify(happy.value)})`,
  )

  // 2. Missing
  const missing = await withAgentSessionId(sessionId, () =>
    invokeTool('artifact.import', { path: 'no-such.bin' }),
  )
  assert(missing && missing.ok === false, `missing ok:false (got ${JSON.stringify(missing)})`)

  // 3. Jail relative escape
  const jail = await withAgentSessionId(sessionId, () =>
    invokeTool('artifact.import', { path: '../outside.bin' }),
  )
  assert(jail && jail.ok === false, `jail ../outside ok:false (got ${JSON.stringify(jail)})`)

  // 4. Absolute outside cwd
  const absJail = await withAgentSessionId(sessionId, () =>
    invokeTool('artifact.import', { path: absOutside }),
  )
  assert(absJail && absJail.ok === false, `absolute outside ok:false (got ${JSON.stringify(absJail)})`)

  // 5. Dotfile in cwd
  const dot = await withAgentSessionId(sessionId, () =>
    invokeTool('artifact.import', { path: '.secret' }),
  )
  assert(dot && dot.ok === false, `dotfile ok:false (got ${JSON.stringify(dot)})`)

  // 6. No ALS session (call without withAgentSessionId)
  const noAls = await invokeTool('artifact.import', { path: 'note.md' })
  assert(noAls && noAls.ok === false, `no ALS ok:false (got ${JSON.stringify(noAls)})`)

  // 7. .xlsx import keeps EVERY worksheet: route .xlsx→sheet, artifact content is the full model
  {
    const { loadArtifact } = await jiti.import('./store.ts')
    const { default: JSZip } = await import('jszip')
    const zip = new JSZip()
    zip.file('[Content_Types].xml', `<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/worksheets/sheet2.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.styles+xml"/></Types>`)
    zip.file('_rels/.rels', `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>`)
    zip.file('xl/workbook.xml', `<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="第一张" sheetId="1" r:id="rId1"/><sheet name="第二张" sheetId="2" r:id="rId2"/></sheets></workbook>`)
    zip.file('xl/_rels/workbook.xml.rels', `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet2.xml"/><Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>`)
    zip.file('xl/styles.xml', `<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"/>`)
    zip.file('xl/worksheets/sheet1.xml', `<?xml version="1.0"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>keep1</t></is></c></row></sheetData></worksheet>`)
    zip.file('xl/worksheets/sheet2.xml', `<?xml version="1.0"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>keep2</t></is></c><c r="B1"><v>9</v></c></row></sheetData></worksheet>`)
    writeFileSync(join(cwd, 'book.xlsx'), await zip.generateAsync({ type: 'nodebuffer' }))

    const res = await withAgentSessionId(sessionId, () => invokeTool('artifact.import', { path: 'book.xlsx' }))
    assert(res && res.ok === true, `xlsx import ok (got ${JSON.stringify(res)})`)
    assert(res.value.format === 'sheet', `xlsx card format is sheet (got ${res.value.format})`)
    const doc = await loadArtifact(res.value.id)
    assert(doc && doc.content.format === 'sheet', 'stored artifact content.format sheet')
    assert(doc.content.sheet.sheets.length === 2, `both worksheets stored (got ${doc.content.sheet.sheets.length})`)
    assert(doc.content.sheet.sheets[0].name === '第一张' && doc.content.sheet.sheets[1].name === '第二张', 'worksheet names+order kept')
    const b = doc.content.sheet.sheets[1].cells.map((c) => [c.ref, c.value.v])
    assert(b.some(([ref, v]) => ref === 'A1' && v === 'keep2'), 'second worksheet cells kept')
    assert(doc.sourcePath === 'book.xlsx', 'sourcePath recorded')
    // 2026-10-01: conversion succeeds but the original is KEPT (no delete-on-import) and a copy is
    // preserved under artifacts/ so a later PDF export can re-render it with the engine.
    assert(existsSync(join(cwd, 'book.xlsx')), 'original .xlsx KEPT after successful import')
    assert(typeof doc.originalRef === 'string' && doc.originalRef.endsWith('.xlsx'), `originalRef recorded (${doc.originalRef})`)
    assert(existsSync(join(root, doc.originalRef)), 'preserved original copy exists on disk')
  }

  // 8. SVG import (issue #108): default → image; preferFile:true → file card
  {
    const { loadArtifact } = await jiti.import('./store.ts')
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8"><circle cx="4" cy="4" r="3"/></svg>'
    writeFileSync(join(cwd, 'icon.svg'), svg)

    const imgRes = await withAgentSessionId(sessionId, () =>
      invokeTool('artifact.import', { path: 'icon.svg' }),
    )
    assert(imgRes && imgRes.ok === true, `svg import ok (got ${JSON.stringify(imgRes)})`)
    assert(imgRes.value.format === 'image', `svg default import format image (got ${imgRes.value.format})`)
    const imgDoc = await loadArtifact(imgRes.value.id)
    assert(imgDoc && imgDoc.content.format === 'image', 'stored svg image content.format image')

    const fileRes = await withAgentSessionId(sessionId, () =>
      invokeTool('artifact.import', { path: 'icon.svg', preferFile: true }),
    )
    assert(fileRes && fileRes.ok === true, `svg preferFile import ok (got ${JSON.stringify(fileRes)})`)
    assert(fileRes.value.format === 'file', `svg preferFile format file (got ${fileRes.value.format})`)
    assert(fileRes.value.id !== imgRes.value.id, 'svg preferFile returns a distinct file card')
    const fileDoc = await loadArtifact(fileRes.value.id)
    assert(
      fileDoc && fileDoc.content.format === 'file' && typeof fileDoc.content.path === 'string' && fileDoc.content.path.endsWith('icon.svg'),
      'stored svg file card keeps path',
    )
  }

  console.log('artifactImport.selfcheck: all passed')
} finally {
  rmSync(root, { recursive: true, force: true })
}

void require
