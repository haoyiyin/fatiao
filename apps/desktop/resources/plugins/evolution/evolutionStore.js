// evolutionStore — pack-owned port of src/main/agent/harness/evolutionStore.ts.
//
// Difference from the host copy: the mirror lives under THIS pack's data dir
// (<dataRoot>/agent/plugins/evolution/data/evolution) instead of
// <dataRoot>/agent/evolution. Relative layout is preserved:
//
//   data/evolution/skills/<slug>/SKILL.md      (host still reads these for skill loading)
//   data/evolution/subagents/<name>/AGENT.md   (prompt appendix, now rendered by the pack)
//
// Node-safe: node:fs/promises + node:path only. No host imports.

import { mkdir, writeFile, rm, readdir, readFile } from 'node:fs/promises'
import { join, resolve, relative, isAbsolute } from 'node:path'

export function evolutionRoot(dataDir) {
  return join(dataDir, 'evolution')
}

export function evolutionSkillsRoot(dataDir) {
  return join(evolutionRoot(dataDir), 'skills')
}

export function evolutionSubagentsRoot(dataDir) {
  return join(evolutionRoot(dataDir), 'subagents')
}

// Path jail — same logic as the host skillsStore.assertInside.
function assertInside(absPath, root) {
  const abs = resolve(absPath)
  const rootAbs = resolve(root)
  if (abs === rootAbs) return abs
  const rel = relative(rootAbs, abs)
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) {
    throw new Error('Path escape')
  }
  return abs
}

// same shape as skillsStore.isSafeSlug
export const SAFE_SLUG_RE = /^[a-z0-9]+(-[a-z0-9]+)*$/

/**
 * Subagent ids are free-form in harness state; the dir name is a deterministic
 * filesystem-safe slug (exact id when already safe). Collision between two ids
 * that slugify alike is acceptable — state stays the source of truth.
 */
export function subagentDirName(id) {
  const slug = id
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .replace(/-{2,}/g, '-')
  if (!slug) throw new Error(`invalid subagent id: ${id}`)
  return slug
}

/**
 * Skill ids are free-form in harness state too (refine proposals may emit
 * `skill.handle_subagent_channel_failure`, `Skill_Foo`, …); the host skills
 * loader only accepts ^[a-z0-9]+(-[a-z0-9]+)*$, so the mirror directory must be
 * derived with the SAME normalization as subagentDirName (exact id when already
 * safe) instead of failing the write. Collisions between ids that slugify alike
 * are acceptable — harness state stays the source of truth.
 */
export function skillDirName(id) {
  const slug = String(id)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .replace(/-{2,}/g, '-')
  if (!slug) throw new Error(`invalid skill id: ${id}`)
  return slug
}

function skillDir(root, slug) {
  if (!SAFE_SLUG_RE.test(slug)) throw new Error(`invalid skill slug: ${slug}`)
  return assertInside(join(root, slug), root)
}

function subagentDir(root, id) {
  return assertInside(join(root, subagentDirName(id)), root)
}

/**
 * Single-quoted YAML scalar. pi parses frontmatter with the strict `yaml` package, where a plain
 * scalar breaks on `: ` and `#` and a double-quoted one breaks on an inner `"` - quoting once here is
 * what keeps a model-authored description from silently invalidating the whole file.
 */
function yamlScalar(value) {
  const one = value.replace(/\s+/g, ' ').trim()
  return `'${one.replace(/'/g, "''")}'`
}

const FM_LINE_RE = /^[ \t]*([A-Za-z][A-Za-z0-9_-]*)[ \t]*:[ \t]*(.*)$/

/**
 * Tolerant frontmatter split for MODEL-AUTHORED docs.
 *
 * Deliberately loose where the input is: ` description:` indented by one space (which YAML reads as a
 * nested mapping) and unquoted values containing `: ` both occur in real harness entries, and the strict
 * parser that consumes the result would reject both.
 */
