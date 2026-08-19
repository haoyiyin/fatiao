/**
 * refineLoop: /refine orchestration — reviewAutoRefine, refineHarnessOnce,
 * rollbackRefinement. Composes refineCore (pure parse/validate/apply) with
 * harnessStore (atomic state/snapshot/jsonl) and an injected LLM.
 *
 * The LLM is injected (RefineLlmDeps.completeSimple) so refineLoop.selfcheck.mjs
 * fakes it. Store/refineCore helpers are imported directly; the selfcheck loads
 * this module through a Node resolve hook that maps extensionless relative
 * imports to `.ts` (same trick harnessTools.selfcheck.mjs uses, but this module
 * needs runtime store imports, so the hook is required).
 */
import type { HarnessState, RefinementResult, SnapshotPayload } from './harnessStore'
import {
  loadHarnessState,
  saveHarnessState,
  _syncFromDisk,
  recordRefinement,
  writeSnapshot,
  readSnapshot,
  deleteSnapshot,
  sha256Hex,
} from './harnessStore'
import {
  AUTO_REFINE_REVIEW_SYSTEM_PROMPT,
  REFINEMENT_SYSTEM_PROMPT,
  extractJsonObject,
  parseProposal,
  validateEdit,
  applyRefinementProposal,
  TRUNCATED_JSON_ERROR,
} from './refineCore'
import type { MemoryOp, AppliedEdit } from './refineCore'
import {
  writeEvolutionSkill,
  writeEvolutionSubagent,
  removeEvolutionEntry,
} from './evolutionStore'

export interface MemoryOpsExecutor {
  execute(ops: MemoryOp[]): Promise<{
    ok: boolean
    applied: string[]
    errors: string[]
    files: Record<string, { preContent: string; preHash: string; postHash: string }>
  }>
  restore(files: Record<string, { preContent: string }>): Promise<void>
  readTarget(target: string): Promise<string>
}

export interface RefineLlmDeps {
  completeSimple: (
    systemPrompt: string,
    userMessages: unknown[],
  ) => Promise<{ text: string; stopReason?: string }>
  memoryOps?: MemoryOpsExecutor
}

export interface AutoRefineReview {
  shouldRefine: boolean
  rationale: string
  instructions: string
}

export interface RefineHarnessResult {
  ok: boolean
  id?: string
  appliedEdits?: string[]
  appliedMemoryOps?: string[]
  code?: string
  message?: string
}

export interface RollbackResult {
  ok: boolean
  rolledBack?: string[]
  code?: string
  message?: string
}

const MAX_REFINEMENTS = 50
const SUMMARY_ENTRY_CAP = 50

// per-process mutex: serialize /refine + rollback so two in-flight passes cannot
// interleave snapshot/save. Cross-process (host vs sandbox worker) residual
// window still relies on mtime/save-abort guards.
let _refineChain: Promise<unknown> = Promise.resolve()
function withRefineLock<T>(fn: () => Promise<T>): Promise<T> {
  const run = _refineChain.then(fn, fn)
  _refineChain = run.catch(() => {})
  return run
}

function refineId(): string {
  return `refine_${Date.now().toString(36)}`
}

function stateSummary(state: HarnessState): string {
  const parts: string[] = []
  for (const kind of ['prompt', 'skill', 'subagent'] as const) {
    const entries = Object.values(state.entries[kind]).slice(0, SUMMARY_ENTRY_CAP)
    parts.push(`${kind} (${entries.length}):`)
    for (const e of entries) parts.push(`- ${e.id}: ${e.title}`)
  }
  return parts.join('\n') || '(empty)'
}

/**
 * Best-effort mirror of applied skill/subagent edits into agent/evolution.
 * Runs AFTER state save succeeds — state stays the source of truth, so a
 * mirror failure is logged, never rolled back.
 */
