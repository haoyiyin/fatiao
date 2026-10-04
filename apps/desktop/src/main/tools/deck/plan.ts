/**
 * deck/plan — the diversity-v2 selector (minimal, content-driven).
 *
 * Frozen contract (L1 imports these shapes; do not rename/re-shape):
 *   planPages, pickTheme, deckCatalog.
 *
 * There is deliberately NO `STARTER_FAMILIES` constant and no fixed page list:
 * the sequence is planned from the 37-family catalog, the page semantics and the
 * per-cwd memory (`.deck-style.json`). Two runs in one folder differ; different
 * audiences differ; the starter always has >= 6 distinct families.
 */
import {
  AUDIENCE_FAMILY_ORDER,
  AUDIENCES,
  DEFAULT_ROTATION,
  DECK_STYLE_FILE,
  FAMILIES,
  THEME_AUDIENCES,
  THEME_RECENCY,
  asStringArray,
  hash32,
  listThemes,
  readDeckStyle,
  resolveSkillRoot,
  writeDeckStyle,
} from './catalog'

export type DeckRole = 'cover' | 'body' | 'closing'

export interface PagePlanEntry {
  role: DeckRole
  family: string
  headline: string
}

export interface Brief {
  /** The user's request, verbatim. */
  brief: string
  audience?: string
  pageCount?: number
  content?: { title: string; points: string[] }[]
}

const DEFAULT_PAGES = 8
const MIN_PAGES = 6 // the starter floor: >= 6 distinct families needs >= 6 pages
const MAX_PAGES = 24

const META = new Map(FAMILIES.map((f) => [f.slug, f]))
const COVER_POOL = FAMILIES.filter((f) => f.role === 'cover').map((f) => f.slug)
const CLOSING_POOL = [...FAMILIES.filter((f) => f.role === 'closing').map((f) => f.slug), 'quote-large']
const CLOSING_DENSITY = META.get(CLOSING_POOL[0])?.density ?? 'loose'
const ALL_BODY = FAMILIES.filter((f) => f.role === 'body').map((f) => f.slug)

// Page semantics -> preferred families. Every list also exists in ALL_BODY, so a
// semantic hint only reorders; it never narrows the catalog.
const SEMANTICS: Record<string, string[]> = {
  number: ['hero-number', 'kpi-row', 'chart-bars', 'chart-trend'],
  data: ['chart-trend', 'chart-bars', 'table-sparse', 'table', 'kpi-row'],
  process: ['steps-vertical', 'process-steps', 'flow-pipeline', 'timeline-vertical'],
  comparison: ['dual-compare', 'comparison', 'pros-cons', 'compare-weighted', 'matrix-2x2'],
  timeline: ['timeline-h', 'timeline-vertical', 'gantt', 'roadmap'],
  quote: ['quote-large', 'big-quote', 'quote-portrait'],
  code: ['terminal', 'code-diff'],
  matrix: ['matrix-2x2', 'stack-layers'],
  diagram: ['flow-pipeline', 'mindmap', 'funnel', 'pyramid', 'stack-layers', 'mosaic'],
  gallery: ['mosaic', 'bleed-image'],
  checklist: ['todo-checklist', 'agenda'],
  table: ['table-sparse', 'table'],
  generic: [],
}

/** Infer the page's kind from its headline + points (order matters: specific before generic). */
export function inferKind(text: string): string {
  const t = text || ''
  if (/(引用|quote|名言|语录)/i.test(t)) return 'quote'
  if (/(步骤|流程|step|process|phase|阶段一)/i.test(t)) return 'process'
  if (/(对比|比较|vs\.?|versus|优劣|pros|cons)/i.test(t)) return 'comparison'
  if (/(时间线|路线|roadmap|milestone|里程碑|排期|甘特)/i.test(t)) return 'timeline'
  if (/(代码|code|终端|terminal|命令|script)/i.test(t)) return 'code'
  if (/(矩阵|matrix|四象限)/i.test(t)) return 'matrix'
  if (/(漏斗|funnel|金字塔|pyramid|分层|层次|堆叠)/i.test(t)) return 'diagram'
  if (/(图集|画廊|相册|gallery|mosaic)/i.test(t)) return 'gallery'
  if (/(清单|checklist|待办|agenda|议程)/i.test(t)) return 'checklist'
  if (/(表格|table|数据表)/i.test(t)) return 'table'
  if (/(数据|图表|指标|metric|kpi|趋势|增长)/i.test(t)) return 'data'
  if (/\d[\d,.]*\s*%|\d+\.\d+|\b\d{2,}\b/.test(t)) return 'number'
  return 'generic'
}

