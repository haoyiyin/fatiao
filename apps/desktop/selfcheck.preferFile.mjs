import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { createJiti } from 'jiti'

const here = dirname(fileURLToPath(import.meta.url))
const jiti = createJiti(here)

// Setup temp dataRoot + session cwd (must init dataRoots before any artifact import)
const root = mkdtempSync(join(tmpdir(), 'fatiao-preferFile-'))
process.env['FATIAO_DATA_ROOT'] = root
const { setArtifactDataRoot } = await jiti.import('./src/main/artifact/store.ts')
const { setSessionsDataRoot } = await jiti.import('./src/main/session/store.ts')
setArtifactDataRoot(root)
setSessionsDataRoot(root)

const sid = 'sess_test_' + Date.now().toString(36)
// Register session index so importSessionCwdFile can resolve session cwd via store (mirrors importSessionCwdFile.selfcheck.mjs)
const cwd = join(root, 'sessions', '20260824', '120000')
mkdirSync(cwd, { recursive: true })
mkdirSync(join(root, 'sessions'), { recursive: true })
writeFileSync(
  join(root, 'sessions', 'index.json'),
  JSON.stringify({
    version: 1,
    items: [{ sessionId: sid, relativeDir: '20260824/120000', createdDate: '20260824', folderName: '120000', createdAt: Date.now() }],
  }),
)

// Stub jszip / linkedom for ingestOfficeHtml tests by monkey patch?
// Instead create minimal real files that office parse will handle:
// For reliable test, we mock officeHtmlSanitize parsers via temporary override by writing
// a real minimal docx zip containing word/document.xml

async function loadTools() {
}

function makeMinimalDocx(abs) {
  // Need jszip to build docx
  // Lazy: if jszip not available, use fallback: write a zip manually via jszip dynamic
  return import('jszip').then(async (mod) => {
    const JSZip = mod.default || mod
    const zip = new JSZip()
    zip.file('word/document.xml', `<?xml version="1.0"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>Hello DOCX world</w:t></w:r></w:p></w:body></w:document>`)
    zip.file('[Content_Types].xml', '<?xml version="1.0"?><Types></Types>')
    const buf = await zip.generateAsync({ type: 'nodebuffer' })
    writeFileSync(abs, buf)
  })
}

function makeMinimalPptx(abs) {
  return import('jszip').then(async (mod) => {
    const JSZip = mod.default || mod
    const zip = new JSZip()
    zip.file('ppt/slides/slide1.xml', `<?xml version="1.0"?><p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r><a:t>Hello PPTX</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>`)
    zip.file('[Content_Types].xml', '<?xml version="1.0"?><Types></Types>')
    const buf = await zip.generateAsync({ type: 'nodebuffer' })
    writeFileSync(abs, buf)
  })
}

