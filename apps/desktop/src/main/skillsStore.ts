import { join, resolve, relative, isAbsolute, basename } from 'path'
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
} from 'fs'

// ── Types ──

export type SkillSource = 'factory' | 'custom'

export type SkillRow = {
  skillId: string // skill:<slug>
  slug: string
  name: string
  description?: string
  category: string
  source: SkillSource
  /** Factory only: false when user disabled. Custom always true. */
  enabled: boolean
}

/** Storage + UI categories. `default` is system-only (hidden). */
export const RESERVED_CATEGORIES = [
  'default',
  'custom',
  'work',
  'creative',
  'research',
] as const

export type ReservedCategory = (typeof RESERVED_CATEGORIES)[number]

/** Skills panel tab order (no `default`). */
export const UI_CATEGORIES = ['work', 'creative', 'research', 'custom'] as const

const RESERVED_CATEGORY_SET = new Set<string>(RESERVED_CATEGORIES)

/** Single factory catalog — seed + source detection. Keep in sync with install-factory-skills.mjs. */
export const FACTORY_SKILLS: ReadonlyArray<{ category: string; slug: string }> = [
  { category: 'default', slug: 'write-a-skill' },
  // work
  { category: 'work', slug: 'docx' },
  { category: 'work', slug: 'pdf' },
  { category: 'work', slug: 'pptx' },
  { category: 'work', slug: 'xlsx' },
  { category: 'work', slug: 'powerpoint' },
  { category: 'work', slug: 'nano-pdf' },
  { category: 'work', slug: 'ocr-and-documents' },
  { category: 'work', slug: 'smart-ocr' },
  { category: 'work', slug: 'document-to-action-items' },
  { category: 'work', slug: 'meeting-action-items' },
  { category: 'work', slug: 'teams-meeting-pipeline' },
  { category: 'work', slug: 'weekly-review-planning' },
  { category: 'work', slug: 'product-price-monitor' },
  { category: 'work', slug: 'maps' },
  { category: 'work', slug: 'himalaya' },
  { category: 'work', slug: 'email-inbox-triage' },
  { category: 'work', slug: 'agent-browser' },
  { category: 'work', slug: 'instant-site' },
  // research
  { category: 'research', slug: 'blogwatcher' },
  { category: 'research', slug: 'competitor-news-monitor' },
  { category: 'research', slug: 'grounded-citations' },
  { category: 'research', slug: 'llm-wiki' },
  { category: 'research', slug: 'research-paper-writing' },
  // creative
  { category: 'creative', slug: 'frontend-design' },
  { category: 'creative', slug: 'easy-subtitle' },
  { category: 'creative', slug: 'qwen3-tts-voice-clone' },
  { category: 'creative', slug: 'youtube-content' },
  { category: 'creative', slug: 'architecture-diagram' },
  { category: 'creative', slug: 'ascii-art' },
  { category: 'creative', slug: 'ascii-video' },
  { category: 'creative', slug: 'baoyu-infographic' },
  { category: 'creative', slug: 'claude-design' },
  { category: 'creative', slug: 'comfyui' },
  { category: 'creative', slug: 'design-md' },
  { category: 'creative', slug: 'excalidraw' },
  { category: 'creative', slug: 'humanizer' },
  { category: 'creative', slug: 'manim-video' },
  { category: 'creative', slug: 'p5js' },
  { category: 'creative', slug: 'popular-web-designs' },
  { category: 'creative', slug: 'pretext' },
  { category: 'creative', slug: 'sketch' },
  { category: 'creative', slug: 'songwriting-and-ai-music' },
]

const FACTORY_BY_SLUG = new Map(FACTORY_SKILLS.map((e) => [e.slug, e.category]))

/** Built-in system skills — agent-loaded when enabled; not user-manageable in list. */
const SYSTEM_SKILL_SLUGS = new Set(['write-a-skill'])

// ── Paths ──

export function skillsRoot(dataRoot: string): string {
  return resolve(join(dataRoot, 'agent', 'skills'))
}