function unique(list: string[]): string[] {
  return [...new Set(list)]
}

/** Body families in preference order for one page: semantics, then audience, then the full catalog. */
function bodyCandidates(kind: string, audience: string | undefined): string[] {
  const sem = SEMANTICS[kind] ?? []
  const aud = (audience && AUDIENCE_FAMILY_ORDER[audience]) || []
  return unique([...sem.filter((f) => ALL_BODY.includes(f)), ...aud.filter((f) => ALL_BODY.includes(f)), ...ALL_BODY])
}

/** Prefer unseen; among those prefer a density step on both sides; relax only as a last resort. */
function chooseFamily(
  ordered: string[],
  used: Set<string>,
  prevFamily: string | null,
  prevDensity: string | null,
  nextDensity: string | null = null,
): string | null {
  const avail = ordered.filter((f) => !used.has(f) && f !== prevFamily)
  if (!avail.length) return null
  const steps = (f: string): boolean => {
    const d = META.get(f)?.density
    return d !== prevDensity && (nextDensity == null || d !== nextDensity)
  }
  return avail.find(steps) ?? avail.find((f) => META.get(f)?.density !== prevDensity) ?? avail[0]
}

interface StoredPlan {
  families: string[]
}

function readRecentPlans(state: Record<string, unknown>): string[][] {
  const plans = state['plans']
  if (!plans || typeof plans !== 'object' || Array.isArray(plans)) return []
  const out: string[][] = []
  for (const entries of Object.values(plans as Record<string, unknown>)) {
    if (!Array.isArray(entries)) continue
    for (const entry of entries) {
      const fams = entry && typeof entry === 'object' ? (entry as { families?: unknown }).families : null
      const list = asStringArray(fams)
      if (list.length) out.push(list)
    }
  }
  return out
}

function rememberPlan(state: Record<string, unknown>, audience: string | undefined, families: string[]): void {
  const plans: Record<string, unknown> =
    state['plans'] && typeof state['plans'] === 'object' && !Array.isArray(state['plans'])
      ? (state['plans'] as Record<string, unknown>)
      : {}
  const key = audience || ''
  const entries = Array.isArray(plans[key]) ? (plans[key] as unknown[]) : []
  const deduped: StoredPlan[] = []
  const seen = new Set<string>()
  for (const entry of [{ families }, ...entries]) {
    const fams = entry && typeof entry === 'object' ? asStringArray((entry as { families?: unknown }).families) : []
    if (!fams.length) continue
    const sig = fams.join('|')
    if (seen.has(sig)) continue
    seen.add(sig)
    deduped.push({ families: fams })
  }
  plans[key] = deduped.slice(0, 6)
  state['plans'] = plans
}

function pageCountFor(input: Brief): number {
  const natural = input.content && input.content.length ? input.content.length + 2 : DEFAULT_PAGES
  const want = input.pageCount ?? natural
  return Math.min(Math.max(want, MIN_PAGES), MAX_PAGES)
}

/**
 * Plan one family per page. Roles are fixed (page 1 cover, last closing, middle
 * body); families are chosen per page from all 37, no repeats, no adjacent
 * repeats, adjacent pages differ in density, >= 6 distinct families in a starter.
 */
export function planPages(input: Brief, opts: { cwd: string }): PagePlanEntry[] {
  const audience = input.audience && THEME_AUDIENCES[input.audience] ? input.audience : undefined
  const pages = pageCountFor(input)
  const state = readDeckStyle(opts.cwd)
  const avoid = new Set(readRecentPlans(state).flat())

  const roles: DeckRole[] = Array.from({ length: pages }, (_, i) => (i === 0 ? 'cover' : i === pages - 1 ? 'closing' : 'body'))

  const used = new Set<string>()
  const entries: PagePlanEntry[] = []
  let prevFamily: string | null = null
  let prevDensity: string | null = null
  let bodyIndex = 0

  for (let roleIndex = 0; roleIndex < roles.length; roleIndex++) {
    const role = roles[roleIndex]
    let ordered: string[]
    if (role === 'cover') ordered = COVER_POOL
    else if (role === 'closing') ordered = CLOSING_POOL
    else {
      const block = input.content?.[bodyIndex]
      const kind = inferKind(block ? `${block.title} ${block.points.join(' ')}` : '')
      ordered = bodyCandidates(kind, audience)
      bodyIndex++
    }
    // Re-roll the same preference but put families this cwd already used last,
    // so consecutive runs differ while a single run still follows semantics.
    const fresh = ordered.filter((f) => !avoid.has(f))
    const stale = ordered.filter((f) => avoid.has(f))
    const orderedAvoidLast = [...fresh, ...stale]
    // The last body page must also differ from the fixed closing bucket
    // (`cta-closing`/`cta`/`quote-large` all read as loose), or the deck ends
    // on two adjacent same-density pages.
    const nextDensity = roles[roleIndex + 1] === 'closing' ? CLOSING_DENSITY : null

    let family = chooseFamily(orderedAvoidLast, used, prevFamily, prevDensity, nextDensity)
    if (!family) family = chooseFamily(ALL_BODY, used, prevFamily, prevDensity, nextDensity)
    if (!family) family = ordered[0] || ALL_BODY[0]
    used.add(family)
    prevFamily = family
    prevDensity = META.get(family)?.density ?? null

    let headline: string
    if (role === 'cover') headline = firstLine(input.brief) || '封面标题'
    else if (role === 'closing') headline = '谢谢'
    else headline = input.content?.[bodyIndex - 1]?.title || `要点 ${bodyIndex}`
    entries.push({ role, family, headline })
  }

  rememberPlan(state, audience, entries.map((e) => e.family))
  writeDeckStyle(opts.cwd, state)
  return entries
}

