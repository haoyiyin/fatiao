#!/usr/bin/env node
/**
 * harnessTools selfcheck — run:
 *   node apps/desktop/src/main/agent/harness/harnessTools.selfcheck.mjs
 * (imports sibling .ts via Node typeless ESM; harnessOps gets injected deps)
 */
import { mkdtempSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { loadHarnessState, saveHarnessState, _syncFromDisk } from './harnessStore.ts'
import { isFactorySlug, isSafeSlug, parseFrontmatter, removeSkill, skillsRoot, listSkills } from '../../skillsStore.ts'
import {
  listHarnessOps,
  getHarnessOp,
  upsertHarnessOp,
  removeHarnessOp,
  authorSkillOp,
} from './harnessOps.ts'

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

  // 2. skill materialization
  const slug = 'hello-skill'
  const content = `---\nname: ${slug}\ndescription: says hello\n---\n\n# Hello`
  await upsertHarnessOp(deps, { kind: 'skill', title: slug, content, id: slug })
  const skillPath = join(skillsRoot(dataRoot), 'custom', slug, 'SKILL.md')
  assert(existsSync(skillPath), 'skill SKILL.md materialized')
  const skills = listSkills(dataRoot)
  assert(skills.some((s) => s.slug === slug), 'listSkills sees custom skill')

  // 3. factory slug rejected
  let threw = false
  try {
    await upsertHarnessOp(deps, {
      kind: 'skill',
      title: 'write-a-skill',
      content: '---\nname: write-a-skill\ndescription: x\n---\n',
      id: 'write-a-skill',
    })
  } catch {
    threw = true
  }
  assert(threw, 'factory slug upsert throws')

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
  const authoredPath = join(skillsRoot(dataRoot), 'custom', authored, 'SKILL.md')
  assert(existsSync(authoredPath), 'skill.author materializes SKILL.md')

  await removeHarnessOp(deps, 'skill', slug)
  assert(!existsSync(skillPath), 'remove skill → dir gone')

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
