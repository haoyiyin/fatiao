/**
 * Run: node apps/desktop/src/main/artifact/pptxMedia.selfcheck.mjs
 * Node only. Temp dataRoot. No electron.
 */
import { mkdtempSync, rmSync, existsSync, readFileSync, readdirSync, statSync } from 'fs'
import { join, dirname } from 'path'
import { fileURLToPath } from 'url'
import { tmpdir } from 'os'
import { createHash } from 'crypto'
import { createRequire } from 'module'

const require = createRequire(import.meta.url)
const here = dirname(fileURLToPath(import.meta.url))
const { createJiti } = require('jiti')
const jiti = createJiti(here)

function assert(cond, label) {
  if (!cond) { console.error('FAIL', label); process.exit(1) }
  console.log('PASS', label)
}
async function assertThrowsAsync(fn, label) {
  let threw = false
  try { await fn() } catch { threw = true }
  if (!threw) { console.error('FAIL', label + ' — did not throw'); process.exit(1) }
  console.log('PASS', label)
}

const { setArtifactDataRoot } = await jiti.import('./store.ts')
const { extractPptxMedia, writeMediaFiles, mediaDirFor, readMediaFile, removeMediaDir, refForBytes } = await jiti.import('./pptxMedia.ts')

const JSZip = (await import('jszip')).default

const root = mkdtempSync(join(tmpdir(), 'fatiao-pptxmedia-'))
process.env.FATIAO_DATA_ROOT = root
setArtifactDataRoot(root)

const artifactId = 'art_test_media_1'

