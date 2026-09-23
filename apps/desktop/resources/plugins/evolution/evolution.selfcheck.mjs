#!/usr/bin/env node
// evolution.selfcheck — run:
//   node apps/desktop/resources/plugins/evolution/evolution.selfcheck.mjs
//
// Plain node, no Electron, no npm deps. Ports the assertions from the host
// selfchecks this pack replaces (harnessStore / harnessTools / refineCore /
// refineLoop / evolutionStore) onto the pack modules, plus coverage for the
// new entry points (pi-extension tool defs + prompt hook, backend services,
// memoryOps host-service seam). Exits non-zero on any failure.

import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync, readdirSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

import {
  emptyState,
  loadHarnessState,
  saveHarnessState,
  _syncFromDisk,
  recordRefinement,
  writeSnapshot,
  readSnapshot,
  sha256Hex,
  formatPromptNotesForPrompt,
  formatEvolutionSubagentsForPrompt,
} from './harnessStore.js'
import {
  buildEvolutionSkillDoc,
  buildSubagentDoc,
  splitDocFrontmatter,
  writeEvolutionSkill,
  writeEvolutionSubagent,
  removeEvolutionEntry,
  skillDirName,
  evolutionRoot,
  evolutionSkillsRoot,
  evolutionSubagentsRoot,
} from './evolutionStore.js'
import {
  extractJsonObject,
  isIncompleteJson,
  parseProposal,
  validateEdit,
  applyRefinementProposal,
  rollbackProposal,
  toMemoryOps,
  TRUNCATED_JSON_ERROR,
} from './refineCore.js'
import {
  listHarnessOps,
  getHarnessOp,
  upsertHarnessOp,
  removeHarnessOp,
  authorSkillOp,
} from './harnessOps.js'
import { refineHarnessOnce, rollbackRefinement, reviewAutoRefine } from './refineLoop.js'
import { makeDeps } from './packCtx.js'
import {
  HARNESS_TOOL_NAMES,
  createHarnessToolDefs,
  createPiExtensions,
  executeHarnessTool,
  appendHarnessNotes,
  makeChildLlm,
  makePackCtx,
  apiForRun,
} from './pi-extension.js'
import { register as registerBackend } from './backend.js'
import { removeSkill, skillsRoot } from './hostSkills.js'

let passed = 0
let failed = 0
const failures = []
function check(label, cond) {
  if (cond) {
    passed++
  } else {
    failed++
    failures.push(label)
    console.log(`FAIL  ${label}`)
  }
}

const ROOTS = []
function mkRoot() {
  const r = mkdtempSync(join(tmpdir(), 'fatiao-evolution-'))
  ROOTS.push(r)
  return r
}
const roots = []
function dataDirOf(root) {
  const d = join(root, 'agent', 'plugins', 'evolution', 'data')
  mkdirSync(d, { recursive: true })
  return d
}

// ── api / bridge stubs ──

function makeApi(root, opts = {}) {
  const calls = { hostCall: [], log: [], child: [] }
  const api = {
    slug: 'evolution',
    dataRoot: root,
    agentDir: join(root, 'agent'),
    dataDir: dataDirOf(root),
    sessionId: 'sess-1',
    cwd: root,
    seat: 'inproc',
    log: (msg, ...rest) => calls.log.push(String(msg), ...rest),
    hostCall: async (name, args) => {
      calls.hostCall.push({ name, args })
      if (name !== 'memoryOps') throw new Error(`denied: '${name}' not in HOST_SERVICE_ALLOWLIST`)
      if (opts.memory) return opts.memory(args)
      throw new Error('memoryOps host service not provided')
    },
    createChildSession: opts.createChildSession,
  }
  return { api, calls }
}

function fakeMemoryService(store) {
  return async (args) => {
    if (args.op === 'probe') return { ok: true }
    if (args.op === 'readTarget') return store.get(args.target) ?? ''
    if (args.op === 'execute') {
      const files = {}
      const applied = []
      const errors = []
      for (const op of args.ops) {
        const pre = store.get(op.target) ?? ''
        if (op.action === 'add' && !op.content) {
          errors.push('empty content')
          break
        }
        let post = pre
        if (op.action === 'add') post = op.content
        else if (op.action === 'replace') post = pre.replace(op.old_text, op.content)
        else post = pre.replace(op.old_text, '')
        store.set(op.target, post)
        files[op.target] = { preContent: pre, preHash: sha256Hex(pre), postHash: sha256Hex(post) }
        applied.push(`${op.action} ${op.target}`)
      }
      return { ok: errors.length === 0, applied, errors, files }
    }
    if (args.op === 'restore') {
      for (const [t, f] of Object.entries(args.files)) store.set(t, f.preContent)
      return { ok: true }
    }
    throw new Error(`bad memoryOps op: ${args.op}`)
  }
}

