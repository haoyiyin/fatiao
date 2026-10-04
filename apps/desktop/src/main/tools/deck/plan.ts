/**
 * deck/plan — the diversity-v2 selector (minimal, content-driven).
 *
 * Frozen contract (L1/L3 import these shapes; do not rename/re-shape):
 *   planPages, rankThemes, pickTheme, deckCatalog, AUDIENCES, DECK_STYLE_FILE.
 *
 * There is deliberately NO `STARTER_FAMILIES` constant and no fixed page list:
 * the sequence is planned from the 37-family catalog, the page semantics and the
 * per-cwd plan memory (`.deck-style.json`). Two runs in one folder differ;
 * different audiences differ; the starter always has >= 6 distinct families.
 *
 * Theme choice is CONTENT-DRIVEN (`scoreCategoriesForBrief`) and remembers what
 * it used across sessions in a USER-LEVEL file, not the session cwd. There is no
 * constant weight table and no hash tail any more.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import {
  AUDIENCE_FAMILY_ORDER,
  AUDIENCES,
  DECK_STYLE_FILE,
  FAMILIES,
  THEME_AUDIENCES,
  THEME_RECENCY,
  asStringArray,
  listThemes,
  readDeckStyle,
  resolveSkillRoot,
  writeDeckStyle,
} from './catalog'
import { THEME_CATEGORIES, categoryForTheme, scoreCategoriesForBrief, themesInCategory } from './categories'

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
 * page semantics, then audience, then the full catalog. `emphasis` is a pure
 * reordering weight — when it is undefined this is byte-for-byte the old order.
 */
