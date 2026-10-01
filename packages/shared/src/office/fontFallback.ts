// fontFallback.ts — the ONE place that answers "this document declared font X; what should a
// renderer/viewer try instead?". Consumers: renderDoc/renderDeck (preview + PDF HTML),
// artifact/pdf/wrapHtml (print fallback stack), artifact/officeIngest (xlsx table preview),
// artifact/exportFormats.pickFonts (pptx Windows-safe a:latin/a:ea names).
//
// Scope: pure data + pure functions. No npm dependency, no filesystem, no machine-font probing —
// that is what FontInventory is for (injected by the renderer via document.fonts.check /
// queryLocalFonts, or by the render engine once it is wired). Nothing here reads the host's fonts,
// so the selfcheck never depends on what is installed on the test machine.
//
// Source basis for the substitution groups (checked 2026-10-01, LibreOffice/core master
// officecfg/registry/data/org/openoffice/VCL.xcu, <node oor:name="…"><prop oor:name="SubstFonts">):
//   calibri    → carlito          cambria       → caladea
//   arial      → liberationsans; arimo; helvetica
//   helvetica  → liberationsans; arial
//   timesnewroman → thorndale; liberationserif; times
//   couriernew → cumberland; cousine; liberationmono; dejavusansmono
//   georgia    → bell; charter; timesnewroman
//   verdana    → segoe; lucidasans; …; arial   tahoma → …; arial
//   simsun     → fzsongti; msunglightsc; nsimsun; arplshanheisununi; song
//   simhei     → fzhei; zycjkhei; mhei; hei; …
// Carlito is metric-compatible with Calibri and Caladea with Cambria (that is why LibreOffice ships
// and substitutes them — Design blog "Dealing with Missing Fonts", 2016-10-21). Upstream has NO
// separate `calibri light` node: LibreOffice normalises Calibri Light onto the Calibri family (light
// weight) and therefore substitutes Carlito; the mapping below mirrors that.
// The Windows-safe pair the pptx path emits is a DIFFERENT concern (see WIN_LATIN_PREF/WIN_EA_SAFE)
// and is kept byte-for-byte as it was before this file existed.

export type FontCategory = 'serif' | 'sans' | 'mono' | 'cjk'

/** A declared family → the generic category it belongs to plus ordered substitutes (best first). */
export type FontEntry = {
  category: FontCategory
  candidates: string[]
}

const SANS = (candidates: string[]): FontEntry => ({ category: 'sans', candidates })
const SERIF = (candidates: string[]): FontEntry => ({ category: 'serif', candidates })
const MONO = (candidates: string[]): FontEntry => ({ category: 'mono', candidates })
const CJK = (candidates: string[]): FontEntry => ({ category: 'cjk', candidates })

/**
 * Declared family (lowercased, single-spaced) → fallback plan. This is deliberately a small,
 * high-value table (the fonts real Office/HTML documents declare), not an exhaustive font database.
 * A family absent from the table still gets the generic CJK chain from fontStackOf/composeStack.
 */
