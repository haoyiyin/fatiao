#!/usr/bin/env node
/**
 * pptxDecorationLayouts gate + mutation test (round8 · F2).
 *
 * Why this gate exists:
 * On macOS, Keynote/PowerPoint draw every *no-text autoshape* that lives in the slide layer on top of
 * the slide's text, ignoring document order and shape id. A deck that keeps its decoration shapes
 * (filled ellipses/cards with empty <a:t>) in the slide ends up with those shapes covering the text.
 * The only variant that survived real macOS testing is H1: move each slide's pure decoration shapes
 * into that slide's own dedicated layout (ppt/slideLayouts/slideLayoutN.xml, N == slide index), because
 * macOS honours the PowerPoint composition rule "layout layer renders below the slide layer".
 *
 * This gate pins the three structural invariants that make H1 true, and proves the gate is real by
 * mutating each invariant away and asserting the corresponding check flips to FAIL (a gate that can't
 * see a decoration moved back into the slide is a gate that isn't actually testing anything):
 *
 *   (1) no slide contains a no-text autoshape that is drawn BEFORE text it overlaps (macOS hoists it);
 *   (2) slide→layout is one-to-one (slideN → slideLayoutN), master sldLayoutIdLst count == package
 *       layout count, every layout rels points back at the master, content types cover every layout;
 *   (3) master still carries >=1 <p:ph> placeholder + a theme relationship, and every layout spTree is
 *       non-empty (the "can actually open" invariants from F1).
 *
 * Run: node apps/desktop/src/main/artifact/pptxDecorationLayouts.selfcheck.mjs
 */
import { dirname, join } from 'node:path'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
import { inflateRawSync } from 'node:zlib'

const here = dirname(fileURLToPath(import.meta.url)) // apps/desktop/src/main/artifact
const require = createRequire(import.meta.url)
const { createJiti } = require('jiti')
const jiti = createJiti(here)
const { deckToPptx } = await jiti.import('./pptxOoxml.ts')
const { default: JSZip } = await import('jszip')

let failures = 0
const report = []
function check(cond, label) {
  report.push(`${cond ? 'PASS' : 'FAIL'} ${label}`)
  if (cond) console.log('PASS', label)
  else {
    console.error('FAIL', label)
    failures += 1
  }
}
function log(line) {
  report.push(line)
  console.log(line)
}

// ── minimal ZIP central-directory reader (no deps) — same shape as pptxSkeleton.selfcheck.mjs ──
function readZip(buf) {
  const EOCD = 0x06054b50
  let eocd = -1
  for (let i = buf.length - 22; i >= 0 && i > buf.length - 66000; i--) {
    if (buf.readUInt32LE(i) === EOCD) {
      eocd = i
      break
    }
  }
  if (eocd < 0) throw new Error('no EOCD record — not a zip')
  const count = buf.readUInt16LE(eocd + 10)
  let off = buf.readUInt32LE(eocd + 16)
  const entries = []
  for (let n = 0; n < count; n++) {
    if (buf.readUInt32LE(off) !== 0x02014b50) throw new Error(`bad central directory header at ${off}`)
    const method = buf.readUInt16LE(off + 10)
    const compressedSize = buf.readUInt32LE(off + 20)
    const nameLen = buf.readUInt16LE(off + 28)
    const extraLen = buf.readUInt16LE(off + 30)
    const commentLen = buf.readUInt16LE(off + 32)
    const localOffset = buf.readUInt32LE(off + 42)
    const name = buf.toString('utf8', off + 46, off + 46 + nameLen)
    const localNameLen = buf.readUInt16LE(localOffset + 26)
    const localExtraLen = buf.readUInt16LE(localOffset + 28)
    entries.push({ name, method, compressedSize, dataOffset: localOffset + 30 + localNameLen + localExtraLen })
    off += 46 + nameLen + extraLen + commentLen
  }
  return entries
}
function part(buf, entries, name) {
  const e = entries.find((x) => x.name === name)
  if (!e) return null
  const raw = buf.subarray(e.dataOffset, e.dataOffset + e.compressedSize)
  return (e.method === 0 ? raw : inflateRawSync(raw)).toString('utf8')
}

