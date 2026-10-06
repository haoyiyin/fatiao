#!/usr/bin/env node
/**
 * pptxToDeck selfcheck — run:
 *   node apps/desktop/src/main/workspace/pptxToDeck.selfcheck.mjs
 *
 * Plain node + typeless ESM. `pptxToDeck.ts` imports only node builtins +
 * `../artifact/writeAtomic` (pure fs) and lazily imports parseDeck/jszip/pptxMedia
 * inside `convertPptxToWorkspace`, so this file can load it directly.
 *
 * Layers verified here (see report §3 for what is NOT verified):
 *   L1 pure   — `deckModelToTsx` (structure, lowercase roots, asset refs, determinism)
 *   L2 syntax — generated TSX parses through esbuild's TSX loader (escaping)
 *   L3 disk   — `convertPptxToWorkspace` writes index.tsx + assets from a real
 *               (synthesised) pptx, parsed by the real `parseDeck`
 *
 * No real `.pptx` fixture exists in this worktree (officeBlueprintIngest.selfcheck.mjs
 * points at a Windows dev-machine absolute path), so L3 uses a minimal pptx built
 * with jszip. That exercises real `parseDeck` + real `extractPptxMedia`; it does NOT
 * prove fidelity against a real PowerPoint-authored deck.
 */