export const FONT_FALLBACK: Record<string, FontEntry> = {
  // ── metric-compatible Office ↔ LibreOffice group (VCL.xcu) ──────────────────────────────────
  'calibri': SANS(['Carlito']),
  'calibri light': SANS(['Carlito', 'Calibri']),
  'cambria': SERIF(['Caladea']),
  'carlito': SANS(['Calibri']),
  'caladea': SERIF(['Cambria']),

  // ── common Latin faces → the cross-platform metric-compatible families ──────────────────────
  'arial': SANS(['Liberation Sans', 'Arimo', 'Helvetica']),
  'helvetica': SANS(['Liberation Sans', 'Arial']),
  'segoe ui': SANS(['Liberation Sans', 'Noto Sans', 'Arial']),
  'verdana': SANS(['DejaVu Sans', 'Liberation Sans', 'Arial']),
  'tahoma': SANS(['DejaVu Sans', 'Liberation Sans', 'Arial']),
  'trebuchet ms': SANS(['DejaVu Sans', 'Liberation Sans']),
  'georgia': SERIF(['Liberation Serif', 'Times New Roman']),
  'times new roman': SERIF(['Liberation Serif', 'Tinos', 'Nimbus Roman']),
  'consolas': MONO(['Liberation Mono', 'DejaVu Sans Mono', 'Courier New']),
  'courier new': MONO(['Liberation Mono', 'Cousine', 'DejaVu Sans Mono']),
  'monaco': MONO(['DejaVu Sans Mono', 'Liberation Mono']),
  'menlo': MONO(['DejaVu Sans Mono', 'Liberation Mono']),
  'roboto': SANS(['Noto Sans', 'Arial']),
  'inter': SANS(['Noto Sans', 'Segoe UI', 'Arial']),
  'noto sans': SANS(['Liberation Sans', 'Arial']),
  'noto serif': SERIF(['Liberation Serif', 'Times New Roman']),

  // ── CJK faces → the other platform's default (Windows/macOS/Linux coverage) ────────────────
  'microsoft yahei': CJK(['Noto Sans SC', 'PingFang SC', 'SimSun']),
  'microsoft jhenghei': CJK(['PingFang TC', 'Noto Sans TC', 'PMingLiU']),
  'pingfang sc': CJK(['Noto Sans SC', 'Microsoft YaHei', 'SimSun']),
  'pingfang tc': CJK(['Microsoft JhengHei', 'Noto Sans TC', 'PMingLiU']),
  'noto sans sc': CJK(['Source Han Sans SC', 'Microsoft YaHei', 'PingFang SC']),
  'noto serif sc': CJK(['Source Han Serif SC', 'SimSun', 'Songti SC']),
  'source han sans sc': CJK(['Noto Sans SC', 'Microsoft YaHei', 'PingFang SC']),
  'source han serif sc': CJK(['Noto Serif SC', 'SimSun', 'Songti SC']),
  'simsun': CJK(['NSimSun', 'Songti SC', 'Noto Serif SC', 'FZSongTi']),
  'nsimsun': CJK(['SimSun', 'Songti SC', 'Noto Serif SC']),
  'simhei': CJK(['Noto Sans SC', 'Microsoft YaHei', 'PingFang SC']),
  'kaiti': CJK(['STKaiti', 'Noto Serif SC', 'SimSun']),
  'dengxian': CJK(['Microsoft YaHei', 'Noto Sans SC']),
  'songti sc': CJK(['SimSun', 'Noto Serif SC']),
  'yu gothic': CJK(['Meiryo', 'Noto Sans JP', 'MS Gothic']),
  'meiryo': CJK(['Yu Gothic', 'Noto Sans JP', 'MS Gothic']),
  'malgun gothic': CJK(['Noto Sans KR', 'Apple SD Gothic Neo', 'Gulim']),
}

// ── shared HTML/preview font stacks (single source for preview + print wrapper) ────────────────

/** CJK faces every preview stack guarantees, in the order the pipelines already emitted. */
export const CJK_UI_FAMILIES = ['Microsoft YaHei', 'PingFang SC', 'Noto Sans SC'] as const
/** Colour-emoji faces appended after the CJK faces so emoji never fall into a font without them. */
export const EMOJI_UI_FAMILIES = ['Segoe UI Emoji', 'Apple Color Emoji', 'Noto Color Emoji'] as const

/**
 * Default UI/text body stack. Byte-for-byte the string the preview/print wrapper already shipped
 * (wrapHtml FRAGMENT_STYLE/COMPLETE_CSS); kept here so there is one source of the CJK+emoji faces.
 * NOTE the tight commas: this string is asserted byte-identical by pdf/wrapHtml.selfcheck.mjs.
 */
export const UI_CJK_STACK =
  `-apple-system,"Segoe UI",` +
  CJK_UI_FAMILIES.map((f) => `"${f}"`).join(',') +
  `,"SimSun",` +
  EMOJI_UI_FAMILIES.map((f) => `"${f}"`).join(',') +
  ',sans-serif'

