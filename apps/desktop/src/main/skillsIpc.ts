import { ipcMain } from 'electron'
import { z } from 'zod'
import { listSkills, removeSkill, seedDefaultSkills, SkillRow, importSkillDir } from './skillsStore'
import { installGithub } from './skillsGithub'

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
const RemoveSkillSchema = z.object({
  skillId: z.string().min(1),
})

const InstallGithubSchema = z.object({
  url: z.string().url().min(1).max(2000),
})

export function registerSkillsIpc(dataRoot: string): void {
  try {
    seedDefaultSkills(dataRoot)
  } catch (err) {
    console.error('[skills] seedDefaultSkills failed', err)
  }

  const { dialog, BrowserWindow } = require('electron') as typeof import('electron')

  ipcMain.handle('skills:importDir', async (): Promise<Result<SkillRow>> => {
    try {
      const win =
        BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0] ?? undefined
      const opts = {
        properties: ['openDirectory' as const],
        title: 'Select skill directory (must contain SKILL.md)',
      }
      // Electron: showOpenDialog(options) OR showOpenDialog(window, options).
      // Never pass undefined as first arg — treated as options and throws.
      const result = win
        ? await dialog.showOpenDialog(win, opts)
        : await dialog.showOpenDialog(opts)
      if (result.canceled || result.filePaths.length === 0) {
        return failure('Cancelled', 'E_CANCELLED')
      }
      const row = importSkillDir(dataRoot, result.filePaths[0])
      return success(row)
    } catch (err) {
      return failure(err instanceof Error ? err.message : String(err))
    }
  })

  ipcMain.handle('skills:list', async (): Promise<Result<SkillRow[]>> => {
    try {
      return success(listSkills(dataRoot))
    } catch (err) {
      return failure(err instanceof Error ? err.message : String(err))
    }
  })

  ipcMain.handle('skills:remove', async (_e, params: unknown): Promise<Result<{ removed: boolean; message?: string }>> => {
    try {
      const parsed = RemoveSkillSchema.safeParse(params)
      if (!parsed.success) {
        return failure(formatZodError(parsed.error))
      }
      const result = removeSkill(dataRoot, parsed.data.skillId)
      return success(result)
    } catch (err) {
      return failure(err instanceof Error ? err.message : String(err))
    }
  })

  ipcMain.handle('skills:installGithub', async (_e, params: unknown): Promise<Result<SkillRow>> => {
    try {
      const parsed = InstallGithubSchema.safeParse(params)
      if (!parsed.success) {
        return failure(formatZodError(parsed.error))
      }
      const row = await installGithub(dataRoot, parsed.data.url)
      return success(row)
    } catch (err) {
      return failure(err instanceof Error ? err.message : String(err))
    }
  })
}

