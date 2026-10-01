// ponytail: read-only DOM layer for pptx slides — real XML (linkedom) for slide size, geometry, and rich text. Tables/charts/images/groups/master inheritance are later slices; upgrade when those slices need structured extraction.
// Upgrade when needing full theme/master/layout inheritance or non-text shape kinds.

import type { DeckPara, DeckRun } from './officeModel'

export type DeckCtx = {
  theme?: Map<string, string>
  // p:clrMap from the slide master: role (bg1/tx1/.../folHlink) -> a:clrScheme slot (lt1/dk1/.../folHlink).
  // Optional: when absent, a scheme name is looked up in `theme` verbatim. See resolveSchemeClr().
  clrMap?: Map<string, string>
  rels?: Map<string, string> // relId -> target for blipFill r:embed resolve (optional; enables picture fills)
  // slide total size in EMU — used to convert a:off/a:ext EMU to percent.
  // Accept multiple aliases so later slices can pass whichever name they have; all optional.
  slideWEmu?: number
  slideHEmu?: number
  slideWidthEmu?: number
  slideHeightEmu?: number
  widthEmu?: number
  heightEmu?: number
  cx?: number
  cy?: number
}

export type ShapeFill =
  // `scheme` retains the raw a:schemeClr/@val (role or slot name) that produced `color`, so downstream
  // never loses the original intent. New field, optional — see resolveSchemeClr().
  | { kind: 'solid'; color: string; alpha?: number; scheme?: string }
  | { kind: 'gradient'; color: string; color2?: string; angle?: number }
  | { kind: 'picture'; mediaRef?: string }
  | { kind: 'none' }
export type ShapeLine = { color?: string; width?: number; dash?: string; none?: boolean; scheme?: string }
export type DeckEffectKind = 'shadow' | 'softEdge' | 'glow' | 'reflection' | 'scene3d' | 'sp3d' | 'extrusion' | 'bevel3D' | 'effectLst' | 'effectDag' | 'other'
// ponytail: effects are detected only — shadow/softEdge/glow/reflection/scene3d/sp3d/extrusion/bevel3D/effectLst/effectDag are listed in unsupportedEffects/hasEffects, never rendered. Upgrade when effect rendering needed.
export type ShapeProps = { fill?: ShapeFill; line?: ShapeLine; geom?: string; rot?: number; flipH?: boolean; flipV?: boolean; hasEffects?: boolean; unsupportedEffects?: DeckEffectKind[] }

// Declared typefaces read from an rPr-style element (a:latin / a:ea / a:cs). Raw values — a theme
// reference like `+mj-lt`/`+mn-lt` is kept verbatim (resolved later against the theme font scheme);
// it is NOT a literal family name and must not be treated as one.
export type ShapeFonts = { latin?: string; ea?: string; cs?: string }
export type ShapeText = {
  paras: DeckPara[]
  lines: string[]
  plain: string
  color?: string
  size?: number
  colorScheme?: string
  // Shape-level defaults from txBody/lstStyle/defRPr — the block-level fallback in the run font chain.
  defLatin?: string
  defEa?: string
  defCs?: string
}

const EMU_PER_INCH = 914400
const DPI = 96
const EMU_PER_PX = EMU_PER_INCH / DPI // 9525
const DEFAULT_W_EMU = Math.round((1280 / DPI) * EMU_PER_INCH) // 12192000
const DEFAULT_H_EMU = Math.round((720 / DPI) * EMU_PER_INCH) // 6858000
const P_NS = 'http://schemas.openxmlformats.org/presentationml/2006/main'
const A_NS = 'http://schemas.openxmlformats.org/drawingml/2006/main'

// ── schemeClr helpers (clrMap + theme resolution) ─────────────────────────

/** Build p:clrMap role→slot (e.g. bg1→lt1) from slide-master XML; undefined if missing. */
export function buildClrMap(masterXml: string | null | undefined): Map<string, string> | undefined {
  if (!masterXml || typeof masterXml !== 'string') return undefined
  let doc: Document
  try {
    const Parser = getDOMParserCtor()
    doc = new Parser().parseFromString(masterXml, 'text/xml') as unknown as Document
  } catch { return undefined }
  const all = allElements(doc as unknown as ParentNode)
  const cm = all.find((el) => local(el) === 'clrMap')
  if (!cm) return undefined
  const out = new Map<string, string>()
  for (const role of CLR_ROLES) {
    const v = (cm as Element).getAttribute(role)
    if (v && v.trim()) out.set(role.toLowerCase(), v.trim())
  }
  return out.size ? out : undefined
}

// ── DOM helpers (namespace-robust) ────────────────────────────────────────

function local(el: Element): string {
  // linkedom keeps prefix in both tagName and localName (e.g. "p:sldSz"),
  // so always strip prefix if present.
  const tag = ((el as unknown as { localName?: string }).localName ?? (el as unknown as { tagName?: string }).tagName ?? '') as string
  const idx = tag.indexOf(':')
  return idx >= 0 ? tag.slice(idx + 1) : tag
}

