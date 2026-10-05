/**
 * deck/plan — the page skeleton planner (Wave B: the host no longer picks families).
 *
 * Frozen contract (L1/L3 import these shapes; do not rename/re-shape):
 *   planPages, pickTheme, deckCatalog, DECK_STYLE_FILE.
 *
 * `planPages` returns ONE ENTRY PER PAGE with a fixed role (cover / body / closing)
 * and a semantic hint for the body pages. It does **not** choose a layout family:
 * `family` is always the empty string. The agent picks the actual block per page
 * from the block catalog (`templates/single-page/blocks.index.json`, read by
 * `deck.blocks`) and lands it with `deck.addPage` (or by copying a section).
 *
 * Determinism is intentional: the same brief always yields the same skeleton.
 * Variety now comes from the agent choosing blocks against the content, not from a
 * host random draw over a frozen family table. There is no page-plan memory file.
 *
 * Theme choice (`pickTheme`, F6) is unchanged: UNIFORM RANDOM over the whole theme
 * catalog and STATELESS. `.deck-style.json` is legacy and no longer written or read.
 */
import { DECK_STYLE_FILE, FAMILIES, listThemes, resolveSkillRoot } from './catalog'
import { categoryForTheme } from './categories'

export type DeckRole = 'cover' | 'body' | 'closing'

export interface PagePlanEntry {
  role: DeckRole
  /** Retired: always ''. Kept in the shape for L1/L3. */
  family: string
  headline: string
  /** Inferred page semantics (cover/closing or the body `inferKind` value). */
  kind?: string
  /** One-line, natural-language steer for which catalog blocks fit the page. */
  hint?: string
}

export interface Brief {
  /** The user's request, verbatim. */
  brief: string
  pageCount?: number
  content?: { title: string; points: string[] }[]
  /** Narrative preference: biases the per-page hint. Never narrows the catalog. */
  emphasis?: Emphasis
}

/** The four narrative emphases a user may pick; ordering bias only, never a hard filter. */
export const EMPHASES = ['data', 'story', 'process', 'compare'] as const
export type Emphasis = (typeof EMPHASES)[number]

const DEFAULT_PAGES = 8
const MIN_PAGES = 6 // the starter floor
const MAX_PAGES = 24

// Page semantics -> the block shapes that usually fit. This is a HINT for the model
// (and the basis of the per-page `hint` string), never a filter: the agent may pick
// any catalog block, and the catalog is the single source of truth.
const KIND_HINT: Record<string, string> = {
  number: 'one hero number: hero-number / kpi-row / bar-list',
  data: 'data story: chart-trend / chart-bars / table / kpi-row',
  process: 'steps or flow: steps-vertical / process-steps / flow-pipeline',
  comparison: 'two options: dual-compare / comparison / pros-cons',
  timeline: 'timeline or roadmap: timeline-h / timeline-vertical / gantt',
  quote: 'a quotation: quote-large / big-quote / quote-portrait',
  code: 'code or terminal: terminal / code-walkthrough / code-diff',
  matrix: 'two-axis trade-off: matrix-2x2 / stack-layers',
  diagram: 'diagram: flow-pipeline / mindmap / funnel / pyramid',
  gallery: 'images: mosaic / bleed-image',
  checklist: 'checklist: todo-checklist / agenda',
  table: 'table: table-sparse / table',
  generic: 'pick any body block whose structure fits the content',
}

// Emphasis -> semantic buckets to prefer on each body page, most relevant first.
// Hint only: every bucket is a set of block shapes, never a fixed family.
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

function hintFor(role: DeckRole, kind: string, emphasis?: Emphasis): string {
  if (role === 'cover') return 'opening page: choose a cover block (deck.blocks { role: "cover" })'
  if (role === 'closing') return 'closing page: choose a closing block (deck.blocks { role: "closing" })'
  const base = KIND_HINT[kind] ?? KIND_HINT['generic']!
  if (!emphasis) return base
  const buckets = EMPHASIS_SEMANTIC_BOOST[emphasis] ?? []
  return `${base}; narrative emphasis "${emphasis}" — prefer ${buckets.join(' / ')}`
}

function pageCountFor(input: Brief): number {
  const natural = input.content && input.content.length ? input.content.length + 2 : DEFAULT_PAGES
  const want = input.pageCount ?? natural
  return Math.min(Math.max(want, MIN_PAGES), MAX_PAGES)
}

/**
 * Plan the page roles. Page 1 is cover, the last is closing, the middle pages are
 * body; each body page carries the `kind` inferred from its content block and a
 * one-line `hint` naming the block shapes that fit. `family` is always '' — the
 * agent picks the block from the catalog.
 */
export function planPages(input: Brief, opts: { cwd: string }): PagePlanEntry[] {
  void opts // cwd no longer participates: the skeleton is a pure function of the brief
  const pages = pageCountFor(input)
  const roles: DeckRole[] = Array.from({ length: pages }, (_, i) =>
    i === 0 ? 'cover' : i === pages - 1 ? 'closing' : 'body',
  )

  const entries: PagePlanEntry[] = []
  let bodyIndex = 0
  for (const role of roles) {
    let kind: string
    let headline: string
    if (role === 'cover') {
      kind = 'cover'
      headline = firstLine(input.brief) || '封面标题'
    } else if (role === 'closing') {
      kind = 'closing'
      headline = '谢谢'
    } else {
      const block = input.content?.[bodyIndex]
      kind = inferKind(block ? `${block.title} ${block.points.join(' ')}` : input.brief)
      headline = block?.title || `要点 ${bodyIndex + 1}`
      bodyIndex++
    }
    entries.push({ role, family: '', headline, kind, hint: hintFor(role, kind, input.emphasis) })
  }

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