export function splitDocFrontmatter(content) {
  const text = content.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n')
  const lines = text.split('\n')
  if (lines[0]?.trim() !== '---') return { keys: new Map(), body: text.trim() }
  let end = 1
  while (end < lines.length && lines[end].trim() !== '---') end++
  const keys = new Map()
  if (end < lines.length) {
    for (const line of lines.slice(1, end)) {
      const m = FM_LINE_RE.exec(line)
      if (m) keys.set(m[1], m[2].trim().replace(/^["']|[\"']$/g, '').trim())
    }
  }
  const body = (end < lines.length ? lines.slice(end + 1).join('\n') : '').trim()
  return { keys, body }
}

/** Description for a doc that has none: its first heading, else its first real line, else the slug. */
function synthesizeDescription(body, slug) {
  const heading = /^#{1,6}[ \t]*(.+)$/m.exec(body)?.[1]?.trim()
  const firstLine = body
    .split('\n')
    .map((l) => l.replace(/^[#>\-*\s]+/, '').trim())
    .find((l) => l.length > 0)
  const text = heading || firstLine || slug
  return text.length > 200 ? `${text.slice(0, 197)}…` : text
}

/**
 * Canonical SKILL.md for an evolved skill.
 *
 * Why not write the model's text verbatim: pi DROPS a skill silently when the frontmatter fails its
 * strict YAML parse or the description is missing/empty (core/skills.js returns `{ skill: null }` with
 * a diagnostic nobody consumes). Normalizing on write keeps the skill visible no matter how the model
 * formatted its doc.
 */
export function buildEvolutionSkillDoc(slug, content) {
  const { keys, body } = splitDocFrontmatter(content)
  const name = keys.get('name') ?? ''
  const safeName = SAFE_SLUG_RE.test(name) ? name : slug
  const description = keys.get('description')?.trim() || synthesizeDescription(body, safeName)
  const extra = [...keys.entries()]
    .filter(([k]) => k !== 'name' && k !== 'description')
    .map(([k, v]) => `${k}: ${v ? yamlScalar(v) : "''"}`)
  return [
    '---',
    `name: ${yamlScalar(safeName)}`,
    `description: ${yamlScalar(description)}`,
    ...extra,
    '---',
    '',
    body || `## ${safeName}`,
    '',
  ].join('\n')
}

/**
 * AGENT.md doc for a harness subagent entry.
 * Format: frontmatter (name/description/when/model/maxTurns) + body instructions.
 * Content already carrying frontmatter keeps its keys (re-emitted safely) and its body.
 */
export function buildSubagentDoc(id, title, content) {
  const hasFm = content.trimStart().startsWith('---')
  const { keys, body } = hasFm
    ? splitDocFrontmatter(content)
    : { keys: new Map(), body: content.trim() }
  const desc = keys.get('description')?.trim() || title.trim() || id
  const known = new Set(['name', 'description', 'when', 'model', 'maxTurns'])
  const extra = [...keys.entries()]
    .filter(([k]) => !known.has(k))
    .map(([k, v]) => `${k}: ${v ? yamlScalar(v) : "''"}`)
  return [
    '---',
    `name: ${yamlScalar(keys.get('name') ?? id)}`,
    `description: ${yamlScalar(desc)}`,
    `when: ${yamlScalar(keys.get('when') ?? desc)}`,
    `model: ${yamlScalar(keys.get('model') ?? 'inherit')}`,
    `maxTurns: ${yamlScalar(keys.get('maxTurns') ?? '12')}`,
    ...extra,
    '---',
    '',
    hasFm ? body : `## Instructions\n\n${body}`,
    '',
  ].join('\n')
}

export async function writeEvolutionSkill(dataDir, slug, content) {
  // The id is a harness-state key (free-form); the DIRECTORY (and the frontmatter
  // name pi validates) must be a safe slug. Derive it with the host rule.
  const dirSlug = skillDirName(slug)
  const dir = skillDir(evolutionSkillsRoot(dataDir), dirSlug)
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'SKILL.md'), buildEvolutionSkillDoc(dirSlug, content), 'utf8')
}

export async function writeEvolutionSubagent(dataDir, id, title, content) {
  const dir = subagentDir(evolutionSubagentsRoot(dataDir), id)
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'AGENT.md'), buildSubagentDoc(id, title, content), 'utf8')
}

/**
 * Deletes the whole evolution materialization mirror (skills + subagents).
 * Called when the evolution plugin is removed so its on-disk products don't
 * outlive the panel. harness_state.json (SoR) is NOT under this dir, so it is
 * untouched. Idempotent (rm force).
 */
export async function clearEvolutionMaterialization(dataDir) {
  await rm(evolutionRoot(dataDir), { recursive: true, force: true })
}

/** Idempotent: missing dirs are a no-op (rm force). */
export async function removeEvolutionEntry(dataDir, kind, id) {
  const root = kind === 'skill' ? evolutionSkillsRoot(dataDir) : evolutionSubagentsRoot(dataDir)
  const dir = kind === 'skill' ? skillDir(root, skillDirName(id)) : subagentDir(root, id)
  await rm(dir, { recursive: true, force: true })
}

// ── listing (UI consumption parity with the host store) ──

// single-line keys only, same shape as skillsStore.parseFrontmatter
function parseFrontmatter(content) {
  const lines = content.split('\n')
  if (lines[0]?.trim() !== '---') return {}
  let end = 1
  while (end < lines.length && lines[end].trim() !== '---') end++
  if (end >= lines.length) return {}
  const out = {}
  for (let i = 1; i < end; i++) {
    const m = lines[i].match(/^([A-Za-z][A-Za-z0-9_-]*):\s*(.+)$/)
    if (m) out[m[1]] = m[2].trim().replace(/^["']|["']$/g, '')
  }
  return out
}

async function listDirs(root) {
  try {
    const ents = await readdir(root, { withFileTypes: true })
    return ents
      .filter((e) => e.isDirectory())
      .map((e) => e.name)
      .sort()
  } catch {
    return []
  }
}

export async function listEvolutionSkills(dataDir) {
  const root = evolutionSkillsRoot(dataDir)
  const rows = []
  for (const dirName of await listDirs(root)) {
    let content
    try {
      content = await readFile(join(root, dirName, 'SKILL.md'), 'utf8')
    } catch {
      continue
    }
    const fm = parseFrontmatter(content)
    rows.push({
      slug: dirName,
      name: fm.name ?? dirName,
      description: fm.description,
      path: join(root, dirName),
    })
  }
  return rows
}

export async function listEvolutionSubagents(dataDir) {
  const root = evolutionSubagentsRoot(dataDir)
  const rows = []
  for (const dirName of await listDirs(root)) {
    let content
    try {
      content = await readFile(join(root, dirName, 'AGENT.md'), 'utf8')
    } catch {
      continue
    }
    const fm = parseFrontmatter(content)
    rows.push({
      id: fm.name ?? dirName,
      name: fm.name ?? dirName,
      description: fm.description,
      when: fm.when,
      model: fm.model,
      maxTurns: fm.maxTurns,
      path: join(root, dirName),
    })
  }
  return rows
}
