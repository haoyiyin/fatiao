/**
 * Run: node apps/desktop/src/main/artifact/exportHardening.selfcheck.mjs
 *
 * issue #7 N6: `artifact:export` awaited `exportArtifactFile(...)` with no bound — a stalled
 * printToPDF / deck raster capture hung the IPC call (no file, no error, no message; the caller
 * killed it itself at 900s / 420s, one attempt never settled). Every main-process call site must
 * now be bounded so a stall surfaces as a failure.
 *
 * issue #7 R22: a pptx can silently degrade to one full-page picture per slide, with no text layer;
 * the export payload must say so (labelled by the renderer, not failed).
 */
import { readFileSync } from 'fs'
import { dirname, join } from 'path'
import { spawnSync } from 'child_process'
import { fileURLToPath } from 'url'
import { createRequire } from 'module'

const require = createRequire(import.meta.url)
const here = dirname(fileURLToPath(import.meta.url))
const { createJiti } = require('jiti')
const jiti = createJiti(here)
const ex = await jiti.import('./export.ts')

let n = 0
function assert(cond, label) {
  if (!cond) {
    console.error('FAIL:', label)
    process.exit(1)
  }
  n++
  console.log('PASS:', label)
}

// If a bound regresses, fail fast instead of hanging the whole selfcheck suite.
const watchdog = setTimeout(() => {
  console.error('FAIL: selfcheck hung — the export path has no working bound')
  process.exit(1)
}, 30_000)

// ── (a) a never-resolving export surfaces as a failure, not a hang ──

{
  const never = new Promise(() => {})
  const t0 = Date.now()
  let caught = null
  try {
    await ex.withExportTimeout(never, 120)
  } catch (e) {
    caught = e
  }
  const elapsed = Date.now() - t0
  assert(caught instanceof ex.ExportTimeoutError, `never-settling work rejects with ExportTimeoutError (got ${caught})`)
  assert(caught.name === 'ExportTimeoutError', `error name is ExportTimeoutError (got ${caught.name})`)
  assert(/超时/.test(caught.message), `timeout message is user-facing zh (got ${caught.message})`)
  assert(/已停止等待/.test(caught.message) && !/已中止/.test(caught.message), 'message does not claim the render was aborted (it keeps running)')
  assert(/120 毫秒/.test(caught.message), `sub-second bound is not reported as "0 秒" (got ${caught.message})`)
  assert(elapsed >= 100 && elapsed < 5_000, `bound fires near the requested ms (got ${elapsed}ms for ms=120)`)
}

// fast work and real errors pass through untouched (no false timeout, no swallow)
{
  assert((await ex.withExportTimeout(Promise.resolve(42), 120)) === 42, 'resolved value passes through')
  const boom = new Error('boom')
  const caught = await ex.withExportTimeout(Promise.reject(boom), 120).catch((e) => e)
  assert(caught === boom, 'rejection is propagated unchanged')
}

