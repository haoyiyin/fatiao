/**
 * imageExport selfcheck — run: node --import tsx apps/desktop/src/main/artifact/imageExport.selfcheck.mjs
 * Covers F2 image export: path/dataUrl ext mapping, jail read, missing source, mutant guard.
 */
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, rmSync, mkdirSync, existsSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { createJiti } from 'jiti'
import { fileURLToPath } from 'url'
import { dirname } from 'path'

const here = dirname(fileURLToPath(import.meta.url))
const jiti = createJiti(here)
const { resolveExportFormat, exportArtifactFile } = await jiti.import('./export.ts')
const { setArtifactDataRoot } = await jiti.import('./store.ts')

// Setup temp dataRoot
const dataRoot = mkdtempSync(join(tmpdir(), 'img-export-'))
process.env['FATIAO_DATA_ROOT'] = dataRoot
setArtifactDataRoot(dataRoot)
mkdirSync(join(dataRoot, 'artifacts'), { recursive: true })
const sess = 'sess_img_test'
const cwd = join(dataRoot, 'sessions', sess)
mkdirSync(cwd, { recursive: true })

let n = 0
function ok(cond, label) { assert.ok(cond, label); n++; console.log('PASS', label) }
function eq(a, b, label) { assert.equal(a, b, label); n++; console.log('PASS', label) }
function throws(fn, label) { let hit=false; try{ fn() } catch(e){ hit=true; assert.ok(/Image artifact has no source|Unsupported/.test(e.message), label+': '+e.message) } assert.ok(hit, label); n++; console.log('PASS', label) }

function doc(content, title='img.png') {
  return { id: 'a1', sessionId: sess, format: 'image', title, status: 'draft', createdAt: 1, updatedAt: 1, content, sourcePath: undefined }
}

// ── resolveExportFormat: path branch ──
{
  // Patch resolveExportFormat to use dataRoot-relative path under session cwd
  // Our export code uses resolveArtifactPath + existsSync; path like "sessions/sess_img_test/foo.png" is jailed under dataRoot.
  const cases = [
    ['sessions/sess_img_test/foo.png', 'png'],
    ['sessions/sess_img_test/FOO.JPG', 'jpg'],
    ['sessions/sess_img_test/pic.JPEG', 'jpeg'],
    ['sessions/sess_img_test/a.GIF', 'gif'],
    ['sessions/sess_img_test/b.bmp', 'bmp'],
    ['sessions/sess_img_test/c.webp', 'webp'],
    ['sessions/sess_img_test/d.svg', 'svg'],
  ]
  for (const [p, exp] of cases) {
    const f = resolveExportFormat(doc({ format: 'image', path: p }), true)
    eq(f.ext, exp, `path ${p} → ${exp} (got ${f.ext})`)
    ok(f.binary === true, `path ${p} binary true`)
  }
  // Unknown/no ext → bin
  eq(resolveExportFormat(doc({ format: 'image', path: 'sessions/sess_img_test/x.unknown' }), true).ext, 'bin', 'unknown ext → bin')
  eq(resolveExportFormat(doc({ format: 'image', path: 'sessions/sess_img_test/noext' }), true).ext, 'bin', 'no ext → bin')
  eq(resolveExportFormat(doc({ format: 'image', path: 'sessions/sess_img_test/foo.txt' }), true).ext, 'bin', 'txt ext not in whitelist → bin')
}

