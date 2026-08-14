#!/usr/bin/env node
/**
 * harnessStore selfcheck — run:
 *   node apps/desktop/src/main/agent/harness/harnessStore.selfcheck.mjs
 * (imports sibling .ts via Node typeless ESM)
 */
import {
  mkdtempSync,
  rmSync,
  writeFileSync,
  readFileSync,
  readdirSync,
  existsSync,
  statSync,
} from 'node:fs'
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
} from './harnessStore.ts'

function assert(cond, label) {
  if (!cond) throw new Error(`assertion failed: ${label}`)
  console.log('PASS:', label)
}

async function run(dataRoot) {
  const harnessDir = join(dataRoot, 'agent', 'harness')
  const harnessFile = join(harnessDir, 'harness_state.json')

  // 1. emptyState on missing dir; load → empty
  const empty = await loadHarnessState(dataRoot)
  assert(empty.schema === 1, 'load on missing dir → emptyState')
  assert(Object.keys(empty.entries.prompt).length === 0, 'empty entries.prompt')
  assert(Array.isArray(empty.refinements) && empty.refinements.length === 0, 'empty refinements')

  // 1b. sha256Hex known constant
  assert(
    sha256Hex('abc') === 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    'sha256Hex(abc) matches known digest',
  )

  // 2. save → load round-trip
  const state = emptyState()
  state.entries.prompt['prompt:test'] = {
    id: 'prompt:test',
    kind: 'prompt',
    title: 'T',
    content: 'c',
    path: 'behavior',
    scope: 'global',
    source: 'user',
    created_at: '2026-01-01T00:00:00.000Z',
    updated_at: '2026-01-01T00:00:00.000Z',
    version: 1,
  }
  state.refinements.push({
    id: 'refine_1',
    trigger: 't',
    changes: ['create prompt:x'],
    evidence: 'e',
    outcome: 'o',
    created_at: '2026-01-01T00:00:00.000Z',
  })
  const saved = await saveHarnessState(dataRoot, state)
  assert(saved.ok === true, 'save returns { ok: true }')
  const loaded = await loadHarnessState(dataRoot)
  assert(loaded.entries.prompt['prompt:test']?.content === 'c', 'save→load preserves entry')
  assert(loaded.refinements.length === 1, 'save→load preserves refinements')

  // 3. corrupt file → renamed + emptyState, next save writes fresh
  writeFileSync(harnessFile, 'not json')
  const corrupt = await loadHarnessState(dataRoot)
  assert(
    corrupt.schema === 1 && Object.keys(corrupt.entries.prompt).length === 0,
    'corrupt file → emptyState, no throw',
  )
  const corruptFiles = readdirSync(harnessDir).filter((f) =>
    f.startsWith('harness_state.json.corrupt-'),
  )
  assert(corruptFiles.length === 1, 'corrupt file renamed to exactly one *.corrupt-*')
  assert(existsSync(harnessFile) === false, 'original file removed after corrupt rename')
  const savedAfterCorrupt = await saveHarnessState(dataRoot, state)
  assert(
    savedAfterCorrupt.ok === true && existsSync(harnessFile),
    'save after corrupt rename writes fresh harness_state.json',
  )

  // 4. writeSnapshot → readSnapshot round-trip (with memoryHashes)
  const hashes = { 'a.md': sha256Hex('hello') }
  await writeSnapshot(dataRoot, 'refine_1', {
    state,
    memoryFiles: { 'a.md': 'hello' },
    memoryHashes: hashes,
  })
  const snap = await readSnapshot(dataRoot, 'refine_1')
  assert(snap !== null && snap.memoryFiles['a.md'] === 'hello', 'snapshot round-trip')
  assert(
    snap !== null && snap.memoryHashes['a.md'] === sha256Hex('hello'),
    'snapshot preserves memoryHashes',
  )
  assert(
    snap !== null && snap.state.entries.prompt['prompt:test'].content === 'c',
    'snapshot state preserved',
  )
  assert((await readSnapshot(dataRoot, 'nope')) === null, 'readSnapshot missing → null')

  // 4b. forward compat: snapshot written without memoryHashes → read as {}
  await writeSnapshot(dataRoot, 'refine_nohash', { state, memoryFiles: {} })
  const snapNoHash = await readSnapshot(dataRoot, 'refine_nohash')
  assert(
    snapNoHash !== null && Object.keys(snapNoHash.memoryHashes).length === 0,
    'readSnapshot tolerates missing memoryHashes → {}',
  )

  // 4c. corrupt snapshot state → readSnapshot null (never rolls back garbage)
  writeFileSync(
    join(harnessDir, 'snapshots', 'refine_bad.json'),
    JSON.stringify({ state: { schema: 2, entries: 'nope', refinements: [] }, memoryFiles: {} }),
  )
  assert(
    (await readSnapshot(dataRoot, 'refine_bad')) === null,
    'readSnapshot rejects invalid state → null',
  )

  // 5. _syncFromDisk mtime sync
  await saveHarnessState(dataRoot, state)
  const c0 = await _syncFromDisk(dataRoot, null)
  assert(c0.mtimeMs > 0, 'cache null → reloads, mtime > 0')
  assert(c0.state.refinements.length === 1, 'sync reload returns state')
  const cached = await _syncFromDisk(dataRoot, c0)
  assert(cached === c0, 'unchanged mtime → returns cached state')

  await new Promise((r) => setTimeout(r, 2))
  const state2 = emptyState()
  state2.entries.skill['custom/x'] = {
    id: 'skill:custom/x',
    kind: 'skill',
    title: 'S',
    content: 'sc',
    path: 'custom/x',
    scope: 'global',
    source: 'system',
    created_at: '2026-01-02T00:00:00.000Z',
    updated_at: '2026-01-02T00:00:00.000Z',
    version: 1,
  }
  await saveHarnessState(dataRoot, state2)
  const c1 = await _syncFromDisk(dataRoot, c0)
  assert(c1.mtimeMs !== c0.mtimeMs, 'after save, mtime differs')
  assert(c1.state.entries.skill['custom/x'] !== undefined, 'reload returns new state')
  assert(
    c1.mtimeMs === statSync(harnessFile).mtimeMs,
    '_syncFromDisk stale cache reloads, mtime matches disk',
  )

  // 6. recordRefinement appends; second append keeps both lines parseable
  await recordRefinement(dataRoot, {
    id: 'r1',
    trigger: 't1',
    changes: [],
    evidence: '',
    outcome: '',
    created_at: '2026-01-01T00:00:00.000Z',
  })
  await recordRefinement(dataRoot, {
    id: 'r2',
    trigger: 't2',
    changes: [],
    evidence: '',
    outcome: '',
    created_at: '2026-01-02T00:00:00.000Z',
  })
  const lines = readFileSync(
    join(dataRoot, 'agent', 'harness', 'refinements.jsonl'),
    'utf8',
  ).trim().split('\n')
  assert(lines.length === 2, 'recordRefinement appends two lines')
  assert(JSON.parse(lines[0]).id === 'r1' && JSON.parse(lines[1]).id === 'r2', 'both lines parseable')

  // 7. TOCTOU guard: external change between load and save blocks the write
  await saveHarnessState(dataRoot, state)
  await loadHarnessState(dataRoot)
  await new Promise((r) => setTimeout(r, 5))
  writeFileSync(harnessFile, JSON.stringify({ external: true }))
  const guard = await saveHarnessState(dataRoot, state)
  assert(
    guard.ok === false && guard.code === 'STATE_CHANGED',
    'external change → save returns { ok: false, code: STATE_CHANGED }',
  )
  assert(
    readFileSync(harnessFile, 'utf8').trim() === '{"external":true}',
    'external file content unchanged after blocked save',
  )

  // 8. mtime map is keyed by dataRoot: saving to a different root must not
  //    be blocked by the mtime last loaded from this root.
  await loadHarnessState(dataRoot) // reset this root's mtime after group 7's external write
  const other = mkdtempSync(join(tmpdir(), 'fatiao-harness-selfcheck-other-'))
  try {
    const a1 = await saveHarnessState(dataRoot, state)
    assert(a1.ok === true, 'multi-root: save root A first ok')
    const b1 = await saveHarnessState(other, state)
    assert(b1.ok === true, 'multi-root: save root B ok (fresh root) after A')
    const a2 = await saveHarnessState(dataRoot, state)
    assert(a2.ok === true, 'multi-root: save root A again ok after B')
  } finally {
    rmSync(other, { recursive: true, force: true })
  }
}

const tmp = mkdtempSync(join(tmpdir(), 'fatiao-harness-selfcheck-'))
try {
  await run(tmp)
  console.log('OK harnessStore.selfcheck')
} catch (err) {
  console.error('FAIL:', err instanceof Error ? err.message : String(err))
  process.exit(1)
} finally {
  rmSync(tmp, { recursive: true, force: true })
}
