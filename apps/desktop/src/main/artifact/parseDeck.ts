import { readFileSync } from 'fs'
import { refForBytes } from './pptxMedia'
// ponytail: unsupported shape types (cxnSp, alternateContent, oleObj) are ignored; only p:sp / p:pic / p:graphicFrame handled.
// Upgrade when decks need connectors or OLE.
import { pickFg, normalizeDeck, deckBlockLines } from './officeModel'
import type { DeckBlock, DeckFill, DeckModel, DeckRun, DeckSlide } from './officeModel'
import { buildClrMap, parseSlideSize, loadSlideDom, shapesOf, shapeBox, readShapeText, readShapeProps } from './deckXml'
import type { DeckCtx } from './deckXml'
import { readGraphicFrames, flattenGroups } from './deckFrame'
import { buildThemeColors, resolvePlaceholderBox, buildThemeFonts } from './deckInherit'
import type { ThemeFonts } from './deckInherit'
import { decodeXmlCharRefs } from './xmlCharRefs'

// ponytail: orchestrator caps — per-slide blocks and total slides. Truncation preserves head, drops tail.
// Upgrade when real decks exceed 200 blocks/slide or 500 slides (rare; virtualize or paginate).
const MAX_BLOCKS_PER_SLIDE = 200 // ponytail: ceiling 200 blocks/slide, upgrade when decks need more (paginate or raise)
const MAX_SLIDES = 500 // ponytail: ceiling 500 slides, upgrade when presentation exceeds (stream or paginate)

async function loadZip(abs: string, signal?: AbortSignal): Promise<import('jszip')> {
  signal?.throwIfAborted?.()
  const buf = readFileSync(abs)
  signal?.throwIfAborted?.()
  const { default: JSZipCtor } = await import('jszip')
  if (signal?.aborted) throw new DOMException('Aborted', 'AbortError')
  const p = (JSZipCtor as unknown as { loadAsync(b: Buffer): Promise<import('jszip')> }).loadAsync(buf)
  if (!signal) return p as unknown as Promise<import('jszip')>
  return new Promise<import('jszip')>((resolve, reject) => {
    const onAbort = () => reject(new DOMException('Aborted', 'AbortError'))
    signal.addEventListener('abort', onAbort, { once: true })
    p.then(
      (v) => {
        signal.removeEventListener('abort', onAbort)
        resolve(v)
      },
      (e) => {
        signal.removeEventListener('abort', onAbort)
        reject(e)
      },
    )
  })
}

function parseRels(xml: string): Map<string, string> {
  const map = new Map<string, string>()
  try {
    const doc = loadSlideDom(xml) as unknown as Document
    const all = allElementsDom(doc as unknown as ParentNode)
    for (const el of all) {
      if (localEl(el) !== 'Relationship') continue
      const id = getAttrEl(el, 'Id')
      const target = getAttrEl(el, 'Target')
      if (id && target) map.set(id, target)
    }
  } catch { /* broken rels XML — empty map (matches old regex no-match tolerance) */ }
  return map
}

function parseSldIdLst(xml: string): string[] {
  const out: string[] = []
  try {
    const doc = loadSlideDom(xml) as unknown as Document
    const all = allElementsDom(doc as unknown as ParentNode)
    const sldIds: Element[] = []
    for (const el of all) if (localEl(el) === 'sldId') sldIds.push(el)
    for (const el of sldIds) {
      const rid = getAttrEl(el, 'r:id')
      if (rid !== null) out.push(rid)
    }
    if (out.length === 0) {
      for (const el of sldIds) {
        const rid = getAttrEl(el, 'r:id') ?? getAttrEl(el, 'id')
        if (rid) out.push(rid)
      }
    }
  } catch { /* broken presentation XML — empty slide-id list */ }
  return out
}

function resolveZipTarget(raw: string, baseDir: string): string {
  let p = raw.trim()
  if (p.startsWith('/')) {
    // ponytail: absolute Target is package-root-relative — stripping '/' keeps sldIdLst order, not filename-sort fallback.
    // Upgrade when Targets use Windows separators or drive prefixes (not in OOXML spec).
    p = p.replace(/^\/+/, '')
    return p
  }
  if (p.startsWith('ppt/')) return p
  const joined = baseDir ? `${baseDir}/${p}` : p
  const parts = joined.split('/')
  const stack: string[] = []
  for (const seg of parts) {
    if (seg === '..') stack.pop()
    else if (seg === '.' || seg === '') continue
    else stack.push(seg)
  }
  return stack.join('/')
}

