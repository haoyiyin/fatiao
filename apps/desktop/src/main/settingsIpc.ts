import { ipcMain, nativeTheme } from 'electron'
import { z } from 'zod'
import { getMainSettings, setMainSettings, getDataRoot, type MainSettings } from './settings/store'
import { capabilityEnabled } from './pluginHost/capabilityRegistry'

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

// ── Get shape ──
interface SettingsValue {
  agentSandbox: boolean
  agentMemory: boolean
  agentSelfImprove: boolean
  sandboxNetwork: 'locked' | 'open'
  sandboxHardening: boolean
  pdfEmbedWebfonts: boolean
  platform: NodeJS.Platform
  sandboxAvailable: boolean
}

function buildSettingsValue(): SettingsValue {
  const s = getMainSettings()
  return {
    agentSandbox: s.agentSandbox,
    agentMemory: capabilityEnabled(getDataRoot() ?? undefined, 'memory'),
    agentSelfImprove: s.agentSelfImprove,
    sandboxNetwork: s.sandboxNetwork,
    sandboxHardening: s.sandboxHardening,
    pdfEmbedWebfonts: s.pdfEmbedWebfonts !== false,
    platform: process.platform,
    sandboxAvailable: process.platform === 'win32',
  }
}

// ── Zod for set ──
const SetSettingsSchema = z.object({
  agentSandbox: z.boolean().optional(),
  pdfEmbedWebfonts: z.boolean().optional(),
  agentSelfImprove: z.boolean().optional(),
  sandboxNetwork: z.enum(['locked', 'open']).optional(),
  sandboxHardening: z.boolean().optional(),
})

// ── Format Zod errors ──
function formatZodError(err: z.ZodError): string {
  return (err.issues as { path: PropertyKey[]; message: string }[])
    .map((e) => `${e.path.join('.')}: ${e.message}`)
    .join('; ')
}

export function registerSettingsIpc(): void {
  ipcMain.handle('settings:get', async (): Promise<Result<SettingsValue>> => {
    try {
      return success(buildSettingsValue())
    } catch (err) {
      return failure(err instanceof Error ? err.message : String(err))
    }
  })

  ipcMain.handle('settings:set', async (_e, params: unknown): Promise<Result<SettingsValue>> => {
    try {
      const parsed = SetSettingsSchema.safeParse(params)
      if (!parsed.success) {
        return failure(formatZodError(parsed.error))
      }
      // Only write if there's actually a field to set
      if (Object.keys(parsed.data).length > 0) {
        const prev = getMainSettings()
        setMainSettings(parsed.data as { agentSandbox?: boolean; agentSelfImprove?: boolean; sandboxNetwork?: 'locked' | 'open'; sandboxHardening?: boolean; pdfEmbedWebfonts?: boolean })
        const next = parsed.data
        const poolAffectingChanged =
          (next.agentSandbox !== undefined && next.agentSandbox !== prev.agentSandbox) ||
          (next.sandboxNetwork !== undefined && next.sandboxNetwork !== prev.sandboxNetwork) ||
          (next.sandboxHardening !== undefined && next.sandboxHardening !== prev.sandboxHardening) ||
          (next.agentSelfImprove !== undefined && next.agentSelfImprove !== prev.agentSelfImprove)
        if (poolAffectingChanged) {
          try {
            await import('./agent/sandbox/workerHost').then((m) => m.disposeAll('sandbox-setting'))
          } catch {
            // pool teardown is best-effort; setting write already applied
          }
        }
      }
      return success(buildSettingsValue())
    } catch (err) {
      return failure(err instanceof Error ? err.message : String(err))
    }
  })
}

// theme is renderer-owned (localStorage); main keeps session-only themeSource.
export function registerThemeIpc(): void {
  ipcMain.on('theme:set', (_e, mode: unknown) => {
    if (mode === 'light' || mode === 'dark' || mode === 'system') nativeTheme.themeSource = mode
  })
}
