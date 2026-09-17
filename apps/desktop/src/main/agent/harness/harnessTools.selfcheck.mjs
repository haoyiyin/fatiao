#!/usr/bin/env node
/**
 * harnessTools selfcheck — run:
 *   node apps/desktop/src/main/agent/harness/harnessTools.selfcheck.mjs
 * (imports sibling .ts via Node typeless ESM; harnessOps gets injected deps)
 */
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { registerHooks } from 'node:module'
import { pathToFileURL } from 'node:url'

// skillsStore.ts imports './pluginHost/capabilityRegistry' extensionless; without
// a resolve hook that sibling .ts import fails with ERR_MODULE_NOT_FOUND. Register
// the scoped extensionless→.ts hook (same pattern as tokenSelfTest.selfcheck.mjs)
// before loading the real modules.
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === '@fatiao/shared') {
      return nextResolve(
        pathToFileURL(join(process.cwd(), 'packages/shared/src/index.ts')).href,
        context,
      )
    }
    if (
      (specifier.startsWith('./') || specifier.startsWith('../')) &&
      !/\.(ts|mjs|cjs|js|json)$/.test(specifier) &&
      (context.parentURL?.includes('/apps/desktop/') ||
        context.parentURL?.includes('/packages/shared/'))
    ) {
      return nextResolve(specifier + '.ts', context)
    }
    return nextResolve(specifier, context)
  },
})

// .ts module imports must be dynamic so the resolve hook above is already active
// when they load (static imports would resolve before registerHooks runs).
const { loadHarnessState, saveHarnessState, _syncFromDisk } = await import('./harnessStore.ts')
const { isFactorySlug, isSafeSlug, parseFrontmatter, removeSkill, skillsRoot, listSkills } = await import('../../skillsStore.ts')
const {
  writeEvolutionSkill,
  writeEvolutionSubagent,
  removeEvolutionEntry,
  evolutionSkillsRoot,
  evolutionSubagentsRoot,
} = await import('./evolutionStore.ts')
const {
  listHarnessOps,
  getHarnessOp,
  upsertHarnessOp,
  removeHarnessOp,
  authorSkillOp,
} = await import('./harnessOps.ts')

function assert(cond, label) {
  if (!cond) throw new Error(`assertion failed: ${label}`)
  console.log('PASS:', label)
}

function makeDeps(dataRoot) {
  return {
    dataRoot,
    loadState: () => loadHarnessState(dataRoot),
    syncFromDisk: (cache) => _syncFromDisk(dataRoot, cache),
    saveState: (state) => saveHarnessState(dataRoot, state),
    isFactorySlug,
    isSafeSlug,
    parseFrontmatter,
    removeSkill,
    skillsRoot,
    evolution: {
      writeSkill: (slug, content) => writeEvolutionSkill(dataRoot, slug, content),
      writeSubagent: (id, title, content) => writeEvolutionSubagent(dataRoot, id, title, content),
      removeSkill: (id) => removeEvolutionEntry(dataRoot, 'skill', id),
      removeSubagent: (id) => removeEvolutionEntry(dataRoot, 'subagent', id),
    },
  }
}

