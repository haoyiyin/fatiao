/**
 * Run: node apps/desktop/src/main/artifact/deckInherit.selfcheck.mjs
 */
import { createRequire } from 'module'
const require = createRequire(import.meta.url)
const { createJiti } = require('jiti')
import { dirname } from 'path'
import { fileURLToPath } from 'url'

const here = dirname(fileURLToPath(import.meta.url))
const jiti = createJiti(here)
const m = await jiti.import('./deckInherit.ts')
const { buildThemeColors, buildThemeFonts, readLayoutText, resolvePlaceholderBox } = m
const m2 = await jiti.import('./deckXml.ts')
const { loadSlideDom } = m2

function assert(cond, label) {
  if (!cond) { console.error('FAIL:', label); process.exit(1) }
  console.log('PASS:', label)
}
function approx(a, b, eps = 0.01) { return Math.abs(a - b) <= eps }

const P = 'http://schemas.openxmlformats.org/presentationml/2006/main'
const A = 'http://schemas.openxmlformats.org/drawingml/2006/main'
const EMU_W = 12192000, EMU_H = 6858000
function ctx16() { return { slideWEmu: EMU_W, slideHEmu: EMU_H } }

// helper: wrap inner sp fragments as layout/master xml doc
function wrapLayout(inner) {
  return `<?xml version="1.0"?><p:sldLayout xmlns:p="${P}" xmlns:a="${A}"><p:cSld><p:spTree>${inner}</p:spTree></p:cSld></p:sldLayout>`
}
function spWithText(name, phType, text, offExt) {
  const ph = phType === null ? `<p:ph/>` : phType === undefined ? '' : `<p:ph type="${phType}"/>`
  const hasPh = phType !== undefined
  const nvPrInner = hasPh ? `<p:nvPr>${ph}</p:nvPr>` : `<p:nvPr/>`
  const xfrm = offExt ? `<a:xfrm>${offExt}</a:xfrm>` : ''
  const txBody = `<p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:rPr/><a:t>${text}</a:t></a:r></a:p></p:txBody>`
  return `<p:sp><p:nvSpPr><p:cNvPr id="2" name="${name}"/><p:cNvSpPr/>${nvPrInner}</p:nvSpPr><p:spPr>${xfrm}</p:spPr>${txBody}</p:sp>`
}
function spGeom(name, phType, offExt) {
  const ph = phType === null ? `<p:ph/>` : `<p:ph type="${phType}"/>`
  const xfrm = offExt ? `<a:xfrm>${offExt}</a:xfrm>` : ''
  return `<p:sp><p:nvSpPr><p:cNvPr id="2" name="${name}"/><p:cNvSpPr/><p:nvPr>${ph}</p:nvPr></p:nvSpPr><p:spPr>${xfrm}</p:spPr><p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>x</a:t></a:r></a:p></p:txBody></p:sp>`
}
function slideSp(name, phType, withGeom) {
  const ph = phType === null ? `<p:ph/>` : `<p:ph type="${phType}"/>`
  const xfrm = withGeom ? `<a:xfrm><a:off x="0" y="0"/><a:ext cx="1000" cy="1000"/></a:xfrm>` : ``
  return `<p:sp><p:nvSpPr><p:cNvPr id="2" name="${name}"/><p:cNvSpPr/><p:nvPr>${ph}</p:nvPr></p:nvSpPr><p:spPr>${xfrm}</p:spPr><p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>hi</a:t></a:r></a:p></p:txBody></p:sp>`
}
function slideDoc(innerSp) {
  return `<?xml version="1.0"?><p:sld xmlns:p="${P}" xmlns:a="${A}"><p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/></a:xfrm></p:grpSpPr>${innerSp}</p:spTree></p:cSld></p:sld>`
}

