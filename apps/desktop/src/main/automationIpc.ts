import { ipcMain } from 'electron'
import { z } from 'zod'

// Re-exported so SidecarClient can be injected — keeps index.ts thin
export type SidecarHandle = {
  request(method: string, params?: Record<string, unknown>): Promise<unknown>
}

// ── Result types ──
type Ok<T> = { ok: true; value: T }
type Err = { ok: false; message: string; fatiaoCode?: string; zod?: boolean }
type Result<T> = Ok<T> | Err

function success<T>(value: T): Ok<T> {
  return { ok: true, value }
}
function failure(mapped: { message: string; fatiaoCode?: string; zod?: boolean }): Err {
  return { ok: false, ...mapped }
}

// ── Zod schemas ──
const MoveToSchema = z.object({ x: z.number().int(), y: z.number().int() })
const KeyPressSchema = z.object({ vk: z.number().int().min(0).max(0xff) })
const GetColorSchema = z.object({ x: z.number().int(), y: z.number().int() })

// ── Helpers ──
function formatZodError(err: z.ZodError): string {
  return (err.issues as { path: PropertyKey[]; message: string }[])
    .map((e) => `${e.path.join('.')}: ${e.message}`)
    .join('; ')
}

function isRpcError(err: unknown): err is Record<string, unknown> {
  return typeof err === 'object' && err !== null && 'message' in err
}

// Map sidecar error to structured shape renderer can consume
function mapError(err: unknown): { message: string; fatiaoCode?: string; zod?: boolean } {
  if (err instanceof z.ZodError) {
    return { message: formatZodError(err), zod: true }
  }
  if (isRpcError(err)) {
    const data = err['data']
    let fatiaoCode: string | undefined
    if (typeof data === 'object' && data !== null && 'fatiaoCode' in (data as object)) {
      const c = (data as { fatiaoCode?: unknown }).fatiaoCode
      if (typeof c === 'string') fatiaoCode = c
    } else if (typeof err['fatiaoCode'] === 'string') {
      fatiaoCode = err['fatiaoCode'] as string
    }
    return {
      message: typeof err['message'] === 'string' ? err['message'] : String(err),
      fatiaoCode
    }
  }
  const message = err instanceof Error ? err.message : String(err)
  return { message }
}

// Safe handler: Zod parse + sidecar call, errors returned as structured result
function handler<T>(
  schema: z.ZodSchema<T> | null,
  method: string,
  sidecar: SidecarHandle
): (params: unknown) => Promise<Result<unknown>> {
  return async (params: unknown) => {
    try {
      const parsed = schema ? schema.parse(params) : undefined
      const value = await sidecar.request(method, parsed as Record<string, unknown> | undefined)
      return success(value)
    } catch (err) {
      return failure(mapError(err))
    }
  }
}

// ── Register handlers ──
export function registerAutomationIpc(sidecar: SidecarHandle): void {
  ipcMain.handle('automation:ping', async () => {
    try {
      const value = await sidecar.request('sys.ping')
      return success(value)
    } catch (err) {
      return failure(mapError(err))
    }
  })

  ipcMain.handle('automation:moveTo', (_e, params: unknown) =>
    handler(MoveToSchema, 'automation.moveTo', sidecar)(params)
  )

  ipcMain.handle('automation:leftClick', () =>
    handler(null, 'automation.leftClick', sidecar)(undefined)
  )

  ipcMain.handle('automation:keyPress', (_e, params: unknown) =>
    handler(KeyPressSchema, 'automation.keyPress', sidecar)(params)
  )

  ipcMain.handle('automation:getColor', (_e, params: unknown) =>
    handler(GetColorSchema, 'automation.getColor', sidecar)(params)
  )
}