// default / env override / escape hatch / bad values that used to invert or disable the bound
{
  assert(ex.EXPORT_TIMEOUT_MS === 300_000, `default bound is 300s (got ${ex.EXPORT_TIMEOUT_MS})`)
  assert(ex.MAX_TIMER_MS === 2_147_483_647, `setTimeout ceiling exposed for the clamp (got ${ex.MAX_TIMER_MS})`)
  assert(ex.resolveExportTimeoutMs({}) === 300_000, 'unset env → default')
  assert(ex.resolveExportTimeoutMs({ FATIAO_EXPORT_TIMEOUT_MS: '2500' }) === 2500, 'env override read')
  assert(ex.resolveExportTimeoutMs({ FATIAO_EXPORT_TIMEOUT_MS: ' 700 ' }) === 700, 'env override trims')
  assert(ex.resolveExportTimeoutMs({ FATIAO_EXPORT_TIMEOUT_MS: 'abc' }) === 300_000, 'garbage env → default')
  assert(ex.resolveExportTimeoutMs({ FATIAO_EXPORT_TIMEOUT_MS: '-1' }) === 300_000, 'negative env → default')
  assert(ex.resolveExportTimeoutMs({ FATIAO_EXPORT_TIMEOUT_MS: '0' }) === 0, '0 = documented no-bound escape hatch')

  // Refuter finding: finite-but-huge delays do not fit setTimeout's 32-bit argument. Node clamps them
  // to 1 ms (TimeoutOverflowWarning) — measured: `env=2147483648` made EVERY export fail instantly
  // with the message "超过 2147484 秒未完成". Clamped now, never inverted.
  for (const huge of ['2147483648', '1e12', '99999999999999999999']) {
    const ms = ex.resolveExportTimeoutMs({ FATIAO_EXPORT_TIMEOUT_MS: huge })
    assert(ms === ex.MAX_TIMER_MS, `oversized env ${huge} → clamped to MAX_TIMER_MS (got ${ms})`)
  }
  assert(ex.resolveExportTimeoutMs({ FATIAO_EXPORT_TIMEOUT_MS: String(ex.MAX_TIMER_MS) }) === ex.MAX_TIMER_MS, 'exactly 2^31-1 ms is kept as-is')

  // Refuter finding: fractional values floored to 0, silently disabling the bound.
  for (const frac of ['0.5', '700.5', '-0.5']) {
    assert(ex.resolveExportTimeoutMs({ FATIAO_EXPORT_TIMEOUT_MS: frac }) === 300_000, `fractional env ${frac} → default, not a silent disable`)
  }

  // every accepted value must be a safe setTimeout delay
  for (const raw of ['', '0', '1', '2500', '2147483648', '1e12', '0.5', 'abc']) {
    const ms = ex.resolveExportTimeoutMs({ FATIAO_EXPORT_TIMEOUT_MS: raw })
    assert(Number.isInteger(ms) && ms >= 0 && ms <= ex.MAX_TIMER_MS, `resolved ${raw || '(unset)'} is a usable delay (got ${ms})`)
  }

  // the clamp is enforced inside withExportTimeout too (a caller may bypass the env validator)
  const lateWork = new Promise((r) => setTimeout(() => r('late'), 300))
  const armed = ex.withExportTimeout(lateWork, 2 ** 32)
  const clamped = await Promise.race([
    armed.then(() => 'settled'),
    new Promise((r) => setTimeout(() => r('pending'), 100)),
  ])
  assert(clamped === 'pending', 'a direct oversized ms is clamped, not turned into a 1 ms bound')
  await armed // let it settle so its (ref'd, 24-day) bound timer is cleared — no dangling handle


  const pending = await Promise.race([
    ex.withExportTimeout(new Promise(() => {}), 0).then(() => 'settled'),
    new Promise((r) => setTimeout(() => r('pending'), 80)),
  ])
  assert(pending === 'pending', 'ms=0 really disables the bound (escape hatch still works)')
}

// The bound must fire in a process where NOTHING else keeps the event loop alive: an unref'd timer
// left `await withExportTimeout(never)` unsettled and the process exited 13 (real capture in this
// lane's probe). Child process = the only way to observe that.
{
  const child = spawnSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `
      import { createRequire } from 'module'
      const req = createRequire(process.env.FT_HERE + '/x.js')
      const { createJiti } = req('jiti')
      const jiti = createJiti(process.env.FT_HERE)
      const ex = await jiti.import(process.env.FT_HERE + '/export.ts')
      const t0 = Date.now()
      try { await ex.withExportTimeout(new Promise(() => {}), 150) } catch (e) {
        console.log('REJECTED ' + e.name + ' after ' + (Date.now() - t0) + 'ms')
      }
      `,
    ],
    { env: { ...process.env, FT_HERE: here }, encoding: 'utf8', timeout: 20_000 },
  )
  const childOut = `${child.stdout ?? ''}${child.stderr ?? ''}`
  assert(child.status === 0, `bound fires with an otherwise-idle event loop (child exit ${child.status}: ${childOut.trim().split('\n').pop()})`)
  assert(/REJECTED ExportTimeoutError/.test(childOut), `child observed the timeout rejection (got ${childOut.trim()})`)
}

// ── (b) a real text deck reports text objects and is NOT labelled image-only ──