async function materializeEvolutionEdits(dataRoot: string, applied: AppliedEdit[]): Promise<void> {
  for (const a of applied) {
    if (!a.applied) continue
    const kind = a.edit.kind
    if (kind !== 'skill' && kind !== 'subagent') continue
    try {
      if (a.after) {
        if (kind === 'skill') await writeEvolutionSkill(dataRoot, a.after.id, a.after.content)
        else await writeEvolutionSubagent(dataRoot, a.after.id, a.after.title, a.after.content)
      } else if (kind === 'skill') {
        await removeEvolutionEntry(dataRoot, 'skill', a.edit.id)
      } else {
        await removeEvolutionEntry(dataRoot, 'subagent', a.edit.id)
      }
    } catch (err) {
      console.warn(
        `[refineLoop] evolution mirror failed for ${kind}:${a.edit.id}:`,
        (err as Error).message,
      )
    }
  }
}

/**
 * Rollback reconciliation for agent/evolution mirrors: snapshot entries are
 * rewritten (update/delete-rollback), current-only ids are removed
 * (create-rollback). Best-effort after state save succeeded.
 */
async function reconcileEvolutionMirrors(
  dataRoot: string,
  snapshot: SnapshotPayload,
  currentState: HarnessState,
): Promise<void> {
  for (const kind of ['skill', 'subagent'] as const) {
    const snapshotIds = new Set(Object.keys(snapshot.state.entries[kind]))
    for (const id of snapshotIds) {
      const entry = snapshot.state.entries[kind][id]
      try {
        if (kind === 'skill') await writeEvolutionSkill(dataRoot, id, entry.content)
        else await writeEvolutionSubagent(dataRoot, id, entry.title, entry.content)
      } catch (err) {
        console.warn(`[refineLoop] evolution rollback mirror failed for ${kind}:${id}:`, (err as Error).message)
      }
    }
    for (const id of Object.keys(currentState.entries[kind])) {
      if (snapshotIds.has(id)) continue
      try {
        await removeEvolutionEntry(dataRoot, kind, id)
      } catch (err) {
        console.warn(`[refineLoop] evolution rollback remove failed for ${kind}:${id}:`, (err as Error).message)
      }
    }
  }
}

/**
 * Review gate: approve/reject running /refine at a checkpoint.
 * Returns null on parse failure (fail-open → caller runs legacy path).
 * ponytail: AUTO_REFINE_MAX_OUTPUT_TOKENS (refineCore) must be applied by the
 * deps builder (Step 4b); completeSimple has no per-call maxTokens here.
 */
export async function reviewAutoRefine(
  deps: RefineLlmDeps,
  trajectoryText: string,
  stateSummaryText: string,
): Promise<AutoRefineReview | null> {
  const userContent = [
    'Recent trajectory:',
    '---',
    trajectoryText,
    '---',
    'Current harness state summary:',
    stateSummaryText,
    'Return strict JSON {shouldRefine, rationale, instructions}.',
  ].join('\n')

  const { text, stopReason } = await deps.completeSimple(AUTO_REFINE_REVIEW_SYSTEM_PROMPT, [
    userContent,
  ])
  if (stopReason === 'length') return null

  const parsed = extractJsonObject(text)
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null
  const r = parsed as Record<string, unknown>
  if (typeof r.shouldRefine !== 'boolean') return null

  return {
    shouldRefine: r.shouldRefine,
    rationale: typeof r.rationale === 'string' ? r.rationale : '',
    instructions: typeof r.instructions === 'string' ? r.instructions : '',
  }
}

/**
 * Best-effort discard of this pass's snapshot on abort paths.
 * gcOrphanSnapshots is the safety net when the unlink fails.
 */
async function discardSnapshot(dataRoot: string, id: string): Promise<void> {
  try {
    await deleteSnapshot(dataRoot, id)
  } catch {
    // leave orphan for gcOrphanSnapshots
  }
}

/**
 * One /refine pass: load baseline → propose → validate → snapshot → apply → persist.
 * All-or-nothing: any invalid edit aborts before apply (no partial state).
 */
export function refineHarnessOnce(
  deps: RefineLlmDeps,
  dataRoot: string,
  opts: { instructions?: string; trigger: string },
): Promise<RefineHarnessResult> {
  return withRefineLock(() => refineHarnessOnceInner(deps, dataRoot, opts))
}