// ── shape parsing ─────────────────────────────────────────────────────────────
// Only autoshapes (<p:sp>) matter for this gate: the macOS bug is specifically about no-text
// autoshapes. <p:pic>/<p:graphicFrame> (images/tables) are a different composition path and are out
// of scope (the reference H1 deck carries none of them in its slides).
function parseSpShapes(spTreeXml) {
  const shapes = []
  const re = /<p:sp\b[\s\S]*?<\/p:sp>/g
  let m
  while ((m = re.exec(spTreeXml))) {
    const el = m[0]
    const idM = /<p:cNvPr\b[^>]*\bid="(\d+)"/.exec(el)
    const nameM = /<p:cNvPr\b[^>]*\bname="([^"]*)"/.exec(el)
    let hasText = false
    const tRe = /<a:t(?:\s[^>]*)?>([^<]*)<\/a:t>/g
    let tm
    while ((tm = tRe.exec(el))) {
      if ((tm[1] ?? '').trim() !== '') {
        hasText = true
        break
      }
    }
    const offM = /<a:off\s+x="(-?\d+)"\s+y="(-?\d+)"\s*\/>/.exec(el)
    const extM = /<a:ext\s+cx="(\d+)"\s+cy="(\d+)"\s*\/>/.exec(el)
    shapes.push({
      id: idM ? idM[1] : '?',
      name: nameM ? nameM[1] : '?',
      hasText,
      x: offM ? Number(offM[1]) : 0,
      y: offM ? Number(offM[2]) : 0,
      cx: extM ? Number(extM[1]) : 0,
      cy: extM ? Number(extM[2]) : 0,
    })
  }
  return shapes
}
function overlaps(a, b) {
  return a.x < b.x + b.cx && a.x + a.cx > b.x && a.y < b.y + b.cy && a.y + a.cy > b.y
}
function numOf(entryName) {
  const m = /(\d+)\.xml$/.exec(entryName)
  return m ? Number(m[1]) : -1
}
function byNum(a, b) {
  return numOf(a) - numOf(b)
}

