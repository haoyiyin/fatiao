// skillpaths.js — the agent's OWN skill directory + the run-time skillPaths list.
//
// An agent owns a writable skill tree inside the pack data dir:
//
//   data/agents/<agentId>/skills/<slug>/SKILL.md
//   data/agents/<agentId>/disabled.json          ["slug", …] hides without deleting
//
// The GLOBAL fatiao skill set is opt-in per agent (`reuseFatiaoSkills`). Turning
// it off leaves the agent with exactly its own skills — an empty dir means NO
// skills (fail-closed), never a silent fallback to the global set.
//
// `computeRunSkillPaths` is what the channel run passes to the host as
//   host.call('agentRun', { …, skillPaths })
// The host validates every entry is an absolute directory inside dataRoot and
// feeds it to pi's loader instead of the global set.

import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

const SAFE_SLUG = /^[a-z0-9]+(-[a-z0-9]+)*$/

function str(v) {
  return typeof v === 'string' ? v : ''
}

function readJson(file, fallback) {
  try {
    if (!existsSync(file)) return fallback
    const raw = JSON.parse(readFileSync(file, 'utf8'))
    return raw && typeof raw === 'object' ? raw : fallback
  } catch {
    return fallback
  }
}

export function isSafeSkillSlug(slug) {
  return SAFE_SLUG.test(str(slug))
}

export function agentSkillsRoot(dataDir, agentId) {
  const id = str(agentId)
  if (!isSafeSkillSlug(id)) throw new Error(`invalid agent id: ${JSON.stringify(agentId)}`)
  return join(String(dataDir), 'agents', id, 'skills')
}

export function agentSkillDir(dataDir, agentId, slug) {
  if (!isSafeSkillSlug(slug)) throw new Error(`invalid skill slug: ${JSON.stringify(slug)}`)
  // SAFE_SLUG has no separators, so this can never escape the agent tree.
  return join(agentSkillsRoot(dataDir, agentId), str(slug))
}

function disabledFile(dataDir, agentId) {
  return join(String(dataDir), 'agents', str(agentId), 'disabled.json')
}

/** Slugs hidden for one agent (never deleted). */
export function readAgentDisabledSkills(dataDir, agentId) {
  const raw = readJson(disabledFile(dataDir, agentId), [])
  const list = Array.isArray(raw) ? raw : Array.isArray(raw?.disabled) ? raw.disabled : []
  return new Set(list.map((s) => str(s)).filter((s) => SAFE_SLUG.test(s)))
}

