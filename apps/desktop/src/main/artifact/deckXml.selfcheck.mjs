/**
 * Run: cd apps/desktop && node src/main/artifact/deckXml.selfcheck.mjs
 *  or: node apps/desktop/src/main/artifact/deckXml.selfcheck.mjs (from repo root, jiti resolves)
 */
import { createRequire } from 'module'
const require = createRequire(import.meta.url)
const { createJiti } = require('jiti')
import { dirname } from 'path'
import { fileURLToPath } from 'url'

const here = dirname(fileURLToPath(import.meta.url))
const jiti = createJiti(here)
const m = await jiti.import('./deckXml.ts')
const { parseSlideSize, loadSlideDom, shapesOf, shapeBox, readShapeText, shapeName, shapePlaceholderType, readShapeProps, buildClrMap, resolveSchemeClr } = m

function assert(cond, label) {
  if (!cond) { console.error('FAIL:', label); process.exit(1) }
  console.log('PASS:', label)
}
function approx(a, b, eps = 0.01) { return Math.abs(a - b) <= eps }

// 1. parseSlideSize
{
  const xml16 = `<?xml version="1.0"?><p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"><p:sldSz cx="12192000" cy="6858000"/></p:presentation>`
  const s16 = parseSlideSize(xml16)
  assert(s16.width === 1280 && s16.height === 720, `1a 16:9 1280x720 got ${s16.width}x${s16.height}`)
  const xml43 = `<?xml version="1.0"?><p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"><p:sldSz cx="9144000" cy="6858000"/></p:presentation>`
  const s43 = parseSlideSize(xml43)
  assert(s43.width === 960 && s43.height === 720, `1b 4:3 960x720 got ${s43.width}x${s43.height}`)
  const xmlMissing = `<?xml version="1.0"?><p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"><p:sldIdLst/></p:presentation>`
  const sDef = parseSlideSize(xmlMissing)
  assert(sDef.width === 1280 && sDef.height === 720, `1c missing default 1280x720 got ${sDef.width}x${sDef.height}`)
  const xmlBad = `<?xml version="1.0"?><p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"><p:sldSz cx="bad" cy=""/></p:presentation>`
  const sBad = parseSlideSize(xmlBad)
  assert(sBad.width === 1280 && sBad.height === 720, `1d malformed default 1280x720 got ${sBad.width}x${sBad.height}`)
}

// helpers
const P = 'http://schemas.openxmlformats.org/presentationml/2006/main'
const A = 'http://schemas.openxmlformats.org/drawingml/2006/main'
function slideXml(shapesInner) {
  return `<?xml version="1.0"?><p:sld xmlns:p="${P}" xmlns:a="${A}"><p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/></a:xfrm></p:grpSpPr>${shapesInner}</p:spTree></p:cSld></p:sld>`
}
const EMU_W = 12192000, EMU_H = 6858000
function ctx16() { return { slideWEmu: EMU_W, slideHEmu: EMU_H } }

// 2. shapeBox percent math + null
{
  // quarter/half: x 3048000=25%, y 1714500=25%, cx 6096000=50%, cy 3429000=50%
  const inner = `<p:sp><p:nvSpPr><p:cNvPr id="2" name="Box"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr><a:xfrm><a:off x="3048000" y="1714500"/><a:ext cx="6096000" cy="3429000"/></a:xfrm></p:spPr><p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:rPr/><a:t>hi</a:t></a:r></a:p></p:txBody></p:sp>`
  const doc = loadSlideDom(slideXml(inner))
  const [sp] = shapesOf(doc)
  const b = shapeBox(sp, ctx16())
  assert(b !== null, '2a box not null')
  assert(approx(b.x, 25) && approx(b.y, 25) && approx(b.w, 50) && approx(b.h, 50), `2a quarter/half 25/25/50/50 got ${b.x.toFixed(2)}/${b.y.toFixed(2)}/${b.w.toFixed(2)}/${b.h.toFixed(2)}`)

  // null when off absent
  const innerNoOff = `<p:sp><p:nvSpPr><p:cNvPr id="2" name="NoOff"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr><a:xfrm><a:ext cx="1000" cy="1000"/></a:xfrm></p:spPr><p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>x</a:t></a:r></a:p></p:txBody></p:sp>`
  const doc2 = loadSlideDom(slideXml(innerNoOff))
  const [sp2] = shapesOf(doc2)
  assert(shapeBox(sp2, ctx16()) === null, '2b null when off absent')
  // null when ext absent
  const innerNoExt = `<p:sp><p:nvSpPr><p:cNvPr id="2" name="NoExt"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr><a:xfrm><a:off x="0" y="0"/></a:xfrm></p:spPr><p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>x</a:t></a:r></a:p></p:txBody></p:sp>`
  const doc3 = loadSlideDom(slideXml(innerNoExt))
  const [sp3] = shapesOf(doc3)
  assert(shapeBox(sp3, ctx16()) === null, '2c null when ext absent')
}