{
  const { deckToPptx } = await jiti.import('./pptxOoxml.ts')
  const model = {
    version: 1,
    width: 1280,
    height: 720,
    slides: [
      { bg: '#101010', fg: '#ffffff', blocks: [{ x: 5, y: 5, w: 60, h: 20, lines: ['Hello deck'] }] },
      { bg: '#ffffff', fg: '#101010', blocks: [{ x: 5, y: 5, w: 60, h: 20, lines: ['Second page'] }] },
    ],
  }
  const buf = await deckToPptx(model)
  const insp = await ex.inspectPptxBuffer(buf)
  assert(insp.pages === 2, `real deck pptx has 2 slide parts (got ${insp.pages})`)
  assert(insp.textObjects > 0, `real deck pptx reports txBody > 0 (got ${insp.textObjects})`)
  assert(insp.texts > 0, `real deck pptx reports a:t > 0 (got ${insp.texts})`)
  assert(insp.imageOnly === false, 'real text deck is NOT labelled image-only')
}

// ── (c) the image-only shape is detected and labelled ──

{
  const JSZip = (await import('jszip')).default
  // 1280x720 model px → EMU (12192000/1280 == 6858000/720 == 9525).
  const EMU_PER_PX = 9525
  const FULL_W = 1280 * EMU_PER_PX
  const FULL_H = 720 * EMU_PER_PX
  const PRES = `<p:presentation><p:sldSz cx="${FULL_W}" cy="${FULL_H}"/></p:presentation>`

  const picNoGeom = '<p:pic><p:blipFill/></p:pic>'
  const pic = (cx, cy) =>
    `<p:pic><p:blipFill><a:blip/></p:blipFill><p:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="${cx}" cy="${cy}"/></a:xfrm></p:spPr></p:pic>`
  const textSp = (t) =>
    `<p:sp><p:txBody><a:p><a:r><a:t xml:space="preserve">${t}</a:t></a:r></a:p></p:txBody></p:sp>`
  const slide = (inner) => `<p:sld><p:cSld><p:spTree>${inner}</p:spTree></p:cSld></p:sld>`
  const picSlide = slide(picNoGeom)
  const textSlide = slide(textSp('hi'))
  // A text box with a picture over it. Geometry is required now: `pictures >= pages` no longer labels.
  const withPicSlide = slide(textSp('hi') + pic(FULL_W, FULL_H))

  const build = async (slides, presentation = PRES) => {
    const zip = new JSZip()
    zip.file('[Content_Types].xml', '<Types/>')
    slides.forEach((xml, i) => zip.file(`ppt/slides/slide${i + 1}.xml`, xml))
    if (presentation) zip.file('ppt/presentation.xml', presentation)
    return zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' })
  }

  // one full-page picture per slide, zero text → the reported degradation
  const raster = await ex.inspectPptxBuffer(await build([picSlide, picSlide]))
  assert(raster.pages === 2 && raster.pictures === 2, `raster deck counts 2 pages / 2 pictures (got ${raster.pages}/${raster.pictures})`)
  assert(raster.textObjects === 0, 'raster deck has no text objects')
  assert(raster.imageOnly === true, 'one full-page picture per slide → labelled image-only')

  // a text slide that also carries a full-page picture over the text box → still labelled
  const covered = await ex.inspectPptxBuffer(await build([withPicSlide]))
  // This is the shape the renderer must NOT describe as "no text layer": it has an editable text
  // object, so `pptxCounts.textObjects` (1) picks the honest wording instead of the no-text one.
  assert(covered.textObjects === 1 && covered.pictures === 1 && covered.imageOnly === true, 'picture covering the page → labelled image-only, with textObjects > 0 exposed for the wording')
  assert(covered.coveredPictures === 1 && covered.maxCoverage === 1, `geometry confirms the full-canvas picture (got covered=${covered.coveredPictures}, maxCoverage=${covered.maxCoverage})`)

  // normal deck: text on every page + one inline picture → NOT labelled
  const normal = await ex.inspectPptxBuffer(await build([picSlide, textSlide]))
  assert(normal.pages === 2 && normal.pictures === 1 && normal.textObjects === 1, `mixed deck counts (got ${normal.pages}/${normal.pictures}/${normal.textObjects})`)
  assert(normal.imageOnly === false, 'inline picture on a text deck is not over-labelled')

  // `<p:spTree>`/`<p:spPr>` must not inflate the shape count
  const shapeCount = await ex.inspectPptxBuffer(await build([textSlide]))
  assert(shapeCount.shapes === 1, `shape count ignores spTree/spPr (got ${shapeCount.shapes})`)

  // ── issue #14: the judgement is geometric (picture area vs slide canvas), not `pictures >= pages` ──

  // (a) regression: 3 pages / 9 text objects / one 8x8px picture per page. The old count rule
  //     (pictures(3) >= pages(3)) called this "full-page image on every slide" — a lie.
  const tiny = slide(textSp('a') + textSp('b') + textSp('c') + pic(8 * EMU_PER_PX, 8 * EMU_PER_PX))
  const reg = await ex.inspectPptxBuffer(await build([tiny, tiny, tiny]))
  assert(reg.pages === 3 && reg.textObjects === 9 && reg.pictures === 3, `issue #14 deck shape (got ${reg.pages}p/${reg.textObjects}tx/${reg.pictures}pic)`)
  assert(reg.coveredPictures === 0 && reg.imageOnly === false, 'issue #14: tiny per-page pictures are NOT labelled "full-page image"')
  assert(reg.maxCoverage > 0 && reg.maxCoverage < ex.PPTX_COVER_THRESHOLD, `tiny picture coverage measured below threshold (got maxCoverage=${reg.maxCoverage})`)

  // (b) 1 page, 0 text, 1 full-canvas picture → still image-only (no text layer)
  const b = await ex.inspectPptxBuffer(await build([slide(pic(FULL_W, FULL_H))]))
  assert(b.pages === 1 && b.textObjects === 0 && b.pictures === 1, `image-only deck shape (got ${b.pages}p/${b.textObjects}tx/${b.pictures}pic)`)
  assert(b.coveredPictures === 1 && b.maxCoverage === 1 && b.imageOnly === true, `full-canvas picture with no text → image-only (got maxCoverage=${b.maxCoverage})`)

  // (c) 1 page, text objects present, one picture covering >= 70% of the canvas → covered
  const big = await ex.inspectPptxBuffer(await build([slide(textSp('hi') + pic(Math.round(0.85 * FULL_W), Math.round(0.85 * FULL_H)))]))
  assert(big.textObjects === 1 && big.coveredPictures === 1, `>=70% picture over text is covered (got covered=${big.coveredPictures}, maxCoverage=${big.maxCoverage})`)
  assert(big.maxCoverage >= ex.PPTX_COVER_THRESHOLD && big.imageOnly === true, `>=70% coverage labels covered (got maxCoverage=${big.maxCoverage})`)

  // (d) missing `p:sldSz` → geometry unknown → NOT covered (a false covered is worse than a miss)
  const d = await ex.inspectPptxBuffer(await build([slide(textSp('hi') + pic(FULL_W, FULL_H))], null))
  assert(d.canvasMissing === true && d.picturesWithoutGeometry === 1, `missing canvas recorded as diagnostic (got canvasMissing=${d.canvasMissing}, unmeasured=${d.picturesWithoutGeometry})`)
  assert(d.coveredPictures === 0 && d.maxCoverage === 0 && d.imageOnly === false, 'unknown canvas is never reported as covered (no false positive)')

  // Garbage in → the primitive rejects; the export path swallows it (labelling must never fail an export).
  const bad = await ex.inspectPptxBuffer(Buffer.from('not a zip')).catch((e) => e)
  assert(bad instanceof Error, 'unreadable package makes the inspector reject (not silently report zero pages)')
}