// 1. buildThemeColors srgbClr + sysClr lastClr + malformed omitted + no throw
{
  const theme = `<?xml version="1.0"?><a:theme xmlns:a="${A}"><a:themeElements><a:clrScheme name="Office">
    <a:dk1><a:sysClr val="windowText" lastClr="000000"/></a:dk1>
    <a:lt1><a:sysClr val="window" lastClr="ffffff"/></a:lt1>
    <a:dk2><a:srgbClr val="1F497D"/></a:dk2>
    <a:lt2><a:srgbClr val="EEECE1"/></a:lt2>
    <a:accent1><a:srgbClr val="4f81bd"/></a:accent1>
    <a:accent2><a:srgbClr val="C0504D"/></a:accent2>
    <a:accent3><a:srgbClr val="9BBB59"/></a:accent3>
    <a:hlink><a:srgbClr val="0000FF"/></a:hlink>
    <a:folHlink><a:srgbClr val="800080"/></a:folHlink>
    <a:accent5><a:srgbClr/></a:accent5>
  </a:clrScheme></a:themeElements></a:theme>`
  const map = buildThemeColors(theme)
  assert(map.get('accent1') === '#4F81BD', `1a accent1 #4F81BD got ${map.get('accent1')}`)
  assert(map.get('accent2') === '#C0504D', `1b accent2 got ${map.get('accent2')}`)
  assert(map.get('dk1') === '#000000', `1c dk1 sysClr got ${map.get('dk1')}`)
  assert(map.get('lt1') === '#FFFFFF', `1d lt1 sysClr got ${map.get('lt1')}`)
  assert(map.get('dk2') === '#1F497D', `1e dk2 got ${map.get('dk2')}`)
  assert(map.get('hlink') === '#0000FF', `1f hlink got ${map.get('hlink')}`)
  assert(!map.has('accent5'), `1g malformed accent5 omitted got ${map.get('accent5')}`)
  assert(map.size === 9, `1h size 9 (10 entries minus malformed) got ${map.size}`)
  assert(buildThemeColors('not xml at all').size === 0, '1i bad xml empty no throw')
  assert(buildThemeColors('').size === 0, '1j empty empty no throw')
}

// 2. buildThemeFonts
{
  const theme = `<?xml version="1.0"?><a:theme xmlns:a="${A}"><a:themeElements><a:fontScheme name="Office"><a:majorFont><a:latin typeface="Calibri Light"/></a:majorFont><a:minorFont><a:latin typeface="Calibri"/></a:minorFont></a:fontScheme></a:themeElements></a:theme>`
  const f = buildThemeFonts(theme)
  assert(f.major === 'Calibri Light', `2a major got ${f.major}`)
  assert(f.minor === 'Calibri', `2b minor got ${f.minor}`)
  const theme2 = `<?xml version="1.0"?><a:theme xmlns:a="${A}"><a:themeElements><a:clrScheme name="x"><a:dk1><a:srgbClr val="000000"/></a:dk1></a:clrScheme></a:themeElements></a:theme>`
  const f2 = buildThemeFonts(theme2)
  assert(f2.major === undefined && f2.minor === undefined, `2c undefined when absent got ${f2.major}/${f2.minor}`)
  assert(buildThemeFonts('bad xml').major === undefined, '2d bad xml undefined no throw')
  // ea / cs slots (theme font scheme's east-asian & complex-script faces) are carried so a run's
  // `+mn-ea` / `+mj-cs` reference can resolve; empty typefaces stay absent.
  const themeFull = `<?xml version="1.0"?><a:theme xmlns:a="${A}"><a:themeElements><a:fontScheme name="Office"><a:majorFont><a:latin typeface="Calibri Light"/><a:ea typeface=""/><a:cs typeface=""/></a:majorFont><a:minorFont><a:latin typeface="Calibri"/><a:ea typeface="宋体"/><a:cs typeface="Arial"/></a:minorFont></a:fontScheme></a:themeElements></a:theme>`
  const ff = buildThemeFonts(themeFull)
  assert(ff.major === 'Calibri Light' && ff.minor === 'Calibri', `2e latin slots got ${ff.major}/${ff.minor}`)
  assert(ff.minorEa === '宋体' && ff.minorCs === 'Arial', `2f minor ea/cs slots got ${ff.minorEa}/${ff.minorCs}`)
  assert(ff.majorEa === undefined && ff.majorCs === undefined, `2g empty typeface stays absent got ${ff.majorEa}/${ff.majorCs}`)
}