/** The stack renderDeck puts on a `.slide` section (single quotes, no emoji — unchanged). */
export const DECK_SLIDE_STACK = `-apple-system,'Segoe UI','Microsoft YaHei','PingFang SC','Noto Sans SC','SimSun',sans-serif`

// ── pptx Windows-safe name picker tables (moved out of exportFormats.ts verbatim) ──────────────
// The pptx names fonts for a PowerPoint viewer, i.e. a Windows box, regardless of where the export
// ran. Order = availability preference (a stack listing Helvetica before Arial must still land on a
// face the viewer actually has). These are NOT substitution pairs; keep them exactly as they were.
export const WIN_LATIN_PREF: [string, string][] = [['Segoe UI', 'segoe ui'], ['Arial', 'arial'], ['Calibri', 'calibri'], ['Cambria', 'cambria'], ['Georgia', 'georgia'], ['Times New Roman', 'times new roman'], ['Verdana', 'verdana'], ['Tahoma', 'tahoma'], ['Trebuchet MS', 'trebuchet ms'], ['Consolas', 'consolas'], ['Courier New', 'courier new'], ['Helvetica', 'helvetica']]
export const WIN_EA_SAFE: [string, string][] = [['Microsoft YaHei', 'microsoft yahei'], ['Microsoft YaHei', 'msyh'], ['Microsoft JhengHei', 'microsoft jhenghei'], ['SimSun', 'simsun'], ['NSimSun', 'nsimsun'], ['SimHei', 'simhei'], ['KaiTi', 'kaiti'], ['DengXian', 'dengxian'], ['Yu Gothic', 'yu gothic'], ['Meiryo', 'meiryo'], ['Malgun Gothic', 'malgun gothic']]
/** Families that are webfont CJK subsets (Inter/Noto/…): they name the EA side, not the latin side. */
export const CJK_STACK_HINTS = ['noto sans sc', 'noto serif sc', 'source han', '思源']

/** True when a font-family stack entry is a CJK webfont (used by the pptx name picker). */
export function isCjkStackFamily(f: string): boolean {
  const low = f.toLowerCase()
  return CJK_STACK_HINTS.some((h) => low.includes(h))
}

// ── availability ───────────────────────────────────────────────────────────────────────────────

/** A predicate ("is this family installed?") — the injectable seam. */
export type FontAvailable = (family: string) => boolean
/** Any of: a predicate, a Set of names, or a FontInventory-shaped object. */
export type Availability = FontAvailable | ReadonlySet<string> | Iterable<string> | { has(family: string): boolean }

/** Injectables the renderer/engine will supply later (document.fonts.check / queryLocalFonts / kit). */
export type FontInventory = {
  /** true when the family (case-insensitive) is available/installed */
  has(family: string): boolean
  /** optional: the full list, for diagnostics only */
  families?(): string[]
}

function normKey(f: string): string {
  return String(f ?? '').trim().toLowerCase().replace(/\s+/g, ' ')
}

function toPredicate(available?: Availability): FontAvailable | null {
  if (!available) return null
  if (typeof available === 'function') return (f) => (available as FontAvailable)(f)
  if (available instanceof Set) {
    const set = new Set<string>()
    for (const n of available) set.add(normKey(n))
    return (f) => set.has(normKey(f))
  }
  if (typeof (available as { has?: unknown }).has === 'function') {
    return (f) => (available as { has(family: string): boolean }).has(f)
  }
  const set = new Set<string>()
  for (const n of available as Iterable<string>) set.add(normKey(n))
  return (f) => set.has(normKey(f))
}

function heuristicCategory(family: string): FontCategory {
  const f = normKey(family)
  if (f === 'monospace' || /mono|courier|consol|menlo|monaco|typewriter|fixed/.test(f)) return 'mono'
  if (/song|sun|ming|hei|kai|jhenghei|yahei|gothic|mincho|pingfang|han|宋|黑|楷|明|ゴシック|明朝|고딕|굴림/.test(f)) return 'cjk'
  if (f === 'serif' || /\bserif\b/.test(f)) return 'serif'
  if (f === 'sans-serif' || /\bsans\b/.test(f)) return 'sans'
  return 'sans' // unknown faces fall on the UI default, matching the preview stacks
}