function allElements(root: ParentNode): Element[] {
  // linkedom: getElementsByTagName('*') returns 0 for namespaced docs;
  // walk via .children instead (which is prefix-aware).
  const out: Element[] = []
  const stack: Element[] = []
  // seed with documentElement and its descendants
  const docEl = (root as unknown as Document).documentElement ?? (root as Element)
  if (docEl) stack.push(docEl as Element)
  // if root is Document, also handle case where walk should include root itself
  // Otherwise seed from root's children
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

// linkedom parses namespaced XML but normalizes namespaceURI to XHTML for
// prefixed tags (tagName keeps prefix, localName keeps prefix too). So we
// cannot rely on namespaceURI — match by local name only. Keep the helpers
// as no-ops for now; they return true when ns is XHTML to preserve intent.
function isPresentationEl(_el: Element): boolean { return true }
function isDrawingEl(_el: Element): boolean { return true }

function getAttr(el: Element, name: string): string | null {
  return el.getAttribute(name)
}

function findDirectChildByLocal(parent: Element, wanted: string): Element | null {
  for (const c of Array.from(parent.children)) {
    if (local(c as Element) === wanted) return c as Element
  }
  return null
}

function findDescendantByLocal(root: Element, wanted: string): Element | null {
  // BFS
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

function ancestorHasLocal(el: Element, wanted: string): boolean {
  let cur: Element | null = el.parentElement
  while (cur) {
    if (local(cur) === wanted) return true
    cur = cur.parentElement
  }
  return false
}

function getSlideTotals(ctx: DeckCtx): { w: number; h: number } {
  const w =
    ctx.slideWEmu ??
    ctx.slideWidthEmu ??
    ctx.widthEmu ??
    ctx.cx ??
    DEFAULT_W_EMU
  const h =
    ctx.slideHEmu ??
    ctx.slideHeightEmu ??
    ctx.heightEmu ??
    ctx.cy ??
    DEFAULT_H_EMU
  const wNum = typeof w === 'number' && Number.isFinite(w) && w > 0 ? w : DEFAULT_W_EMU
  const hNum = typeof h === 'number' && Number.isFinite(h) && h > 0 ? h : DEFAULT_H_EMU
  return { w: wNum, h: hNum }
}

// ── linkedom accessor (sync, for sync API) ───────────────────────────────

let _DOMParser: (new () => { parseFromString(xml: string, type: string): Document }) | null = null
function getDOMParserCtor(): new () => { parseFromString(xml: string, type: string): Document } {
  if (_DOMParser) return _DOMParser
  try {
    // ponytail: sync require for sync API; sibling async paths use await import('linkedom') for code-splitting.
    // Upgrade when all callers are async and can share the dynamic import.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const mod: unknown = require('linkedom')
    const rec = mod as Record<string, unknown>
    const ctor =
      (rec['DOMParser'] as unknown) ??
      ((rec['default'] as Record<string, unknown> | undefined)?.['DOMParser'] as unknown) ??
      null
    if (ctor && typeof ctor === 'function') {
      _DOMParser = ctor as new () => { parseFromString(xml: string, type: string): Document }
      return _DOMParser
    }
  } catch {}
  // Fallback: try to use global DOMParser if available (test env)
  const g = globalThis as unknown as Record<string, unknown>
  if (typeof g['DOMParser'] === 'function') {
    _DOMParser = g['DOMParser'] as new () => { parseFromString(xml: string, type: string): Document }
    return _DOMParser
  }
  throw new Error('linkedom DOMParser not available')
}

// ── exports ───────────────────────────────────────────────────────────────

export function parseSlideSize(presentationXml: string): { width: number; height: number } {
  const def = { width: 1280, height: 720 }
  if (!presentationXml || typeof presentationXml !== 'string') return def
  let doc: Document
  try {
    const Parser = getDOMParserCtor()
    doc = new Parser().parseFromString(presentationXml, 'text/xml') as unknown as Document
  } catch {
    // fallback: regex on raw string (tolerates broken XML)
    const cx = /<[^>]*sldSz[^>]*\bcx="([^"]+)"/.exec(presentationXml)?.[1]
    const cy = /<[^>]*sldSz[^>]*\bcy="([^"]+)"/.exec(presentationXml)?.[1]
    const cxN = cx ? parseInt(cx, 10) : NaN
    const cyN = cy ? parseInt(cy, 10) : NaN
    if (!Number.isFinite(cxN) || !Number.isFinite(cyN) || cxN <= 0 || cyN <= 0) return def
    return { width: Math.round(cxN / EMU_PER_PX), height: Math.round(cyN / EMU_PER_PX) }
  }
  // namespace-robust search for sldSz by local name
  const all = allElements(doc as unknown as ParentNode)
  const szEl = all.find((el) => local(el) === 'sldSz')
  if (!szEl) return def
  const cxStr = getAttr(szEl, 'cx')
  const cyStr = getAttr(szEl, 'cy')
  if (cxStr == null || cyStr == null) return def
  const cx = parseInt(cxStr, 10)
  const cy = parseInt(cyStr, 10)
  if (!Number.isFinite(cx) || !Number.isFinite(cy) || cx <= 0 || cy <= 0) return def
  return { width: Math.round(cx / EMU_PER_PX), height: Math.round(cy / EMU_PER_PX) }
}

export function loadSlideDom(slideXml: string): Document {
  const Parser = getDOMParserCtor()
  return new Parser().parseFromString(slideXml, 'text/xml') as unknown as Document
}

