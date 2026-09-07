import { ipcMain } from 'electron'
import { z } from 'zod'
import { listTools, invokeTool } from './tools/registry'
import { isPluginInstanceTool } from './agent/bridgePolicy'
import { invokePluginTool } from './pluginRuntime'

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
      const name = parsed.data.name
      const args = parsed.data.args ?? {}
      if (isPluginInstanceTool(name)) {
        const dataRoot = process.env.FATIAO_DATA_ROOT
        if (!dataRoot) return { ok: false, message: 'FATIAO_DATA_ROOT not set' }
        return await invokePluginTool(dataRoot, name, args)
      }
      return await invokeTool(name, args)
    } catch (err) {
      return { ok: false, message: err instanceof Error ? err.message : String(err) }
    }
  })
}