// 3. 2-paragraph mixed runs
{
  const shape = `
  <p:sp><p:nvSpPr><p:cNvPr id="2" name="S"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="1000" cy="1000"/></a:xfrm></p:spPr>
  <p:txBody><a:bodyPr/><a:lstStyle/>
    <a:p><a:r><a:rPr b="1" i="1" u="sng" sz="1800"><a:solidFill><a:srgbClr val="FF0000"/></a:solidFill></a:rPr><a:t>Hello</a:t></a:r><a:r><a:rPr sz="2400"><a:solidFill><a:schemeClr val="tx1"/></a:solidFill></a:rPr><a:t>World</a:t></a:r></a:p>
    <a:p><a:r><a:rPr sz="1200"><a:solidFill><a:srgbClr val="00FF00"/></a:solidFill></a:rPr><a:t>Second</a:t></a:r></a:p>
  </p:txBody></p:sp>`
  const doc = loadSlideDom(slideXml(shape))
  const [sp] = shapesOf(doc)
  const t = readShapeText(sp, {})
  assert(t.paras.length === 2, `3a 2 paras got ${t.paras.length}`)
  // run 0: bold italic underline size 18 color #FF0000
  const r0 = t.paras[0].runs[0]
  assert(r0.bold === true && r0.italic === true && r0.underline === true, `3b b/i/u ${r0.bold}/${r0.italic}/${r0.underline}`)
  assert(r0.size === 18, `3c size 18 got ${r0.size}`)
  assert(r0.color === '#FF0000', `3d color #FF0000 got ${r0.color}`)
  // run 1: schemeClr unresolved -> omitted, size 24
  const r1 = t.paras[0].runs[1]
  assert(r1.color === undefined, `3e schemeClr unresolved omitted got ${r1.color}`)
  assert(r1.size === 24, `3f size 24 got ${r1.size}`)
  // lines/plain
  assert(t.lines[0] === 'HelloWorld' && t.lines[1] === 'Second', `3g lines ${JSON.stringify(t.lines)}`)
  assert(t.plain === 'HelloWorld\nSecond', `3h plain ${JSON.stringify(t.plain)}`)
  // second para run
  assert(t.paras[1].runs[0].color === '#00FF00' && t.paras[1].runs[0].size === 12, `3i second para run`)
  // agg color/size = first available
  assert(t.color === '#FF0000' && t.size === 18, `3j agg ${t.color}/${t.size}`)
}

// 4. bullets lvl algn
{
  // buChar -> true, lvl 1, algn ctr ; buNone -> false ; absent -> undefined
  const shape = `
  <p:sp><p:nvSpPr><p:cNvPr id="2" name="B"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="1000" cy="1000"/></a:xfrm></p:spPr>
  <p:txBody><a:bodyPr/><a:lstStyle/>
    <a:p><a:pPr lvl="1" algn="ctr"><a:buChar char="•"/></a:pPr><a:r><a:rPr/><a:t>A</a:t></a:r></a:p>
    <a:p><a:pPr><a:buNone/></a:pPr><a:r><a:rPr/><a:t>B</a:t></a:r></a:p>
    <a:p><a:r><a:rPr/><a:t>C</a:t></a:r></a:p>
  </p:txBody></p:sp>`
  const doc = loadSlideDom(slideXml(shape))
  const [sp] = shapesOf(doc)
  const t = readShapeText(sp, {})
  assert(t.paras[0].bullet === true, `4a buChar true got ${t.paras[0].bullet}`)
  assert(t.paras[1].bullet === false, `4b buNone false got ${t.paras[1].bullet}`)
  assert(t.paras[2].bullet === undefined, `4c absent undefined got ${t.paras[2].bullet}`)
  assert(t.paras[0].level === 1, `4d lvl 1 got ${t.paras[0].level}`)
  assert(t.paras[0].align === 'ctr', `4e algn ctr got ${t.paras[0].align}`)
  // also test l / r mapping
  const shape2 = `<p:sp><p:nvSpPr><p:cNvPr id="2" name="B"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="1000" cy="1000"/></a:xfrm></p:spPr><p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:pPr algn="r"/><a:r><a:t>x</a:t></a:r></a:p><a:p><a:pPr algn="l"/><a:r><a:t>y</a:t></a:r></a:p><a:p><a:pPr><a:buAutoNum type="arabicPeriod"/></a:pPr><a:r><a:t>z</a:t></a:r></a:p></p:txBody></p:sp>`
  const doc2 = loadSlideDom(slideXml(shape2))
  const [sp2] = shapesOf(doc2)
  const t2 = readShapeText(sp2, {})
  assert(t2.paras[0].align === 'r', `4f algn r got ${t2.paras[0].align}`)
  assert(t2.paras[1].align === 'l', `4g algn l got ${t2.paras[1].align}`)
  assert(t2.paras[2].bullet === true, `4h buAutoNum true got ${t2.paras[2].bullet}`)
}

