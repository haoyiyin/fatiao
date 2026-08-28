// scheduleIpc.ts — gated IPC write path for schedule-capable plugins to manage
// their own job rows (Automations v2 plugin/agent jobs).
//
// Generic naming (no "automation" strings). Four channels:
//   plugins:jobList / plugins:jobUpsert / plugins:jobRemove / plugins:jobSetEnabled
//
// Every call runs the same fail-closed chain, in order:
//   a. isTrustedSender (main-window only)
//   b. zod-parse the payload
//   c. capabilityEnabled(dataRoot, 'schedule')  → E_SCHEDULE_DENIED
//   d. slug ownership: caller pluginSlug must be an ENABLED pack whose manifest
//      declares capabilities.schedule                → E_SCHEDULE_DENIED
//
// No electron import at module top in the gate (assertScheduleSlug stays pure,
// electron-free) so the plain-node selfcheck can exercise it.

import { BrowserWindow, ipcMain } from 'electron'
import { join } from 'path'
import { z } from 'zod'
import { capabilityEnabled } from './capabilityRegistry'
import { readPluginManifestFile } from '../pluginManifest'
import { listPlugins, pluginsRoot } from '../pluginsStore'
import { isTrustedSender } from '../agentIpc'
import { getPluginToolDef } from '../pluginRuntime'
import { invokePluginService } from '../plugins/hostBridge'
import { FatiaoErrorCode } from '@fatiao/shared'
// PluginJob row type lives in purgeJobs.ts (S9 host home for the row type +
// purge + dataRoot). Type-only import — no runtime coupling to the pack store.
import type { PluginJob } from './purgeJobs'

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

// ── Pure gate (electron-free, exercised by the plain-node selfcheck) ──
//
// Slug ownership: the caller's pluginSlug must be an ENABLED pack whose
// manifest declares capabilities.schedule. A disabled pack or one lacking the
// capability is denied (E_SCHEDULE_DENIED).
export function assertScheduleSlug(
  dataRoot: string,
  slug: string,
): Result<string> {
  if (!capabilityEnabled(dataRoot, 'schedule')) {
    return failure('计划能力未启用', 'E_SCHEDULE_DENIED')
  }
  const row = listPlugins(dataRoot).find((r) => r.slug === slug)
  if (!row || !row.enabled) {
    return failure('插件未启用', 'E_SCHEDULE_DENIED')
  }
  const manifest = readPluginManifestFile(join(pluginsRoot(dataRoot), slug))
  if (!manifest || !manifest.capabilities?.schedule) {
    return failure('插件未声明 schedule 能力', 'E_SCHEDULE_DENIED')
  }
  return success(slug)
}

// ── Zod schemas ──
const ModelOverrideSchema = z
  .object({ providerId: z.string().min(1), modelId: z.string().min(1) })
  .nullable()
  .optional()

// Reuse the agent AutomationSchedule union shape (once/interval/daily/weekly).
const ScheduleSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('once'), at: z.string().min(1), timeZone: z.string().optional() }),
  z.object({ kind: z.literal('interval'), intervalMs: z.number().positive() }),
  z.object({ kind: z.literal('daily'), dailyAt: z.string().min(1), timeZone: z.string().optional() }),
  z
    .object({ kind: z.literal('weekly'), days: z.array(z.number().int()).min(1), at: z.string().min(1), timeZone: z.string().optional() }),
])

const JobListSchema = z.object({
  pluginSlug: z.string().min(1).max(128),
})

const JobUpsertSchema = z
  .object({
    id: z.string().min(1).max(128).optional(),
    pluginSlug: z.string().min(1).max(128),
    kind: z.enum(['plugin', 'agent']).default('plugin'),
    goal: z.string().max(8000).optional(),
    skillSlug: z.string().max(128).nullable().optional(),
    modelOverride: ModelOverrideSchema,
    name: z.string().max(200).optional(),
    // plugin-kind jobs fire a host tool: plugin.<slug>.<toolName>.
    toolName: z.string().min(1).max(128).optional(),
    schedule: ScheduleSchema,
    enabled: z.boolean().optional(),
  })
  .refine((v) => v.kind !== 'agent' || (typeof v.goal === 'string' && v.goal.trim().length > 0), {
    message: 'agent 任务需要 goal',
    path: ['goal'],
  })
  .refine((v) => v.kind !== 'plugin' || typeof v.toolName === 'string', {
    message: 'plugin 任务需要 toolName',
    path: ['toolName'],
  })

const JobRemoveSchema = z.object({
  id: z.string().min(1).max(128),
  pluginSlug: z.string().min(1).max(128),
})

const JobSetEnabledSchema = z.object({
  id: z.string().min(1).max(128),
  pluginSlug: z.string().min(1).max(128),
  enabled: z.boolean(),
})

