// ponytail: read-only docx styles/theme layer — real XML DOM via linkedom (same loader choice as parseDoc.ts/deckXml.ts);
// never regex over OOXML. Reads word/styles.xml docDefaults (rPr font/size/bold/italic/underline/color + pPr spacing/indent)
// and paragraph/character styles, plus word/theme/theme1.xml (a:fontScheme major/minor latin typeface + a:clrScheme slots).
// No numbering, table styles, conditional formatting, style shading/borders, or theme tint/shade/lumMod resolution.
// Upgrade when those appear in fixtures.

import type { DocParaDefaults, DocRunDefaults, DocStyle, DocTheme, DocStyles } from '../../../../../packages/shared/src/office/model'

export type { DocParaDefaults, DocRunDefaults, DocStyle, DocTheme, DocStyles }

export type ParsedDocStyles = {
  docDefaults?: { rPr?: DocRunDefaults; pPr?: DocParaDefaults }
  styles: DocStyle[]
}

// ── DOM helpers (namespace-robust, mirror deckXml/deckInherit) ─────────────────────────────────

function stripPrefix(t: string): string {
  const i = t.indexOf(':')
  return i >= 0 ? t.slice(i + 1) : t
}

function local(el: Element): string {
  const tag = ((el as unknown as { localName?: string }).localName ?? (el as unknown as { tagName?: string }).tagName ?? '') as string
  return stripPrefix(tag)
}

function attr(el: Element, name: string): string | null {
  if (!el) return null
  const attrs = (el as unknown as { attributes?: ArrayLike<{ name?: string; localName?: string; value?: string | null } | null> }).attributes
  if (attrs) {
    for (let i = 0; i < attrs.length; i++) {
      const a = attrs[i]
      if (!a) continue
      const qn = a.name ?? ''
      // linkedom keeps the namespace prefix in attribute names (e.g. "w:val"); match local name by stripping prefix.
      if (qn === name || stripPrefix(qn) === name) return a.value ?? null
    }
  }
  return null
}

function kids(el: Element): Element[] {
  const out: Element[] = []
  const c = (el as unknown as { children?: ArrayLike<Element | null> }).children
  if (!c) return out
  for (let i = 0; i < c.length; i++) {
    const x = c[i]
    if (x) out.push(x)
  }
  return out
}

function findLocal(parent: Element, wanted: string): Element | null {
  for (const c of kids(parent)) if (local(c) === wanted) return c
  return null
}

function findDescendantLocal(root: Element, wanted: string): Element | null {
  const stack: Element[] = [root]
  while (stack.length) {
    const cur = stack.shift()!
    for (const c of kids(cur)) {
      if (local(c) === wanted) return c
      stack.push(c)
    }
  }
  return null
}

function findByLocal(doc: Document, wanted: string): Element | null {
  const docEl = (doc as unknown as Document).documentElement as Element | null
  if (!docEl) return null
  const stack: Element[] = [docEl]
  while (stack.length) {
    const cur = stack.pop()!
    for (const c of kids(cur)) {
      if (local(c) === wanted) return c
      stack.push(c)
    }
  }
  return null
}

let _DOMParser: (new () => { parseFromString(xml: string, type: string): Document }) | null = null
function getDOMParserCtor(): new () => { parseFromString(xml: string, type: string): Document } {
  if (_DOMParser) return _DOMParser
  try {
    // ponytail: sync require for sync API (mirrors deckXml.getDOMParserCtor); caller parseDoc is async but theme/style reads are pure.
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
  } catch { /* fall through to global fallback */ }
  const g = globalThis as unknown as Record<string, unknown>
  if (typeof g['DOMParser'] === 'function') {
    _DOMParser = g['DOMParser'] as new () => { parseFromString(xml: string, type: string): Document }
    return _DOMParser
  }
  throw new Error('linkedom DOMParser not available')
}

function safeParse(xml: string): Document | null {
  if (!xml || typeof xml !== 'string') return null
  try {
    const Parser = getDOMParserCtor()
    return new Parser().parseFromString(xml, 'text/xml') as unknown as Document
  } catch {
    return null
  }
}

// ── shared rPr/pPr readers (used by both styles.xml and document.xml run rPr) ──────────────────

function isOn(el: Element): boolean {
  const v = (attr(el, 'val') ?? '').trim().toLowerCase()
  if (v === '') return true
  return v === '1' || v === 'true' || v === 'on'
}

