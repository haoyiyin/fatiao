import { join, resolve, relative, isAbsolute, basename } from 'path'
import { parse } from 'yaml'
import { capabilityEnabled } from './pluginHost/capabilityRegistry'
import {
  existsSync,
  readdirSync,
  readFileSync,
  writeFileSync,
  rmSync,
  mkdirSync,
  copyFileSync,
  statSync,
  lstatSync,
  renameSync,
} from 'fs'

// ── Types ──

export type SkillSource = 'custom'

export type SkillRow = {
  skillId: string // skill:<slug>
  slug: string
  name: string
  description?: string
  source: SkillSource
  /** false when user disabled. */
  enabled: boolean
}

/** Factory catalog kept only for seed + compatibility; no skill is privileged. */
export const FACTORY_SKILLS: ReadonlyArray<string> = [
  'caveman',
  'ponytail',
  // work
  'fatiao-docs',
  'fatiao-sheets',
  'fatiao-slides',
  'pdf',
  'nano-pdf',
  'ocr-and-documents',
  'smart-ocr',
  'document-to-action-items',
  'meeting-action-items',
  'teams-meeting-pipeline',
  'weekly-review-planning',
  'product-price-monitor',
  'maps',
  'himalaya',
  'email-inbox-triage',
  'typed-decisions',
  'agent-browser',
  'instant-site',
  'plugin-authoring',
  'write-a-skill',
  // research
  'blogwatcher',
  'competitor-news-monitor',
  'grounded-citations',
  'llm-wiki',
  'research-paper-writing',
  // creative
  'frontend-design',
  'easy-subtitle',
  'qwen3-tts-voice-clone',
  'youtube-content',
  'architecture-diagram',
  'ascii-art',
  'ascii-video',
  'claude-design',
  'comfyui',
  'design-md',
  'excalidraw',
  'humanizer',
  'manim-video',
  'p5js',
  'popular-web-designs',
  'pretext',
  'sketch',
  'songwriting-and-ai-music',
]

const FACTORY_SET = new Set<string>(FACTORY_SKILLS)

/** Keep export name for compatibility */
/** @deprecated no skill is privileged; kept only for compat */
export const FACTORY_BY_SLUG = FACTORY_SET

// Legacy category names — kept only for one-time migration of old installs
const LEGACY_CATEGORIES = ['default', 'custom', 'work', 'creative', 'research'] as const

// ── Paths ──

export function skillsRoot(dataRoot: string): string {
  return resolve(join(dataRoot, 'agent', 'skills'))
}

function disabledPath(dataRoot: string): string {
  return join(skillsRoot(dataRoot), 'disabled.json')
}

function uninstalledPath(dataRoot: string): string {
  return join(skillsRoot(dataRoot), 'uninstalled.json')
}

function readUninstalled(dataRoot: string): Set<string> {
  const p = uninstalledPath(dataRoot)
  if (!existsSync(p)) return new Set()
  try {
    const raw = JSON.parse(readFileSync(p, 'utf-8')) as unknown
    if (!Array.isArray(raw)) return new Set()
    return new Set(
      raw.filter((x): x is string => typeof x === 'string' && isSafeSlug(x)),
    )
  } catch {
    return new Set()
  }
}

/**
 * Remove a slug's skill tombstone (agent/skills/uninstalled.json) so a
 * deliberate workshop re-subscribe resumes updates. Idempotent; no-op for
 * unsafe slugs or absent entries.
 */
export function clearSkillTombstone(dataRoot: string, slug: string): void {
  if (!isSafeSlug(slug)) return
  const p = uninstalledPath(dataRoot)
  let slugs: string[] = []
  try {
    const raw = JSON.parse(readFileSync(p, 'utf-8')) as unknown
    if (Array.isArray(raw)) slugs = raw.filter((x): x is string => typeof x === 'string')
  } catch {
    return
  }
  if (!slugs.includes(slug)) return
  const next = slugs.filter((s) => s !== slug)
  mkdirSync(skillsRoot(dataRoot), { recursive: true })
  writeFileSync(p, JSON.stringify(next, null, 2), 'utf-8')
}

/**
 * Tombstone slugs the user explicitly uninstalled (agent/skills/uninstalled.json).
 * Exposed for workshop auto-subscribe / sync gating: a tombstoned slug must
 * never be re-subscribed, re-seeded, or re-imported from a lingering Steam
 * subscription. Empty/corrupt file → empty set (fail-open read, callers gate).
 */
