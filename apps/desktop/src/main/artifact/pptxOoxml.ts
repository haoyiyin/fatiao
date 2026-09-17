import { deckBlockLines } from './officeModel'
import type { DeckModel, DeckBlock } from './officeModel'

import { OFFICE_THEME_XML } from './ooxmlTheme'

// ponytail: OOXML deck writer — per-run paras/bullets/alignment + real slide size + images/tables/charts (placeholder) + shape fills/outlines/rotation. Ceiling: shadows/effects, theme colour refs, custom geometry, notes, animations. Upgrade when those slices need structured emission.
// ponytail: 96dpi px assumption shared with the parser/renderer; upgrade when non-96dpi sources appear

function xmlEscape(s: string): string {
  s = s.replace(/[\x00-\x08\x0B\x0C\x0E-\x1F]/g, '')
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;')
}

function normalizeHex6(v: string): string {
  const h = v.replace(/^#/, '').toUpperCase()
  return /^[0-9A-F]{6}$/.test(h) ? h : 'FFFFFF'
}

function normalizeHex6OrNull(v: string | undefined): string | null {
  if (typeof v !== 'string') return null
  const t = v.trim()
  if (t === '') return null
  const h = t.replace(/^#/, '').toUpperCase()
  return /^[0-9A-F]{6}$/.test(h) ? h : null
}

/**
 * Model font sizes are px measured on a 1280x720 canvas, but the slide is 96dpi (960x540pt), so one
 * model px is 0.75pt. The writer used to emit `size * 100` (px read as pt), which made every deck's
 * text a third too large - and because measured sizes still carried the authoring canvas scale
 * (a 1920px deck, +50%), real decks came out at exactly 2x and overflowed every box.
 */
const MODEL_PX_TO_PT_100 = 75

/**
 * Text body properties for measured boxes: no insets, top anchored, wrapping inside the measured
 * width. bodyPr defaults (0.1in left/right, 0.05in top/bottom) are most of a 0.16in tall heading, so
 * text spilled out of the box in PowerPoint and every third-party viewer.
 */
const TEXT_BODY_PR = '<a:bodyPr wrap="square" lIns="0" tIns="0" rIns="0" bIns="0" anchor="t"/>'
// Same, but the block was measured as a single line: wrap="none" stops the viewer re-wrapping it
// with its own font metrics. The measured box is a shrink-to-fit element, so it has no slack.
const TEXT_BODY_PR_NOWRAP = '<a:bodyPr wrap="none" lIns="0" tIns="0" rIns="0" bIns="0" anchor="t"/>'

/**
 * One run's text as OOXML. A hard break carried out of the deck (`\n`, from a `<br>`) becomes
 * `<a:br/>`; writing the `\n` straight into `<a:t>` gets collapsed back into a space by every
 * viewer, which is how an authored two-line caption silently became one merged line.
 * `a:br` takes its own rPr so the break keeps the line's size/colour/line-spacing.
 */
function textRunXml(text: string, rPrAttrs: string, rPrInner: string): string {
  const parts = String(text).split('\n')
  let xml = ''
  for (let i = 0; i < parts.length; i++) {
    if (i > 0) xml += `<a:br><a:rPr${rPrAttrs}>${rPrInner}</a:rPr></a:br>`
    xml += `<a:r><a:rPr${rPrAttrs}>${rPrInner}</a:rPr><a:t xml:space="preserve">${xmlEscape(parts[i])}</a:t></a:r>`
  }
  return xml
}

function pxToEmu(px: number): number {
  return Math.round((px / 96) * 914400)
}

function getSlideEmu(model: DeckModel): { w: number; h: number } {
  const wPx = typeof model.width === 'number' && Number.isFinite(model.width) && model.width > 0 ? model.width : 1280
  const hPx = typeof model.height === 'number' && Number.isFinite(model.height) && model.height > 0 ? model.height : 720
  return { w: pxToEmu(wPx), h: pxToEmu(hPx) }
}

function sldSzType(cx: number, cy: number): string | null {
  if (cx === 12192000 && cy === 6858000) return 'screen16x9'
  if (cx === 9144000 && cy === 6858000) return 'screen4x3'
  return null
}

const REF_RE = /^[0-9a-f]{40}\.[A-Za-z0-9]+$/
const ALLOWED_EXTS = new Set(['png', 'jpg', 'jpeg', 'gif', 'bmp', 'webp', 'svg', 'emf', 'wmf', 'tiff'])
const EXT_TO_CONTENT_TYPE: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  bmp: 'image/bmp',
  webp: 'image/webp',
  svg: 'image/svg+xml',
  emf: 'image/x-emf',
  wmf: 'image/x-wmf',
  tiff: 'image/tiff',
}

// ── decoration → layout classification (round 8 / F1) ────────────────────────
// macOS composites text-less autoshapes in the *slide* layer above text (ignoring document order and
// shape id), but honours the PowerPoint rule that the layout layer paints below the slide layer. So the
// genuine background decorations are moved out of the slide into that slide's own layout, where they can
// never cover its text.
//
// A "decoration" is a text-less <p:sp> that actually renders something: a solid/gradient fill, or a
// visible outline. Picture fills stay in the slide (they need slide-level image relationships), and
// `fill:'none'`/no-line shapes are invisible so they are not decorations and stay put too.
function hasVisibleText(b: DeckBlock): boolean {
  if (b.kind === 'chart') {
    return typeof b.chartLabel === 'string' && b.chartLabel.trim() !== ''
  }
  return deckBlockLines(b).join('').trim() !== ''
}

function isDecorShape(b: DeckBlock): boolean {
  if (b.kind === 'image' || b.kind === 'table' || b.kind === 'chart') return false
  if (hasVisibleText(b)) return false
  const fill = b.fill
  const line = b.line
  const visibleFill = fill != null && (fill.kind === 'solid' || fill.kind === 'gradient')
  const visibleLine = line != null && line.none !== true && (typeof line.color === 'string' || typeof line.width === 'number' || typeof line.dash === 'string')
  return visibleFill || visibleLine
}

function rectsOverlap(a: { x: number; y: number; w: number; h: number }, b: { x: number; y: number; w: number; h: number }): boolean {
  return a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y
}

// A decoration may move to its layout only if, in model (paint) order, it is not after any text block it
// overlaps. If it overlaps text that precedes it, it is a deliberate foreground overlay and must stay in
// the slide — moving it below the slide layer would hide the overlay behind the text and change the design.
function isBackgroundDecoration(blocks: DeckBlock[], i: number): boolean {
  const d = blocks[i]
  if (!isDecorShape(d)) return false
  for (let j = 0; j < blocks.length; j++) {
    if (j === i) continue
    const t = blocks[j]
    if (!hasVisibleText(t)) continue
    if (rectsOverlap(d, t) && j < i) return false
  }
  return true
}

// An invisible fallback shape for a layout whose slide has no decorations: an empty spTree layout is the
// shape macOS refused in an earlier round, so every layout carries at least one (invisible) shape.
const FALLBACK_LAYOUT_SHAPE =
  '<p:sp><p:nvSpPr><p:cNvPr id="2" name=""/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="9144" cy="9144"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom><a:noFill/><a:ln><a:noFill/></a:ln></p:spPr><p:txBody><a:bodyPr/><a:lstStyle/><a:p/></p:txBody></p:sp>'

export type PptxOpts = {
  artifactId?: string
  readMedia?: (ref: string) => Promise<Buffer | null>
  /** Real font programs to embed (p:embeddedFontLst + fntdata parts). PowerPoint then renders the
   * deck's own typefaces even where they are not installed. */
  fonts?: { family: string; bytes: Buffer; weight?: string; style?: string }[]
}

export async function deckToPptx(model: DeckModel, opts?: PptxOpts): Promise<Buffer> {
  const { default: JSZip } = await import('jszip')
  const zip = new JSZip()
  // jszip 3.x synthesizes a `dir/` entry for every nested path; OPC writers (Microsoft,
  // openpyxl) emit no directory entries and some phone/web viewers are picky — opt out per part.
  const noFolders = { createFolders: false }

  // Embedded webfonts (declared in Content_Types, presentation rels and p:embeddedFontLst below).
  const trimmedFonts = (opts?.fonts ?? []).filter((f) => f.family && f.bytes && f.bytes.length > 512)

  const slides = Array.isArray(model.slides) ? model.slides : []
  const { w: EMU_W, h: EMU_H } = getSlideEmu(model as DeckModel)
  const sldSzTypeAttr = sldSzType(EMU_W, EMU_H)
  const sldSzXml = sldSzTypeAttr ? `<p:sldSz cx="${EMU_W}" cy="${EMU_H}" type="${sldSzTypeAttr}"/>` : `<p:sldSz cx="${EMU_W}" cy="${EMU_H}"/>`

  function pctToEmuX(pct: number): number {
    return Math.round((pct / 100) * EMU_W)
  }
  function pctToEmuY(pct: number): number {
    return Math.round((pct / 100) * EMU_H)
  }
  function pctToEmuCx(pct: number): number {
    return Math.round((pct / 100) * EMU_W)
  }
  function pctToEmuCy(pct: number): number {
    return Math.round((pct / 100) * EMU_H)
  }

  // Gather image media (deduplicated, content-addressed)
  // readMedia takes precedence over artifactId.
  const mediaMap = new Map<string, Buffer>()
  const extensionSet = new Set<string>()
  const uniqueRefs = new Set<string>()
  for (const slide of slides) {
    const blocks = Array.isArray((slide as unknown as { blocks?: unknown[] }).blocks) ? (slide as unknown as { blocks: unknown[] }).blocks : []
    for (const raw of blocks) {
      const b = raw as { kind?: string; mediaRef?: string; fill?: { kind?: string; mediaRef?: string } }
      if (b && b.kind === 'image' && typeof b.mediaRef === 'string' && b.mediaRef.trim() !== '') {
        uniqueRefs.add(b.mediaRef.trim())
      }
      if (b && b.fill && b.fill.kind === 'picture' && typeof b.fill.mediaRef === 'string' && b.fill.mediaRef.trim() !== '') {
        uniqueRefs.add(b.fill.mediaRef.trim())
      }
    }
    const slideBgRef = (slide as unknown as { bgMediaRef?: string }).bgMediaRef
    if (typeof slideBgRef === 'string' && slideBgRef.trim() !== '') {
      uniqueRefs.add(slideBgRef.trim())
    }
  }
  for (const ref of uniqueRefs) {
    if (!REF_RE.test(ref)) continue
    const ext = ref.split('.').pop()!.toLowerCase()
    if (!ALLOWED_EXTS.has(ext)) continue
    let buf: Buffer | null = null
    try {
      if (opts?.readMedia) {
        buf = await opts.readMedia(ref)
      } else if (opts?.artifactId) {
        const { readMediaFile } = await import('./pptxMedia')
        buf = await readMediaFile(opts.artifactId, ref)
      }
    } catch {
      buf = null
    }
    if (buf != null) {
      const bytes = Buffer.isBuffer(buf) ? buf : Buffer.from(buf as unknown as Uint8Array)
      if (bytes.length === 0) continue
      mediaMap.set(ref, bytes)
      extensionSet.add(ext)
    }
  }

  // write media parts (deduplicated)
  for (const [ref, bytes] of mediaMap) {
    zip.file(`ppt/media/${ref}`, bytes, noFolders)
  }

  // _rels/.rels — officeDocument (rId1) + core-properties (rId2) + extended-properties (rId3)
  zip.file(
    '_rels/.rels',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="ppt/presentation.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/><Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/extended-properties" Target="docProps/app.xml"/></Relationships>`,
    noFolders,
  )

  // Content_Types — add Default per distinct image extension (Override does not apply to images)
  const slideOverrides = slides
    .map((_, i) => `<Override PartName="/ppt/slides/slide${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>`)
    .join('')
  const layoutOverrides = slides
    .map((_, i) => `<Override PartName="/ppt/slideLayouts/slideLayout${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideLayout+xml"/>`)
    .join('')
  const imageDefaults = [...extensionSet]
    .sort()
    .map((ext) => {
      const ct = EXT_TO_CONTENT_TYPE[ext] ?? `image/${ext}`
      // normalize jpeg alias already in map
      return `<Default Extension="${ext}" ContentType="${ct}"/>`
    })
    .join('')
  zip.file(
    '[Content_Types].xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>${trimmedFonts.length ? '<Default Extension="fntdata" ContentType="application/x-fontdata"/>' : ''}${imageDefaults}<Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/><Override PartName="/ppt/slideMasters/slideMaster1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideMaster+xml"/>${layoutOverrides}<Override PartName="/ppt/theme/theme1.xml" ContentType="application/vnd.openxmlformats-officedocument.theme+xml"/>${slideOverrides}<Override PartName="/ppt/presProps.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presProps+xml"/><Override PartName="/ppt/viewProps.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.viewProps+xml"/><Override PartName="/ppt/tableStyles.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.tableStyles+xml"/><Override PartName="/docProps/app.xml" ContentType="application/vnd.openxmlformats-officedocument.extended-properties+xml"/><Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/></Types>`,
    noFolders,
  )

  // Presentation-level parts PowerPoint always writes; declared in [Content_Types] + presentation rels above.
  // ponytail: presProps/viewProps/tableStyles emitted as minimal valid shapes (no custom shows, no named table styles); upgrade when slide-show config or table style authoring appears.
  zip.file(
    'ppt/presProps.xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><p:presentationPr xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"/>`,
    noFolders,
  )
  // element order inside p:viewPr is schema-significant — do not reorder children
  // CT_NormalViewProperties requires BOTH restoredLeft and restoredTop (minOccurs=1, sz required on each):
  // omitting them leaves a structurally readable package that PowerPoint/WPS refuses to open.
  // ponytail: only the two required portions (no guideLst/lastView/varScale) — smallest shape that validates.
  zip.file(
    'ppt/viewProps.xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><p:viewPr xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"><p:normalViewPr><p:restoredLeft sz="15620"/><p:restoredTop sz="94660"/></p:normalViewPr><p:slideViewPr><p:cSldViewPr><p:cViewPr><p:scale><a:sx n="100" d="100"/><a:sy n="100" d="100"/></p:scale><p:origin x="0" y="0"/></p:cViewPr><p:guideLst/></p:cSldViewPr></p:slideViewPr><p:notesTextViewPr><p:cViewPr><p:scale><a:sx n="100" d="100"/><a:sy n="100" d="100"/></p:scale><p:origin x="0" y="0"/></p:cViewPr></p:notesTextViewPr><p:gridSpacing cx="78028800" cy="78028800"/></p:viewPr>`,
    noFolders,
  )
  zip.file(
    'ppt/tableStyles.xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><a:tblStyleLst xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" def="{5C22544A-7EE6-4342-B048-85BDC9FD1C3A}"/>`,
    noFolders,
  )

  // docProps: core (rId2 in _rels/.rels) + extended/app (rId3). Previously omitted as an orphan; now written properly linked.
  // ponytail: fixed W3CDTF timestamp — the builder is pure (no clock, no model date); upgrade when a real created/modified date is plumbed through DeckModel/PptxOpts.
  const DECK_TIMESTAMP = '2000-01-01T00:00:00Z'
  // ponytail: app.xml carries only Application/PresentationFormat/Slides; child order matches PowerPoint (not the strict xsd sequence). Upgrade when word/character counts are wanted.
  const presentationFormat = EMU_W === 12192000 && EMU_H === 6858000 ? 'Widescreen' : EMU_W === 9144000 && EMU_H === 6858000 ? 'On-screen Show (4:3)' : 'Custom'
  zip.file(
    'docProps/core.xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" xmlns:dcmitype="http://purl.org/dc/dcmitype/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"><dc:creator>Fatiao</dc:creator><cp:lastModifiedBy>Fatiao</cp:lastModifiedBy><dcterms:created xsi:type="dcterms:W3CDTF">${DECK_TIMESTAMP}</dcterms:created><dcterms:modified xsi:type="dcterms:W3CDTF">${DECK_TIMESTAMP}</dcterms:modified></cp:coreProperties>`,
    noFolders,
  )
  zip.file(
    'docProps/app.xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties" xmlns:vt="http://schemas.openxmlformats.org/officeDocument/2006/docPropsVTypes"><Application>Fatiao</Application><PresentationFormat>${presentationFormat}</PresentationFormat><Slides>${slides.length}</Slides></Properties>`,
    noFolders,
  )


  // presentation.xml
  const sldIdEntries = slides
    .map((_, i) => `<p:sldId id="${256 + i}" r:id="rId${2 + i}"/>`)
    .join('')
  const embeddedFontXml = trimmedFonts.length > 0
    ? `<p:embeddedFontLst>${trimmedFonts.map((f, i) => `<p:embeddedFont><p:font typeface="${xmlEscape(f.family)}" pitchFamily="34" charset="0"/>${/bold/i.test(f.weight ?? '') || Number(f.weight) >= 600 ? `<p:bold r:id="rId${6 + slides.length + i}"/>` : `<p:regular r:id="rId${6 + slides.length + i}"/>`}</p:embeddedFont>`).join('')}</p:embeddedFontLst>`
    : ''
  zip.file(
    'ppt/presentation.xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><p:presentation xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"><p:sldMasterIdLst><p:sldMasterId id="2147483648" r:id="rId1"/></p:sldMasterIdLst><p:sldIdLst>${sldIdEntries}</p:sldIdLst>${sldSzXml}<p:notesSz cx="${EMU_H}" cy="${EMU_W}"/>${embeddedFontXml}</p:presentation>`,
    noFolders,
  )
  for (let i = 0; i < trimmedFonts.length; i++) {
    zip.file(`ppt/fonts/embeddedFont${i + 1}.fntdata`, trimmedFonts[i].bytes, noFolders)
  }

  // presentation rels
  const slideRels = slides
    .map((_, i) => `<Relationship Id="rId${2 + i}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide${i + 1}.xml"/>`)
    .join('')
  const n = slides.length
  const embeddedFontRels = trimmedFonts
    .map((_, i) => `<Relationship Id="rId${6 + slides.length + i}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/font" Target="fonts/embeddedFont${i + 1}.fntdata"/>`)
    .join('')
  zip.file(
    'ppt/_rels/presentation.xml.rels',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideMaster" Target="slideMasters/slideMaster1.xml"/>${slideRels}<Relationship Id="rId${2 + n}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/theme" Target="theme/theme1.xml"/><Relationship Id="rId${3 + n}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/presProps" Target="presProps.xml"/><Relationship Id="rId${4 + n}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/viewProps" Target="viewProps.xml"/><Relationship Id="rId${5 + n}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/tableStyles" Target="tableStyles.xml"/>${embeddedFontRels}</Relationships>`,
    noFolders,
  )

  // Slide master keeps the 5 conventional placeholders (title/body/date/footer/slide-number) that the
  // importer expects — the master spTree must not be empty. Each slide now gets its own dedicated layout
  // (slideLayoutN ↔ slideN) that carries that slide's background decorations (see the decoration→layout
  // classification at the top of this file); those layouts therefore need no placeholders of their own.
  // ids 2..6 are local to the master's spTree (each spTree has its own id space); slides start their own
  // shape ids at 2, so there is no cross-part collision.
  function phShape(id: number, name: string, phXml: string, geom: { x: number; y: number; cx: number; cy: number } | null): string {
    const spPr = geom
      ? `<p:spPr><a:xfrm><a:off x="${geom.x}" y="${geom.y}"/><a:ext cx="${geom.cx}" cy="${geom.cy}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom><a:noFill/><a:ln><a:noFill/></a:ln></p:spPr>`
      : `<p:spPr><a:noFill/><a:ln><a:noFill/></a:ln></p:spPr>`
    return `<p:sp><p:nvSpPr><p:cNvPr id="${id}" name="${name}"/><p:cNvSpPr><a:spLocks noGrp="1"/></p:cNvSpPr><p:nvPr>${phXml}</p:nvPr></p:nvSpPr>${spPr}<p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:endParaRPr lang="en-US"/></a:p></p:txBody></p:sp>`
  }
  const M = 457200 // 0.5" slide margin, mirrors the PowerPoint/python-pptx default skeleton
  const masterPlaceholders =
    phShape(2, 'Title Placeholder 1', `<p:ph type="title"/>`, { x: M, y: 274638, cx: Math.max(1, EMU_W - 2 * M), cy: 1143000 }) +
    phShape(3, 'Text Placeholder 2', `<p:ph type="body" idx="1"/>`, { x: M, y: 1600200, cx: Math.max(1, EMU_W - 2 * M), cy: Math.max(1, EMU_H - 1600200 - M) }) +
    phShape(4, 'Date Placeholder 3', `<p:ph type="dt" sz="half" idx="2"/>`, { x: M, y: Math.max(0, EMU_H - 501650), cx: 2133600, cy: 365125 }) +
    phShape(5, 'Footer Placeholder 4', `<p:ph type="ftr" sz="quarter" idx="3"/>`, { x: Math.round(EMU_W / 2 - 1447800), y: Math.max(0, EMU_H - 501650), cx: 2895600, cy: 365125 }) +
    phShape(6, 'Slide Number Placeholder 5', `<p:ph type="sldNum" sz="quarter" idx="4"/>`, { x: Math.max(0, EMU_W - 2590800), y: Math.max(0, EMU_H - 501650), cx: 2133600, cy: 365125 })
  // one layout per slide: the master lists all N (id 2147483649.., rId1..rIdN)
  const sldLayoutIdEntries = slides
    .map((_, i) => `<p:sldLayoutId id="${2147483649 + i}" r:id="rId${i + 1}"/>`)
    .join('')
  const masterLayoutRels = slides
    .map((_, i) => `<Relationship Id="rId${i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout${i + 1}.xml"/>`)
    .join('')

  // slideMaster
  // CT_SlideMaster ends with txStyles (after sldLayoutIdLst, before extLst); ECMA-376 (and PowerPoint) expect the
  // master text styles. CT_SlideMasterTextStyles children are all minOccurs=0, so the three empty containers are the
  // minimal valid shape — no lvl1-9 list styling is invented here (inventing bullets/indents would risk restyling
  // inherited placeholder text, so we stay at the smallest schema-legal form).
  zip.file(
    'ppt/slideMasters/slideMaster1.xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><p:sldMaster xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"><p:cSld><p:bg><p:bgPr><a:solidFill><a:srgbClr val="FFFFFF"/></a:solidFill><a:effectLst/></p:bgPr></p:bg><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr>${masterPlaceholders}</p:spTree></p:cSld><p:clrMap bg1="lt1" tx1="dk1" bg2="lt2" tx2="dk2" accent1="accent1" accent2="accent2" accent3="accent3" accent4="accent4" accent5="accent5" accent6="accent6" hlink="hlink" folHlink="folHlink"/><p:sldLayoutIdLst>${sldLayoutIdEntries}</p:sldLayoutIdLst><p:txStyles><p:titleStyle/><p:bodyStyle/><p:otherStyle/></p:txStyles></p:sldMaster>`,
    noFolders,
  )
  // PowerPoint's master always links the theme (rIdN+1, after the per-slide layout relationships); the
  // presentation keeps its own theme relationship (real PowerPoint files carry the theme relationship at
  // BOTH levels — see report round5-F1-pptx.md).
  zip.file(
    'ppt/slideMasters/_rels/slideMaster1.xml.rels',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${masterLayoutRels}<Relationship Id="rId${n + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/theme" Target="../theme/theme1.xml"/></Relationships>`,
    noFolders,
  )

  // theme minimal
  // CT_StyleMatrix (dml-main.xsd) requires >=3 entries each in fillStyleLst / lnStyleLst / effectStyleLst / bgFillStyleLst
  // (all `minOccurs="3"`). A single-entry list is what PowerPoint refuses to open. Three line weights (6350/12700/19050)
  // mirror PowerPoint's own theme1.xml; objectDefaults / extraClrSchemeLst stay omitted (both minOccurs=0).
  zip.file(
    'ppt/theme/theme1.xml',
    OFFICE_THEME_XML,
    noFolders,
  )

  // slides
  for (let si = 0; si < slides.length; si++) {
    const slide = slides[si]
    const bgHex = normalizeHex6(slide.bg ?? 'FFFFFF')
    const blocks = Array.isArray(slide.blocks) ? slide.blocks : []
    // background decorations move to this slide's own layout; everything else stays in the slide
    const decorIndices = new Set<number>()
    for (let i = 0; i < blocks.length; i++) {
      if (isBackgroundDecoration(blocks as DeckBlock[], i)) decorIndices.add(i)
    }
    // per-slide image+picture-fill rels: dedup ref -> rId, never reuse rId1 (layout)
    const slideRefToRid = new Map<string, string>()
    let nextRid = 2
    for (const raw of blocks) {
      const b = raw as { kind?: string; mediaRef?: string; fill?: { kind?: string; mediaRef?: string } }
      if (b && b.kind === 'image' && typeof b.mediaRef === 'string' && mediaMap.has(b.mediaRef.trim())) {
        const ref = b.mediaRef.trim()
        if (!slideRefToRid.has(ref)) {
          slideRefToRid.set(ref, `rId${nextRid++}`)
        }
      }
      if (b && b.fill && b.fill.kind === 'picture' && typeof b.fill.mediaRef === 'string' && mediaMap.has(b.fill.mediaRef.trim())) {
        const ref = b.fill.mediaRef.trim()
        if (!slideRefToRid.has(ref)) {
          slideRefToRid.set(ref, `rId${nextRid++}`)
        }
      }
    }
    // slide background picture (bgMediaRef) — reuses the same media machinery: dedup rId + slide rels entry + ppt/media part
    const slideBgRef = typeof slide.bgMediaRef === 'string' ? slide.bgMediaRef.trim() : ''
    if (slideBgRef && mediaMap.has(slideBgRef)) {
      if (!slideRefToRid.has(slideBgRef)) {
        slideRefToRid.set(slideBgRef, `rId${nextRid++}`)
      }
    }
    // p:bg picture wins over solid colour (parseDeck precedence: blipFill paints over solidFill); no media available -> keep solid fill
    // ponytail: a:effectLst is empty-but-required on CT_BackgroundProperties; PowerPoint/WPS drop p:bg without it.
    let bgXml = `<p:bg><p:bgPr><a:solidFill><a:srgbClr val="${bgHex}"/></a:solidFill><a:effectLst/></p:bgPr></p:bg>`
    const bgRid = slideBgRef ? slideRefToRid.get(slideBgRef) : undefined
    if (bgRid) {
      bgXml = `<p:bg><p:bgPr><a:blipFill><a:blip r:embed="${bgRid}"/><a:stretch><a:fillRect/></a:stretch></a:blipFill><a:effectLst/></p:bgPr></p:bg>`
    }
    function buildXfrmXml(xEmu: number, yEmu: number, cxEmu: number, cyEmu: number, src: { rot?: number; flipH?: boolean; flipV?: boolean }): string {
      let attrs = ''
      if (typeof src.rot === 'number' && Number.isFinite(src.rot)) {
        const rot60 = Math.round(src.rot * 60000)
        attrs += ` rot="${rot60}"`
      }
      if (src.flipH === true) attrs += ` flipH="1"`
      if (src.flipV === true) attrs += ` flipV="1"`
      return `<a:xfrm${attrs}><a:off x="${xEmu}" y="${yEmu}"/><a:ext cx="${cxEmu}" cy="${cyEmu}"/></a:xfrm>`
    }
    function buildGeomXml(src: { geom?: string }, fallbackPrst: string): string {
      const prst = typeof src.geom === 'string' && src.geom.trim() !== '' ? src.geom.trim() : fallbackPrst
      return `<a:prstGeom prst="${xmlEscape(prst)}"><a:avLst/></a:prstGeom>`
    }
    function srgbWithAlpha(hex: string, alpha?: number): string {
      // Fill alpha is part of the deck's paint: dropping it turned a translucent cover wash into an
      // opaque colour block (a:alpha is 1/1000 of a percent, 100000 = opaque).
      if (typeof alpha === 'number' && Number.isFinite(alpha) && alpha >= 0 && alpha < 1) {
        return `<a:srgbClr val="${hex}"><a:alpha val="${Math.round(alpha * 100000)}"/></a:srgbClr>`
      }
      return `<a:srgbClr val="${hex}"/>`
    }
    /** Glyph paint (a:rPr fill). Gradient headlines live here, not in a shape fill. */
    function textFillXml(
      fill: { kind: string; color?: string; color2?: string; angle?: number; alpha?: number; alpha2?: number } | undefined,
      fallbackHex: string | null,
    ): string {
      if (fill && fill.kind === 'gradient') {
        const c1 = normalizeHex6OrNull(fill.color)
        if (c1) {
          const c2 = normalizeHex6OrNull(fill.color2) ?? c1
          const angDeg = typeof fill.angle === 'number' && Number.isFinite(fill.angle) ? fill.angle : 0
          return `<a:gradFill><a:gsLst><a:gs pos="0">${srgbWithAlpha(c1, fill.alpha)}</a:gs><a:gs pos="100000">${srgbWithAlpha(c2, fill.alpha2 ?? fill.alpha)}</a:gs></a:gsLst><a:lin ang="${Math.round(angDeg * 60000)}" scaled="1"/></a:gradFill>`
        }
      }
      if (fill && fill.kind === 'solid') {
        const c = normalizeHex6OrNull(fill.color)
        if (c) return `<a:solidFill>${srgbWithAlpha(c, fill.alpha)}</a:solidFill>`
      }
      return fallbackHex ? `<a:solidFill>${srgbWithAlpha(fallbackHex)}</a:solidFill>` : ''
    }
    function buildFillXml(src: { fill?: { kind: string; color?: string; color2?: string; angle?: number; mediaRef?: string; alpha?: number; alpha2?: number } }, ridMap: Map<string,string>): string {
      const f = src.fill as unknown as { kind: string; color?: string; color2?: string; angle?: number; mediaRef?: string; alpha?: number; alpha2?: number } | undefined
      if (!f || typeof f.kind !== 'string') return ''
      if (f.kind === 'solid') {
        const hex = normalizeHex6OrNull(f.color)
        if (!hex) return ''
        return `<a:solidFill>${srgbWithAlpha(hex, f.alpha)}</a:solidFill>`
      }
      if (f.kind === 'gradient') {
        const hex1 = normalizeHex6OrNull(f.color)
        if (!hex1) return ''
        const hex2 = normalizeHex6OrNull(f.color2)
        const c2 = hex2 ?? hex1
        const angDeg = typeof f.angle === 'number' && Number.isFinite(f.angle) ? f.angle : 0
        const ang = Math.round(angDeg * 60000)
        return `<a:gradFill><a:gsLst><a:gs pos="0">${srgbWithAlpha(hex1, f.alpha)}</a:gs><a:gs pos="100000">${srgbWithAlpha(c2, f.alpha2 ?? f.alpha)}</a:gs></a:gsLst><a:lin ang="${ang}" scaled="1"/></a:gradFill>`
      }
      if (f.kind === 'picture') {
        const ref = typeof f.mediaRef === 'string' ? f.mediaRef.trim() : ''
        const rid = ref ? ridMap.get(ref) : undefined
        if (!rid) return '<a:noFill/>'
        return `<a:blipFill><a:blip r:embed="${rid}"/><a:stretch><a:fillRect/></a:stretch></a:blipFill>`
      }
      if (f.kind === 'none') {
        return '<a:noFill/>'
      }
      return ''
    }
    function buildLineXml(src: { line?: { color?: string; width?: number; dash?: string; none?: boolean; alpha?: number } }): string {
      const l = src.line as unknown as { color?: string; width?: number; dash?: string; none?: boolean; alpha?: number } | undefined
      if (!l) return ''
      if (l.none === true) return '<a:ln><a:noFill/></a:ln>'
      const hasColor = normalizeHex6OrNull(l.color) != null
      const hasWidth = typeof l.width === 'number' && Number.isFinite(l.width) && l.width >= 0
      const hasDash = typeof l.dash === 'string' && l.dash.trim() !== ''
      const hasAlpha = typeof l.alpha === 'number' && Number.isFinite(l.alpha) && l.alpha >= 0 && l.alpha < 1
      if (!hasColor && !hasWidth && !hasDash && !hasAlpha) return ''
      let attrs = ''
      if (hasWidth) attrs += ` w="${Math.round((l.width as number) * 12700)}"`
      let inner = ''
      const hex = normalizeHex6OrNull(l.color)
      if (hex) inner += `<a:solidFill>${srgbWithAlpha(hex, l.alpha)}</a:solidFill>`
      if (hasDash) inner += `<a:prstDash val="${xmlEscape((l.dash as string).trim())}"/>`
      return `<a:ln${attrs}>${inner}</a:ln>`
    }
    function buildSpPr(xEmu: number, yEmu: number, cxEmu: number, cyEmu: number, src: { rot?: number; flipH?: boolean; flipV?: boolean; geom?: string; fill?: unknown; line?: unknown }, fallbackGeom: string, ridMap: Map<string,string>): string {
      const xfrm = buildXfrmXml(xEmu, yEmu, cxEmu, cyEmu, src)
      const geom = buildGeomXml(src as { geom?: string }, fallbackGeom)
      const fill = buildFillXml(src as { fill?: { kind: string; color?: string; color2?: string; angle?: number; mediaRef?: string } }, ridMap)
      const ln = buildLineXml(src as { line?: { color?: string; width?: number; dash?: string; none?: boolean; alpha?: number } })
      // PowerPoint defaults a missing fill to solid white — that paints over p:bg and looks like "only text".
      const fillXml = fill || '<a:noFill/>'
      return `<p:spPr>${xfrm}${geom}${fillXml}${ln}</p:spPr>`
    }
    let layoutShapesXml = ''
    let slideShapesXml = ''
    for (let bi = 0; bi < blocks.length; bi++) {
      const b = blocks[bi] as { x: number; y: number; w: number; h: number; lines: string[]; color?: string; size?: number; spc?: number; lnSpcPct?: number; textFill?: { kind: string; color?: string; color2?: string; angle?: number; alpha?: number; alpha2?: number }; kind?: string; latin?: string; ea?: string; paras?: { runs: { text: string; bold?: boolean; italic?: boolean; underline?: boolean; color?: string; size?: number; spc?: number; latin?: string; ea?: string; fill?: { kind: string; color?: string; color2?: string; angle?: number; alpha?: number; alpha2?: number } }[]; level?: number; bullet?: boolean; align?: string }[]; mediaRef?: string; alt?: string; table?: { rows: number; cols: number; cells: (string | null)[][] }; chartLabel?: string; fill?: { kind: string; color?: string; color2?: string; angle?: number; mediaRef?: string; alpha?: number; alpha2?: number }; line?: { color?: string; width?: number; dash?: string; none?: boolean; alpha?: number }; geom?: string; rot?: number; flipH?: boolean; flipV?: boolean }
      if (!b || typeof b.x !== 'number' || typeof b.y !== 'number' || typeof b.w !== 'number' || typeof b.h !== 'number') continue
      const xEmu = pctToEmuX(Math.max(0, Math.min(100, b.x)))
      const yEmu = pctToEmuY(Math.max(0, Math.min(100, b.y)))
      // Floor at 0.01%, not 1%. Once thin rules stopped being dropped, the 1% floor turned a 1px
      // divider (.divider on a 1080px canvas = 0.093% of the height) into ~7px - 11x too thick, and
      // exactly the kind of "close but wrong" a viewer notices. 0.01% still rounds to >=1 EMU.
      const cxEmu = pctToEmuCx(Math.max(0.01, Math.min(100, b.w)))
      const cyEmu = pctToEmuCy(Math.max(0.01, Math.min(100, b.h)))

      // image blocks
      if (b.kind === 'image') {
        const ref = typeof b.mediaRef === 'string' ? b.mediaRef.trim() : ''
        const rid = ref ? slideRefToRid.get(ref) : undefined
        if (rid && mediaMap.has(ref)) {
          const altAttr = typeof b.alt === 'string' && b.alt.trim() !== '' ? ` descr="${xmlEscape(b.alt)}"` : ''
          const picName = xmlEscape(`Image ${bi}`)
          slideShapesXml += `<p:pic><p:nvPicPr><p:cNvPr id="${bi + 2}" name="${picName}"${altAttr}/><p:cNvPicPr><a:picLocks noChangeAspect="1"/></p:cNvPicPr><p:nvPr/></p:nvPicPr><p:blipFill><a:blip r:embed="${rid}"/><a:stretch><a:fillRect/></a:stretch></p:blipFill><p:spPr><a:xfrm><a:off x="${xEmu}" y="${yEmu}"/><a:ext cx="${cxEmu}" cy="${cyEmu}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr></p:pic>`
          continue
        } else {
          // fallback placeholder text box carrying alt or ref
          const placeholderText = typeof b.alt === 'string' && b.alt.trim() !== '' ? b.alt : (ref || 'image')
          const esc = xmlEscape(placeholderText)
          const paras = `<a:p><a:r><a:rPr lang="en-US"/><a:t xml:space="preserve">${esc}</a:t></a:r></a:p>`
          const phSpPr = buildSpPr(xEmu, yEmu, cxEmu, cyEmu, b as { rot?: number; flipH?: boolean; flipV?: boolean; geom?: string; fill?: unknown; line?: unknown }, 'rect', slideRefToRid)
          slideShapesXml += `<p:sp><p:nvSpPr><p:cNvPr id="${bi + 2}" name="Image placeholder ${bi}"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>${phSpPr}<p:txBody><a:bodyPr/><a:lstStyle/>${paras}</p:txBody></p:sp>`
          continue
        }
      }

      // table blocks
      if (b.kind === 'table' && b.table && typeof b.table.rows === 'number' && typeof b.table.cols === 'number' && Array.isArray(b.table.cells)) {
        const rows = Math.max(0, Math.floor(b.table.rows))
        const cols = Math.max(0, Math.floor(b.table.cols))
        if (rows > 0 && cols > 0) {
          // ponytail: equal column widths from block width; row heights equal divisions of block height. Upgrade when per-column/row sizing metadata appears.
          const colW = Math.round(cxEmu / cols)
          let gridCols = ''
          for (let c = 0; c < cols; c++) {
            const w = c === cols - 1 ? cxEmu - colW * (cols - 1) : colW
            gridCols += `<a:gridCol w="${w}"/>`
          }
          const rowH = Math.round(cyEmu / rows)
          let trs = ''
          for (let r = 0; r < rows; r++) {
            const h = r === rows - 1 ? cyEmu - rowH * (rows - 1) : rowH
            let tcs = ''
            for (let c = 0; c < cols; c++) {
              const rawCell = b.table.cells[r]?.[c] ?? null
              let cellParas = ''
              if (typeof rawCell === 'string') {
                const esc = xmlEscape(rawCell)
                cellParas = `<a:p><a:r><a:rPr lang="en-US"/><a:t xml:space="preserve">${esc}</a:t></a:r></a:p>`
              } else {
                cellParas = `<a:p><a:r><a:rPr lang="en-US"/><a:t xml:space="preserve"></a:t></a:r></a:p>`
                // empty cell: ensure at least empty paragraph without "null" text
                // ponytail: null -> empty cell, not string "null"
              }
              // simplify tcPr handling — no borders/fills
              tcs += `<a:tc><a:txBody><a:bodyPr/><a:lstStyle/>${cellParas}</a:txBody><a:tcPr/></a:tc>`
            }
            trs += `<a:tr h="${h}">${tcs}</a:tr>`
          }
          slideShapesXml += `<p:graphicFrame><p:nvGraphicFramePr><p:cNvPr id="${bi + 2}" name="Table ${bi}"/><p:cNvGraphicFramePr><a:graphicFrameLocks noGrp="1"/></p:cNvGraphicFramePr><p:nvPr/></p:nvGraphicFramePr><p:xfrm><a:off x="${xEmu}" y="${yEmu}"/><a:ext cx="${cxEmu}" cy="${cyEmu}"/></p:xfrm><a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/table"><a:tbl><a:tblPr/><a:tblGrid>${gridCols}</a:tblGrid>${trs}</a:tbl></a:graphicData></a:graphic></p:graphicFrame>`
          continue
        }
        // fallthrough to text if table empty/malformed -> treat as zero-size skip
        continue
      }

      // chart placeholder
      if (b.kind === 'chart') {
        // ponytail: rounded-rectangle text shape carrying chartLabel; no chart parts fabricated (would be unopenable). Upgrade when real chart XML needed.
        const label = typeof b.chartLabel === 'string' && b.chartLabel.trim() !== '' ? b.chartLabel : (Array.isArray(b.lines) && b.lines.length > 0 ? b.lines[0] : 'chart')
        const esc = xmlEscape(label)
        const paras = `<a:p><a:r><a:rPr lang="en-US"/><a:t xml:space="preserve">${esc}</a:t></a:r></a:p>`
        const spPr = buildSpPr(xEmu, yEmu, cxEmu, cyEmu, b, 'roundRect', slideRefToRid)
        slideShapesXml += `<p:sp><p:nvSpPr><p:cNvPr id="${bi + 2}" name="Chart ${bi}"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>${spPr}<p:txBody><a:bodyPr/><a:lstStyle/>${paras}</p:txBody></p:sp>`
        continue
      }

      // text blocks (default)
      const blockLnSpc = typeof b.lnSpcPct === 'number' && Number.isFinite(b.lnSpcPct) && b.lnSpcPct > 0 ? Math.round(b.lnSpcPct) : undefined
      const blockLnSpcXml = blockLnSpc != null ? `<a:lnSpc><a:spcPct val="${blockLnSpc}"/></a:lnSpc>` : ''
      const useParas = (b.kind == null || b.kind === 'text') && Array.isArray(b.paras) && b.paras.length > 0
      let paras = ''
      if (useParas) {
        const blockColorHex = normalizeHex6OrNull(b.color)
        const blockSize = typeof b.size === 'number' && Number.isFinite(b.size) && b.size > 0 ? b.size : undefined
        const blockSpc = typeof b.spc === 'number' && Number.isFinite(b.spc) && b.spc !== 0 ? b.spc : undefined
        const blockLatin = typeof b.latin === 'string' && b.latin ? b.latin : undefined
        const blockEa = typeof b.ea === 'string' && b.ea ? b.ea : undefined
        for (const para of b.paras!) {
          const runs = Array.isArray(para.runs) ? para.runs : []
          let pPr = ''
          const hasLvl = typeof para.level === 'number' && Number.isInteger(para.level) && para.level >= 0
          const hasAlgn = para.align === 'l' || para.align === 'ctr' || para.align === 'r'
          const hasBullet = typeof para.bullet === 'boolean'
          const hasLnSpc = blockLnSpcXml !== ''
          if (hasLvl || hasAlgn || hasBullet || hasLnSpc) {
            let attrs = ''
            if (hasLvl) attrs += ` lvl="${para.level}"`
            if (hasAlgn) attrs += ` algn="${para.align}"`
            let inner = blockLnSpcXml
            if (para.bullet === true) inner += '<a:buChar char="•"/>'
            else if (para.bullet === false) inner += '<a:buNone/>'
            if (inner) pPr = `<a:pPr${attrs}>${inner}</a:pPr>`
            else pPr = `<a:pPr${attrs}/>`
          }
          let runsXml = ''
          for (const run of runs) {
            const text = typeof run.text === 'string' ? run.text : String(run.text ?? '')
            let rPrAttrs = ' lang="en-US"'
            if (run.bold) rPrAttrs += ' b="1"'
            if (run.italic) rPrAttrs += ' i="1"'
            if (run.underline) rPrAttrs += ' u="sng"'
            const runSize = typeof run.size === 'number' && Number.isFinite(run.size) && run.size > 0 ? run.size : blockSize
            if (runSize != null) rPrAttrs += ` sz="${Math.round(runSize * MODEL_PX_TO_PT_100)}"`
            const runSpc = typeof run.spc === 'number' && Number.isFinite(run.spc) ? run.spc : blockSpc
            if (typeof runSpc === 'number' && runSpc !== 0) rPrAttrs += ` spc="${Math.round(runSpc * MODEL_PX_TO_PT_100)}"`
            const runHex = normalizeHex6OrNull(run.color) ?? blockColorHex
            // Glyph paint order: run's own fill > block textFill > solid colour. A gradient run keeps
            // background-clip:text looking like the deck instead of a filled rectangle.
            const colorFill = textFillXml((run.fill ?? (b as { textFill?: { kind: string; color?: string; color2?: string; angle?: number; alpha?: number; alpha2?: number } }).textFill) as never, runHex)
            // Declared typefaces: without them PowerPoint substitutes its own default and a deck's
            // look shifts (a CJK deck ends up in the Latin body font).
            const runLatin = run.latin ?? blockLatin
            const runEa = run.ea ?? blockEa
            let fontTags = ''
            if (runLatin) fontTags += `<a:latin typeface="${xmlEscape(runLatin)}"/>`
            if (runEa) fontTags += `<a:ea typeface="${xmlEscape(runEa)}"/>`
            runsXml += textRunXml(text, rPrAttrs, `${colorFill}${fontTags}`)
          }
          if (runs.length === 0) {
            paras += `<a:p>${pPr}</a:p>`
          } else {
            paras += `<a:p>${pPr}${runsXml}</a:p>`
          }
        }
        if (paras === '') {
          paras = `<a:p><a:r><a:rPr lang="en-US"></a:rPr><a:t xml:space="preserve"></a:t></a:r></a:p>`
        }
      } else {
        const lines = Array.isArray(b.lines) ? b.lines : []
        const blockColorHex = normalizeHex6OrNull(b.color)
        const colorFill = textFillXml((b as { textFill?: { kind: string; color?: string; color2?: string; angle?: number; alpha?: number; alpha2?: number } }).textFill, blockColorHex)
        let sizeAttr = ''
        if (typeof b.size === 'number' && Number.isFinite(b.size) && b.size > 0) {
          sizeAttr = ` sz="${Math.round(b.size * MODEL_PX_TO_PT_100)}"`
        }
        // spc: deck tracking (a:rPr@spc is 1/100 pt). Without it a tightened heading measures
        // narrower than it renders and the pptx wraps the line.
        if (typeof b.spc === 'number' && Number.isFinite(b.spc) && b.spc !== 0) {
          sizeAttr += ` spc="${Math.round(b.spc * MODEL_PX_TO_PT_100)}"`
        }
        let fontTags = ''
        if (typeof b.latin === 'string' && b.latin) fontTags += `<a:latin typeface="${xmlEscape(b.latin)}"/>`
        if (typeof b.ea === 'string' && b.ea) fontTags += `<a:ea typeface="${xmlEscape(b.ea)}"/>`
        const pPrForLines = blockLnSpcXml ? `<a:pPr>${blockLnSpcXml}</a:pPr>` : ''
        if (lines.length === 0) {
          paras = `<a:p>${pPrForLines}${textRunXml('', ` lang="en-US"${sizeAttr}`, `${colorFill}${fontTags}`)}</a:p>`
        } else {
          for (const line of lines) {
            paras += `<a:p>${pPrForLines}${textRunXml(String(line), ` lang="en-US"${sizeAttr}`, `${colorFill}${fontTags}`)}</a:p>`
          }
        }
      }
      const spPr = buildSpPr(xEmu, yEmu, cxEmu, cyEmu, b, 'rect', slideRefToRid)
      const bodyPr = (b as { noWrap?: boolean }).noWrap ? TEXT_BODY_PR_NOWRAP : TEXT_BODY_PR
      const textShape = `<p:sp><p:nvSpPr><p:cNvPr id="${bi + 2}" name="Text ${bi}"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>${spPr}<p:txBody>${bodyPr}<a:lstStyle/>${paras}</p:txBody></p:sp>`
      if (decorIndices.has(bi)) layoutShapesXml += textShape
      else slideShapesXml += textShape
    }
    // this slide's own layout: its background decorations (or an invisible fallback when it has none)
    const layoutShapeXml = layoutShapesXml !== '' ? layoutShapesXml : FALLBACK_LAYOUT_SHAPE
    const layoutContent = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><p:sldLayout xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" type="blank" preserve="1"><p:cSld name="Blank"><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr>${layoutShapeXml}</p:spTree></p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sldLayout>`
    zip.file(`ppt/slideLayouts/slideLayout${si + 1}.xml`, layoutContent, noFolders)
    zip.file(
      `ppt/slideLayouts/_rels/slideLayout${si + 1}.xml.rels`,
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideMaster" Target="../slideMasters/slideMaster1.xml"/></Relationships>`,
      noFolders,
    )

    const slideContent = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"><p:cSld>${bgXml}<p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr>${slideShapesXml}</p:spTree></p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sld>`
    zip.file(`ppt/slides/slide${si + 1}.xml`, slideContent, noFolders)
    // slide rels: its own layout (slideLayoutN) + image rels (distinct ids, dedup per slide)
    let imageRelsXml = ''
    for (const [ref, rid] of slideRefToRid) {
      imageRelsXml += `<Relationship Id="${rid}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../media/${ref}"/>`
    }
    zip.file(
      `ppt/slides/_rels/slide${si + 1}.xml.rels`,
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout${si + 1}.xml"/>${imageRelsXml}</Relationships>`,
      noFolders,
    )
  }

  const buf = await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' })
  return Buffer.from(buf)
}
