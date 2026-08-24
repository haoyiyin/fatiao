import { ipcMain } from 'electron'
import { z } from 'zod'
import {
  listAutomations,
  upsertAutomation,
  removeAutomation,
  removeAutomationRun,
  setAutomationEnabled,
  getAutomation,
} from './automations/automationsStore'
import { isSafeSlug } from './skillsStore'
import { assertSafeSessionId } from './session/paths'
import { gateConfigSchema } from './agent/autonomousGate'
import { PermissionConfigSchema } from '@fatiao/shared'

// ── Result types ──
type Ok<T> = { ok: true; value: T }
type Err = { ok: false; message: string; fatiaoCode?: string }
type Result<T> = Ok<T> | Err

function success<T>(value: T): Ok<T> {
  return { ok: true, value }
}
function failure(message: string): Err {
  return { ok: false, message }
}

function formatZodError(err: z.ZodError): string {
  return (err.issues as { path: PropertyKey[]; message: string }[])
    .map((e) => `${e.path.join('.')}: ${e.message}`)
    .join('; ')
}

const MIN_INTERVAL_MS = 30_000

const ScheduleSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('interval'),
    intervalMs: z.number().int().min(MIN_INTERVAL_MS),
  }),
  z.object({
    kind: z.literal('daily'),
    dailyAt: z.string().regex(/^\d{2}:\d{2}$/),
    timeZone: z.string().max(64).optional(),
  }),
  z.object({
    kind: z.literal('once'),
    at: z.string().min(1),
    timeZone: z.string().max(64).optional(),
  }),
  z.object({
    kind: z.literal('weekly'),
    days: z.array(z.number().int().min(0).max(6)).min(1).max(7),
    at: z.string().regex(/^\d{2}:\d{2}$/),
    timeZone: z.string().max(64).optional(),
  }),
])

/** Present in payload only when client sent the key. null = clear; omit = leave unchanged. */
const SkillSlugSchema = z
  .union([z.string().max(128), z.null()])
  .optional()
  .superRefine((v, ctx) => {
    if (v === undefined || v === null) return
    const t = v.trim()
    if (!t) return // treat blank as clear at apply layer
    if (!isSafeSlug(t)) {
      ctx.addIssue({ code: 'custom', message: 'skillSlug must be a safe slug (a-z0-9-)' })
    }
  })

const UpsertSchema = z.object({
  id: z.string().optional(),
  name: z.string().optional(),
  goal: z.string().max(8000).optional(),
  skillSlug: SkillSlugSchema,
  enabled: z.boolean().optional(),
  schedule: ScheduleSchema.optional(),
  maxRuns: z.number().int().positive().nullable().optional(),
  notes: z.string().optional(),
  gate: gateConfigSchema.nullable().optional(),
  permissionConfig: PermissionConfigSchema.optional(),
})

function hasTarget(goal?: string | null, skillSlug?: string | null): boolean {
  if (typeof goal === 'string' && goal.trim().length > 0) return true
  if (typeof skillSlug === 'string' && skillSlug.trim().length > 0 && isSafeSlug(skillSlug.trim())) {
    return true
  }
  return false
}

const RemoveSchema = z.object({ id: z.string() })

const SetEnabledSchema = z.object({
  id: z.string(),
  enabled: z.boolean(),
})

