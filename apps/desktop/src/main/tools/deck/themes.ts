/**
 * deck/themes — the picker's two business functions (Lane L3).
 *
 *   `deckThemes`  read-only catalog: categories when no `category` is given,
 *                 that category's themes when one is.
 *   `deckPreview` write one cover per theme (HTML by default, PNG optional) and
 *                report a workspace-relative path.
 *
 * Both resolve the skill root themselves (env/installed/bundled — `catalog.ts`),
 * so `deckTools.ts` only wires the session context and the zod schemas around
 * them. `deckThemes` never touches the disk.
 */
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { resolveSkillRoot, listThemes, readAsset } from './catalog'
import {
  THEME_CATEGORIES,
  categoryForTheme,
  categoryForTier,
  themesInCategory,
  themesInTier,
  type ThemeTier,
} from './categories'
import { PreviewEngineUnavailable, renderThemeCovers, DEFAULT_PREVIEW_FORMAT, type PreviewFormat, type ThemeCover } from './preview'

/** Picker evidence: the slugs deck.preview actually rendered in one session cwd. */
export const PICKER_EVIDENCE_FILE = '.deck-picker.json'

interface PickerEvidenceFile {
  v: 1
  themes: string[]
  at: number
}

/**
 * Read `<cwd>/.deck-picker.json`. Missing / corrupt / wrong-shape / non-array
 * themes all resolve to `{ themes: new Set(), at: 0 }`. Never throws — the
 * scaffold gate must not crash on bad evidence. Only non-empty strings count.
 */
export function readPickerEvidence(cwd: string): { themes: Set<string>; at: number } {
  try {
    const data: unknown = JSON.parse(readFileSync(join(cwd, PICKER_EVIDENCE_FILE), 'utf8'))
    if (!data || typeof data !== 'object' || Array.isArray(data)) return { themes: new Set(), at: 0 }
    const raw = (data as { themes?: unknown }).themes
    const themes = Array.isArray(raw) ? raw.filter((t): t is string => typeof t === 'string' && t.length > 0) : []
    const at = typeof (data as { at?: unknown }).at === 'number' ? (data as { at: number }).at : 0
    return { themes: new Set(themes), at }
  } catch {
    return { themes: new Set(), at: 0 }
  }
}

/**
 * Merge `themes` into `<cwd>/.deck-picker.json` (atomic tmp+rename). Dedupes the
 * input and the merge; every failure is swallowed — a read-only cwd must not fail
 * a preview that already rendered. Writes only inside `cwd`. Never throws.
 */
export function recordPickerEvidence(cwd: string, themes: string[]): void {
  const slugs = [...new Set(themes.filter((t): t is string => typeof t === 'string' && t.length > 0))]
  if (!slugs.length) return
  try {
    const merged = [...new Set([...readPickerEvidence(cwd).themes, ...slugs])]
    const payload: PickerEvidenceFile = { v: 1, themes: merged, at: Date.now() }
    const target = join(cwd, PICKER_EVIDENCE_FILE)
    const tmp = `${target}.${process.pid}.tmp`
    writeFileSync(tmp, JSON.stringify(payload), 'utf8')
    renameSync(tmp, target)
  } catch {
    /* never block a preview/scaffold on evidence */
  }
}

/** The one-line character note from a theme's css header comment, e.g. `theme: x — 学术论文 | Strictly avoid: …`. */
export function themeNote(skillRoot: string, theme: string): string {
  const css = readAsset(skillRoot, 'assets', 'themes', `${theme}.css`) ?? ''
  const first = css.split(/\r?\n/, 1)[0] ?? ''
  const body = first
    .replace(/^\s*\/\*\s*/, '')
    .replace(/\*\/\s*$/, '')
    .trim()
    // drop the `theme: <slug>` prefix, then any separator that follows it
    .replace(/^theme:\s*\S+\s*/, '')
    .replace(/^[|—–-]+\s*/, '')
    .trim()
  return body
}

export interface DeckThemesResult {
  mode: 'categories' | 'tiers' | 'themes'
  total: number
  categories?: { id: string; label: string; labelEn: string; note: string; count: number; sample: string[] }[]
  category?: { id: string; label: string; labelEn: string; note: string }
  tiers?: { id: string; label: string; labelEn: string; note: string; count: number; sample: string[] }[]
  tier?: { id: string; label: string; labelEn: string; note: string }
  themes?: { slug: string; note: string }[]
}

/** Look up a tier and the category it lives in, or `null` when the id is unknown. */
function findTier(id: string): { categoryId: string; tier: ThemeTier } | null {
  for (const category of THEME_CATEGORIES) {
    const tier = category.tiers.find((t) => t.id === id)
    if (tier) return { categoryId: category.id, tier }
  }
  return null
}

/**
 * `deck.themes` body. Read-only: it walks `assets/themes/*.css` and the frozen
 * category/tier table, never writes.
 *
 *   no `category`, no `tier`  -> the category list (the picker needs the type first)
 *   `category`                -> that category's tiers (id/label/note/count/sample)
 *   `category` + `tier`       -> every theme in that tier (slug/note)
 *   `tier` alone              -> the same; tier ids are unique across categories
 *
 * D7 contract change: a bare `{category}` used to return all of the category's
 * themes; it now returns the category's tiers. Callers must send `tier` to get a
 * theme list. An unknown category/tier is `ok:false`, not an empty list, so the
 * model cannot mistake a typo for an empty group.
 */