async function run(dataRoot) {
  const deps = makeDeps(dataRoot)

  // 1. prompt CRUD round-trip
  await upsertHarnessOp(deps, { kind: 'prompt', title: 'My Prompt', content: 'hello world' })
  const list1 = await listHarnessOps(deps, 'prompt')
  assert(list1.entries.length === 1, 'upsert prompt → list shows 1')
  assert(list1.entries[0].content === 'hello world', 'list entry content')
  const got = await getHarnessOp(deps, 'prompt', 'my-prompt')
  assert(got !== null && got.content === 'hello world', 'get returns content')
  await removeHarnessOp(deps, 'prompt', 'my-prompt')
  const list2 = await listHarnessOps(deps, 'prompt')
  assert(list2.entries.length === 0, 'remove → list empty')

  // 2. skill materialization (+ evolution mirror)
  const slug = 'hello-skill'
  const content = `---\nname: ${slug}\ndescription: says hello\n---\n\n# Hello`
  await upsertHarnessOp(deps, { kind: 'skill', title: slug, content, id: slug })
  const skillPath = join(skillsRoot(dataRoot), slug, 'SKILL.md')
  assert(existsSync(skillPath), 'skill SKILL.md materialized')
  const evoSkillPath = join(evolutionSkillsRoot(dataRoot), slug, 'SKILL.md')
  assert(existsSync(evoSkillPath), 'evolution skills mirror materialized')
  const skills = listSkills(dataRoot)
  assert(skills.some((s) => s.slug === slug), 'listSkills sees custom skill')

  // 3. factory slug is NOT privileged anymore (skillsStore.isFactorySlug === false)
  let threw = false
  try {
    await upsertHarnessOp(deps, {
      kind: 'skill',
      title: 'caveman',
      content: '---\nname: caveman\ndescription: x\n---\n',
      id: 'caveman',
    })
  } catch {
    threw = true
  }
  assert(!threw, 'factory slug upsert allowed (no skill privileged)')
  await removeHarnessOp(deps, 'skill', 'caveman')

  // 4. malformed frontmatter rejected
  threw = false
  try {
    await upsertHarnessOp(deps, { kind: 'skill', title: 'bad-skill', content: 'no frontmatter', id: 'bad-skill' })
  } catch {
    threw = true
  }
  assert(threw, 'malformed frontmatter throws')

  // 5. skill.author sugar + remove
  const authored = 'authored-skill'
  await authorSkillOp(deps, { slug: authored, description: 'authored', body: '# Authored' })
  const authoredPath = join(skillsRoot(dataRoot), authored, 'SKILL.md')
  assert(existsSync(authoredPath), 'skill.author materializes SKILL.md')
  assert(
    existsSync(join(evolutionSkillsRoot(dataRoot), authored, 'SKILL.md')),
    'skill.author materializes evolution mirror',
  )

  await removeHarnessOp(deps, 'skill', slug)
  assert(!existsSync(skillPath), 'remove skill → dir gone')
  assert(!existsSync(evoSkillPath), 'remove skill → evolution mirror gone')

  // 5a. subagent upsert/remove mirrors agent/evolution/subagents/<id>/AGENT.md
  await upsertHarnessOp(deps, {
    kind: 'subagent',
    title: 'Code Reviewer',
    content: 'Review diffs for correctness.',
    id: 'code-reviewer',
  })
  const subDir = join(evolutionSubagentsRoot(dataRoot), 'code-reviewer')
  const agMd = readFileSync(join(subDir, 'AGENT.md'), 'utf8')
  assert(existsSync(join(subDir, 'AGENT.md')), 'subagent AGENT.md materialized')
  // The materializer re-emits a canonical block (single-quoted scalars) so pi's strict YAML parse can
  // never drop the doc; assert the parsed value, not the quoting style.
  assert(/^name: '?code-reviewer'?$/m.test(agMd), 'AGENT.md frontmatter name = id')
  assert(agMd.includes('## Instructions'), 'AGENT.md has Instructions body')
  await removeHarnessOp(deps, 'subagent', 'code-reviewer')
  assert(!existsSync(subDir), 'remove subagent → evolution dir gone')

  // 5b. path escape guard in evolutionStore
  threw = false
  try {
    await writeEvolutionSkill(dataRoot, '../evil', 'x')
  } catch {
    threw = true
  }
  assert(threw, 'evolution skill write rejects path escape')

  // 5b. base_system_prompt upsert rejected
  threw = false
  try {
    await upsertHarnessOp(deps, {
      kind: 'prompt',
      id: 'base_system_prompt',
      title: 'base',
      content: 'x',
    })
  } catch {
    threw = true
  }
  assert(threw, 'prompt base_system_prompt upsert throws')

  // 6. corrupt state → empty list, no throw
  writeFileSync(join(dataRoot, 'agent', 'harness', 'harness_state.json'), '{oops')
  const corrupt = await listHarnessOps(deps)
  assert(corrupt.entries.length === 0, 'corrupt harness_state.json → empty list, no throw')
}

const tmp = mkdtempSync(join(tmpdir(), 'fatiao-harness-tools-selfcheck-'))
try {
  await run(tmp)
  console.log('OK harnessTools.selfcheck')
} catch (err) {
  console.error('FAIL:', err instanceof Error ? err.message : String(err))
  process.exit(1)
} finally {
  rmSync(tmp, { recursive: true, force: true })
}