function disabledPath(dataRoot: string): string {
  return join(skillsRoot(dataRoot), 'disabled.json')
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

export function isFactorySlug(slug: string): boolean {
  return FACTORY_BY_SLUG.has(slug)
}

// ── Disabled factory skills (SoR: agent/skills/disabled.json) ──

function readDisabled(dataRoot: string): Set<string> {
  const p = disabledPath(dataRoot)
  if (!existsSync(p)) return new Set()
  try {
    const raw = JSON.parse(readFileSync(p, 'utf-8')) as unknown
    if (!Array.isArray(raw)) return new Set()
    // System skills cannot be disabled even via hand-edited disabled.json
    return new Set(
      raw.filter(
        (x): x is string =>
          typeof x === 'string' && isSafeSlug(x) && !SYSTEM_SKILL_SLUGS.has(x),
      ),
    )
  } catch {
    return new Set()
  }
}

function writeDisabled(dataRoot: string, set: Set<string>): void {
  const root = skillsRoot(dataRoot)
  mkdirSync(root, { recursive: true })
  for (const s of SYSTEM_SKILL_SLUGS) set.delete(s)
  const list = [...set].sort()
  writeFileSync(disabledPath(dataRoot), JSON.stringify(list, null, 2), 'utf-8')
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
  category: string,
  disabled: Set<string>,
): SkillRow | null {
  const skillMd = join(skillDir, 'SKILL.md')
  if (!existsSync(skillMd)) return null
  const raw = readFileSync(skillMd, 'utf-8')
  const fm = parseFrontmatter(raw)
  const factory = FACTORY_BY_SLUG.has(slug)
  return {
    skillId: `skill:${slug}`,
    slug,
    name: fm.name || slug,
    description: fm.description,
    category: FACTORY_BY_SLUG.get(slug) || category || 'custom',
    source: factory ? 'factory' : 'custom',
    enabled: factory ? !disabled.has(slug) : true,
  }
}

/** Find skill dir: only category/slug (no flat legacy). */
export function findSkillDirBySlug(
  dataRoot: string,
  slug: string,
): { category: string; path: string } | null {
  if (!isSafeSlug(slug)) return null
  const root = skillsRoot(dataRoot)
  if (!existsSync(root)) return null

  const factoryCat = FACTORY_BY_SLUG.get(slug)
  if (factoryCat) {
    const p = join(root, factoryCat, slug)
    if (existsSync(join(p, 'SKILL.md'))) {
      return { category: factoryCat, path: p }
    }
  }

  for (const ent of readdirSync(root, { withFileTypes: true })) {
    if (!ent.isDirectory() || !isSafeSlug(ent.name)) continue
    if (ent.name === 'custom' || RESERVED_CATEGORY_SET.has(ent.name as ReservedCategory)) {
      const nested = join(root, ent.name, slug)
      if (existsSync(join(nested, 'SKILL.md'))) {
        return { category: ent.name, path: nested }
      }
    }
  }
  return null
}

export function listSkills(dataRoot: string): SkillRow[] {
  const root = skillsRoot(dataRoot)
  if (!existsSync(root)) return []

  const disabled = readDisabled(dataRoot)
  const rows: SkillRow[] = []
  const seen = new Set<string>()

  for (const ent of readdirSync(root, { withFileTypes: true })) {
    if (!ent.isDirectory() || !isSafeSlug(ent.name)) continue
    // only known category containers (skip random dirs / flat leftovers)
    if (!RESERVED_CATEGORY_SET.has(ent.name as ReservedCategory)) continue

    let entryDir: string
    try {
      entryDir = resolveUnder(root, ent.name)
    } catch {
      continue
    }

    for (const child of readdirSync(entryDir, { withFileTypes: true })) {
      if (!child.isDirectory() || !isSafeSlug(child.name)) continue
      if (SYSTEM_SKILL_SLUGS.has(child.name) || seen.has(child.name)) continue
      let skillDir: string
      try {
        skillDir = resolveUnder(entryDir, child.name)
      } catch {
        continue
      }
      const row = readSkillRow(skillDir, child.name, ent.name, disabled)
      if (row) {
        seen.add(child.name)
        rows.push(row)
      }
    }
  }

  return rows
}

/**
 * Paths for agent additionalSkillPaths: each enabled skill dir + always-on system skills.
 * Disabled factory skills omitted so pi never loads them.
 */
export function resolveEnabledSkillPaths(dataRoot: string): string[] {
  const root = skillsRoot(dataRoot)
  if (!existsSync(root)) return []

  const disabled = readDisabled(dataRoot)
  const paths: string[] = []

  for (const { category, slug } of FACTORY_SKILLS) {
    // System skills always load; other factory respect disabled.json
    if (!SYSTEM_SKILL_SLUGS.has(slug) && disabled.has(slug)) continue
    const dir = join(root, category, slug)
    if (existsSync(join(dir, 'SKILL.md'))) paths.push(dir)
  }

  const customRoot = join(root, 'custom')
  if (existsSync(customRoot)) {
    for (const ent of readdirSync(customRoot, { withFileTypes: true })) {
      if (!ent.isDirectory() || !isSafeSlug(ent.name)) continue
      const dir = join(customRoot, ent.name)
      if (existsSync(join(dir, 'SKILL.md'))) paths.push(dir)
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

  if (!FACTORY_BY_SLUG.has(slug)) {
    return { ok: false, message: 'Only factory skills can be enabled/disabled' }
  }
  if (SYSTEM_SKILL_SLUGS.has(slug)) {
    return { ok: false, message: 'System skill cannot be disabled' }
  }

  const found = findSkillDirBySlug(dataRoot, slug)
  if (!found) return { ok: false, message: 'Skill not found' }

  const disabled = readDisabled(dataRoot)
  if (enabled) disabled.delete(slug)
  else disabled.add(slug)
  writeDisabled(dataRoot, disabled)

  const row = readSkillRow(found.path, slug, found.category, disabled)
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

  if (SYSTEM_SKILL_SLUGS.has(slug) || FACTORY_BY_SLUG.has(slug)) {
    return {
      removed: false,
      message: 'Factory skill cannot be removed; disable it instead',
    }
  }

  const found = findSkillDirBySlug(dataRoot, slug)
  if (!found) return { removed: false, message: 'Skill not found' }

  rmSync(found.path, { recursive: true, force: true })
  return { removed: true }
}

// ── Seed ──

function isSkillsBundleDir(p: string): boolean {
  try {
    return (
      existsSync(p) &&
      statSync(p).isDirectory() &&
      existsSync(join(p, 'default', 'write-a-skill', 'SKILL.md'))
    )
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

const MAX_IMPORT_FILES = 200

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

  if (SYSTEM_SKILL_SLUGS.has(slug) || FACTORY_BY_SLUG.has(slug)) {
    throw new Error('Cannot overwrite factory skill: ' + slug)
  }
  if (RESERVED_CATEGORY_SET.has(slug)) {
    throw new Error('Slug conflicts with reserved category: ' + slug)
  }

  if (findSkillDirBySlug(dataRoot, slug)) {
    throw new Error('Skill already exists: ' + slug)
  }

  const root = skillsRoot(dataRoot)
  mkdirSync(root, { recursive: true })
  const dest = resolveUnder(root, 'custom', slug)
  if (existsSync(dest)) {
    throw new Error('Skill already exists: ' + slug)
  }

  try {
    copySkillTree(sourceDir, dest)
  } catch (error) {
    rmSync(dest, { recursive: true, force: true })
    throw error
  }

  return {
    skillId: `skill:${slug}`,
    slug,
    name: fm.name || slug,
    description: fm.description,
    category: 'custom',
    source: 'custom',
    enabled: true,
  }
}

export function seedDefaultSkills(dataRoot: string): void {
  const root = skillsRoot(dataRoot)
  mkdirSync(root, { recursive: true })

  const source = findSeedSource()
  if (!source) {
    console.warn('[skills] seed: no bundled skills source found')
    return
  }

  for (const { category, slug } of FACTORY_SKILLS) {
    const destDir = join(root, category, slug)
    if (existsSync(join(destDir, 'SKILL.md'))) continue

    const srcDir = join(source, category, slug)
    const srcSkillMd = join(srcDir, 'SKILL.md')
    if (!existsSync(srcSkillMd)) {
      console.warn('[skills] seed: missing', srcSkillMd)
      continue
    }

    copySkillTree(srcDir, destDir)
  }
}