export function readUninstalledSkillSlugs(dataRoot: string): Set<string> {
  return readUninstalled(dataRoot)
}

function writeUninstalled(dataRoot: string, set: Set<string>): void {
  const root = skillsRoot(dataRoot)
  mkdirSync(root, { recursive: true })
  const list = [...set].sort()
  writeFileSync(uninstalledPath(dataRoot), JSON.stringify(list, null, 2), 'utf-8')
}

// ── Path jail ──

function assertInside(absPath: string, root: string): string {
  const abs = resolve(absPath)
  const rootAbs = resolve(root)
  if (abs === rootAbs) return abs
  const rel = relative(rootAbs, abs)
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) {
    throw new Error('Path escape')
  }
  return abs
}

function resolveUnder(root: string, ...parts: string[]): string {
  return assertInside(resolve(root, ...parts), root)
}

export function isSafeSlug(s: string): boolean {
  return /^[a-z0-9]+(-[a-z0-9]+)*$/.test(s)
}

export function isFactorySlug(_slug: string): boolean {
  return false
}

// ── Disabled skills (SoR: agent/skills/disabled.json) ──

function readDisabled(dataRoot: string): Set<string> {
  const p = disabledPath(dataRoot)
  if (!existsSync(p)) return new Set()
  try {
    const raw = JSON.parse(readFileSync(p, 'utf-8')) as unknown
    if (!Array.isArray(raw)) return new Set()
    return new Set(
      raw.filter((x): x is string => typeof x === 'string' && isSafeSlug(x)),
    )
  } catch {
    return new Set()
  }
}

function writeDisabled(dataRoot: string, set: Set<string>): void {
  const root = skillsRoot(dataRoot)
  mkdirSync(root, { recursive: true })
  const list = [...set].sort()
  writeFileSync(disabledPath(dataRoot), JSON.stringify(list, null, 2), 'utf-8')
}

// ── Migration: legacy category dirs → flat ──

function migrateLegacyCategoriesToFlat(dataRoot: string): void {
  const root = skillsRoot(dataRoot)
  if (!existsSync(root)) return
  try {
    for (const cat of LEGACY_CATEGORIES) {
      const catDir = join(root, cat)
      if (!existsSync(catDir)) continue
      let stat: ReturnType<typeof statSync>
      try {
        stat = statSync(catDir)
      } catch {
        continue
      }
      if (!stat.isDirectory()) continue
      for (const ent of readdirSync(catDir, { withFileTypes: true })) {
        if (!ent.isDirectory() || !isSafeSlug(ent.name)) continue
        const slug = ent.name
        const src = join(catDir, slug)
        if (!existsSync(join(src, 'SKILL.md'))) continue
        const dest = join(root, slug)
        if (existsSync(dest)) {
          // already migrated (flat wins); remove legacy copy
          // keep flat, drop legacy
          try {
            rmSync(src, { recursive: true, force: true })
          } catch {
            // ignore
          }
          continue
        }
        // move legacy category/slug → flat/slug
        try {
          // Ensure dest parent exists (root)
          // Use rename if possible, else copy
          const tmpDest = dest
          mkdirSync(root, { recursive: true })
          // try rename (same volume)
          try {
            // Node fs.renameSync would work but we use rm/copy for safety across volumes
            // Simple: copy tree then rm src
            copySkillTree(src, tmpDest)
            rmSync(src, { recursive: true, force: true })
          } catch {
            // copy already attempted partially; ensure cleanup not leaving half
            if (existsSync(tmpDest) && !existsSync(join(tmpDest, 'SKILL.md'))) {
              rmSync(tmpDest, { recursive: true, force: true })
            }
          }
        } catch {
          // ignore migration errors per slug
        }
      }
      // remove empty category dir
      try {
        const remaining = readdirSync(catDir)
        if (remaining.length === 0) rmSync(catDir, { recursive: true, force: true })
      } catch {
        // ignore
      }
    }
  } catch {
    // migration is best-effort
  }
}

// ── YAML frontmatter (single-line keys only) ──