try {
  const pngBytes = Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0x01, 0x02])
  const jpgBytes = Buffer.from([0xFF, 0xD8, 0xFF, 0xE0, 0x11, 0x22, 0x33])
  const txtBytes = Buffer.from('hello woff2')

  const zip = new JSZip()
  zip.file('ppt/media/image1.png', pngBytes)
  zip.file('ppt/media/image2.jpg', jpgBytes)
  zip.file('ppt/media/duplicate.png', pngBytes) // duplicate of image1
  zip.file('ppt/media/font.woff2', txtBytes) // non-whitelisted
  zip.file('ppt/slides/slide1.xml', '<xml/>')

  // 1. extract deduplicates, correct sha1 + ext
  const entries = await extractPptxMedia(zip)
  assert(entries.length === 2, `1 deduped len 2 (got ${entries.length})`)
  const shaPng = createHash('sha1').update(pngBytes).digest('hex')
  const shaJpg = createHash('sha1').update(jpgBytes).digest('hex')
  const refs = new Set(entries.map(e => e.ref))
  assert(refs.has(`${shaPng}.png`), `1 has png ref ${shaPng}.png`)
  assert(refs.has(`${shaJpg}.jpg`), `1 has jpg ref ${shaJpg}.jpg`)
  for (const e of entries) assert(Buffer.isBuffer(e.bytes), `1 bytes buffer for ${e.ref}`)

  // 2. non-whitelisted skipped — woff2 not in entries
  const hasWoff = entries.some(e => e.ref.endsWith('.woff2'))
  assert(!hasWoff, '2 woff2 skipped')

  // 3. write creates dir with expected files and idempotent
  const n1 = await writeMediaFiles(artifactId, entries)
  assert(n1 === 2, `3 first write 2 (got ${n1})`)
  const dir = mediaDirFor(artifactId)
  assert(existsSync(dir), '3 dir exists')
  const files = readdirSync(dir).sort()
  assert(files.length === 2, `3 dir has 2 files (got ${files})`)
  assert(files.includes(`${shaPng}.png`), '3 dir has png')
  assert(files.includes(`${shaJpg}.jpg`), '3 dir has jpg')
  assert(readFileSync(join(dir, `${shaPng}.png`)).equals(pngBytes), '3 png bytes correct')
  assert(readFileSync(join(dir, `${shaJpg}.jpg`)).equals(jpgBytes), '3 jpg bytes correct')
  const n2 = await writeMediaFiles(artifactId, entries)
  assert(n2 === 0, `3 second write 0 (got ${n2})`)
  assert(readdirSync(dir).length === 2, '3 still 2 files after idempotent write')

  // 4. readMediaFile returns bytes and traversal guard rejects
  const gotPng = await readMediaFile(artifactId, `${shaPng}.png`)
  assert(gotPng !== null && gotPng.equals(pngBytes), '4 read png correct')
  const missing = await readMediaFile(artifactId, `${'a'.repeat(40)}.png`)
  assert(missing === null, '4 missing returns null')
  await assertThrowsAsync(() => readMediaFile(artifactId, '../../etc/passwd'), '4 traversal ../../etc/passwd rejected')
  await assertThrowsAsync(() => readMediaFile(artifactId, '/etc/passwd'), '4 absolute path rejected')
  await assertThrowsAsync(() => readMediaFile(artifactId, 'nothex.png'), '4 non-hex ref rejected')
  await assertThrowsAsync(() => readMediaFile(artifactId, `${shaPng}`), '4 no-ext ref rejected')
  await assertThrowsAsync(() => readMediaFile(artifactId, `${shaPng}.png/extra`), '4 slash in ref rejected')
  // cap test: create a fake large file via write then truncate would need 64MB; instead just verify guard via existing file not too large — tested above, and large path tested via direct file
  // create a 65MB file manually to test cap (use sparse? just write via truncate)
  {
    const bigRef = `${'b'.repeat(40)}.png`
    const bigPath = join(dir, bigRef)
    // write a file larger than cap via sparse truncate
    const { writeFileSync: wfs, truncateSync } = await import('fs')
    wfs(bigPath, Buffer.alloc(1))
    truncateSync(bigPath, 65 * 1024 * 1024)
    let threwCap = false
    try { await readMediaFile(artifactId, bigRef) } catch (e) { if (String(e.message).includes('too large')) threwCap = true }
    assert(threwCap, '4 cap rejects >64MB')
    rmSync(bigPath, { force: true })
  }

  // 5. removeMediaDir removes dir and harmless twice
  await removeMediaDir(artifactId)
  assert(!existsSync(dir), '5 removed')
  await removeMediaDir(artifactId)
  assert(!existsSync(dir), '5 second remove harmless')

  // 6. refForBytes matches writeMediaFiles/extract whitelist + hash
  {
    const shaPng = createHash('sha1').update(pngBytes).digest('hex')
    const r1 = refForBytes(pngBytes, 'ppt/media/foo.png')
    assert(r1 === `${shaPng}.png`, `6a png ref matches got ${r1}`)
    const rBad = refForBytes(pngBytes, 'ppt/media/bad.tif')
    assert(rBad === null, `6b tif rejected got ${rBad}`)
    const rWdp = refForBytes(pngBytes, 'ppt/media/x.wdp')
    assert(rWdp === null, `6c wdp rejected got ${rWdp}`)
    const rNoExt = refForBytes(pngBytes, 'ppt/media/noext')
    assert(rNoExt === null, `6d no ext rejected got ${rNoExt}`)
    const rSvg = refForBytes(pngBytes, 'ppt/media/v.SVG')
    assert(rSvg === `${shaPng}.svg`, `6e case-insensitive svg got ${rSvg}`)
    // compare to extract/write roundtrip: extract path jpg gives same
    const zip2 = new JSZip(); zip2.file('ppt/media/a.jpg', jpgBytes)
    const e2 = await extractPptxMedia(zip2)
    assert(e2[0].ref === refForBytes(jpgBytes, 'ppt/media/a.jpg'), `6f extract matches refForBytes got ${e2[0].ref}`)
  }

  console.log('pptxMedia.selfcheck: all passed')
} finally {
  rmSync(root, { recursive: true, force: true })
}