function normalizeHex6(v: string | null | undefined): string {
  if (!v) return 'FFFFFF'
  const h = v.replace(/^#/, '').toUpperCase()
  if (/^[0-9A-F]{6}$/.test(h)) return h
  return 'FFFFFF'
}

// A run/shape typeface is either a literal family or a theme slot reference (`+mj-lt` = theme major
// latin, `+mn-ea` = minor east-asian, etc. — see ECMA-376 a:fontScheme). Resolve the slot through the
// theme font scheme; a literal passes through; an unknown `+token` resolves to nothing rather than
// being mistaken for a family name. Absent theme => absent family (PowerPoint then picks its default).
const THEME_FONT_SLOT: Record<string, keyof ThemeFonts> = {
  '+mj-lt': 'major', '+mn-lt': 'minor',
  '+mj-ea': 'majorEa', '+mn-ea': 'minorEa',
  '+mj-cs': 'majorCs', '+mn-cs': 'minorCs',
}
function resolveTypeface(raw: string | null | undefined, fonts: ThemeFonts | null | undefined): string | undefined {
  if (raw == null) return undefined
  const v = raw.trim()
  if (!v) return undefined
  if (v.charAt(0) !== '+') return v
  const slot = THEME_FONT_SLOT[v]
  if (!slot) return undefined
  const fam = fonts?.[slot]
  return fam && fam.trim() ? fam.trim() : undefined
}

function extractBgFromXml(xml: string): string | null {
  const bgRe = /<p:bg\b[^>]*>([\s\S]*?)<\/p:bg>/g
  let m: RegExpExecArray | null
  while ((m = bgRe.exec(xml))) {
    const inner = m[1]
    const c = /<a:srgbClr[^>]*val="([0-9A-Fa-f]{6})"/.exec(inner)?.[1]
    if (c) return c.toUpperCase()
  }
  return null
}
function extractBgEmbedFromXml(xml: string | null | undefined): string | null {
  if (!xml || typeof xml !== 'string') return null
  try {
    const doc = loadSlideDom(xml) as unknown as Document
    // ponytail: slide bg picture reused from blipFill path — r:embed resolved via same imgRelMap as shape fills; stretch/tile modes ignored (cover assumed).
    const all = allElementsDom(doc as unknown as ParentNode)
    for (const el of all) {
      if (localEl(el) !== 'bg') continue
      // p:bg -> p:bgPr -> a:blipFill -> a:blip (r:embed), same pattern as readShapeProps blipFill handling
      const bgDescendants = allElementsDom(el as unknown as ParentNode)
      for (const d of bgDescendants) {
        if (localEl(d) !== 'blip') continue
        const emb = getAttrEl(d, 'r:embed') ?? getAttrEl(d, 'embed')
        if (emb) return emb
      }
    }
    return null
  } catch { return null }
}

// local helper for namespace-robust DOM walks (mirrors deckXml/deckFrame)
function localEl(el: Element): string {
  const t = ((el as unknown as { localName?: string }).localName ?? (el as unknown as { tagName?: string }).tagName ?? '') as string
  const idx = t.indexOf(':')
  return idx >= 0 ? t.slice(idx + 1) : t
}
function getAttrEl(el: Element, name: string): string | null { return el.getAttribute(name) }
function wEmuForPic(ctx: DeckCtx): number {
  const c = ctx as unknown as Record<string, number>
  return c.slideWEmu ?? c.slideWidthEmu ?? c.widthEmu ?? c.cx ?? 12192000
}
function hEmuForPic(ctx: DeckCtx): number {
  const c = ctx as unknown as Record<string, number>
  const h = c.slideHEmu ?? c.slideHeightEmu ?? c.heightEmu ?? c.cy ?? 6858000
  return h
}

function allElementsDom(root: ParentNode): Element[] {
  const out: Element[] = []
  const docEl = (root as unknown as Document).documentElement ?? (root as Element)
  const stack: Element[] = docEl ? [docEl as Element] : []
  if (stack.length === 0) {
    for (const c of Array.from((root as Element).children ?? [])) stack.push(c as Element)
  }
  while (stack.length) {
    const cur = stack.pop()!
    out.push(cur)
    const kids = Array.from(cur.children ?? []) as Element[]
    for (let i = kids.length - 1; i >= 0; i--) stack.push(kids[i])
  }
  return out
}

// Speaker notes live in a SEPARATE part (`ppt/notesSlides/notesSlideN.xml`) reached through the
// slide's own rels — never through `p:sldIdLst`. Only the notes body placeholder counts: the
// slide-image / slide-number / header / footer / date placeholders are PowerPoint chrome and their
// literal text (`a:fld` slide numbers) is not something the author wrote. Paragraphs join with \n.
const NOTES_CHROME_PH = new Set(['sldImg', 'sldNum', 'hdr', 'ftr', 'dt'])
function readNotesText(xml: string): string {
  try {
    const doc = loadSlideDom(xml) as unknown as Document
    const out: string[] = []
    for (const el of allElementsDom(doc as unknown as ParentNode)) {
      if (localEl(el) !== 'sp') continue
      let body = false
      for (const c of Array.from(el.children)) if (localEl(c as Element) === 'txBody') { body = true; break }
      if (!body) continue
      // this shape's OWN ph type (p:nvSpPr > p:nvPr > p:ph@type)
      let phType: string | null = null
      for (const holder of Array.from(el.children)) {
        if (localEl(holder as Element) !== 'nvSpPr') continue
        for (const nvPr of Array.from((holder as Element).children)) {
          if (localEl(nvPr as Element) !== 'nvPr') continue
          for (const ph of Array.from((nvPr as Element).children)) {
            if (localEl(ph as Element) === 'ph') phType = getAttrEl(ph as Element, 'type')
          }
        }
      }
      if (phType != null && NOTES_CHROME_PH.has(phType)) continue
      const paras: string[] = []
      let cur: string | null = null
      for (const d of allElementsDom(el as unknown as ParentNode)) {
        const ln = localEl(d)
        if (ln === 'p') { if (cur != null) paras.push(cur); cur = '' }
        else if (ln === 't' && cur != null) cur += d.textContent ?? ''
      }
      if (cur != null) paras.push(cur)
      for (const p of paras) { const t = p.trim(); if (t) out.push(t) }
    }
    return out.join('\n')
  } catch { return '' }
}

// A cell anchor (xdr:oneCellAnchor / xdr:twoCellAnchor) names a cell of the slide's own table, so the
// cell's EMU origin comes from that table: the graphicFrame's own p:xfrm/a:off places the table on the
// slide, a:tblGrid/a:gridCol/@w is each column's width and a:tr/@h each row's height, and the cumulative
// sum of the preceding widths/heights is the cell's top-left *relative to the table*. Without a table
// there is no grid to map a cell index into — such an anchor must not pretend to sit at (0,0).
// A slide may carry SEVERAL tables (two Excel pastes), so the frame is chosen by the caller — the one
// closest before the anchor — and only the arithmetic lives here.
type TableGrid = { cols: number[]; rows: number[]; originX: number; originY: number }
function readTableGrid(frame: Element): TableGrid | null {
  try {
    let tbl: Element | null = null
    // the table this frame owns: its a:tbl descendant (never a table from another frame)
    for (const el of allElementsDom(frame as unknown as ParentNode)) {
      if (localEl(el) === 'tbl') { tbl = el; break }
    }
    if (tbl) {
      const cols: number[] = []
      const rows: number[] = []
      const kids = Array.from(tbl.children) as Element[]
      const grid = kids.find((c) => localEl(c) === 'tblGrid')
      if (grid) {
        for (const gc of Array.from(grid.children) as Element[]) {
          if (localEl(gc) !== 'gridCol') continue
          const w = Number(getAttrEl(gc, 'w'))
          cols.push(Number.isFinite(w) && w > 0 ? w : 0)
        }
      }
      if (cols.length === 0) return null
      for (const tr of kids) {
        if (localEl(tr) !== 'tr') continue
        const h = Number(getAttrEl(tr, 'h'))
        // a:tr/@h may be absent: OOXML then keeps the previous row's height (0 before the first row).
        // Never NaN — a NaN would poison the percent math downstream.
        rows.push(Number.isFinite(h) && h > 0 ? h : (rows.length > 0 ? rows[rows.length - 1] : 0))
      }
      // the table itself need not sit at the slide origin: p:xfrm/a:off holds its top-left in EMU.
      // Cell anchors are relative to the table, so without this a table at (2cm,3cm) still puts every
      // image at the slide's top-left corner.
      let originX = 0
      let originY = 0
      const xfrm = Array.from(frame.children).find((c) => localEl(c as Element) === 'xfrm') as Element | undefined
      const offEl = xfrm ? Array.from(xfrm.children).find((c) => localEl(c as Element) === 'off') as Element | undefined : undefined
      if (offEl) {
        const ox = Number(getAttrEl(offEl, 'x'))
        const oy = Number(getAttrEl(offEl, 'y'))
        if (Number.isFinite(ox)) originX = ox
        if (Number.isFinite(oy)) originY = oy
      }
      return { cols, rows, originX, originY }
    }
    return null
  } catch { return null }
}

type PicInfo = { el: Element; boxPct: { x: number; y: number; w: number; h: number } | null; embed: string | null; alt: string | null }
function collectPics(doc: Document, ctx: DeckCtx, relMap: Map<string, string>): PicInfo[] {
  const out: PicInfo[] = []
  const all = allElementsDom(doc as unknown as ParentNode)
  // A cell anchor maps against the CLOSEST PRECEDING p:graphicFrame that owns an a:tbl: PowerPoint emits
  // an Excel paste's xdr anchor right after the graphicFrame carrying the table, so document order is the
  // disambiguator when a slide holds more than one table. One walk records the last table frame seen (a
  // frame's a:tbl is a descendant, hence reached before any anchor the frame owns); the grid arithmetic
  // runs lazily, once per table frame actually consulted.
  let lastTableFrame: Element | null = null
  const gridCache = new Map<Element, TableGrid | null>()
  const gridForFrame = (frame: Element | null): TableGrid | null => {
    if (!frame) return null
    let g = gridCache.get(frame)
    if (g === undefined) { g = readTableGrid(frame); gridCache.set(frame, g) }
    return g
  }
  for (const el of all) {
    if (localEl(el) === 'tbl') {
      let f: Element | null = el.parentElement
      while (f && localEl(f) !== 'graphicFrame') f = f.parentElement
      if (f) lastTableFrame = f
    }
    if (localEl(el) !== 'pic') continue
    // skip pics inside groups — handled via flattenGroups? flattenGroups includes pic. To avoid double, skip those inside grpSp.
    let anc: Element | null = el.parentElement
    let insideGrp = false
    while (anc) { if (localEl(anc) === 'grpSp') { insideGrp = true; break } anc = anc.parentElement }
    if (insideGrp) continue

    // alt from cNvPr descr
    let alt: string | null = null
    // find cNvPr descendant of pic
    for (const c of allElementsDom(el as unknown as ParentNode)) {
      if (localEl(c) === 'cNvPr') {
        const d = getAttrEl(c, 'descr')
        if (d != null && d !== '') alt = d
        break
      }
    }
    // embed (linkedom keeps prefix in attr name: r:embed)
    let embed: string | null = null
    for (const c of allElementsDom(el as unknown as ParentNode)) {
      if (localEl(c) === 'blip') {
        const e = getAttrEl(c, 'embed') ?? getAttrEl(c, 'r:embed')
        if (e) { embed = e; break }
      }
    }
    // box: search for spPr/xfrm/off/ext or xfrm directly
    let box: { x: number; y: number; w: number; h: number } | null = null
    try {
      // collect off/ext similar to deckXml: find spPr or xfrm
      let xfrm: Element | null = null
      for (const c of allElementsDom(el as unknown as ParentNode)) {
        if (localEl(c) === 'xfrm') { xfrm = c; break }
      }
      if (xfrm) {
        let off: Element | null = null
        let ext: Element | null = null
        for (const ch of Array.from(xfrm.children)) {
          const ln = localEl(ch as Element)
          if (ln === 'off') off = ch as Element
          if (ln === 'ext') ext = ch as Element
        }
        // also try descendant if direct missing
        if (!off || !ext) {
          for (const d of allElementsDom(xfrm as unknown as ParentNode)) {
            const ln = localEl(d)
            if (!off && ln === 'off') off = d
            if (!ext && ln === 'ext') ext = d
          }
        }
        if (off && ext) {
          const xs = getAttrEl(off, 'x'); const ys = getAttrEl(off, 'y')
          const cxs = getAttrEl(ext, 'cx'); const cys = getAttrEl(ext, 'cy')
          if (xs != null && ys != null && cxs != null && cys != null) {
            const x = parseInt(xs, 10); const y = parseInt(ys, 10); const cx = parseInt(cxs, 10); const cy = parseInt(cys, 10)
            if (Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(cx) && Number.isFinite(cy) && cx > 0 && cy > 0) {
              const w = (ctx as unknown as Record<string, number>).slideWEmu ?? (ctx as unknown as Record<string, number>).slideWidthEmu ?? (ctx as unknown as Record<string, number>).widthEmu ?? 12192000
              const h = (ctx as unknown as Record<string, number>).slideHEmu ?? (ctx as unknown as Record<string, number>).slideHeightEmu ?? (ctx as unknown as Record<string, number>).heightEmu ?? 6858000
              const wNum = typeof w === 'number' && w > 0 ? w : 12192000
              const hNum = typeof h === 'number' && h > 0 ? h : 6858000
              box = { x: (x / wNum) * 100, y: (y / hNum) * 100, w: (cx / wNum) * 100, h: (cy / hNum) * 100 }
            }
          }
        }
      }
      // ponytail: cell-grid positions map to EMU through the slide's own a:tbl grid (see readTableGrid);
      // a slide without a table has no grid, so the anchor stays unresolved and fallbackGeom applies.
      if (!box) {
        let anchor: Element | null = el.parentElement
        while (anchor && !['oneCellAnchor', 'twoCellAnchor'].includes(localEl(anchor))) anchor = anchor.parentElement
        if (anchor) {
          const from = Array.from(anchor.children).find((n) => localEl(n as Element) === 'from') as Element | undefined
          const to = Array.from(anchor.children).find((n) => localEl(n as Element) === 'to') as Element | undefined
          const ext = Array.from(anchor.children).find((n) => localEl(n as Element) === 'ext') as Element | undefined
          let sameCell = true
          if (localEl(anchor) === 'twoCellAnchor') {
            const coord = (node?: Element) => node ? ['col', 'row'].map((tag) => Array.from(node.children).find((n) => localEl(n as Element) === tag)?.textContent?.trim() ?? '').join(':') : ''
            sameCell = !!from && !!to && coord(from) === coord(to)
          }
          if (sameCell && ext) {
            const cx = Number(getAttrEl(ext, 'cx')); const cy = Number(getAttrEl(ext, 'cy'))
            const off = from?.children
            const pick = (tag: string): string | undefined => off ? Array.from(off).find((n) => localEl(n as Element) === tag)?.textContent ?? undefined : undefined
            const col = Number(pick('col'))
            const row = Number(pick('row'))
            const colOffRaw = Number(pick('colOff') ?? 0)
            const rowOffRaw = Number(pick('rowOff') ?? 0)
            const colOff = Number.isFinite(colOffRaw) ? colOffRaw : 0
            const rowOff = Number.isFinite(rowOffRaw) ? rowOffRaw : 0
            const cellIdx = (v: number): number => Number.isFinite(v) ? Math.max(0, Math.trunc(v)) : 0
            const sumBefore = (list: number[], idx: number): number => {
              let s = 0
              for (let i = 0; i < idx && i < list.length; i++) s += list[i]
              return s
            }
            const grid = gridForFrame(lastTableFrame)
            if (!grid) {
              // no table before this anchor: never invent (0,0) — leave box null so fallbackGeom places it
              console.warn('[parseDeck] cell anchor without a table grid; using fallback geometry')
            } else if (Number.isFinite(cx) && cx > 0 && Number.isFinite(cy) && cy > 0) {
              const x = grid.originX + sumBefore(grid.cols, cellIdx(col)) + colOff
              const y = grid.originY + sumBefore(grid.rows, cellIdx(row)) + rowOff
              if (Number.isFinite(x) && Number.isFinite(y)) {
                box = { x: (x / wEmuForPic(ctx)) * 100, y: (y / hEmuForPic(ctx)) * 100, w: (cx / wEmuForPic(ctx)) * 100, h: (cy / hEmuForPic(ctx)) * 100 }
              }
            }
          } else if (localEl(anchor) === 'twoCellAnchor') {
            console.warn('[parseDeck] twoCellAnchor spans multiple cells; image geometry uses fallback')
          }
        }
      }
    } catch { box = null }
    out.push({ el, boxPct: box, embed, alt })
  }
  return out
}

function fallbackGeom(i: number): { x: number; y: number; w: number; h: number } {
  const y = 6 + i * 12
  return { x: 8, y: y > 88 ? 88 : y, w: 84, h: 8 }
}

export async function parseDeck(abs: string, signal?: AbortSignal): Promise<DeckModel | null> {
  try {
    signal?.throwIfAborted?.()
    const zip = await loadZip(abs, signal)
    signal?.throwIfAborted?.()

    const presFile = zip.file('ppt/presentation.xml')
    if (!presFile) return null
    const presXml = await presFile.async('string')
    signal?.throwIfAborted?.()

    const { width, height } = parseSlideSize(presXml)
    const wEmu = Math.round(width * 914400 / 96)
    const hEmu = Math.round(height * 914400 / 96)
    const baseCtx: DeckCtx = { slideWEmu: wEmu, slideHEmu: hEmu, slideWidthEmu: wEmu, slideHeightEmu: hEmu, widthEmu: wEmu, heightEmu: hEmu, cx: wEmu, cy: hEmu }

    // theme once (+ clrMap from first slide master — ponytail: only slideMaster1.xml, upgrade when decks need N masters)
    let theme: Map<string, string> | undefined
    let clrMap: Map<string, string> | undefined
    let themeFonts: ThemeFonts | undefined
    try {
      const tf = zip.file('ppt/theme/theme1.xml')
      if (tf) {
        const themeXml = await tf.async('string')
        theme = buildThemeColors(themeXml)
        themeFonts = buildThemeFonts(themeXml)
      }
    } catch { theme = undefined; themeFonts = undefined }
    try {
      const mf = zip.file('ppt/slideMasters/slideMaster1.xml')
      if (mf) {
        const masterXml = await mf.async('string')
        clrMap = buildClrMap(masterXml)
      }
    } catch { clrMap = undefined }
    const ctxWithTheme: DeckCtx = (theme || clrMap) ? { ...baseCtx, theme, clrMap } : baseCtx

    const sldIds = parseSldIdLst(presXml)
    let relMap = new Map<string, string>()
    const relsFile = zip.file('ppt/_rels/presentation.xml.rels')
    if (relsFile) {
      const relsXml = await relsFile.async('string')
      relMap = parseRels(relsXml)
    }

    let slideTargets: string[] = []
    if (sldIds.length > 0) {
      for (const rid of sldIds) {
        const tgt = relMap.get(rid)
        if (!tgt) continue
        // skip notesSlides by type? old parser didn't filter but keep guard: if target contains notesSlide skip
        if (/notesSlide/i.test(tgt)) continue
        let full = resolveZipTarget(tgt, 'ppt')
        slideTargets.push(full)
      }
    }
    if (slideTargets.length === 0) {
      slideTargets = Object.keys(zip.files)
        .filter((n) => /^ppt\/slides\/slide\d+\.xml$/i.test(n))
        .sort((a, b) => {
          const na = Number(/slide(\d+)\.xml/i.exec(a)?.[1] ?? 0)
          const nb = Number(/slide(\d+)\.xml/i.exec(b)?.[1] ?? 0)
          return na - nb
        })
    }
    if (slideTargets.length === 0) return null
    // ponytail: total slide cap 500 — truncate tail preserves head order.
    // Upgrade when decks exceed 500 slides: stream or paginate.
    if (slideTargets.length > MAX_SLIDES) { console.warn(`[parseDeck] truncated ${slideTargets.length - MAX_SLIDES} slides exceeding MAX_SLIDES=${MAX_SLIDES}`); slideTargets = slideTargets.slice(0, MAX_SLIDES) }

    const slides: DeckSlide[] = []
    // one slot per slide, `''` when the slide has no notesSlide (keeps the array slide-aligned)
    const notesList: string[] = []
    for (let idx = 0; idx < slideTargets.length; idx++) {
      signal?.throwIfAborted?.()
      const target = slideTargets[idx]
      let slideNote = ''
      try {
        const file = zip.file(target)
        if (!file) continue
        const slideXml = await file.async('string')
        signal?.throwIfAborted?.()

        // bg with slide->layout->master fallback
        let bg: string | null = extractBgFromXml(slideXml)
        let layoutXml: string | null = null
        let masterXml: string | null = null
        let layoutFull: string | null = null
        let masterFull: string | null = null
        try {
          const slideDir = target.slice(0, target.lastIndexOf('/'))
          const slideBase = target.slice(target.lastIndexOf('/') + 1)
          const relPath = `${slideDir}/_rels/${slideBase}.rels`
          const relFile = zip.file(relPath)
          if (relFile) {
            const relXml = await relFile.async('string')
            let layoutTarget: string | null = null
            const layoutRe = /<Relationship\b[^>]*Type="[^"]*slideLayout[^"]*"[^>]*Target="([^"]*)"/g
            let lm: RegExpExecArray | null
            while ((lm = layoutRe.exec(relXml))) { layoutTarget = lm[1]; break }
            if (!layoutTarget) {
              const map2 = parseRels(relXml)
              for (const [, tgt] of map2) if (/slideLayout/i.test(tgt)) { layoutTarget = tgt; break }
            }
            if (layoutTarget) {
              layoutFull = resolveZipTarget(layoutTarget, slideDir)
              const lf = zip.file(layoutFull)
              if (lf) {
                layoutXml = await lf.async('string')
                if (!bg) bg = extractBgFromXml(layoutXml)
                if (!bg) {
                  const layoutDir = layoutFull.slice(0, layoutFull.lastIndexOf('/'))
                  const layoutBase = layoutFull.slice(layoutFull.lastIndexOf('/') + 1)
                  const layoutRelPath = `${layoutDir}/_rels/${layoutBase}.rels`
                  const mrf = zip.file(layoutRelPath)
                  if (mrf) {
                    const mRelXml = await mrf.async('string')
                    let masterTarget: string | null = null
                    const masterRe = /<Relationship\b[^>]*Type="[^"]*slideMaster[^"]*"[^>]*Target="([^"]*)"/g
                    let mm: RegExpExecArray | null
                    while ((mm = masterRe.exec(mRelXml))) { masterTarget = mm[1]; break }
                    if (masterTarget) {
                      masterFull = resolveZipTarget(masterTarget, layoutDir)
                      const mf = zip.file(masterFull)
                      if (mf) {
                        masterXml = await mf.async('string')
                        if (!bg) bg = extractBgFromXml(masterXml)
                      }
                    }
                  }
                }
              }
            }
          }
        } catch { /* ignore bg fallback errors */ }

        // bg picture: p:bg p:bgPr a:blipFill -> r:embed, resolved via same rel machinery as shape blipFill. Picture wins over colour — PowerPoint paints picture over fill.
        let bgEmbed: string | null = extractBgEmbedFromXml(slideXml)
        if (!bgEmbed && layoutXml) bgEmbed = extractBgEmbedFromXml(layoutXml)
        if (!bgEmbed && masterXml) bgEmbed = extractBgEmbedFromXml(masterXml)
        const bgHex = normalizeHex6(bg)
        const fg = pickFg(bgHex)

        let doc: Document
        try {
          doc = loadSlideDom(slideXml) as unknown as Document
        } catch {
          // ponytail: garbage slide XML skipped — slide becomes empty-content slide, never aborts deck.
          // Upgrade when needing diagnostics: surface per-slide error list.
          slides.push({ bg: bgHex, fg, blocks: [] })
          notesList.push(slideNote)
          continue
        }

        // build ctxSlide with rels for picture fills (blipFill)
        const ctxSlide: DeckCtx = (() => {
          // imgRelMap not yet built — start without, update after collect; but first need doc for imgRelMap.
          // So init with theme, rels added later via mutable update below.
          return ctxWithTheme
        })()

        // Collect image rel map for this slide (used also for picture fills)
        let imgRelMap = new Map<string, string>()
        try {
          const slideDir = target.slice(0, target.lastIndexOf('/'))
          const slideBase = target.slice(target.lastIndexOf('/') + 1)
          const relPath = `${slideDir}/_rels/${slideBase}.rels`
          const rf = zip.file(relPath)
          if (rf) {
            const rx = await rf.async('string')
            const re = /<Relationship\b[^>]*>/g
            let m: RegExpExecArray | null
            while ((m = re.exec(rx))) {
              const tag = m[0]
              const id = /Id="([^"]*)"/.exec(tag)?.[1]
              const tgt = /Target="([^"]*)"/.exec(tag)?.[1]
              if (id && tgt) imgRelMap.set(id, tgt)
            }
          }
        } catch { imgRelMap = new Map() }
        // attach rels to ctxSlide for blipFill picture fills (readShapeProps resolves embed->target)
        ;(ctxSlide as DeckCtx).rels = imgRelMap

        // speaker notes: the slide's own rels are the only route to `ppt/notesSlides/notesSlideN.xml`
        // (the notesSlide part is not in `p:sldIdLst`, which is why the slide-target loop skips it).
        try {
          const slideDir = target.slice(0, target.lastIndexOf('/'))
          for (const [, tgt] of imgRelMap) {
            if (!/notesSlide/i.test(tgt)) continue
            const noteFile = zip.file(resolveZipTarget(tgt, slideDir))
            if (!noteFile) continue
            slideNote = readNotesText(await noteFile.async('string'))
            break
          }
        } catch { slideNote = '' }

        // ── layout/master shape merge (z-order: master bottom, layout middle, slide top) ──
        {
          const SHAPE_TAGS = new Set(['sp', 'pic', 'graphicFrame', 'grpSp', 'cxnSp'])
          let synth = 0
          // master/layout shapes carrying p:ph are placeholders: PowerPoint never renders their prompt
          // text ("Click to edit Master title style") in the slideshow (E5), but the shape itself is
          // part of the master's visual design — a filled/texted placeholder must keep its fill, line,
          // blipFill and geometry, only the prompt text goes. Dropping the whole shape (and, because the
          // old scan was a whole-subtree DFS, every sibling in a p:grpSp that contained any p:ph) lost
          // master visuals. Only the shape's OWN p:nvPr > p:ph counts, resolved against xmlns bindings:
          // a whole-subtree local-name scan also dropped deco shapes with a foreign <x:ph/> descendant (E5 review).
          const P_NS = 'http://schemas.openxmlformats.org/presentationml/2006/main'
          const nsOfPrefix = (el: Element, prefix: string): string | null => {
            const attr = prefix ? `xmlns:${prefix}` : 'xmlns'
            let cur: Element | null = el
            while (cur) {
              const v = cur.getAttribute(attr)
              if (v != null) return v
              cur = cur.parentElement
            }
            return null
          }
          // The placeholder edge is the shape's OWN nv<X>Pr > nvPr > ph (never a nested group's), so a
          // group is judged by each child shape, not by a descendant placeholder anywhere beneath it.
          const isOwnPlaceholder = (shape: Element): boolean => {
            for (const nvHolder of Array.from(shape.children)) {
              const hln = localEl(nvHolder as Element)
              if (hln.slice(0, 2) !== 'nv' || !/Pr$/.test(hln)) continue
              for (const nvPr of Array.from((nvHolder as Element).children)) {
                if (localEl(nvPr as Element) !== 'nvPr') continue
                for (const ph of Array.from((nvPr as Element).children)) {
                  if (localEl(ph as Element) !== 'ph') continue
                  const raw = ((ph as unknown as { localName?: string }).localName ?? (ph as unknown as { tagName?: string }).tagName ?? '') as string
                  const colon = raw.indexOf(':')
                  const ns = nsOfPrefix(ph as Element, colon < 0 ? '' : raw.slice(0, colon))
                  if (ns == null || ns === P_NS) return true
                }
              }
            }
            return false
          }
          // Blank the literal prompt text on a placeholder (its own p:txBody > a:t nodes) while keeping
          // p:spPr (fill/line/geom/blipFill) and the paragraph/run formatting, so the shape still renders
          // without the prompt. Empty-text paragraphs are dropped by readShapeText, so no prompt leaks.
          const stripPlaceholderPrompt = (shape: Element): void => {
            let tx: Element | null = null
            for (const c of Array.from(shape.children)) if (localEl(c as Element) === 'txBody') { tx = c as Element; break }
            if (!tx) return
            const stack: Element[] = [tx]
            while (stack.length) {
              const cur = stack.pop()!
              if (localEl(cur) === 't') { cur.textContent = ''; continue }
              for (const c of Array.from(cur.children)) stack.push(c as Element)
            }
          }
          // Strip prompts from a merged shape, recursing through groups so non-placeholder siblings inside
          // a p:grpSp survive instead of the group being dropped wholesale.
          const stripPromptsInShape = (shape: Element): void => {
            if (isOwnPlaceholder(shape)) stripPlaceholderPrompt(shape)
            if (localEl(shape) === 'grpSp') {
              for (const c of Array.from(shape.children)) {
                const cln = localEl(c as Element)
                if (SHAPE_TAGS.has(cln)) stripPromptsInShape(c as Element)
              }
            }
          }
          const collectRelsSync = (xml: string): Map<string, string> => {
            const m = new Map<string, string>()
            const re = /<Relationship\b[^>]*>/g
            let mm: RegExpExecArray | null
            while ((mm = re.exec(xml))) {
              const tag = mm[0]
              const id = /Id="([^"]*)"/.exec(tag)?.[1]
              const tgt = /Target="([^"]*)"/.exec(tag)?.[1]
              if (id && tgt) m.set(id, tgt)
            }
            return m
          }
          // peek whether a shape is content-bearing (text or visible fill/line); invisible dummies (noFill+no text) from pptxOoxml layout template are skipped
          const isInvisibleDummy = (el: Element): boolean => {
            try {
              // has any non-whitespace a:t ?
              let hasText = false
              const stack: Element[] = [el]
              while (stack.length) {
                const cur = stack.pop()!
                if (localEl(cur) === 't' && (cur.textContent ?? '').trim()) { hasText = true; break }
                for (const c of Array.from(cur.children)) stack.push(c as Element)
              }
              if (hasText) return false
              // check spPr fill/line — no visible fill/line => dummy
              const spPr = (() => { for (const c of Array.from(el.children)) if (localEl(c as Element) === 'spPr') return c as Element; return null })()
              if (!spPr) return true
              let hasSolid=false, hasGrad=false, hasBlip=false, hasNoFill=false, hasLine=false
              for (const c of Array.from(spPr.children)) {
                const ln = localEl(c as Element)
                if (ln==='solidFill') hasSolid=true
                if (ln==='gradFill') hasGrad=true
                if (ln==='blipFill') hasBlip=true
                if (ln==='noFill') hasNoFill=true
                if (ln==='ln') {
                  // ln with solidFill counts as visible line
                  for (const cc of Array.from((c as Element).children)) {
                    const l2 = localEl(cc as Element)
                    if (l2==='solidFill' || l2==='gradFill') hasLine=true
                  }
                }
              }
              if (hasSolid || hasGrad || hasBlip || hasLine) return false
              return true
            } catch { return false }
          }
          // We need to async-read the _rels files for layout/master. Use a small async helper inline.
          // To keep this block synchronous-looking, we do the async work via inline awaits inside an IIFE try.
          // Instead, handle master and layout sequentially with awaits (block is not async arrow but we are in async for-loop, so await is allowed).
          let _spTreeForMerge: Element | null = null
          try {
            const all = allElementsDom(doc as unknown as ParentNode)
            for (const e of all) if (localEl(e) === 'spTree') { _spTreeForMerge = e as Element; break }
            if (!_spTreeForMerge) _spTreeForMerge = doc.documentElement as Element
          } catch { _spTreeForMerge = doc.documentElement as Element }
          const spTreeMerge = _spTreeForMerge
          if (spTreeMerge) {
            const anchor: ChildNode | null = spTreeMerge.firstChild as ChildNode | null
            const sources: Array<{ xml: string | null; full: string | null }> = [
              { xml: masterXml, full: masterFull },
              { xml: layoutXml, full: layoutFull },
            ]
            for (const src of sources) {
              if (!src.xml || !src.full) continue
              try {
                const srcDoc = loadSlideDom(src.xml) as unknown as Document
                const srcSpTree = (() => {
                  const all = allElementsDom(srcDoc as unknown as ParentNode)
                  for (const e of all) if (localEl(e) === 'spTree') return e as Element
                  return null
                })()
                if (!srcSpTree) continue
                const srcChildren = Array.from(srcSpTree.children) as Element[]
                // build source rel map for this part
                let srcRelMap: Map<string, string> | null = null
                try {
                  const dir = src.full.slice(0, src.full.lastIndexOf('/'))
                  const base = src.full.slice(src.full.lastIndexOf('/') + 1)
                  const relPath = `${dir}/_rels/${base}.rels`
                  const rf = zip.file(relPath)
                  if (rf) {
                    const rxml = await rf.async('string')
                    srcRelMap = collectRelsSync(rxml)
                  }
                } catch { srcRelMap = null }
                for (const child of srcChildren) {
                  const ln = localEl(child)
                  if (!SHAPE_TAGS.has(ln)) continue
                  // Keep the shape (geometry/fill/line/picture) and only blank placeholder prompt text;
                  // groups are recursed so non-placeholder siblings inside them are preserved.
                  stripPromptsInShape(child)
                  if (ln === 'sp' && isInvisibleDummy(child)) continue
                  // remap r:embed inside this subtree
                  if (srcRelMap) {
                    const stack2: Element[] = [child]
                    while (stack2.length) {
                      const cur = stack2.pop()!
                      const emb = cur.getAttribute('r:embed') ?? cur.getAttribute('embed')
                      if (emb) {
                        const tgt = srcRelMap.get(emb)
                        if (tgt) {
                          const nid = `lay${synth++}`
                          // preserve prefix style of original attr name
                          if (cur.hasAttribute('r:embed')) cur.setAttribute('r:embed', nid)
                          else cur.setAttribute('embed', nid)
                          // also ensure the other form is cleared if both exist (avoid stale)
                          // do not duplicate; just set the one that existed
                          imgRelMap.set(nid, tgt)
                        }
                      }
                      for (const c of Array.from(cur.children)) stack2.push(c as Element)
                    }
                  }
                  try {
                    const imported = doc.importNode(child, true) as unknown as Element
                    spTreeMerge.insertBefore(imported as unknown as Node, anchor)
                  } catch { /* skip single child failure */ }
                }
              } catch { /* skip whole layout/master on failure */ }
            }
          }
        }

        // Build ordering via spTree child order
        const spTree = (() => {
          try {
            const all = allElementsDom(doc as unknown as ParentNode)
            for (const e of all) if (localEl(e) === 'spTree') return e as Element
            return doc.documentElement as Element
          } catch { return doc.documentElement as Element }
        })()

        const orderedChildren: Element[] = spTree ? (Array.from(spTree.children) as Element[]).flatMap((child) => {
          const name = localEl(child)
          if (name !== 'oneCellAnchor' && name !== 'twoCellAnchor') return [child]
          // XDR anchors wrap pictures instead of appearing as direct spTree pictures.
          return allElementsDom(child).filter((el) => localEl(el) === 'pic')
        }) : []

        type Pending = { order: number; blocks: DeckBlock[] }
        const pendings: Pending[] = []
        let orderCounter = 0

        // Precompute top-level shapes set for quick lookup, groups flattened, pics, frames
        let topShapes: Element[] = []
        try { topShapes = shapesOf(doc as unknown as Document) } catch { topShapes = [] }
        const topShapeSet = new Set(topShapes)

        let groupEntries: ReturnType<typeof flattenGroups> = []
        try { groupEntries = flattenGroups(doc as unknown as Document, ctxSlide) } catch { groupEntries = [] }
        const groupElToBox = new Map<Element, { x: number; y: number; w: number; h: number } | null>()
        for (const g of groupEntries) groupElToBox.set(g.el as Element, g.box)

        let frameRes: ReturnType<typeof readGraphicFrames>
        try { frameRes = readGraphicFrames(doc as unknown as Document, ctxSlide) } catch { frameRes = { blocks: [], entries: [], skipped: 0, dropped: { tablesTruncated: 0, cellsDropped: 0 } } }
        if (frameRes.dropped.tablesTruncated || frameRes.dropped.cellsDropped) console.warn(`[parseDeck] slide ${idx + 1}: truncated ${frameRes.dropped.tablesTruncated} table rows, ${frameRes.dropped.cellsDropped} cells`)

        // ponytail: associate by element identity via entries[].el — avoids positional desync when frames nested in grpSp.
        // Upgrade when readGraphicFrames filters semantics change, revisit membership test.
        const frameBlocksByEl = new Map<Element, DeckBlock[]>()
        for (const e of (frameRes.entries ?? [])) {
          let cur: Element | null = (e.el as Element).parentElement
          let isGrouped = false
          while (cur) {
            if (localEl(cur) === 'grpSp') { isGrouped = true; break }
            cur = cur.parentElement
          }
          // ponytail: walk ancestor chain to root (covers nested grpSp without depth assumption).
          // Upgrade when spTree-invariant changes: keep walk-to-root.
          if (isGrouped) continue
          frameBlocksByEl.set(e.el as Element, [e.block])
        }
        const leftoverBlocks: DeckBlock[] = []

        // pics top-level
        const pics = collectPics(doc as unknown as Document, ctxSlide, imgRelMap)

        // Build fast lookup for pic element to info
        const picByEl = new Map<Element, PicInfo>()
        for (const p of pics) picByEl.set(p.el, p)

        // Helper to make text block from sp
        let textSeq = 0
        const resolvePictureFillRef = async (fillMediaRef: string | undefined): Promise<string | undefined> => {
          if (!fillMediaRef) return undefined
          // fillMediaRef from readShapeProps is the Target path (e.g. ../media/image1.png) — resolve via imgRelMap not needed, it's already target.
          // Actually readShapeProps stores Target directly; need to find backing file.
          // If it's a target path, resolve to full zip path and convert to content-addressed ref.
          const slideDir = target.slice(0, target.lastIndexOf('/'))
          const full = resolveZipTarget(fillMediaRef, slideDir)
          const fe = zip.file(full)
          if (!fe) return undefined
          try {
            const bytes = await fe.async('nodebuffer') as Buffer
            const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes as unknown as Uint8Array)
            const ref = refForBytes(buf, full)
            return ref ?? undefined
          } catch { return undefined }
        }
        const makeTextBlocks = (sp: Element, boxOverride: { x: number; y: number; w: number; h: number } | null | undefined): DeckBlock[] => {
          try {
            let st: ReturnType<typeof readShapeText> | null = null
            try { st = readShapeText(sp as unknown as Element, ctxSlide) } catch { st = null }
            const paras = st?.paras ?? []
            const lines = st?.lines ?? []
            const color = st?.color
            const size = st?.size
            // block-level (shape default) typefaces; resolved the same way as run faces so `+mj-lt`
            // becomes a real family. These fill blocks/runs that declare no run-level face.
            const blockLatin = resolveTypeface(st?.defLatin, themeFonts)
            const blockEa = resolveTypeface(st?.defEa, themeFonts)
            const blockCs = resolveTypeface(st?.defCs, themeFonts)

            // ponytail: placeholder TEXT is never inherited from layout/master. OOXML inherits
            // placeholder FORMATTING (colour/size/geometry), not text; every layout/master
            // placeholder literal is PowerPoint's editing prompt ("Click to edit Master subtitle
            // style", "Second level") and real default-template layouts carry them, so any path
            // reading layout/master text leaked prompts into empty placeholders (E5 round-2 review).
            // Layout/master still contribute non-placeholder shape text via the merge below and
            // placeholder GEOMETRY via resolvePlaceholderBox. Upgrade if a deck spec emerges where
            // layout placeholder text is rendered slide content.
            // shape visual props (fill/line/geom/rot) — always read even for text shapes
            let props: ReturnType<typeof readShapeProps> | null = null
            try { props = readShapeProps(sp as unknown as Element, ctxSlide) } catch { props = null }
            const hasText = paras.length > 0 || lines.length > 0
            const hasVisual = !!(props && (props.fill || props.line || props.geom || props.rot !== undefined || props.flipH || props.flipV))
            if (!hasText && !hasVisual) return []

            let box = boxOverride !== undefined ? boxOverride as { x: number; y: number; w: number; h: number } | null : (() => { try { return shapeBox(sp as unknown as Element, ctxSlide) } catch { return null } })()
            if (!box) {
              try {
                const fb = resolvePlaceholderBox(sp as unknown as Element, layoutXml, masterXml, ctxSlide)
                if (fb) box = fb
              } catch { /* ignore */ }
            }
            let geom: { x: number; y: number; w: number; h: number }
            if (box && Number.isFinite(box.x) && Number.isFinite(box.y) && Number.isFinite(box.w) && Number.isFinite(box.h) && box.w > 0 && box.h > 0) {
              geom = { x: Math.max(0, Math.min(100, box.x)), y: Math.max(0, Math.min(100, box.y)), w: Math.max(1, Math.min(100 - Math.max(0, box.x), box.w)), h: Math.max(1, Math.min(100 - Math.max(0, box.y), box.h)) }
            } else {
              geom = fallbackGeom(textSeq++)
            }

            // OOXML sizes are points; the model (and renderDeck's `font-size: Npx`) is px on a
            // 1280x720 canvas at 96dpi, so 1pt = 4/3 px. Mixing the two made an imported deck render
            // a third smaller and an exported one a third larger than the file said.
            const ptToModelPx = (pt: number): number => Math.round(pt * (4 / 3) * 100) / 100
            const modelParas = paras.map((pa) => ({
              ...pa,
              runs: (pa.runs ?? []).map((ru) => {
                const out: DeckRun = { ...ru }
                if (ru.size != null) out.size = ptToModelPx(ru.size)
                // run-level declared face beats block/theme: resolve whichever the DOM chain already
                // picked (run → para defRPr → shape defRPr) against the theme font scheme.
                const latinFace = resolveTypeface(ru.latin, themeFonts)
                const eaFace = resolveTypeface(ru.ea, themeFonts)
                const csFace = resolveTypeface(ru.cs, themeFonts)
                if (latinFace !== undefined) out.latin = latinFace; else delete out.latin
                if (eaFace !== undefined) out.ea = eaFace; else delete out.ea
                if (csFace !== undefined) out.cs = csFace; else delete out.cs
                return out
              }),
            }))
            const block: DeckBlock = { x: geom.x, y: geom.y, w: geom.w, h: geom.h, lines: [...lines], ...(color ? { color } : {}), ...(size != null ? { size: ptToModelPx(size) } : {}), ...(blockLatin !== undefined ? { latin: blockLatin } : {}), ...(blockEa !== undefined ? { ea: blockEa } : {}), ...(blockCs !== undefined ? { cs: blockCs } : {}), paras: modelParas.length ? modelParas : lines.map(t => ({ runs: [{ text: t }] })) }
            if (props?.fill) {
              // picture fill mediaRef needs async resolve — handled via pending fills below; store placeholder now
              const f = { ...props.fill } as DeckBlock['fill']
              block.fill = f as DeckBlock['fill']
            }
            if (props?.line) block.line = props.line as DeckBlock['line']
            if (props?.geom) block.geom = props.geom
            if (props?.rot !== undefined) block.rot = props.rot
            if (props?.flipH) block.flipH = true
            if (props?.flipV) block.flipV = true
            if (props?.hasEffects) { (block as DeckBlock & { hasEffects?: boolean }).hasEffects = true; if (props.unsupportedEffects?.length) (block as DeckBlock & { unsupportedEffects?: string[] }).unsupportedEffects = [...props.unsupportedEffects] }
            const derived = deckBlockLines(block)
            if (derived.length) block.lines = derived
            if (!hasText) { block.lines = []; block.paras = [] }
            return [block]
          } catch {
            return []
          }
        }

        // Walk orderedChildren to preserve document order
        for (const ch of orderedChildren) {
          const ln = localEl(ch)
          if (ln === 'sp') {
            if (!topShapeSet.has(ch)) continue // skip grouped (already excluded by shapesOf, but guard)
            const bs = makeTextBlocks(ch, undefined)
            if (bs.length) pendings.push({ order: orderCounter++, blocks: bs })
          } else if (ln === 'grpSp') {
            // collect flattened children belonging to this grpSp in order
            const grpChildren = groupEntries.filter(g => {
              let cur: Element | null = (g.el as Element).parentElement
              while (cur && cur !== ch && localEl(cur) !== 'spTree') cur = cur.parentElement
              // heuristic: if nearest grpSp ancestor is ch
              let anc: Element | null = (g.el as Element).parentElement
              let nearest: Element | null = null
              while (anc) { if (localEl(anc) === 'grpSp') { nearest = anc; break } anc = anc.parentElement }
              // For direct children of ch, nearest should be ch; for nested, nearest is deeper but still inside ch; we include all descendants of ch
              let inside = false
              let cur2: Element | null = g.el as Element
              while (cur2) { if (cur2 === ch) { inside = true; break } cur2 = cur2.parentElement }
              return inside
            })
            // deduplicate by element
            const seen = new Set<Element>()
            for (const ge of grpChildren) {
              const el = ge.el as Element
              if (seen.has(el)) continue
              seen.add(el)
              if (localEl(el) === 'sp') {
                const bs = makeTextBlocks(el, ge.box)
                if (bs.length) pendings.push({ order: orderCounter++, blocks: bs })
              } else if (localEl(el) === 'pic') {
                // image inside group
                const pi = groupElToBox.has(el) ? { boxPct: groupElToBox.get(el) ?? null } : null
                // need embed/alt for this pic
                let alt: string | null = null
                let embed: string | null = null
                for (const d of allElementsDom(el as unknown as ParentNode)) {
                  if (localEl(d) === 'cNvPr' && alt == null) { const v = getAttrEl(d, 'descr'); if (v) alt = v }
                  if (localEl(d) === 'blip' && embed == null) { const v = getAttrEl(d, 'embed') ?? getAttrEl(d, 'r:embed'); if (v) embed = v }
                }
                const box = (ge.box as { x: number; y: number; w: number; h: number } | null) ?? null
                let mediaRef: string | undefined
                let droppedImage = 0
                if (embed && imgRelMap.has(embed)) {
                  const tgt = imgRelMap.get(embed)!
                  const full = resolveZipTarget(tgt, target.slice(0, target.lastIndexOf('/')))
                  const fe = zip.file(full)
                  if (fe) {
                    try {
                      const bytes = await fe.async('nodebuffer') as Buffer
                      const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes as unknown as Uint8Array)
                      const ref = refForBytes(buf, full)
                      if (ref) mediaRef = ref
                      else droppedImage = 1
                    } catch { /* ignore */ }
                  }
                }
                if (droppedImage) console.warn(`[parseDeck] slide ${idx + 1}: dropped 1 image with non-whitelisted extension`)
                if (droppedImage) { /* emit placeholder text instead of bad ref */ const ph: DeckBlock = { x: Math.max(0, Math.min(100, box?.x ?? 8)), y: Math.max(0, Math.min(100, box?.y ?? 6)), w: Math.max(1, Math.min(100, box?.w ?? 84)), h: Math.max(1, Math.min(100, box?.h ?? 8)), lines: alt ? [alt] : ['[unsupported image]'] }; pendings.push({ order: orderCounter++, blocks: [ph] })
                } else {
                const geom = box && box.w > 0 && box.h > 0 ? box : fallbackGeom(textSeq++)
                const b: DeckBlock = { x: Math.max(0, Math.min(100, geom.x)), y: Math.max(0, Math.min(100, geom.y)), w: Math.max(1, Math.min(100 - Math.max(0, geom.x), geom.w)), h: Math.max(1, Math.min(100 - Math.max(0, geom.y), geom.h)), lines: alt ? [alt] : [], kind: 'image', ...(mediaRef ? { mediaRef } : {}), ...(alt ? { alt } : {}) }
                pendings.push({ order: orderCounter++, blocks: [b] })
                }
              }
            }
          } else if (ln === 'graphicFrame') {
            const mapped = frameBlocksByEl.get(ch)
            if (mapped && mapped.length) pendings.push({ order: orderCounter++, blocks: mapped })
          } else if (ln === 'pic') {
            const info = picByEl.get(ch)
            if (!info) continue
            let mediaRef: string | undefined
            let picDropped = 0
            if (info.embed && imgRelMap.has(info.embed)) {
              const tgt = imgRelMap.get(info.embed)!
              const full = resolveZipTarget(tgt, target.slice(0, target.lastIndexOf('/')))
              const fe = zip.file(full)
              if (fe) {
                try {
                  const bytes = await fe.async('nodebuffer') as Buffer
                  const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes as unknown as Uint8Array)
                  const ref = refForBytes(buf, full)
                  if (ref) mediaRef = ref
                  else picDropped = 1
                } catch { /* ignore */ }
              }
            }
            const box = info.boxPct
            if (picDropped) {
              const ph: DeckBlock = { x: Math.max(0, Math.min(100, (box as { x: number } | null)?.x ?? 8)), y: Math.max(0, Math.min(100, (box as { y: number } | null)?.y ?? 6)), w: Math.max(1, Math.min(100, (box as { w: number } | null)?.w ?? 84)), h: Math.max(1, Math.min(100, (box as { h: number } | null)?.h ?? 8)), lines: info.alt ? [info.alt] : ['[unsupported image]'] }
              pendings.push({ order: orderCounter++, blocks: [ph] })
            } else {
              // ponytail: image geometry from a:off/a:ext only; missing box falls back to stacked placeholder, alt may be absent.
              // Upgrade when xdr or alternate drawing namespaces need full box resolution.
              const geom = box && box.w > 0 && box.h > 0 ? box : fallbackGeom(textSeq++)
              const b: DeckBlock = { x: Math.max(0, Math.min(100, geom.x)), y: Math.max(0, Math.min(100, geom.y)), w: Math.max(1, Math.min(100 - Math.max(0, geom.x), geom.w)), h: Math.max(1, Math.min(100 - Math.max(0, geom.y), geom.h)), lines: info.alt ? [info.alt] : [], kind: 'image', ...(mediaRef ? { mediaRef } : {}), ...(info.alt ? { alt: info.alt } : {}) }
              pendings.push({ order: orderCounter++, blocks: [b] })
            }
          }
        }

        // append leftover graphic blocks (if any) at end to preserve
        for (const lb of leftoverBlocks) pendings.push({ order: orderCounter++, blocks: [lb] })

        // resolve picture fills to content-addressed mediaRef (async, before cap)
        for (const entry of pendings) for (const bl of entry.blocks) {
          const fr = (bl as DeckBlock).fill
          if (fr && fr.kind === 'picture' && fr.mediaRef) {
            const resolved = await resolvePictureFillRef(fr.mediaRef)
            if (resolved) (bl as DeckBlock).fill = { kind: 'picture', mediaRef: resolved }
            else { const { mediaRef: _mr, ...rest } = fr as DeckFill & Record<string, unknown>; (bl as DeckBlock).fill = { kind: 'picture' } as DeckBlock['fill'] }
          }
        }
        // fixup grouped picture fills already handled via makeTextBlocks picture path? No, grouped pics use pic pipeline, not makeTextBlocks.
        // Also handle grouped text-less shape fills with picture kind already covered above.

        // Flatten pendings in order
        pendings.sort((a, b) => a.order - b.order)
        let blocks: DeckBlock[] = []
        for (const p of pendings) blocks.push(...p.blocks)

        // ponytail: per-slide block cap 200 — truncate tail preserves head (document order).
        // Upgrade when decks need >200 blocks/slide (paginate or raise cap).
        if (blocks.length > MAX_BLOCKS_PER_SLIDE) { const dropped = blocks.length - MAX_BLOCKS_PER_SLIDE; console.warn(`[parseDeck] slide ${idx + 1}: dropped ${dropped} blocks exceeding MAX_BLOCKS_PER_SLIDE=${MAX_BLOCKS_PER_SLIDE}`); blocks = blocks.slice(0, MAX_BLOCKS_PER_SLIDE) }

        // If no blocks but slide had text fallback (old behavior), try generic a:t extraction
        if (blocks.length === 0) {
          const tRe = /<a:t[^>]*>([\s\S]*?)<\/a:t>/g
          let tm: RegExpExecArray | null
          const lines: string[] = []
          while ((tm = tRe.exec(slideXml))) {
            const raw = decodeXmlCharRefs(tm[1])
            if (raw.trim() !== '') lines.push(raw.trim())
          }
          if (lines.length > 0) {
            blocks.push({ x: 8, y: 6, w: 84, h: 8, lines, paras: lines.map(t => ({ runs: [{ text: t }] })) })
          }
        }

        // resolve bg picture via same machinery as shape blipFill (r:embed -> rel target -> bytes -> refForBytes)
        let bgMediaRef;
        if (bgEmbed && imgRelMap.has(bgEmbed)) {
          const tgt = imgRelMap.get(bgEmbed)!
          const full = resolveZipTarget(tgt, target.slice(0, target.lastIndexOf('/')));
          const fe = zip.file(full);
          if (fe) { try { const bytes = await fe.async('nodebuffer'); const buf = Buffer.isBuffer(bytes)?bytes:Buffer.from(bytes); const ref=refForBytes(buf, full); if (ref) bgMediaRef=ref; } catch {} }
        }
        slides.push({ bg: bgHex, fg, blocks, ...(bgMediaRef?{bgMediaRef}:{}) })
        notesList.push(slideNote)
      } catch {
        // ponytail: per-slide failure skipped — slide becomes empty-content slide, deck continues.
        // Upgrade when diagnostics needed: collect per-slide error.
        try {
          const bg = 'FFFFFF'
          slides.push({ bg, fg: pickFg(bg), blocks: [] })
          notesList.push('')
        } catch { /* ignore */ }
      }
    }

    if (slides.length === 0) return null
    const rawModel: DeckModel = { version: 2, width, height, slides, ...(notesList.some((n) => n) ? { notes: notesList } : {}) }
    // use normalizeDeck to ensure v2 + line/para symmetry
    try { return normalizeDeck(rawModel) as DeckModel } catch { return rawModel }
  } catch (e) {
    if ((e as DOMException)?.name === 'AbortError') throw e
    if (e instanceof DOMException && e.name === 'AbortError') throw e
    return null
  }
}
