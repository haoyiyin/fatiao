/**
 * deck/catalog — the static catalog L3 reads: the 37 composition families, the
 * theme list and the `.deck-style.json` memory (read/write, old-format
 * tolerant). Pure data + node:fs — no Electron, no Python, no network.
 *
 * The theme list is NOT a constant: it is read from `assets/themes/*.css` so the
 * catalog can never silently drift from what ships. The family list IS a constant
 * because the planner needs per-family semantics/density that the files do not
 * carry (the same table scripts/assemble_deck.py keeps as FAMILY_PROFILE).
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export type DeckRole = 'cover' | 'body' | 'closing'
export type DeckDensity = 'loose' | 'medium' | 'tight'

export interface FamilyMeta {
  slug: string
  /** When to reach for this family (the model reads this, not a user). */
  when: string
  /** Cover/closing are fixed responsibilities; body families compete for the middle. */
  role: DeckRole
  density: DeckDensity
}

// 27 composition families + 10 wired-up single-page assets = 37. Mirrors
// scripts/assemble_deck.py FAMILIES + FAMILY_PROFILE (density column).
const FAMILY_TABLE: Array<[string, DeckRole, DeckDensity, string]> = [
  ['cover-split', 'cover', 'loose', 'Title page: headline left, one testable claim right. Opens the deck.'],
  ['cover', 'cover', 'loose', 'Minimal title page: title and subtitle only.'],
  ['cta-closing', 'closing', 'loose', 'Closing call to action. Lands the ask; always last.'],
  ['cta', 'closing', 'loose', 'Compact closing call to action.'],
  ['hero-number', 'body', 'loose', 'One hero number/metric with a one-line provenance note.'],
  ['kpi-row', 'body', 'medium', 'Three or four parallel KPI cards, for an overview.'],
  ['chart-bars', 'body', 'medium', 'Bar comparison of quantities.'],
  ['chart-trend', 'body', 'medium', 'Line chart of a trend over time.'],
  ['table-sparse', 'body', 'medium', 'Sparse table, few rows and columns.'],
  ['table', 'body', 'tight', 'Dense table; high information density.'],
  ['dual-compare', 'body', 'medium', 'Two-column comparison (option A vs B).'],
  ['comparison', 'body', 'medium', 'Comparison table or checklist.'],
  ['pros-cons', 'body', 'medium', 'Pros and cons in two columns.'],
  ['compare-weighted', 'body', 'medium', 'Weighted comparison of options.'],
  ['matrix-2x2', 'body', 'medium', 'Two-by-two quadrant matrix.'],
  ['stack-layers', 'body', 'medium', 'Layered or stacked structure.'],
  ['funnel', 'body', 'medium', 'Funnel / conversion stages.'],
  ['pyramid', 'body', 'medium', 'Pyramid / hierarchy of levels.'],
  ['steps-vertical', 'body', 'medium', 'Vertical step-by-step process.'],
  ['process-steps', 'body', 'medium', 'Process step strip.'],
  ['flow-pipeline', 'body', 'medium', 'Pipeline / flow arrows.'],
  ['mindmap', 'body', 'medium', 'Mindmap / branching tree.'],
  ['timeline-h', 'body', 'medium', 'Horizontal timeline.'],
  ['timeline-vertical', 'body', 'medium', 'Vertical timeline.'],
  ['gantt', 'body', 'medium', 'Gantt chart / schedule.'],
  ['roadmap', 'body', 'tight', 'Roadmap / milestones.'],
  ['quote-large', 'body', 'loose', 'Large pull quote.'],
  ['big-quote', 'body', 'loose', 'Large quotation.'],
  ['quote-portrait', 'body', 'medium', 'Quote with attribution / portrait.'],
  ['section-break', 'body', 'loose', 'Chapter divider.'],
  ['asym-2-1', 'body', 'medium', 'Asymmetric split: primary and secondary column.'],
  ['bleed-image', 'body', 'loose', 'Full-bleed image.'],
  ['mosaic', 'body', 'medium', 'Image / card mosaic.'],
  ['terminal', 'body', 'medium', 'Terminal / command output.'],
  ['code-diff', 'body', 'medium', 'Before/after code change.'],
  ['todo-checklist', 'body', 'tight', 'Checklist of items.'],
  ['agenda', 'body', 'tight', 'Agenda / table of contents.'],
]

export const FAMILIES: FamilyMeta[] = FAMILY_TABLE.map(([slug, role, density, when]) => ({
  slug,
  role,
  density,
  when,
}))

export const BLOCKS_INDEX_FILE = join('templates', 'single-page', 'blocks.index.json')

export type BlockTier = 'primary' | 'heritage'

/** One entry of `templates/single-page/blocks.index.json` (lane D3). */
export interface BlockMeta {
  slug: string
  role: DeckRole
  when: string
  tags: string[]
  tier: BlockTier
  sourceDeck: string | null
  sourcePageIndex: number | null
  notes: string
}

export interface BlockFilter {
  role?: DeckRole
  tier?: BlockTier
  tag?: string
  query?: string
}

const ROLES: readonly DeckRole[] = ['cover', 'body', 'closing']
const TIERS: readonly BlockTier[] = ['primary', 'heritage']

function asBlock(raw: unknown): BlockMeta | null {
  if (!raw || typeof raw !== 'object') return null
  const b = raw as Record<string, unknown>
  if (typeof b['slug'] !== 'string' || !b['slug']) return null
  if (!ROLES.includes(b['role'] as DeckRole)) return null
  if (!TIERS.includes(b['tier'] as BlockTier)) return null
  return {
    slug: b['slug'],
    role: b['role'] as DeckRole,
    when: typeof b['when'] === 'string' ? b['when'] : '',
    tags: asStringArray(b['tags']),
    tier: b['tier'] as BlockTier,
    sourceDeck: typeof b['sourceDeck'] === 'string' ? b['sourceDeck'] : null,
    sourcePageIndex: typeof b['sourcePageIndex'] === 'number' ? b['sourcePageIndex'] : null,
    notes: typeof b['notes'] === 'string' ? b['notes'] : '',
  }
}