function firstLine(text: string): string {
  const line = (text || '').split(/\r?\n/).map((l) => l.trim()).find(Boolean)
  return line ? line.slice(0, 48) : ''
}

/**
 * Rank all 52 themes: audience line first (weighted), then the default spread,
 * then a deterministic per-audience tail. Recently used themes are demoted.
 */
export function rankThemes(audience: string | undefined, recent: string[], skillRoot?: string): string[] {
  const themes = listThemes(skillRoot || resolveSkillRoot())
  const line = (audience && THEME_AUDIENCES[audience]) || DEFAULT_ROTATION
  const lineIndex = new Map(line.map((t, i) => [t, i]))
  const defaultIndex = new Map(DEFAULT_ROTATION.map((t, i) => [t, i]))
  const used = new Set(recent)
  const weight = (t: string): number => {
    if (lineIndex.has(t)) return 1_000_000 - lineIndex.get(t)! * 100
    if (defaultIndex.has(t)) return 100_000 - defaultIndex.get(t)! * 10
    return hash32(`${audience || ''}:${t}`) % 1000
  }
  return themes.slice().sort((a, b) => {
    const ra = used.has(a) ? 1 : 0
    const rb = used.has(b) ? 1 : 0
    if (ra !== rb) return ra - rb
    const d = weight(b) - weight(a)
    if (d) return d
    return a < b ? -1 : a > b ? 1 : 0
  })
}

/**
 * Pick one theme from the full 52, audience-weighted, walking a per-cwd cycle so
 * every theme is reachable. Returns a reason the model can echo (never the user).
 */
export function pickTheme(
  input: Pick<Brief, 'brief' | 'audience'>,
  opts: { cwd: string },
): { theme: string; reason: string; rotationIndex: number; rotationTotal: number } {
  const audience = input.audience && THEME_AUDIENCES[input.audience] ? input.audience : undefined
  const state = readDeckStyle(opts.cwd)
  const recent = asStringArray(state['recent']).slice(0, THEME_RECENCY)
  const all = listThemes(resolveSkillRoot())
  let cycle = asStringArray(state['cycle']).filter((t) => all.includes(t))
  const ranked = rankThemes(audience, recent)

  let theme = ranked.find((t) => !cycle.includes(t)) ?? ''
  if (!theme) {
    cycle = []
    theme = ranked[0] ?? ''
  }
  if (!theme) return { theme: '', reason: 'no themes found', rotationIndex: 0, rotationTotal: 0 }

  const nextRecent = [theme, ...recent.filter((t) => t !== theme)].slice(0, THEME_RECENCY)
  writeDeckStyle(opts.cwd, { ...state, recent: nextRecent, cycle: [...cycle, theme] })

  const rotationIndex = ranked.indexOf(theme) + 1
  const where = audience ? `audience=${audience}` : 'default'
  return {
    theme,
    reason: `auto-picked from ${ranked.length} themes, ${where}, weighted rank ${rotationIndex}/${ranked.length}; ${nextRecent.length} recent demoted`,
    rotationIndex,
    rotationTotal: ranked.length,
  }
}

/** The catalogs the model may quote: all 52 themes + all 37 families with their `when`. */
export function deckCatalog(): { themes: string[]; families: { slug: string; when: string }[] } {
  return {
    themes: listThemes(resolveSkillRoot()),
    families: FAMILIES.map((f) => ({ slug: f.slug, when: f.when })),
  }
}

export { DECK_STYLE_FILE, AUDIENCES }
