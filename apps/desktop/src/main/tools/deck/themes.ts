/**
 * deck/themes — the picker's two business functions (Lane L3).
 *
 *   `deckThemes`  read-only catalog: categories when no `category` is given,
 *                 that category's themes when one is.
 *   `deckPreview` render one cover PNG per theme and report a workspace-relative path.
 *
 * Both resolve the skill root themselves (env/installed/bundled — `catalog.ts`),
 * so `deckTools.ts` only wires the session context and the zod schemas around
 * them. `deckThemes` never touches the disk.
 */
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { resolveSkillRoot, listThemes, readAsset } from './catalog'
import { THEME_CATEGORIES, categoryForTheme, themesInCategory } from './categories'
import { PreviewEngineUnavailable, renderThemeCovers, type ThemeCover } from './preview'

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
  mode: 'categories' | 'themes'
  total: number
  categories?: { id: string; label: string; labelEn: string; note: string; count: number; sample: string[] }[]
  category?: { id: string; label: string; labelEn: string; note: string }
  themes?: { slug: string; note: string }[]
}

/**
 * `deck.themes` body. Read-only: it walks `assets/themes/*.css` and the frozen
 * category table, never writes. No `category` -> the category list (a cover
 * picker needs the type first). With `category` -> exactly that category's
 * themes. An unknown category is `ok:false`, not an empty list, so the model
 * cannot mistake a typo for an empty category.
 */
export function deckThemes(input: { category?: string } = {}): { ok: true; value: DeckThemesResult } | { ok: false; message: string } {
  const skillRoot = resolveSkillRoot()
  const onDisk = listThemes(skillRoot)
  if (onDisk.length === 0) {
    return { ok: false, message: 'deck.themes: no themes found (is fatiao-slides installed?)' }
  }
  const known = new Set(onDisk)

  if (input.category) {
    const category = THEME_CATEGORIES.find((c) => c.id === input.category)
    if (!category) {
      return {
        ok: false,
        message: `deck.themes: unknown category '${input.category}' (known: ${THEME_CATEGORIES.map((c) => c.id).join(', ')})`,
      }
    }
    const themes = themesInCategory(category.id)
      .filter((t) => known.has(t))
      .map((slug) => ({ slug, note: themeNote(skillRoot, slug) }))
    return {
      ok: true,
      value: {
        mode: 'themes',
        total: themes.length,
        category: { id: category.id, label: category.label, labelEn: category.labelEn, note: category.note },
        themes,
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
  /** Workspace-relative path of the PNG. */
  path: string
  bytes: number
}

export interface DeckPreviewResult {
  outDir: string
  previewDir: string
  themes: DeckPreviewEntry[]
}

/**
 * `deck.preview` body. `outDir` is already resolved+contained by `deckTools.ts`
 * (fail-closed escape check); this renders the covers and reports each PNG as a
 * path relative to `cwd` so the model can hand it straight to `artifact.import`.
 */
export async function deckPreview(
  input: { themes: string[]; outDir: string },
  ctx: { cwd: string; skillRoot?: string },
): Promise<{ ok: true; value: DeckPreviewResult } | { ok: false; message: string }> {
  const skillRoot = ctx.skillRoot ?? resolveSkillRoot()
  if (!existsSync(skillRoot)) {
    return { ok: false, message: `deck.preview: slide skill assets not found (${skillRoot || 'no skill root'})` }
  }
  let covers: ThemeCover[]
  try {
    covers = await renderThemeCovers(input.themes, { skillRoot, outDir: input.outDir })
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
      themes: covers.map((c) => ({ theme: c.theme, path: toRel(c.png), bytes: c.bytes })),
    },
  }
}

export { categoryForTheme }
