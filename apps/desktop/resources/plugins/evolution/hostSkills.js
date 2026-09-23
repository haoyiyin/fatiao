// hostSkills — the slice of the host's skills store the harness needs:
// slug validation, frontmatter parsing, and skill removal (flat dir + legacy
// category fallback + disabled.json cleanup + uninstalled.json tombstone).
//
// Ported from src/main/skillsStore.ts (isSafeSlug / parseFrontmatter /
// findSkillDirBySlug / removeSkill). The tombstone write is load-bearing:
// without it a removed skill is re-seeded by the next boot.
//
// Node-safe: node:fs + node:path only.

import { existsSync, readFileSync, writeFileSync, mkdirSync, rmSync } from 'node:fs'
import { join, resolve } from 'node:path'

// Legacy category names — kept only for lookup fallback of old installs.
const LEGACY_CATEGORIES = ['default', 'custom', 'work', 'creative', 'research']

export function isSafeSlug(s) {
  return /^[a-z0-9]+(-[a-z0-9]+)*$/.test(s)
}

export function skillsRoot(dataRoot) {
  return resolve(join(dataRoot, 'agent', 'skills'))
}

export function parseFrontmatter(content) {
  const lines = content.split('\n')
  if (lines[0]?.trim() !== '---') return {}
  let end = 1
  while (end < lines.length && lines[end].trim() !== '---') end++
  if (end >= lines.length) return {}

  let name
  let description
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

function disabledPath(dataRoot) {
  return join(skillsRoot(dataRoot), 'disabled.json')
}

function uninstalledPath(dataRoot) {
  return join(skillsRoot(dataRoot), 'uninstalled.json')
}

function readSlugSet(path) {
  if (!existsSync(path)) return new Set()
  try {
    const raw = JSON.parse(readFileSync(path, 'utf-8'))
    if (!Array.isArray(raw)) return new Set()
    return new Set(raw.filter((x) => typeof x === 'string' && isSafeSlug(x)))
  } catch {
    return new Set()
  }
}

function writeSlugSet(path, set) {
  mkdirSync(join(path, '..'), { recursive: true })
  writeFileSync(path, JSON.stringify([...set].sort(), null, 2), 'utf-8')
}

function findSkillDirBySlug(dataRoot, slug) {
  if (!isSafeSlug(slug)) return null
  const root = skillsRoot(dataRoot)
  if (!existsSync(root)) return null

  const flat = join(root, slug)
  if (existsSync(join(flat, 'SKILL.md'))) return { path: flat }
  // fallback: legacy nested location (migration handles the move elsewhere)
  for (const cat of LEGACY_CATEGORIES) {
    const p = join(root, cat, slug)
    if (existsSync(join(p, 'SKILL.md'))) return { path: p }
  }
  return null
}

/**
 * Host-parity skill removal:
 *   - resolves `skill:<slug>` / bare slug, flat then legacy-category path
 *   - rm -rf the skill dir
 *   - drops the slug from disabled.json when present
 *   - tombstones the slug in uninstalled.json (removed skills never re-seed)
 */
export function removeSkill(dataRoot, skillId) {
  let slug
  const prefixed = /^skill:([a-z0-9]+(?:-[a-z0-9]+)*)$/.exec(skillId)
  if (prefixed) slug = prefixed[1]
  else if (isSafeSlug(skillId)) slug = skillId
  else return { removed: false, message: 'Invalid skill id' }

  const found = findSkillDirBySlug(dataRoot, slug)
  if (!found) return { removed: false, message: 'Skill not found' }

  rmSync(found.path, { recursive: true, force: true })
  // also clean disabled entry if present
  const disabled = readSlugSet(disabledPath(dataRoot))
  if (disabled.delete(slug)) writeSlugSet(disabledPath(dataRoot), disabled)
  // tombstone: removed skills must never be re-seeded
  const uninstalled = readSlugSet(uninstalledPath(dataRoot))
  uninstalled.add(slug)
  writeSlugSet(uninstalledPath(dataRoot), uninstalled)
  return { removed: true }
}