// 3. readLayoutText — title present, absent-type defaults to body, unknown type -> null
{
  const layout = wrapLayout(spWithText('Title', 'title', 'Hello Title', null))
  const r = readLayoutText(layout, null, 'title')
  assert(r !== null && r.lines[0] === 'Hello Title', `3a title got ${r?.lines[0]}`)
  assert(r.paras[0].runs[0].text === 'Hello Title', `3b paras got ${r?.paras[0].runs[0].text}`)
  // absent type matches body
  const layout2 = wrapLayout(spWithText('BodyDefault', null, 'Body Text', null))
  const r2 = readLayoutText(layout2, null, 'body')
  assert(r2 !== null && r2.lines[0] === 'Body Text', `3c absent-type matches body got ${r2?.lines[0]}`)
  // request for type that exists nowhere -> null
  const r3 = readLayoutText(layout, null, 'dt')
  assert(r3 === null, `3d dt not found null got ${r3}`)
  assert(readLayoutText('', null, 'title') === null, '3e empty layout null')
  assert(readLayoutText(layout, null, null) === null, '3f null placeholderType null')
}

// 4. master fallback: layout has no title, master does
{
  const layout = wrapLayout(spWithText('BodyOnly', 'body', 'Body Only', null))
  const master = wrapLayout(spWithText('MasterTitle', 'title', 'Master Title', null))
  const r = readLayoutText(layout, master, 'title')
  assert(r !== null && r.lines[0] === 'Master Title', `4a master fallback got ${r?.lines[0]}`)
  // layout wins over master when both have it
  const layout2 = wrapLayout(spWithText('LayoutTitle', 'title', 'Layout Title', null))
  const r2 = readLayoutText(layout2, master, 'title')
  assert(r2.lines[0] === 'Layout Title', `4b layout wins got ${r2.lines[0]}`)
}

// 5. resolvePlaceholderBox — layout then master, null when neither
{
  // layout placeholder with concrete geometry: x 1524000=12.5%, y 685800=10%, cx 6096000=50%, cy 1714500=25%
  const offExt = `<a:off x="1524000" y="685800"/><a:ext cx="6096000" cy="1714500"/>`
  const layout = wrapLayout(spGeom('BodyLayout', 'body', offExt))
  const doc = loadSlideDom(slideDoc(slideSp('BodySlide', 'body', false)))
  const { shapesOf } = await jiti.import('./deckXml.ts')
  const sps = shapesOf(doc)
  const slideBody = sps[0]
  const box = resolvePlaceholderBox(slideBody, layout, null, ctx16())
  assert(box !== null, '5a box not null')
  // 1524000/12192000*100=12.5, 685800/6858000*100=10, 6096000/12192000*100=50, 1714500/6858000*100=25
  assert(approx(box.x, 12.5) && approx(box.y, 10) && approx(box.w, 50) && approx(box.h, 25), `5b percents 12.5/10/50/25 got ${box.x.toFixed(2)}/${box.y.toFixed(2)}/${box.w.toFixed(2)}/${box.h.toFixed(2)}`)
  // when neither has it -> null
  const emptyLayout = wrapLayout(spGeom('TitleOnly', 'title', offExt))
  const box2 = resolvePlaceholderBox(slideBody, emptyLayout, null, ctx16())
  assert(box2 === null, `5c neither has body null got ${box2}`)
  // when slide already has geometry -> null (do not override)
  const doc2 = loadSlideDom(slideDoc(slideSp('BodySlide', 'body', true)))
  const sps2 = shapesOf(doc2)
  const box3 = resolvePlaceholderBox(sps2[0], layout, null, ctx16())
  assert(box3 === null, '5d slide already has geom null')
  // master fallback
  const master = wrapLayout(spGeom('BodyMaster', 'body', offExt))
  const box4 = resolvePlaceholderBox(slideBody, emptyLayout, master, ctx16())
  assert(box4 !== null && approx(box4.x, 12.5), `5e master fallback got ${box4?.x}`)
}

