// harnessOps — pack-owned port of src/main/agent/harness/harnessOps.ts.
// Pure, node-safe harness CRUD core. Deps injected (store/skill/memory/evolution).
//
// memory = 4th kind: routed to the memory store (via the injected MemoryOps
// executor), never materialized under data/evolution nor counted in evolution
// stats (harness:stats counts only prompt/skill/subagent).

import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

function slugify(s) {
  return s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .replace(/-{2,}/g, '-')
}

/** Optimistic-concurrency write: sync, mutate, save; surface STATE_CHANGED. */
async function mutateState(deps, fn) {
  const cache = await deps.syncFromDisk(null)
  const next = structuredClone(cache.state)
  fn(next)
  const res = await deps.saveState(next)
  if (!res.ok) throw new Error('STATE_CHANGED: harness state changed on disk; retry')
}

function nowIso() {
  return new Date().toISOString()
}

const MEMORY_TARGETS = ['user', 'memory', 'failure']
const MEMORY_ENTRY_DELIMITER = '\n§\n'

function requireMemoryOps(deps) {
  if (!deps.memoryOps) throw new Error('E_NOT_WIRED: memory executor not wired')
  return deps.memoryOps
}

function countMemoryEntries(raw) {
  if (!raw || !raw.trim()) return 0
  return raw
    .split(MEMORY_ENTRY_DELIMITER)
    .map((e) => e.trim())
    .filter(Boolean).length
}

async function upsertEntry(deps, args) {
  const kind = args.kind
  if (kind === 'memory') {
    const exec = requireMemoryOps(deps)
    if (!args.target) throw new Error('target is required for memory upsert')
    if (!MEMORY_TARGETS.includes(args.target)) {
      throw new Error(`invalid memory target: ${args.target}`)
    }
    const res = await exec.execute([{ action: 'add', target: args.target, content: args.content }])
    if (!res.ok) throw new Error(res.errors.join('; '))
    const now = nowIso()
    return {
      id: args.target,
      kind: 'memory',
      title: args.target,
      content: args.content,
      path: args.target,
      scope: 'global',
      source: 'user',
      created_at: now,
      updated_at: now,
      version: 1,
    }
  }

  const id = (args.id ?? slugify(args.title)) || undefined
  if (!id) throw new Error('id is required (title slugifies to empty)')
  if (kind === 'prompt' && id === 'base_system_prompt') {
    throw new Error('BASE_SYSTEM_PROMPT_IMMUTABLE: base system prompt is immutable')
  }
  if (kind === 'subagent') {
    // Evolution mirror: data/evolution/subagents/<id>/AGENT.md before state
    // commit so a retry-after-STATE_CHANGED only rewrites the file.
    try {
      await deps.evolution?.writeSubagent(id, args.title, args.content)
    } catch (err) {
      console.warn('[harnessOps] evolution subagent mirror failed:', err.message)
    }
  }

  const now = nowIso()
  let entry

  await mutateState(deps, (state) => {
    const existing = state.entries[kind][id]
    entry = {
      id,
      kind,
      title: args.title,
      content: args.content,
      path:
        kind === 'skill'
          ? id
          : kind === 'prompt'
            ? 'behavior'
            : args.title,
      scope: 'global',
      source: 'user',
      created_at: existing?.created_at ?? now,
      updated_at: now,
      version: (existing?.version ?? 0) + 1,
    }
    state.entries[kind][id] = entry
  })

  return entry
}