export function shapesOf(doc: Document): Element[] {
  const all = allElements(doc as unknown as ParentNode)
  const out: Element[] = []
  for (const el of all) {
    if (local(el) !== 'sp') continue
    // presentationML p:sp vs drawingML has no sp; filter by tagName prefix when available
    // Allow any prefix (x:sp) mapped to presentation uri — local matches already, so accept.
    // Exclude those nested in p:grpSp (any prefix).
    if (ancestorHasLocal(el, 'grpSp')) continue
    // Additional guard: ancestor must be spTree (top-level) or slide root, not grpSp handled above
    out.push(el)
  }
  return out
}

export function shapeBox(sp: Element, ctx: DeckCtx): { x: number; y: number; w: number; h: number } | null {
  // sp -> spPr -> xfrm -> off/ext (drawingML)
  const spPr = findDirectChildByLocal(sp, 'spPr') ?? findDescendantByLocal(sp, 'spPr')
  // spPr must be direct child for geometry; but be permissive: search direct first
  let xfrm: Element | null = null
  if (spPr) {
    xfrm = findDirectChildByLocal(spPr, 'xfrm') ?? findDescendantByLocal(spPr, 'xfrm')
  } else {
    // some files may have txBody-level xfrm? no, ignore
    return null
  }
  if (!xfrm) return null
  const off = findDirectChildByLocal(xfrm, 'off') ?? findDescendantByLocal(xfrm, 'off')
  const ext = findDirectChildByLocal(xfrm, 'ext') ?? findDescendantByLocal(xfrm, 'ext')
  if (!off || !ext) return null
  const xStr = getAttr(off, 'x')
  const yStr = getAttr(off, 'y')
  const cxStr = getAttr(ext, 'cx')
  const cyStr = getAttr(ext, 'cy')
  if (xStr == null || yStr == null || cxStr == null || cyStr == null) return null
  const x = parseInt(xStr, 10)
  const y = parseInt(yStr, 10)
  const cx = parseInt(cxStr, 10)
  const cy = parseInt(cyStr, 10)
  if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(cx) || !Number.isFinite(cy)) return null
  if (cx <= 0 || cy <= 0) return null
  const totals = getSlideTotals(ctx)
  return {
    x: (x / totals.w) * 100,
    y: (y / totals.h) * 100,
    w: (cx / totals.w) * 100,
    h: (cy / totals.h) * 100,
  }
}

function parseBold(el: Element | null): boolean | undefined {
  if (!el) return undefined
  const v = getAttr(el, 'b')
  if (v == null) return undefined
  const low = v.trim().toLowerCase()
  if (low === '1' || low === 'true') return true
  return undefined
}
function parseItalic(el: Element | null): boolean | undefined {
  if (!el) return undefined
  const v = getAttr(el, 'i')
  if (v == null) return undefined
  const low = v.trim().toLowerCase()
  if (low === '1' || low === 'true') return true
  return undefined
}
function parseUnderline(el: Element | null): boolean | undefined {
  if (!el) return undefined
  const v = getAttr(el, 'u')
  if (v == null) return undefined
  const low = v.trim().toLowerCase()
  if (low === '' || low === 'none' || low === '0' || low === 'false') return undefined
  return true
}
function parseSizePt(el: Element | null): number | undefined {
  if (!el) return undefined
  const v = getAttr(el, 'sz')
  if (v == null) return undefined
  const n = parseInt(v, 10)
  if (!Number.isFinite(n) || n <= 0) return undefined
  return n / 100 // hundredths of point -> pt
}

// Reads a:latin / a:ea / a:cs from an rPr-style element. Values are kept VERBATIM (including theme
// references such as `+mj-lt`/`+mn-lt`): resolving those to a real family needs the theme font scheme,
// which the DOM layer here does not own — treating a `+` token as a literal name would pick the wrong
// font. Returns undefined when the element declares no typeface at all.
function extractFontsFromRPr(rPr: Element | null): ShapeFonts | undefined {
  if (!rPr) return undefined
  const pickFace = (name: string): string | undefined => {
    const el = findDirectChildByLocal(rPr, name) ?? findDescendantByLocal(rPr, name)
    if (!el) return undefined
    const tf = getAttr(el, 'typeface')
    if (tf == null) return undefined
    const v = tf.trim()
    return v ? v : undefined
  }
  const latin = pickFace('latin')
  const ea = pickFace('ea')
  const cs = pickFace('cs')
  if (latin === undefined && ea === undefined && cs === undefined) return undefined
  const out: ShapeFonts = {}
  if (latin !== undefined) out.latin = latin
  if (ea !== undefined) out.ea = ea
  if (cs !== undefined) out.cs = cs
  return out
}