// ── (d) wiring: nothing in the main-process export path bypasses the bound ──

{
  const ipcSrc = readFileSync(join(here, 'ipc.ts'), 'utf8')
  const exportSrc = readFileSync(join(here, 'export.ts'), 'utf8')
  const shellSrc = readFileSync(join(here, '../../renderer/src/output/editors/ArtifactEditorShell.tsx'), 'utf8')
  const i18nSrc = readFileSync(join(here, '../../renderer/src/i18n/i18n.ts'), 'utf8')

  assert(!/await exportArtifactFile\(/.test(ipcSrc), 'ipc.ts: no unbounded exportArtifactFile await remains')
  assert(!/await ensurePdfGenerated\(/.test(ipcSrc), 'ipc.ts: no unbounded ensurePdfGenerated await remains')
  const countOf = (re) => (ipcSrc.match(re) ?? []).length
  assert(countOf(/withExportTimeout\(/g) === 4, 'ipc.ts: 4 main-process render/export awaits are bounded')
  // Derived, not a magic count: EVERY occurrence of the two unbounded primitives must sit inside a
  // `withExportTimeout(` call — `await (exportArtifactFile(...))` would slip past the bare-await regex.
  for (const fn of ['exportArtifactFile', 'ensurePdfGenerated']) {
    assert(
      countOf(new RegExp(`${fn}\\(`, 'g')) === countOf(new RegExp(`withExportTimeout\\(\\s*${fn}\\(`, 'g')),
      `ipc.ts: every ${fn}( occurrence is wrapped in withExportTimeout (no aliased/parenthesized bypass)`,
    )
  }
  // 调用形状会随参数演进而变（例如加了 sheetName），所以只断言「确实是 exportArtifactFile(doc, {...}) 调用」
  // 这条断言的**意图**是「artifact:export 的返回值带 imageOnly/pptxCounts」，形状匹配不要写死。
  assert(
    /withExportTimeout\(exportArtifactFile\(doc, \{ binary, ext[^}]*\}\), boundMs\)/.test(ipcSrc) &&
      /imageOnly: result\.pptx\.imageOnly/.test(ipcSrc),
    'artifact:export payload carries imageOnly + pptxCounts',
  )
  // 超时策略：只有走渲染队列的 PDF 才吃「总墙上限」，其它格式必须保留「单项 deadline」，
  // 否则单个卡死的导出会从 300s 悄悄放宽到总上限（P0-B3 的回归点）。
  assert(
    (ipcSrc.match(/\.ext === 'pdf' \? resolveExportTotalTimeoutMs\(\) : resolveExportTimeoutMs\(\)/g) ?? []).length === 2,
    'every generic export site keeps the per-item deadline for non-pdf (total cap is the pdf queue only)',
  )
  assert(!/imageOnly: result\.pptx\.imageOnly/.test(exportSrc), 'export.ts does not pre-shape the IPC payload (ipc.ts owns it)')
  assert((exportSrc.match(/inspectPptxSafe\(pptxBuf\)/g) ?? []).length === 2, 'every pptx branch of exportArtifactFile inspects its buffer')
  assert(/inspectPptxBuffer\(buffer\)[\s\S]{0,120}console\.warn\('\[export\] pptx inspection failed:'/.test(exportSrc), 'inspection failure is logged, not swallowed silently')

  assert(/const value: any = result\.value/.test(shellSrc) && /value\?\.imageOnly === true/.test(shellSrc), 'renderer reads imageOnly from the export payload')
  assert(/imageOnlyNote/.test(shellSrc) && /t\(locale, 'editor\.imageOnlyNoText'\)/.test(shellSrc) && /"editor\.imageOnlyNoText":[^\n]*仅图片/.test(i18nSrc) && /"editor\.imageOnlyNoText":[^\n]*image-only/.test(i18nSrc), 'renderer labels the no-text-layer result via i18n key (zh + en in i18n.ts)')
  assert(/pptxCounts\?\.textObjects === 0/.test(shellSrc), 'the "no text layer" wording requires textObjects === 0 (pic>=pages alone does not prove it)')
  assert(/t\(locale, 'editor\.imageOnlyCovered'\)/.test(shellSrc) && /"editor\.imageOnlyCovered":[^\n]*每页含整页图片/.test(i18nSrc) && /"editor\.imageOnlyCovered":[^\n]*may cover text/.test(i18nSrc), 'renderer has a separate honest wording for the pictures-cover-text shape via i18n key (zh + en in i18n.ts)')
}

clearTimeout(watchdog)
console.log(`\n${n} assertions passed`)