async function refineHarnessOnceInner(
  deps: RefineLlmDeps,
  dataRoot: string,
  opts: { instructions?: string; trigger: string },
): Promise<RefineHarnessResult> {
  // 1. baseline = current state snapshot
  const cache = await _syncFromDisk(dataRoot, null)
  const baseline = structuredClone(cache.state)

  // 2. prompt user content
  const recent = baseline.refinements
    .slice(-20)
    .map((r) => `- ${r.id} ${r.trigger}: ${r.changes.join(', ')}`)
    .join('\n')
  const userContent = [
    'Harness state:',
    stateSummary(baseline),
    '',
    'Recent refinements:',
    recent || '(none)',
    '',
    ...(opts.instructions ? ['Instructions:', opts.instructions, ''] : []),
    'Trigger:',
    opts.trigger,
  ].join('\n')

  // 3. LLM propose
  const { text, stopReason } = await deps.completeSimple(REFINEMENT_SYSTEM_PROMPT, [userContent])

  // 4. parse (stopReason === 'length' double-safe alongside parseProposal)
  const parsed = parseProposal(text, stopReason)
  if (!parsed.ok) return { ok: false, code: parsed.error, message: parsed.error }

  // Re-read current state (TOCTOU window spans the LLM call).
  const synced = await _syncFromDisk(dataRoot, cache)
  const currentState = synced.state

  // 5. validate each edit against current state — all-or-nothing
  for (const edit of parsed.proposal.edits) {
    const v = validateEdit(edit, currentState)
    if (!v.ok) return { ok: false, code: 'EDIT_INVALID', message: v.error }
  }

  const id = refineId()

  // 6. snapshot BEFORE apply — memory untouched; memoryFiles/hashes empty.
  let snapshot: SnapshotPayload = {
    state: structuredClone(baseline),
    memoryFiles: {},
    memoryHashes: {},
  }
  await writeSnapshot(dataRoot, id, snapshot)

  const restoreMemoryFromSnapshot = async (): Promise<void> => {
    if (Object.keys(snapshot.memoryFiles).length === 0) return
    if (!deps.memoryOps) return
    const restoreFiles: Record<string, { preContent: string }> = {}
    for (const [target, content] of Object.entries(snapshot.memoryFiles)) {
      restoreFiles[target] = { preContent: content }
    }
    await deps.memoryOps.restore(restoreFiles)
  }

  // 7. apply (pure) → conflict detection BEFORE any memory execute.
  const applied = applyRefinementProposal(parsed.proposal, baseline, currentState)
  if (applied.baselineConflict) {
    // abort path: drop this pass's snapshot, it is never referenced by state
    await discardSnapshot(dataRoot, id)
    return { ok: false, code: 'BASELINE_CONFLICT', message: 'entry changed during planning' }
  }

  // 8. memory edits — execute after conflict resolution; rewrite snapshot with
  // memoryFiles[target]=preContent, memoryHashes[target]=postHash.
  let appliedMemoryOps: string[] = []
  const memoryOps = applied.memoryOps
  if (memoryOps.length > 0) {
    if (!deps.memoryOps) {
      await discardSnapshot(dataRoot, id)
      return { ok: false, code: 'E_NOT_WIRED', message: 'memory executor not wired' }
    }
    const exec = await deps.memoryOps.execute(memoryOps)
    if (!exec.ok) {
      const restoreFiles: Record<string, { preContent: string }> = {}
      for (const [target, f] of Object.entries(exec.files)) {
        restoreFiles[target] = { preContent: f.preContent }
      }
      await deps.memoryOps.restore(restoreFiles)
      await discardSnapshot(dataRoot, id)
      return { ok: false, code: 'MEMORY_OP_FAILED', message: exec.errors.join('; ') }
    }
    appliedMemoryOps = exec.applied
    const memoryFiles: Record<string, string> = {}
    const memoryHashes: Record<string, string> = {}
    for (const [target, f] of Object.entries(exec.files)) {
      memoryFiles[target] = f.preContent
      memoryHashes[target] = f.postHash
    }
    snapshot = { ...snapshot, memoryFiles, memoryHashes }
    await writeSnapshot(dataRoot, id, snapshot)
  }

  // 9. persist applied entries
  const saved = await saveHarnessState(dataRoot, applied.state)
  if (!saved.ok) {
    await restoreMemoryFromSnapshot()
    await discardSnapshot(dataRoot, id)
    return { ok: false, code: 'STATE_CHANGED', message: 'harness state changed on disk' }
  }

  // 10. record the refinement (changes includes memory ops so the Evolution tab shows them)
  const changes = [
    ...applied.applied.filter((a) => a.applied).map((a) => `${a.edit.action} ${a.edit.kind}:${a.edit.id}`),
    ...appliedMemoryOps,
  ]
  const result: RefinementResult = {
    id,
    trigger: opts.trigger,
    changes,
    evidence: parsed.proposal.rationale,
    outcome: parsed.proposal.expectedOutcome,
    created_at: new Date().toISOString(),
  }
  const withRefinement: HarnessState = {
    ...applied.state,
    refinements: [...applied.state.refinements, result].slice(-MAX_REFINEMENTS),
  }
  const saved2 = await saveHarnessState(dataRoot, withRefinement)
  if (!saved2.ok) {
    await restoreMemoryFromSnapshot()
    await discardSnapshot(dataRoot, id)
    return { ok: false, code: 'STATE_CHANGED', message: 'harness state changed on disk' }
  }
  await recordRefinement(dataRoot, result)

  // 11b. materialize applied skill/subagent edits into agent/evolution (mirror)
  await materializeEvolutionEdits(dataRoot, applied.applied)

  // 11. success
  return {
    ok: true,
    id,
    appliedEdits: changes,
    ...(appliedMemoryOps.length ? { appliedMemoryOps } : {}),
  }
}