// 5. defRPr fallback
{
  const shape = `
  <p:sp><p:nvSpPr><p:cNvPr id="2" name="D"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="1000" cy="1000"/></a:xfrm></p:spPr>
  <p:txBody><a:bodyPr/><a:lstStyle/>
    <a:p><a:pPr><a:defRPr sz="1800"/></a:pPr><a:r><a:rPr><a:solidFill><a:srgbClr val="112233"/></a:solidFill></a:rPr><a:t>Text</a:t></a:r></a:p>
  </p:txBody></p:sp>`
  const doc = loadSlideDom(slideXml(shape))
  const [sp] = shapesOf(doc)
  const t = readShapeText(sp, {})
  assert(t.paras[0].runs[0].size === 18, `5 defRPr fallback 18 got ${t.paras[0].runs[0].size}`)
}

// 6. shapesOf / shapeName / shapePlaceholderType
{
  const inner = `
  <p:sp><p:nvSpPr><p:cNvPr id="2" name="Top"/><p:cNvSpPr/><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr><p:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="1000" cy="1000"/></a:xfrm></p:spPr><p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>hi</a:t></a:r></a:p></p:txBody></p:sp>
  <p:grpSp><p:nvGrpSpPr><p:cNvPr id="10" name="G"/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/></a:xfrm></p:grpSpPr><p:sp><p:nvSpPr><p:cNvPr id="3" name="Nested"/><p:cNvSpPr/><p:nvPr><p:ph type="body"/></p:nvPr></p:nvSpPr><p:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="500" cy="500"/></a:xfrm></p:spPr><p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>nested</a:t></a:r></a:p></p:txBody></p:sp></p:grpSp>
  <p:sp><p:nvSpPr><p:cNvPr id="4" name="SecondTop"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="1000" cy="1000"/></a:xfrm></p:spPr><p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>hi2</a:t></a:r></a:p></p:txBody></p:sp>`
  const doc = loadSlideDom(slideXml(inner))
  const sps = shapesOf(doc)
  assert(sps.length === 2, `6a shapesOf 2 got ${sps.length}`)
  assert(shapeName(sps[0]) === 'Top', `6b name Top got ${shapeName(sps[0])}`)
  assert(shapePlaceholderType(sps[0]) === 'title', `6c ph title got ${shapePlaceholderType(sps[0])}`)
  assert(shapeName(sps[1]) === 'SecondTop', `6d name SecondTop got ${shapeName(sps[1])}`)
  assert(shapePlaceholderType(sps[1]) === null, `6e ph null got ${shapePlaceholderType(sps[1])}`)
  // ensure nested not included
  assert(!sps.some(s => shapeName(s) === 'Nested'), '6f nested excluded')
}

// 7. namespace robustness: different prefix bound to same URI
{
  const xml = `<?xml version="1.0"?><x:sld xmlns:x="${P}" xmlns:y="${A}"><x:cSld><x:spTree><x:nvGrpSpPr><x:cNvPr id="1" name=""/><x:cNvGrpSpPr/><x:nvPr/></x:nvGrpSpPr><x:grpSpPr><y:xfrm><y:off x="0" y="0"/><y:ext cx="0" cy="0"/></y:xfrm></x:grpSpPr><x:sp><x:nvSpPr><x:cNvPr id="2" name="Alt"/><x:cNvSpPr/><x:nvPr><x:ph type="ctrTitle"/></x:nvPr></x:nvSpPr><x:spPr><y:xfrm><y:off x="3048000" y="1714500"/><y:ext cx="6096000" cy="3429000"/></y:xfrm></x:spPr><x:txBody><y:bodyPr/><y:lstStyle/><y:p><y:r><y:rPr b="1" sz="1800"/><y:t>AltPref</y:t></y:r></y:p></x:txBody></x:sp></x:spTree></x:cSld></x:sld>`
  const doc = loadSlideDom(xml)
  const sps = shapesOf(doc)
  assert(sps.length === 1, `7a alt prefix shapes 1 got ${sps.length}`)
  assert(shapeName(sps[0]) === 'Alt', `7b alt prefix name Alt got ${shapeName(sps[0])}`)
  assert(shapePlaceholderType(sps[0]) === 'ctrTitle', `7c alt prefix ph ctrTitle got ${shapePlaceholderType(sps[0])}`)
  const b = shapeBox(sps[0], ctx16())
  assert(b !== null && approx(b.x, 25) && approx(b.y, 25), `7d alt prefix box 25/25 got ${b ? b.x + '/' + b.y : 'null'}`)
  const t = readShapeText(sps[0], {})
  assert(t.paras.length === 1 && t.paras[0].runs[0].bold === true && t.paras[0].runs[0].size === 18, `7e alt prefix text bold/size got ${t.paras[0]?.runs[0]?.bold}/${t.paras[0]?.runs[0]?.size}`)
  assert(t.lines[0] === 'AltPref', `7f alt prefix lines got ${t.lines[0]}`)
  // also parseSlideSize with alt prefix
  const presAlt = `<?xml version="1.0"?><x:presentation xmlns:x="${P}"><x:sldSz cx="12192000" cy="6858000"/></x:presentation>`
  const s = parseSlideSize(presAlt)
  assert(s.width === 1280 && s.height === 720, `7g alt prefix parseSlideSize got ${s.width}x${s.height}`)
}