export function deckThemes(input: { category?: string; tier?: string } = {}): { ok: true; value: DeckThemesResult } | { ok: false; message: string } {
  const skillRoot = resolveSkillRoot()
  const onDisk = listThemes(skillRoot)
  if (onDisk.length === 0) {
    return { ok: false, message: 'deck.themes: no themes found (is fatiao-slides installed?)' }
  }
  const known = new Set(onDisk)

  if (input.tier) {
    const found = findTier(input.tier)
    if (!found) {
      const tierIds = THEME_CATEGORIES.flatMap((c) => c.tiers.map((t) => t.id))
      return {
        ok: false,
        message: `deck.themes: unknown tier '${input.tier}' (known: ${tierIds.join(', ')})`,
      }
    }
    if (input.category && input.category !== found.categoryId) {
      return {
        ok: false,
        message: `deck.themes: tier '${input.tier}' is not in category '${input.category}' (it is in '${found.categoryId}')`,
      }
    }
    const category = THEME_CATEGORIES.find((c) => c.id === found.categoryId)!
    const themes = themesInTier(found.tier.id)
      .filter((t) => known.has(t))
      .map((slug) => ({ slug, note: themeNote(skillRoot, slug) }))
    return {
      ok: true,
      value: {
        mode: 'themes',
        total: themes.length,
        category: { id: category.id, label: category.label, labelEn: category.labelEn, note: category.note },
        tier: { id: found.tier.id, label: found.tier.label, labelEn: found.tier.labelEn, note: found.tier.note },
        themes,
      },
    }
  }

  if (input.category) {
    const category = THEME_CATEGORIES.find((c) => c.id === input.category)
    if (!category) {
      return {
        ok: false,
        message: `deck.themes: unknown category '${input.category}' (known: ${THEME_CATEGORIES.map((c) => c.id).join(', ')})`,
      }
    }
    const tiers = category.tiers
      .map((t) => {
        const present = t.themes.filter((x) => known.has(x))
        return {
          id: t.id,
          label: t.label,
          labelEn: t.labelEn,
          note: t.note,
          count: present.length,
          sample: present.slice(0, 4),
        }
      })
      .filter((t) => t.count > 0)
    return {
      ok: true,
      value: {
        mode: 'tiers',
        total: tiers.reduce((n, t) => n + t.count, 0),
        category: { id: category.id, label: category.label, labelEn: category.labelEn, note: category.note },
        tiers,
      },
    }
  }

  const categories = THEME_CATEGORIES.map((c) => {
    const present = c.themes.filter((t) => known.has(t))
    return { id: c.id, label: c.label, labelEn: c.labelEn, note: c.note, count: present.length, sample: present.slice(0, 4) }
  }).filter((c) => c.count > 0)
  return {
    ok: true,
    value: { mode: 'categories', total: onDisk.length, categories },
  }
}

export interface DeckPreviewEntry {
  theme: string
  /** Workspace-relative path of the written preview (`.html` by default, `.png` on request). */
  path: string
  bytes: number
  format: PreviewFormat
}

export interface DeckPreviewResult {
  outDir: string
  previewDir: string
  /** The format every entry was written in. */
  format: PreviewFormat
  themes: DeckPreviewEntry[]
}

/**
 * `deck.preview` body. `outDir` is already resolved+contained by `deckTools.ts`
 * (fail-closed escape check); this writes the covers and reports each as a path
 * relative to `cwd` so the model can hand it straight to `artifact.import`.
 *
 * `format` defaults to `'html'` (one self-contained cover page per theme: the
 * picker sends it as an HTML card the slides editor can open). `'png'` keeps the
 * offscreen-Chromium image path for unattended / image-only uses.
 *
 * Every rendered slug is recorded in `<cwd>/.deck-picker.json` (whatever the
 * format) so `deck.scaffold { theme }` can prove the cover came from this session.
 */
export async function deckPreview(
  input: { themes: string[]; outDir: string; format?: PreviewFormat },
  ctx: { cwd: string; skillRoot?: string },
): Promise<{ ok: true; value: DeckPreviewResult } | { ok: false; message: string }> {
  const skillRoot = ctx.skillRoot ?? resolveSkillRoot()
  if (!existsSync(skillRoot)) {
    return { ok: false, message: `deck.preview: slide skill assets not found (${skillRoot || 'no skill root'})` }
  }
  const format = input.format ?? DEFAULT_PREVIEW_FORMAT
  let covers: ThemeCover[]
  try {
    covers = await renderThemeCovers(input.themes, { skillRoot, outDir: input.outDir, format })
  } catch (e) {
    if (e instanceof PreviewEngineUnavailable) {
      return { ok: false, message: `deck.preview: ${e.message}. Report this once and stop — do not fall back to shell/python.` }
    }
    return { ok: false, message: `deck.preview: ${e instanceof Error ? e.message : String(e)}` }
  }
  recordPickerEvidence(ctx.cwd, covers.map((c) => c.theme))
  const toRel = (abs: string): string => relative(ctx.cwd, abs).replace(/\\/g, '/')
  return {
    ok: true,
    value: {
      outDir: toRel(input.outDir) || '.',
      previewDir: toRel(input.outDir) ? `${toRel(input.outDir)}/preview` : 'preview',
      format,
      themes: covers.map((c) => ({ theme: c.theme, path: toRel(c.path), bytes: c.bytes, format: c.format })),
    },
  }
}

export { categoryForTheme, categoryForTier }
