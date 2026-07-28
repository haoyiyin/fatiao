import { ipcMain } from 'electron'
import { z } from 'zod'
import { listScripts, readScript, writeScript } from './fsStore'

// ── Result types ──
type Ok<T> = { ok: true; value: T }
type Err = { ok: false; message: string; zod?: boolean }
type Result<T> = Ok<T> | Err

function success<T>(value: T): Ok<T> {
  return { ok: true, value }
}
function failure(message: string, zod?: boolean): Err {
  return { ok: false, message, zod }
}

// ── Zod schemas ──
const ListSchema = z.object({ kind: z.enum(['generate', 'command']) })
const ReadSchema = z.object({
  kind: z.enum(['generate', 'command']),
  name: z.string().min(1)
})
const WriteSchema = z.object({
  kind: z.enum(['generate', 'command']),
  name: z.string().min(1),
  content: z.string()
})

function mapError(err: unknown): { message: string; zod?: boolean } {
  if (err instanceof z.ZodError) {
    return {
      message: (err.issues as { message: string }[]).map((i) => i.message).join('; '),
      zod: true
    }
  }
  return { message: err instanceof Error ? err.message : String(err) }
}

// ── Register handlers ──
export function registerScriptIpc(): void {
  ipcMain.handle('script:list', async (_e, params: unknown) => {
    try {
      const { kind } = ListSchema.parse(params)
      return success(listScripts(kind))
    } catch (err) {
      return failure(mapError(err).message, mapError(err).zod)
    }
  })

  ipcMain.handle('script:read', async (_e, params: unknown) => {
    try {
      const { kind, name } = ReadSchema.parse(params)
      return success(readScript(kind, name))
    } catch (err) {
      const e = mapError(err)
      return failure(e.message, e.zod)
    }
  })

  ipcMain.handle('script:write', async (_e, params: unknown) => {
    try {
      const { kind, name, content } = WriteSchema.parse(params)
      writeScript(kind, name, content)
      return success(true)
    } catch (err) {
      const e = mapError(err)
      return failure(e.message, e.zod)
    }
  })
}