// 6. namespace-prefix robustness (alternate prefix bound to same URI)
{
  const XA = A, XP = P
  const themeAlt = `<?xml version="1.0"?><x:theme xmlns:x="${XA}"><x:themeElements><x:clrScheme name="Office"><x:accent1><x:srgbClr val="112233"/></x:accent1><x:dk1><x:sysClr val="windowText" lastClr="aabbcc"/></x:dk1><x:bad><x:srgbClr/></x:bad></x:clrScheme><x:fontScheme name="Office"><x:majorFont><x:latin typeface="AltMajor"/></x:majorFont></x:fontScheme></x:themeElements></x:theme>`
  const map = buildThemeColors(themeAlt)
  assert(map.get('accent1') === '#112233', `6a alt prefix accent1 got ${map.get('accent1')}`)
  assert(map.get('dk1') === '#AABBCC', `6b alt prefix dk1 got ${map.get('dk1')}`)
  assert(!map.has('bad'), '6c alt prefix malformed omitted')
  const f = buildThemeFonts(themeAlt)
  assert(f.major === 'AltMajor', `6d alt prefix major got ${f.major}`)
  const layoutAlt = `<?xml version="1.0"?><y:sldLayout xmlns:y="${XP}" xmlns:z="${XA}"><y:cSld><y:spTree><y:sp><y:nvSpPr><y:cNvPr id="2" name="T"/><y:cNvSpPr/><y:nvPr><y:ph type="title"/></y:nvPr></y:nvSpPr><y:spPr/><y:txBody><z:bodyPr/><z:lstStyle/><z:p><z:r><z:t>AltTitle</z:t></z:r></z:p></y:txBody></y:sp></y:spTree></y:cSld></y:sldLayout>`
  const r = readLayoutText(layoutAlt, null, 'title')
  assert(r !== null && r.lines[0] === 'AltTitle', `6e alt prefix layout title got ${r?.lines[0]}`)
  // geometry alt prefix
  const layoutGeomAlt = `<?xml version="1.0"?><y:sldLayout xmlns:y="${XP}" xmlns:z="${XA}"><y:cSld><y:spTree><y:sp><y:nvSpPr><y:cNvPr id="2" name="B"/><y:cNvSpPr/><y:nvPr><y:ph type="body"/></y:nvPr></y:nvSpPr><y:spPr><z:xfrm><z:off x="1524000" y="685800"/><z:ext cx="6096000" cy="1714500"/></z:xfrm></y:spPr><y:txBody><z:bodyPr/><z:lstStyle/><z:p><z:r><z:t>x</z:t></z:r></z:p></y:txBody></y:sp></y:spTree></y:cSld></y:sldLayout>`
  const slideAlt = `<?xml version="1.0"?><y:sld xmlns:y="${XP}" xmlns:z="${XA}"><y:cSld><y:spTree><y:nvGrpSpPr><y:cNvPr id="1" name=""/><y:cNvGrpSpPr/><y:nvPr/></y:nvGrpSpPr><y:grpSpPr><z:xfrm><z:off x="0" y="0"/><z:ext cx="0" cy="0"/></z:xfrm></y:grpSpPr><y:sp><y:nvSpPr><y:cNvPr id="2" name="S"/><y:cNvSpPr/><y:nvPr><y:ph type="body"/></y:nvPr></y:nvSpPr><y:spPr/><y:txBody><z:bodyPr/><z:lstStyle/><z:p><z:r><z:t>hi</z:t></z:r></z:p></y:txBody></y:sp></y:spTree></y:cSld></y:sld>`
  const sdoc = loadSlideDom(slideAlt)
  const { shapesOf: shapesOf2 } = await jiti.import('./deckXml.ts')
  const [ssp] = shapesOf2(sdoc)
  const box = resolvePlaceholderBox(ssp, layoutGeomAlt, null, ctx16())
  assert(box !== null && approx(box.x, 12.5) && approx(box.y, 10), `6f alt prefix box 12.5/10 got ${box?.x}/${box?.y}`)
}

