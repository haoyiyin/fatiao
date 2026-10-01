// ponytail: inherited pptx slide state — theme colours/fonts + layout/master placeholder text/geometry. No clrMap translation, no txStyles/lstStyle font-size inheritance.
// Upgrade when needing clrMap remapping (tx1->dk2 etc.), txStyles/lstStyle chains, or table/chart placeholder inheritance.
import type { DeckPara } from './officeModel'
import { loadSlideDom, readShapeText, shapeBox, shapesOf } from './deckXml'
import type { DeckCtx } from './deckXml'

export type InheritedText = { paras: DeckPara[]; lines: string[] }

// ── helpers (mirrors deckXml local-name traversal) ────────────────────────
function local(el: Element): string {
  const tag = ((el as unknown as { localName?: string }).localName ?? (el as unknown as { tagName?: string }).tagName ?? '') as string
  const idx = tag.indexOf(':')
  return idx >= 0 ? tag.slice(idx + 1) : tag
}
function getAttr(el: Element, name: string): string | null {
  return el.getAttribute(name)
}
function allElements(root: ParentNode): Element[] {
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
function findDirectChildByLocal(parent: Element, wanted: string): Element | null {
  for (const c of Array.from(parent.children)) if (local(c as Element) === wanted) return c as Element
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
function findByLocal(doc: Document, wanted: string): Element | null {
  for (const el of allElements(doc as unknown as ParentNode)) if (local(el) === wanted) return el
  return null
}
function safeParse(xml: string): Document | null {
  if (!xml || typeof xml !== 'string') return null
  try {
    return loadSlideDom(xml) as unknown as Document
  } catch {
    return null
  }
}
function getPlaceholderTypeWithDefault(sp: Element): string | null {
  const nv = findDirectChildByLocal(sp, 'nvSpPr') ?? findDescendantByLocal(sp, 'nvSpPr')
  if (!nv) return null
  const nvPr = findDirectChildByLocal(nv, 'nvPr') ?? findDescendantByLocal(nv, 'nvPr')
  if (!nvPr) return null
  const ph = findDirectChildByLocal(nvPr, 'ph') ?? findDescendantByLocal(nvPr, 'ph')
  if (!ph) return null
  // typeless <p:ph> defaults to 'body' (OOXML). deckXml.shapePlaceholderType returns null for same case;
  // asymmetry documented — geometry inherits as 'body' while parseDeck text path via shapePlaceholderType currently does not for typeless slides (intentional until that module is touched).
  return getAttr(ph, 'type') ?? 'body'
}
function getPlaceholderIdxWithDefault(sp: Element): number | null {
  const nv = findDirectChildByLocal(sp, 'nvSpPr') ?? findDescendantByLocal(sp, 'nvSpPr')
  if (!nv) return null
  const nvPr = findDirectChildByLocal(nv, 'nvPr') ?? findDescendantByLocal(nv, 'nvPr')
  if (!nvPr) return null
  const ph = findDirectChildByLocal(nvPr, 'ph') ?? findDescendantByLocal(nvPr, 'ph')
  if (!ph) return null
  // OOXML default idx is 0, so absent ≡ 0
  const raw = getAttr(ph, 'idx')
  if (raw == null || raw === '') return 0
  const n = parseInt(raw, 10)
  if (!Number.isFinite(n) || n < 0) return 0
  return n
}
function findPlaceholderShape(doc: Document, wanted: string, wantedIdx: number | null = null): Element | null {
  let list: Element[] = []
  try {
    list = shapesOf(doc as unknown as Document)
  } catch {
    return null
  }
  for (const sp of list) {
    const t = getPlaceholderTypeWithDefault(sp)
    if (t !== wanted) continue
    if (wantedIdx != null) {
      const idx = getPlaceholderIdxWithDefault(sp)
      // idx defaults to 0 (absent ≡ 0)
      if (idx !== wantedIdx) continue
    }
    return sp
  }
  return null
}
function tryExtractInherited(xml: string, wanted: string, wantedIdx: number | null = null): InheritedText | null {
  const doc = safeParse(xml)
  if (!doc) return null
  const shape = findPlaceholderShape(doc, wanted, wantedIdx)
  if (!shape) return null
  let txt: ReturnType<typeof readShapeText>
  try {
    txt = readShapeText(shape, {})
  } catch {
    return null
  }
  if (!txt.paras.length) return null
  return { paras: txt.paras, lines: txt.lines }
}

// ── exports ───────────────────────────────────────────────────────────────
// ponytail: no clrMap translation (tx1->dk2 etc.) — colours returned as declared. Upgrade when mapping needed.
export function buildThemeColors(themeXml: string): Map<string, string> {
  const out = new Map<string, string>()
  const doc = safeParse(themeXml)
  if (!doc) return out
  const clrScheme = findByLocal(doc, 'clrScheme')
  if (!clrScheme) return out
  for (const c of Array.from(clrScheme.children)) {
    const el = c as Element
    const key = local(el)
    if (!key) continue
    const srgb = findDescendantByLocal(el, 'srgbClr')
    if (srgb) {
      const v = getAttr(srgb, 'val')
      if (v && /^[0-9a-fA-F]{6}$/.test(v)) out.set(key, `#${v.toUpperCase()}`)
      continue
    }
    const sys = findDescendantByLocal(el, 'sysClr')
    if (sys) {
      const v = getAttr(sys, 'lastClr')
      if (v && /^[0-9a-fA-F]{6}$/.test(v)) out.set(key, `#${v.toUpperCase()}`)
      continue
    }
  }
  return out
}

// Theme font scheme as declared. `major`/`minor` stay the latin typefaces (unchanged public shape);
// the *Ea/*Cs slots carry a:ea / a:cs so a run's `+mj-ea` / `+mn-cs` reference can resolve to a real
// family. Names are returned verbatim — no substitution/fallback to an installed font.
// ponytail: font size tokens still ignored. Upgrade when full font scheme needed.
export type ThemeFonts = { major?: string; minor?: string; majorEa?: string; minorEa?: string; majorCs?: string; minorCs?: string }
export function buildThemeFonts(themeXml: string): ThemeFonts {
  const doc = safeParse(themeXml)
  if (!doc) return {}
  const fontScheme = findByLocal(doc, 'fontScheme')
  if (!fontScheme) return {}
  // a:majorFont / a:minorFont each hold a:latin, a:ea, a:cs (plus the a:font script list).
  const pickFace = (font: Element | null, kind: string): string | undefined => {
    if (!font) return undefined
    const el = findDirectChildByLocal(font, kind) ?? findDescendantByLocal(font, kind)
    if (!el) return undefined
    const tf = getAttr(el, 'typeface')
    if (tf == null) return undefined
    const v = tf.trim()
    return v ? v : undefined
  }
  const majorFont = findDescendantByLocal(fontScheme, 'majorFont')
  const minorFont = findDescendantByLocal(fontScheme, 'minorFont')
  const res: ThemeFonts = {}
  const major = pickFace(majorFont, 'latin'); if (major) res.major = major
  const minor = pickFace(minorFont, 'latin'); if (minor) res.minor = minor
  const majorEa = pickFace(majorFont, 'ea'); if (majorEa) res.majorEa = majorEa
  const minorEa = pickFace(minorFont, 'ea'); if (minorEa) res.minorEa = minorEa
  const majorCs = pickFace(majorFont, 'cs'); if (majorCs) res.majorCs = majorCs
  const minorCs = pickFace(minorFont, 'cs'); if (minorCs) res.minorCs = minorCs
  return res
}

// ponytail: only p:sp placeholders considered; no cxnSp/pic/graphicFrame inheritance. Upgrade when richer placeholder kinds needed.
export function readLayoutText(layoutXml: string, masterXml: string | null, placeholderType: string | null, placeholderIdx: number | null = null): InheritedText | null {
  if (placeholderType == null || placeholderType === '') return null
  const wanted = placeholderType
  const wantedIdx = placeholderIdx != null && Number.isFinite(placeholderIdx) && placeholderIdx >= 0 ? placeholderIdx : null
  if (layoutXml && typeof layoutXml === 'string') {
    const hit = tryExtractInherited(layoutXml, wanted, wantedIdx)
    if (hit) return hit
  }
  if (masterXml && typeof masterXml === 'string') {
    const hit = tryExtractInherited(masterXml, wanted, wantedIdx)
    if (hit) return hit
  }
  return null
}

// ponytail: EMU->percent uses deckXml.shapeBox; duplication noted if math ever diverges. Upgrade when slide size comes from presentation.xml.
export function resolvePlaceholderBox(
  slideSp: Element,
  layoutXml: string | null,
  masterXml: string | null,
  ctx: DeckCtx,
): { x: number; y: number; w: number; h: number } | null {
  if (!slideSp) return null
  try {
    const existing = shapeBox(slideSp, ctx)
    if (existing) return null
  } catch {
    // treat as missing geometry
  }
  const wanted = getPlaceholderTypeWithDefault(slideSp)
  if (!wanted) return null
  const wantedIdx = getPlaceholderIdxWithDefault(slideSp)
  // OOXML default idx is 0, so absent ≡ 0 (wantedIdx is 0 when ph has no idx)
  const idxForMatch = wantedIdx != null ? wantedIdx : null
  const tryResolve = (xml: string | null): { x: number; y: number; w: number; h: number } | null => {
    if (!xml || typeof xml !== 'string') return null
    const doc = safeParse(xml)
    if (!doc) return null
    const match = findPlaceholderShape(doc, wanted, idxForMatch)
    if (!match) return null
    try {
      return shapeBox(match, ctx)
    } catch {
      return null
    }
  }
  const fromLayout = tryResolve(layoutXml)
  if (fromLayout) return fromLayout
  const fromMaster = tryResolve(masterXml)
  if (fromMaster) return fromMaster
  return null
}