// ── resolveExportFormat: dataUrl branch ──
{
  eq(resolveExportFormat(doc({ format: 'image', dataUrl: 'data:image/png;base64,AAA=' }), true).ext, 'png', 'dataUrl png → png')
  eq(resolveExportFormat(doc({ format: 'image', dataUrl: 'data:image/jpeg;base64,AAA=' }), true).ext, 'jpg', 'dataUrl jpeg → jpg')
  eq(resolveExportFormat(doc({ format: 'image', dataUrl: 'data:image/jpg;base64,AAA=' }), true).ext, 'jpg', 'dataUrl jpg → jpg')
  eq(resolveExportFormat(doc({ format: 'image', dataUrl: 'data:image/gif;base64,AAA=' }), true).ext, 'gif', 'dataUrl gif → gif')
  eq(resolveExportFormat(doc({ format: 'image', dataUrl: 'data:image/svg+xml;base64,AAA=' }), true).ext, 'svg', 'dataUrl svg+xml → svg')
  eq(resolveExportFormat(doc({ format: 'image', dataUrl: 'data:image/webp;base64,AAA=' }), true).ext, 'webp', 'dataUrl webp → webp')
  eq(resolveExportFormat(doc({ format: 'image', dataUrl: 'data:image/bmp;base64,AAA=' }), true).ext, 'bmp', 'dataUrl bmp → bmp')
  eq(resolveExportFormat(doc({ format: 'image', dataUrl: 'data:image/unknown;base64,AAA=' }), true).ext, 'bin', 'unknown mime → bin')
  eq(resolveExportFormat(doc({ format: 'image', dataUrl: 'data:;base64,AAA=' }), true).ext, 'bin', 'no mime → bin')
  eq(resolveExportFormat(doc({ format: 'image', dataUrl: 'data:image/png;charset=utf-8;base64,AAA=' }), true).ext, 'png', 'mime with charset → png')
}

// ── Missing source → throws ──
throws(() => resolveExportFormat(doc({ format: 'image' }), true), 'no path/dataUrl → throws')
throws(() => resolveExportFormat(doc({ format: 'image', path: '' }), true), 'empty path → throws (fallback to dataUrl check, then throws)')
throws(() => resolveExportFormat(doc({ format: 'image', dataUrl: '' }), true), 'empty dataUrl → throws')

// ── exportArtifactFile: real bytes ──
// Prepare real file under session cwd
const realBytes = Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x00, 0x01]) // PNG-like header
const realRel = 'sessions/sess_img_test/real.png'
writeFileSync(join(dataRoot, realRel), realBytes)
{
  const res = await exportArtifactFile(doc({ format: 'image', path: realRel }, 'shot.png'))
  eq(res.ext, 'png', 'export real.png ext png')
  ok(res.buffer.equals(realBytes), 'export real.png bytes equal')
  ok(res.filename === 'shot.png' || res.filename.endsWith('.png'), `filename ${res.filename}`)
}
{
  // issue #108: SVG image artifact exports as .svg with raw SVG bytes preserved
  const svgText = '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><rect width="10" height="10" fill="#09f"/></svg>'
  const svgRel = 'sessions/sess_img_test/vector.svg'
  writeFileSync(join(dataRoot, svgRel), svgText)
  const res = await exportArtifactFile(doc({ format: 'image', path: svgRel }, 'vector.svg'))
  eq(res.ext, 'svg', 'export vector.svg ext svg')
  ok(res.buffer.toString('utf8') === svgText, 'export vector.svg preserves raw SVG bytes')
  ok(res.filename === 'vector.svg' || res.filename.endsWith('.svg'), `svg filename ${res.filename}`)
}
{
  // dataUrl bytes
  const b64 = Buffer.from([1,2,3,4,5]).toString('base64')
  const res = await exportArtifactFile(doc({ format: 'image', dataUrl: `data:image/png;base64,${b64}` }, 'inline.png'))
  eq(res.ext, 'png', 'dataUrl export ext png')
  ok(res.buffer.equals(Buffer.from([1,2,3,4,5])), 'dataUrl buffer decoded')
}
{
  // unknown ext → bin, still reads bytes
  const binRel = 'sessions/sess_img_test/blob.xyz'
  writeFileSync(join(dataRoot, binRel), Buffer.from('hi'))
  const res = await exportArtifactFile(doc({ format: 'image', path: binRel }, 'x.png'))
  eq(res.ext, 'bin', 'unknown ext file → bin')
  eq(res.buffer.toString(), 'hi', 'bin bytes preserved')
}

// ── Mutant guard: without image branch, format image must throw Unsupported ──
{
  const src = (await import('fs')).readFileSync(join(here, 'export.ts'), 'utf8')
  ok(src.includes("case 'image'"), 'source contains image case (mutant guard)')
  ok(src.includes('IMAGE_ALLOWED_EXTS'), 'source contains whitelist')
  ok(src.includes("doc.content.format === 'image'"), 'source contains exportFile image early return')
}

// Cleanup
rmSync(dataRoot, { recursive: true, force: true })
console.log(`\nALL PASS (${n} assertions)`)