type RPrColor = { hex?: string; scheme?: string }
function extractColorFromRPr(rPr: Element | null, ctx: DeckCtx): RPrColor | undefined {
  if (!rPr) return undefined
  const solid = findDirectChildByLocal(rPr, 'solidFill') ?? findDescendantByLocal(rPr, 'solidFill')
  if (!solid) return undefined
  const srgb = findDirectChildByLocal(solid, 'srgbClr') ?? findDescendantByLocal(solid, 'srgbClr')
  if (srgb) {
    const val = getAttr(srgb, 'val')
    if (val && /^[0-9a-fA-F]{6}$/.test(val)) return { hex: `#${val.toUpperCase()}` }
    return undefined
  }
  const sys = findDirectChildByLocal(solid, 'sysClr') ?? findDescendantByLocal(solid, 'sysClr')
  if (sys) {
    const last = getAttr(sys, 'lastClr')
    if (last && /^[0-9a-fA-F]{6}$/.test(last)) return { hex: `#${last.toUpperCase()}` }
    return undefined
  }
  const scheme = findDirectChildByLocal(solid, 'schemeClr') ?? findDescendantByLocal(solid, 'schemeClr')
  if (scheme) {
    const val = getAttr(scheme, 'val')
    if (!val) return undefined
    const { color, raw } = resolveSchemeClr(val, scheme, ctx)
    if (!color) return undefined
    return { hex: color, scheme: raw }
  }
  return undefined
}

function findTxBody(sp: Element): Element | null {
  return findDirectChildByLocal(sp, 'txBody') ?? findDescendantByLocal(sp, 'txBody')
}

function getShapeDefRPr(sp: Element): Element | null {
  const tx = findTxBody(sp)
  if (!tx) return null
  // shape-level: txBody -> lstStyle -> defPPr -> defRPr  (preferred)
  const lst = findDirectChildByLocal(tx, 'lstStyle')
  if (lst) {
    const defPPr = findDirectChildByLocal(lst, 'defPPr') ?? findDescendantByLocal(lst, 'defPPr')
    if (defPPr) {
      const defRPr = findDirectChildByLocal(defPPr, 'defRPr') ?? findDescendantByLocal(defPPr, 'defRPr')
      if (defRPr) return defRPr
    }
  }
  // fallback: any defRPr inside txBody that is NOT inside an a:p (drawing p)
  const all = allElements(tx as unknown as ParentNode)
  for (const el of all) {
    if (local(el) !== 'defRPr') continue
    let cur: Element | null = el.parentElement
    let insideP = false
    while (cur && cur !== tx) {
      if (local(cur) === 'p') { insideP = true; break }
      cur = cur.parentElement
    }
    if (!insideP) return el
  }
  return null
}