// skip empty paragraphs
{
  const shape = `<p:sp><p:nvSpPr><p:cNvPr id="2" name="E"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="1000" cy="1000"/></a:xfrm></p:spPr><p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:rPr/><a:t>hi</a:t></a:r></a:p><a:p><a:r><a:rPr/><a:t></a:t></a:r></a:p></p:txBody></p:sp>`
  const doc = loadSlideDom(slideXml(shape))
  const [sp] = shapesOf(doc)
  const t = readShapeText(sp, {})
  assert(t.paras.length === 1 && t.lines.length === 1, `empty para skipped got ${t.paras.length}/${t.lines.length}`)
}

// shape defRPr color fallback + theme schemeClr
{
  const shape = `<p:sp><p:nvSpPr><p:cNvPr id="2" name="Theme"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="1000" cy="1000"/></a:xfrm></p:spPr><p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:rPr><a:solidFill><a:schemeClr val="accent1"/></a:solidFill></a:rPr><a:t>hi</a:t></a:r></a:p></p:txBody></p:sp>`
  const doc = loadSlideDom(slideXml(shape))
  const [sp] = shapesOf(doc)
  const tNoTheme = readShapeText(sp, {})
  assert(tNoTheme.paras[0].runs[0].color === undefined, `theme unresolved omitted got ${tNoTheme.paras[0].runs[0].color}`)
  const tTheme = readShapeText(sp, { theme: new Map([['accent1', '123456']]) })
  assert(tTheme.paras[0].runs[0].color === '#123456', `theme resolved got ${tTheme.paras[0].runs[0].color}`)
}

// underline none not flagged
{
  const shape = `<p:sp><p:nvSpPr><p:cNvPr id="2" name="U"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="1000" cy="1000"/></a:xfrm></p:spPr><p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:rPr u="none"/><a:t>hi</a:t></a:r></a:p></p:txBody></p:sp>`
  const doc = loadSlideDom(slideXml(shape))
  const [sp] = shapesOf(doc)
  const t = readShapeText(sp, {})
  assert(t.paras[0].runs[0].underline === undefined, `u none not flagged got ${t.paras[0].runs[0].underline}`)
}

