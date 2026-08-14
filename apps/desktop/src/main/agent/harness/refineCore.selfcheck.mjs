#!/usr/bin/env node
/**
 * refineCore selfcheck — run:
 *   node apps/desktop/src/main/agent/harness/refineCore.selfcheck.mjs
 * (imports sibling .ts via Node typeless ESM; refineCore is pure, no I/O)
 */
import {
  extractJsonObject,
  isIncompleteJson,
  parseProposal,
  validateEdit,
  applyRefinementProposal,
  rollbackProposal,
  toMemoryOps,
  TRUNCATED_JSON_ERROR,
} from './refineCore.ts'

function assert(cond, label) {
  if (!cond) {
    console.error(`FAIL: ${label}`)
    process.exit(1)
  }
}

function mkState(entries = {}) {
  return {
    schema: 1,
    entries: {
      prompt: entries.prompt ?? {},
      skill: entries.skill ?? {},
      subagent: entries.subagent ?? {},
    },
    refinements: [],
  }
}

function mkEntry(kind, id, overrides = {}) {
  return {
    id,
    kind,
    title: id,
    content: `content-${id}`,
    path: kind === 'skill' ? `custom/${id}` : kind === 'prompt' ? 'behavior' : id,
    scope: 'global',
    source: 'user',
    created_at: '2026-01-01T00:00:00.000Z',
    updated_at: '2026-01-01T00:00:00.000Z',
    version: 1,
    ...overrides,
  }
}

function proposal(edits, overrides = {}) {
  return { summary: 's', rationale: 'r', expectedOutcome: 'e', edits, ...overrides }
}

// 1. extractJsonObject
{
  const fenced = extractJsonObject('```json\n{"a": 1}\n```')
  assert(fenced && fenced.a === 1, 'extractJsonObject fenced')
  const wrapped = extractJsonObject('here is json: {"b": 2} trailing')
  assert(wrapped && wrapped.b === 2, 'extractJsonObject wrapped')
  assert(extractJsonObject('hello world') === null, 'extractJsonObject garbage')
}

// 2. isIncompleteJson
{
  assert(isIncompleteJson('{"a": 1') === true, 'isIncompleteJson truncated')
  assert(isIncompleteJson('{"a": 1}') === false, 'isIncompleteJson valid')
}

// 3. parseProposal
{
  const raw = JSON.stringify({
    summary: 's',
    rationale: 'r',
    expectedOutcome: 'e',
    edits: [{ action: 'create', kind: 'prompt', id: 'x', title: 'X', content: 'C' }],
  })
  const ok = parseProposal(raw)
  assert(ok.ok && ok.proposal.edits.length === 1, 'parseProposal valid')
  const truncated = parseProposal('{"summary":', 'length')
  assert(!truncated.ok && truncated.error === TRUNCATED_JSON_ERROR, 'parseProposal truncated')
  const garbage = parseProposal('hello')
  assert(!garbage.ok && garbage.error === 'INVALID_JSON', 'parseProposal garbage')
}

// 4. validateEdit
{
  const s = mkState({ prompt: { existing: mkEntry('prompt', 'existing'), base_system_prompt: mkEntry('prompt', 'base_system_prompt') } })
  assert(
    validateEdit({ action: 'create', kind: 'prompt', id: 'existing', title: 't', content: 'c' }, s).error === 'ENTRY_EXISTS',
    'validateEdit create-existing',
  )
  assert(
    validateEdit({ action: 'update', kind: 'prompt', id: 'missing', title: 't', content: 'c' }, s).error === 'ENTRY_NOT_FOUND',
    'validateEdit update-missing',
  )
  assert(
    validateEdit({ action: 'update', kind: 'prompt', id: 'base_system_prompt', title: 't', content: 'c' }, s).error ===
      'BASE_SYSTEM_PROMPT_IMMUTABLE',
    'validateEdit base_system_prompt',
  )
  assert(
    validateEdit({ action: 'create', kind: 'skill', id: 'write-a-skill', title: 't', content: 'c' }, mkState()).error ===
      'FACTORY_SLUG_REJECTED',
    'validateEdit factory slug',
  )
}