export function readShapeText(sp: Element, ctx: DeckCtx): ShapeText {
  const tx = findTxBody(sp)
  if (!tx) return { paras: [], lines: [], plain: '', color: undefined, size: undefined }

  const shapeDefRPr = getShapeDefRPr(sp)
  const shapeDefSize = parseSizePt(shapeDefRPr)
  const shapeDefBold = parseBold(shapeDefRPr)
  const shapeDefItalic = parseItalic(shapeDefRPr)
  const shapeDefUnderline = parseUnderline(shapeDefRPr)
  const shapeDefColor = extractColorFromRPr(shapeDefRPr, ctx)
  const shapeDefFonts = extractFontsFromRPr(shapeDefRPr)

  // Collect a:p direct children of txBody in order
  const pEls: Element[] = []
  for (const c of Array.from(tx.children)) {
    if (local(c as Element) === 'p') pEls.push(c as Element)
  }
  const paras: DeckPara[] = []

  for (const pEl of pEls) {
    const pPr = findDirectChildByLocal(pEl, 'pPr')
    let level: number | undefined
    let align: DeckPara['align'] | undefined
    let bullet: boolean | undefined

    if (pPr) {
      const lvlStr = getAttr(pPr, 'lvl')
      if (lvlStr != null) {
        const n = parseInt(lvlStr, 10)
        if (Number.isFinite(n) && n >= 0) level = n
      }
      const algn = getAttr(pPr, 'algn')
      if (algn === 'l' || algn === 'ctr' || algn === 'r') align = algn
      // bullets: check for buChar / buAutoNum / buNone inside pPr
      let hasChar = false
      let hasAuto = false
      let hasNone = false
      for (const pc of Array.from(pPr.children)) {
        const ln = local(pc as Element)
        if (ln === 'buChar') hasChar = true
        if (ln === 'buAutoNum') hasAuto = true
        if (ln === 'buNone') hasNone = true
      }
      // also check deeper? bu* could be deeper? but spec says presence inside pPr
      // fallback search descendant if not found direct
      if (!hasChar && !hasAuto && !hasNone) {
        // scan descendants of pPr for bullet markers
        const descs = Array.from(pPr.getElementsByTagName('*')) as Element[]
        for (const d of descs) {
          const ln = local(d)
          if (ln === 'buChar') hasChar = true
          if (ln === 'buAutoNum') hasAuto = true
          if (ln === 'buNone') hasNone = true
        }
      }
      if (hasNone) bullet = false
      else if (hasChar || hasAuto) bullet = true
    }

    const defRPrPara = pPr ? (findDirectChildByLocal(pPr, 'defRPr') ?? findDescendantByLocal(pPr, 'defRPr')) : null
    const paraDefSize = parseSizePt(defRPrPara)
    const paraDefBold = parseBold(defRPrPara)
    const paraDefItalic = parseItalic(defRPrPara)
    const paraDefUnderline = parseUnderline(defRPrPara)
    const paraDefColor = extractColorFromRPr(defRPrPara, ctx)
    const paraDefFonts = extractFontsFromRPr(defRPrPara)

    const rEls: Element[] = []
    for (const c of Array.from(pEl.children)) {
      if (local(c as Element) === 'r') rEls.push(c as Element)
    }

    const runs: DeckRun[] = []
    for (const rEl of rEls) {
      const rPr = findDirectChildByLocal(rEl, 'rPr')
      const tEl = findDirectChildByLocal(rEl, 't')
      const rawText = (tEl?.textContent ?? '') as string
      // keep rawText as-is (linkedom already decodes entities). Do not double-decode.
      // Skip runs with no t element? If t missing, text is '' but we only keep runs that have text or formatting?
      // We keep runs that have a t element (even empty) to preserve ordering, but empty text runs are dropped later via paragraph emptiness check.
      // If no t element at all, skip this r (no text content)
      if (!tEl) continue

      // text may be empty string -> still produce run? We'll keep it; paragraph emptiness filter will handle.
      let bold = parseBold(rPr)
      let italic = parseItalic(rPr)
      let underline = parseUnderline(rPr)
      let size = parseSizePt(rPr)
      let colR: RPrColor | undefined = extractColorFromRPr(rPr, ctx)

      // fallback chain: run -> para defRPr -> shape defRPr
      if (size == null) size = paraDefSize ?? shapeDefSize
      if (bold == null) bold = paraDefBold ?? shapeDefBold
      if (italic == null) italic = paraDefItalic ?? shapeDefItalic
      if (underline == null) underline = paraDefUnderline ?? shapeDefUnderline
      if (!colR) colR = paraDefColor ?? shapeDefColor

      // Typeface fallback chain: run rPr → paragraph defRPr → shape defRPr (block level). Placeholder /
      // txStyles inheritance is NOT implemented, so a run that declares no typeface anywhere keeps
      // latin/ea/cs absent rather than being guessed.
      const runFonts = extractFontsFromRPr(rPr)
      const latinFace = runFonts?.latin ?? paraDefFonts?.latin ?? shapeDefFonts?.latin
      const eaFace = runFonts?.ea ?? paraDefFonts?.ea ?? shapeDefFonts?.ea
      const csFace = runFonts?.cs ?? paraDefFonts?.cs ?? shapeDefFonts?.cs

      const run: DeckRun = { text: rawText }
      if (bold) run.bold = true
      if (italic) run.italic = true
      if (underline) run.underline = true
      if (colR?.hex) { (run as DeckRun & { colorScheme?: string }).color = colR.hex; if (colR.scheme) (run as DeckRun & { colorScheme?: string }).colorScheme = colR.scheme }
      if (size != null) run.size = size
      if (latinFace) run.latin = latinFace
      if (eaFace) run.ea = eaFace
      if (csFace) run.cs = csFace
      runs.push(run)
    }

    if (runs.length === 0) {
      // Skip paragraphs with no runs (no textual content)
      continue
    }
    const paraText = runs.map((r) => r.text).join('')
    if (paraText === '') {
      // Skip empty text paragraphs with no visible content
      continue
    }
    const para: DeckPara = { runs }
    if (level != null) para.level = level
    if (bullet != null) para.bullet = bullet
    if (align != null) para.align = align
    paras.push(para)
  }

  const lines = paras.map((p) => p.runs.map((r) => r.text).join(''))
  const plain = lines.join('\n')

  // Aggregate first available color/size for compat fields
  let aggColor: string | undefined
  let aggScheme: string | undefined
  let aggSize: number | undefined
  for (const pa of paras) {
    for (const ru of pa.runs) {
      if (!aggColor && ru.color) { aggColor = ru.color; aggScheme = (ru as DeckRun & { colorScheme?: string }).colorScheme }
      if (aggSize == null && ru.size != null) aggSize = ru.size
      if (aggColor && aggSize != null) break
    }
    if (aggColor && aggSize != null) break
  }
  if (!aggColor) { const sd = shapeDefColor as (RPrColor | undefined); if (sd?.hex) { aggColor = sd.hex; aggScheme = sd.scheme } }
  if (aggSize == null) aggSize = shapeDefSize ?? undefined

  const out: ShapeText = { paras, lines, plain, color: aggColor, ...(aggScheme ? { colorScheme: aggScheme } : {}), size: aggSize }
  if (shapeDefFonts?.latin) out.defLatin = shapeDefFonts.latin
  if (shapeDefFonts?.ea) out.defEa = shapeDefFonts.ea
  if (shapeDefFonts?.cs) out.defCs = shapeDefFonts.cs
  return out
}

export function shapeName(sp: Element): string {
  const nv = findDirectChildByLocal(sp, 'nvSpPr') ?? findDescendantByLocal(sp, 'nvSpPr')
  if (!nv) return ''
  const cNv = findDirectChildByLocal(nv, 'cNvPr') ?? findDescendantByLocal(nv, 'cNvPr')
  if (!cNv) return ''
  return getAttr(cNv, 'name') ?? ''
}