import { registerHooks, createRequire } from 'node:module'
import { mkdtempSync, rmSync, existsSync, readFileSync, writeFileSync, readdirSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'

// parseDeck.ts resolves linkedom via a CJS `require('linkedom')`. Under plain-node ESM
// that free identifier does not exist, so expose a module-scoped require as a global
// (parseDeck reads `require` lazily inside getDOMParserCtor()).
globalThis.require = createRequire(import.meta.url)

registerHooks({
  resolve(specifier, context, nextResolve) {
    // Only rewrite extensionless RELATIVE specifiers in our own source. Rewriting
    // inside node_modules breaks CJS deps (jszip's require('./object') → './object.ts').
    const inNodeModules = (context.parentURL || '').includes('/node_modules/')
    if (
      !inNodeModules &&
      (specifier.startsWith('./') || specifier.startsWith('../')) &&
      !/\.(ts|mjs|cjs|js|json)$/.test(specifier)
    ) {
      return nextResolve(specifier + '.ts', context)
    }
    return nextResolve(specifier, context)
  },
})

const { deckModelToTsx, convertPptxToWorkspace, isSafeSlideId, slideIdFromFilename } = await import('./pptxToDeck.ts')

let failed = 0
let checks = 0
function check(label, cond, extra) {
  checks++
  if (cond) console.log('PASS:', label)
  else {
    failed++
    console.error('FAIL:', label, extra !== undefined ? `\n      got: ${extra}` : '')
  }
}
function neg(label, wrong) {
  check(`NEG ${label}`, wrong === false || wrong === undefined ? true : false, wrong)
}
function section(t) {
  console.log(`\n── ${t} ─────────────────────────────────────────`)
}

// ── page-shape checker (the lane's core acceptance) ─────────────────────────
/** Root JSX tag name of every `function Name() { return ( ... ) }` in a TSX module. */
function pageComponentRoots(tsx) {
  const out = []
  const re = /function\s+([A-Za-z0-9_]+)\s*\(\s*\)\s*\{/g
  let m
  while ((m = re.exec(tsx))) {
    const start = m.index + m[0].length
    const bodyEnd = tsx.indexOf('\n}', start)
    const body = tsx.slice(start, bodyEnd < 0 ? tsx.length : bodyEnd)
    const ret = body.indexOf('return (')
    const after = ret < 0 ? body : body.slice(ret)
    const tag = /<([A-Za-z][A-Za-z0-9._-]*)/.exec(after)
    out.push({ name: m[1], root: tag ? tag[1] : null })
  }
  return out
}
/** true iff every page component's returned root element is a lowercase DOM tag. */
function allRootsLowercase(tsx) {
  const roots = pageComponentRoots(tsx)
  return roots.length > 0 && roots.every((r) => r.root != null && /^[a-z]/.test(r.root))
}
/** true if the module contains ANY uppercase JSX tag (a custom/template component). */
function hasUppercaseJsxTag(tsx) {
  return /<[A-Z]/.test(tsx)
}

// ── fixture model ───────────────────────────────────────────────────────────
const PNG_REF = 'a'.repeat(40) + '.png'
const model = {
  version: 2,
  width: 1280,
  height: 720,
  slides: [
    {
      bg: '#FFFFFF',
      fg: '#111111',
      blocks: [
        { x: 8, y: 6, w: 84, h: 20, size: 40, color: '#112233', lines: ['Title'], paras: [{ runs: [{ text: 'Title', bold: true }] }] },
        { x: 10, y: 40, w: 30, h: 30, kind: 'image', lines: ['Logo'], mediaRef: PNG_REF, alt: 'Logo' },
      ],
    },
    { bg: '#000000', fg: '#FFFFFF', blocks: [] },
  ],
}
const assetRefs = { [PNG_REF]: `./assets/${PNG_REF}` }

// ── 1) pure function structure ──────────────────────────────────────────────
section('1) deckModelToTsx structure')
{
  const tsx = deckModelToTsx(model, { slideId: 'demo-deck', assetRefs, notes: ['', 'second note'] })
  check('1 has export default', tsx.includes('export default'))
  check('1 has export const notes', tsx.includes('export const notes'))
  check('1 has export const meta', tsx.includes('export const meta'))
  check('1 has one component per page (Slide1, Slide2)', /function Slide1\(\)/.test(tsx) && /function Slide2\(\)/.test(tsx))
  check('1 default exports the page components', /export default \[Slide1, Slide2\]/.test(tsx))
  check('1 uses inline style=', /style=\{/.test(tsx))
  check('1 image uses relative asset path', tsx.includes(`./assets/${PNG_REF}`))
  check('1 image is a lowercase <img> with draggable={false}', /<img\s[^>]*draggable=\{false\}/.test(tsx))
  check('1 text is a real child expression', tsx.includes('{"Title"}') || tsx.includes("{'Title'}"))
  check('1 notes carry the passed note', tsx.includes('"second note"') || tsx.includes("'second note'"))
  check('1 no dangerouslySetInnerHTML', !tsx.includes('dangerouslySetInnerHTML'))

  // CORE: lowercase roots, no uppercase wrapper components
  check('1 every page root is a lowercase DOM tag', allRootsLowercase(tsx), JSON.stringify(pageComponentRoots(tsx)))
  check('1 module contains NO uppercase JSX tag', !hasUppercaseJsxTag(tsx))
  neg('1 must NOT wrap the page in a capitalised component', hasUppercaseJsxTag(tsx))
  neg('1 must NOT be rootless', allRootsLowercase('<div/>'))

  // determinism
  const again = deckModelToTsx(model, { slideId: 'demo-deck', assetRefs, notes: ['', 'second note'] })
  check('1 deterministic (same input → identical output)', tsx === again)
  neg('1 must NOT depend on a clock', /createdAt: \d{10,}/.test(tsx))
}

// ── 2) escaping → still parses as TSX ───────────────────────────────────────
section('2) escaping')
{
  const nasty = "{} ` <tag> 'q' \"d\" </script>"
  const m = {
    version: 2,
    width: 1280,
    height: 720,
    slides: [{ bg: '#FFF', fg: '#000', blocks: [{ x: 1, y: 1, w: 50, h: 50, lines: [nasty], paras: [{ runs: [{ text: nasty }] }] }] }],
  }
  const tsx = deckModelToTsx(m, { slideId: 'esc', assetRefs: {} })
  check('2 nasty text emitted as a JSON string expression', tsx.includes(`{${JSON.stringify(nasty)}}`))
  check('2 raw text does not appear as a bare JSX child', !tsx.includes(`>${nasty}<`))

  const esbuild = await import('esbuild')
  let parsed = true
  let parseErr = ''
  try {
    esbuild.transformSync(tsx, { loader: 'tsx' })
  } catch (e) {
    parsed = false
    parseErr = String(e && e.message)
  }
  check('2 generated TSX parses through esbuild TSX loader', parsed, parseErr)

  // ── negative control: naive raw-text embedding must fail to parse ──
  const naive = tsx.replace(JSON.stringify(nasty), nasty)
  let naiveParsed = true
  let naiveErr = ''
  try {
    esbuild.transformSync(naive, { loader: 'tsx' })
  } catch (e) {
    naiveParsed = false
    naiveErr = String(e && e.message).split('\n').slice(0, 3).join(' | ')
  }
  check('2 NEG control: naive (unescaped) embedding FAILS to parse', naiveParsed === false, 'naive unexpectedly parsed')
  if (!naiveParsed) console.log(`      [raw] esbuild rejected unescaped text: ${naiveErr}`)
}

// ── 4) negative control: capitalised whole-page wrapper ─────────────────────
section('4) negative control — capitalised whole-page wrapper')
{
  const good = deckModelToTsx(model, { slideId: 'demo', assetRefs, notes: ['', ''] })
  const bad = good.replace(
    /<div style=\{\{ position: "relative"/,
    '<BigPage style={{ position: "relative"',
  )
  // ensure we actually built a capitalised wrapper
  const built = /<BigPage/.test(bad)
  check('4 fixture really contains a capitalised wrapper', built)
  check('4 checker flags the bad variant', allRootsLowercase(bad) === false, JSON.stringify(pageComponentRoots(bad)))
  check('4 uppercase-tag detector flags the bad variant', hasUppercaseJsxTag(bad) === true)
  console.log(`      [raw] bad roots: ${JSON.stringify(pageComponentRoots(bad))}`)
  neg('4 NEG the bad variant must NOT be accepted', allRootsLowercase(bad) === true)
}

// ── 5) illegal slideId rejected ─────────────────────────────────────────────
section('5) unsafe slide id')
{
  check('5 isSafeSlideId("demo-deck") true', isSafeSlideId('demo-deck') === true)
  check('5 isSafeSlideId("../evil") false', isSafeSlideId('../evil') === false)
  check('5 isSafeSlideId("a/b") false', isSafeSlideId('a/b') === false)
  check('5 isSafeSlideId("a\\\\b") false', isSafeSlideId('a\\b') === false)
  check('5 isSafeSlideId("..") false', isSafeSlideId('..') === false)
  check('5 isSafeSlideId("") false', isSafeSlideId('') === false)
  neg('5 must NOT accept "../evil"', isSafeSlideId('../evil') === true)
  check('5 slideIdFromFilename slugifies', slideIdFromFilename('/x/Fatiao Intro.pptx') === 'fatiao-intro')
}

// ── 3) real file write from a synthesised pptx ──────────────────────────────
section('3) convertPptxToWorkspace — real disk write')

function minimalPptxBuffer() {
  // 1x1 transparent PNG
  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
    'base64',
  )
  return { png }
}

{
  const root = mkdtempSync(join(tmpdir(), 'fatiao-pptx2deck-'))
  try {
    const { png } = minimalPptxBuffer()
    const JSZipMod = await import('jszip')
    const JSZip = JSZipMod.default
    const zip = new JSZip()
    zip.file('[Content_Types].xml',
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
      '<Default Extension="png" ContentType="image/png"/>' +
      '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
      '<Default Extension="xml" ContentType="application/xml"/>' +
      '<Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/>' +
      '<Override PartName="/ppt/slides/slide1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>' +
      '</Types>')
    zip.file('ppt/presentation.xml',
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">' +
      '<p:sldIdLst><p:sldId id="256" r:id="rId1"/></p:sldIdLst>' +
      '<p:sldSz cx="12192000" cy="6858000"/></p:presentation>')
    zip.file('ppt/_rels/presentation.xml.rels',
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide1.xml"/>' +
      '</Relationships>')
    zip.file('ppt/slides/slide1.xml',
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">' +
      '<p:cSld><p:spTree>' +
      '<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>' +
      '<p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/></a:xfrm></p:grpSpPr>' +
      '<p:sp><p:nvSpPr><p:cNvPr id="2" name="Title 1"/><p:cNvSpPr><a:spLocks noGrp="1"/></p:cNvSpPr><p:nvPr/></p:nvSpPr>' +
      '<p:spPr><a:xfrm><a:off x="1219200" y="1219200"/><a:ext cx="6096000" cy="1219200"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr>' +
      '<p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:rPr lang="en-US" sz="2400" b="1"/><a:t>Hello Deck</a:t></a:r></a:p></p:txBody></p:sp>' +
      '<p:pic><p:nvPicPr><p:cNvPr id="3" name="Picture 1" descr="Logo"/><p:cNvPicPr/><p:nvPr/></p:nvPicPr>' +
      '<p:blipFill><a:blip r:embed="rId1"/><a:stretch><a:fillRect/></a:stretch></p:blipFill>' +
      '<p:spPr><a:xfrm><a:off x="1219200" y="3048000"/><a:ext cx="2438400" cy="2438400"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr></p:pic>' +
      '</p:spTree></p:cSld></p:sld>')
    zip.file('ppt/slides/_rels/slide1.xml.rels',
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../media/image1.png"/>' +
      '</Relationships>')
    zip.file('ppt/media/image1.png', png)

    const buf = await zip.generateAsync({ type: 'nodebuffer' })
    const pptx = join(root, 'Synthesised Deck.pptx')
    writeFileSync(pptx, buf)

    const res = await convertPptxToWorkspace(pptx, root)
    check('3 derives slide id from filename', res.slideId === 'synthesised-deck', res.slideId)
    const tsxPath = join(root, 'slides', res.slideId, 'index.tsx')
    const assetsDir = join(root, 'slides', res.slideId, 'assets')
    check('3 index.tsx exists on disk', existsSync(tsxPath))
    const diskTsx = existsSync(tsxPath) ? readFileSync(tsxPath, 'utf8') : ''
    check('3 disk TSX has export default', diskTsx.includes('export default'))
    check('3 disk TSX has export const notes', diskTsx.includes('export const notes'))
    {
      const esbuild = await import('esbuild')
      let ok = true
      let err = ''
      try {
        esbuild.transformSync(diskTsx, { loader: 'tsx' })
      } catch (e) {
        ok = false
        err = String(e && e.message)
      }
      check('3 disk TSX parses through esbuild TSX loader', ok, err)
    }
    check('3 disk TSX page root lowercase', allRootsLowercase(diskTsx), JSON.stringify(pageComponentRoots(diskTsx)))
    check('3 disk TSX no uppercase JSX tag', !hasUppercaseJsxTag(diskTsx))
    check('3 assets dir exists and has 1 file', existsSync(assetsDir) && readdirSyncSafe(assetsDir).length === 1)
    const assetFile = existsSync(assetsDir) ? readdirSyncSafe(assetsDir)[0] : ''
    check('3 asset bytes written', assetFile.length > 0 && existsSync(join(assetsDir, assetFile)))
    check('3 disk TSX references ./assets/', diskTsx.includes('./assets/'))
    check('3 written[] lists index.tsx', res.written.some((w) => w.endsWith('index.tsx')), JSON.stringify(res.written))
    check('3 written[] lists the asset', res.written.some((w) => w.includes('/assets/')), JSON.stringify(res.written))
    check('3 no warnings for a clean deck', res.warnings.length === 0, JSON.stringify(res.warnings))

    // determinism end-to-end
    const res2 = await convertPptxToWorkspace(pptx, root)
    check('3 re-run is deterministic', readFileSync(tsxPath, 'utf8') === diskTsx && res2.slideId === res.slideId)

    // illegal slideId rejected (both the guard and the writer)
    check('3 convert rejects "../evil"', await rejects(() => convertPptxToWorkspace(pptx, root, { slideId: '../evil' })))
    check('3 convert rejects "a/b"', await rejects(() => convertPptxToWorkspace(pptx, root, { slideId: 'a/b' })))
    check('3 no directory escaped the project root', !existsSync(join(tmpdir(), 'evil')))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

function readdirSyncSafe(dir) {
  try {
    return readdirSync(dir)
  } catch {
    return []
  }
}
async function rejects(fn) {
  try {
    await fn()
    return false
  } catch {
    return true
  }
}

console.log(`\npptxToDeck.selfcheck: ${checks - failed}/${checks} passed`)
if (failed) {
  console.error(`${failed} FAILED`)
  process.exit(1)
}
console.log('ALL PASSED')