export function parseFrontmatter(content: string): {
  name?: string
  description?: string
} {
  const lines = content.split('\n')
  if (lines[0]?.trim() !== '---') return {}
  let end = 1
  while (end < lines.length && lines[end].trim() !== '---') end++
  if (end >= lines.length) return {}

  let name: string | undefined
  let description: string | undefined
  for (let i = 1; i < end; i++) {
    const line = lines[i].trim()
    const nm = line.match(/^name:\s*(.+)$/)
    if (nm) {
      name = nm[1].trim().replace(/^["']|["']$/g, '')
      continue
    }
    const dm = line.match(/^description:\s*(.+)$/)
    if (dm) {
      description = dm[1].trim().replace(/^["']|["']$/g, '')
      continue
    }
  }
  return { name: name || undefined, description }
}

function readSkillRow(
  skillDir: string,
  slug: string,
  disabled: Set<string>,
): SkillRow | null {
  const skillMd = join(skillDir, 'SKILL.md')
  if (!existsSync(skillMd)) return null
  const raw = readFileSync(skillMd, 'utf-8')
  const fm = parseFrontmatter(raw)
  return {
    skillId: `skill:${slug}`,
    slug,
    name: fm.name || slug,
    description: fm.description,
    source: 'custom',
    enabled: !disabled.has(slug),
  }
}

/** Find skill dir: flat layout agent/skills/<slug> */
export function findSkillDirBySlug(
  dataRoot: string,
  slug: string,
): { path: string } | null {
  if (!isSafeSlug(slug)) return null
  const root = skillsRoot(dataRoot)
  if (!existsSync(root)) return null

  // migrate legacy before lookup (best-effort, idempotent)
  migrateLegacyCategoriesToFlat(dataRoot)

  const flat = join(root, slug)
  if (existsSync(join(flat, 'SKILL.md'))) {
    return { path: flat }
  }
  // fallback: legacy nested location (if migration hasn't run yet due to race)
  for (const cat of LEGACY_CATEGORIES) {
    const p = join(root, cat, slug)
    if (existsSync(join(p, 'SKILL.md'))) {
      return { path: p }
    }
  }
  return null
}

export function listSkills(dataRoot: string): SkillRow[] {
  const root = skillsRoot(dataRoot)
  if (!existsSync(root)) return []

  migrateLegacyCategoriesToFlat(dataRoot)

  const disabled = readDisabled(dataRoot)
  const rows: SkillRow[] = []
  const seen = new Set<string>()

  for (const ent of readdirSync(root, { withFileTypes: true })) {
    if (!ent.isDirectory() || !isSafeSlug(ent.name)) continue
    // skip files like disabled.json; only dirs with SKILL.md are skills
    if (seen.has(ent.name)) continue
    let skillDir: string
    try {
      skillDir = resolveUnder(root, ent.name)
    } catch {
      continue
    }
    const row = readSkillRow(skillDir, ent.name, disabled)
    if (row) {
      seen.add(ent.name)
      rows.push(row)
    }
  }

  return rows
}

/**
 * Warn when pi will silently DROP a skill file. pi parses the YAML frontmatter (utils/frontmatter.js
 * + core/skills.js) and returns `{ skill: null }` on a YAML parse error or a missing/empty
 * description, with only a diagnostic - the skill stays invisible to the agent while everything else
 * keeps working (the user sees "the agent is not using the skill" with no error).
 * This pre-flight mirrors pi's parser exactly instead of guessing from syntax, so a nested mapping or
 * an inner quote only warns when YAML really loses the description.
 */
const skillWarnedAt = new Map<string, number>()

export function warnIfSkillFrontmatterBreaks(dir: string, slug: string): void {
  const file = join(dir, 'SKILL.md')
  try {
    const stat = statSync(file)
    if (skillWarnedAt.get(file) === stat.mtimeMs) return
    const raw = readFileSync(file, 'utf8')
    const problem = skillFrontmatterProblem(raw)
    if (!problem) return
    skillWarnedAt.set(file, stat.mtimeMs)
    console.warn(`[skills] ${slug}: ${problem} — pi will drop this skill (the agent cannot see it): ${file}`)
  } catch {
    /* unreadable file: pi will report it itself */
  }
}

/** Test seam: mirrors pi's `parseFrontmatter` (utils/frontmatter.js) and the two drop conditions in
 * `loadSkillFromFile` (core/skills.js). Returns a warning string only when pi would return
 * `{ skill: null }`; any other shape (nested mappings, lists, quotes, colons, `#`) is fine. */
export function skillFrontmatterProblem(raw: string): string | null {
  // No BOM strip: pi's parseFrontmatter checks startsWith('---') on the raw text, so a BOM'd
  // SKILL.md really is dropped (frontmatter {} → no description). Mirror pi, don't be lenient.
  const text = raw.replace(/\r\n/g, '\n').replace(/\r/g, '\n')
  if (!text.startsWith('---')) return 'no YAML frontmatter'
  const end = text.indexOf('\n---', 3)
  if (end === -1) return 'frontmatter block is not closed'
  let frontmatter: unknown
  try {
    frontmatter = parse(text.slice(4, end)) ?? {}
  } catch (e) {
    return `YAML parse error: ${e instanceof Error ? e.message.split('\n')[0] : String(e)}`
  }
  const description =
    typeof frontmatter === 'object' && frontmatter !== null
      ? (frontmatter as { description?: unknown }).description
      : undefined
  if (typeof description !== 'string' || description.trim() === '') {
    return 'missing or empty description in frontmatter (pi drops this skill)'
  }
  return null
}

/**
 * Paths for agent additionalSkillPaths: each enabled skill dir.
 * Disabled skills omitted so pi never loads them.
 */
export function resolveEnabledSkillPaths(dataRoot: string): string[] {
  const root = skillsRoot(dataRoot)
  if (!existsSync(root)) return []

  migrateLegacyCategoriesToFlat(dataRoot)

  const disabled = readDisabled(dataRoot)
  const paths: string[] = []

  for (const slug of FACTORY_SKILLS) {
    if (disabled.has(slug)) continue
    const dir = join(root, slug)
    if (existsSync(join(dir, 'SKILL.md'))) {
      warnIfSkillFrontmatterBreaks(dir, slug)
      paths.push(dir)
    }
  }

  // custom + any other flat skills (including factory already covered, but dedupe)
  const seen = new Set(paths)
  for (const ent of readdirSync(root, { withFileTypes: true })) {
    if (!ent.isDirectory() || !isSafeSlug(ent.name)) continue
    const dir = join(root, ent.name)
    if (!existsSync(join(dir, 'SKILL.md'))) continue
    if (disabled.has(ent.name)) continue
    if (seen.has(dir)) continue
    // FACTORY_SKILLS already added; custom and any other
    warnIfSkillFrontmatterBreaks(dir, ent.name)
    paths.push(dir)
    seen.add(dir)
  }

  // evolution products: <dataRoot>/agent/plugins/evolution/data/evolution/skills/<slug>/SKILL.md
  // (pack-owned store; the pack writes it, the host reads it to feed pi's loader).
  // Slugs already emitted from the skills root win (no duplicate registration).
  // Gated by the selfImprove capability: disabled → skip evolution skills entirely.
  const evolutionRoot = join(dataRoot, 'agent', 'plugins', 'evolution', 'data', 'evolution', 'skills')
  if (existsSync(evolutionRoot) && capabilityEnabled(dataRoot, 'selfImprove')) {
    const emittedSlugs = new Set(paths.map((p) => basename(p)))
    for (const ent of readdirSync(evolutionRoot, { withFileTypes: true })) {
      if (!ent.isDirectory() || !isSafeSlug(ent.name)) continue
      if (disabled.has(ent.name) || emittedSlugs.has(ent.name)) continue
      const dir = join(evolutionRoot, ent.name)
      if (!existsSync(join(dir, 'SKILL.md'))) continue
      warnIfSkillFrontmatterBreaks(dir, ent.name)
      paths.push(dir)
      emittedSlugs.add(ent.name)
    }
  }

  return paths
}

export function setSkillEnabled(
  dataRoot: string,
  skillId: string,
  enabled: boolean,
): { ok: boolean; message?: string; row?: SkillRow } {
  let slug: string
  const prefixed = /^skill:([a-z0-9]+(?:-[a-z0-9]+)*)$/.exec(skillId)
  if (prefixed) slug = prefixed[1]
  else if (isSafeSlug(skillId)) slug = skillId
  else return { ok: false, message: 'Invalid skill id' }

  const found = findSkillDirBySlug(dataRoot, slug)
  if (!found) return { ok: false, message: 'Skill not found' }

  const disabled = readDisabled(dataRoot)
  if (enabled) disabled.delete(slug)
  else disabled.add(slug)
  writeDisabled(dataRoot, disabled)

  const row = readSkillRow(found.path, slug, disabled)
  return row ? { ok: true, row } : { ok: false, message: 'Skill not found' }
}

export function removeSkill(
  dataRoot: string,
  skillId: string,
): { removed: boolean; message?: string } {
  let slug: string
  const prefixed = /^skill:([a-z0-9]+(?:-[a-z0-9]+)*)$/.exec(skillId)
  if (prefixed) slug = prefixed[1]
  else if (isSafeSlug(skillId)) slug = skillId
  else return { removed: false, message: 'Invalid skill id' }

  const found = findSkillDirBySlug(dataRoot, slug)
  if (!found) return { removed: false, message: 'Skill not found' }

  rmSync(found.path, { recursive: true, force: true })
  // also clean disabled entry if present
  const disabled = readDisabled(dataRoot)
  if (disabled.delete(slug)) writeDisabled(dataRoot, disabled)
  // tombstone: removed skills must never be re-seeded
  const uninstalled = readUninstalled(dataRoot)
  uninstalled.add(slug)
  writeUninstalled(dataRoot, uninstalled)
  return { removed: true }
}

// ── Seed ──

function isSkillsBundleDir(p: string): boolean {
  try {
    if (!existsSync(p) || !statSync(p).isDirectory()) return false
    // flat layout: p/<slug>/SKILL.md (check caveman)
    if (existsSync(join(p, 'caveman', 'SKILL.md'))) return true
    // legacy nested: p/default/caveman/SKILL.md
    if (existsSync(join(p, 'default', 'caveman', 'SKILL.md'))) return true
    return false
  } catch {
    return false
  }
}

function findSeedSource(): string | null {
  const candidates: string[] = []

  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { app } = require('electron') as typeof import('electron')
    if (app?.isPackaged && typeof process.resourcesPath === 'string') {
      candidates.push(join(process.resourcesPath, 'skills'))
    }
    if (typeof app?.getAppPath === 'function') {
      const appPath = app.getAppPath()
      candidates.push(join(appPath, 'resources', 'skills'))
      candidates.push(join(appPath, '..', 'resources', 'skills'))
      candidates.push(join(appPath, '..', '..', 'resources', 'skills'))
    }
  } catch {
    // electron not available
  }

  if (typeof process.cwd === 'function') {
    const cwd = process.cwd()
    candidates.push(join(cwd, 'resources', 'skills'))
    candidates.push(join(cwd, 'apps', 'desktop', 'resources', 'skills'))
  }

  let dir = __dirname
  for (let i = 0; i < 12; i++) {
    candidates.push(join(dir, 'resources', 'skills'))
    const parent = resolve(dir, '..')
    if (parent === dir) break
    dir = parent
  }

  for (const raw of candidates) {
    const p = resolve(raw)
    if (isSkillsBundleDir(p)) return p
  }
  return null
}

const MAX_IMPORT_FILES = 20000 // 20k (was 200): keep parity with the plugin importer (knowledge workshop pack)

function copySkillTree(sourceDir: string, destDir: string): void {
  mkdirSync(destDir, { recursive: true })
  const stack: string[] = ['']
  let fileCount = 0

  while (stack.length > 0) {
    const rel = stack.pop()!
    const srcDir = rel ? join(sourceDir, rel) : sourceDir

    for (const name of readdirSync(srcDir)) {
      const childRel = rel ? join(rel, name) : name
      const childSrc = join(sourceDir, childRel)
      const st = lstatSync(childSrc)

      if (st.isSymbolicLink()) {
        throw new Error('Symbolic links are not allowed in skill packages')
      }

      const parts = childRel.split(/[/\\]/).filter(Boolean)
      const childDest = resolveUnder(destDir, ...parts)

      if (st.isDirectory()) {
        mkdirSync(childDest, { recursive: true })
        stack.push(childRel)
      } else if (st.isFile()) {
        fileCount++
        if (fileCount > MAX_IMPORT_FILES) {
          throw new Error(
            `Source directory has too many files (max ${MAX_IMPORT_FILES})`,
          )
        }
        mkdirSync(join(childDest, '..'), { recursive: true })
        copyFileSync(childSrc, childDest)
      }
    }
  }
}

export function importSkillDir(
  dataRoot: string,
  sourceDir: string,
  opts?: { preferredSlug?: string },
): SkillRow {
  if (!existsSync(sourceDir)) {
    throw new Error('Source directory does not exist: ' + sourceDir)
  }
  const srcStat = lstatSync(sourceDir)
  if (srcStat.isSymbolicLink()) {
    throw new Error('Symbolic links are not allowed in skill packages')
  }
  if (!srcStat.isDirectory()) {
    throw new Error('Source is not a directory: ' + sourceDir)
  }

  const srcSkillMd = join(sourceDir, 'SKILL.md')
  if (!existsSync(srcSkillMd)) {
    throw new Error('SKILL.md not found in: ' + sourceDir)
  }
  if (lstatSync(srcSkillMd).isSymbolicLink() || !statSync(srcSkillMd).isFile()) {
    throw new Error('SKILL.md must be a regular file')
  }

  const raw = readFileSync(srcSkillMd, 'utf-8')
  const fm = parseFrontmatter(raw)
  if (!fm.description || fm.description.trim().length === 0) {
    throw new Error(
      'SKILL.md is missing a description in its frontmatter — pi requires description',
    )
  }

  let slug: string | undefined
  if (opts?.preferredSlug && isSafeSlug(opts.preferredSlug)) {
    slug = opts.preferredSlug
  } else if (fm.name && isSafeSlug(fm.name)) {
    slug = fm.name
  } else {
    const base = basename(sourceDir)
    if (isSafeSlug(base)) slug = base
  }
  if (!slug) {
    throw new Error(
      'Cannot determine a valid skill slug. Frontmatter name must be a safe slug ' +
        '(a-z0-9 + hyphens), or the directory name must be one.',
    )
  }

  const root = skillsRoot(dataRoot)
  mkdirSync(root, { recursive: true })
  migrateLegacyCategoriesToFlat(dataRoot)
  const dest = resolveUnder(root, slug)
  const existing = findSkillDirBySlug(dataRoot, slug)
  const parkedForOverwrite = existing ? existing.path + '.bak-overwrite-' + Date.now() : null
  if (existing) {
    try {
      renameSync(existing.path, parkedForOverwrite!)
    } catch {
      throw new Error('Skill already exists: ' + slug)
    }
  } else if (existsSync(dest)) {
    throw new Error('Skill already exists: ' + slug)
  }

  try {
    copySkillTree(sourceDir, dest)
  } catch (error) {
    rmSync(dest, { recursive: true, force: true })
    if (parkedForOverwrite && existsSync(parkedForOverwrite)) {
      try {
        renameSync(parkedForOverwrite, existing!.path)
      } catch {
        // best-effort restore
      }
    }
    throw error
  }
  if (parkedForOverwrite) {
    rmSync(parkedForOverwrite, { recursive: true, force: true })
  }

  return {
    skillId: `skill:${slug}`,
    slug,
    name: fm.name || slug,
    description: fm.description,
    source: 'custom',
    enabled: true,
  }
}

export function seedDefaultSkills(dataRoot: string): void {
  const root = skillsRoot(dataRoot)
  mkdirSync(root, { recursive: true })
  migrateLegacyCategoriesToFlat(dataRoot)

  const source = findSeedSource()
  if (!source) {
    console.warn('[skills] seed: no bundled skills source found')
    return
  }

  // tombstone skip: removed skills must never be re-seeded
  const uninstalled = readUninstalled(dataRoot)
  for (const slug of FACTORY_SKILLS) {
    if (uninstalled.has(slug)) continue
    const destDir = join(root, slug)
    if (existsSync(join(destDir, 'SKILL.md'))) continue

    // Try flat bundle first: source/<slug>/SKILL.md
    let srcDir = join(source, slug)
    let srcSkillMd = join(srcDir, 'SKILL.md')
    if (!existsSync(srcSkillMd)) {
      // Fallback: legacy nested categories — search one level deep
      srcDir = ''
      // Find slug under any legacy category subdir
      try {
        for (const ent of readdirSync(source, { withFileTypes: true })) {
          if (!ent.isDirectory()) continue
          const cand = join(source, ent.name, slug)
          if (existsSync(join(cand, 'SKILL.md'))) {
            srcDir = cand
            srcSkillMd = join(cand, 'SKILL.md')
            break
          }
        }
      } catch {
        // ignore
      }
      if (!srcDir) {
        console.warn('[skills] seed: missing', slug)
        continue
      }
    }

    if (!existsSync(srcSkillMd)) {
      console.warn('[skills] seed: missing', srcSkillMd)
      continue
    }

    copySkillTree(srcDir, destDir)
  }
}
