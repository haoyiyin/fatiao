// ponytail: tables/charts/group flatten — structured extraction for importer. Ceiling: single table per frame, rich title only, depth 8.
// Upgrade when needing merged cells, cell formatting, chart series/axes, or deeper nesting.
import type { DeckBlock, DeckTable } from './officeModel'
import type { DeckCtx } from './deckXml'
import { readShapeText } from './deckXml'

// ponytail: caps — truncate worst offenders. Upgrade when real-world files exceed these routinely.
export const MAX_TABLE_ROWS = 50 // ponytail: ceiling 50 rows per table, upgrade when business decks need more
export const MAX_TABLE_COLS = 20 // ponytail: ceiling 20 cols per table, upgrade when wide tables appear
export const MAX_CELLS = 1000 // ponytail: ceiling 1000 cells (rows*cols) per table, upgrade when dense tables needed
export const MAX_GROUP_DEPTH = 8 // ponytail: ceiling nested group depth 8, upgrade when deeper composition required

export type ShapeWithBox = { el: Element; box: { x: number; y: number; w: number; h: number } | null }
export type FrameResult = { blocks: DeckBlock[]; skipped: number }
export type FrameEntry = { el: Element; block: DeckBlock }
export type FrameResultWithEntries = { blocks: DeckBlock[]; entries: FrameEntry[]; skipped: number; dropped: { tablesTruncated: number; cellsDropped: number } }

const DEFAULT_W_EMU = 12192000
const DEFAULT_H_EMU = 6858000

function local(el: Element): string {
  const tag = ((el as unknown as { localName?: string }).localName ?? (el as unknown as { tagName?: string }).tagName ?? '') as string
  const idx = tag.indexOf(':')
  return idx >= 0 ? tag.slice(idx + 1) : tag
}