// ── the gate (pure over a pptx buffer) ───────────────────────────────────────
function checkPptxDecorationLayouts(buf) {
  const violations = []
  const entries = readZip(buf)
  const p = (name) => part(buf, entries, name)

  const slideNames = entries.map((e) => e.name).filter((n) => /^ppt\/slides\/slide\d+\.xml$/.test(n)).sort(byNum)
  const layoutNames = entries.map((e) => e.name).filter((n) => /^ppt\/slideLayouts\/slideLayout\d+\.xml$/.test(n)).sort(byNum)

  // ── assertion 2: slide→layout one-to-one ───────────────────────────────────
  if (layoutNames.length !== slideNames.length) {
    violations.push(`[assert2] layout count ${layoutNames.length} != slide count ${slideNames.length} (slide→layout must be one-to-one)`)
  }
  for (const sn of slideNames) {
    const num = numOf(sn)
    const rels = p(`ppt/slides/_rels/slide${num}.xml.rels`) ?? ''
    const okTarget = rels.includes(`slideLayout" Target="../slideLayouts/slideLayout${num}.xml"`)
    const layoutExists = entries.some((e) => e.name === `ppt/slideLayouts/slideLayout${num}.xml`)
    if (!okTarget) {
      violations.push(`[assert2] slide${num}.xml.rels does not point at its own slideLayout${num}.xml`)
    } else if (!layoutExists) {
      violations.push(`[assert2] slide${num}.xml.rels points at slideLayout${num}.xml but that layout part is missing`)
    }
  }
  const master = p('ppt/slideMasters/slideMaster1.xml') ?? ''
  const lstCount = (master.match(/<p:sldLayoutId\b/g) ?? []).length
  if (lstCount !== layoutNames.length) {
    violations.push(`[assert2] master sldLayoutIdLst has ${lstCount} entries but the package carries ${layoutNames.length} layout(s)`)
  }
  for (const ln of layoutNames) {
    const num = numOf(ln)
    const rels = p(`ppt/slideLayouts/_rels/slideLayout${num}.xml.rels`) ?? ''
    if (!rels.includes('slideMaster" Target="../slideMasters/slideMaster1.xml"')) {
      violations.push(`[assert2] slideLayout${num}.xml.rels does not point back at slideMaster1.xml`)
    }
  }
  const ct = p('[Content_Types].xml') ?? ''
  for (const ln of layoutNames) {
    if (!ct.includes(`PartName="/${ln}"`)) {
      violations.push(`[assert2] [Content_Types].xml does not declare /${ln}`)
    }
  }

  // ── assertion 3: "can actually open" invariants ────────────────────────────
  if ((master.match(/<p:ph\b/g) ?? []).length < 1) {
    violations.push('[assert3] slideMaster1.xml has no <p:ph> placeholder (open-ability regression)')
  }
  const masterRels = p('ppt/slideMasters/_rels/slideMaster1.xml.rels') ?? ''
  if (!/relationships\/theme" Target="\.\.\/theme\/theme1\.xml"/.test(masterRels)) {
    violations.push('[assert3] slideMaster1.xml.rels does not link the theme part (open-ability regression)')
  }
  for (const ln of layoutNames) {
    const xml = p(ln) ?? ''
    if ((xml.match(/<p:(?:sp|pic|graphicFrame)\b/g) ?? []).length < 1) {
      violations.push(`[assert3] ${ln} spTree is empty`)
    }
  }

  // ── assertion 1: no no-text autoshape before the text it overlaps ──────────
  for (const sn of slideNames) {
    const num = numOf(sn)
    const xml = p(sn) ?? ''
    const spTree = (xml.match(/<p:spTree>[\s\S]*?<\/p:spTree>/) ?? [''])[0]
    const shapes = parseSpShapes(spTree)
    for (let i = 0; i < shapes.length; i++) {
      const s = shapes[i]
      if (s.hasText) continue
      for (let j = i + 1; j < shapes.length; j++) {
        const t = shapes[j]
        if (!t.hasText) continue
        if (overlaps(s, t)) {
          violations.push(
            `[assert1] slide${num}: no-text shape "${s.name}" (id ${s.id}) overlaps text "${t.name}" (id ${t.id}) drawn after it — move it into slideLayout${num}.xml or reorder it after the text`,
          )
          break
        }
      }
    }
  }

  return violations
}

// ── synthetic known-good H1 fixture (2 slides / 2 layouts / 1 master) ────────
// Built inline so the gate has a self-contained positive baseline + mutation source that does not
// depend on the product writer (which F1/F4 are still changing) or on a file that only exists on one
// machine. The structure mirrors the reference H1-装饰移入版式.pptx: layouts are type="blank", carry
// only no-text decoration shapes, and slides carry only text.
const NS_A = 'http://schemas.openxmlformats.org/drawingml/2006/main'
const NS_R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
const NS_P = 'http://schemas.openxmlformats.org/presentationml/2006/main'
const NS_PKG = 'http://schemas.openxmlformats.org/package/2006/relationships'
const XML_HDR = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
const REL = (suffix) => `http://schemas.openxmlformats.org/officeDocument/2006/relationships/${suffix}`

function groupPreamble() {
  return `<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr>`
}
function spXml(id, name, x, y, cx, cy, prst, fillHex, text) {
  const tx =
    text == null
      ? `<p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:rPr lang="en-US"/><a:t xml:space="preserve"></a:t></a:r></a:p></p:txBody>`
      : `<p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:rPr lang="en-US"/><a:t xml:space="preserve">${text}</a:t></a:r></a:p></p:txBody>`
  const fill = fillHex ? `<a:solidFill><a:srgbClr val="${fillHex}"/></a:solidFill><a:ln><a:noFill/></a:ln>` : `<a:noFill/>`
  return `<p:sp><p:nvSpPr><p:cNvPr id="${id}" name="${name}"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr><a:xfrm><a:off x="${x}" y="${y}"/><a:ext cx="${cx}" cy="${cy}"/></a:xfrm><a:prstGeom prst="${prst}"><a:avLst/></a:prstGeom>${fill}</p:spPr>${tx}</p:sp>`
}
function phShape(id, name, phXml) {
  return `<p:sp><p:nvSpPr><p:cNvPr id="${id}" name="${name}"/><p:cNvSpPr><a:spLocks noGrp="1"/></p:cNvSpPr><p:nvPr>${phXml}</p:nvPr></p:nvSpPr><p:spPr/><p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:endParaRPr lang="en-US"/></a:p></p:txBody></p:sp>`
}
const CLR_MAP =
  'bg1="lt1" tx1="dk1" bg2="lt2" tx2="dk2" accent1="accent1" accent2="accent2" accent3="accent3" accent4="accent4" accent5="accent5" accent6="accent6" hlink="hlink" folHlink="folHlink"'