export function registerScheduleIpc(
  dataRoot: string,
  getMainWindow: () => BrowserWindow | null,
): void {
  ipcMain.handle(
    'plugins:jobList',
    async (e, params: unknown): Promise<Result<PluginJob[]>> => {
      // a. trusted sender
      if (!isTrustedSender(e.senderFrame ?? e.sender, getMainWindow()?.webContents)) {
        return failure('拒绝：IPC 发送方不是主窗口', FatiaoErrorCode.IPC_SENDER)
      }
      // b. zod parse
      const parsed = JobListSchema.safeParse(params)
      if (!parsed.success) return failure(formatZodError(parsed.error))
      // c + d. capability + slug ownership
      const gate = assertScheduleSlug(dataRoot, parsed.data.pluginSlug)
      if (!gate.ok) return gate
      // e. list this plugin's jobs only (delegate to the pack store)
      let jobs: PluginJob[]
      try {
        jobs = (await invokePluginService('fatiao-automation', 'listPluginJobs', {})).filter(
          (j: PluginJob) => j.pluginSlug === parsed.data.pluginSlug,
        )
      } catch (err) {
        return failure(err instanceof Error ? err.message : String(err), 'E_SCHEDULE_DENIED')
      }
      return success(jobs)
    },
  )

  ipcMain.handle(
    'plugins:jobUpsert',
    async (e, params: unknown): Promise<Result<PluginJob>> => {
      if (!isTrustedSender(e.senderFrame ?? e.sender, getMainWindow()?.webContents)) {
        return failure('拒绝：IPC 发送方不是主窗口', FatiaoErrorCode.IPC_SENDER)
      }
      const parsed = JobUpsertSchema.safeParse(params)
      if (!parsed.success) return failure(formatZodError(parsed.error))
      const v = parsed.data
      // c + d. capability + slug ownership
      const gate = assertScheduleSlug(dataRoot, v.pluginSlug)
      if (!gate.ok) return gate
      // f. kind-specific validation
      if (v.kind === 'agent') {
        if (!v.goal || !v.goal.trim()) {
          return failure('agent 任务需要 goal', 'E_SCHEDULE_DENIED')
        }
      } else {
        if (!v.toolName) {
          return failure('plugin 任务需要 toolName', 'E_SCHEDULE_DENIED')
        }
        // Never create a row whose tool is absent — the scheduler would skip
        // it on every tick. Verify via the same helper the scheduler uses.
        const fullName = `plugin.${v.pluginSlug}.${v.toolName}`
        if (!getPluginToolDef(dataRoot, fullName)) {
          return failure(`找不到工具：${fullName}`, 'E_SCHEDULE_DENIED')
        }
      }
      try {
        const job = await invokePluginService('fatiao-automation', 'upsertPluginJob', {
          id: v.id,
          kind: v.kind,
          pluginSlug: v.pluginSlug,
          name: v.name,
          goal: v.goal,
          skillSlug: v.skillSlug ?? null,
          modelOverride: v.modelOverride ?? null,
          toolName: v.toolName,
          schedule: v.schedule,
          enabled: v.enabled ?? false,
        })
        return success(job)
      } catch (err) {
        return failure(err instanceof Error ? err.message : String(err), 'E_SCHEDULE_DENIED')
      }
    },
  )

  ipcMain.handle(
    'plugins:jobRemove',
    async (e, params: unknown): Promise<Result<boolean>> => {
      if (!isTrustedSender(e.senderFrame ?? e.sender, getMainWindow()?.webContents)) {
        return failure('拒绝：IPC 发送方不是主窗口', FatiaoErrorCode.IPC_SENDER)
      }
      const parsed = JobRemoveSchema.safeParse(params)
      if (!parsed.success) return failure(formatZodError(parsed.error))
      const gate = assertScheduleSlug(dataRoot, parsed.data.pluginSlug)
      if (!gate.ok) return gate
      // g. ownership: the job must exist AND belong to this plugin
      let job: PluginJob | undefined
      try {
        job = await invokePluginService('fatiao-automation', 'getPluginJob', { id: parsed.data.id })
      } catch (err) {
        return failure(err instanceof Error ? err.message : String(err), 'E_SCHEDULE_DENIED')
      }
      if (!job || job.pluginSlug !== parsed.data.pluginSlug) {
        return failure('任务不存在或不属于该插件', 'E_SCHEDULE_DENIED')
      }
      try {
        await invokePluginService('fatiao-automation', 'removePluginJob', { id: parsed.data.id })
      } catch (err) {
        return failure(err instanceof Error ? err.message : String(err), 'E_SCHEDULE_DENIED')
      }
      return success(true)
    },
  )

  ipcMain.handle(
    'plugins:jobSetEnabled',
    async (e, params: unknown): Promise<Result<PluginJob>> => {
      if (!isTrustedSender(e.senderFrame ?? e.sender, getMainWindow()?.webContents)) {
        return failure('拒绝：IPC 发送方不是主窗口', FatiaoErrorCode.IPC_SENDER)
      }
      const parsed = JobSetEnabledSchema.safeParse(params)
      if (!parsed.success) return failure(formatZodError(parsed.error))
      const gate = assertScheduleSlug(dataRoot, parsed.data.pluginSlug)
      if (!gate.ok) return gate
      // ownership check on the stored row
      let job: PluginJob | undefined
      try {
        job = await invokePluginService('fatiao-automation', 'getPluginJob', { id: parsed.data.id })
      } catch (err) {
        return failure(err instanceof Error ? err.message : String(err), 'E_SCHEDULE_DENIED')
      }
      if (!job || job.pluginSlug !== parsed.data.pluginSlug) {
        return failure('任务不存在或不属于该插件', 'E_SCHEDULE_DENIED')
      }
      let updated: PluginJob | null
      try {
        updated = await invokePluginService('fatiao-automation', 'patchPluginJob', {
          id: parsed.data.id,
          patch: { enabled: parsed.data.enabled },
        })
      } catch (err) {
        return failure(err instanceof Error ? err.message : String(err), 'E_SCHEDULE_DENIED')
      }
      if (!updated) return failure('任务不存在', 'E_SCHEDULE_DENIED')
      return success(updated)
    },
  )
}

// ponytail: same-world renderer calls carry no per-frame plugin attribution
// (same known limit as plugins:netFetch); revisit if a sandboxed plugin world
// lands — at that point attribute the job op to the calling plugin frame.