// 8. shape props: fill/line/geom/rot/flip
{
  // 8a solid srgb
  const solidXml = `<p:sp><p:nvSpPr><p:cNvPr id="2" name="S"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="1000" cy="1000"/></a:xfrm><a:solidFill><a:srgbClr val="FF0000"/></a:solidFill></p:spPr><p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>hi</a:t></a:r></a:p></p:txBody></p:sp>`
  const doc = loadSlideDom(slideXml(solidXml))
  const [sp] = shapesOf(doc)
  const pr = readShapeProps(sp, {})
  assert(pr.fill && pr.fill.kind==='solid' && pr.fill.color==='#FF0000', `8a solid srgb got ${JSON.stringify(pr.fill)}`)
  // 8b schemeClr via theme
  const schXml = `<p:sp><p:nvSpPr><p:cNvPr id="2" name="S"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="1000" cy="1000"/></a:xfrm><a:solidFill><a:schemeClr val="accent1"/></a:solidFill></p:spPr><p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>hi</a:t></a:r></a:p></p:txBody></p:sp>`
  const doc2 = loadSlideDom(slideXml(schXml))
  const [sp2] = shapesOf(doc2)
  const pr2 = readShapeProps(sp2, { theme: new Map([['accent1','00FF00']]) })
  assert(pr2.fill && pr2.fill.kind==='solid' && pr2.fill.color==='#00FF00', `8b scheme accent1 got ${JSON.stringify(pr2.fill)}`)
  const pr2no = readShapeProps(sp2, {})
  assert(!pr2no.fill || !pr2no.fill.color, `8b2 unresolved scheme no color got ${JSON.stringify(pr2no.fill)}`)
  // 8c gradFill two stops + lin ang
  const gradXml = `<p:sp><p:nvSpPr><p:cNvPr id="2" name="G"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="1000" cy="1000"/></a:xfrm><a:gradFill><a:gsLst><a:gs pos="0"><a:srgbClr val="FF0000"/></a:gs><a:gs pos="100000"><a:srgbClr val="0000FF"/></a:gs></a:gsLst><a:lin ang="5400000" scaled="1"/></a:gradFill></p:spPr><p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>x</a:t></a:r></a:p></p:txBody></p:sp>`
  const docG = loadSlideDom(slideXml(gradXml))
  const [spG] = shapesOf(docG)
  const prG = readShapeProps(spG, {})
  assert(prG.fill && prG.fill.kind==='gradient' && prG.fill.color==='#FF0000' && prG.fill.color2==='#0000FF', `8c grad colors got ${JSON.stringify(prG.fill)}`)
  assert(prG.fill.angle===90, `8c2 grad angle 90 got ${prG.fill.angle}`)
  // 8c3 per-stop alpha: a 15%/10% wash imported as opaque turned a dark slide into a colour block
  const gradAlphaXml = `<p:sp><p:nvSpPr><p:cNvPr id="2" name="GA"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="1000" cy="1000"/></a:xfrm><a:gradFill><a:gsLst><a:gs pos="0"><a:srgbClr val="7AA2F7"><a:alpha val="15000"/></a:srgbClr></a:gs><a:gs pos="100000"><a:srgbClr val="BB9AF7"><a:alpha val="10000"/></a:srgbClr></a:gs></a:gsLst><a:lin ang="0" scaled="1"/></a:gradFill></p:spPr><p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>x</a:t></a:r></a:p></p:txBody></p:sp>`
  const [spGA] = shapesOf(loadSlideDom(slideXml(gradAlphaXml)))
  const prGA = readShapeProps(spGA, {})
  assert(prGA.fill && prGA.fill.alpha === 0.15 && prGA.fill.alpha2 === 0.1, `8c3 gradient stop alphas got ${JSON.stringify(prGA.fill)}`)
  // 8d line w + color + dash
  const lnXml = `<p:sp><p:nvSpPr><p:cNvPr id="2" name="L"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="1000" cy="1000"/></a:xfrm><a:ln w="12700"><a:solidFill><a:srgbClr val="112233"/></a:solidFill><a:prstDash val="dash"/></a:ln></p:spPr><p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>x</a:t></a:r></a:p></p:txBody></p:sp>`
  const docL = loadSlideDom(slideXml(lnXml))
  const [spL] = shapesOf(docL)
  const prL = readShapeProps(spL, {})
  assert(prL.line && prL.line.color==='#112233', `8d line color got ${JSON.stringify(prL.line)}`)
  assert(prL.line && prL.line.width===1, `8d2 line width 1pt got ${prL.line?.width}`)
  assert(prL.line && prL.line.dash==='dash', `8d3 dash got ${prL.line?.dash}`)
  // noFill line
  const lnNoneXml = `<p:sp><p:nvSpPr><p:cNvPr id="2" name="L2"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="1000" cy="1000"/></a:xfrm><a:ln><a:noFill/></a:ln></p:spPr><p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>x</a:t></a:r></a:p></p:txBody></p:sp>`
  const docLN = loadSlideDom(slideXml(lnNoneXml))
  const [spLN] = shapesOf(docLN)
  const prLN = readShapeProps(spLN, {})
  assert(prLN.line && prLN.line.none===true, `8e line none got ${JSON.stringify(prLN.line)}`)
  // noFill fill
  const noFillXml = `<p:sp><p:nvSpPr><p:cNvPr id="2" name="N"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="1000" cy="1000"/></a:xfrm><a:noFill/></p:spPr><p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>x</a:t></a:r></a:p></p:txBody></p:sp>`
  const docN = loadSlideDom(slideXml(noFillXml))
  const [spN] = shapesOf(docN)
  const prNF = readShapeProps(spN, {})
  assert(prNF.fill && prNF.fill.kind==='none', `8f noFill got ${JSON.stringify(prNF.fill)}`)
  // geom
  const geomXml = `<p:sp><p:nvSpPr><p:cNvPr id="2" name="GG"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="1000" cy="1000"/></a:xfrm><a:prstGeom prst="roundRect"><a:avLst/></a:prstGeom></p:spPr><p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>x</a:t></a:r></a:p></p:txBody></p:sp>`
  const docG2 = loadSlideDom(slideXml(geomXml))
  const [spG2] = shapesOf(docG2)
  const prG2 = readShapeProps(spG2, {})
  assert(prG2.geom==='roundRect', `8g geom roundRect got ${prG2.geom}`)
  // rot/flip
  const xfXml = `<p:sp><p:nvSpPr><p:cNvPr id="2" name="R"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr><a:xfrm rot="16200000" flipH="1" flipV="1"><a:off x="0" y="0"/><a:ext cx="1000" cy="1000"/></a:xfrm></p:spPr><p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>x</a:t></a:r></a:p></p:txBody></p:sp>`
  const docR = loadSlideDom(slideXml(xfXml))
  const [spR] = shapesOf(docR)
  const prR = readShapeProps(spR, {})
  assert(prR.rot===270, `8h rot 270 got ${prR.rot}`)
  assert(prR.flipH===true && prR.flipV===true, `8h2 flip got ${prR.flipH}/${prR.flipV}`)
}

