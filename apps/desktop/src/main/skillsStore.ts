import { join, resolve, relative, isAbsolute, basename } from 'path'
import {
  existsSync,
  readdirSync,
  readFileSync,
  rmSync,
  mkdirSync,
  copyFileSync,
  statSync,
  lstatSync,
} from 'fs'

// ── Types ──

export type SkillRow = {
  skillId: string // skill:<slug>
  slug: string
  name: string
  description?: string
}

// ── Paths ──

export function skillsRoot(dataRoot: string): string {
  return resolve(join(dataRoot, 'agent', 'skills'))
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

// ── YAML frontmatter parser (lines between --- markers) ──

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

// ── List ──

/** Built-in system skills — always loaded for the agent but not user-manageable. */
const SYSTEM_SKILL_SLUGS = new Set(['write-a-skill', 'workflow-composition', 'action-library'])

export function listSkills(dataRoot: string): SkillRow[] {
  const root = skillsRoot(dataRoot)
  if (!existsSync(root)) return []

  const rows: SkillRow[] = []

  for (const slug of readdirSync(root, { withFileTypes: true })) {
    if (!slug.isDirectory() || !isSafeSlug(slug.name)) continue
    if (SYSTEM_SKILL_SLUGS.has(slug.name)) continue
    let skillDir: string
    try {
      skillDir = resolveUnder(root, slug.name)
    } catch {
      continue
    }
    const skillMd = join(skillDir, 'SKILL.md')
    if (!existsSync(skillMd)) continue
    const raw = readFileSync(skillMd, 'utf-8')
    const fm = parseFrontmatter(raw)
    rows.push({
      skillId: `skill:${slug.name}`,
      slug: slug.name,
      name: fm.name || slug.name,
      description: fm.description,
    })
  }

  return rows
}

// ── Remove ──

export function removeSkill(
  dataRoot: string,
  skillId: string,
): { removed: boolean; message?: string } {
  const root = skillsRoot(dataRoot)

  // Accept skill:<slug> or bare safe slug
  let slug: string
  const prefixed = /^skill:([a-z0-9]+(?:-[a-z0-9]+)*)$/.exec(skillId)
  if (prefixed) {
    slug = prefixed[1]
  } else if (isSafeSlug(skillId)) {
    slug = skillId
  } else {
    return { removed: false, message: 'Invalid skill id' }
  }

  if (SYSTEM_SKILL_SLUGS.has(slug)) {
    return { removed: false, message: 'System skill cannot be removed' }
  }

  let dirPath: string
  try {
    dirPath = resolveUnder(root, slug)
  } catch {
    return { removed: false, message: 'Invalid skill id' }
  }

  const skillMd = join(dirPath, 'SKILL.md')
  if (!existsSync(skillMd)) {
    return { removed: false, message: 'Skill not found' }
  }

  rmSync(dirPath, { recursive: true, force: true })
  return { removed: true }
}

// ── Seed default skills ──

function isSkillsBundleDir(p: string): boolean {
  try {
    // Require default skill present so empty dirs never win seed search
    return (
      existsSync(p) &&
      statSync(p).isDirectory() &&
      existsSync(join(p, 'write-a-skill', 'SKILL.md'))
    )
  } catch {
    return false
  }
}

function findSeedSource(): string | null {
  const candidates: string[] = []

  // Packaged: extraResources → resources/skills (NOT electron's own resources/)
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { app } = require('electron') as typeof import('electron')
    if (app?.isPackaged && typeof process.resourcesPath === 'string') {
      candidates.push(join(process.resourcesPath, 'skills'))
    }
    if (typeof app?.getAppPath === 'function') {
      const appPath = app.getAppPath()
      // electron-vite dev: appPath ≈ apps/desktop
      candidates.push(join(appPath, 'resources', 'skills'))
      // sometimes appPath is apps/desktop/out/main or similar
      candidates.push(join(appPath, '..', 'resources', 'skills'))
      candidates.push(join(appPath, '..', '..', 'resources', 'skills'))
    }
  } catch {
    // electron not available
  }

  // cwd (electron-vite often starts in apps/desktop)
  if (typeof process.cwd === 'function') {
    const cwd = process.cwd()
    candidates.push(join(cwd, 'resources', 'skills'))
    candidates.push(join(cwd, 'apps', 'desktop', 'resources', 'skills'))
  }

  // Walk up from __dirname (bundled: out/main)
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
// ── Import from directory ──

const MAX_IMPORT_FILES = 200

/**
 * Copy skill tree into destDir.
 * - Refuse symlinks (no plant-into-AppData links)
 * - Only regular files + directories
 * - Every dest path jailed under destDir
 */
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
      // ignore other node types
    }
  }
}

export function importSkillDir(
  dataRoot: string,
  sourceDir: string,
): SkillRow {
  // 1. sourceDir must exist and be a directory (not a symlink root)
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

  // 2. SKILL.md must exist as a regular file
  const srcSkillMd = join(sourceDir, 'SKILL.md')
  if (!existsSync(srcSkillMd)) {
    throw new Error('SKILL.md not found in: ' + sourceDir)
  }
  if (lstatSync(srcSkillMd).isSymbolicLink() || !statSync(srcSkillMd).isFile()) {
    throw new Error('SKILL.md must be a regular file')
  }

  // 3. Parse frontmatter; require non-empty description
  const raw = readFileSync(srcSkillMd, 'utf-8')
  const fm = parseFrontmatter(raw)
  if (!fm.description || fm.description.trim().length === 0) {
    throw new Error(
      'SKILL.md is missing a description in its frontmatter — pi requires description',
    )
  }

  // 4. Resolve slug
  let slug: string
  if (fm.name && isSafeSlug(fm.name)) {
    slug = fm.name
  } else {
    const base = basename(sourceDir)
    if (isSafeSlug(base)) {
      slug = base
    } else {
      throw new Error(
        'Cannot determine a valid skill slug. Frontmatter name must be a safe slug ' +
          '(a-z0-9 + hyphens), or the directory name must be one. Got dir: ' +
          base,
      )
    }
  }

  // 5. Check destination — any existing dir/file blocks (no merge)
  const root = skillsRoot(dataRoot)
  mkdirSync(root, { recursive: true })
  const dest = resolveUnder(root, slug)
  if (existsSync(dest)) {
    throw new Error('Skill already exists: ' + slug)
  }

  // 6. Copy tree (no symlinks)
  copySkillTree(sourceDir, dest)

  return {
    skillId: `skill:${slug}`,
    slug,
    name: fm.name || slug,
    description: fm.description,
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

  // Factory default skills (bundled via electron-builder extraResources). Keep in
  // sync with scripts/install-factory-skills.mjs; re-run that script to refresh.
  const slugs = [
    'write-a-skill',
    'docx',
    'pdf',
    'pptx',
    'xlsx',
    'frontend-design',
    'agent-browser',
    'easy-subtitle',
    'qwen3-tts-voice-clone',
    'instant-site',
  ]

  for (const slug of slugs) {
    const destDir = join(root, slug)
    if (existsSync(destDir)) continue // never overwrite

    const srcSkillMd = join(source, slug, 'SKILL.md')
    if (!existsSync(srcSkillMd)) {
      console.warn('[skills] seed: missing', srcSkillMd)
      continue
    }

    copySkillTree(join(source, slug), destDir)
  }
}