function writeAgentDisabledSkills(dataDir, agentId, set) {
  const file = disabledFile(dataDir, agentId)
  mkdirSync(dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.tmp`
  writeFileSync(tmp, JSON.stringify([...set].sort(), null, 2), 'utf8')
  renameSync(tmp, file)
}

export function setAgentSkillHidden(dataDir, agentId, slug, hidden) {
  if (!isSafeSkillSlug(slug)) throw new Error(`invalid skill slug: ${JSON.stringify(slug)}`)
  const set = readAgentDisabledSkills(dataDir, agentId)
  if (hidden) set.add(str(slug))
  else set.delete(str(slug))
  writeAgentDisabledSkills(dataDir, agentId, set)
  return [...set].sort()
}

/** Skill dirs of one agent that actually carry a SKILL.md, sorted by slug. */
export function listAgentSkills(dataDir, agentId) {
  const root = agentSkillsRoot(dataDir, agentId)
  const hidden = readAgentDisabledSkills(dataDir, agentId)
  if (!existsSync(root)) return []
  const out = []
  for (const ent of readdirSync(root, { withFileTypes: true })) {
    if (!ent.isDirectory() || !SAFE_SLUG.test(ent.name)) continue
    const dir = join(root, ent.name)
    out.push({ slug: ent.name, hasSkill: existsSync(join(dir, 'SKILL.md')), hidden: hidden.has(ent.name) })
  }
  out.sort((a, b) => a.slug.localeCompare(b.slug))
  return out
}

/** Escapes a YAML single-quoted scalar (strict YAML: `'` doubles). */
function yamlScalar(value) {
  return `'${String(value ?? '').replace(/'/g, "''")}'`
}

/**
 * Creates (or refreshes) one agent skill. `name` is forced to the slug: pi
 * rejects a skill whose frontmatter name differs from its directory.
 */
export function ensureAgentSkill(dataDir, agentId, { slug, description, body } = {}) {
  const dir = agentSkillDir(dataDir, agentId, slug)
  mkdirSync(dir, { recursive: true })
  const desc = str(description).trim() || `Instructions for the ${slug} skill.`
  const doc = [
    '---',
    `name: ${yamlScalar(slug)}`,
    `description: ${yamlScalar(desc)}`,
    '---',
    '',
    str(body).trim() || `# ${slug}\n\n写这个技能的使用说明：什么时候用、怎么做、有哪些注意事项。`,
    '',
  ].join('\n')
  const file = join(dir, 'SKILL.md')
  const tmp = `${file}.${process.pid}.tmp`
  writeFileSync(tmp, doc, 'utf8')
  renameSync(tmp, file)
  return { slug, dir }
}

/** Deletes one agent skill directory (jailed to the agent's own tree). */
export function removeAgentSkill(dataDir, agentId, slug) {
  const dir = agentSkillDir(dataDir, agentId, slug)
  if (!existsSync(dir)) return false
  rmSync(dir, { recursive: true, force: true })
  const set = readAgentDisabledSkills(dataDir, agentId)
  if (set.delete(str(slug))) writeAgentDisabledSkills(dataDir, agentId, set)
  return true
}

function listSkillDirs(root, disabled) {
  if (!existsSync(root)) return []
  const out = []
  for (const ent of readdirSync(root, { withFileTypes: true })) {
    if (!ent.isDirectory() || !SAFE_SLUG.test(ent.name)) continue
    if (disabled.has(ent.name)) continue
    const dir = join(root, ent.name)
    if (existsSync(join(dir, 'SKILL.md'))) out.push(dir)
  }
  out.sort()
  return out
}

function enabledPluginDirs(dataRoot) {
  const pluginsRoot = join(String(dataRoot), 'agent', 'plugins')
  if (!existsSync(pluginsRoot)) return []
  const disabledRaw = readJson(join(pluginsRoot, 'disabled.json'), {})
  const disabled = new Set(
    Array.isArray(disabledRaw) ? disabledRaw.map((s) => str(s)) : Object.keys(disabledRaw || {}),
  )
  const out = []
  for (const ent of readdirSync(pluginsRoot, { withFileTypes: true })) {
    if (!ent.isDirectory() || !SAFE_SLUG.test(ent.name) || disabled.has(ent.name)) continue
    out.push({ slug: ent.name, dir: join(pluginsRoot, ent.name) })
  }
  return out
}

/**
 * Pack-side mirror of the host's `resolveEnabledSkillPaths(dataRoot)` (parity is
 * asserted by a selfcheck): flat agent/skills/<slug> minus disabled.json, plus
 * the evolution mirror of whichever enabled pack declares `capabilities.selfImprove`.
 */
export function globalEnabledSkillPaths(dataRoot) {
  const root = join(String(dataRoot), 'agent', 'skills')
  const disabledRaw = readJson(join(root, 'disabled.json'), {})
  const disabled = new Set(
    Array.isArray(disabledRaw) ? disabledRaw.map((s) => str(s)) : Object.keys(disabledRaw || {}),
  )
  const paths = listSkillDirs(root, disabled)
  const emitted = new Set(paths.map((p) => p.split(/[\\/]/).pop()))
  for (const { dir } of enabledPluginDirs(dataRoot)) {
    const manifest = readJson(join(dir, 'plugin.json'), null)
    const caps = manifest && typeof manifest === 'object' ? manifest.capabilities : null
    if (!caps || caps.selfImprove !== true) continue
    const evoRoot = join(dir, 'data', 'evolution', 'skills')
    for (const skillDir of listSkillDirs(evoRoot, disabled)) {
      const slug = skillDir.split(/[\\/]/).pop()
      if (emitted.has(slug)) continue
      emitted.add(slug)
      paths.push(skillDir)
    }
  }
  return paths
}

/**
 * The skillPaths list for one run of one agent:
 *   agent's own skills (minus its disabled.json)
 *   + the global set only when `reuseFatiaoSkills` is on
 * Absolute paths; the host re-validates they live inside dataRoot.
 */
export function computeRunSkillPaths({ dataRoot, dataDir, agent }) {
  const agentId = str(agent?.id)
  const paths = agentId ? listSkillDirs(agentSkillsRoot(dataDir, agentId), readAgentDisabledSkills(dataDir, agentId)) : []
  if (agent?.reuseFatiaoSkills === true) {
    for (const p of globalEnabledSkillPaths(dataRoot)) {
      if (!paths.includes(p)) paths.push(p)
    }
  }
  return paths
}
