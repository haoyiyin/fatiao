import { join, resolve, relative, isAbsolute } from 'path'
import { existsSync, readdirSync, readFileSync, rmSync } from 'fs'

// ── Types ──

export type SkillRow = {
  skillId: string // global:<slug> | project:<project>:<slug>
  slug: string
  scope: 'global' | 'project'
  projectName?: string
  name: string
  description?: string
}

// ── Path jail (same pattern as session/store assertPathInside) ──

function piRoot(dataRoot: string): string {
  return resolve(join(dataRoot, 'pi'))
}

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

/** Project folder names under projects-memory — no path seps / control / trailing junk. */
function isSafeProjectName(s: string): boolean {
  if (!s || s.length > 128) return false
  if (s === '.' || s === '..') return false
  if (/[/\\:\0]/.test(s)) return false
  if (/[\u0000-\u001f]/.test(s)) return false
  if (/[. ]$/.test(s)) return false
  return true
}

function isSafeSlug(s: string): boolean {
  return /^[a-z0-9]+(-[a-z0-9]+)*$/.test(s)
}

// ── YAML frontmatter parser (lines between --- markers) ──

function parseFrontmatter(content: string): { name?: string; description?: string } {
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

export function listSkills(dataRoot: string): SkillRow[] {
  const root = piRoot(dataRoot)
  if (!existsSync(root)) return []

  const rows: SkillRow[] = []

  // Global skills: pi-hermes-memory/skills/<slug>/SKILL.md
  let globalDir: string
  try {
    globalDir = resolveUnder(root, 'pi-hermes-memory', 'skills')
  } catch {
    return rows
  }
  if (existsSync(globalDir)) {
    for (const slug of readdirSync(globalDir, { withFileTypes: true })) {
      if (!slug.isDirectory() || !isSafeSlug(slug.name)) continue
      let skillDir: string
      try {
        skillDir = resolveUnder(root, 'pi-hermes-memory', 'skills', slug.name)
      } catch {
        continue
      }
      const skillMd = join(skillDir, 'SKILL.md')
      if (!existsSync(skillMd)) continue
      const raw = readFileSync(skillMd, 'utf-8')
      const fm = parseFrontmatter(raw)
      rows.push({
        skillId: `global:${slug.name}`,
        slug: slug.name,
        scope: 'global',
        name: fm.name || slug.name,
        description: fm.description,
      })
    }
  }

  // Project skills: projects-memory/<project>/skills/<slug>/SKILL.md
  let projectsDir: string
  try {
    projectsDir = resolveUnder(root, 'projects-memory')
  } catch {
    return rows
  }
  if (existsSync(projectsDir)) {
    for (const project of readdirSync(projectsDir, { withFileTypes: true })) {
      if (!project.isDirectory() || !isSafeProjectName(project.name)) continue
      let skillsDir: string
      try {
        skillsDir = resolveUnder(root, 'projects-memory', project.name, 'skills')
      } catch {
        continue
      }
      if (!existsSync(skillsDir)) continue
      for (const slug of readdirSync(skillsDir, { withFileTypes: true })) {
        if (!slug.isDirectory() || !isSafeSlug(slug.name)) continue
        let skillDir: string
        try {
          skillDir = resolveUnder(root, 'projects-memory', project.name, 'skills', slug.name)
        } catch {
          continue
        }
        const skillMd = join(skillDir, 'SKILL.md')
        if (!existsSync(skillMd)) continue
        const raw = readFileSync(skillMd, 'utf-8')
        const fm = parseFrontmatter(raw)
        rows.push({
          skillId: `project:${project.name}:${slug.name}`,
          slug: slug.name,
          scope: 'project',
          projectName: project.name,
          name: fm.name || slug.name,
          description: fm.description,
        })
      }
    }
  }

  return rows
}

// ── Remove ──

export function removeSkill(
  dataRoot: string,
  skillId: string,
): { removed: boolean; message?: string } {
  const root = piRoot(dataRoot)

  const globalMatch = /^global:([a-z0-9]+(?:-[a-z0-9]+)*)$/.exec(skillId)
  const projectMatch = /^project:([^:\\/]+?):([a-z0-9]+(?:-[a-z0-9]+)*)$/.exec(skillId)

  let dirPath: string

  try {
    if (globalMatch) {
      const slug = globalMatch[1]
      if (!isSafeSlug(slug)) return { removed: false, message: 'Invalid skill id' }
      dirPath = resolveUnder(root, 'pi-hermes-memory', 'skills', slug)
    } else if (projectMatch) {
      const projectName = projectMatch[1]
      const slug = projectMatch[2]
      if (!isSafeProjectName(projectName) || !isSafeSlug(slug)) {
        return { removed: false, message: 'Invalid skill id' }
      }
      dirPath = resolveUnder(root, 'projects-memory', projectName, 'skills', slug)
    } else {
      return { removed: false, message: 'Invalid skill id' }
    }
  } catch {
    return { removed: false, message: 'Invalid skill id' }
  }

  const skillMd = join(dirPath, 'SKILL.md')
  if (!existsSync(skillMd) && !existsSync(dirPath)) {
    return { removed: false, message: 'Skill not found' }
  }
  if (!existsSync(skillMd)) {
    return { removed: false, message: 'Skill not found' }
  }

  rmSync(dirPath, { recursive: true, force: true })
  return { removed: true }
}