function intAttr(el: Element, name: string): number | null {
  const raw = attr(el, name)
  if (raw == null || raw.trim() === '') return null
  const n = parseInt(raw.trim(), 10)
  return Number.isFinite(n) ? n : null
}

// Theme slot refs: the latin faces resolve through major/minor ascii/hAnsi, East-Asian faces
// through *EastAsia, complex-script faces through *Bidi. Values arrive like `minorHAnsi` /
// `minorEastAsia` / `minorBidi`; the major/minor prefix is what selects the slot.
function themeSlot(themeRef: string, theme: DocTheme | undefined, kind: 'latin' | 'ea' | 'cs'): string | undefined {
  if (!themeRef || !theme) return undefined
  const ref = themeRef.trim().toLowerCase()
  const major = ref.startsWith('major')
  const minor = ref.startsWith('minor')
  if (!major && !minor) return undefined
  if (kind === 'latin') return major ? theme.majorFont : theme.minorFont
  if (kind === 'ea') return major ? theme.majorFontEa : theme.minorFontEa
  return major ? theme.majorFontCs : theme.minorFontCs
}

// w:rFonts carries four script slots: ascii/hAnsi (latin), eastAsia (ea), cs (complex/bidi). Each is
// an explicit typeface or a theme ref; unresolved slots stay undefined (the caller keeps its default).
function resolveRPrFonts(rFonts: Element, theme?: DocTheme): { latin?: string; ea?: string; cs?: string } {
  const out: { latin?: string; ea?: string; cs?: string } = {}
  const ascii = (attr(rFonts, 'ascii') ?? '').trim()
  const hAnsi = (attr(rFonts, 'hAnsi') ?? '').trim()
  if (ascii || hAnsi) out.latin = ascii || hAnsi
  else {
    const ref = ((attr(rFonts, 'asciiTheme') ?? attr(rFonts, 'hAnsiTheme') ?? '') as string).trim()
    const f = themeSlot(ref, theme, 'latin')
    if (f) out.latin = f
  }
  const ea = (attr(rFonts, 'eastAsia') ?? '').trim()
  if (ea) out.ea = ea
  else {
    const f = themeSlot((attr(rFonts, 'eastAsiaTheme') ?? '').trim(), theme, 'ea')
    if (f) out.ea = f
  }
  // ECMA-376 spells the attribute `w:cstheme` (lowercase); accept the camel-case variant too.
  const cs = (attr(rFonts, 'cs') ?? '').trim()
  if (cs) out.cs = cs
  else {
    const f = themeSlot(((attr(rFonts, 'cstheme') ?? attr(rFonts, 'csTheme') ?? '') as string).trim(), theme, 'cs')
    if (f) out.cs = f
  }
  return out
}

// ── highlight / vertAlign (w:highlight 的 16 个命名色 + w:vertAlign) ──────────────────────────
// OOXML 只允许命名色，不写 #RRGGBB；这里映射成模型里的十六进制，写回时再映射回名字。
const HIGHLIGHT_NAMES: Record<string, string> = {
  black: '#000000', blue: '#0000FF', cyan: '#00FFFF', green: '#00FF00', magenta: '#FF00FF', red: '#FF0000',
  yellow: '#FFFF00', white: '#FFFFFF', darkBlue: '#000080', darkCyan: '#008080', darkGreen: '#008000',
  darkMagenta: '#800080', darkRed: '#800000', darkYellow: '#808000', darkGray: '#A0A0A0', lightGray: '#C0C0C0',
}

/** Run-level props parsed from rPr; the two extras are not doc defaults. */
export type ParsedRunProps = DocRunDefaults & { highlight?: string; vertAlign?: 'sub' | 'sup' }