/**
 * Roll back a refinement to its pre-apply snapshot.
 * No LLM needed. Memory .md restore runs through the injected executor.
 */
export function rollbackRefinement(
  dataRoot: string,
  refinementId: string,
  memoryOps?: MemoryOpsExecutor,
): Promise<RollbackResult> {
  return withRefineLock(() => rollbackRefinementInner(dataRoot, refinementId, memoryOps))
}

async function rollbackRefinementInner(
  dataRoot: string,
  refinementId: string,
  memoryOps?: MemoryOpsExecutor,
): Promise<RollbackResult> {
  const snapshot = await readSnapshot(dataRoot, refinementId)
  if (snapshot === null) return { ok: false, code: 'SNAPSHOT_NOT_FOUND' }

  // 2. hash guard (memory). memoryHashes holds the expected post-apply hash per
  // target; if current .md content no longer matches, the memory target changed
  // since refine — abort before touching anything.
  if (Object.keys(snapshot.memoryHashes).length > 0) {
    if (!memoryOps) return { ok: false, code: 'E_NOT_WIRED', message: 'memory executor not wired' }
    for (const target of Object.keys(snapshot.memoryHashes)) {
      const current = await memoryOps.readTarget(target)
      if (sha256Hex(current) !== snapshot.memoryHashes[target]) {
        return {
          ok: false,
          code: 'MEMORY_CHANGED_SINCE_REFINE',
          message: `memory target ${target} changed since refine`,
        }
      }
    }
    const restoreFiles: Record<string, { preContent: string }> = {}
    for (const [target, content] of Object.entries(snapshot.memoryFiles)) {
      restoreFiles[target] = { preContent: content }
    }
    await memoryOps.restore(restoreFiles)
  }

  // 4. compute rolledBack BEFORE overwrite: ids in snapshot differing from current
  const currentState = await loadHarnessState(dataRoot)
  const rolledBack: string[] = []
  for (const kind of ['prompt', 'skill', 'subagent'] as const) {
    for (const id of Object.keys(snapshot.state.entries[kind])) {
      const before = snapshot.state.entries[kind][id]
      const now = currentState.entries[kind][id]
      if (now === undefined || JSON.stringify(before) !== JSON.stringify(now)) {
        rolledBack.push(`${kind}:${id}`)
      }
    }
  }

  // 3. rebuild state from snapshot (pre-refine baseline) and save
  const saved = await saveHarnessState(dataRoot, structuredClone(snapshot.state))
  if (!saved.ok) return { ok: false, code: 'STATE_CHANGED', message: 'harness state changed on disk' }

  // 5. reconcile evolution mirrors for rolled-back skill/subagent entries
  await reconcileEvolutionMirrors(dataRoot, snapshot, currentState)

  return { ok: true, rolledBack }
}
