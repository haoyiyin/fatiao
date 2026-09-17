#!/usr/bin/env node
/**
 * refineLoop selfcheck — run:
 *   node apps/desktop/src/main/agent/harness/refineLoop.selfcheck.mjs
 *
 * refineLoop imports harnessStore/refineCore with extensionless relative
 * specifiers (typecheck-clean under bundler resolution), which host node ESM
 * cannot resolve. A tiny resolve hook maps those to `.ts` so the REAL module is
 * exercised here; the LLM is faked (RefineLlmDeps.completeSimple).
 */
import { mkdtempSync, rmSync, readFileSync, existsSync, readdirSync, writeFileSync, mkdirSync, utimesSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createRequire } from 'node:module'
const require = createRequire(import.meta.url)
const YAML = require('yaml')
import { registerHooks } from 'node:module'
import { emptyState, saveHarnessState, loadHarnessState, sha256Hex } from './harnessStore.ts'

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (
      (specifier.startsWith('./') || specifier.startsWith('../')) &&
      !/\.(ts|mjs|cjs|js|json)$/.test(specifier)
    ) {
      return nextResolve(specifier + '.ts', context)
    }
    return nextResolve(specifier, context)
  },
})

const { refineHarnessOnce, rollbackRefinement, reviewAutoRefine } = await import('./refineLoop.ts')

function assert(cond, label) {
  if (!cond) throw new Error(`assertion failed: ${label}`)
  console.log('PASS:', label)
}

function proposalJSON(edits) {
  return JSON.stringify({ summary: 's', rationale: 'r', expectedOutcome: 'e', edits })
}

function makeLLM(completeSimple) {
  return { completeSimple }
}

function mkEntry(kind, id, content) {
  return {
    id,
    kind,
    title: id,
    content,
    path: kind === 'skill' ? `custom/${id}` : kind === 'prompt' ? 'behavior' : id,
    scope: 'global',
    source: 'user',
    created_at: '2026-01-01T00:00:00.000Z',
    updated_at: '2026-01-01T00:00:00.000Z',
    version: 1,
  }
}

const roots = []
function mkRoot() {
  const r = mkdtempSync(join(tmpdir(), 'fatiao-refine-loop-'))
  roots.push(r)
  return r
}

function makeMemoryExec(root) {
  const dir = join(root, 'memory')
  mkdirSync(dir, { recursive: true })
  const file = (t) => join(dir, `${t}.md`)
  const readTarget = async (t) => (existsSync(file(t)) ? readFileSync(file(t), 'utf8') : '')
  return {
    readTarget,
    async execute(ops) {
      const applied = []
      const errors = []
      const files = {}
      for (const op of ops) {
        const preContent = await readTarget(op.target)
        const postContent =
          op.action === 'add'
            ? (op.content ?? '')
            : op.action === 'replace'
              ? (op.content ?? preContent)
              : preContent.replace(op.old_text ?? '', '')
        writeFileSync(file(op.target), postContent)
        applied.push(`${op.action}:${op.target}`)
        files[op.target] = { preContent, preHash: sha256Hex(preContent), postHash: sha256Hex(postContent) }
      }
      return { ok: true, applied, errors, files }
    },
    async restore(files) {
      for (const [t, f] of Object.entries(files)) writeFileSync(file(t), f.preContent)
    },
  }
}