function emuToPt(emu: number): number { return emu / 12700 }
function parseAlpha(el: Element | null): number | undefined {
  if (!el) return undefined
  // <a:alpha val="50000"> where 100000 = 100%? Actually Office: alpha val 0..100000 where 1000=1%? Use 100000 as opaque.
  const av = getAttr(el, 'val')
  if (av == null) return undefined
  const n = parseInt(av, 10)
  if (!Number.isFinite(n)) return undefined
  // ponytail: trivial alpha only — treat presence as opacity 0..1 via dividing by 100000; ignore lumMod/lumOff/sat etc.
  return Math.max(0, Math.min(1, n / 100000))
}
function extractAlpha(solidOrClrEl: Element): number | undefined {
  const a = findDirectChildByLocal(solidOrClrEl, 'alpha') ?? findDescendantByLocal(solidOrClrEl, 'alpha')
  if (a) return parseAlpha(a)
  return undefined
}
// p:clrMap roles -> a:clrScheme slot names (put here so resolveSchemeClr and helpers reuse it)
const CLR_ROLES = ['bg1', 'tx1', 'bg2', 'tx2', 'accent1', 'accent2', 'accent3', 'accent4', 'accent5', 'accent6', 'hlink', 'folHlink'] as const

function mapSchemeName(val: string, ctx: DeckCtx): string {
  if (!ctx.clrMap) return val
  const v = val.trim()
  const lower = v.toLowerCase()
  for (const role of CLR_ROLES) {
    if (lower !== role) continue
    const mapped = ctx.clrMap.get(role.toLowerCase()) ?? ctx.clrMap.get(role)
    if (mapped && mapped.trim()) return mapped.trim()
    return v
  }
  // value is already a theme slot (accent1 etc.) or an unknown literal — pass through
  return v
}