// 5. applyRefinementProposal
{
  const base = mkState({ prompt: { upd: mkEntry('prompt', 'upd'), del: mkEntry('prompt', 'del') } })
  const state = structuredClone(base)
  const p = proposal([
    { action: 'create', kind: 'prompt', id: 'new', title: 'New', content: 'CN' },
    { action: 'update', kind: 'prompt', id: 'upd', title: 'Upd2', content: 'CU2' },
    { action: 'delete', kind: 'prompt', id: 'del' },
  ])
  const res = applyRefinementProposal(p, base, state)

  assert(res.applied.filter((a) => a.applied).length === 3, 'apply 3 applied')
  assert(res.state.entries.prompt.new !== undefined, 'apply create')
  assert(res.state.entries.prompt.upd.version === 2, 'apply update version bump')
  assert(res.state.entries.prompt.del === undefined, 'apply delete')
  assert(state.entries.prompt.new === undefined, 'apply input not mutated (create)')
  assert(state.entries.prompt.upd.version === 1, 'apply input not mutated (update)')
  assert(state.entries.prompt.del !== undefined, 'apply input not mutated (delete)')
  assert(res.state.entries.prompt.new.source === 'refine', 'apply create source refine')

  // baseline conflict
  const baseC = mkState({ prompt: { c: mkEntry('prompt', 'c', { content: 'old' }) } })
  const stateC = mkState({ prompt: { c: mkEntry('prompt', 'c', { content: 'new' }) } })
  const resC = applyRefinementProposal(
    proposal([{ action: 'update', kind: 'prompt', id: 'c', title: 'C', content: 'CN' }]),
    baseC,
    stateC,
  )
  assert(resC.applied[0].applied === false, 'baseline conflict rejected')
  assert(resC.applied[0].error === 'ENTRY_CHANGED_DURING_PLANNING', 'baseline conflict error')
  assert(resC.baselineConflict === true, 'baselineConflict flag')

  // 5 edits → 5th rejected
  const edits5 = ['1', '2', '3', '4', '5'].map((n) => ({
    action: 'create',
    kind: 'prompt',
    id: `p${n}`,
    title: `P${n}`,
    content: `C${n}`,
  }))
  const res5 = applyRefinementProposal(proposal(edits5), mkState(), mkState())
  assert(res5.applied[4].applied === false && res5.applied[4].error === 'EDIT_CAP_EXCEEDED', '5th edit capped')
}

// 5b. create with missing id → derived slug from title, not ''
{
  const base = mkState()
  const res = applyRefinementProposal(
    proposal([{ action: 'create', kind: 'prompt', id: '', title: 'My Prompt', content: 'C' }]),
    base,
    structuredClone(base),
  )
  assert(res.state.entries.prompt['my-prompt']?.id === 'my-prompt', 'create missing id → slug from title')
  assert(res.state.entries.prompt[''] === undefined, 'create missing id → no empty id entry')
}

// 5c. derived-slug collision with existing entry → rejected, no overwrite
{
  const base = mkState()
  base.entries.prompt['my-prompt'] = mkEntry('prompt', 'my-prompt', { content: 'old' })
  const res = applyRefinementProposal(
    proposal([{ action: 'create', kind: 'prompt', id: '', title: 'My Prompt', content: 'C' }]),
    base,
    structuredClone(base),
  )
  assert(res.state.entries.prompt['my-prompt'].content === 'old', 'create slug collision → entry unchanged')
  assert(res.applied[0].applied === false && res.applied[0].error === 'ENTRY_EXISTS:my-prompt', 'create slug collision → rejected with ENTRY_EXISTS')
  assert(res.baselineConflict === true, 'create slug collision → baselineConflict flagged')
}

// 5d. two creates with same title in one proposal → second rejected via accumulating next
{
  const base = mkState()
  const res = applyRefinementProposal(
    proposal([
      { action: 'create', kind: 'prompt', id: '', title: 'Same Title', content: 'A' },
      { action: 'create', kind: 'prompt', id: '', title: 'Same Title', content: 'B' },
    ]),
    base,
    structuredClone(base),
  )
  assert(res.state.entries.prompt['same-title'].content === 'A', 'intra-proposal dup slug → first applied')
  assert(res.applied[1].applied === false && res.applied[1].error === 'ENTRY_EXISTS:same-title', 'intra-proposal dup slug → second rejected')
}

// 5e. derived slug equal to factory slug → rejected
{
  const base = mkState()
  const res = applyRefinementProposal(
    proposal([{ action: 'create', kind: 'skill', id: '', title: 'Write a Skill', content: 'x' }]),
    base,
    structuredClone(base),
  )
  assert(res.applied[0].applied === false && res.applied[0].error === 'FACTORY_SLUG_REJECTED', 'derived factory slug → rejected')
}