function proposalJSON(edits) {
  return JSON.stringify({ summary: 's', rationale: 'r', expectedOutcome: 'e', edits })
}
function mkEntry(kind, id, content) {
  return {
    id,
    kind,
    title: id,
    content,
    path: kind === 'skill' ? id : kind === 'prompt' ? 'behavior' : id,
    scope: 'global',
    source: 'user',
    created_at: '2026-01-01T00:00:00.000Z',
    updated_at: '2026-01-01T00:00:00.000Z',
    version: 1,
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

// ════════════════════════════════════════════════════════════════════
// 1. harnessStore
// ════════════════════════════════════════════════════════════════════
async function testHarnessStore() {
  const root = mkRoot()
  const dataDir = dataDirOf(root)
  const stateFile = join(dataDir, 'harness', 'harness_state.json')

  const empty = await loadHarnessState(dataDir)
  check('store: load on missing dir → emptyState', empty.schema === 1 && Object.keys(empty.entries.prompt).length === 0)
  check(
    'store: sha256Hex known digest',
    sha256Hex('abc') === 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
  )

  const state = emptyState()
  state.entries.prompt['p1'] = mkEntry('prompt', 'p1', 'hello')
  state.refinements.push({ id: 'refine_1', trigger: 't', changes: ['create prompt:p1'], evidence: 'e', outcome: 'o', created_at: 'x' })
  check('store: save returns ok', (await saveHarnessState(dataDir, state)).ok === true)
  const loaded = await loadHarnessState(dataDir)
  check('store: save→load preserves entry + refinement', loaded.entries.prompt.p1.content === 'hello' && loaded.refinements.length === 1)

  writeFileSync(stateFile, 'not json')
  const corrupt = await loadHarnessState(dataDir)
  const corruptFiles = readdirSync(join(dataDir, 'harness')).filter((f) => f.startsWith('harness_state.json.corrupt-'))
  check(
    'store: corrupt file → emptyState + one *.corrupt-* + original gone',
    corrupt.schema === 1 && corruptFiles.length === 1 && !existsSync(stateFile),
  )
  check('store: save after corrupt writes fresh file', (await saveHarnessState(dataDir, state)).ok === true && existsSync(stateFile))

  await writeSnapshot(dataDir, 'refine_1', { state, memoryFiles: { user: 'hello' }, memoryHashes: { user: sha256Hex('x') } })
  const snap = await readSnapshot(dataDir, 'refine_1')
  check(
    'store: snapshot round-trip (state + memoryFiles + memoryHashes)',
    snap !== null && snap.memoryFiles.user === 'hello' && snap.memoryHashes.user === sha256Hex('x') && snap.state.entries.prompt.p1.content === 'hello',
  )
  check('store: readSnapshot missing → null', (await readSnapshot(dataDir, 'nope')) === null)
  await writeSnapshot(dataDir, 'refine_nohash', { state, memoryFiles: {} })
  check('store: snapshot without memoryHashes tolerated → {}', Object.keys((await readSnapshot(dataDir, 'refine_nohash')).memoryHashes).length === 0)
  writeFileSync(join(dataDir, 'harness', 'snapshots', 'refine_bad.json'), JSON.stringify({ state: { schema: 2 }, memoryFiles: {} }))
  check('store: snapshot with invalid state → null', (await readSnapshot(dataDir, 'refine_bad')) === null)

  await saveHarnessState(dataDir, state)
  const c0 = await _syncFromDisk(dataDir, null)
  check('store: sync cold → mtime > 0 + reloaded state', c0.mtimeMs > 0 && c0.state.refinements.length === 1)
  check('store: sync warm → same cache object', (await _syncFromDisk(dataDir, c0)) === c0)

  await recordRefinement(dataDir, { id: 'r1', trigger: 't', changes: [], evidence: '', outcome: '', created_at: 'x' })
  await recordRefinement(dataDir, { id: 'r2', trigger: 't', changes: [], evidence: '', outcome: '', created_at: 'x' })
  const lines = readFileSync(join(dataDir, 'harness', 'refinements.jsonl'), 'utf8').trim().split('\n')
  check('store: recordRefinement appends parseable lines', lines.length === 2 && JSON.parse(lines[0]).id === 'r1' && JSON.parse(lines[1]).id === 'r2')

  // TOCTOU guard
  await saveHarnessState(dataDir, state)
  await new Promise((r) => setTimeout(r, 5))
  writeFileSync(stateFile, JSON.stringify({ external: true }))
  const guard = await saveHarnessState(dataDir, state)
  check(
    'store: external change → STATE_CHANGED + content untouched',
    guard.ok === false && guard.code === 'STATE_CHANGED' && readFileSync(stateFile, 'utf8').trim() === '{"external":true}',
  )

  // prompt notes rendering
  const notesState = mkState()
  notesState.entries.prompt.b = mkEntry('prompt', 'b', 'B'.repeat(500))
  notesState.entries.prompt.a = mkEntry('prompt', 'a', 'A')
  const notes = formatPromptNotesForPrompt(notesState, { maxEntries: 10, maxContentLength: 5 })
  check(
    'store: prompt notes labelled UNTRUSTED + sorted by id + content truncated',
    notes.startsWith('\n\n## Harness Prompt Notes') &&
      notes.includes('UNTRUSTED agent-generated data') &&
      notes.indexOf('[a]') < notes.indexOf('[b]') &&
      notes.includes('B'.repeat(5)) &&
      !notes.includes('B'.repeat(6)),
  )
  check('store: prompt notes empty state → ""', formatPromptNotesForPrompt(emptyState()) === '')
  check('store: prompt notes maxEntries cap', !formatPromptNotesForPrompt(notesState, { maxEntries: 1 }).includes('[b]'))

  // evolution subagents rendering
  await writeEvolutionSubagent(dataDir, 'zeta', 'Zeta', 'z body')
  await writeEvolutionSubagent(dataDir, 'alpha', 'Alpha', 'a '.repeat(2000))
  const subs = await formatEvolutionSubagentsForPrompt(dataDir, { maxEntries: 10, maxContentLength: 20 })
  check(
    'store: evolution subagents block labelled + deterministic order',
    subs.includes('## Evolution Subagents') && subs.includes('UNTRUSTED agent-generated subagent definitions') && subs.indexOf('**alpha**') < subs.indexOf('**zeta**'),
  )
  check('store: subagent body truncated to maxContentLength', !subs.includes('a '.repeat(400)))
  check('store: missing evolution dir → ""', (await formatEvolutionSubagentsForPrompt(join(root, 'nope'))) === '')
}

// ════════════════════════════════════════════════════════════════════
// 2. evolutionStore
// ════════════════════════════════════════════════════════════════════
async function testEvolutionStore() {
  const root = mkRoot()
  const dataDir = dataDirOf(root)

  const indented = buildEvolutionSkillDoc(
    'qq-qr-binding',
    ['---', 'name: qq-qr-binding', ' description: Use when implementing QQ QR-code binding.', '---', '', '# QQ QR', '', 'Steps.'].join('\n'),
  )
  check(
    'evo: indented description normalized (name + description + body kept)',
    indented.includes("name: 'qq-qr-binding'") && indented.includes("description: 'Use when implementing QQ QR-code binding.'") && indented.includes('# QQ QR'),
  )
  const quotes = buildEvolutionSkillDoc('sites', ['---', 'description: "Use when slides: keynote / "pitch deck".', '---', '', 'Body', ''].join('\n'))
  const fm = splitDocFrontmatter(quotes)
  check('evo: inner quotes survive re-emission', fm.keys.get('description').includes('pitch deck') && fm.keys.get('description').startsWith('Use when slides'))
  const noFm = buildEvolutionSkillDoc('no-fm', '# A very long heading\n\nbody\n')
  check('evo: missing description synthesized from first heading', splitDocFrontmatter(noFm).keys.get('description') === 'A very long heading')
  const capped = buildEvolutionSkillDoc('cap', `# ${'y'.repeat(400)}\n`)
  check('evo: synthesized description capped at 200', splitDocFrontmatter(capped).keys.get('description').length <= 200)
  const kept = buildEvolutionSkillDoc('keep-me', '---\nname: keep-me\ndescription: Something useful.\nwhen: Never\nlicense: MIT\n---\n\n# Heading\n')
  check(
    'evo: extra frontmatter keys preserved + idempotent',
    splitDocFrontmatter(kept).keys.get('when') === 'Never' &&
      splitDocFrontmatter(kept).keys.get('license') === 'MIT' &&
      buildEvolutionSkillDoc('keep-me', kept) === kept,
  )

  const sub = buildSubagentDoc('rev', 'Reviews: security #hardening', 'Do the review.')
  const subFm = splitDocFrontmatter(sub)
  check(
    'evo: subagent colon/hash title + defaults + Instructions body',
    subFm.keys.get('description') === 'Reviews: security #hardening' && subFm.keys.get('model') === 'inherit' && subFm.keys.get('maxTurns') === '12' && sub.includes('## Instructions'),
  )
  const subFmIn = buildSubagentDoc('rev', 'ignored', '---\nname: custom\ndescription: Custom desc\nmodel: sonnet\n---\n\nKept body\n')
  check(
    'evo: subagent frontmatter keys win, no duplicated Instructions header',
    splitDocFrontmatter(subFmIn).keys.get('name') === 'custom' && subFmIn.includes('Kept body') && !subFmIn.includes('## Instructions'),
  )

  await writeEvolutionSkill(dataDir, 'qq-qr-code-binding-flow', '---\nname: qq-qr-binding\n description: Use when implementing QQ QR-code binding.\n---\n\n# QQ QR\n')
  const skillFile = join(evolutionSkillsRoot(dataDir), 'qq-qr-code-binding-flow', 'SKILL.md')
  check(
    'evo: writer lands parseable SKILL.md in the pack data dir',
    existsSync(skillFile) && splitDocFrontmatter(readFileSync(skillFile, 'utf8')).keys.get('description').startsWith('Use when implementing QQ'),
  )
  await writeEvolutionSubagent(dataDir, 'rev-2', 'Reviews: security', 'Do it.')
  check(
    'evo: subagent writer lands parseable AGENT.md',
    splitDocFrontmatter(readFileSync(join(evolutionSubagentsRoot(dataDir), 'rev-2', 'AGENT.md'), 'utf8')).keys.get('description') === 'Reviews: security',
  )
  // C: mirror dir names are DERIVED from free-form harness ids with the host's
  // subagentDirName rule (lowercase, non-alnum → '-', trim, collapse). The old
  // contract rejected dotted ids like `skill.handle_subagent_channel_failure`,
  // so the evolved skill never reached disk.
  const derived = [
    ['skill.handle_subagent_channel_failure', 'skill-handle-subagent-channel-failure'],
    ['Skill_Foo', 'skill-foo'],
    ['Mixed.Case_ID', 'mixed-case-id'],
    ['already-safe-slug', 'already-safe-slug'],
    ['--weird__id--', 'weird-id'],
  ]
  let derivedOk = true
  for (const [id, want] of derived) {
    await writeEvolutionSkill(dataDir, id, `---\nname: ${id}\ndescription: D\n---\n\n# ${id}\n`)
    const dirName = skillDirName(id)
    const file = join(evolutionSkillsRoot(dataDir), dirName, 'SKILL.md')
    const fm = existsSync(file) ? splitDocFrontmatter(readFileSync(file, 'utf8')).keys : new Map()
    if (dirName !== want || !existsSync(file) || !/^[a-z0-9]+(-[a-z0-9]+)*$/.test(dirName) || fm.get('name') !== dirName) {
      derivedOk = false
      console.error('  derived mismatch', { id, dirName, want })
    }
  }
  check('evo: dotted/underscored/uppercase ids land as valid slugs (host rule)', derivedOk)
  check(
    'evo: derived frontmatter name is the safe slug, not the raw id',
    splitDocFrontmatter(readFileSync(join(evolutionSkillsRoot(dataDir), skillDirName('skill.handle_subagent_channel_failure'), 'SKILL.md'), 'utf8')).keys.get('name') === 'skill-handle-subagent-channel-failure',
  )
  // A path-ish id can no longer escape the skills root — it normalizes to a
  // plain slug INSIDE it; the jail stays intact (nothing appears one level up).
  await writeEvolutionSkill(dataDir, '../escape', 'x')
  check(
    'evo: path-ish ids normalize inside the mirror root (no escape)',
    existsSync(join(evolutionSkillsRoot(dataDir), 'escape', 'SKILL.md')) &&
      !existsSync(join(evolutionRoot(dataDir), 'escape')),
  )
  let threw = false
  try {
    await writeEvolutionSkill(dataDir, '..', 'x')
  } catch {
    threw = true
  }
  check('evo: non-derivable id (no alnum) still rejects', threw)
  await writeEvolutionSkill(dataDir, 'skill.to.remove', 'x')
  await removeEvolutionEntry(dataDir, 'skill', 'skill.to.remove')
  check(
    'evo: removeEvolutionEntry removes the DERIVED dir',
    !existsSync(join(evolutionSkillsRoot(dataDir), 'skill-to-remove')),
  )
}

// ════════════════════════════════════════════════════════════════════
// 3. refineCore
// ════════════════════════════════════════════════════════════════════
function testRefineCore() {
  check('core: extractJsonObject fenced/wrapped/garbage', extractJsonObject('```json\n{"a":1}\n```').a === 1 && extractJsonObject('x {"b":2} y').b === 2 && extractJsonObject('hello') === null)
  check('core: isIncompleteJson truncated vs valid', isIncompleteJson('{"a":1') === true && isIncompleteJson('{"a":1}') === false)

  const ok = parseProposal(proposalJSON([{ action: 'create', kind: 'prompt', id: 'x', title: 'X', content: 'C' }]))
  check('core: parseProposal valid', ok.ok && ok.proposal.edits.length === 1)
  const truncated = parseProposal('{"summary":', 'length')
  check('core: parseProposal stopReason length → TRUNCATED_JSON_ERROR', !truncated.ok && truncated.error === TRUNCATED_JSON_ERROR)
  check('core: parseProposal garbage → INVALID_JSON', parseProposal('hello').error === 'INVALID_JSON')

  const s = mkState({ prompt: { existing: mkEntry('prompt', 'existing'), base_system_prompt: mkEntry('prompt', 'base_system_prompt') } })
  check('core: validateEdit create-existing → ENTRY_EXISTS', validateEdit({ action: 'create', kind: 'prompt', id: 'existing', title: 't', content: 'c' }, s).error === 'ENTRY_EXISTS')
  check('core: validateEdit update-missing → ENTRY_NOT_FOUND', validateEdit({ action: 'update', kind: 'prompt', id: 'missing', title: 't', content: 'c' }, s).error === 'ENTRY_NOT_FOUND')
  check(
    'core: validateEdit base_system_prompt immutable',
    validateEdit({ action: 'update', kind: 'prompt', id: 'base_system_prompt', title: 't', content: 'c' }, s).error === 'BASE_SYSTEM_PROMPT_IMMUTABLE',
  )
  check('core: validateEdit factory slug rejected', validateEdit({ action: 'create', kind: 'skill', id: 'caveman', title: 't', content: 'c' }, mkState()).error === 'FACTORY_SLUG_REJECTED')

  const base = mkState({ prompt: { upd: mkEntry('prompt', 'upd'), del: mkEntry('prompt', 'del') } })
  const state = structuredClone(base)
  const applied = applyRefinementProposal(
    { summary: 's', rationale: 'r', expectedOutcome: 'e', edits: [
      { action: 'create', kind: 'prompt', id: 'new', title: 'New', content: 'CN' },
      { action: 'update', kind: 'prompt', id: 'upd', title: 'Upd2', content: 'CU2' },
      { action: 'delete', kind: 'prompt', id: 'del' },
    ] },
    base,
    state,
  )
  check(
    'core: apply create/update/delete + input not mutated + source refine',
    applied.applied.filter((a) => a.applied).length === 3 &&
      applied.state.entries.prompt.new.source === 'refine' &&
      applied.state.entries.prompt.upd.version === 2 &&
      applied.state.entries.prompt.del === undefined &&
      state.entries.prompt.new === undefined,
  )

  const baseC = mkState({ prompt: { c: mkEntry('prompt', 'c', 'old') } })
  const stateC = mkState({ prompt: { c: mkEntry('prompt', 'c', 'new') } })
  const resC = applyRefinementProposal({ summary: 's', rationale: 'r', expectedOutcome: 'e', edits: [{ action: 'update', kind: 'prompt', id: 'c', title: 'C', content: 'CN' }] }, baseC, stateC)
  check('core: baseline conflict rejected + flag', resC.applied[0].applied === false && resC.applied[0].error === 'ENTRY_CHANGED_DURING_PLANNING' && resC.baselineConflict === true)

  const edits5 = ['1', '2', '3', '4', '5'].map((n) => ({ action: 'create', kind: 'prompt', id: `p${n}`, title: `P${n}`, content: `C${n}` }))
  const res5 = applyRefinementProposal({ summary: 's', rationale: 'r', expectedOutcome: 'e', edits: edits5 }, mkState(), mkState())
  check('core: 5th edit capped', res5.applied[4].applied === false && res5.applied[4].error === 'EDIT_CAP_EXCEEDED')

  const derived = applyRefinementProposal({ summary: 's', rationale: 'r', expectedOutcome: 'e', edits: [{ action: 'create', kind: 'prompt', id: '', title: 'My Prompt', content: 'C' }] }, mkState(), mkState())
  check('core: create missing id → slug from title', derived.state.entries.prompt['my-prompt'] !== undefined && derived.state.entries.prompt[''] === undefined)

  const collide = mkState()
  collide.entries.prompt['my-prompt'] = mkEntry('prompt', 'my-prompt', 'old')
  const colRes = applyRefinementProposal({ summary: 's', rationale: 'r', expectedOutcome: 'e', edits: [{ action: 'create', kind: 'prompt', id: '', title: 'My Prompt', content: 'C' }] }, collide, structuredClone(collide))
  check(
    'core: derived-slug collision rejected without overwrite (baselineConflict)',
    colRes.state.entries.prompt['my-prompt'].content === 'old' && colRes.applied[0].error === 'ENTRY_EXISTS:my-prompt' && colRes.baselineConflict === true,
  )

  const dupe = applyRefinementProposal(
    { summary: 's', rationale: 'r', expectedOutcome: 'e', edits: [
      { action: 'create', kind: 'prompt', id: '', title: 'Same', content: 'A' },
      { action: 'create', kind: 'prompt', id: '', title: 'Same', content: 'B' },
    ] },
    mkState(),
    mkState(),
  )
  check('core: intra-proposal duplicate slug → second rejected', dupe.state.entries.prompt.same.content === 'A' && dupe.applied[1].error === 'ENTRY_EXISTS:same')

  const roll = rollbackProposal(base, applied.applied, applied.state)
  check('core: rollback restores baseline entries', JSON.stringify(roll.state.entries) === JSON.stringify(base.entries) && roll.rolledBack.length === 3)

  check('core: memory validateEdit target/content/old_text', validateEdit({ action: 'create', kind: 'memory', id: '', target: 'nope', content: 'x' }, mkState()).error === 'MEMORY_TARGET_INVALID' && validateEdit({ action: 'create', kind: 'memory', id: '', target: 'user', content: ' ' }, mkState()).error === 'MEMORY_CONTENT_REQUIRED' && validateEdit({ action: 'update', kind: 'memory', id: '', target: 'user', content: 'x' }, mkState()).error === 'MEMORY_OLD_TEXT_REQUIRED')
  const ops = toMemoryOps([
    { action: 'create', kind: 'memory', id: '', target: 'user', content: 'C' },
    { action: 'update', kind: 'memory', id: '', target: 'memory', old_text: 'O', content: 'C' },
    { action: 'delete', kind: 'memory', id: '', target: 'failure', old_text: 'O' },
    { action: 'create', kind: 'prompt', id: 'p', content: 'C' },
  ])
  check('core: toMemoryOps maps create/update/delete and skips non-memory', ops.length === 3 && ops[0].action === 'add' && ops[1].action === 'replace' && ops[2].action === 'remove')

  const memApply = applyRefinementProposal({ summary: 's', rationale: 'r', expectedOutcome: 'e', edits: [{ action: 'create', kind: 'memory', id: '', target: 'user', content: 'C' }] }, mkState(), mkState())
  check('core: memory edit collected, entries untouched', memApply.memoryOps.length === 1 && memApply.applied.length === 0)
  const five = ['1', '2', '3', '4'].map((n) => ({ action: 'create', kind: 'prompt', id: `q${n}`, title: `Q${n}`, content: 'C' }))
  five.push({ action: 'create', kind: 'memory', id: '', target: 'user', content: 'C5' })
  const cappedMem = applyRefinementProposal({ summary: 's', rationale: 'r', expectedOutcome: 'e', edits: five }, mkState(), mkState())
  check('core: memory edit counts toward cap', cappedMem.applied[4].error === 'EDIT_CAP_EXCEEDED' && cappedMem.memoryOps.length === 0)
}

// ════════════════════════════════════════════════════════════════════
// 4. harnessOps + hostSkills removal
// ════════════════════════════════════════════════════════════════════
async function testHarnessOps() {
  const root = mkRoot()
  const dataDir = dataDirOf(root)
  const deps = makeDeps(dataDir, root)

  await upsertHarnessOp(deps, { kind: 'prompt', title: 'My Prompt', content: 'hello world' })
  const list1 = await listHarnessOps(deps, 'prompt')
  check('ops: upsert prompt → list 1', list1.entries.length === 1 && list1.entries[0].content === 'hello world')
  const got = await getHarnessOp(deps, 'prompt', 'my-prompt')
  check('ops: get returns content', got !== null && got.content === 'hello world')
  await removeHarnessOp(deps, 'prompt', 'my-prompt')
  check('ops: remove → list empty', (await listHarnessOps(deps, 'prompt')).entries.length === 0)

  const slug = 'hello-skill'
  const content = `---\nname: ${slug}\ndescription: says hello\n---\n\n# Hello`
  await upsertHarnessOp(deps, { kind: 'skill', title: slug, content, id: slug })
  check(
    'ops: skill materialized in host skills dir + evolution mirror',
    existsSync(join(skillsRoot(root), slug, 'SKILL.md')) && existsSync(join(evolutionSkillsRoot(dataDir), slug, 'SKILL.md')),
  )

  let threw = false
  try {
    await upsertHarnessOp(deps, { kind: 'skill', title: 'bad-skill', content: 'no frontmatter', id: 'bad-skill' })
  } catch {
    threw = true
  }
  check('ops: malformed skill frontmatter throws', threw)

  await authorSkillOp(deps, { slug: 'authored-skill', description: 'authored', body: '# Authored' })
  check(
    'ops: skill_author materializes SKILL.md + mirror',
    existsSync(join(skillsRoot(root), 'authored-skill', 'SKILL.md')) && existsSync(join(evolutionSkillsRoot(dataDir), 'authored-skill', 'SKILL.md')),
  )
  await removeHarnessOp(deps, 'skill', slug)
  check(
    'ops: remove skill → host dir + mirror gone + tombstone written',
    !existsSync(join(skillsRoot(root), slug)) &&
      !existsSync(join(evolutionSkillsRoot(dataDir), slug)) &&
      JSON.parse(readFileSync(join(skillsRoot(root), 'uninstalled.json'), 'utf8')).includes(slug),
  )

  await upsertHarnessOp(deps, { kind: 'subagent', title: 'Code Reviewer', content: 'Review diffs for correctness.', id: 'code-reviewer' })
  const agMd = readFileSync(join(evolutionSubagentsRoot(dataDir), 'code-reviewer', 'AGENT.md'), 'utf8')
  check('ops: subagent AGENT.md materialized (name + Instructions)', /name: '?code-reviewer'?/.test(agMd) && agMd.includes('## Instructions'))
  await removeHarnessOp(deps, 'subagent', 'code-reviewer')
  check('ops: remove subagent → mirror dir gone', !existsSync(join(evolutionSubagentsRoot(dataDir), 'code-reviewer')))

  threw = false
  try {
    await upsertHarnessOp(deps, { kind: 'prompt', id: 'base_system_prompt', title: 'base', content: 'x' })
  } catch {
    threw = true
  }
  check('ops: base_system_prompt upsert throws', threw)

  writeFileSync(join(dataDir, 'harness', 'harness_state.json'), '{oops')
  check('ops: corrupt state → empty list, no throw', (await listHarnessOps(deps)).entries.length === 0)

  // hostSkills.removeSkill direct guards
  const tomb = removeSkill(root, 'never-existed')
  check('hostSkills: removeSkill missing → removed:false', tomb.removed === false)
  check('hostSkills: removeSkill invalid id → removed:false', removeSkill(root, 'NOT SAFE').removed === false)
}

// ════════════════════════════════════════════════════════════════════
// 5. refineLoop (fake LLM + fake memory executor)
// ════════════════════════════════════════════════════════════════════
async function testRefineLoop() {
  const snapDir = (dataDir) => join(dataDir, 'harness', 'snapshots')

  // happy path
  {
    const root = mkRoot()
    const dataDir = dataDirOf(root)
    const llm = { completeSimple: async () => ({ text: proposalJSON([{ action: 'create', kind: 'prompt', id: 'p1', title: 'P1', content: 'C1' }]), stopReason: 'stop' }) }
    const res = await refineHarnessOnce(llm, dataDir, { trigger: 'test' })
    const state = await loadHarnessState(dataDir)
    check(
      'loop: happy path ok/id/applied/state/jsonl/snapshot',
      res.ok === true &&
        res.id?.startsWith('refine_') === true &&
        res.appliedEdits.length === 1 &&
        state.entries.prompt.p1.content === 'C1' &&
        state.refinements.length === 1 &&
        readFileSync(join(dataDir, 'harness', 'refinements.jsonl'), 'utf8').trim().split('\n').length === 1 &&
        readdirSync(snapDir(dataDir)).length === 1,
    )
  }

  // truncated + garbage: nothing written
  {
    const root = mkRoot()
    const dataDir = dataDirOf(root)
    const truncated = await refineHarnessOnce({ completeSimple: async () => ({ text: '{"summary":', stopReason: 'length' }) }, dataDir, { trigger: 't' })
    check('loop: stopReason length → TRUNCATED_JSON_ERROR, no state file', truncated.code === 'TRUNCATED_JSON_ERROR' && !existsSync(join(dataDir, 'harness', 'harness_state.json')))
    const garbage = await refineHarnessOnce({ completeSimple: async () => ({ text: 'hello world', stopReason: 'stop' }) }, dataDir, { trigger: 't' })
    check('loop: garbage → INVALID_JSON, no state file', garbage.code === 'INVALID_JSON' && !existsSync(join(dataDir, 'harness', 'harness_state.json')))
  }

  // C: a non-derivable skill id is skipped with ONE log line; the refinement
  // itself still succeeds (mirror is best-effort, state stays the SoR).
  {
    const root = mkRoot()
    const dataDir = dataDirOf(root)
    const warns = []
    const origWarn = console.warn
    console.warn = (...a) => warns.push(a.map(String).join(' '))
    let res
    try {
      res = await refineHarnessOnce(
        { completeSimple: async () => ({ text: proposalJSON([{ action: 'create', kind: 'skill', id: '...', title: 'Bad', content: '# nope\n' }]), stopReason: 'stop' }) },
        dataDir,
        { trigger: 't' },
      )
    } finally {
      console.warn = origWarn
    }
    const state = await loadHarnessState(dataDir)
    const mirrorLogs = warns.filter((w) => w.includes('evolution mirror failed'))
    check(
      'loop: non-derivable skill id is skipped with one log, refinement still ok',
      res.ok === true && !!state.entries.skill['...'] && mirrorLogs.length === 1 && mirrorLogs[0].includes('invalid skill id'),
    )
  }

  // baseline conflict (TOCTOU)
  {
    const root = mkRoot()
    const dataDir = dataDirOf(root)
    const st = emptyState()
    st.entries.prompt.p1 = mkEntry('prompt', 'p1', 'old')
    await saveHarnessState(dataDir, st)
    const file = join(dataDir, 'harness', 'harness_state.json')
    const llm = { completeSimple: async () => { await new Promise((r) => setTimeout(r, 10)); writeFileSync(file, JSON.stringify(mkState({ prompt: { p1: mkEntry('prompt', 'p1', 'new') } }), null, 2)); return { text: proposalJSON([{ action: 'update', kind: 'prompt', id: 'p1', title: 'P1b', content: 'C1b' }]), stopReason: 'stop' } } }
    const res = await refineHarnessOnce(llm, dataDir, { trigger: 't' })
    check('loop: baseline conflict → BASELINE_CONFLICT', res.ok === false && res.code === 'BASELINE_CONFLICT')
  }

  // rollback of an update
  {
    const root = mkRoot()
    const dataDir = dataDirOf(root)
    const st = emptyState()
    st.entries.prompt.px = mkEntry('prompt', 'px', 'old')
    await saveHarnessState(dataDir, st)
    const res = await refineHarnessOnce({ completeSimple: async () => ({ text: proposalJSON([{ action: 'update', kind: 'prompt', id: 'px', title: 'Px', content: 'new' }]), stopReason: 'stop' }) }, dataDir, { trigger: 't' })
    const before = (await loadHarnessState(dataDir)).entries.prompt.px.content
    const rb = await rollbackRefinement(dataDir, res.id)
    const restored = (await loadHarnessState(dataDir)).entries.prompt.px.content
    const missing = await rollbackRefinement(dataDir, 'nope')
    check('loop: rollback restores baseline + lists id', rb.ok === true && rb.rolledBack.includes('prompt:px') && before === 'new' && restored === 'old')
    check('loop: rollback missing snapshot → SNAPSHOT_NOT_FOUND', missing.ok === false && missing.code === 'SNAPSHOT_NOT_FOUND')
  }

  // reviewAutoRefine gate
  {
    const root = mkRoot()
    const dataDir = dataDirOf(root)
    const yes = await reviewAutoRefine({ completeSimple: async () => ({ text: JSON.stringify({ shouldRefine: true, rationale: 'r', instructions: 'i' }), stopReason: 'stop' }) }, 't', 's')
    const no = await reviewAutoRefine({ completeSimple: async () => ({ text: 'nope', stopReason: 'stop' }) }, 't', 's')
    check('loop: reviewAutoRefine parses true / garbage → null', yes !== null && yes.shouldRefine === true && no === null)
    check('loop: reviewAutoRefine stopReason length → null', (await reviewAutoRefine({ completeSimple: async () => ({ text: '{"shouldRefine":true}', stopReason: 'length' }) }, 't', 's')) === null)
  }

  // memory create with the host-service-shaped executor
  {
    const root = mkRoot()
    const dataDir = dataDirOf(root)
    const store = new Map()
    const memoryOps = { execute: async (ops) => fakeMemoryService(store)({ op: 'execute', ops }), restore: async (files) => fakeMemoryService(store)({ op: 'restore', files }), readTarget: async (t) => store.get(t) ?? '' }
    const llm = { completeSimple: async () => ({ text: proposalJSON([{ action: 'create', kind: 'memory', id: '', target: 'user', content: 'Cmem' }]), stopReason: 'stop' }), memoryOps }
    const res = await refineHarnessOnce(llm, dataDir, { trigger: 't' })
    const snapFile = readdirSync(snapDir(dataDir))[0]
    const snap = JSON.parse(readFileSync(join(snapDir(dataDir), snapFile), 'utf8'))
    check('loop: memory refine ok, appliedMemoryOps, snapshot preContent + postHash', res.ok === true && res.appliedMemoryOps.length === 1 && snap.memoryFiles.user === '' && typeof snap.memoryHashes.user === 'string')
    check('loop: memory refine leaves harness entries empty', Object.keys((await loadHarnessState(dataDir)).entries.prompt).length === 0)
  }

  // executor errors → MEMORY_OP_FAILED + restore called
  {
    const root = mkRoot()
    const dataDir = dataDirOf(root)
    const restored = []
    const memoryOps = {
      execute: async () => ({ ok: false, applied: [], errors: ['boom'], files: { user: { preContent: '', preHash: sha256Hex(''), postHash: sha256Hex('x') } } }),
      restore: async (files) => restored.push(...Object.keys(files)),
      readTarget: async () => '',
    }
    const res = await refineHarnessOnce({ completeSimple: async () => ({ text: proposalJSON([{ action: 'create', kind: 'memory', id: '', target: 'user', content: 'C' }]), stopReason: 'stop' }), memoryOps }, dataDir, { trigger: 't' })
    check('loop: memory executor failure → MEMORY_OP_FAILED + restore', res.ok === false && res.code === 'MEMORY_OP_FAILED' && restored.includes('user'))
  }

  // no executor → E_NOT_WIRED
  {
    const root = mkRoot()
    const dataDir = dataDirOf(root)
    const res = await refineHarnessOnce({ completeSimple: async () => ({ text: proposalJSON([{ action: 'create', kind: 'memory', id: '', target: 'user', content: 'C' }]), stopReason: 'stop' }) }, dataDir, { trigger: 't' })
    check('loop: memory edit without executor → E_NOT_WIRED', res.ok === false && res.code === 'E_NOT_WIRED')
  }

  // rollback memory hash guard + restore
  {
    const root = mkRoot()
    const dataDir = dataDirOf(root)
    const store = new Map()
    const memoryOps = { execute: async (ops) => fakeMemoryService(store)({ op: 'execute', ops }), restore: async (files) => fakeMemoryService(store)({ op: 'restore', files }), readTarget: async (t) => store.get(t) ?? '' }
    const llm = { completeSimple: async () => ({ text: proposalJSON([{ action: 'create', kind: 'memory', id: '', target: 'user', content: 'Cmem' }]), stopReason: 'stop' }), memoryOps }
    const res = await refineHarnessOnce(llm, dataDir, { trigger: 't' })
    store.set('user', 'tampered')
    const guard = await rollbackRefinement(dataDir, res.id, memoryOps)
    check('loop: rollback memory hash guard blocks tampered restore', guard.ok === false && guard.code === 'MEMORY_CHANGED_SINCE_REFINE' && store.get('user') === 'tampered')

    const root2 = mkRoot()
    const dataDir2 = dataDirOf(root2)
    const store2 = new Map()
    const memoryOps2 = { execute: async (ops) => fakeMemoryService(store2)({ op: 'execute', ops }), restore: async (files) => fakeMemoryService(store2)({ op: 'restore', files }), readTarget: async (t) => store2.get(t) ?? '' }
    const res2 = await refineHarnessOnce({ completeSimple: async () => ({ text: proposalJSON([{ action: 'create', kind: 'memory', id: '', target: 'user', content: 'C2' }]), stopReason: 'stop' }), memoryOps: memoryOps2 }, dataDir2, { trigger: 't' })
    const rb2 = await rollbackRefinement(dataDir2, res2.id, memoryOps2)
    check('loop: rollback memory ok restores preContent', rb2.ok === true && store2.get('user') === '')
  }

  // conflict aborts before memory execute
  {
    const root = mkRoot()
    const dataDir = dataDirOf(root)
    const st = emptyState()
    st.entries.prompt.p1 = mkEntry('prompt', 'p1', 'old')
    await saveHarnessState(dataDir, st)
    const file = join(dataDir, 'harness', 'harness_state.json')
    let execCalled = 0
    let restoreCalled = 0
    const store = new Map()
    const base = fakeMemoryService(store)
    const memoryOps = {
      execute: async (ops) => { execCalled++; return base({ op: 'execute', ops }) },
      restore: async (files) => { restoreCalled++; return base({ op: 'restore', files }) },
      readTarget: async (t) => store.get(t) ?? '',
    }
    const llm = { completeSimple: async () => { await new Promise((r) => setTimeout(r, 10)); writeFileSync(file, JSON.stringify(mkState({ prompt: { p1: mkEntry('prompt', 'p1', 'new') } }), null, 2)); return { text: proposalJSON([
      { action: 'update', kind: 'prompt', id: 'p1', title: 'P1b', content: 'C1b' },
      { action: 'create', kind: 'memory', id: '', target: 'user', content: 'Cmem' },
    ]), stopReason: 'stop' } }, memoryOps }
    const res = await refineHarnessOnce(llm, dataDir, { trigger: 't' })
    check('loop: baseline conflict aborts before memory execute', res.code === 'BASELINE_CONFLICT' && execCalled === 0 && restoreCalled === 0 && store.size === 0)
  }

  // evolution materialization + rollback reconcile
  {
    const root = mkRoot()
    const dataDir = dataDirOf(root)
    const res = await refineHarnessOnce({ completeSimple: async () => ({ text: proposalJSON([
      { action: 'create', kind: 'skill', id: 'evo-skill', title: 'Evo', content: '---\nname: evo-skill\ndescription: d\n---\nbody' },
      { action: 'create', kind: 'subagent', id: 'evo-sub', title: 'Sub', content: 'instructions here' },
    ]), stopReason: 'stop' }) }, dataDir, { trigger: 't' })
    const skFile = join(evolutionSkillsRoot(dataDir), 'evo-skill', 'SKILL.md')
    const suFile = join(evolutionSubagentsRoot(dataDir), 'evo-sub', 'AGENT.md')
    const mirrored =
      res.ok === true &&
      splitDocFrontmatter(readFileSync(skFile, 'utf8')).keys.get('description') === 'd' &&
      readFileSync(suFile, 'utf8').includes('## Instructions')
    const rb = await rollbackRefinement(dataDir, res.id)
    check('loop: skill/subagent mirrored into data/evolution', mirrored)
    check('loop: rollback removes created mirrors', rb.ok === true && !existsSync(join(evolutionSkillsRoot(dataDir), 'evo-skill')) && !existsSync(join(evolutionSubagentsRoot(dataDir), 'evo-sub')))
  }

  // update rollback restores mirror content
  {
    const root = mkRoot()
    const dataDir = dataDirOf(root)
    const st = emptyState()
    st.entries.subagent.su1 = mkEntry('subagent', 'su1', 'old body')
    await saveHarnessState(dataDir, st)
    const res = await refineHarnessOnce({ completeSimple: async () => ({ text: proposalJSON([{ action: 'update', kind: 'subagent', id: 'su1', title: 'S1', content: 'new body' }]), stopReason: 'stop' }) }, dataDir, { trigger: 't' })
    const suFile = join(evolutionSubagentsRoot(dataDir), 'su1', 'AGENT.md')
    const hadNew = readFileSync(suFile, 'utf8').includes('new body')
    await rollbackRefinement(dataDir, res.id)
    check('loop: mirror update rollback restores old body', hadNew && readFileSync(suFile, 'utf8').includes('old body'))
  }
}

// ════════════════════════════════════════════════════════════════════
// 6. pi-extension surface
// ════════════════════════════════════════════════════════════════════
async function testPiExtension() {
  const root = mkRoot()
  const { api, calls } = makeApi(root)
  const defs = createHarnessToolDefs(api)
  check('ext: 7 tool defs with host names', defs.length === 7 && defs.map((d) => d.name).join(',') === HARNESS_TOOL_NAMES.join(','))
  check(
    'ext: labels + parameter schemas present',
    defs.every((d) => typeof d.label === 'string' && d.label.length > 0 && d.parameters?.type === 'object' && typeof d.execute === 'function'),
  )
  check('ext: harness_upsert kind enum uses anyOf consts', defs.find((d) => d.name === 'harness_upsert').parameters.properties.kind.anyOf.length === 4)

  const listText = await executeHarnessTool('harness_list', {}, makePackCtx(api))
  check('ext: harness_list returns JSON with entries', (() => { const v = JSON.parse(listText); return Array.isArray(v.entries) && Array.isArray(v.refinements) })())
  await executeHarnessTool('harness_upsert', { kind: 'prompt', title: 'PT', content: 'pc' }, makePackCtx(api))
  const getText = await executeHarnessTool('harness_get', { kind: 'prompt', id: 'pt' }, makePackCtx(api))
  check('ext: harness_upsert/get round-trip', JSON.parse(getText).content === 'pc')
  check('ext: harness_get missing → "not found"', (await executeHarnessTool('harness_get', { kind: 'prompt', id: 'nope' }, makePackCtx(api))) === 'not found')
  check('ext: harness_remove returns envelope string', (await executeHarnessTool('harness_remove', { kind: 'prompt', id: 'pt' }, makePackCtx(api))) === 'removed prompt:pt')
  check('ext: unknown tool → error string', (await executeHarnessTool('nope', {}, makePackCtx(api))) === 'Error: unknown tool: nope')

  // memory: no host service → probe fails → E_NOT_WIRED
  let memErr = null
  try {
    await executeHarnessTool('harness_upsert', { kind: 'memory', title: 'm', content: 'c', target: 'user' }, makePackCtx(api))
  } catch (err) {
    memErr = err.message
  }
  check('ext: memory upsert without host service → E_NOT_WIRED', memErr !== null && /E_NOT_WIRED/.test(memErr) && calls.hostCall.some((c) => c.name === 'memoryOps' && c.args.op === 'probe'))

  // memory with host service
  {
    const store = new Map()
    const withMem = makeApi(root, { memory: fakeMemoryService(store) })
    const text = await executeHarnessTool('harness_upsert', { kind: 'memory', title: 'm', content: 'fact', target: 'user' }, makePackCtx(withMem.api))
    check('ext: memory upsert via host service returns entry', JSON.parse(text).id === 'user' && store.get('user') === 'fact')
    const listMem = JSON.parse(await executeHarnessTool('harness_list', { kind: 'memory' }, makePackCtx(withMem.api)))
    check('ext: harness_list kind=memory reports counts', listMem.memory.note === 'user:1 memory:0 failure:0')
  }

  // child LLM adapter
  {
    const childCalls = []
    const okApi = makeApi(root, {
      createChildSession: async (opts) => {
        childCalls.push(opts)
        return { done: Promise.resolve({ ok: true, text: 'CHILD-OUT' }), dispose: () => childCalls.push('disposed'), abort: async () => {}, steer: async () => {} }
      },
    })
    const out = await makeChildLlm(okApi.api).completeSimple('SYS', ['USER'])
    check('ext: child LLM prompt carries system+user, returns text, disposes', out.text === 'CHILD-OUT' && childCalls[0].prompt.includes('SYS') && childCalls[0].prompt.includes('USER') && childCalls.includes('disposed'))
    const failApi = makeApi(root, { createChildSession: async () => ({ done: Promise.resolve({ ok: false, text: '', error: 'cancelled' }), dispose: () => {} }) })
    let threw = false
    try {
      await makeChildLlm(failApi.api).completeSimple('S', ['U'])
    } catch (err) {
      threw = /cancelled/.test(err.message)
    }
    check('ext: child LLM failure surfaces the child error', threw)
    let noChild = false
    try {
      await makeChildLlm({ hostCall: async () => {}, log: () => {} }).completeSimple('S', ['U'])
    } catch (err) {
      noChild = /E_NOT_WIRED/.test(err.message)
    }
    check('ext: child LLM without createChildSession → E_NOT_WIRED', noChild)
  }

  // prompt hook
  {
    const hookRoot = mkRoot()
    const { api: hookApi } = makeApi(hookRoot)
    await executeHarnessTool('harness_upsert', { kind: 'prompt', title: 'Note', content: 'remember this' }, makePackCtx(hookApi))
    await writeEvolutionSubagent(hookApi.dataDir, 'helper', 'Helper', 'help out')
    const res = await appendHarnessNotes(hookApi, { systemPrompt: 'BASE' })
    check(
      'ext: before_agent_start appends notes + subagents after base',
      res.systemPrompt.startsWith('BASE') &&
        res.systemPrompt.includes('## Harness Prompt Notes') &&
        res.systemPrompt.includes('## Evolution Subagents') &&
        res.systemPrompt.indexOf('## Harness Prompt Notes') < res.systemPrompt.indexOf('## Evolution Subagents'),
    )
    const emptyRes = await appendHarnessNotes(hookApi, { systemPrompt: 'BASE' })
    check('ext: hook no-ops when notes+subagents present (idempotence guard: still appended once per call)', emptyRes.systemPrompt.includes('## Harness Prompt Notes'))

    const fresh = makeApi(mkRoot())
    check('ext: hook with empty state returns undefined', (await appendHarnessNotes(fresh.api, { systemPrompt: 'X' })) === undefined)
  }

  // createPiExtensions shape
  {
    const factory = createPiExtensions(api)
    const registered = []
    const handlers = []
    const pi = { registerTool: (t) => registered.push(t.name), on: (evt, fn) => handlers.push({ evt, fn }) }
    factory.selfImprove[0](pi)
    check('ext: factory registers all 7 tools + before_agent_start', registered.join(',') === HARNESS_TOOL_NAMES.join(',') && handlers.some((h) => h.evt === 'before_agent_start'))
    const hookRes = await handlers.find((h) => h.evt === 'before_agent_start').fn({ systemPrompt: 'BASE' })
    check('ext: registered hook returns undefined or appended prompt', hookRes === undefined || hookRes.systemPrompt.startsWith('BASE'))
    check('ext: capability object keys exactly {selfImprove}', Object.keys(createPiExtensions(api)).join(',') === 'selfImprove')
  }

  // FIX 9: resident session — two consecutive createPiExtensions calls over one
  // session; the SECOND run's api must win at tool-call time (fresh
  // createChildSession/signal/model, not run 1's dead run api).
  {
    const resRoot = mkRoot()
    const run1 = makeApi(resRoot)
    run1.api.sessionId = 'sess-resident-evolution'
    const run1ChildCalls = []
    run1.api.createChildSession = async (opts) => {
      run1ChildCalls.push(opts)
      throw new Error('run 1 api used')
    }
    const ext1 = createPiExtensions(run1.api)
    const reg1 = new Map()
    ext1.selfImprove[0]({ registerTool: (t) => reg1.set(t.name, t), on: () => {} })

    const run2 = makeApi(resRoot)
    run2.api.sessionId = 'sess-resident-evolution'
    const run2ChildOpts = []
    run2.api.createChildSession = async (opts) => {
      run2ChildOpts.push(opts)
      return {
        done: Promise.resolve({
          ok: true,
          text: proposalJSON([{ action: 'create', kind: 'prompt', id: 'r2p', title: 'Run2', content: 'C' }]),
        }),
        dispose: () => {},
      }
    }
    createPiExtensions(run2.api)

    check('ext: registry resolves the second run api for the session', apiForRun('sess-resident-evolution') === run2.api)

    let parsed = null
    try {
      const res = await reg1.get('harness_refine').execute('call-1', { instructions: 'prefer run 2' })
      parsed = JSON.parse(res.content[0].text)
    } catch (err) {
      parsed = { ok: false, error: err instanceof Error ? err.message : String(err) }
    }
    check(
      'ext: resident refine routes through the CURRENT run api (run-2 child used, run-1 untouched)',
      parsed.ok === true && run2ChildOpts.length === 1 && run1ChildCalls.length === 0,
    )
  }

  // G: refine after a model switch. Run 1 was stopped, so the api the tool
  // originally ran under has a dead child session ('cancelled'). Run 2 switched
  // the model and bound a fresh api. The LLM bridge resolves the api PER
  // ATTEMPT, so a cancelled child retries once on the CURRENT run api/model
  // instead of failing the refine.
  {
    const resRoot = mkRoot()

    const runA = makeApi(resRoot)
    runA.api.sessionId = 'sess-model-switch'
    const runAChildCalls = []
    runA.api.createChildSession = async (opts) => {
      runAChildCalls.push(opts)
      return { done: Promise.resolve({ ok: false, error: 'cancelled' }), dispose: () => {} }
    }

    // run 2: different model/runtime (the switch). Its child answers a proposal.
    const runB = makeApi(resRoot)
    runB.api.sessionId = 'sess-model-switch'
    runB.api.model = 'model-B'
    const runBChildOpts = []
    runB.api.createChildSession = async (opts) => {
      runBChildOpts.push(opts)
      return {
        done: Promise.resolve({
          ok: true,
          text: proposalJSON([{ action: 'create', kind: 'prompt', id: 'pB', title: 'PB', content: 'CB' }]),
        }),
        dispose: () => {},
      }
    }

    // First resolution = run 1's api (the stale binding); retry resolution =
    // run 2's api (the switched model).
    let resolutions = 0
    const ctx = { ...makePackCtx(runA.api), resolveApi: () => (++resolutions === 1 ? runA.api : runB.api) }

    const logs = []
    const origWarn = console.warn
    console.warn = (...a) => logs.push(a.map(String).join(' '))
    let parsed = null
    try {
      const res = await executeHarnessTool('harness_refine', { instructions: 'after switch' }, ctx)
      parsed = JSON.parse(res)
    } catch (err) {
      parsed = { ok: false, error: err instanceof Error ? err.message : String(err) }
    } finally {
      console.warn = origWarn
    }
    check(
      'ext: refine survives a stale (cancelled) run api and retries on the switched model api',
      parsed.ok === true &&
        runAChildCalls.length === 1 &&
        runBChildOpts.length === 1 &&
        logs.some((l) => l.includes('retrying once on the current run')),
    )

    // No newer api to retry on → the cancelled failure propagates (fail-closed,
    // exactly one attempt; the LLM bridge never loops).
    const soloRoot = mkRoot()
    const soloApi = makeApi(soloRoot)
    soloApi.api.sessionId = 'sess-solo'
    let soloCalls = 0
    soloApi.api.createChildSession = async () => {
      soloCalls++
      return { done: Promise.resolve({ ok: false, error: 'cancelled' }), dispose: () => {} }
    }
    const soloLlm = makeChildLlm(() => soloApi.api)
    let soloErr = ''
    try {
      await soloLlm.completeSimple('sys', ['user'])
    } catch (err) {
      soloErr = err instanceof Error ? err.message : String(err)
    }
    check('ext: cancelled child without a newer api fails after one attempt', soloCalls === 1 && /cancelled/.test(soloErr))
  }

  // TASK E: the run-api registry is pruned on agent_settled — a long-lived
  // process must not retain one api (and its run-scoped emitEvent closure) per
  // session forever. Each cycle binds a fresh session; settle must drop it.
  {
    const settleRoot = mkRoot()
    const settleHandlers = []
    const piSettle = {
      registerTool: () => {},
      on: (evt, fn) => {
        if (evt === 'agent_settled') settleHandlers.push(fn)
      },
    }
    let bound = 0
    let pruned = 0
    for (let i = 1; i <= 3; i++) {
      const sessionId = `sess-settle-${i}`
      const run = makeApi(settleRoot)
      run.api.sessionId = sessionId
      createPiExtensions(run.api).selfImprove[0](piSettle)
      if (apiForRun(sessionId) === run.api) bound++
      await settleHandlers[settleHandlers.length - 1]()
      if (apiForRun(sessionId) == null) pruned++
    }
    check(
      'ext: N settle cycles bind then prune the run api (registry does not grow)',
      bound === 3 && pruned === 3,
    )
    check('ext: lastApi cleared after settle (session-less lookups fail closed)', apiForRun(null) == null)
  }
}

// ════════════════════════════════════════════════════════════════════
// 7. backend services (UI surface)
// ════════════════════════════════════════════════════════════════════
async function testBackend() {
  const root = mkRoot()
  const dataDir = dataDirOf(root)
  const services = {}
  let hostCallName = null
  const bridge = {
    slug: 'evolution',
    host: { call: async (name) => { hostCallName = name; throw new Error(`denied: '${name}'`) } },
    registerService: (name, fn) => { services[name] = fn },
  }
  registerBackend(bridge)
  check(
    'backend: registers setDataRoot + 5 harness services + refineOnce',
    ['setDataRoot', 'harnessStats', 'harnessEntries', 'harnessRefinements', 'harnessRemove', 'harnessRollback', 'refineOnce'].every((n) => typeof services[n] === 'function'),
  )
  await services.setDataRoot({ root })

  await upsertHarnessOp(makeDeps(dataDir, root), { kind: 'prompt', title: 'B', content: 'bc' })
  const stats = await services.harnessStats({})
  check('backend: harnessStats counts', stats.counts.prompt === 1 && stats.counts.skill === 0 && stats.counts.subagent === 0 && stats.totalRefinements === 0)
  const entries = await services.harnessEntries({})
  check('backend: harnessEntries returns the three arrays', Array.isArray(entries.prompt) && entries.prompt[0].id === 'b' && Array.isArray(entries.skill) && Array.isArray(entries.subagent))
  const refs = await services.harnessRefinements({ limit: 5 })
  check('backend: harnessRefinements default/empty list', Array.isArray(refs.refinements) && refs.refinements.length === 0)
  let limitErr = ''
  try {
    await services.harnessRefinements({ limit: 999 })
  } catch (err) {
    limitErr = err.message
  }
  check('backend: harnessRefinements invalid limit throws', /limit:/.test(limitErr))

  let kindErr = ''
  try {
    await services.harnessRemove({ kind: 'memory', id: 'x' })
  } catch (err) {
    kindErr = err.message
  }
  check('backend: harnessRemove rejects non-deletable kind', /kind:/.test(kindErr))
  const removed = await services.harnessRemove({ kind: 'prompt', id: 'b' })
  check('backend: harnessRemove deletes + returns removed:true', removed.removed === true && (await services.harnessStats({})).counts.prompt === 0)

  let rbErr = ''
  try {
    await services.harnessRollback({ refinementId: 'nope' })
  } catch (err) {
    rbErr = err.message
  }
  check('backend: harnessRollback SNAPSHOT_NOT_FOUND → 未找到该细化快照', rbErr === '未找到该细化快照')
  check('backend: rollback probed the memoryOps host service', hostCallName === 'memoryOps')

  // ── cross-pack auto-refine seam (memory pack → host → this service) ──
  check('backend: refineOnce probe returns ok without an LLM', (await services.refineOnce({ op: 'probe' })).ok === true)
  const noLlm = await services.refineOnce({ op: 'run', trajectory: 't', trigger: 'auto-refine' })
  check('backend: refineOnce run without LLM → E_NOT_WIRED (never throws)', noLlm.ok === false && noLlm.code === 'E_NOT_WIRED')

  let declineCalls = 0
  const declined = await services.refineOnce({
    op: 'run',
    trajectory: 'trajectory text',
    trigger: 'auto-refine',
    completeSimple: async () => {
      declineCalls++
      return { text: JSON.stringify({ shouldRefine: false, rationale: 'not yet' }), stopReason: 'stop' }
    },
  })
  check(
    'backend: refineOnce gates on shouldRefine === false (one LLM call, no refine)',
    declined.ok === true &&
      declined.refined === false &&
      declined.gate === 'declined' &&
      declineCalls === 1 &&
      (await services.harnessStats({})).totalRefinements === 0,
  )

  let approveCalls = 0
  const approved = await services.refineOnce({
    op: 'run',
    trajectory: 'trajectory text',
    trigger: 'auto-refine',
    completeSimple: async () => {
      approveCalls++
      if (approveCalls === 1) {
        return { text: JSON.stringify({ shouldRefine: true, rationale: 'worth it', instructions: 'add p' }), stopReason: 'stop' }
      }
      return { text: proposalJSON([{ action: 'create', kind: 'prompt', id: 'auto1', title: 'Auto', content: 'AC' }]), stopReason: 'stop' }
    },
  })
  const afterApprove = await services.harnessStats({})
  check(
    'backend: refineOnce approved → runs refineHarnessOnce',
    approved.ok === true &&
      approved.refined === true &&
      approved.id?.startsWith('refine_') === true &&
      approveCalls === 2 &&
      afterApprove.counts.prompt === 1 &&
      afterApprove.totalRefinements === 1,
  )

  const badOp = await services.refineOnce({ op: 'nope' })
  check('backend: refineOnce unknown op → E_BAD_OP', badOp.ok === false && badOp.code === 'E_BAD_OP')
}

// ── run ──
try {
  await testHarnessStore()
  await testEvolutionStore()
  testRefineCore()
  await testHarnessOps()
  await testRefineLoop()
  await testPiExtension()
  await testBackend()
} catch (err) {
  failed++
  failures.push(`unexpected throw: ${err instanceof Error ? err.stack : String(err)}`)
  console.error('FAIL unexpected throw:', err)
} finally {
  for (const r of ROOTS) rmSync(r, { recursive: true, force: true })
}

if (failed === 0) {
  console.log(`OK evolution.selfcheck (${passed} assertions)`)
  process.exit(0)
}
console.log(`FAILED ${failed} of ${passed + failed} assertions`)
for (const f of failures) console.log('  -', f)
process.exit(1)
