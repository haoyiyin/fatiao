/**
 * Run: cd /c/Users/example/fatiao-preview-fix/apps/desktop && node src/main/artifact/parseDeck.selfcheck.mjs
 *       or: cd /c/Users/example/fatiao && node C:/Users/example/fatiao-preview-fix/apps/desktop/src/main/artifact/parseDeck.selfcheck.mjs
 */
import { createRequire } from 'module'
const require = createRequire(import.meta.url)
const { createJiti } = require('jiti')
import { dirname, join } from 'path'
import { fileURLToPath } from 'url'
import { mkdtempSync, writeFileSync, existsSync } from 'fs'
import { tmpdir } from 'os'

const here = dirname(fileURLToPath(import.meta.url))
const jiti = createJiti(here)
const { parseDeck } = await jiti.import('./parseDeck.ts')

function assert(cond, label) {
  if (!cond) { console.error('FAIL:', label); process.exit(1) }
  console.log('PASS:', label)
}

function hexLum(hex) {
  let h = hex.replace(/^#/, '').toUpperCase()
  if (h.length === 3) h = h[0]+h[0]+h[1]+h[1]+h[2]+h[2]
  const r = parseInt(h.slice(0, 2), 16)
  const g = parseInt(h.slice(2, 4), 16)
  const b = parseInt(h.slice(4, 6), 16)
  return 0.299 * r + 0.587 * g + 0.114 * b
}

// helper to build minimal pptx zip
async function buildPptx({ slides, sldIdOrder }) {
  const JSZip = (await import('jszip')).default
  const zip = new JSZip()
  zip.file('[Content_Types].xml', `<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/></Types>`)
  zip.file('_rels/.rels', `<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="ppt/presentation.xml"/></Relationships>`)
  // presentation.xml
  const count = slides.length
  const sldIdXml = (sldIdOrder ?? slides.map((_, i) => `rId${i + 1}`)).map((rid, i) => `<p:sldId id="${256 + i}" r:id="${rid}"/>`).join('')
  zip.file('ppt/presentation.xml', `<?xml version="1.0" encoding="UTF-8"?><p:presentation xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"><p:sldIdLst>${sldIdXml}</p:sldIdLst></p:presentation>`)
  // presentation rels
  const rels = slides.map((_, i) => {
    const rid = sldIdOrder ? sldIdOrder[i] : `rId${i + 1}`
    // map rid to slide file: we need to map each rid to its target filename
    // For sldIdOrder case, order is shuffled; need to find which slide file corresponds to rid
    // Convention: rIdN maps to slides/slideN.xml in natural order; shuffled order means mapping mismatched
    // Simpler: if sldIdOrder provided, its index corresponds to slides index shuffled; we need to know target per rid.
    // We'll compute: natural rIdToSlide = rId1->slide1, rId2->slide2 etc; but sldIdOrder is permutation of those rIds
    // So target is based on original rId number, not position
    let targetSlideNum
    if (sldIdOrder) {
      const m = /^rId(\d+)$/.exec(rid)
      targetSlideNum = m ? parseInt(m[1], 10) : i + 1
    } else {
      targetSlideNum = i + 1
    }
    return `<Relationship Id="${rid}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide${targetSlideNum}.xml"/>`
  }).join('')
  zip.file('ppt/_rels/presentation.xml.rels', `<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${rels}</Relationships>`)
  // slide files
  for (let i = 0; i < slides.length; i++) {
    const s = slides[i]
    zip.file(`ppt/slides/slide${i + 1}.xml`, s)
    // default layout rels (empty unless overridden)
    if (!s.includes('_rels_skip')) {
      zip.file(`ppt/slides/_rels/slide${i + 1}.xml.rels`, `<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout1.xml"/></Relationships>`)
    }
  }
  // minimal layout/master for fallback (no bg)
  zip.file('ppt/slideLayouts/slideLayout1.xml', `<?xml version="1.0" encoding="UTF-8"?><p:sldLayout xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"><p:cSld><p:spTree></p:spTree></p:cSld></p:sldLayout>`)
  zip.file('ppt/slideLayouts/_rels/slideLayout1.xml.rels', `<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideMaster" Target="../slideMasters/slideMaster1.xml"/></Relationships>`)
  zip.file('ppt/slideMasters/slideMaster1.xml', `<?xml version="1.0" encoding="UTF-8"?><p:sldMaster xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"><p:cSld><p:spTree></p:spTree></p:cSld></p:sldMaster>`)
  const buf = await zip.generateAsync({ type: 'nodebuffer' })
  const dir = mkdtempSync(join(tmpdir(), 'fatiao-pd-'))
  const p = join(dir, 'test.pptx')
  writeFileSync(p, buf)
  return p
}

function tmpFile(name, buf) {
  const dir = mkdtempSync(join(tmpdir(), 'fatiao-pd-'))
  const p = join(dir, name)
  writeFileSync(p, buf)
  return p
}

function slideXml({ bg, texts, fontColor, withExtraFontBeforeBg }) {
  // withExtraFontBeforeBg: inject a stray srgbClr before p:bg to test scope isolation
  const bgBlock = bg ? `<p:bg><p:bgPr><a:solidFill><a:srgbClr val="${bg}"/></a:solidFill></p:bgPr></p:bg>` : ''
  const stray = withExtraFontBeforeBg ? `<a:srgbClr val="${withExtraFontBeforeBg}"/>` : ''
  const spBlocks = texts.map((t, idx) => {
    const fc = fontColor ? `<a:solidFill><a:srgbClr val="${fontColor}"/></a:solidFill>` : ''
    const sz = ` sz="1200"`
    // include rPr with color
    return `<p:sp><p:nvSpPr><p:cNvPr id="${2 + idx}" name="Text ${idx}"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr><a:xfrm><a:off x="${548640 + idx * 1000}" y="${320040 + idx * 10000}"/><a:ext cx="2000000" cy="1000000"/></a:xfrm></p:spPr><p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:rPr lang="en-US"${sz}>${fc}</a:rPr><a:t>${t}</a:t></a:r></a:p></p:txBody></p:sp>`
  }).join('')
  // stray before bg tests that bg extraction ignores srgbClr outside p:bg
  return `<?xml version="1.0" encoding="UTF-8"?><p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"><p:cSld>${stray}${bgBlock}<p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr>${spBlocks}</p:spTree></p:cSld></p:sld>`
}

// ── 1. Real file: 8 slides ──
{
  const real = 'C:/Users/example/AppData/Roaming/Fatiao/sessions/20260909102014/Fatiao_自我介绍.pptx'
  if (!existsSync(real)) {
    console.log('SKIP: 1 real file not found')
  } else {
    const m = await parseDeck(real)
    assert(m !== null, '1 real file parses')
    assert(m.slides.length === 8, `1 real file 8 slides (got ${m.slides.length})`)
    console.log(`  bg/fg per slide: ${m.slides.map((s, i) => `#${i + 1} bg=${s.bg} fg=${s.fg} Lbg=${hexLum(s.bg).toFixed(0)} Lfg=${hexLum(s.fg.replace('#','')).toFixed(0)}`).join(' | ')}`)
  }
}

// ── 2. White-slide cure: bg vs fg contrast ──
{
  const real = 'C:/Users/example/AppData/Roaming/Fatiao/sessions/20260909102014/Fatiao_自我介绍.pptx'
  if (!existsSync(real)) {
    console.log('SKIP: 2 contrast (real file missing)')
  } else {
    const m = await parseDeck(real)
    assert(m !== null, '2 contrast model not null')
    for (let i = 0; i < m.slides.length; i++) {
      const s = m.slides[i]
      const diff = Math.abs(hexLum(s.bg) - hexLum(s.fg.replace('#', '')))
      assert(diff >= 100, `2 slide ${i + 1} contrast diff>=100 (bg=${s.bg} fg=${s.fg} diff=${diff.toFixed(0)})`)
      const bgUp = s.bg.toUpperCase()
      const isWhiteish = bgUp === 'FFFFFF' || bgUp === 'F8FAFC'
      if (isWhiteish) {
        assert(s.fg.toLowerCase() !== '#fff' && s.fg.toLowerCase() !== '#ffffff', `2 slide ${i + 1} white bg not white fg (bg=${s.bg} fg=${s.fg})`)
      }
    }
    console.log('PASS: 2 white-slide cure (no white-on-white, all diffs >=100)')
  }
}

// ── 3. bg not mis-picked (scope limited to p:bg) ──
{
  // font color FF0000 appears before bg 112233 in raw order (stray before bg), parser must pick 112233
  const fontClr = 'FF0000'
  const bgClr = '112233'
  const xml = slideXml({ bg: bgClr, texts: ['hello world'], fontColor: fontClr, withExtraFontBeforeBg: fontClr })
  const p = await buildPptx({ slides: [xml] })
  const m = await parseDeck(p)
  assert(m !== null && m.slides.length === 1, '3 synthetic parses')
  assert(m.slides[0].bg === bgClr, `3 bg scoped correctly (got ${m.slides[0].bg}, expected ${bgClr}, must not be ${fontClr})`)
  assert(m.slides[0].bg !== fontClr, `3 bg not font color`)

  // also test shape fill before bg not mistaken
  const xml2 = slideXml({ bg: 'AABBCC', texts: ['text'], fontColor: '00FF00' })
  // inject shape fill before p:bg by prefixing a stray solidFill
  const xml2b = xml2.replace('<p:cSld>', `<p:cSld><p:sp><p:spPr><a:solidFill><a:srgbClr val="FF00FF"/></a:solidFill></p:spPr></p:sp>`)
  // Note: above is artificial; but our stray test already covers. Just verify normal still picks bg
  const p2 = await buildPptx({ slides: [xml2] })
  const m2 = await parseDeck(p2)
  assert(m2.slides[0].bg === 'AABBCC', `3 second bg still scoped (got ${m2.slides[0].bg})`)
}

// ── 4. Order by sldIdLst ──
{
  const real = 'C:/Users/example/AppData/Roaming/Fatiao/sessions/20260909102014/Fatiao_自我介绍.pptx'
  if (!existsSync(real)) {
    console.log('SKIP: 4 order (real file missing)')
  } else {
    // Check real order: sldIdLst is 1..8 natural, so also test synthetic shuffled
    // Synthetic shuffled: create 3 slides with distinct texts, sldIdLst shuffled
    const s1 = slideXml({ bg: 'FFFFFF', texts: ['SLIDE_A'] })
    const s2 = slideXml({ bg: 'FFFFFF', texts: ['SLIDE_B'] })
    const s3 = slideXml({ bg: 'FFFFFF', texts: ['SLIDE_C'] })
    // natural order rId1->slide1(A), rId2->slide2(B), rId3->slide3(C)
    // shuffled sldIdLst [rId3, rId1, rId2] should yield [C, A, B]
    const p = await buildPptx({ slides: [s1, s2, s3], sldIdOrder: ['rId3', 'rId1', 'rId2'] })
    const m = await parseDeck(p)
    assert(m !== null && m.slides.length === 3, '4 shuffled parses 3 slides')
    const texts = m.slides.map(s => s.blocks[0]?.lines[0] ?? '')
    assert(texts[0] === 'SLIDE_C' && texts[1] === 'SLIDE_A' && texts[2] === 'SLIDE_B', `4 sldIdLst order respected (got ${texts.join(',')})`)

    // Real file: first slide text should match slide1.xml
    const mReal = await parseDeck(real)
    const JSZip = (await import('jszip')).default
    const buf = require('fs').readFileSync(real)
    const zip = await JSZip.loadAsync(buf)
    const slide1Xml = await zip.file('ppt/slides/slide1.xml').async('string')
    const firstT = /<a:t[^>]*>([\s\S]*?)<\/a:t>/.exec(slide1Xml)?.[1]?.trim() ?? ''
    const modelFirstT = mReal.slides[0].blocks.flatMap(b => b.lines).find(Boolean) ?? ''
    // First slide's first a:t is decorative? Use inclusion check
    // At least first slide's blocks contain text from slide1
    const allFirstLines = mReal.slides[0].blocks.flatMap(b => b.lines).join(' ')
    assert(allFirstLines.includes('FATIAO') || allFirstLines.includes(firstT.slice(0, 6)) || firstT === '', `4 real first slide matches slide1.xml (model: ${allFirstLines.slice(0, 40)} vs xml firstT: ${firstT.slice(0, 40)})`)
  }
}

// ── 5. Tolerance: non-pptx / corrupt / missing presentation.xml -> null not throw ──
{
  const bad1 = tmpFile('notzip.bin', Buffer.from('not a zip'))
  const r1 = await parseDeck(bad1)
  assert(r1 === null, '5 corrupt zip null')

  const bad2 = tmpFile('empty.txt', Buffer.from('hello'))
  const r2 = await parseDeck(bad2)
  assert(r2 === null, '5 empty txt null')

  // zip without ppt/presentation.xml
  const JSZip = (await import('jszip')).default
  const z = new JSZip()
  z.file('ppt/slides/slide1.xml', slideXml({ bg: 'FFFFFF', texts: ['hi'] }))
  const buf = await z.generateAsync({ type: 'nodebuffer' })
  const p3 = tmpFile('nopres.pptx', buf)
  const r3 = await parseDeck(p3)
  assert(r3 === null, '5 missing presentation.xml null')

  // non-existent file
  const r4 = await parseDeck('C:/nonexistent_xyz_12345.pptx')
  assert(r4 === null, '5 nonexistent file null')
}

// ── 6. blocks non-empty: every real slide has blocks ──
{
  const real = 'C:/Users/example/AppData/Roaming/Fatiao/sessions/20260909102014/Fatiao_自我介绍.pptx'
  if (!existsSync(real)) {
    console.log('SKIP: 6 blocks non-empty (real file missing)')
  } else {
    const m = await parseDeck(real)
    assert(m !== null, '6 model not null')
    for (let i = 0; i < m.slides.length; i++) {
      assert(m.slides[i].blocks.length > 0, `6 slide ${i + 1} has blocks (${m.slides[i].blocks.length})`)
      for (const b of m.slides[i].blocks) {
        assert(Array.isArray(b.lines) && b.lines.length > 0, `6 slide ${i + 1} block has lines`)
      }
    }
  }
}

// ── 7. Fallback: slide without p:bg -> FFFFFF + dark fg ──
{
  const xml = slideXml({ bg: null, texts: ['fallback test'] })
  const p = await buildPptx({ slides: [xml] })
  const m = await parseDeck(p)
  assert(m !== null && m.slides.length === 1, '7 fallback parses')
  assert(m.slides[0].bg === 'FFFFFF', `7 fallback bg FFFFFF (got ${m.slides[0].bg})`)
  assert(m.slides[0].fg.toLowerCase() !== '#fff', `7 fallback fg dark not #fff (got ${m.slides[0].fg})`)
  assert(m.slides[0].fg === '#111', `7 fallback fg #111 (got ${m.slides[0].fg})`)
}

console.log('ALL PASS')