export function parseRunProperties(rPr: Element | null | undefined, theme?: DocTheme): ParsedRunProps {
  const out: ParsedRunProps = {}
  if (!rPr) return out
  const b = findLocal(rPr, 'b')
  if (b && isOn(b)) out.bold = true
  const i = findLocal(rPr, 'i')
  if (i && isOn(i)) out.italic = true
  const u = findLocal(rPr, 'u')
  if (u) {
    const v = (attr(u, 'val') ?? '').trim().toLowerCase()
    if (v !== '' && v !== 'none' && v !== '0' && v !== 'false') out.underline = true
  }
  const color = findLocal(rPr, 'color')
  if (color) {
    const hex = (attr(color, 'val') ?? '').trim()
    if (hex && hex.toLowerCase() !== 'auto') {
      const h = hex.replace(/^#/, '').toUpperCase()
      if (/^[0-9A-F]{6}$/.test(h)) out.color = '#' + h
    } else {
      const themeColor = (attr(color, 'themeColor') ?? '').trim()
      if (themeColor && theme?.colors) {
        const c = theme.colors[themeColor]
        if (c) out.color = c
      }
    }
  }
  const sz = findLocal(rPr, 'sz')
  if (sz) {
    const v = (attr(sz, 'val') ?? '').trim()
    if (v !== '') {
      const n = Number(v)
      if (Number.isFinite(n) && n > 0) out.size = n / 2
    }
  }
  const rFonts = findLocal(rPr, 'rFonts')
  if (rFonts) {
    const f = resolveRPrFonts(rFonts, theme)
    if (f.latin) out.fontFamily = f.latin
    if (f.ea) out.fontFamilyEa = f.ea
    if (f.cs) out.fontFamilyCs = f.cs
  }
  // w:highlight val="none" 是「无高亮」，不落模型；其余命名色映射成 #RRGGBB。
  const hl = findLocal(rPr, 'highlight')
  if (hl) {
    const hex = HIGHLIGHT_NAMES[(attr(hl, 'val') ?? '').trim()]
    if (hex) out.highlight = hex
  }
  const va = findLocal(rPr, 'vertAlign')
  if (va) {
    const v = (attr(va, 'val') ?? '').trim().toLowerCase()
    if (v === 'subscript') out.vertAlign = 'sub'
    else if (v === 'superscript') out.vertAlign = 'sup'
  }
  return out
}

export function parseParaProperties(pPr: Element | null | undefined): DocParaDefaults {
  const out: DocParaDefaults = {}
  if (!pPr) return out
  const spacing = findLocal(pPr, 'spacing')
  if (spacing) {
    const sp: NonNullable<DocParaDefaults['spacing']> = {}
    const before = intAttr(spacing, 'before')
    if (before != null) sp.before = before
    const after = intAttr(spacing, 'after')
    if (after != null) sp.after = after
    const line = intAttr(spacing, 'line')
    if (line != null) sp.line = line
    const lineRule = (attr(spacing, 'lineRule') ?? '').trim()
    if (lineRule) sp.lineRule = lineRule
    if (Object.keys(sp).length) out.spacing = sp
  }
  const ind = findLocal(pPr, 'ind')
  if (ind) {
    const di: NonNullable<DocParaDefaults['indent']> = {}
    const left = intAttr(ind, 'left')
    if (left != null) di.left = left
    const right = intAttr(ind, 'right')
    if (right != null) di.right = right
    const firstLine = intAttr(ind, 'firstLine')
    if (firstLine != null) di.firstLine = firstLine
    const hanging = intAttr(ind, 'hanging')
    if (hanging != null) di.hanging = hanging
    if (Object.keys(di).length) out.indent = di
  }
  return out
}

// ── theme1.xml ──────────────────────────────────────────────────────────────

export function parseDocTheme(xml: string): DocTheme {
  const out: DocTheme = {}
  const doc = safeParse(xml)
  if (!doc) return out
  // a:majorFont / a:minorFont each carry a:latin (western), a:ea (east-asian) and a:cs (complex
  // script) typefaces. The ea/cs slots were previously dropped, so a document that stored its CJK
  // face only in the theme parsed as "no CJK font".
  const readFace = (face: Element, tag: string): string => {
    const el = findLocal(face, tag)
    return el ? (attr(el, 'typeface') ?? '').trim() : ''
  }
  const fontScheme = findByLocal(doc, 'fontScheme')
  if (fontScheme) {
    const majorFont = findLocal(fontScheme, 'majorFont')
    if (majorFont) {
      const latin = readFace(majorFont, 'latin')
      if (latin) out.majorFont = latin
      const ea = readFace(majorFont, 'ea')
      if (ea) out.majorFontEa = ea
      const cs = readFace(majorFont, 'cs')
      if (cs) out.majorFontCs = cs
    }
    const minorFont = findLocal(fontScheme, 'minorFont')
    if (minorFont) {
      const latin = readFace(minorFont, 'latin')
      if (latin) out.minorFont = latin
      const ea = readFace(minorFont, 'ea')
      if (ea) out.minorFontEa = ea
      const cs = readFace(minorFont, 'cs')
      if (cs) out.minorFontCs = cs
    }
  }
  const clrScheme = findByLocal(doc, 'clrScheme')
  if (clrScheme) {
    const colors: Record<string, string> = {}
    for (const c of kids(clrScheme)) {
      const key = local(c)
      if (!key) continue
      const srgb = findDescendantLocal(c, 'srgbClr')
      if (srgb) {
        const v = (attr(srgb, 'val') ?? '').trim()
        if (v && /^[0-9a-fA-F]{6}$/.test(v)) {
          colors[key] = '#' + v.toUpperCase()
          continue
        }
      }
      const sys = findDescendantLocal(c, 'sysClr')
      if (sys) {
        const v = (attr(sys, 'lastClr') ?? '').trim()
        if (v && /^[0-9a-fA-F]{6}$/.test(v)) colors[key] = '#' + v.toUpperCase()
      }
    }
    if (Object.keys(colors).length) out.colors = colors
  }
  return out
}

// ── styles.xml ───────────────────────────────────────────────────────────────

export function parseDocStyles(xml: string, theme?: DocTheme): ParsedDocStyles {
  const result: ParsedDocStyles = { styles: [] }
  const doc = safeParse(xml)
  if (!doc) return result
  const root = (doc as unknown as Document).documentElement as Element | null
  if (!root) return result

  const docDefaultsEl = findLocal(root, 'docDefaults')
  if (docDefaultsEl) {
    const rPrDefault = findLocal(docDefaultsEl, 'rPrDefault')
    const pPrDefault = findLocal(docDefaultsEl, 'pPrDefault')
    const rPr = rPrDefault ? parseRunProperties(findLocal(rPrDefault, 'rPr'), theme) : undefined
    const pPr = pPrDefault ? parseParaProperties(findLocal(pPrDefault, 'pPr')) : undefined
    if ((rPr && Object.keys(rPr).length) || (pPr && Object.keys(pPr).length)) {
      result.docDefaults = {
        ...(rPr && Object.keys(rPr).length ? { rPr } : {}),
        ...(pPr && Object.keys(pPr).length ? { pPr } : {}),
      }
    }
  }

  for (const styleEl of kids(root)) {
    if (local(styleEl) !== 'style') continue
    const id = (attr(styleEl, 'styleId') ?? '').trim()
    if (!id) continue // malformed entry without styleId → skip, never throw
    const st: DocStyle = { id }
    const name = findLocal(styleEl, 'name')
    const nameVal = name ? (attr(name, 'val') ?? '').trim() : ''
    if (nameVal) st.name = nameVal
    const type = (attr(styleEl, 'type') ?? '').trim()
    if (type) st.type = type
    const def = (attr(styleEl, 'default') ?? '').trim()
    if (def === '1' || def.toLowerCase() === 'true') st.default = true
    const basedOn = findLocal(styleEl, 'basedOn')
    const basedOnVal = basedOn ? (attr(basedOn, 'val') ?? '').trim() : ''
    if (basedOnVal) st.basedOn = basedOnVal
    const rPr = parseRunProperties(findLocal(styleEl, 'rPr'), theme)
    if (rPr && Object.keys(rPr).length) st.rPr = rPr
    const pPr = parseParaProperties(findLocal(styleEl, 'pPr'))
    if (pPr && Object.keys(pPr).length) st.pPr = pPr
    result.styles.push(st)
  }
  return result
}

// ── style resolution ─────────────────────────────────────────────────────────

function styleChain(styles: DocStyle[], styleId?: string): DocStyle[] {
  if (!styleId) return []
  const byId = new Map<string, DocStyle>()
  for (const s of styles) byId.set(s.id, s)
  const chain: DocStyle[] = []
  const seen = new Set<string>()
  let cur: string | undefined = styleId
  while (cur) {
    const s = byId.get(cur)
    if (!s || seen.has(cur)) break
    seen.add(cur)
    chain.push(s)
    cur = s.basedOn
  }
  chain.reverse() // root (base) → leaf (styleId)
  return chain
}

// ponytail: docDefaults is the base, basedOn chain layers on top, styleId wins; run-level explicit-off
// overrides are handled by the caller (parseDoc.extractRuns) since run rPr "off" must suppress style bold/italic.
export function resolveStyleRuns(parsed: ParsedDocStyles, styleId?: string): DocRunDefaults {
  const out: DocRunDefaults = { ...(parsed.docDefaults?.rPr ?? {}) }
  for (const s of styleChain(parsed.styles, styleId)) {
    if (s.rPr) Object.assign(out, s.rPr)
  }
  return out
}
