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
  // no preview fallback text: copy moved to i18n (artifact.file.noPreview)
  ok(view.includes("t(locale, 'artifact.file.noPreview')"), "no-preview fallback uses t(locale, 'artifact.file.noPreview')")
  {
    const i18n = readFileSync(join(here, '..', 'i18n', 'i18n.ts'), 'utf8')
    ok(i18n.includes("'artifact.file.noPreview':") && i18n.includes('不支持预览') && i18n.includes('No preview available'), 'i18n.ts defines artifact.file.noPreview with verbatim zh/en fallback copy')
  }
  // toolbar open/save
  ok(view.includes('artifactOpenFile') && view.includes('artifactSaveFile'), 'toolbar wires artifactOpenFile/artifactSaveFile')
  // file branch distinct from office branch
  ok(view.includes("case 'file'") && view.includes("case 'office'"), 'file and office branches are distinct')
  // dangerous ext guard present in file branch — a Popconfirm bubble, never window.confirm
  ok(view.includes('DANGEROUS_EXTS') && view.includes('Popconfirm') && !view.includes('window.confirm'), 'dangerous extension guard is a Popconfirm bubble (not window.confirm)')
  // F10: openFile/saveFile failures must SURFACE (dev server down / toolchain missing / file gone).
  // Fire-and-forget `void window.api.artifactOpenFile(...)` alone silently swallows the coded Result.
  ok(view.includes('runFileAction') && /res\.ok === false/.test(view), 'F10: open/save failures surface via runFileAction (result checked, not discarded)')
  ok(!/onClick=\{isDangerous \? undefined : \(\) => \{\s*void window\.api\.artifactOpenFile/.test(view), 'F10: no bare fire-and-forget artifactOpenFile onClick remains')
  // issue #108: file cards carrying a data:image thumbDataUrl (SVG/image preview) render <img> + toolbar
  {
    const fileStart = view.indexOf("case 'file': {")
    const fileEnd = view.indexOf("case 'app': {", fileStart)
    const fileBlock = view.slice(fileStart, fileEnd > fileStart ? fileEnd : view.length)
    ok(fileBlock.includes('fileImagePreview'), '108: file branch derives fileImagePreview')
    ok(
      fileBlock.includes('thumbDataUrl') && fileBlock.includes("startsWith('data:image/')"),
      '108: file preview only accepts data:image/ thumbDataUrl',
    )
    ok(
      fileBlock.includes('className="ft-artifact-image-wrap"') &&
        fileBlock.includes('className="ft-artifact-image"') &&
        fileBlock.includes('src={fileImagePreview}'),
      '108: file branch renders <img> preview (no raw svg DOM injection)',
    )
    ok(
      fileBlock.includes('artifactSaveFile') && fileBlock.includes('artifactOpenFile'),
      '108: image file preview keeps Open + Save As toolbar',
    )
  }
}

// 7. artifactGetFilePreview IPC bridge + type exists (renderer env + preload)
{
  const env = readFileSync(join(here, '..', 'env.d.ts'), 'utf8')
  ok(env.includes('artifactGetFilePreview'), 'env.d.ts declares artifactGetFilePreview')
  const preload = readFileSync(join(here, '..', '..', '..', 'preload', 'index.ts'), 'utf8')
  ok(preload.includes('artifactGetFilePreview'), 'preload bridges artifactGetFilePreview')
}

// 8. 3a mapping: file+previewHtml office hydrate (docx/ppt → html), xlsx stays file
{
  const docx = toEditorContent({ format: 'file', path: 'a.docx', previewHtml: '<p>x</p>' })
  ok(docx.type === 'html' && docx.html === '<p>x</p>', '3a: file a.docx + previewHtml → html')
  const ppt = toEditorContent({ format: 'file', path: 'b.pptx', previewHtml: '<p>x</p>' })
  ok(ppt.type === 'html', '3a: file b.pptx + previewHtml → html')
  const xlsx = toEditorContent({ format: 'file', path: 'a.xlsx', previewHtml: '<table></table>' })
  ok(xlsx.type === 'file', '3a: file a.xlsx + previewHtml stays file (not html)')
  const noHtml = toEditorContent({ format: 'file', path: 'a.docx' })
  ok(noHtml.type === 'file', '3a: file a.docx without previewHtml stays file')
}

// 10. file+previewHtml → html edit → file roundtrip preserves path (fix)
{
  const disk = { format: 'file', path: 'a/report.docx', name: 'report.docx', previewHtml: '<p>orig</p>', previewRef: 'previews/x.html' }
  const ed = toEditorContent(disk)
  ok(ed.type === 'html' && ed.html === '<p>orig</p>', 'fix: file docx+previewHtml edits as html')
  // simulate user edit
  ed.html = '<p>edited</p>'
  const back = toDiskContent(ed)
  ok(back.format === 'file' && back.path === 'a/report.docx' && back.previewHtml === '<p>edited</p>', 'fix: html edit roundtrips back to file with path+previewHtml')
  ok(back.name === 'report.docx' && back.previewRef === 'previews/x.html', 'fix: name/previewRef preserved in roundtrip')
}
// 11. plain html (no file source) stays html
{
  const ed = toEditorContent({ format: 'html', html: '<p>plain</p>' })
  ok(ed.type === 'html' && !ed.path && !ed.sourcePath, 'fix: plain html has no sourcePath')
  const back = toDiskContent(ed)
  ok(back.format === 'html' && back.html === '<p>plain</p>', 'fix: plain html roundtrips as html (not file)')
}

// 9. EditorBody file branch dispatches retired→new mapping (A3: CsvEditor/MarkdownEditor/HtmlPageEditor)
{
  const shell = readFileSync(join(here, 'editors', 'ArtifactEditorShell.tsx'), 'utf8')
  // Slice to the NEXT case arm rather than a fixed 4000 chars: the file branch grew (#158's
  // informational face) and a byte-count window silently truncated CsvEditor out of it.
  // `case 'file'` also appears in a doc comment near the top; anchor on the ARM itself.
  const fileStart = shell.indexOf("case 'file': {")
  const nextArm = shell.indexOf("case 'office'", fileStart)
  const fileBlock = shell.slice(fileStart, nextArm > fileStart ? nextArm : shell.length)
  // A3 routes by extension/sourcePath, not legacy draft.type doc/sheet/deck
  ok(fileBlock.includes('CsvEditor') || fileBlock.includes('MarkdownEditor'), "file branch routes to CsvEditor/MarkdownEditor (retired doc/sheet replaced)")
  ok(fileBlock.includes('HtmlPageEditor'), "file branch routes to HtmlPageEditor for html")
  // retired editors still exist on disk for harness but shell does not import them
  ok(!/from '\.\/(DocEditor|SheetEditor|DeckEditor)'/.test(shell), "shell does not import retired DocEditor/SheetEditor/DeckEditor")
}

console.log('artifactContent.filePreview.selfcheck: all passed')
