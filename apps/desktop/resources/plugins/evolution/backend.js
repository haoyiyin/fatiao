// evolution/backend.js — pack backend (plain ESM `register(bridge)`).
//
// UI-facing services replacing the deleted host IPC (harnessIpc.ts):
//   harnessStats / harnessEntries / harnessRefinements / harnessRemove / harnessRollback
// plus setDataRoot (host boot parity with automation/knowledge packs; the env
// fallback keeps it working before that call lands) and the cross-pack
// auto-refine seam:
//   refineOnce — the memory pack fires this at its N-turn review; this pack owns
//                the reviewAutoRefine gate and, only on approval, one
//                refineHarnessOnce pass. The host supplies the LLM completion
//                (`args.completeSimple`) because a pack backend has no LLM port.
//
// Error mapping copies harnessIpc: the service rejects with an Error whose
// message is what the panel shows (ctx.host.call resolves a value or throws).
//
// Data: <dataRoot>/agent/plugins/<slug>/data/{harness,evolution}.

import { join } from 'node:path'
import { loadHarnessState } from './harnessStore.js'
import { removeHarnessOp } from './harnessOps.js'
import { reviewAutoRefine, refineHarnessOnce, rollbackRefinement } from './refineLoop.js'
import { makeDeps, makeMemoryOpsClient } from './packCtx.js'

let _dataRoot = null

const KIND_SCHEMA = ['prompt', 'skill', 'subagent']
const AUTO_REFINE_TRAJECTORY_CAP = 6000

/** Compact harness-state summary for the auto-refine gate (~10 ids per kind). */
function summarizeHarnessState(state) {
  const parts = []
  for (const kind of KIND_SCHEMA) {
    const entries = Object.values(state.entries[kind]).slice(0, 10)
    parts.push(`${kind} (${entries.length}):`)
    for (const e of entries) parts.push(`- ${e.id}: ${e.title}`)
  }
  return parts.join('\n') || 'empty'
}

function resolveDataRoot() {
  const root = _dataRoot ?? process.env.FATIAO_DATA_ROOT
  if (!root) throw new Error('FATIAO_DATA_ROOT is not set')
  return root
}

function dataDirFor(slug) {
  return join(resolveDataRoot(), 'agent', 'plugins', slug, 'data')
}

function rollbackCodeToMessage(code, message) {
  if (code === 'SNAPSHOT_NOT_FOUND') return message || '未找到该细化快照'
  // hash-guard conflict: MEMORY_CHANGED_SINCE_REFINE / current wiring guard
  if (code === 'MEMORY_CHANGED_SINCE_REFINE' || code === 'MEMORY_ROUTING_NOT_WIRED') {
    return message || '细化期间记忆内容已变更，存在冲突'
  }
  return message || '回滚失败'
}

export function register(bridge) {
  const ensureMemoryOps = makeMemoryOpsClient((name, args) => bridge.host.call(name, args))

  bridge.registerService('setDataRoot', (args) => {
    _dataRoot = args?.root
  })

  bridge.registerService('harnessStats', async () => {
    const state = await loadHarnessState(dataDirFor(bridge.slug))
    return {
      counts: {
        prompt: Object.keys(state.entries.prompt).length,
        skill: Object.keys(state.entries.skill).length,
        subagent: Object.keys(state.entries.subagent).length,
      },
      totalRefinements: state.refinements.length,
    }
  })

  bridge.registerService('harnessEntries', async () => {
    const state = await loadHarnessState(dataDirFor(bridge.slug))
    return {
      prompt: Object.values(state.entries.prompt),
      skill: Object.values(state.entries.skill),
      subagent: Object.values(state.entries.subagent),
    }
  })

  bridge.registerService('harnessRefinements', async (args) => {
    const raw = args?.limit
    let limit = 50
    if (raw !== undefined && raw !== null) {
      if (!Number.isInteger(raw) || raw < 1 || raw > 50) {
        throw new Error(`limit: Number must be an integer between 1 and 50 (got ${raw})`)
      }
      limit = raw
    }
    const state = await loadHarnessState(dataDirFor(bridge.slug))
    return { refinements: state.refinements.slice(-limit).reverse() }
  })

  bridge.registerService('harnessRemove', async (args) => {
    const kind = args?.kind
    const id = args?.id
    if (!KIND_SCHEMA.includes(kind)) {
      throw new Error(`kind: Invalid enum value. Expected 'prompt' | 'skill' | 'subagent' (got ${JSON.stringify(kind)})`)
    }
    if (typeof id !== 'string' || id.length < 1) {
      throw new Error('id: String must contain at least 1 character(s)')
    }
    const dataDir = dataDirFor(bridge.slug)
    try {
      await removeHarnessOp(makeDeps(dataDir, resolveDataRoot()), kind, id)
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      if (msg.includes('STATE_CHANGED')) throw new Error('改进状态已变化，请重试')
      throw new Error(msg)
    }
    return { removed: true }
  })

  bridge.registerService('harnessRollback', async (args) => {
    const refinementId = args?.refinementId
    if (typeof refinementId !== 'string' || refinementId.length < 1) {
      throw new Error('refinementId: String must contain at least 1 character(s)')
    }
    const dataDir = dataDirFor(bridge.slug)
    const memoryOps = (await ensureMemoryOps()) || undefined
    const result = await rollbackRefinement(dataDir, refinementId, memoryOps)
    if (!result.ok) throw new Error(rollbackCodeToMessage(result.code, result.message ?? ''))
    return { rolledBack: result.rolledBack ?? [] }
  })

  // Cross-pack auto-refine seam (see the file header). Contract: probe → ok;
  // run → gate on reviewAutoRefine, then at most one refineHarnessOnce. Never
  // throws into the caller — failures come back as { ok:false, code, message }.
  bridge.registerService('refineOnce', async (args) => {
    const op = args?.op
    if (op === 'probe') return { ok: true }
    if (op !== 'run') return { ok: false, code: 'E_BAD_OP', message: `unknown op: ${String(op)}` }
    try {
      const completeSimple = args?.completeSimple
      if (typeof completeSimple !== 'function') {
        return { ok: false, code: 'E_NOT_WIRED', message: 'refine LLM not provided' }
      }
      const dataDir = dataDirFor(bridge.slug)
      const state = await loadHarnessState(dataDir)
      const trajectory = String(args?.trajectory ?? '').slice(0, AUTO_REFINE_TRAJECTORY_CAP)
      const gate = await reviewAutoRefine({ completeSimple }, trajectory, summarizeHarnessState(state))
      if (gate === null) return { ok: true, refined: false, gate: 'unparsed' }
      if (gate.shouldRefine !== true) return { ok: true, refined: false, gate: 'declined' }
      const memoryOps = (await ensureMemoryOps()) || undefined
      const res = await refineHarnessOnce({ completeSimple, memoryOps }, dataDir, {
        instructions: gate.instructions,
        trigger: typeof args?.trigger === 'string' && args.trigger ? args.trigger : 'auto-refine',
      })
      if (res.ok) {
        console.info(`[evolution] auto-refine applied: ${(res.appliedEdits ?? []).join(', ') || res.id}`)
        return { ok: true, refined: true, id: res.id, appliedEdits: res.appliedEdits ?? [] }
      }
      console.warn(`[evolution] auto-refine skipped: ${res.code} ${res.message ?? ''}`)
      return { ok: false, refined: false, code: res.code, message: res.message ?? '' }
    } catch (err) {
      return { ok: false, code: 'E_REFINE_FAILED', message: err instanceof Error ? err.message : String(err) }
    }
  })
}