async function buildSyntheticH1() {
  const zip = new JSZip()
  const noFolders = { createFolders: false }
  const N = 2
  // slide1 text bbox == layout1 decoration bbox, so moving the decoration back overlaps the text
  const TEXT1 = { x: 731520, y: 1188720, cx: 5486400, cy: 1097280 }

  zip.file(
    '_rels/.rels',
    `${XML_HDR}<Relationships xmlns="${NS_PKG}"><Relationship Id="rId1" Type="${REL('officeDocument')}" Target="ppt/presentation.xml"/></Relationships>`,
    noFolders,
  )
  zip.file(
    '[Content_Types].xml',
    `${XML_HDR}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">` +
      `<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>` +
      `<Default Extension="xml" ContentType="application/xml"/>` +
      `<Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/>` +
      `<Override PartName="/ppt/slideMasters/slideMaster1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideMaster+xml"/>` +
      `<Override PartName="/ppt/slideLayouts/slideLayout1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideLayout+xml"/>` +
      `<Override PartName="/ppt/slideLayouts/slideLayout2.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideLayout+xml"/>` +
      `<Override PartName="/ppt/theme/theme1.xml" ContentType="application/vnd.openxmlformats-officedocument.theme+xml"/>` +
      `<Override PartName="/ppt/slides/slide1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>` +
      `<Override PartName="/ppt/slides/slide2.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>` +
      `</Types>`,
    noFolders,
  )
  zip.file(
    'ppt/presentation.xml',
    `${XML_HDR}<p:presentation xmlns:a="${NS_A}" xmlns:r="${NS_R}" xmlns:p="${NS_P}"><p:sldMasterIdLst><p:sldMasterId id="2147483648" r:id="rId1"/></p:sldMasterIdLst><p:sldIdLst><p:sldId id="256" r:id="rId2"/><p:sldId id="257" r:id="rId3"/></p:sldIdLst><p:sldSz cx="9144000" cy="5143500"/><p:notesSz cx="5143500" cy="9144000"/></p:presentation>`,
    noFolders,
  )
  zip.file(
    'ppt/_rels/presentation.xml.rels',
    `${XML_HDR}<Relationships xmlns="${NS_PKG}">` +
      `<Relationship Id="rId1" Type="${REL('slideMaster')}" Target="slideMasters/slideMaster1.xml"/>` +
      `<Relationship Id="rId2" Type="${REL('slide')}" Target="slides/slide1.xml"/>` +
      `<Relationship Id="rId3" Type="${REL('slide')}" Target="slides/slide2.xml"/>` +
      `<Relationship Id="rId4" Type="${REL('theme')}" Target="theme/theme1.xml"/>` +
      `</Relationships>`,
    noFolders,
  )

  // master: 1 placeholder + 2 layouts in sldLayoutIdLst + txStyles
  zip.file(
    'ppt/slideMasters/slideMaster1.xml',
    `${XML_HDR}<p:sldMaster xmlns:a="${NS_A}" xmlns:r="${NS_R}" xmlns:p="${NS_P}"><p:cSld><p:spTree>${groupPreamble()}${phShape(2, 'Title Placeholder 1', '<p:ph type="title"/>')}</p:spTree></p:cSld><p:clrMap ${CLR_MAP}/><p:sldLayoutIdLst><p:sldLayoutId id="2147483649" r:id="rId1"/><p:sldLayoutId id="2147483650" r:id="rId2"/></p:sldLayoutIdLst><p:txStyles><p:titleStyle/><p:bodyStyle/><p:otherStyle/></p:txStyles></p:sldMaster>`,
    noFolders,
  )
  zip.file(
    'ppt/slideMasters/_rels/slideMaster1.xml.rels',
    `${XML_HDR}<Relationships xmlns="${NS_PKG}">` +
      `<Relationship Id="rId1" Type="${REL('slideLayout')}" Target="../slideLayouts/slideLayout1.xml"/>` +
      `<Relationship Id="rId2" Type="${REL('slideLayout')}" Target="../slideLayouts/slideLayout2.xml"/>` +
      `<Relationship Id="rId3" Type="${REL('theme')}" Target="../theme/theme1.xml"/>` +
      `</Relationships>`,
    noFolders,
  )

  // layouts: blank, only no-text decoration shapes
  zip.file(
    'ppt/slideLayouts/slideLayout1.xml',
    `${XML_HDR}<p:sldLayout xmlns:a="${NS_A}" xmlns:r="${NS_R}" xmlns:p="${NS_P}" type="blank" preserve="1"><p:cSld name="Blank"><p:spTree>${groupPreamble()}${spXml(2, 'Decor 0', TEXT1.x, TEXT1.y, TEXT1.cx, TEXT1.cy, 'ellipse', '1A2744', null)}</p:spTree></p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sldLayout>`,
    noFolders,
  )
  zip.file(
    'ppt/slideLayouts/slideLayout2.xml',
    `${XML_HDR}<p:sldLayout xmlns:a="${NS_A}" xmlns:r="${NS_R}" xmlns:p="${NS_P}" type="blank" preserve="1"><p:cSld name="Blank"><p:spTree>${groupPreamble()}${spXml(2, 'Decor 0', 0, 0, 320040, 5143500, 'rect', '0F1729', null)}</p:spTree></p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sldLayout>`,
    noFolders,
  )
  for (let i = 1; i <= N; i++) {
    zip.file(
      `ppt/slideLayouts/_rels/slideLayout${i}.xml.rels`,
      `${XML_HDR}<Relationships xmlns="${NS_PKG}"><Relationship Id="rId1" Type="${REL('slideMaster')}" Target="../slideMasters/slideMaster1.xml"/></Relationships>`,
      noFolders,
    )
  }

  // slides: only text shapes
  zip.file(
    'ppt/slides/slide1.xml',
    `${XML_HDR}<p:sld xmlns:a="${NS_A}" xmlns:r="${NS_R}" xmlns:p="${NS_P}"><p:cSld><p:bg><p:bgPr><a:solidFill><a:srgbClr val="0F1729"/></a:solidFill></p:bgPr></p:bg><p:spTree>${groupPreamble()}${spXml(2, 'Title', TEXT1.x, TEXT1.y, TEXT1.cx, TEXT1.cy, 'rect', null, 'Hello')}</p:spTree></p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sld>`,
    noFolders,
  )
  zip.file(
    'ppt/slides/slide2.xml',
    `${XML_HDR}<p:sld xmlns:a="${NS_A}" xmlns:r="${NS_R}" xmlns:p="${NS_P}"><p:cSld><p:bg><p:bgPr><a:solidFill><a:srgbClr val="F4F7FB"/></a:solidFill></p:bgPr></p:bg><p:spTree>${groupPreamble()}${spXml(2, 'Body', 731520, 2286000, 5486400, 640080, 'rect', null, 'World')}</p:spTree></p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sld>`,
    noFolders,
  )
  for (let i = 1; i <= N; i++) {
    zip.file(
      `ppt/slides/_rels/slide${i}.xml.rels`,
      `${XML_HDR}<Relationships xmlns="${NS_PKG}"><Relationship Id="rId1" Type="${REL('slideLayout')}" Target="../slideLayouts/slideLayout${i}.xml"/></Relationships>`,
      noFolders,
    )
  }

  zip.file(
    'ppt/theme/theme1.xml',
    `${XML_HDR}<a:theme xmlns:a="${NS_A}" name="Fatiao"><a:themeElements><a:clrScheme name="Fatiao"><a:dk1><a:sysClr val="windowText" lastClr="000000"/></a:dk1><a:lt1><a:sysClr val="window" lastClr="FFFFFF"/></a:lt1><a:dk2><a:srgbClr val="0F1729"/></a:dk2><a:lt2><a:srgbClr val="F4F7FB"/></a:lt2><a:accent1><a:srgbClr val="00BFA6"/></a:accent1><a:accent2><a:srgbClr val="1A2744"/></a:accent2><a:accent3><a:srgbClr val="1E2F50"/></a:accent3><a:accent4><a:srgbClr val="0F1729"/></a:accent4><a:accent5><a:srgbClr val="00E5CC"/></a:accent5><a:accent6><a:srgbClr val="8A95A9"/></a:accent6><a:hlink><a:srgbClr val="0000FF"/></a:hlink><a:folHlink><a:srgbClr val="800080"/></a:folHlink></a:clrScheme><a:fontScheme name="Fatiao"><a:majorFont/><a:minorFont/></a:fontScheme><a:fmtScheme name="Fatiao"><a:fillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:fillStyleLst><a:lnStyleLst><a:ln w="6350"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln><a:ln w="12700"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln><a:ln w="19050"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln></a:lnStyleLst><a:effectStyleLst><a:effectStyle/><a:effectStyle/><a:effectStyle/></a:effectStyleLst><a:bgFillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:bgFillStyleLst></a:fmtScheme></a:themeElements></a:theme>`,
    noFolders,
  )

  return Buffer.from(await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' }))
}

// ── repack helper (re-zip after mutating one part string) ────────────────────
async function repackWith(srcBuf, partName, transform) {
  const zip = await JSZip.loadAsync(srcBuf)
  const xml = await zip.file(partName).async('string')
  zip.file(partName, transform(xml), { createFolders: false })
  return Buffer.from(await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' }))
}

// ── 1. positive: the synthetic H1 fixture satisfies every gate ────────────────
log('== positive: synthetic H1 fixture ==')
const synth = await buildSyntheticH1()
{
  const v = checkPptxDecorationLayouts(synth)
  check(v.length === 0, `positive synthetic: zero violations (got ${v.length})`)
  for (const line of v) log(`    (unexpected) ${line}`)
}

// ── 2. ground truth: the externally-produced reference H1 file (optional) ─────
const refPath = 'C:/Mac/Home/Desktop/fatiao-test/round4/H1-装饰移入版式.pptx'
log('== ground truth: reference H1-装饰移入版式.pptx ==')
if (existsSync(refPath)) {
  const refBuf = readFileSync(refPath)
  const v = checkPptxDecorationLayouts(refBuf)
  check(v.length === 0, `reference H1 file: zero violations (got ${v.length})`)
  for (const line of v) log(`    (unexpected) ${line}`)
} else {
  log('    SKIP: reference file not present at ' + refPath)
}

// ── 3. mutation tests: each invariant, when broken, must flip its gate ───────
log('== mutation (a): move a decoration from layout back into slide1 BEFORE the text ==')
{
  const decoSp = spXml(3, 'Decor', 731520, 1188720, 5486400, 1097280, 'ellipse', '1A2744', null)
  const mutated = await repackWith(synth, 'ppt/slides/slide1.xml', (xml) => xml.replace('<p:sp>', decoSp + '<p:sp>'))
  const v = checkPptxDecorationLayouts(mutated)
  log('    raw failures:')
  for (const line of v) log(`      ${line}`)
  check(v.some((f) => f.startsWith('[assert1]')), 'mutation (a): assert1 turns red when a decoration is moved into the slide before overlapping text')
}

log('== mutation (b): point slide2 rels at the wrong layout ==')
{
  const mutated = await repackWith(synth, 'ppt/slides/_rels/slide2.xml.rels', (xml) => xml.replace('../slideLayouts/slideLayout2.xml', '../slideLayouts/slideLayout1.xml'))
  const v = checkPptxDecorationLayouts(mutated)
  log('    raw failures:')
  for (const line of v) log(`      ${line}`)
  check(v.some((f) => f.startsWith('[assert2]')), 'mutation (b): assert2 turns red when slide2 rels point at the wrong layout')
}

log('== mutation (c): strip the master placeholders ==')
{
  const mutated = await repackWith(synth, 'ppt/slideMasters/slideMaster1.xml', (xml) => xml.replace(/<p:ph\b[^>]*\/>/g, ''))
  const v = checkPptxDecorationLayouts(mutated)
  log('    raw failures:')
  for (const line of v) log(`      ${line}`)
  check(v.some((f) => f.startsWith('[assert3]')), 'mutation (c): assert3 turns red when the master placeholders are stripped')
}

// ── 4. product gate: the actual deckToPptx writer ─────────────────────────────
log('== product gate: deckToPptx output ==')
{
  const deckFixture = {
    version: 2,
    width: 960,
    height: 540,
    slides: [
      {
        bg: 'FFFFFF',
        blocks: [
          { kind: 'text', x: 5, y: 12, w: 40, h: 8, lines: [], fill: { kind: 'solid', color: '#1A2744' }, geom: 'ellipse' },
          { kind: 'text', x: 5, y: 12, w: 40, h: 8, paras: [{ runs: [{ text: 'Title text', size: 28 }] }] },
        ],
      },
      {
        bg: 'FFFFFF',
        blocks: [{ kind: 'text', x: 5, y: 24, w: 40, h: 8, paras: [{ runs: [{ text: 'Body text' }] }] }],
      },
    ],
  }
  const out = await (async () => {
    try {
      return Buffer.from(await deckToPptx(deckFixture))
    } catch (err) {
      log(`    ERROR: deckToPptx threw while building the fixture — ${String(err?.message ?? err)}`)
      return null
    }
  })()
  if (out == null) {
    check(false, 'product gate: deckToPptx is currently broken/mid-edit (see error above) — F1/F4 must land a working H1 writer')
  } else {
    const v = checkPptxDecorationLayouts(out)
    log('    raw failures:')
    for (const line of v) log(`      ${line}`)
    if (v.length === 0) {
      check(true, 'product gate: deckToPptx output satisfies the H1 decoration-layout gate')
    } else {
      // The gate is armed; the writer does not yet implement H1 (that is F1/F4's pending work).
      check(false, `product gate: deckToPptx output violates the H1 gate (${v.length} violation(s)) — F1/F4 must land H1 to turn this green`)
    }
  }
}

// ── report ───────────────────────────────────────────────────────────────────
{
  const header = [
    '# Round 8 · F2: pptx 装饰移入版式门禁（pptxDecorationLayouts gate）',
    '',
    '门禁文件：`apps/desktop/src/main/artifact/pptxDecorationLayouts.selfcheck.mjs`（由 `run-selfchecks` 自动发现）。',
    '',
    '## 门禁内容（三条断言）',
    '',
    '- **断言 1**：每个 slide 的 spTree 里不允许存在「无文字 autoshape 且排在它重叠的文字之前」——macOS 会把',
    '  幻灯片层的无文字 autoshape 画到文字之上（无视文档顺序/id），装饰要么进该页自己的版式，要么作为前景装饰',
    '  排在它重叠的文字之后。反例打印页码与形状名/id。',
    '- **断言 2**：slide→layout 一一对应（slideN → slideLayoutN）；master 的 `sldLayoutIdLst` 条目数 == 包内版式数；',
    '  每个版式 rels 指回 master；`[Content_Types].xml` 覆盖全部版式。',
    '- **断言 3**：master 仍有 ≥1 个 `<p:ph>` 占位符 + master rels 有 theme 关系（防“打开”能力回退）；每个版式 spTree 非空。',
    '',
    '## 运行结果（原始输出）',
    '',
  ].join('\n')
  const reportsDir = join(here, '..', '..', '..', '..', '..', 'tmp_stubs', 'reports')
  mkdirSync(reportsDir, { recursive: true })
  writeFileSync(join(reportsDir, 'round8-F2-gates.md'), header + report.join('\n') + '\n', 'utf8')
  console.log(`\nreport written: tmp_stubs/reports/round8-F2-gates.md`)
}

if (failures > 0) {
  console.error(`\npptxDecorationLayouts.selfcheck: ${failures} FAILURE(S)`)
  process.exit(1)
}
console.log('\npptxDecorationLayouts.selfcheck: all passed')