async function upsertSkill(deps, args) {
  const slug = (args.id ?? slugify(args.title)) || undefined
  if (!slug || !deps.isSafeSlug(slug)) throw new Error(`invalid skill slug: ${slug}`)
  void deps.isFactorySlug
  // All skills share the same identity; no factory-skill reservation.

  const fm = deps.parseFrontmatter(args.content)
  if (fm.name !== slug) {
    throw new Error(`skill frontmatter name (${fm.name ?? 'missing'}) must equal slug (${slug})`)
  }
  if (!fm.description || !fm.description.trim()) {
    throw new Error('skill frontmatter requires a non-empty description')
  }

  // Materialize dir before state so a retry-after-STATE_CHANGED only rewrites the file.
  const dir = join(deps.skillsRoot(deps.dataRoot), slug)
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'SKILL.md'), args.content, 'utf8')
  // Evolution mirror: data/evolution/skills/<slug>/SKILL.md (same pre-commit order).
  try {
    await deps.evolution?.writeSkill(slug, args.content)
  } catch (err) {
    console.warn('[harnessOps] evolution skill mirror failed:', err.message)
  }

  return upsertEntry(deps, { kind: 'skill', title: slug, content: args.content, id: slug })
}

export async function listHarnessOps(deps, kind) {
  const state = await deps.loadState()
  const refinements = state.refinements.slice(-5)

  if (kind === 'memory') {
    const exec = requireMemoryOps(deps)
    const counts = {}
    for (const t of MEMORY_TARGETS) {
      counts[t] = countMemoryEntries(await exec.readTarget(t))
    }
    return {
      entries: [],
      refinements,
      memory: {
        targets: [...MEMORY_TARGETS],
        note: `user:${counts.user} memory:${counts.memory} failure:${counts.failure}`,
      },
    }
  }

  if (kind) {
    return { entries: Object.values(state.entries[kind]), refinements }
  }

  return {
    entries: [
      ...Object.values(state.entries.prompt),
      ...Object.values(state.entries.skill),
      ...Object.values(state.entries.subagent),
    ],
    refinements,
  }
}

export async function getHarnessOp(deps, kind, id) {
  if (kind === 'memory') {
    const exec = requireMemoryOps(deps)
    if (!MEMORY_TARGETS.includes(id)) return null
    const content = await exec.readTarget(id)
    return {
      id,
      kind: 'memory',
      title: id,
      content,
      path: id,
      scope: 'global',
      source: 'user',
      created_at: nowIso(),
      updated_at: nowIso(),
      version: 1,
    }
  }
  const state = await deps.loadState()
  return state.entries[kind][id] ?? null
}

export async function upsertHarnessOp(deps, args) {
  if (args.kind === 'skill') return upsertSkill(deps, args)
  return upsertEntry(deps, args)
}

export async function removeHarnessOp(deps, kind, id, target) {
  const k = kind
  if (k === 'memory') {
    const exec = requireMemoryOps(deps)
    if (!target) throw new Error('target is required for memory remove')
    if (!MEMORY_TARGETS.includes(target)) {
      throw new Error(`invalid memory target: ${target}`)
    }
    const res = await exec.execute([{ action: 'remove', target, old_text: id }])
    if (!res.ok) throw new Error(res.errors.join('; '))
    return
  }

  if (k === 'skill') {
    if (deps.isFactorySlug(id)) throw new Error(`cannot remove factory skill: ${id}`)
    // Remove evolution mirror first: an orphan mirror could resurrect the
    // skill via resolveEnabledSkillPaths after the state entry is gone.
    try {
      await deps.evolution?.removeSkill(id)
    } catch (err) {
      console.warn('[harnessOps] evolution skill mirror remove failed:', err.message)
    }
    const res = deps.removeSkill(deps.dataRoot, id)
    if (!res.removed) throw new Error(res.message ?? 'skill remove failed')
  } else if (k === 'subagent') {
    try {
      await deps.evolution?.removeSubagent(id)
    } catch (err) {
      console.warn('[harnessOps] evolution subagent mirror remove failed:', err.message)
    }
  }

  await mutateState(deps, (state) => {
    delete state.entries[k][id]
  })
}

/** skill.author sugar: build frontmatter, reuse skill upsert path. */
export async function authorSkillOp(deps, args) {
  const content = `---\nname: ${args.slug}\ndescription: ${args.description}\n---\n\n${args.body}`
  return upsertSkill(deps, {
    kind: 'skill',
    title: args.slug,
    content,
    id: args.slug,
  })
}