async function run() {
  const harnessFile = (root) => join(root, 'agent', 'harness', 'harness_state.json')
  const snapDir = (root) => join(root, 'agent', 'harness', 'snapshots')

  // 1. happy path: create prompt → ok, state + jsonl + snapshot written
  {
    const root = mkRoot()
    const llm = makeLLM(async () => ({
      text: proposalJSON([{ action: 'create', kind: 'prompt', id: 'p1', title: 'P1', content: 'C1' }]),
      stopReason: 'stop',
    }))
    const res = await refineHarnessOnce(llm, root, { trigger: 'test' })
    assert(res.ok === true, 'happy: ok')
    assert(res.id?.startsWith('refine_') === true, 'happy: refine id')
    assert(res.appliedEdits?.length === 1, 'happy: one applied edit')
    const state = await loadHarnessState(root)
    assert(state.entries.prompt['p1']?.content === 'C1', 'happy: entry in harness_state.json')
    const jl = readFileSync(join(root, 'agent', 'harness', 'refinements.jsonl'), 'utf8').trim()
    assert(jl.split('\n').length === 1, 'happy: one refinements.jsonl line')
    assert(readdirSync(snapDir(root)).length === 1, 'happy: snapshot file exists')
    assert(state.refinements.length === 1, 'happy: refinement recorded in state')
  }

  // 2. stopReason 'length' → TRUNCATED_JSON_ERROR, nothing written
  {
    const root = mkRoot()
    const llm = makeLLM(async () => ({ text: '{"summary":', stopReason: 'length' }))
    const res = await refineHarnessOnce(llm, root, { trigger: 'test' })
    assert(res.ok === false && res.code === 'TRUNCATED_JSON_ERROR', 'length: TRUNCATED_JSON_ERROR')
    assert(!existsSync(harnessFile(root)), 'length: no state file written')
  }

  // 3. garbage JSON → error, nothing written
  {
    const root = mkRoot()
    const llm = makeLLM(async () => ({ text: 'hello world', stopReason: 'stop' }))
    const res = await refineHarnessOnce(llm, root, { trigger: 'test' })
    assert(res.ok === false && res.code === 'INVALID_JSON', 'garbage: INVALID_JSON')
    assert(!existsSync(harnessFile(root)), 'garbage: no state file written')
  }

  // 4. baseline conflict: LLM mutates state file mid-planning (TOCTOU)
  {
    const root = mkRoot()
    const st = emptyState()
    st.entries.prompt['p1'] = mkEntry('prompt', 'p1', 'old')
    await saveHarnessState(root, st)
    const file = harnessFile(root)
    const llm = makeLLM(async () => {
      await new Promise((r) => setTimeout(r, 10)) // ensure mtime differs
      const mutated = emptyState()
      mutated.entries.prompt['p1'] = mkEntry('prompt', 'p1', 'new')
      writeFileSync(file, JSON.stringify(mutated, null, 2))
      return {
        text: proposalJSON([{ action: 'update', kind: 'prompt', id: 'p1', title: 'P1b', content: 'C1b' }]),
        stopReason: 'stop',
      }
    })
    const res = await refineHarnessOnce(llm, root, { trigger: 'test' })
    assert(res.ok === false && res.code === 'BASELINE_CONFLICT', 'conflict: BASELINE_CONFLICT')
  }

  // 5. rollback: refine an update, then rollback restores baseline content
  {
    const root = mkRoot()
    const st = emptyState()
    st.entries.prompt['px'] = mkEntry('prompt', 'px', 'old')
    await saveHarnessState(root, st)
    const llm = makeLLM(async () => ({
      text: proposalJSON([{ action: 'update', kind: 'prompt', id: 'px', title: 'Px', content: 'new' }]),
      stopReason: 'stop',
    }))
    const res = await refineHarnessOnce(llm, root, { trigger: 'test' })
    assert(res.ok === true, 'rollback: refine ok first')
    const after = await loadHarnessState(root)
    assert(after.entries.prompt['px'].content === 'new', 'rollback: update applied')
    const rb = await rollbackRefinement(root, res.id)
    assert(rb.ok === true, 'rollback: ok')
    assert((rb.rolledBack ?? []).includes('prompt:px'), 'rollback: rolledBack lists prompt:px')
    const restored = await loadHarnessState(root)
    assert(restored.entries.prompt['px'].content === 'old', 'rollback: content reverted to baseline')
    const missing = await rollbackRefinement(root, 'nope')
    assert(missing.ok === false && missing.code === 'SNAPSHOT_NOT_FOUND', 'rollback: SNAPSHOT_NOT_FOUND')
  }

  // 6. reviewAutoRefine gate
  {
    const yes = makeLLM(async () => ({
      text: JSON.stringify({ shouldRefine: true, rationale: 'r', instructions: 'i' }),
      stopReason: 'stop',
    }))
    const rev = await reviewAutoRefine(yes, 'trajectory', 'summary')
    assert(rev !== null && rev.shouldRefine === true, 'review: shouldRefine true parsed')
    const garbage = makeLLM(async () => ({ text: 'nope', stopReason: 'stop' }))
    assert((await reviewAutoRefine(garbage, 'trajectory', 'summary')) === null, 'review: garbage → null')
  }

  // 7. memory create refine → ok, snapshot memoryFiles/memoryHashes filled
  {
    const root = mkRoot()
    const exec = makeMemoryExec(root)
    const llm = makeLLM(async () => ({
      text: proposalJSON([{ action: 'create', kind: 'memory', id: '', target: 'user', content: 'Cmem' }]),
      stopReason: 'stop',
    }))
    const res = await refineHarnessOnce({ ...llm, memoryOps: exec }, root, { trigger: 'test' })
    assert(res.ok === true, 'memory: ok')
    assert((res.appliedMemoryOps ?? []).length === 1, 'memory: appliedMemoryOps')
    const state = await loadHarnessState(root)
    assert(Object.keys(state.entries.prompt).length === 0, 'memory: entries unchanged')
    const snapFile = readdirSync(snapDir(root))[0]
    const snap = JSON.parse(readFileSync(join(snapDir(root), snapFile), 'utf8'))
    assert(snap.memoryFiles['user'] === '', 'memory: snapshot memoryFiles preContent')
    assert(typeof snap.memoryHashes['user'] === 'string', 'memory: snapshot memoryHashes postHash')
  }

  // 8. executor errors → MEMORY_OP_FAILED + restore called
  {
    const root = mkRoot()
    const restored = []
    const exec = {
      ...makeMemoryExec(root),
      async execute() {
        return {
          ok: false,
          applied: [],
          errors: ['boom'],
          files: { user: { preContent: '', preHash: sha256Hex(''), postHash: sha256Hex('x') } },
        }
      },
      async restore(files) {
        restored.push(...Object.keys(files))
      },
    }
    const llm = makeLLM(async () => ({
      text: proposalJSON([{ action: 'create', kind: 'memory', id: '', target: 'user', content: 'C' }]),
      stopReason: 'stop',
    }))
    const res = await refineHarnessOnce({ ...llm, memoryOps: exec }, root, { trigger: 'test' })
    assert(res.ok === false && res.code === 'MEMORY_OP_FAILED', 'memory-fail: MEMORY_OP_FAILED')
    assert(restored.includes('user'), 'memory-fail: restore called')
  }

  // 9. no executor + memory edit → E_NOT_WIRED
  {
    const root = mkRoot()
    const llm = makeLLM(async () => ({
      text: proposalJSON([{ action: 'create', kind: 'memory', id: '', target: 'user', content: 'C' }]),
      stopReason: 'stop',
    }))
    const res = await refineHarnessOnce(llm, root, { trigger: 'test' })
    assert(res.ok === false && res.code === 'E_NOT_WIRED', 'memory: E_NOT_WIRED without executor')
  }

  // 10. rollback memory guards
  {
    const root = mkRoot()
    const exec = makeMemoryExec(root)
    const memFile = join(root, 'memory', 'user.md')
    const llm = makeLLM(async () => ({
      text: proposalJSON([{ action: 'create', kind: 'memory', id: '', target: 'user', content: 'Cmem' }]),
      stopReason: 'stop',
    }))
    const res = await refineHarnessOnce({ ...llm, memoryOps: exec }, root, { trigger: 'test' })
    assert(res.ok === true, 'rollback-mem: refine ok')

    writeFileSync(memFile, 'tampered')
    const rb = await rollbackRefinement(root, res.id, exec)
    assert(rb.ok === false && rb.code === 'MEMORY_CHANGED_SINCE_REFINE', 'rollback-mem: changed guard')
    assert(readFileSync(memFile, 'utf8') === 'tampered', 'rollback-mem: file untouched on guard')

    const root2 = mkRoot()
    const exec2 = makeMemoryExec(root2)
    const memFile2 = join(root2, 'memory', 'user.md')
    const llm2 = makeLLM(async () => ({
      text: proposalJSON([{ action: 'create', kind: 'memory', id: '', target: 'user', content: 'C2' }]),
      stopReason: 'stop',
    }))
    const res2 = await refineHarnessOnce({ ...llm2, memoryOps: exec2 }, root2, { trigger: 'test' })
    const rb2 = await rollbackRefinement(root2, res2.id, exec2)
    assert(rb2.ok === true, 'rollback-mem: match ok')
    assert(readFileSync(memFile2, 'utf8') === '', 'rollback-mem: file restored to preContent')
  }

  // 11. BASELINE_CONFLICT aborts BEFORE memory execute → memory untouched
  {
    const root = mkRoot()
    const st = emptyState()
    st.entries.prompt['p1'] = mkEntry('prompt', 'p1', 'old')
    await saveHarnessState(root, st)
    const file = harnessFile(root)
    let execCalled = 0
    let restoreCalled = 0
    const base = makeMemoryExec(root)
    const mem = {
      readTarget: base.readTarget,
      async execute(ops) {
        execCalled++
        return base.execute(ops)
      },
      async restore(files) {
        restoreCalled++
        return base.restore(files)
      },
    }
    const llm = makeLLM(async () => {
      await new Promise((r) => setTimeout(r, 10))
      const mutated = emptyState()
      mutated.entries.prompt['p1'] = mkEntry('prompt', 'p1', 'new')
      writeFileSync(file, JSON.stringify(mutated, null, 2))
      return {
        text: proposalJSON([
          { action: 'update', kind: 'prompt', id: 'p1', title: 'P1b', content: 'C1b' },
          { action: 'create', kind: 'memory', id: '', target: 'user', content: 'Cmem' },
        ]),
        stopReason: 'stop',
      }
    })
    const res = await refineHarnessOnce({ ...llm, memoryOps: mem }, root, { trigger: 'test' })
    assert(res.ok === false && res.code === 'BASELINE_CONFLICT', 'conflict-before-memory: BASELINE_CONFLICT')
    assert(execCalled === 0, 'conflict-before-memory: execute not called')
    assert(restoreCalled === 0, 'conflict-before-memory: restore not called')
    assert((await base.readTarget('user')) === '', 'conflict-before-memory: memory file untouched')
  }

  // 13. refine materializes skill/subagent into agent/evolution; rollback reconciles
  {
    const root = mkRoot()
    const llm = makeLLM(async () => ({
      text: proposalJSON([
        {
          action: 'create',
          kind: 'skill',
          id: 'evo-skill',
          title: 'Evo',
          content: '---\nname: evo-skill\ndescription: d\n---\nbody',
        },
        { action: 'create', kind: 'subagent', id: 'evo-sub', title: 'Sub', content: 'instructions here' },
      ]),
      stopReason: 'stop',
    }))
    const res = await refineHarnessOnce(llm, root, { trigger: 'test' })
    assert(res.ok === true, 'evo: refine ok')
    const skFile = join(root, 'agent', 'evolution', 'skills', 'evo-skill', 'SKILL.md')
    const suFile = join(root, 'agent', 'evolution', 'subagents', 'evo-sub', 'AGENT.md')
    {
      // Normalized on write (single-quoted scalars + guaranteed description): assert the parsed doc.
      const skDoc = existsSync(skFile) ? readFileSync(skFile, 'utf8') : ''
      const fm = /^---\r?\n([\s\S]*?)\r?\n---/.exec(skDoc)
      let parsed = null
      try {
        parsed = fm ? YAML.parse(fm[1]) : null
      } catch {
        parsed = null
      }
      assert(
        parsed?.name === 'evo-skill' && parsed?.description === 'd' && skDoc.includes('body'),
        'evo: skill SKILL.md written to evolution (valid frontmatter + body)',
      )
    }
    assert(
      existsSync(suFile) && readFileSync(suFile, 'utf8').includes('## Instructions'),
      'evo: subagent AGENT.md written to evolution',
    )
    const rb = await rollbackRefinement(root, res.id)
    assert(rb.ok === true, 'evo: rollback ok')
    assert(
      !existsSync(join(root, 'agent', 'evolution', 'skills', 'evo-skill')),
      'evo: rollback removes evolution skill dir',
    )
    assert(
      !existsSync(join(root, 'agent', 'evolution', 'subagents', 'evo-sub')),
      'evo: rollback removes evolution subagent dir',
    )
  }

  // 14. rollback of update restores pre-edit evolution mirror content
  {
    const root = mkRoot()
    const st = emptyState()
    st.entries.subagent['su1'] = mkEntry('subagent', 'su1', 'old body')
    await saveHarnessState(root, st)
    const llm = makeLLM(async () => ({
      text: proposalJSON([{ action: 'update', kind: 'subagent', id: 'su1', title: 'S1', content: 'new body' }]),
      stopReason: 'stop',
    }))
    const res = await refineHarnessOnce(llm, root, { trigger: 'test' })
    assert(res.ok === true, 'evo-update: refine ok')
    const suFile = join(root, 'agent', 'evolution', 'subagents', 'su1', 'AGENT.md')
    assert(readFileSync(suFile, 'utf8').includes('new body'), 'evo-update: mirror has new body')
    const rb = await rollbackRefinement(root, res.id)
    assert(rb.ok === true, 'evo-update: rollback ok')
    assert(readFileSync(suFile, 'utf8').includes('old body'), 'evo-update: mirror restored to old body')
  }
}

try {
  await run()
  console.log('OK refineLoop.selfcheck')
} catch (err) {
  console.error('FAIL:', err instanceof Error ? err.message : String(err))
  process.exit(1)
} finally {
  for (const r of roots) rmSync(r, { recursive: true, force: true })
}
