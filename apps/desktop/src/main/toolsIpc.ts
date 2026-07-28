import { ipcMain } from 'electron'
import { z } from 'zod'
import { listTools, invokeTool } from './tools/registry'

const InvokeSchema = z.object({
  name: z.string().min(1),
  args: z.unknown().optional()
})

export function registerToolsIpc(): void {
  ipcMain.handle('tools:list', async () => {
    try {
      const tools = listTools()
      return { ok: true, value: tools }
    } catch (err) {
      return { ok: false, message: err instanceof Error ? err.message : String(err) }
    }
  })

  ipcMain.handle('tools:invoke', async (_e, params: unknown) => {
    try {
      const parsed = InvokeSchema.safeParse(params)
      if (!parsed.success) {
        return { ok: false, message: parsed.error.issues.map(i => i.message).join('; ') }
      }
      return await invokeTool(parsed.data.name, parsed.data.args ?? {})
    } catch (err) {
      return { ok: false, message: err instanceof Error ? err.message : String(err) }
    }
  })
}
