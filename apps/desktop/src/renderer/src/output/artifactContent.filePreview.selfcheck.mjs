/**
 * Run: node apps/desktop/src/renderer/src/output/artifactContent.filePreview.selfcheck.mjs
 * Covers: format:file 3 variants (previewHtml inline / previewRef / no preview)
 * - toEditorContent/toDiskContent roundtrip preserves previewHtml/previewRef
 * - ArtifactView file branch routing + open/save wiring (source-level)
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createJiti } from 'jiti'

const here = dirname(fileURLToPath(import.meta.url))
const jiti = createJiti(here)
const { toEditorContent, toDiskContent } = await jiti.import('./artifactContent.ts')

function ok(cond, label) {
  assert.ok(cond, label)
  console.log('PASS', label)
}

// 1. roundtrip previewHtml inline
{
  const disk = { format: 'file', path: 'a/b.bin', name: 'b.bin', mime: 'text/plain', size: 123, previewHtml: '<p>hi</p>' }
  const ed = toEditorContent(disk)
  ok(ed.type === 'file' && ed.previewHtml === '<p>hi</p>', 'inline previewHtml survives toEditorContent')
  ok(!ed.previewRef, 'inline has no previewRef')
  const back = toDiskContent(ed)
  ok(back.format === 'file' && back.previewHtml === '<p>hi</p>' && !back.previewRef, 'inline roundtrip back preserves previewHtml')
}

// 2. roundtrip previewRef
{
  const disk = { format: 'file', path: 'x/y.html', name: 'y.html', previewRef: 'previews/abc.html' }
  const ed = toEditorContent(disk)
  ok(ed.type === 'file' && ed.previewRef === 'previews/abc.html', 'previewRef survives toEditorContent')
  ok(!ed.previewHtml, 'ref has no previewHtml')
  const back = toDiskContent(ed)
  ok(back.format === 'file' && back.previewRef === 'previews/abc.html' && !back.previewHtml, 'ref roundtrip back preserves previewRef')
}

// 3. no preview variant
{
  const disk = { format: 'file', path: 'z/archive.zip', name: 'archive.zip', size: 9999 }
  const ed = toEditorContent(disk)
  ok(ed.type === 'file' && !ed.previewHtml && !ed.previewRef, 'no-preview has neither field')
  const back = toDiskContent(ed)
  ok(back.format === 'file' && !back.previewHtml && !back.previewRef, 'no-preview roundtrip has neither')
}

// 4. inline takes precedence when both present (edge)
{
  const disk = { format: 'file', path: 'p/q.bin', previewHtml: '<b>a</b>', previewRef: 'previews/x.html' }
  const ed = toEditorContent(disk)
  ok(ed.previewHtml === '<b>a</b>' && ed.previewRef === 'previews/x.html', 'both present both preserved')
  const back = toDiskContent(ed)
  ok(back.previewHtml === '<b>a</b>' && back.previewRef === 'previews/x.html', 'both roundtrip')
}

// 5. EditorContent union includes FileContent (tsc fix verification at source level)
{
  const src = readFileSync(join(here, 'artifactContent.ts'), 'utf8')
  ok(src.includes('| FileContent'), 'union uses | FileContent (not inline file type)')
  // no duplicate inline file type remains in union (FileContent interface uses `interface`, not `{ type:`)
  const inlineFileInUnion = (src.match(/\|\s*\{\s*type:\s*'file'/g) || []).length
  ok(inlineFileInUnion === 0, 'union has no inline { type: file } — uses FileContent')
}

// 6. ArtifactView file branch: preview -> iframe sandbox srcDoc, no preview -> open/save fallback, loading Spin, toolbar
{
  const view = readFileSync(join(here, 'ArtifactView.tsx'), 'utf8')
  // filePreview state + effect resolving previewHtml/previewRef
  ok(view.includes('filePreview'), 'ArtifactView has filePreview state')
  ok(view.includes('previewHtml') && view.includes('previewRef'), 'ArtifactView handles previewHtml/previewRef')
  ok(view.includes('artifactGetFilePreview'), 'ArtifactView calls artifactGetFilePreview for previewRef')
  // iframe sandbox srcDoc rendering
  ok(view.includes('filePreview.html') && view.includes('srcDoc={filePreview.html}') && view.includes('sandbox=""'), 'file preview renders iframe sandbox srcDoc')
  // loading Spin
  ok(view.includes('filePreview.loading') && view.includes('<Spin'), 'loading state shows Spin')
  // no preview fallback text
  ok(view.includes('不支持预览') || view.includes('No preview available'), 'no-preview fallback text present')
  // toolbar open/save
  ok(view.includes('artifactOpenFile') && view.includes('artifactSaveFile'), 'toolbar wires artifactOpenFile/artifactSaveFile')
  // file branch distinct from office branch
  ok(view.includes("case 'file'") && view.includes("case 'office'"), 'file and office branches are distinct')
  // dangerous ext confirm guard present in file branch
  ok(view.includes('DANGEROUS_EXTS') && view.includes('window.confirm'), 'dangerous extension confirm guard present')
}

// 7. artifactGetFilePreview IPC bridge + type exists (renderer env + preload)
{
  const env = readFileSync(join(here, '..', 'env.d.ts'), 'utf8')
  ok(env.includes('artifactGetFilePreview'), 'env.d.ts declares artifactGetFilePreview')
  const preload = readFileSync(join(here, '..', '..', '..', 'preload', 'index.ts'), 'utf8')
  ok(preload.includes('artifactGetFilePreview'), 'preload bridges artifactGetFilePreview')
}

console.log('artifactContent.filePreview.selfcheck: all passed')
