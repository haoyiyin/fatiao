import { ipcMain, nativeTheme, BrowserWindow } from 'electron'
import { z } from 'zod'
import { getMainSettings, setMainSettings, getDataRoot, type MainSettings } from './settings/store'
import { capabilityEnabled } from './pluginHost/capabilityRegistry'
import { sandboxSupported } from './agent/sandbox/darwin'
import { isTrustedSender } from './ipcSender'
import { getMicrophoneAccessState, openMicrophoneSettings, type MediaAccessState } from './permissions'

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
  platform: NodeJS.Platform
  sandboxAvailable: boolean
  // macOS TCC microphone state (permissions.ts). 'unknown' everywhere off darwin.
  microphoneAccess: MediaAccessState
}

function buildSettingsValue(): SettingsValue {
  const s = getMainSettings()
  return {
    agentSandbox: s.agentSandbox,
    agentMemory: capabilityEnabled(getDataRoot() ?? undefined, 'memory'),
    agentSelfImprove: s.agentSelfImprove,
    sandboxNetwork: s.sandboxNetwork,
    sandboxHardening: s.sandboxHardening,
    platform: process.platform,
    sandboxAvailable: sandboxSupported(),
    microphoneAccess: getMicrophoneAccessState(),
  }
}

// ── Zod for set ──
const SetSettingsSchema = z.object({
  agentSandbox: z.boolean().optional(),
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

export function registerSettingsIpc(getMainWindow?: () => BrowserWindow | null): void {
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
        setMainSettings(parsed.data as { agentSandbox?: boolean; agentSelfImprove?: boolean; sandboxNetwork?: 'locked' | 'open'; sandboxHardening?: boolean })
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

  // Narrowly-scoped: deep-link the macOS Microphone privacy pane so a denial
  // can be undone. permissions.ts sits BEHIND mediaGate.ts — this only opens
  // System Settings; it never grants or widens who may prompt. No-op/false off
  // darwin (permissions.openMicrophoneSettings). Sender-gated + Zod-validated.
  ipcMain.handle('settings:openMicrophoneSettings', async (e, params: unknown): Promise<Result<boolean>> => {
    try {
      if (!isTrustedSender(e.senderFrame ?? e.sender, (getMainWindow?.() ?? BrowserWindow.getAllWindows()[0])?.webContents ?? null)) {
        return failure('拒绝：IPC 发送方不是主窗口')
      }
      const parsed = z.object({}).strict().safeParse(params)
      if (!parsed.success) return failure(formatZodError(parsed.error))
      return success(await openMicrophoneSettings())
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