export function registerAutomationsIpc(): void {
  ipcMain.handle('automations:list', async (): Promise<Result<unknown>> => {
    try {
      return success(listAutomations())
    } catch (err) {
      return failure(err instanceof Error ? err.message : String(err))
    }
  })

  ipcMain.handle('automations:upsert', async (_e, params: unknown): Promise<Result<unknown>> => {
    try {
      const parsed = UpsertSchema.safeParse(params)
      if (!parsed.success) return failure(formatZodError(parsed.error))
      const data = parsed.data
      // Zod optional may still materialize keys; gate on raw payload for true omit
      const raw =
        params && typeof params === 'object' && !Array.isArray(params)
          ? (params as Record<string, unknown>)
          : {}
      const skillInPayload = Object.prototype.hasOwnProperty.call(raw, 'skillSlug')
      const permissionInPayload = Object.prototype.hasOwnProperty.call(raw, 'permissionConfig')

      let skillForPatch: string | null | undefined = undefined
      if (skillInPayload) {
        if (data.skillSlug == null) {
          skillForPatch = null
        } else {
          const t = String(data.skillSlug).trim()
          skillForPatch = t.length > 0 ? t : null
        }
      }

      if (!data.id) {
        // create: require name + target
        if (!data.name?.trim() || !hasTarget(data.goal, skillForPatch ?? null)) {
          return failure('name and goal or skillSlug required')
        }
      } else {
        // update: resolved target must remain non-empty
        const existing = getAutomation(data.id)
        if (!existing) return failure('Automation not found')
        const nextGoal = data.goal !== undefined ? data.goal : existing.goal
        const nextSkill =
          skillForPatch !== undefined ? skillForPatch : existing.skillSlug
        if (!hasTarget(nextGoal, nextSkill)) {
          return failure('goal or skillSlug required')
        }
      }

      // Only pass fields present in payload — omit skillSlug to leave unchanged
      const patch: Parameters<typeof upsertAutomation>[0] = { id: data.id }
      if (data.name !== undefined) patch.name = data.name
      if (data.goal !== undefined) patch.goal = data.goal.trim()
      if (skillForPatch !== undefined) patch.skillSlug = skillForPatch
      if (data.enabled !== undefined) patch.enabled = data.enabled
      if (data.schedule !== undefined) patch.schedule = data.schedule
      if (data.maxRuns !== undefined) patch.maxRuns = data.maxRuns
      if (data.notes !== undefined) patch.notes = data.notes
      if (data.gate !== undefined) patch.gate = data.gate
      if (permissionInPayload && data.permissionConfig !== undefined) {
        // ponytail: automationsStore Automation.permissionConfig is still the
        // three-tier P9 type; IPC validates approval-only and the store only
        // persists the object, so widen here. Clean the store type when the
        // automations migration step lands.
        patch.permissionConfig = data.permissionConfig as Parameters<
          typeof upsertAutomation
        >[0]['permissionConfig']
      }
      const result = upsertAutomation(patch)
      return success(result)
    } catch (err) {
      return failure(err instanceof Error ? err.message : String(err))
    }
  })

  ipcMain.handle('automations:remove', async (_e, params: unknown): Promise<Result<unknown>> => {
    try {
      const parsed = RemoveSchema.safeParse(params)
      if (!parsed.success) return failure(formatZodError(parsed.error))
      const removed = removeAutomation(parsed.data.id)
      return success({ removed })
    } catch (err) {
      return failure(err instanceof Error ? err.message : String(err))
    }
  })

  ipcMain.handle('automations:removeRun', async (_e, params: unknown): Promise<Result<unknown>> => {
    try {
      const parsed = z
        .object({
          autoId: z.string().min(1).max(128),
          sessionId: z.string().min(1).max(128),
        })
        .safeParse(params)
      if (!parsed.success) return failure(formatZodError(parsed.error))
      try {
        assertSafeSessionId(parsed.data.sessionId)
      } catch (e) {
        return failure(e instanceof Error ? e.message : 'Invalid session id')
      }
      const result = removeAutomationRun(parsed.data.autoId, parsed.data.sessionId)
      if (!result) return failure('Automation or run not found')
      return success(result)
    } catch (err) {
      return failure(err instanceof Error ? err.message : String(err))
    }
  })

  ipcMain.handle('automations:setEnabled', async (_e, params: unknown): Promise<Result<unknown>> => {
    try {
      const parsed = SetEnabledSchema.safeParse(params)
      if (!parsed.success) return failure(formatZodError(parsed.error))
      if (parsed.data.enabled) {
        const existing = getAutomation(parsed.data.id)
        if (!existing) return failure('Automation not found')
        if (!hasTarget(existing.goal, existing.skillSlug)) {
          return failure('goal or skillSlug required to enable')
        }
      }
      const result = setAutomationEnabled(parsed.data.id, parsed.data.enabled)
      if (!result) return failure('Automation not found')
      return success(result)
    } catch (err) {
      return failure(err instanceof Error ? err.message : String(err))
    }
  })
}