// ponytail: schemeClr child transforms (lumMod/lumOff/shade/tint/satMod/gray/inv etc.) deliberately left off; base colour returned as-is.
// Upgrade when tint/state tests need a DOM tint stage (re-derive from base HSL).
// ponytail: only srgbClr/sysClr(lastClr)/schemeClr handled; hslClr/scrgbClr/prstClr not baked — base kept as-is. Upgrade when those appear in fixtures.
// ponytail: no inheritance across layouts/masters — theme+clrMap supplied per-slide by caller (parseDeck slice). Upgrade when hierarchical lookup needed.
/** Resolve a:schemeClr/@val via clrMap→a:clrScheme slot→theme hex; keeps raw scheme name. Falls back to verbatim slot when no map. */
export function resolveSchemeClr(val: string, schemeEl: Element, ctx: DeckCtx): { color?: string; raw: string } {
  const raw = val.trim()
  if (!ctx.theme) return { raw }
  const mapped = mapSchemeName(raw, ctx)
  const lower = mapped.toLowerCase()
  for (const [k, v] of ctx.theme.entries()) {
    if (k.toLowerCase() !== lower) continue
    const h = v.replace(/^#/, '').toUpperCase()
    const color = /^[0-9A-F]{6}$/.test(h) ? `#${h}` : (v.startsWith('#') ? v : `#${v}`)
    // ponytail: a:schemeClr child modifiers (tint/shade/lumMod/lumOff/satMod/gray/inv etc.) deliberately left off — base kept.
    void schemeEl
    return { color, raw }
  }
  return { raw }
}

function colorFromSolid(solid: Element, ctx: DeckCtx): { color?: string; alpha?: number; scheme?: string } {
  const srgb = findDirectChildByLocal(solid, 'srgbClr') ?? findDescendantByLocal(solid, 'srgbClr')
  if (srgb) {
    const val = getAttr(srgb, 'val')
    if (val && /^[0-9a-fA-F]{6}$/.test(val)) {
      const alpha = parseAlpha(findDirectChildByLocal(srgb, 'alpha') ?? findDescendantByLocal(srgb, 'alpha'))
      return { color: `#${val.toUpperCase()}`, ...(alpha !== undefined ? { alpha } : {}) }
    }
    return {}
  }
  const sys = findDirectChildByLocal(solid, 'sysClr') ?? findDescendantByLocal(solid, 'sysClr')
  if (sys) {
    const last = getAttr(sys, 'lastClr')
    if (last && /^[0-9a-fA-F]{6}$/.test(last)) {
      const alpha = parseAlpha(findDirectChildByLocal(sys, 'alpha') ?? findDescendantByLocal(sys, 'alpha'))
      return { color: `#${last.toUpperCase()}`, ...(alpha !== undefined ? { alpha } : {}) }
    }
    return {}
  }
  const scheme = findDirectChildByLocal(solid, 'schemeClr') ?? findDescendantByLocal(solid, 'schemeClr')
  if (scheme) {
    const val = getAttr(scheme, 'val')
    if (!val) return {}
    const { color, raw } = resolveSchemeClr(val, scheme, ctx)
    if (!color) return {}
    const alpha = parseAlpha(findDirectChildByLocal(scheme, 'alpha') ?? findDescendantByLocal(scheme, 'alpha'))
    return { color, ...(alpha !== undefined ? { alpha } : {}), scheme: raw }
  }
  return {}
}

export function readShapeProps(sp: Element, ctx: DeckCtx): ShapeProps {
  const out: ShapeProps = {}
  const spPr = findDirectChildByLocal(sp, 'spPr') ?? findDescendantByLocal(sp, 'spPr')
  // xfrm rot/flip
  if (spPr) {
    const xfrm = findDirectChildByLocal(spPr, 'xfrm') ?? findDescendantByLocal(spPr, 'xfrm')
    if (xfrm) {
      const rotStr = getAttr(xfrm, 'rot')
      if (rotStr != null) {
        const n = parseInt(rotStr, 10)
        if (Number.isFinite(n)) {
          // 60000 per degree -> degrees
          let deg = n / 60000
          deg = ((deg % 360) + 360) % 360
          if (deg > 180) deg -= 360 // keep signed? spec says 0..21600000; just normalize to -180..360
          // Better keep 0..360 normalized to shortest? Provide degrees as computed; allow negative wrap
          // For verification: 16200000 -> 270
          //((270%360)=270) no subtract; so keep computed raw.
          // Recompute without signed adjust:
          let raw = n / 60000
          raw = raw % 360
          out.rot = raw
        }
      }
      const fh = getAttr(xfrm, 'flipH')
      if (fh === '1' || fh?.toLowerCase() === 'true') out.flipH = true
      const fv = getAttr(xfrm, 'flipV')
      if (fv === '1' || fv?.toLowerCase() === 'true') out.flipV = true
    }
  }
  if (spPr) {
    const prst = findDirectChildByLocal(spPr, 'prstGeom') ?? findDescendantByLocal(spPr, 'prstGeom')
    if (prst) {
      const pr = getAttr(prst, 'prst')
      if (pr) out.geom = pr
    }
  }
  if (spPr) {
    // fill: check precedence: noFill > solidFill > gradFill > blipFill
    const noFill = findDirectChildByLocal(spPr, 'noFill')
    // ensure it's direct child of spPr, not inside ln
    let hasNoFill = false
    if (noFill) hasNoFill = true
    // Also search among direct children only for fill kind to avoid ln/noFill false positive
    let directChildren: Element[] = []
    try { directChildren = Array.from(spPr.children) as Element[] } catch { directChildren = [] }
    let fillEl: Element | null = null
    let fillKind: string | null = null
    for (const c of directChildren) {
      const ln = local(c)
      if (ln === 'noFill' || ln === 'solidFill' || ln === 'gradFill' || ln === 'blipFill') { fillEl = c; fillKind = ln; break }
    }
    // fallback descendant if direct missing (some files wrap?)
    if (!fillKind) {
      for (const want of ['noFill', 'solidFill', 'gradFill', 'blipFill']) {
        const f = findDirectChildByLocal(spPr, want)
        if (f) { fillEl = f; fillKind = want; break }
      }
    }
    if (fillKind === 'noFill' && fillEl) {
      out.fill = { kind: 'none' }
    } else if (fillKind === 'solidFill' && fillEl) {
      const { color, alpha, scheme } = colorFromSolid(fillEl, ctx)
      if (color) out.fill = { kind: 'solid', color, ...(alpha !== undefined ? { alpha } : {}), ...(scheme ? { scheme } : {}) }
      else {
        // ponytail: unsupported fill variants (hslClr, scrgbClr, prstClr, sysClr outside theme, prstClr) ignored.
      }
    } else if (fillKind === 'gradFill' && fillEl) {
      const gsLst = findDirectChildByLocal(fillEl, 'gsLst') ?? findDescendantByLocal(fillEl, 'gsLst')
      let c1: string|undefined, c2: string|undefined
      // Per-stop alpha is part of the paint: a 15%/10% cover wash imported as opaque turned a dark slide
      // into a solid colour block (the import mirror of the export-side alpha gap).
      const alphas: (number | undefined)[] = []
      if (gsLst) {
        const gsElems: Element[] = []
        for (const cc of Array.from(gsLst.children)) if (local(cc as Element) === 'gs') gsElems.push(cc as Element)
        const colors: string[] = []
        for (const gs of gsElems) {
          let solid: Element | null = findDirectChildByLocal(gs, 'solidFill') ?? findDescendantByLocal(gs, 'solidFill')
          // some use srgbClr directly inside gs
          if (!solid) {
            const srgb = findDirectChildByLocal(gs, 'srgbClr') ?? findDescendantByLocal(gs, 'srgbClr')
            if (srgb) {
              const vv = getAttr(srgb, 'val')
              if (vv && /^[0-9a-fA-F]{6}$/.test(vv)) {
                colors.push(`#${vv.toUpperCase()}`)
                alphas.push(parseAlpha(findDirectChildByLocal(srgb, 'alpha') ?? findDescendantByLocal(srgb, 'alpha')))
              }
              else {
                const sc = findDirectChildByLocal(gs, 'schemeClr') ?? findDescendantByLocal(gs, 'schemeClr')
                if (sc) {
                  const vv2 = getAttr(sc, 'val')
                  if (vv2) {
                    const { color: c } = resolveSchemeClr(vv2, sc, ctx)
                    if (c) {
                      colors.push(c)
                      alphas.push(parseAlpha(findDirectChildByLocal(sc, 'alpha') ?? findDescendantByLocal(sc, 'alpha')))
                    }
                  }
                }
              }
              continue
            }
            const sc2 = findDirectChildByLocal(gs, 'schemeClr') ?? findDescendantByLocal(gs, 'schemeClr')
            if (sc2) {
              const vv2 = getAttr(sc2, 'val')
              if (vv2) {
                const { color: c } = resolveSchemeClr(vv2, sc2, ctx)
                if (c) {
                  colors.push(c)
                  alphas.push(parseAlpha(findDirectChildByLocal(sc2, 'alpha') ?? findDescendantByLocal(sc2, 'alpha')))
                }
              }
            }
            continue
          }
          const { color, alpha } = colorFromSolid(solid, ctx)
          if (color) { colors.push(color); alphas.push(alpha) }
        }
        c1 = colors[0]; c2 = colors[1]
      }
      if (c1) {
        let angle: number | undefined
        const lin = findDirectChildByLocal(fillEl, 'lin') ?? findDescendantByLocal(fillEl, 'lin')
        if (lin) {
          const angStr = getAttr(lin, 'ang')
          if (angStr != null) { const n = parseInt(angStr, 10); if (Number.isFinite(n)) angle = (n / 60000) % 360 }
        }
        out.fill = { kind: 'gradient', color: c1, ...(c2 ? { color2: c2 } : {}), ...(angle !== undefined ? { angle } : {}), ...(alphas[0] !== undefined ? { alpha: alphas[0] } : {}), ...(alphas[1] !== undefined ? { alpha2: alphas[1] } : {}) }
      }
    } else if (fillKind === 'blipFill' && fillEl) {
      // blipFill: r:embed -> mediaRef via ctx.rels if available; else leave mediaRef undefined
      let embed: string | null = null
      const blip = findDirectChildByLocal(fillEl, 'blip') ?? findDescendantByLocal(fillEl, 'blip')
      if (blip) { embed = getAttr(blip, 'embed') ?? getAttr(blip, 'r:embed') ?? null }
      // ctx.rels not resolved here to media bytes — caller (parseDeck) may resolve; for deckXml direct, just expose placeholder mediaRef = embed target if ctx.rels provided
      let mediaRef: string | undefined
      if (embed && ctx.rels) {
        const tgt = ctx.rels.get(embed)
        if (tgt) mediaRef = tgt // parseDeck will convert to content-addressed later; deckXml selfcheck expects direct mapping? allow tgt
      }
      out.fill = { kind: 'picture', ...(mediaRef ? { mediaRef } : {}) }
    }
    // effects — detected but never rendered
    {
      const effects: DeckEffectKind[] = []
      const hasLocal = (name: string): boolean => {
        for (const c of directChildren) if (local(c) === name) return true
        return false
      }
      const hasDesc = (name: string): boolean => !!findDescendantByLocal(spPr, name)
      if (hasDesc('effectLst')) effects.push('effectLst')
      if (hasDesc('effectDag')) effects.push('effectDag')
      if (hasLocal('scene3d') || hasDesc('scene3d')) effects.push('scene3d')
      if (hasLocal('sp3d') || hasDesc('sp3d')) effects.push('sp3d')
      // a:extrusion lives inside sp3d; count once
      if (hasDesc('extrusion')) effects.push('extrusion')
      if (hasDesc('bevel') || hasDesc('bevelT') || hasDesc('bevelB')) effects.push('bevel3D')
      if (hasDesc('outerShdw') || hasDesc('innerShdw') || hasDesc('prstShdw')) effects.push('shadow')
      if (hasDesc('softEdge')) effects.push('softEdge')
      if (hasDesc('glow')) effects.push('glow')
      if (hasDesc('reflection')) effects.push('reflection')
      const uniq = [...new Set(effects)]
      if (uniq.length) { out.hasEffects = true; out.unsupportedEffects = uniq }
    }
    // line
    // find a:ln as direct child of spPr
    let ln: Element | null = null
    for (const c of directChildren) if (local(c) === 'ln') { ln = c; break }
    if (!ln) ln = findDirectChildByLocal(spPr, 'ln')
    if (ln) {
      const noFillLn = findDirectChildByLocal(ln, 'noFill') ?? null
      // check direct child vs descendant: if ln has noFill child -> line none
      let lnHasNoFill = false
      for (const cc of Array.from(ln.children)) if (local(cc as Element) === 'noFill') lnHasNoFill = true
      if (lnHasNoFill) {
        out.line = { none: true }
      } else {
        const line: ShapeLine = {}
        const wStr = getAttr(ln, 'w')
        if (wStr != null) { const n = parseInt(wStr, 10); if (Number.isFinite(n)) line.width = emuToPt(n) }
        const solid = findDirectChildByLocal(ln, 'solidFill') ?? findDescendantByLocal(ln, 'solidFill')
        if (solid) { const { color, scheme } = colorFromSolid(solid, ctx); if (color) { line.color = color; if (scheme) line.scheme = scheme } }
        const prstDash = findDirectChildByLocal(ln, 'prstDash') ?? findDescendantByLocal(ln, 'prstDash')
        if (prstDash) { const v = getAttr(prstDash, 'val'); if (v) line.dash = v }
        if (line.color !== undefined || line.width !== undefined || line.dash !== undefined) out.line = line
      }
    }
  }
  return out
}

export function shapePlaceholderType(sp: Element): string | null {
  const nv = findDirectChildByLocal(sp, 'nvSpPr') ?? findDescendantByLocal(sp, 'nvSpPr')
  if (!nv) return null
  const nvPr = findDirectChildByLocal(nv, 'nvPr') ?? findDescendantByLocal(nv, 'nvPr')
  if (!nvPr) return null
  const ph = findDirectChildByLocal(nvPr, 'ph') ?? findDescendantByLocal(nvPr, 'ph')
  if (!ph) return null
  const t = getAttr(ph, 'type')
  return t ?? null
}