function allElements(root: ParentNode): Element[] {
  const out: Element[] = []
  const stack: Element[] = []
  const docEl = (root as unknown as Document).documentElement ?? (root as Element)
  if (docEl) stack.push(docEl as Element)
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

function findDirectChildByLocal(parent: Element, wanted: string): Element | null {
  for (const c of Array.from(parent.children)) {
    if (local(c as Element) === wanted) return c as Element
  }
  return null
}

function findDescendantByLocal(root: Element, wanted: string): Element | null {
  const stack: Element[] = [root]
  while (stack.length) {
    const cur = stack.shift()!
    for (const c of Array.from(cur.children)) {
      const el = c as Element
      if (local(el) === wanted) return el
      stack.push(el)
    }
  }
  return null
}

function getAttr(el: Element, name: string): string | null {
  return el.getAttribute(name)
}

function getSlideTotals(ctx: DeckCtx): { w: number; h: number } {
  const w = ctx.slideWEmu ?? ctx.slideWidthEmu ?? ctx.widthEmu ?? ctx.cx ?? DEFAULT_W_EMU
  const h = ctx.slideHEmu ?? ctx.slideHeightEmu ?? ctx.heightEmu ?? ctx.cy ?? DEFAULT_H_EMU
  const wNum = typeof w === 'number' && Number.isFinite(w) && w > 0 ? w : DEFAULT_W_EMU
  const hNum = typeof h === 'number' && Number.isFinite(h) && h > 0 ? h : DEFAULT_H_EMU
  return { w: wNum, h: hNum }
}

function parseIntSafe(v: string | null): number | null {
  if (v == null) return null
  const n = parseInt(v, 10)
  return Number.isFinite(n) ? n : null
}

function emuToPctBox(emu: { x: number; y: number; cx: number; cy: number }, ctx: DeckCtx) {
  const t = getSlideTotals(ctx)
  return { x: (emu.x / t.w) * 100, y: (emu.y / t.h) * 100, w: (emu.cx / t.w) * 100, h: (emu.cy / t.h) * 100 }
}

// ── graphicFrame helpers ───────────────────────────────────────────────

function graphicFrameBox(gf: Element, ctx: DeckCtx): { x: number; y: number; w: number; h: number } | null {
  // ponytail: reuse deckXml percent math so conversion lives in one style; upgrade when deckXml exports helper.
  // Compute percent the same way shapeBox does.
  const xfrm = findDirectChildByLocal(gf, 'xfrm') ?? findDescendantByLocal(gf, 'xfrm')
  if (!xfrm) return null
  const off = findDirectChildByLocal(xfrm, 'off') ?? findDescendantByLocal(xfrm, 'off')
  const ext = findDirectChildByLocal(xfrm, 'ext') ?? findDescendantByLocal(xfrm, 'ext')
  if (!off || !ext) return null
  const x = parseIntSafe(getAttr(off, 'x'))
  const y = parseIntSafe(getAttr(off, 'y'))
  const cx = parseIntSafe(getAttr(ext, 'cx'))
  const cy = parseIntSafe(getAttr(ext, 'cy'))
  if (x == null || y == null || cx == null || cy == null) return null
  if (cx <= 0 || cy <= 0) return null
  return emuToPctBox({ x, y, cx, cy }, ctx)
}

function getRawBoxEmu(el: Element): { x: number; y: number; cx: number; cy: number } | null {
  // for <p:sp> and <p:pic> — spPr/xfrm/off/ext
  const spPr = findDirectChildByLocal(el, 'spPr') ?? findDescendantByLocal(el, 'spPr')
  if (!spPr) return null
  const xfrm = findDirectChildByLocal(spPr, 'xfrm') ?? findDescendantByLocal(spPr, 'xfrm')
  if (!xfrm) return null
  const off = findDirectChildByLocal(xfrm, 'off') ?? findDescendantByLocal(xfrm, 'off')
  const ext = findDirectChildByLocal(xfrm, 'ext') ?? findDescendantByLocal(xfrm, 'ext')
  if (!off || !ext) return null
  const x = parseIntSafe(getAttr(off, 'x'))
  const y = parseIntSafe(getAttr(off, 'y'))
  const cx = parseIntSafe(getAttr(ext, 'cx'))
  const cy = parseIntSafe(getAttr(ext, 'cy'))
  if (x == null || y == null || cx == null || cy == null) return null
  if (cx <= 0 || cy <= 0) return null
  return { x, y, cx, cy }
}

type GroupXfrm = { offX: number; offY: number; extW: number; extH: number; chOffX: number; chOffY: number; chExtW: number; chExtH: number }
type AbsGroup = { offX: number; offY: number; extW: number; extH: number; chOffX: number; chOffY: number; chExtW: number; chExtH: number }

function parseGroupXfrm(grp: Element): GroupXfrm | null {
  const grpPr = findDirectChildByLocal(grp, 'grpSpPr') ?? findDescendantByLocal(grp, 'grpSpPr')
  if (!grpPr) return null
  const xfrm = findDirectChildByLocal(grpPr, 'xfrm') ?? findDescendantByLocal(grpPr, 'xfrm')
  if (!xfrm) return null
  const off = findDirectChildByLocal(xfrm, 'off') ?? findDescendantByLocal(xfrm, 'off')
  const ext = findDirectChildByLocal(xfrm, 'ext') ?? findDescendantByLocal(xfrm, 'ext')
  const chOff = findDirectChildByLocal(xfrm, 'chOff') ?? findDescendantByLocal(xfrm, 'chOff')
  const chExt = findDirectChildByLocal(xfrm, 'chExt') ?? findDescendantByLocal(xfrm, 'chExt')
  if (!off || !ext || !chOff || !chExt) return null
  const offX = parseIntSafe(getAttr(off, 'x'))
  const offY = parseIntSafe(getAttr(off, 'y'))
  const extW = parseIntSafe(getAttr(ext, 'cx'))
  const extH = parseIntSafe(getAttr(ext, 'cy'))
  const chOffX = parseIntSafe(getAttr(chOff, 'x'))
  const chOffY = parseIntSafe(getAttr(chOff, 'y'))
  const chExtW = parseIntSafe(getAttr(chExt, 'cx'))
  const chExtH = parseIntSafe(getAttr(chExt, 'cy'))
  if (offX == null || offY == null || extW == null || extH == null || chOffX == null || chOffY == null || chExtW == null || chExtH == null) return null
  if (extW <= 0 || extH <= 0) return null
  return { offX, offY, extW, extH, chOffX, chOffY, chExtW, chExtH }
}

function applyParentToGroup(child: GroupXfrm, parents: AbsGroup[]): AbsGroup {
  if (parents.length === 0) return { offX: child.offX, offY: child.offY, extW: child.extW, extH: child.extH, chOffX: child.chOffX, chOffY: child.chOffY, chExtW: child.chExtW, chExtH: child.chExtH }
  const p = parents[parents.length - 1]
  // guard chExt 0 already checked for parent
  const sx = p.chExtW === 0 ? 0 : p.extW / p.chExtW
  const sy = p.chExtH === 0 ? 0 : p.extH / p.chExtH
  const absOffX = p.offX + (child.offX - p.chOffX) * sx
  const absOffY = p.offY + (child.offY - p.chOffY) * sy
  const absExtW = child.extW * sx
  const absExtH = child.extH * sy
  return { offX: absOffX, offY: absOffY, extW: absExtW, extH: absExtH, chOffX: child.chOffX, chOffY: child.chOffY, chExtW: child.chExtW, chExtH: child.chExtH }
}

function applyGroupToBox(box: { x: number; y: number; cx: number; cy: number }, grp: AbsGroup): { x: number; y: number; cx: number; cy: number } {
  const sx = grp.chExtW === 0 ? 0 : grp.extW / grp.chExtW
  const sy = grp.chExtH === 0 ? 0 : grp.extH / grp.chExtH
  return {
    x: grp.offX + (box.x - grp.chOffX) * sx,
    y: grp.offY + (box.y - grp.chOffY) * sy,
    cx: box.cx * sx,
    cy: box.cy * sy,
  }
}

function grpChildren(grp: Element): Element[] {
  // Robust: collect sp/pic/grpSp/graphicFrame whose nearest grpSp ancestor is this grp.
  // Handles linkedom mis-nesting with alternate prefixes (sp appearing inside grpSpPr in some parses).
  const out: Element[] = []
  const all = allElements(grp as unknown as ParentNode)
  for (const el of all) {
    if (el === grp) continue
    const ln = local(el)
    if (ln !== 'sp' && ln !== 'pic' && ln !== 'grpSp' && ln !== 'graphicFrame') continue
    // find nearest grpSp ancestor
    let cur: Element | null = el.parentElement
    let nearest: Element | null = null
    while (cur) {
      if (local(cur) === 'grpSp') { nearest = cur; break }
      cur = cur.parentElement
    }
    if (nearest === grp) out.push(el)
  }
  // Preserve document order (allElements is DFS, but grp-relative order preserved via walk)
  return out
}

// ── table helpers ───────────────────────────────────────────────────────

function cellString(tc: Element, ctx: DeckCtx): string | null {
  try {
    // reuse readShapeText on the cell element — it will locate txBody inside tc
    const st = readShapeText(tc as unknown as Element, ctx)
    if (st.plain !== '' && st.plain.trim() !== '') return st.plain
    if (st.lines.length > 0) {
      const joined = st.lines.join(' ')
      if (joined.trim() !== '') return joined
    }
  } catch { /* fallback */ }
  // fallback: concatenate all <a:t> descendants of the tc's txBody
  const tx = findDirectChildByLocal(tc, 'txBody') ?? findDescendantByLocal(tc, 'txBody')
  if (!tx) return null
  const els = allElements(tx as unknown as ParentNode).filter(e => local(e) === 't')
  let txt = ''
  for (const e of els) txt += (e.textContent ?? '')
  if (txt === '' || txt.trim() === '') return null
  return txt
}

// ── exports ─────────────────────────────────────────────────────────────

export function readGraphicFrames(doc: Document, ctx: DeckCtx): FrameResultWithEntries {
  const blocks: DeckBlock[] = []
  const entries: FrameEntry[] = []
  let skipped = 0
  let tablesTruncated = 0
  let cellsDropped = 0
  try {
    const all = allElements(doc as unknown as ParentNode)
    const gfs = all.filter(el => local(el) === 'graphicFrame')
    for (const gf of gfs) {
      try {
        const gd = findDescendantByLocal(gf, 'graphicData')
        if (!gd) { skipped++; continue }
        const uri = (getAttr(gd, 'uri') ?? '').toLowerCase()
        const isTable = uri.includes('/table')
        const isChart = uri.includes('/chart')
        if (isTable) {
          const tbl = findDescendantByLocal(gd, 'tbl')
          if (!tbl) { skipped++; continue }
          const trEls: Element[] = []
          for (const c of Array.from(tbl.children)) if (local(c as Element) === 'tr') trEls.push(c as Element)
          // also catch nested via descendant if children scan misses due to extra wrappers? but spec says a:tr direct
          if (trEls.length === 0) {
            // fallback descendant scan for tr inside tbl
            for (const e of allElements(tbl as unknown as ParentNode)) if (local(e) === 'tr') { /* already captured via children? skip dup */ }
          }
          let rawRows: (string | null)[][] = []
          for (const tr of trEls) {
            const tcEls: Element[] = []
            for (const cc of Array.from(tr.children)) if (local(cc as Element) === 'tc') tcEls.push(cc as Element)
            const row: (string | null)[] = []
            for (const tc of tcEls) {
              const s = cellString(tc, ctx)
              row.push(s)
            }
            rawRows.push(row)
          }
          if (rawRows.length === 0) { skipped++; continue }
          // ponytail: truncate rows/cols to caps — drop excess rows/cols beyond MAX_TABLE_ROWS/COLS.
          // Upgrade when real decks need larger tables: raise cap and add virtual scrolling.
          const origRows = rawRows.length
          if (rawRows.length > MAX_TABLE_ROWS) { tablesTruncated += rawRows.length - MAX_TABLE_ROWS; rawRows = rawRows.slice(0, MAX_TABLE_ROWS) }
          let maxCols = 0
          for (const r of rawRows) if (r.length > maxCols) maxCols = r.length
          if (maxCols > MAX_TABLE_COLS) { const origCols = maxCols; maxCols = MAX_TABLE_COLS; cellsDropped += (origCols - maxCols) * rawRows.length } // ponytail: truncate cols, upgrade when wide tables needed
          // enforce MAX_CELLS by trimming rows further if needed
          // ponytail: ceiling total cells 1000, upgrade when dense tables required
          while (rawRows.length * maxCols > MAX_CELLS && rawRows.length > 1) { const popped = rawRows.pop()!; cellsDropped += popped.length; tablesTruncated++ }
          if (rawRows.length * maxCols > MAX_CELLS) {
            const newMax = Math.floor(MAX_CELLS / rawRows.length) || 1
            cellsDropped += (maxCols - newMax) * rawRows.length
            maxCols = newMax
          }
          // pad
          const cells: (string | null)[][] = rawRows.map(r => {
            const nr = r.slice(0, maxCols)
            while (nr.length < maxCols) nr.push(null)
            // ensure null not '' for empty — cellString already returns null for empty
            // but guard: '' should be null
            for (let i = 0; i < nr.length; i++) if (nr[i] === '') nr[i] = null
            return nr
          })
          const rows = cells.length
          const cols = maxCols
          const table: DeckTable = { rows, cols, cells }
          const lines = cells.map(r => r.map(v => v ?? '').join('\t'))
          const box = graphicFrameBox(gf, ctx)
          const x = box ? box.x : 0
          const y = box ? box.y : 0
          const w = box ? box.w : 0
          const h = box ? box.h : 0
          // preserve text color/size via first cell's read if available? keep simple
          const block: DeckBlock = { x, y, w, h, lines, kind: 'table', table }
          blocks.push(block); entries.push({ el: gf, block })
        } else if (isChart) {
          // ponytail: chart placeholder only — no series/axes modeling. Upgrade when chart rendering needed.
          let chartLabel: string | null = null
          // prefer c:rich title: <c:tx><c:rich>...<a:t>
          // search for rich descendant inside gd
          const rich = findDescendantByLocal(gd, 'rich')
          if (rich) {
            const tEls = allElements(rich as unknown as ParentNode).filter(e => local(e) === 't')
            let txt = ''
            for (const t of tEls) txt += (t.textContent ?? '')
            if (txt.trim() !== '') chartLabel = txt.trim()
          }
          if (!chartLabel) chartLabel = 'Chart'
          const box = graphicFrameBox(gf, ctx)
          const x = box ? box.x : 0
          const y = box ? box.y : 0
          const w = box ? box.w : 0
          const h = box ? box.h : 0
          const block: DeckBlock = { x, y, w, h, lines: [chartLabel], kind: 'chart', chartLabel }
          blocks.push(block); entries.push({ el: gf, block })
        } else {
          skipped++
        }
      } catch {
        skipped++
      }
    }
  } catch {
    // never throw — return what we have
  }
  const dropped = { tablesTruncated, cellsDropped }
  if (tablesTruncated || cellsDropped) console.warn(`[deckFrame] truncated ${tablesTruncated} rows, ${cellsDropped} cells (caps ${MAX_TABLE_ROWS} rows, ${MAX_TABLE_COLS} cols, ${MAX_CELLS} cells)`)
  return { blocks, entries, skipped, dropped }
}

export function flattenGroups(doc: Document, ctx: DeckCtx): ShapeWithBox[] {
  const out: ShapeWithBox[] = []
  try {
    const root = (doc as unknown as Document).documentElement as Element | null
    if (!root) return out
    // collect top-level grpSp in document order
    const all = allElements(doc as unknown as ParentNode)
    // Build parent map for depth: we will do DFS from spTree
    const spTree = all.find(e => local(e) === 'spTree') ?? root
    const topNodes: Element[] = []
    for (const c of Array.from(spTree.children)) {
      const ln = local(c as Element)
      if (ln === 'grpSp' || ln === 'sp' || ln === 'pic') topNodes.push(c as Element)
    }
    // If spTree not found or empty, fallback to all grpSp top-level
    const start = topNodes.length > 0 ? topNodes : all.filter(e => local(e) === 'grpSp' && !ancHas(e, 'grpSp'))

    function ancHas(el: Element, wanted: string): boolean {
      let cur: Element | null = el.parentElement
      while (cur) { if (local(cur) === wanted) return true; cur = cur.parentElement }
      return false
    }

    function dfs(nodes: Element[], parents: AbsGroup[], depth: number) {
      for (const n of nodes) {
        const ln = local(n)
        if (ln === 'grpSp') {
          // ponytail: depth cap 8 — drop deeper nesting. Upgrade when deeper composition required.
          if (depth >= MAX_GROUP_DEPTH) { // ponytail: warn once per import caller handles; here just count. Upgrade when deeper composition required.
            ;(dfs as unknown as { _depthDropped?: number })._depthDropped = (((dfs as unknown as { _depthDropped?: number })._depthDropped) ?? 0) + 1
            continue
          }
          const xf = parseGroupXfrm(n)
          if (!xf) continue
          if (xf.chExtW === 0 || xf.chExtH === 0) continue
          const abs = applyParentToGroup(xf, parents)
          if (!Number.isFinite(abs.offX) || !Number.isFinite(abs.offY) || !Number.isFinite(abs.extW) || !Number.isFinite(abs.extH)) continue
          const kids = grpChildren(n)
          dfs(kids, [...parents, abs], depth + 1)
        } else if (ln === 'sp' || ln === 'pic') {
          const raw = getRawBoxEmu(n)
          if (!raw) { out.push({ el: n, box: null }); continue }
          let absBox = raw
          if (parents.length > 0) {
            const p = parents[parents.length - 1]
            if (p.chExtW === 0 || p.chExtH === 0) { out.push({ el: n, box: null }); continue }
            absBox = applyGroupToBox(raw, p)
          }
          if (!Number.isFinite(absBox.x) || !Number.isFinite(absBox.y) || !Number.isFinite(absBox.cx) || !Number.isFinite(absBox.cy)) {
            out.push({ el: n, box: null }); continue
          }
          const pct = emuToPctBox(absBox, ctx)
          if (!Number.isFinite(pct.x) || !Number.isFinite(pct.y) || !Number.isFinite(pct.w) || !Number.isFinite(pct.h)) {
            out.push({ el: n, box: null }); continue
          }
          out.push({ el: n, box: pct })
        }
      }
    }

    dfs(start, [], 0)
    const dd = (dfs as unknown as { _depthDropped?: number })._depthDropped
    if (dd) console.warn(`[deckFrame] dropped ${dd} group(s) exceeding MAX_GROUP_DEPTH=${MAX_GROUP_DEPTH}`)
  } catch {
    // never throw
  }
  return out
}
