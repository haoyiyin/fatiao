import { ipcMain, dialog, BrowserWindow, type BrowserWindow as ElectronBrowserWindow } from 'electron'
import { isTrustedSenderForEvent } from './ipcSender'
import { z } from 'zod'
import {
  listSkills,
  removeSkill,
  seedDefaultSkills,
  setSkillEnabled,
  readSkillMarkdown,
  importSkillDir,
} from './skillsStore'
import type { SkillMarkdown, SkillRow } from './skillsStore'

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

// Skill enable/remove can change the set of enabled skill-declared tool
// families — re-sync so registration follows at once.
function resyncFamilies(dataRoot: string): void {
  void import('./tools/familyTools')
    .then((m) => {
      m.invalidateFamilyCaches(dataRoot)
      return m.syncFamilyRegistrations(dataRoot)
    })
    .catch(() => {})
}

function formatZodError(err: z.ZodError): string {
  return (err.issues as { path: PropertyKey[]; message: string }[])
    .map((e) => `${e.path.join('.')}: ${e.message}`)
    .join('; ')
}

// ── Zod schema ──
// #250 — every skill channel is bot-scoped. `botId` is optional and omitted ⇒
// `default` (the legacy `<dataRoot>/agent/skills` dir), so old callers are
// unchanged. Validation of the id itself happens in `skillsRoot` (fail-closed).
const BotIdSchema = z.string().min(1).max(64).optional()
const ScopeSchema = z.object({
  botId: BotIdSchema,
  /** #265 — list the union instead of one bot's switches (a bot's Plugins tab). */
  catalog: z.boolean().optional(),
})

const RemoveSkillSchema = z.object({
  skillId: z.string().min(1),
  botId: BotIdSchema,
})

const SetEnabledSchema = z.object({
  skillId: z.string().min(1),
  enabled: z.boolean(),
  botId: BotIdSchema,
})

const ReadSkillSchema = z.object({
  skillId: z.string().min(1),
  botId: BotIdSchema,
})

/** `undefined` params ⇒ no scope given ⇒ `default`. */
function scopeOf(params: unknown): string | undefined {
  if (params === undefined || params === null) return undefined
  const parsed = ScopeSchema.safeParse(params)
  return parsed.success ? parsed.data.botId : undefined
}

/** #265 — `catalog: true` asks for the union (what `listSkills` without a bot means). */
function wantsCatalog(params: unknown): boolean {
  if (params === undefined || params === null) return true
  const parsed = ScopeSchema.safeParse(params)
  return parsed.success ? parsed.data.catalog === true : true
}

export function registerSkillsIpc(dataRoot: string, getMainWindow?: () => ElectronBrowserWindow | null): void {
  try {
    seedDefaultSkills(dataRoot, { oncePerProcess: true })
  } catch (err) {
    console.error('[skills] seedDefaultSkills failed', err)
  }

  // Keep for agent/debug tools:importDir; product UI has no import entry.
  ipcMain.handle('skills:importDir', async (e, params: unknown): Promise<Result<SkillRow>> => {
    if (!isTrustedSenderForEvent(e, getMainWindow)) return failure('Untrusted sender')
    try {
      const win =
        BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0] ?? undefined
      const opts = {
        properties: ['openDirectory' as const],
        title: 'Select skill directory (must contain SKILL.md)',
      }
      const result = win
        ? await dialog.showOpenDialog(win, opts)
        : await dialog.showOpenDialog(opts)
      if (result.canceled || result.filePaths.length === 0) {
        return failure('Cancelled', 'E_CANCELLED')
      }
      const row = importSkillDir(dataRoot, result.filePaths[0], { botId: scopeOf(params) })
      return success(row)
    } catch (err) {
      return failure(err instanceof Error ? err.message : String(err))
    }
  })

  ipcMain.handle('skills:list', async (e, params: unknown): Promise<Result<SkillRow[]>> => {
    if (!isTrustedSenderForEvent(e, getMainWindow)) return failure('Untrusted sender')
    try {
      const catalog = wantsCatalog(params)
      const botId = catalog ? undefined : scopeOf(params)
      return success(listSkills(dataRoot, botId))
    } catch (err) {
      return failure(err instanceof Error ? err.message : String(err))
    }
  })

  ipcMain.handle(
    'skills:remove',
    async (
      e,
      params: unknown,
    ): Promise<Result<{
    removed: boolean; message?: string }>> => {
    if (!isTrustedSenderForEvent(e, getMainWindow)) return failure('Untrusted sender')
      try {
        const parsed = RemoveSkillSchema.safeParse(params)
        if (!parsed.success) {
          return failure(formatZodError(parsed.error))
        }
        const result = removeSkill(dataRoot, parsed.data.skillId, parsed.data.botId)
        if (result.removed) resyncFamilies(dataRoot)
        return success(result)
      } catch (err) {
        return failure(err instanceof Error ? err.message : String(err))
      }
    },
  )

  ipcMain.handle(
    'skills:read',
    async (e, params: unknown): Promise<Result<SkillMarkdown>> => {
    if (!isTrustedSenderForEvent(e, getMainWindow)) return failure('Untrusted sender')
      try {
        const parsed = ReadSkillSchema.safeParse(params)
        if (!parsed.success) {
          return failure(formatZodError(parsed.error))
        }
        // null = the id did not resolve inside the skills root (unknown, `..`,
        // absolute). Same failure for both so a probe cannot tell them apart.
        const value = readSkillMarkdown(dataRoot, parsed.data.skillId, parsed.data.botId)
        if (!value) return failure('Skill not found', 'E_SKILL_NOT_FOUND')
        return success(value)
      } catch (err) {
        return failure(err instanceof Error ? err.message : String(err))
      }
    },
  )

  ipcMain.handle(
    'skills:setEnabled',
    async (
      e,
      params: unknown,
    ): Promise<Result<{
    ok: boolean; message?: string; row?: SkillRow }>> => {
    if (!isTrustedSenderForEvent(e, getMainWindow)) return failure('Untrusted sender')
      try {
        const parsed = SetEnabledSchema.safeParse(params)
        if (!parsed.success) {
          return failure(formatZodError(parsed.error))
        }
        const result = setSkillEnabled(
          dataRoot,
          parsed.data.skillId,
          parsed.data.enabled,
          parsed.data.botId,
        )
        if (result.ok) resyncFamilies(dataRoot)
        return success(result)
      } catch (err) {
        return failure(err instanceof Error ? err.message : String(err))
      }
    },
  )

}
