import { ipcMain, type BrowserWindow, type IpcMainInvokeEvent } from 'electron'
import { z } from 'zod'
import { loadHarnessState, saveHarnessState, _syncFromDisk } from './harnessStore'
import type { HarnessEntry, RefinementResult } from './harnessStore'
import { rollbackRefinement } from './refineLoop'
import { createMemoryOpsExecutor } from '../memory/memoryLearn'
import { capabilityEnabled } from '../../pluginHost/capabilityRegistry'
import { isTrustedSender } from '../../agentIpc'
import { removeHarnessOp, type HarnessOpsDeps } from './harnessOps'
import { isFactorySlug, isSafeSlug, parseFrontmatter, removeSkill, skillsRoot } from '../../skillsStore'
import {
  writeEvolutionSkill,
  writeEvolutionSubagent,
  removeEvolutionEntry,
} from './evolutionStore'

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

const RemoveSchema = z.object({
  kind: z.enum(['prompt', 'skill', 'subagent']),
  id: z.string().min(1),
})

export interface HarnessStats {
  counts: { prompt: number; skill: number; subagent: number }
  totalRefinements: number
}

// same wiring as harnessTools.makeDeps; keep harnessIpc self-contained
function makeDeps(dataRoot: string): HarnessOpsDeps {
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

export function registerHarnessIpc(dataRoot: string, getMainWindow: () => BrowserWindow | null): void {
  ipcMain.handle('harness:stats', async (e: IpcMainInvokeEvent): Promise<Result<HarnessStats>> => {
    if (!isTrustedSender(e.senderFrame ?? e.sender, getMainWindow()?.webContents)) return failure('拒绝：IPC 发送方不是主窗口', 'E_IPC_SENDER')
    if (!capabilityEnabled(dataRoot, 'selfImprove')) return failure('selfImprove capability disabled', 'E_DISABLED')
    try {
      const state = await loadHarnessState(dataRoot)
      const refinements = state.refinements
      return success({
        counts: {
          prompt: Object.keys(state.entries.prompt).length,
          skill: Object.keys(state.entries.skill).length,
          subagent: Object.keys(state.entries.subagent).length,
        },
        totalRefinements: refinements.length,
      })
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      return failure(msg || 'Failed to load harness stats', 'E_IO')
    }
  })

  ipcMain.handle(
    'harness:entries',
    async (e: IpcMainInvokeEvent): Promise<
      Result<{
        prompt: HarnessEntry[]
        skill: HarnessEntry[]
        subagent: HarnessEntry[]
      }>
    > => {
      if (!isTrustedSender(e.senderFrame ?? e.sender, getMainWindow()?.webContents)) return failure('拒绝：IPC 发送方不是主窗口', 'E_IPC_SENDER')
    if (!capabilityEnabled(dataRoot, 'selfImprove')) return failure('selfImprove capability disabled', 'E_DISABLED')
    try {
        const state = await loadHarnessState(dataRoot)
        return success({
          prompt: Object.values(state.entries.prompt),
          skill: Object.values(state.entries.skill),
          subagent: Object.values(state.entries.subagent),
        })
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        return failure(msg || 'Failed to list harness entries', 'E_IO')
      }
    },
  )

  ipcMain.handle(
    'harness:remove',
    async (e: IpcMainInvokeEvent, params: unknown): Promise<Result<{ removed: boolean }>> => {
      if (!isTrustedSender(e.senderFrame ?? e.sender, getMainWindow()?.webContents)) return failure('拒绝：IPC 发送方不是主窗口', 'E_IPC_SENDER')
    if (!capabilityEnabled(dataRoot, 'selfImprove')) return failure('selfImprove capability disabled', 'E_DISABLED')
    try {
        const parsed = RemoveSchema.safeParse(params)
        if (!parsed.success) return failure(formatZodError(parsed.error), 'E_INVALID')
        await removeHarnessOp(makeDeps(dataRoot), parsed.data.kind, parsed.data.id)
        return success({ removed: true })
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        if (msg.includes('STATE_CHANGED')) {
          return failure('改进状态已变化，请重试', 'E_CONFLICT')
        }
        return failure(msg || 'Failed to remove harness entry', 'E_IO')
      }
    },
  )

  ipcMain.handle(
    'harness:refinements',
    async (e: IpcMainInvokeEvent, params: unknown): Promise<Result<{ refinements: RefinementResult[] }>> => {
      if (!isTrustedSender(e.senderFrame ?? e.sender, getMainWindow()?.webContents)) return failure('拒绝：IPC 发送方不是主窗口', 'E_IPC_SENDER')
    if (!capabilityEnabled(dataRoot, 'selfImprove')) return failure('selfImprove capability disabled', 'E_DISABLED')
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
    async (e: IpcMainInvokeEvent, params: unknown): Promise<Result<{ rolledBack: string[] }>> => {
      if (!isTrustedSender(e.senderFrame ?? e.sender, getMainWindow()?.webContents)) return failure('拒绝：IPC 发送方不是主窗口', 'E_IPC_SENDER')
    if (!capabilityEnabled(dataRoot, 'selfImprove')) return failure('selfImprove capability disabled', 'E_DISABLED')
    try {
        const parsed = RollbackSchema.safeParse(params)
        if (!parsed.success) return failure(formatZodError(parsed.error), 'E_INVALID')
        if (!capabilityEnabled(dataRoot, 'memory')) {
          console.warn('[harness] memory capability off, skip write: rollback')
          return failure('memory capability disabled', 'E_CAPABILITY')
        }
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
