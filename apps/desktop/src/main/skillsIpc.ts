import { ipcMain } from 'electron'
import { z } from 'zod'
import { listSkills, removeSkill, SkillRow } from './skillsStore'

// ── Result types ──
type Ok<T> = { ok: true; value: T }
type Err = { ok: false; message: string }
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

// ── Zod schema ──
const RemoveSkillSchema = z.object({
  skillId: z.string().min(1),
})

export function registerSkillsIpc(dataRoot: string): void {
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
}