// 9. colour-resolution layer: srgbClr / sysClr(lastClr) / clrMap / scheme retained / degradation
{
  // 9a srgbClr solidFill still bakes
  const solidSrgb = `<p:sp><p:nvSpPr><p:cNvPr id="2" name="S"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="1000" cy="1000"/></a:xfrm><a:solidFill><a:srgbClr val="1a2b3c"/></a:solidFill></p:spPr><p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>x</a:t></a:r></a:p></p:txBody></p:sp>`
  const d9a = loadSlideDom(slideXml(solidSrgb))
  const [sp9a] = shapesOf(d9a)
  const pr9a = readShapeProps(sp9a, {})
  assert(pr9a.fill && pr9a.fill.kind==='solid' && pr9a.fill.color==='#1A2B3C', `9a srgbClr solid got ${JSON.stringify(pr9a.fill)}`)
  // also via text run
  const tSrgb = `<p:sp><p:nvSpPr><p:cNvPr id="2" name="T"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="1000" cy="1000"/></a:xfrm></p:spPr><p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:rPr><a:solidFill><a:srgbClr val="aabbcc"/></a:solidFill></a:rPr><a:t>hi</a:t></a:r></a:p></p:txBody></p:sp>`
  const d9a2 = loadSlideDom(slideXml(tSrgb))
  const [sp9a2] = shapesOf(d9a2)
  const tt = readShapeText(sp9a2, {})
  assert(tt.paras[0].runs[0].color==='#AABBCC', `9a2 srgbClr run got ${tt.paras[0].runs[0].color}`)

  // 9b sysClr via lastClr (fill + run + line)
  const sysFill = `<p:sp><p:nvSpPr><p:cNvPr id="2" name="Sy"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="1000" cy="1000"/></a:xfrm><a:solidFill><a:sysClr val="windowText" lastClr="112233"/></a:solidFill></p:spPr><p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>x</a:t></a:r></a:p></p:txBody></p:sp>`
  const d9b = loadSlideDom(slideXml(sysFill))
  const [sp9b] = shapesOf(d9b)
  const pr9b = readShapeProps(sp9b, {})
  assert(pr9b.fill && pr9b.fill.kind==='solid' && pr9b.fill.color==='#112233', `9b sysClr fill lastClr got ${JSON.stringify(pr9b.fill)}`)
  const sysRun = `<p:sp><p:nvSpPr><p:cNvPr id="2" name="SyR"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="1000" cy="1000"/></a:xfrm></p:spPr><p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:rPr><a:solidFill><a:sysClr val="window" lastClr="445566"/></a:solidFill></a:rPr><a:t>hi</a:t></a:r></a:p></p:txBody></p:sp>`
  const d9b2 = loadSlideDom(slideXml(sysRun))
  const [sp9b2] = shapesOf(d9b2)
  const t9b = readShapeText(sp9b2, {})
  assert(t9b.paras[0].runs[0].color==='#445566', `9b2 sysClr run lastClr got ${t9b.paras[0].runs[0].color}`)
  // sysClr without lastClr => no crash, no color
  const sysNoLast = `<p:sp><p:nvSpPr><p:cNvPr id="2" name="SyN"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="1000" cy="1000"/></a:xfrm><a:solidFill><a:sysClr val="windowText"/></a:solidFill></p:spPr><p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>x</a:t></a:r></a:p></p:txBody></p:sp>`
  const d9bn = loadSlideDom(slideXml(sysNoLast))
  const [sp9bn] = shapesOf(d9bn)
  const pr9bn = readShapeProps(sp9bn, {})
  assert(!pr9bn.fill || !pr9bn.fill.color, `9b3 sysClr no lastClr no color got ${JSON.stringify(pr9bn.fill)}`)

  // 9c clrMap remaps role bg1->lt1; schemeClr bg1 resolves via lt1 slot
  const masterXml = `<?xml version="1.0"?><p:sldMaster xmlns:p="${P}" xmlns:a="${A}"><p:clrMap bg1="lt1" tx1="dk1" bg2="lt2" tx2="dk2" accent1="accent1" accent2="accent2" accent3="accent3" accent4="accent4" accent5="accent5" accent6="accent6" hlink="hlink" folHlink="folHlink"/></p:sldMaster>`
  const cm = buildClrMap(masterXml)
  assert(cm && cm.get('bg1')==='lt1', `9c clrMap bg1->lt1 got ${cm && cm.get('bg1')}`)
  // resolve bg1 via theme where lt1 is mapped
  const theme = new Map([['lt1','AABBCC'],['dk1','112233']])
  const dummyEl = loadSlideDom(`<a:schemeClr xmlns:a="${A}" val="bg1"/>`).documentElement
  const res = resolveSchemeClr('bg1', dummyEl, { theme, clrMap: cm })
  assert(res.color==='#AABBCC' && res.raw==='bg1', `9c2 bg1 via clrMap lt1 got ${JSON.stringify(res)}`)
  // verbatim slot when no map
  const resNoMap = resolveSchemeClr('accent1', dummyEl, { theme: new Map([['accent1','FFEEDD']]) })
  assert(resNoMap.color==='#FFEEDD', `9c3 verbatim slot got ${JSON.stringify(resNoMap)}`)
  assert(typeof resolveSchemeClr==='function' && typeof buildClrMap==='function', '9c4 exported')

  // 9d schemeClr val="accent1" resolved to hex with scheme retained (fill + run + line)
  const schFill = `<p:sp><p:nvSpPr><p:cNvPr id="2" name="Sc"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="1000" cy="1000"/></a:xfrm><a:solidFill><a:schemeClr val="accent1"/></a:solidFill></p:spPr><p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>x</a:t></a:r></a:p></p:txBody></p:sp>`
  const d9d = loadSlideDom(slideXml(schFill))
  const [sp9d] = shapesOf(d9d)
  const pr9d = readShapeProps(sp9d, { theme: new Map([['accent1','CC3300']]) })
  assert(pr9d.fill && pr9d.fill.kind==='solid' && pr9d.fill.color==='#CC3300' && pr9d.fill.scheme==='accent1', `9d scheme fill retained got ${JSON.stringify(pr9d.fill)}`)
  const schRun = `<p:sp><p:nvSpPr><p:cNvPr id="2" name="ScR"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="1000" cy="1000"/></a:xfrm></p:spPr><p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:rPr><a:solidFill><a:schemeClr val="accent1"/></a:solidFill></a:rPr><a:t>hi</a:t></a:r></a:p></p:txBody></p:sp>`
  const d9d2 = loadSlideDom(slideXml(schRun))
  const [sp9d2] = shapesOf(d9d2)
  const t9d = readShapeText(sp9d2, { theme: new Map([['accent1','CC3300']]) })
  assert(t9d.paras[0].runs[0].color==='#CC3300' && t9d.paras[0].runs[0].colorScheme==='accent1', `9d2 scheme run retained got ${t9d.paras[0].runs[0].color}/${t9d.paras[0].runs[0].colorScheme}`)
  assert(t9d.color==='#CC3300' && t9d.colorScheme==='accent1', `9d3 agg colorScheme got ${t9d.color}/${t9d.colorScheme}`)
  // line scheme retained
  const schLn = `<p:sp><p:nvSpPr><p:cNvPr id="2" name="Ln"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="1000" cy="1000"/></a:xfrm><a:ln w="12700"><a:solidFill><a:schemeClr val="accent2"/></a:solidFill></a:ln></p:spPr><p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>x</a:t></a:r></a:p></p:txBody></p:sp>`
  const d9d3 = loadSlideDom(slideXml(schLn))
  const [sp9d3] = shapesOf(d9d3)
  const pr9d3 = readShapeProps(sp9d3, { theme: new Map([['accent2','00CC99']]) })
  assert(pr9d3.line && pr9d3.line.color==='#00CC99' && pr9d3.line.scheme==='accent2', `9d4 scheme line retained got ${JSON.stringify(pr9d3.line)}`)

  // 9e degradation: no master/no theme -> no crash, colour left as-is (scheme unresolved, srgb/sys unchanged)
  assert(buildClrMap(null)===undefined && buildClrMap('')===undefined && buildClrMap('<p:sldMaster xmlns:p="'+P+'"/>')===undefined, '9e clrMap degradation')
  const noCtxFill = `<p:sp><p:nvSpPr><p:cNvPr id="2" name="Deg"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="1000" cy="1000"/></a:xfrm><a:solidFill><a:schemeClr val="accent1"/></a:solidFill></p:spPr><p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>x</a:t></a:r></a:p></p:txBody></p:sp>`
  const d9e = loadSlideDom(slideXml(noCtxFill))
  const [sp9e] = shapesOf(d9e)
  const pr9e = readShapeProps(sp9e, {})
  assert(!pr9e.fill || !pr9e.fill.color, `9e no theme no color got ${JSON.stringify(pr9e.fill)}`)
  const t9e = readShapeText(sp9e, {})
  assert(t9e.paras[0].runs[0].color===undefined, `9e2 no theme run no color`)
  // srgb still works even without theme
  const srgbNoTheme = `<p:sp><p:nvSpPr><p:cNvPr id="2" name="Deg2"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="1000" cy="1000"/></a:xfrm><a:solidFill><a:srgbClr val="ABCDEF"/></a:solidFill></p:spPr><p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>x</a:t></a:r></a:p></p:txBody></p:sp>`
  const d9e2 = loadSlideDom(slideXml(srgbNoTheme))
  const [sp9e2] = shapesOf(d9e2)
  const pr9e2 = readShapeProps(sp9e2, {})
  assert(pr9e2.fill && pr9e2.fill.color==='#ABCDEF', `9e3 srgb without theme still works got ${JSON.stringify(pr9e2.fill)}`)
}

