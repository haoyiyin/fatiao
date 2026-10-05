/**
 * deck/plan — the diversity-v2 selector (minimal, content-driven).
 *
 * Frozen contract (L1/L3 import these shapes; do not rename/re-shape):
 *   planPages, pickTheme, deckCatalog, DECK_STYLE_FILE.
 *
 * There is deliberately NO `STARTER_FAMILIES` constant and no fixed page list:
 * the sequence is planned from the 37-family catalog, the page semantics and the
 * per-cwd plan memory (`.deck-style.json`). Two runs in one folder differ; the
 * starter always has >= 6 distinct families.
 *
 * Theme choice (`pickTheme`, F6) is UNIFORM RANDOM over the whole catalog and
 * STATELESS: there is no cross-session theme memory and no per-brief scoring, so
 * every theme is equally likely and a new conversation always re-draws.
 * `.deck-style.json` in the session cwd only caches the page plan. There is no
 * constant weight table and no hash tail.
 */
import {
  DECK_STYLE_FILE,
  FAMILIES,
  asStringArray,
  listThemes,
  readDeckStyle,
  resolveSkillRoot,
  writeDeckStyle,
} from './catalog'
import { categoryForTheme } from './categories'

export type DeckRole = 'cover' | 'body' | 'closing'

export interface PagePlanEntry {
  role: DeckRole
  family: string
  headline: string
}

export interface Brief {
  /** The user's request, verbatim. */
  brief: string
  pageCount?: number
  content?: { title: string; points: string[] }[]
  /** Narrative preference: biases which semantic families lead each body page. Never narrows. */
  emphasis?: Emphasis
}

/** The four narrative emphases a user may pick; ordering bias only, never a hard filter. */
export const EMPHASES = ['data', 'story', 'process', 'compare'] as const
export type Emphasis = (typeof EMPHASES)[number]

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

// Emphasis -> semantic buckets to lead each body page, most relevant first. These
// only reorder: every bucket still expands through SEMANTICS into ALL_BODY, which
// stays the tail, so no family is ever removed.
export const EMPHASIS_SEMANTIC_BOOST: Record<Emphasis, string[]> = {
  data: ['data', 'number', 'table', 'matrix'],
  story: ['quote', 'gallery', 'diagram'],
  process: ['process', 'timeline', 'checklist'],
  compare: ['comparison', 'matrix', 'table'],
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

/**
 * Body families in preference order for one page: emphasis buckets, then the
 * page semantics, then the full catalog. `emphasis` is a pure reordering weight
 * — when it is undefined this is byte-for-byte the old order.
 */
function bodyCandidates(kind: string, emphasis?: Emphasis): string[] {
  const sem = SEMANTICS[kind] ?? []
  const boost = emphasis
    ? (EMPHASIS_SEMANTIC_BOOST[emphasis] ?? []).flatMap((bucket) => SEMANTICS[bucket] ?? [])
    : []
  return unique([
    ...boost.filter((f) => ALL_BODY.includes(f)),
    ...sem.filter((f) => ALL_BODY.includes(f)),
    ...ALL_BODY,
  ])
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

function rememberPlan(state: Record<string, unknown>, families: string[]): void {
  const plans: Record<string, unknown> =
    state['plans'] && typeof state['plans'] === 'object' && !Array.isArray(state['plans'])
      ? (state['plans'] as Record<string, unknown>)
      : {}
  // The plan cache is no longer partitioned: the key is always the empty string.
  const key = ''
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
      ordered = bodyCandidates(kind, input.emphasis)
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

  rememberPlan(state, entries.map((e) => e.family))
  writeDeckStyle(opts.cwd, state)
  return entries
}

function firstLine(text: string): string {
  const line = (text || '').split(/\r?\n/).map((l) => l.trim()).find(Boolean)
  return line ? line.slice(0, 48) : ''
}

/**
 * Pick one theme for a brief. F6 (user decision 2026-10-05): the pick is UNIFORM
 * AT RANDOM over the whole catalog — every one of the `N` themes is equally
 * likely, regardless of the brief or any prior pick. There is no per-brief
 * scoring, no top-N candidate set, no category bias, no persistence and no file
 * writes: nothing about the pick is recorded anywhere (this is NOT the deleted
 * cross-session rotation memory).
 */
export function pickTheme(
  input: Pick<Brief, 'brief'>,
  opts: { cwd: string },
): { theme: string; reason: string; category: string; source: 'random' } {
  const all = listThemes(resolveSkillRoot())
  if (!all.length) return { theme: '', reason: 'no themes found', category: '', source: 'random' }

  const theme = all[Math.floor(Math.random() * all.length)]
  const category = categoryForTheme(theme) ?? ''
  const reason = `auto-picked ${theme} (${category}) \u2014 uniform random over all ${all.length} themes (no theme was requested); nothing was remembered`

  void input
  void opts
  return { theme, reason, category, source: 'random' }
}

/** The catalogs the model may quote: every theme + all 37 families with their `when`. */
export function deckCatalog(): { themes: string[]; families: { slug: string; when: string }[] } {
  return {
    themes: listThemes(resolveSkillRoot()),
    families: FAMILIES.map((f) => ({ slug: f.slug, when: f.when })),
  }
}

export { DECK_STYLE_FILE }
