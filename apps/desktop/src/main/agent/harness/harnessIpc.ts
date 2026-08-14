import { ipcMain } from 'electron'
import { z } from 'zod'
import { loadHarnessState } from './harnessStore'
import type { RefinementResult } from './harnessStore'
import { rollbackRefinement } from './refineLoop'
import { createMemoryOpsExecutor } from '../memory/memoryLearn'
import { listSkills } from '../../skillsStore'
import { listMemoryEntries } from '../../memoryStore'

// ── Result types ──
type Ok<T> = { ok: true; value: T }
type Err = { ok: false; message: string; fatiaoCode?: string }
type Result<T> = Ok<T> | Err

function success<T>(value: T): Ok<T> {
  return { ok: true, value }
}
function failure(message: string, fatiaoCode?: string): Err {
  return fatiaoCode ? { ok: false, message, fatiaoCode } : { ok: false, message }
}

function formatZodError(err: z.ZodError): string {
  return (err.issues as { path: PropertyKey[]; message: string }[])
    .map((e) => `${e.path.join('.')}: ${e.message}`)
    .join('; ')
}

// ── Zod schema ──
const RefinementsSchema = z.object({
  limit: z.number().int().min(1).max(50).optional(),
})

const RollbackSchema = z.object({
  refinementId: z.string().min(1),
})

export interface HarnessStats {
  counts: { prompt: number; skill: number; subagent: number; memory: number }
  customSkills: number
  totalRefinements: number
  lastRefinementAt: string | null
}

function memoryEntryCount(dataRoot: string): number {
  try {
    const { counts } = listMemoryEntries(dataRoot)
    return counts.user + counts.memory + counts.failure
  } catch {
    return 0
  }
}

function customSkillCount(dataRoot: string): number {
  try {
    return listSkills(dataRoot).filter((s) => s.category === 'custom').length
  } catch {
    return 0
  }
}

function rollbackCodeToErr(code: string | undefined, message: string): Err {
  if (code === 'SNAPSHOT_NOT_FOUND') {
    return failure(message || '未找到该细化快照', 'E_NOT_FOUND')
  }
  // hash-guard conflict: MEMORY_CHANGED_SINCE_REFINE (Step 4b) / current wiring guard
  if (code === 'MEMORY_CHANGED_SINCE_REFINE' || code === 'MEMORY_ROUTING_NOT_WIRED') {
    return failure(message || '细化期间记忆内容已变更，存在冲突', 'E_CONFLICT')
  }
  return failure(message || '回滚失败', 'E_IO')
}

export function registerHarnessIpc(dataRoot: string): void {
  ipcMain.handle('harness:stats', async (): Promise<Result<HarnessStats>> => {
    try {
      const state = await loadHarnessState(dataRoot)
      const refinements = state.refinements
      return success({
        counts: {
          prompt: Object.keys(state.entries.prompt).length,
          skill: Object.keys(state.entries.skill).length,
          subagent: Object.keys(state.entries.subagent).length,
          memory: memoryEntryCount(dataRoot),
        },
        customSkills: customSkillCount(dataRoot),
        totalRefinements: refinements.length,
        lastRefinementAt: refinements.length
          ? refinements[refinements.length - 1].created_at
          : null,
      })
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      return failure(msg || 'Failed to load harness stats', 'E_IO')
    }
  })

  ipcMain.handle(
    'harness:refinements',
    async (_e, params: unknown): Promise<Result<{ refinements: RefinementResult[] }>> => {
      try {
        const parsed = RefinementsSchema.safeParse(params)
        if (!parsed.success) return failure(formatZodError(parsed.error), 'E_INVALID')
        const limit = parsed.data.limit ?? 50
        const state = await loadHarnessState(dataRoot)
        return success({ refinements: state.refinements.slice(-limit).reverse() })
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        return failure(msg || 'Failed to list refinements', 'E_IO')
      }
    },
  )

  ipcMain.handle(
    'harness:rollback',
    async (_e, params: unknown): Promise<Result<{ rolledBack: string[] }>> => {
      try {
        const parsed = RollbackSchema.safeParse(params)
        if (!parsed.success) return failure(formatZodError(parsed.error), 'E_INVALID')
        const result = await rollbackRefinement(
          dataRoot,
          parsed.data.refinementId,
          createMemoryOpsExecutor(dataRoot),
        )
        if (!result.ok) return rollbackCodeToErr(result.code, result.message ?? '')
        return success({ rolledBack: result.rolledBack ?? [] })
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        return failure(msg || 'Rollback failed', 'E_IO')
      }
    },
  )
}