/** serif / sans / mono / cjk for a declared family (table first, then a name heuristic). */
export function categoryOf(family: string): FontCategory {
  const entry = FONT_FALLBACK[normKey(family)]
  return entry ? entry.category : heuristicCategory(family)
}

/**
 * The family a renderer should actually use for `declared`.
 *  - with an inventory: the declaration itself when available, else the first available candidate,
 *    else the declaration unchanged (the caller then reports it via missingFonts);
 *  - without one: the table's best substitute (Calibri → Carlito), or the declaration when the
 *    table has no entry.
 */
export function resolveFamily(declared: string, available?: Availability): string {
  const raw = String(declared ?? '').trim()
  if (!raw) return raw
  const entry = FONT_FALLBACK[normKey(raw)]
  const pred = toPredicate(available)
  if (!pred) return entry ? (entry.candidates[0] ?? raw) : raw
  if (pred(raw)) return raw
  for (const c of entry?.candidates ?? []) if (pred(c)) return c
  return raw
}

function quote(f: string): string {
  return '"' + f.replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"'
}

/**
 * CSS `font-family` value for one or more declared families: each declaration first, then the
 * table's substitutes, then the shared CJK chain, then the generic. The generic tail stays
 * `sans-serif` for every category on purpose — this string is consumed by the preview AND the PDF
 * export, and changing the pixel/line-break behaviour of existing documents is out of scope.
 * With no inventory the substitutes are all listed (that is what a CSS stack is for); with an
 * inventory only substitutes known to be present are listed.
 */
export function composeStack(families: Iterable<string>, available?: Availability): string {
  const pred = toPredicate(available)
  const out: string[] = []
  const seen = new Set<string>()
  const add = (f: string): void => {
    const k = normKey(f)
    if (!k || seen.has(k)) return
    seen.add(k)
    out.push(quote(f))
  }
  for (const fam of families) {
    const raw = String(fam ?? '').trim()
    if (!raw) continue
    add(raw)
    for (const c of FONT_FALLBACK[normKey(raw)]?.candidates ?? []) {
      if (pred && !pred(c)) continue
      add(c)
    }
  }
  for (const c of CJK_UI_FAMILIES) add(c)
  out.push('sans-serif')
  return out.join(', ')
}

/** CSS `font-family` value for a single declared family (see composeStack). */
export function fontStackOf(family: string, available?: Availability): string {
  return composeStack([family], available)
}

/** Build a FontInventory from a plain list of names (tests, and the renderer/engine seam). */
export function inventoryFromNames(names: Iterable<string>): FontInventory {
  const set = new Set<string>()
  for (const n of names) {
    const k = normKey(n)
    if (k) set.add(k)
  }
  return {
    has: (f: string) => set.has(normKey(f)),
    families: () => [...set],
  }
}

/**
 * Declared families that the inventory does NOT cover — the "declared here, absent on this machine"
 * diagnostic (same semantics as LibreOffice/kit's missing-font warning). A declared family counts
 * as satisfied when it is present itself OR when one of its table substitutes is present (that is
 * exactly what LibreOffice does on substitution), e.g. Calibri declared + Carlito installed is NOT
 * missing. Output preserves input order and dedupes case-insensitively.
 */
export function missingFonts(declaredFamilies: Iterable<string>, inventory: FontInventory): string[] {
  const pred = toPredicate(inventory)
  const out: string[] = []
  const seen = new Set<string>()
  for (const d of declaredFamilies) {
    const raw = String(d ?? '').trim()
    const k = normKey(raw)
    if (!k || seen.has(k)) continue
    seen.add(k)
    if (pred && pred(raw)) continue
    const entry = FONT_FALLBACK[k]
    if (entry && pred && entry.candidates.some((c) => pred(c))) continue
    out.push(raw)
  }
  return out
}
