// IPC handlers for DSL runner: dsl:run, dsl:stop, dsl:pause, dsl:resume

import { ipcMain, BrowserWindow } from 'electron'
import { z } from 'zod'
import { DslRunner } from './dsl/dslRunner'
import { registerMvpActions } from './dsl/actions'
import type { AutomationBackend } from './automationIpc'
import { readScript, getGenerateDir, getAssetsDir } from './script/fsStore'
import { VariableStore } from './vars/variableStore'

const RunSchema = z.object({
  kind: z.enum(['generate', 'command']),
  name: z.string().min(1)
})

const RunLinesSchema = z.object({
  lines: z.array(z.string())
})

let _runner: DslRunner | null = null

export function registerDslIpc(
  backend: AutomationBackend,
  getMainWindow: () => BrowserWindow | null
): void {
  // ── Run ──

  ipcMain.handle('dsl:run', async (_e, params: unknown) => {
    try {
      const parsed = RunSchema.safeParse(params)
      if (!parsed.success) {
        // Try lines variant
        const linesParsed = RunLinesSchema.safeParse(params)
        if (!linesParsed.success) {
          return { ok: false, message: 'dsl:run requires { kind, name } or { lines }' }
        }
        return await _runLines(backend, linesParsed.data.lines, getMainWindow)
      }
      const { kind, name } = parsed.data
      const content = readScript(kind, name)
      const lines = content.split(/\r?\n/)
      return await _runLines(backend, lines, getMainWindow)
    } catch (err) {
      return { ok: false, message: err instanceof Error ? err.message : String(err) }
    }
  })

  // ── Stop ──

  ipcMain.handle('dsl:stop', async () => {
    if (_runner) {
      _runner.stop()
      return { ok: true }
    }
    return { ok: false, message: 'No runner active' }
  })

  // ── Pause / Resume ──

  ipcMain.handle('dsl:pause', async () => {
    if (_runner) {
      _runner.pause()
      return { ok: true }
    }
    return { ok: false, message: 'No runner active' }
  })

  ipcMain.handle('dsl:resume', async () => {
    if (_runner) {
      _runner.resume()
      return { ok: true }
    }
    return { ok: false, message: 'No runner active' }
  })
}

async function _runLines(
  backend: AutomationBackend,
  lines: string[],
  getMainWindow: () => BrowserWindow | null
): Promise<{ ok: boolean; message?: string }> {
  const win = getMainWindow()
  if (!win) return { ok: false, message: 'No main window' }

  // Init variable store
  const varStore = new VariableStore()
  const genDir = getGenerateDir()
  varStore.setGenerateDir(genDir)
  varStore.load()

  const runner = new DslRunner(
    (msg) => { win.webContents.send('dsl:log', { message: msg }) },
    (name) => varStore.get(name)
  )

  // Register MVP actions using the passed backend
  const names = registerMvpActions(
    (name, handler) => runner.registerAction(name, handler),
    backend,
    varStore,
    getAssetsDir()
  )

  // Self-check: all expected op-only names registered (control-flow pruned S21)
  const expected = ['输出日志', '停止运行', '点击位置', '按键操作', '变量赋值', '点击图片', '查找图片', '鼠标操作']
  for (const n of expected) {
    if (!names.includes(n)) {
      return { ok: false, message: `Missing action: ${n}` }
    }
  }

  _runner = runner
  try {
    await runner.run(lines)
    return { ok: true }
  } finally {
    _runner = null
  }
}