/**
 * Read the block catalog (`templates/single-page/blocks.index.json`). Returns
 * `null` when the file is missing/unparseable/empty — the tools then fail
 * closed instead of silently falling back to a hard-coded family list.
 */
export function readBlocksIndex(skillRoot: string): BlockMeta[] | null {
  try {
    const parsed: unknown = JSON.parse(readFileSync(join(skillRoot, BLOCKS_INDEX_FILE), 'utf8'))
    const raws = parsed && typeof parsed === 'object' ? (parsed as { blocks?: unknown }).blocks : null
    if (!Array.isArray(raws)) return null
    const blocks = raws.map(asBlock).filter((b): b is BlockMeta => b != null)
    return blocks.length ? blocks : null
  } catch {
    return null
  }
}

/** `{slug: role}` for the catalog-aware Q3 gate; unknown slugs are simply absent. */
export function blockRoleMap(blocks: BlockMeta[]): Record<string, DeckRole> {
  const out: Record<string, DeckRole> = {}
  for (const b of blocks) out[b.slug] = b.role
  return out
}

/** Filter the catalog by role/tier/tag/keyword. Pure; input order preserved. */
export function filterBlocks(blocks: BlockMeta[], filter: BlockFilter = {}): BlockMeta[] {
  const q = filter.query?.trim().toLowerCase()
  const tag = filter.tag?.trim().toLowerCase()
  return blocks.filter((b) => {
    if (filter.role && b.role !== filter.role) return false
    if (filter.tier && b.tier !== filter.tier) return false
    if (tag && !b.tags.some((t) => t.toLowerCase() === tag)) return false
    if (q) {
      const hay = `${b.slug} ${b.when} ${b.tags.join(' ')}`.toLowerCase()
      if (!hay.includes(q)) return false
    }
    return true
  })
}

export const DECK_STYLE_FILE = '.deck-style.json'

export interface DeckStyleState {
  [key: string]: unknown
}

/** Read `.deck-style.json`; missing/corrupt/wrong-shape all resolve to `{}`. Never throws. */
export function readDeckStyle(cwd: string): DeckStyleState {
  try {
    const raw = readFileSync(join(cwd, DECK_STYLE_FILE), 'utf8')
    const data: unknown = JSON.parse(raw)
    return data && typeof data === 'object' && !Array.isArray(data) ? (data as DeckStyleState) : {}
  } catch {
    return {}
  }
}

/** Merge-write `.deck-style.json`; every failure is swallowed (a read-only cwd must not break a build). */
export function writeDeckStyle(cwd: string, state: DeckStyleState): void {
  try {
    mkdirSync(cwd, { recursive: true })
    writeFileSync(join(cwd, DECK_STYLE_FILE), JSON.stringify(state), 'utf8')
  } catch {
    /* never block a scaffold on the memory file */
  }
}

/** Coerce an arbitrary state value into a list of theme names. */
export function asStringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : []
}

/** The skill root: env override, then every plausible dev/packaged location. */
export function resolveSkillRoot(): string {
  // `import.meta.url` is deliberately guarded: the main bundle is CJS, where it is
  // empty (repo convention — see agent/approvalLocalEngine.ts:471). Unguarded it
  // throws before any candidate is even built, i.e. scaffold dies only in packaged
  // builds. Parent-side probe caught this on 2026-10-04.
  let here: string | null = null
  try {
    here = dirname(fileURLToPath(import.meta.url))
  } catch {
    /* no import.meta.url (bundled as CJS) */
  }
  const resourcesPath = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath
  const dataRoot = process.env['FATIAO_DATA_ROOT']
  const candidates = [
    process.env['FATIAO_SLIDES_SKILL_ROOT'],
    // the skill the agent actually edits: <dataRoot>/agent/skills/<slug> (seeded/packaged installs)
    dataRoot ? join(dataRoot, 'agent', 'skills', 'fatiao-slides') : null,
    here ? resolve(here, '../../../../resources/skills/fatiao-slides') : null,
    resolve(process.cwd(), 'apps/desktop/resources/skills/fatiao-slides'),
    resolve(process.cwd(), 'resources/skills/fatiao-slides'),
    resourcesPath ? join(resourcesPath, 'skills', 'fatiao-slides') : null,
  ].filter((p): p is string => !!p)
  for (const c of candidates) if (existsSync(join(c, 'assets', 'base.css'))) return c
  // Nothing verified on disk: prefer the dataRoot copy (the one the agent can actually read),
  // then the first candidate. Returning a non-existent path is intentional — callers surface it.
  const dc = candidates.find((c) => c.includes(join('agent', 'skills')))
  return dc ?? candidates[0] ?? ''
}

/** All 128 theme slugs, read from `assets/themes/*.css` (sorted). */
export function listThemes(skillRoot: string): string[] {
  try {
    return readdirSync(join(skillRoot, 'assets', 'themes'))
      .filter((f) => f.endsWith('.css'))
      .map((f) => f.slice(0, -4))
      .sort()
  } catch {
    return []
  }
}

/** Read a text asset; `null` when missing/unreadable. */
export function readAsset(skillRoot: string, ...parts: string[]): string | null {
  try {
    return readFileSync(join(skillRoot, ...parts), 'utf8')
  } catch {
    return null
  }
}
