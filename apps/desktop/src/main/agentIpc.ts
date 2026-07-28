import { ipcMain, BrowserWindow } from 'electron'
import { z } from 'zod'
import { run } from './agent/host'
import type { AgentStepResult } from './agent/types'

const RunSchema = z.object({
  goal: z.string().optional(),
  steps: z
    .array(
      z.object({
        name: z.string().min(1),
        args: z.unknown().optional(),
      }),
    )
    .optional(),
})

let _cancel: AbortController | null = null

export function registerAgentIpc(getMainWindow: () => BrowserWindow | null): void {
  ipcMain.handle('agent:run', async (_e, params: unknown) => {
    _cancel?.abort()
    _cancel = new AbortController()

    const parsed = RunSchema.safeParse(params)
    if (!parsed.success) {
      return { ok: false, message: parsed.error.issues.map((i) => i.message).join('; ') }
    }

    const { goal, steps } = parsed.data
    const goalStr = goal ?? ''

    const win = getMainWindow()
    const onLog = (s: AgentStepResult) => {
      win?.webContents.send('agent:log', s)
    }

    try {
      const result = await run(goalStr, { steps, onLog, signal: _cancel.signal })
      return { ok: true, value: result }
    } catch (err) {
      return { ok: false, message: err instanceof Error ? err.message : String(err) }
    } finally {
      _cancel = null
    }
  })

  ipcMain.handle('agent:cancel', async () => {
    if (_cancel) {
      _cancel.abort()
      _cancel = null
      return { ok: true }
    }
    return { ok: false, message: 'No active agent run' }
  })
}