function bodyCandidates(kind: string, audience: string | undefined, emphasis?: Emphasis): string[] {
  const sem = SEMANTICS[kind] ?? []
  const aud = (audience && AUDIENCE_FAMILY_ORDER[audience]) || []
  const boost = emphasis
    ? (EMPHASIS_SEMANTIC_BOOST[emphasis] ?? []).flatMap((bucket) => SEMANTICS[bucket] ?? [])
    : []
  return unique([
    ...boost.filter((f) => ALL_BODY.includes(f)),
    ...sem.filter((f) => ALL_BODY.includes(f)),
    ...aud.filter((f) => ALL_BODY.includes(f)),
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
      ordered = bodyCandidates(kind, audience, input.emphasis)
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
 * Rank the full catalog for a brief. Content leads: categories carrying the
 * brief's style signal come first, then the ones an audience nudges, then every
 * remaining category in canonical order (so every theme stays reachable even
 * when the brief carries no signal at all — the ranking is the full catalog).
 * Within a category the audience's
 * theme line leads, then catalog order. Themes in `recent` are demoted to the
 * tail; recency order is preserved so callers can rotate on the oldest.
 *
 * Deterministic, dependency-free (apart from reading the theme directory when
 * `skillRoot` is omitted): same (brief, audience, recent) -> same order.
 */
export function rankThemes(brief: string, audience: string | undefined, recent: string[], skillRoot?: string): string[] {
  const themes = listThemes(skillRoot || resolveSkillRoot())
  const themeSet = new Set(themes)
  const recentSet = new Set(recent)

  const scored = scoreCategoriesForBrief(brief, audience)
  const categoryOrder: string[] = []
  const seen = new Set<string>()
  for (const { id } of scored) {
    if (!seen.has(id)) {
      seen.add(id)
      categoryOrder.push(id)
    }
  }
  for (const category of THEME_CATEGORIES) {
    if (!seen.has(category.id)) {
      seen.add(category.id)
      categoryOrder.push(category.id)
    }
  }

  const lineIndex = new Map(((audience && THEME_AUDIENCES[audience]) || []).map((t, i) => [t, i] as const))

  // Sort categories by max theme score desc, so `content` categories are tried
  // first and the best pick sits at the head of the ranking.
  const categoryScore = new Map(scored.map((c) => [c.id, c.score] as const))
  const orderedCategories = categoryOrder
    .map((id, i) => ({ id, score: categoryScore.get(id) ?? 0, canonical: i }))
    .sort((a, b) => b.score - a.score || a.canonical - b.canonical)

  const fresh: string[] = []
  const stale: string[] = []
  for (const { id } of orderedCategories) {
    const members = themesInCategory(id)
      .filter((t) => themeSet.has(t))
      .sort((a, b) => {
        const ia = lineIndex.has(a) ? lineIndex.get(a)! : 10_000
        const ib = lineIndex.has(b) ? lineIndex.get(b)! : 10_000
        return ia - ib || (a < b ? -1 : a > b ? 1 : 0)
      })
    for (const t of members) (recentSet.has(t) ? stale : fresh).push(t)
  }

  const out = [...fresh, ...stale]
  // Any theme the taxonomy does not know about (should be none) lands last.
  const leftovers = themes.filter((t) => !out.includes(t) && !recentSet.has(t))
  const leftoverRecent = themes.filter((t) => !out.includes(t) && recentSet.has(t))
  return [...out, ...leftovers, ...leftoverRecent]
}

/**
 * The user-level memory file: shared across every session ("new chat" does not
 * reset the theme memory). Reads/writes never throw; a read-only disk must not
 * block a scaffold, so both swallow.
 */
function memoryPath(dataRoot: string): string {
  return join(dataRoot, 'agent', 'deck-style-memory.json')
}

interface ThemeMemory {
  /** Most-recently-used themes, newest first, at most THEME_RECENCY deep. */
  recent: string[]
  /** Full least-recently-used history, newest first. Drives rotation so every
   *  theme in a category is reachable even when the category is wider than the
   *  `recent` window (e.g. minimal-light has 12 members, recency is 6). */
  used: string[]
}

/**
 * Read the user-level theme memory, falling back to the old per-cwd
 * `.deck-style.json` so pre-upgrade state keeps working. Never throws.
 */
function readThemeMemory(cwd: string, dataRoot: string | undefined): ThemeMemory {
  const parse = (raw: string): ThemeMemory | null => {
    try {
      const data: unknown = JSON.parse(raw)
      if (!data || typeof data !== 'object' || Array.isArray(data)) return null
      const recent = asStringArray((data as { recent?: unknown }).recent).slice(0, THEME_RECENCY)
      const usedRaw = asStringArray((data as { used?: unknown }).used)
      // Legacy states only carried `recent`; treat it as the whole history.
      const used = usedRaw.length ? usedRaw : recent
      return { recent, used }
    } catch {
      return null
    }
  }

  if (dataRoot) {
    try {
      const parsed = parse(readFileSync(memoryPath(dataRoot), 'utf8'))
      if (parsed) return parsed
    } catch {
      /* fall through to the legacy per-cwd file */
    }
  }
  try {
    const legacy = parse(JSON.stringify(readDeckStyle(cwd)))
    return legacy ?? { recent: [], used: [] }
  } catch {
    return { recent: [], used: [] }
  }
}

/**
 * Merge-write the user-level theme memory; every failure is swallowed.
 *
 * `used` is the full LRU history, NOT a fixed window: both callers already bound
 * it to the catalog size. Truncating it below the catalog size would keep the
 * `fresh` lookups non-empty forever, so `rotateIn` never runs and the greedy
 * highest-rank-fresh pick can only reach the top of the ranking (when the
 * catalog grew past the old 64 cap, 17 themes became permanently unreachable).
 */
function writeThemeMemory(cwd: string, dataRoot: string | undefined, memory: ThemeMemory): void {
  const payload = {
    recent: memory.recent.slice(0, THEME_RECENCY),
    used: memory.used,
  }
  try {
    if (dataRoot) {
      const p = memoryPath(dataRoot)
      mkdirSync(dirname(p), { recursive: true })
      writeFileSync(p, JSON.stringify(payload), 'utf8')
      return
    }
    // No dataRoot: keep the legacy per-cwd file so memory is not silently lost.
    writeDeckStyle(cwd, { ...readDeckStyle(cwd), ...payload })
  } catch {
    /* never block a scaffold on memory */
  }
}

/**
 * Record a theme chosen OUTSIDE `pickTheme` — the picker flow (the caller confirmed a
 * `deck.preview` cover) or any other explicit caller — into the same cross-session rotation
 * memory `pickTheme` reads, so the next auto-pick does not immediately re-offer what was just
 * used. Never throws (a read-only disk must not block a scaffold); unknown slugs are ignored
 * so the memory cannot be poisoned with a name the engine does not know.
 */
export function rememberTheme(cwd: string, dataRoot: string | undefined, theme: string): void {
  if (!theme) return
  const all = listThemes(resolveSkillRoot())
  if (!all.includes(theme)) return
  const memory = readThemeMemory(cwd, dataRoot)
  const recent = [theme, ...memory.recent.filter((t) => t !== theme)].slice(0, THEME_RECENCY)
  const used = [theme, ...memory.used.filter((t) => t !== theme)].slice(0, all.length)
  writeThemeMemory(cwd, dataRoot, { recent, used })
}

/**
 * Pick one theme for a brief. Decision order (frozen in the plan):
 *   1. score categories by the brief's content (`scoreCategoriesForBrief`);
 *   2. take the best-scoring category's highest-ranked member the memory has not
 *      used recently (cross-session); if that category is exhausted, walk the
 *      remaining content categories, then the audience line, then the default;
 *   3. if everything is used -> rotate (oldest of the winning category, else the
 *      globally oldest);
 *   4. no brief signal -> audience line, then the default spread.
 * The returned `reason` states the truth (hit category/audience/avoided recents).
 */
export function pickTheme(
  input: Pick<Brief, 'brief' | 'audience'>,
  opts: { cwd: string; dataRoot?: string },
): { theme: string; reason: string; category: string; source: 'content' | 'memory-rotation' | 'audience' } {
  const brief = input.brief ?? ''
  const audience = input.audience && THEME_AUDIENCES[input.audience] ? input.audience : undefined
  const memory = readThemeMemory(opts.cwd, opts.dataRoot)
  const recent = memory.recent.slice(0, THEME_RECENCY)
  // Avoidance set: the whole LRU history, so a *new session* never repeats the
  // previous session's theme. `recent` (depth THEME_RECENCY) is what we report.
  const usedSet = new Set(memory.used)
  const usedIndex = (t: string): number => memory.used.indexOf(t)
  const all = listThemes(resolveSkillRoot())
  if (!all.length) return { theme: '', reason: 'no themes found', category: '', source: 'audience' }

  const scored = scoreCategoriesForBrief(brief, audience)
  const scoredIds = scored.map((c) => c.id)
  // Categories the BRIEF itself names (no audience nudge) — used to tell a real
  // content match apart from an audience-only nudge in `reason`/`source`.
  const keywordIds = new Set(scoreCategoriesForBrief(brief, undefined).map((c) => c.id))
  const ranked = rankThemes(brief, audience, recent)

  // `ranked` order already encodes "content category -> audience line -> canonical
  // rest", so a fresh lookup in that order is exactly the frozen decision order.
  const freshIn = (id: string): string | null => ranked.find((t) => !usedSet.has(t) && categoryForTheme(t) === id) ?? null
  const contentIds = scoredIds.filter((id) => freshIn(id) !== null)
  // Category order as the ranked list sees it (content first, audience line, then
  // canonical rest) — the rotation tie-break order.
  const orderedCategoryIds: string[] = []
  for (const t of ranked) {
    const id = categoryForTheme(t)
    if (id && !orderedCategoryIds.includes(id)) orderedCategoryIds.push(id)
  }

  let chosen: { theme: string; category: string } | null = null
  let source: 'content' | 'memory-rotation' | 'audience' = 'audience'

  const takeFrom = (ids: string[]): { theme: string; category: string } | null => {
    for (const id of ids) {
      const t = freshIn(id)
      if (t) return { theme: t, category: id }
    }
    return null
  }

  // Least-recently-used member of the first non-empty category in `ids`.
  // `usedIndex` is newest-first, so the largest index is the oldest.
  const rotateIn = (ids: string[]): { theme: string; category: string } | null => {
    for (const id of ids) {
      const members = themesInCategory(id).filter((t) => all.includes(t))
      if (!members.length) continue
      return { theme: members.slice().sort((a, b) => usedIndex(b) - usedIndex(a))[0], category: id }
    }
    return null
  }

  const contentPick = takeFrom(contentIds)
  if (contentPick) {
    chosen = contentPick
    source = keywordIds.has(contentPick.category) ? 'content' : 'audience'
  } else {
    // Either the brief named no style, or every content category is used up:
    // walk the audience line, then the full ranked spread flat (content first),
    // so the engine can never get stuck and every theme stays reachable.
    const seq = [...(audience ? THEME_AUDIENCES[audience] ?? [] : []), ...ranked]
    const fresh = seq.find((t) => all.includes(t) && !usedSet.has(t)) ?? null
    if (fresh) {
      chosen = { theme: fresh, category: categoryForTheme(fresh) ?? '' }
      source = 'audience'
    } else {
      // Everything is used -> rotate in ranked-category order (the winning
      // content category first), else the top of the ranking as a last resort.
      chosen = rotateIn(orderedCategoryIds)
      source = 'memory-rotation'
    }
  }

  if (!chosen) {
    chosen = { theme: ranked[0] ?? all[0], category: categoryForTheme(ranked[0] ?? all[0]) ?? '' }
  }

  const theme = chosen.theme
  const category = chosen.category || categoryForTheme(theme) || ''
  const nextRecent = [theme, ...recent.filter((t) => t !== theme)].slice(0, THEME_RECENCY)
  const nextUsed = [theme, ...memory.used.filter((t) => t !== theme)].slice(0, all.length)
  writeThemeMemory(opts.cwd, opts.dataRoot, { recent: nextRecent, used: nextUsed })

  const avoided = recent.filter((t) => t !== theme)
  const top = scored[0]
  const reasons: string[] = []
  if (source === 'content') reasons.push(`brief matched category "${category}"`)
  else if (source === 'audience') {
    reasons.push(
      audience ? `audience "${audience}" affinity -> category "${category}"` : `default spread (no brief signal) -> category "${category}"`,
    )
  } else reasons.push(`memory rotation in "${category}" (recent themes exhausted)`)
  if (top && top.id !== category) reasons.push(`brief also hit "${top.id}"`)
  if (audience && source !== 'audience') reasons.push(`audience=${audience}`)
  reasons.push(`avoided ${avoided.length}/${THEME_RECENCY} recently used theme(s)`)
  const reason = `auto-picked ${theme} (${category}) from ${all.length} themes; ${reasons.join('; ')}`

  return { theme, reason, category, source }
}

/** The catalogs the model may quote: every theme + all 37 families with their `when`. */
export function deckCatalog(): { themes: string[]; families: { slug: string; when: string }[] } {
  return {
    themes: listThemes(resolveSkillRoot()),
    families: FAMILIES.map((f) => ({ slug: f.slug, when: f.when })),
  }
}

export { DECK_STYLE_FILE, AUDIENCES }