// 7. idx-aware placeholder inheritance (type+idx, absent idx ≡ 0, order independence, typeless, missing idx)
{
  const geomA = `<a:off x="1524000" y="685800"/><a:ext cx="6096000" cy="1714500"/>`
  const geomB = `<a:off x="6096000" y="1371600"/><a:ext cx="3048000" cy="3429000"/>`
  function spBodyText(idx, text, offExt) {
    const ph = `<p:ph type="body" idx="${idx}"/>`
    const xfrm = offExt ? `<a:xfrm>${offExt}</a:xfrm>` : ''
    return `<p:sp><p:nvSpPr><p:cNvPr id="2" name="B${idx}"/><p:cNvSpPr/><p:nvPr>${ph}</p:nvPr></p:nvSpPr><p:spPr>${xfrm}</p:spPr><p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:rPr/><a:t>${text}</a:t></a:r></a:p></p:txBody></p:sp>`
  }
  function spBodyGeom(idx, offExt) { return spBodyText(idx, 'x', offExt) }
  function slideBodySp(idx, withGeom) {
    const ph = idx === null ? `<p:ph type="body"/>` : idx === -1 ? `<p:ph/>` : `<p:ph type="body" idx="${idx}"/>`
    const xfrm = withGeom ? `<a:xfrm><a:off x="0" y="0"/><a:ext cx="1000" cy="1000"/></a:xfrm>` : ''
    return `<p:sp><p:nvSpPr><p:cNvPr id="2" name="S${idx}"/><p:cNvSpPr/><p:nvPr>${ph}</p:nvPr></p:nvSpPr><p:spPr>${xfrm}</p:spPr><p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>hi</a:t></a:r></a:p></p:txBody></p:sp>`
  }
  // layout with two body placeholders idx 0 (A) and idx 1 (B), document order 0 then 1
  const layoutAB = wrapLayout(spBodyText(0, 'Body A', geomA) + spBodyText(1, 'Body B', geomB))
  // 7a/b: readLayoutText distinguishes idx 0 vs 1 by text
  {
    const r0 = readLayoutText(layoutAB, null, 'body', 0)
    assert(r0 !== null && r0.lines[0] === 'Body A', `7a read idx0 -> Body A got ${r0?.lines[0]}`)
    const r1 = readLayoutText(layoutAB, null, 'body', 1)
    assert(r1 !== null && r1.lines[0] === 'Body B', `7b read idx1 -> Body B got ${r1?.lines[0]}`)
  }
  // 7c/d: resolvePlaceholderBox distinguishes idx 0 vs 1 by geometry percents
  {
    const doc0 = loadSlideDom(slideDoc(slideBodySp(0, false)))
    const doc1 = loadSlideDom(slideDoc(slideBodySp(1, false)))
    const { shapesOf: sOf } = await jiti.import('./deckXml.ts')
    const [sp0] = sOf(doc0)
    const [sp1] = sOf(doc1)
    const box0 = resolvePlaceholderBox(sp0, layoutAB, null, ctx16())
    const box1 = resolvePlaceholderBox(sp1, layoutAB, null, ctx16())
    assert(box0 !== null && approx(box0.x, 12.5) && approx(box0.y, 10) && approx(box0.w, 50) && approx(box0.h, 25), `7c geom idx0 -> 12.5/10/50/25 got ${box0 ? `${box0.x.toFixed(2)}/${box0.y.toFixed(2)}/${box0.w.toFixed(2)}/${box0.h.toFixed(2)}` : box0}`)
    assert(box1 !== null && approx(box1.x, 50) && approx(box1.y, 20) && approx(box1.w, 25) && approx(box1.h, 50), `7d geom idx1 -> 50/20/25/50 got ${box1 ? `${box1.x.toFixed(2)}/${box1.y.toFixed(2)}/${box1.w.toFixed(2)}/${box1.h.toFixed(2)}` : box1}`)
  }
  // order independence: layout has idx1 before idx0 — result must still follow idx, not document order
  const layoutBA = wrapLayout(spBodyText(1, 'Body B', geomB) + spBodyText(0, 'Body A', geomA))
  {
    const r0 = readLayoutText(layoutBA, null, 'body', 0)
    assert(r0 !== null && r0.lines[0] === 'Body A', `7e reversed read idx0 -> Body A got ${r0?.lines[0]}`)
    const r1 = readLayoutText(layoutBA, null, 'body', 1)
    assert(r1 !== null && r1.lines[0] === 'Body B', `7f reversed read idx1 -> Body B got ${r1?.lines[0]}`)
  }
  {
    const doc0 = loadSlideDom(slideDoc(slideBodySp(0, false)))
    const doc1 = loadSlideDom(slideDoc(slideBodySp(1, false)))
    const { shapesOf: sOf2 } = await jiti.import('./deckXml.ts')
    const [sp0] = sOf2(doc0)
    const [sp1] = sOf2(doc1)
    const box0 = resolvePlaceholderBox(sp0, layoutBA, null, ctx16())
    const box1 = resolvePlaceholderBox(sp1, layoutBA, null, ctx16())
    assert(box0 !== null && approx(box0.x, 12.5) && approx(box0.y, 10), `7g reversed geom idx0 -> 12.5/10 got ${box0 ? `${box0.x}/${box0.y}` : box0}`)
    assert(box1 !== null && approx(box1.x, 50) && approx(box1.y, 20) && approx(box1.w, 25) && approx(box1.h, 50), `7h reversed geom idx1 -> 50/20/25/50 got ${box1 ? `${box1.x.toFixed(2)}/${box1.y.toFixed(2)}/${box1.w.toFixed(2)}/${box1.h.toFixed(2)}` : box1}`)
  }
  // typeless <p:ph> behaves as idx 0
  {
    const layoutTypeless = wrapLayout(`<p:sp><p:nvSpPr><p:cNvPr id="2" name="Typeless"/><p:cNvSpPr/><p:nvPr><p:ph/></p:nvPr></p:nvSpPr><p:spPr><a:xfrm>${geomA}</a:xfrm></p:spPr><p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:rPr/><a:t>Typeless Body</a:t></a:r></a:p></p:txBody></p:sp>`)
    const r = readLayoutText(layoutTypeless, null, 'body', 0)
    assert(r !== null && r.lines[0] === 'Typeless Body', `7i typeless layout as idx0 got ${r?.lines[0]}`)
    // also null idx (no explicit idx) should match typeless as body
    const r2 = readLayoutText(layoutTypeless, null, 'body', null)
    assert(r2 !== null && r2.lines[0] === 'Typeless Body', `7j typeless layout via null idx got ${r2?.lines[0]}`)
    // slide typeless resolves to layout idx0 geometry (not idx1)
    const layoutOnly0 = wrapLayout(spBodyText(0, 'Body A', geomA) + spBodyText(1, 'Body B', geomB))
    const docTypeless = loadSlideDom(slideDoc(slideBodySp(-1, false)))
    const { shapesOf: sOf3 } = await jiti.import('./deckXml.ts')
    const [spT] = sOf3(docTypeless)
    const boxT = resolvePlaceholderBox(spT, layoutOnly0, null, ctx16())
    assert(boxT !== null && approx(boxT.x, 12.5) && approx(boxT.y, 10), `7k slide typeless -> idx0 geom 12.5/10 got ${boxT ? `${boxT.x}/${boxT.y}` : boxT}`)
    // slide with missing idx attribute (typeless) also via body type null idx on layout text side
    const docTypeless2 = loadSlideDom(slideDoc(slideBodySp(null, false)))
    const [spT2] = sOf3(docTypeless2)
    const boxT2 = resolvePlaceholderBox(spT2, layoutTypeless, null, ctx16())
    assert(boxT2 !== null && approx(boxT2.x, 12.5), `7l typeless slide vs typeless layout got ${boxT2?.x}`)
  }
  // idx matching nothing -> null (no silent fallback to other idx)
  {
    const r = readLayoutText(layoutAB, null, 'body', 99)
    assert(r === null, `7m missing idx read null got ${r?.lines[0] ?? r}`)
    const doc99 = loadSlideDom(slideDoc(slideBodySp(99, false)))
    const { shapesOf: sOf4 } = await jiti.import('./deckXml.ts')
    const [sp99] = sOf4(doc99)
    const box99 = resolvePlaceholderBox(sp99, layoutAB, null, ctx16())
    assert(box99 === null, `7n missing idx geom null got ${box99}`)
    // also missing idx should not fallback to master idx0 when master has different idx
    const masterOnly = wrapLayout(spBodyText(0, 'Master A', geomA))
    const box99m = resolvePlaceholderBox(sp99, layoutAB, masterOnly, ctx16())
    assert(box99m === null, `7o missing idx no master fallback got ${box99m}`)
  }
}

console.log('deckInherit.selfcheck: all passed')