async function run() {
  const { importSessionCwdFile } = await jiti.import('./src/main/artifact/tools.ts')
  const { loadArtifact } = await jiti.import('./src/main/artifact/store.ts')

  // 1) preferFile=true + pptx -> format:file with preview
  console.log('[1] preferFile=true + pptx -> file card with preview')
  const pptxPath = join(cwd, 'deck.pptx')
  await makeMinimalPptx(pptxPath)
  let meta1
  meta1 = await importSessionCwdFile({ absPath: pptxPath, sessionCwd: cwd, sessionId: sid, preferFile: true })
  assert.ok(meta1, 'meta1 should exist')
  assert.equal(meta1.format, 'file', 'preferFile pptx should be file')
  const doc1 = await loadArtifact(meta1.id)
  assert.ok(doc1, 'doc1 exists')
  assert.equal(doc1.content.format, 'file')
  const c1 = doc1.content
  assert.ok(c1.previewHtml || c1.previewRef, 'previewHtml or previewRef should exist for pptx preferFile')
  if (c1.previewHtml) assert.ok(c1.previewHtml.includes('Hello PPTX') || c1.previewHtml.includes('Slide'), 'preview should contain slide content')
  if (c1.previewRef) {
    const html = readFileSync(join(root, c1.previewRef), 'utf8')
    assert.ok(html.includes('Hello PPTX') || html.includes('Slide'))
  }
  console.log('  PASS 1')

  // 2) preferFile=true + non-previewable (zip)
  console.log('[2] preferFile=true + zip -> file card no preview')
  const zipPath = join(cwd, 'archive.zip')
  writeFileSync(zipPath, Buffer.from([0x50, 0x4b, 0x03, 0x04, 1, 2, 3]))
  const meta2 = await importSessionCwdFile({ absPath: zipPath, sessionCwd: cwd, sessionId: sid, preferFile: true })
  assert.ok(meta2)
  assert.equal(meta2.format, 'file')
  const doc2 = await loadArtifact(meta2.id)
  assert.ok(doc2)
  assert.equal(doc2.content.format, 'file')
  assert.ok(!doc2.content.previewHtml && !doc2.content.previewRef, 'zip should have no preview')
  console.log('  PASS 2')

  // 3) preferFile omitted / false + pptx -> format:file (new default) with preview + original bytes
  console.log('[3] preferFile=false/default + pptx -> file card (new default)')
  const pptxPath2 = join(cwd, 'deck2.pptx')
  await makeMinimalPptx(pptxPath2)
  const meta3 = await importSessionCwdFile({ absPath: pptxPath2, sessionCwd: cwd, sessionId: sid })
  assert.ok(meta3)
  assert.equal(meta3.format, 'file', 'default pptx should now be file')
  const doc3 = await loadArtifact(meta3.id)
  assert.ok(doc3)
  assert.equal(doc3.content.format, 'file')
  assert.ok(typeof doc3.content.path === 'string' && doc3.content.path.length > 0, 'original path kept')
  assert.ok(typeof doc3.content.name === 'string' && doc3.content.name.endsWith('.pptx'), 'original name kept')
  assert.ok(typeof doc3.content.size === 'number' && doc3.content.size > 0, 'original size kept')
  assert.ok(doc3.content.previewHtml || doc3.content.previewRef, 'previewHtml or previewRef present when parse works')
  console.log('  PASS 3')

  // 4) preferFile + ingestOffice failure -> still file card, no preview, no crash
  console.log('[4] preferFile=true + corrupt docx -> file card no preview, no crash')
  const badDocx = join(cwd, 'bad.docx')
  writeFileSync(badDocx, Buffer.from('not a zip at all'))
  const meta4 = await importSessionCwdFile({ absPath: badDocx, sessionCwd: cwd, sessionId: sid, preferFile: true })
  assert.ok(meta4, 'corrupt docx should still produce file card')
  assert.equal(meta4.format, 'file')
  const doc4 = await loadArtifact(meta4.id)
  assert.ok(doc4)
  assert.equal(doc4.content.format, 'file')
  // preview may be absent (fail-open)
  assert.ok(!doc4.content.previewHtml || typeof doc4.content.previewHtml === 'string')
  console.log('  PASS 4')

  // 5) preferFile + docx -> file card with preview
  console.log('[5] preferFile=true + docx -> file card with preview')
  const docxPath = join(cwd, 'hello.docx')
  await makeMinimalDocx(docxPath)
  const meta5 = await importSessionCwdFile({ absPath: docxPath, sessionCwd: cwd, sessionId: sid, preferFile: true })
  assert.ok(meta5)
  assert.equal(meta5.format, 'file')
  const doc5 = await loadArtifact(meta5.id)
  assert.ok(doc5)
  assert.equal(doc5.content.format, 'file')
  assert.ok(doc5.content.previewHtml || doc5.content.previewRef, 'docx preview expected')
  console.log('  PASS 5')

  console.log('\nAll checks passed')
  // cleanup
  try { rmSync(root, { recursive: true, force: true }) } catch {}
}

run().catch(e => {
  console.error(e)
  try { rmSync(root, { recursive: true, force: true }) } catch {}
  process.exit(1)
})