// 10. declared typefaces: a:latin / a:ea / a:cs on run / para defRPr / shape defRPr (+ theme refs kept raw)
{
  // shape defRPr (block level) carries a theme ref; para defRPr carries a literal.
  const shape = `
  <p:sp><p:nvSpPr><p:cNvPr id="2" name="F"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="1000" cy="1000"/></a:xfrm></p:spPr>
  <p:txBody><a:bodyPr/><a:lstStyle><a:defPPr><a:defRPr sz="1200"><a:latin typeface="+mn-lt"/><a:ea typeface="+mn-ea"/></a:defRPr></a:defPPr></a:lstStyle>
    <a:p><a:r><a:rPr><a:latin typeface="微软雅黑"/><a:ea typeface="SimSun"/><a:cs typeface="Arial"/></a:rPr><a:t>RunExplicit</a:t></a:r></a:p>
    <a:p><a:pPr><a:defRPr><a:latin typeface="Georgia"/></a:defRPr></a:pPr><a:r><a:rPr/><a:t>ParaDefault</a:t></a:r></a:p>
    <a:p><a:r><a:rPr/><a:t>ShapeDefault</a:t></a:r></a:p>
  </p:txBody></p:sp>`
  const doc = loadSlideDom(slideXml(shape))
  const [sp] = shapesOf(doc)
  const t = readShapeText(sp, {})
  // 10a run-level explicit wins over para/shape defaults; ea & cs independent of latin
  const r0 = t.paras[0].runs[0]
  assert(r0.latin === '微软雅黑', `10a run latin 微软雅黑 got ${r0.latin}`)
  assert(r0.ea === 'SimSun' && r0.cs === 'Arial', `10b run ea/cs independent got ${r0.ea}/${r0.cs}`)
  // 10c paragraph defRPr fallback
  assert(t.paras[1].runs[0].latin === 'Georgia', `10c para defRPr latin Georgia got ${t.paras[1].runs[0].latin}`)
  // 10d shape defRPr fallback — theme ref preserved verbatim (NOT resolved here)
  assert(t.paras[2].runs[0].latin === '+mn-lt', `10d shape defRPr theme ref kept raw got ${t.paras[2].runs[0].latin}`)
  assert(t.paras[2].runs[0].ea === '+mn-ea', `10d2 shape defRPr ea theme ref kept raw got ${t.paras[2].runs[0].ea}`)
  // 10e shape-level def* exposed on ShapeText for the block-level model field
  assert(t.defLatin === '+mn-lt' && t.defEa === '+mn-ea', `10e ShapeText def* got ${t.defLatin}/${t.defEa}`)
  assert(t.defCs === undefined, `10f absent defCs undefined got ${t.defCs}`)
  // 10g regression: no typeface anywhere -> undefined (no guessed family)
  const noFace = `<p:sp><p:nvSpPr><p:cNvPr id="2" name="N"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="1000" cy="1000"/></a:xfrm></p:spPr><p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:rPr/><a:t>plain</a:t></a:r></a:p></p:txBody></p:sp>`
  const [spN] = shapesOf(loadSlideDom(slideXml(noFace)))
  const tN = readShapeText(spN, {})
  assert(tN.paras[0].runs[0].latin === undefined && tN.paras[0].runs[0].ea === undefined && tN.paras[0].runs[0].cs === undefined, `10g no typeface undefined got ${tN.paras[0].runs[0].latin}/${tN.paras[0].runs[0].ea}/${tN.paras[0].runs[0].cs}`)
  assert(tN.defLatin === undefined, `10h no shape defLatin undefined got ${tN.defLatin}`)
}

console.log('deckXml.selfcheck: all passed')