// 6. rollbackProposal
{
  const base = mkState({ prompt: { upd: mkEntry('prompt', 'upd'), del: mkEntry('prompt', 'del') } })
  const state = structuredClone(base)
  const p = proposal([
    { action: 'create', kind: 'prompt', id: 'new', title: 'New', content: 'CN' },
    { action: 'update', kind: 'prompt', id: 'upd', title: 'Upd2', content: 'CU2' },
    { action: 'delete', kind: 'prompt', id: 'del' },
  ])
  const res = applyRefinementProposal(p, base, state)
  const roll = rollbackProposal(base, res.applied, res.state)

  assert(JSON.stringify(roll.state.entries) === JSON.stringify(base.entries), 'rollback restores baseline')
  assert(roll.rolledBack.length === 3, 'rollback count')
}

// 7. validateEdit memory branch
{
  const state = mkState()
  assert(
    validateEdit({ action: 'create', kind: 'memory', id: '', target: 'nope', content: 'x' }, state).error ===
      'MEMORY_TARGET_INVALID',
    'memory bad target',
  )
  assert(
    validateEdit({ action: 'create', kind: 'memory', id: '', target: 'user', content: '  ' }, state).error ===
      'MEMORY_CONTENT_REQUIRED',
    'memory create empty',
  )
  assert(
    validateEdit({ action: 'update', kind: 'memory', id: '', target: 'user', content: 'x' }, state).error ===
      'MEMORY_OLD_TEXT_REQUIRED',
    'memory update no old_text',
  )
  assert(
    validateEdit({ action: 'delete', kind: 'memory', id: '', target: 'failure', old_text: 'old' }, state).ok === true,
    'memory delete valid',
  )
  assert(
    validateEdit({ action: 'create', kind: 'memory', id: '', target: 'memory', content: 'facts' }, state).ok === true,
    'memory create valid',
  )
}

// 8. toMemoryOps mapping
{
  const ops = toMemoryOps([
    { action: 'create', kind: 'memory', id: '', target: 'user', content: 'C' },
    { action: 'update', kind: 'memory', id: '', target: 'memory', old_text: 'O', content: 'C' },
    { action: 'delete', kind: 'memory', id: '', target: 'failure', old_text: 'O' },
    { action: 'create', kind: 'prompt', id: 'p', content: 'C' },
  ])
  assert(ops.length === 3, 'toMemoryOps skips non-memory')
  assert(ops[0].action === 'add' && ops[0].content === 'C', 'toMemoryOps create → add')
  assert(ops[1].action === 'replace' && ops[1].old_text === 'O', 'toMemoryOps update → replace')
  assert(ops[2].action === 'remove' && ops[2].old_text === 'O', 'toMemoryOps delete → remove')
}

// 9. applyRefinementProposal memory + cap counting
{
  const state = mkState()
  const res = applyRefinementProposal(
    proposal([{ action: 'create', kind: 'memory', id: '', target: 'user', content: 'C' }]),
    state,
    state,
  )
  assert(res.memoryOps.length === 1 && res.memoryOps[0].action === 'add', 'apply memory appears in memoryOps')
  assert(res.applied.length === 0, 'apply memory produces no 3-kind applied')
  assert(JSON.stringify(res.state.entries) === JSON.stringify(state.entries), 'apply memory leaves entries unchanged')

  const five = [
    { action: 'create', kind: 'prompt', id: 'p1', title: 'P1', content: 'C1' },
    { action: 'create', kind: 'prompt', id: 'p2', title: 'P2', content: 'C2' },
    { action: 'create', kind: 'prompt', id: 'p3', title: 'P3', content: 'C3' },
    { action: 'create', kind: 'prompt', id: 'p4', title: 'P4', content: 'C4' },
    { action: 'create', kind: 'memory', id: '', target: 'user', content: 'C5' },
  ]
  const res5 = applyRefinementProposal(proposal(five), mkState(), mkState())
  assert(res5.applied[4].applied === false && res5.applied[4].error === 'EDIT_CAP_EXCEEDED', 'memory counts toward cap')
  assert(res5.memoryOps.length === 0, 'capped memory edit not collected')
}

console.log('OK refineCore.selfcheck')
