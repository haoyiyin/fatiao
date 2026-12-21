import { ipcMain, nativeTheme } from 'electron'
import { z } from 'zod'
import {
  getMainSettings,
  setMainSettings,
  getDataRoot,
  getApprovalSettings,
  setApprovalSettings,
  APPROVAL_PATTERN_MAX_COUNT,
  APPROVAL_PATTERN_MAX_CHARS,
  APPROVAL_SMART_POLICY_MAX_CHARS,
  APPROVAL_TIMEOUT_MIN_SEC,
  APPROVAL_TIMEOUT_MAX_SEC,
  type ApprovalSettings,
  type MainSettings,
} from './settings/store'
import * as approvalMemory from './agent/approvalMemory'
import { capabilityEnabled } from './pluginHost/capabilityRegistry'
import { sandboxSupported } from './agent/sandbox/darwin'
import { isTrustedSenderForEvent, setMainWindowGetter } from './ipcSender'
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
  sandboxHardening: boolean
  platform: NodeJS.Platform
  sandboxAvailable: boolean
  // macOS TCC microphone state (permissions.ts). 'unknown' everywhere off darwin.
  microphoneAccess: MediaAccessState
  /** #165 主动消息：开关与用户口头要求（默认 true / ''）。 */
  proactiveEnabled: boolean
  /** 用户对主动消息的自由文本要求（≤500）。空串 = 无额外要求。 */
  proactiveGuidance: string
}

function buildSettingsValue(): SettingsValue {
  const s = getMainSettings()
  return {
    agentSandbox: s.agentSandbox,
    agentMemory: capabilityEnabled(getDataRoot() ?? undefined, 'memory'),
    agentSelfImprove: s.agentSelfImprove,
    sandboxHardening: s.sandboxHardening,
    platform: process.platform,
    sandboxAvailable: sandboxSupported(),
    microphoneAccess: getMicrophoneAccessState(),
    proactiveEnabled: s.proactiveEnabled,
    proactiveGuidance: s.proactiveGuidance,
  }
}

// ── Zod for set ──
const SetSettingsSchema = z.object({
  agentSandbox: z.boolean().optional(),
  agentSelfImprove: z.boolean().optional(),
  sandboxHardening: z.boolean().optional(),
  /** #165 主动消息 master switch + 用户口头要求。These are host-owned
   *  security-ish knobs, so they go through the same strict schema as the sandbox
   *  switches. `proactiveGuidance` is written by the agent tool `proactive.prefs`
   *  (natural language), not by a settings-page control. */
  proactiveEnabled: z.boolean().optional(),
  proactiveGuidance: z.string().max(500).optional(),
})

// ── Format Zod errors ──
function formatZodError(err: z.ZodError): string {
  return (err.issues as { path: PropertyKey[]; message: string }[])
    .map((e) => `${e.path.join('.')}: ${e.message}`)
    .join('; ')
}

export function registerSettingsIpc(getMainWindow?: () => import('electron').BrowserWindow | null): void {
  if (getMainWindow) setMainWindowGetter(getMainWindow)
  ipcMain.handle('settings:get', async (e): Promise<Result<SettingsValue>> => {
    if (!isTrustedSenderForEvent(e, getMainWindow)) return failure('Untrusted sender')
    try {
      return success(buildSettingsValue())
    } catch (err) {
      return failure(err instanceof Error ? err.message : String(err))
    }
  })

  ipcMain.handle('settings:set', async (e, params: unknown): Promise<Result<SettingsValue>> => {
    if (!isTrustedSenderForEvent(e, getMainWindow)) return failure('Untrusted sender')
    try {
      const parsed = SetSettingsSchema.safeParse(params)
      if (!parsed.success) {
        return failure(formatZodError(parsed.error))
      }
      // Only write if there's actually a field to set
      if (Object.keys(parsed.data).length > 0) {
        const prev = getMainSettings()
        setMainSettings(parsed.data)
        const next = parsed.data
        const poolAffectingChanged =
          (next.agentSandbox !== undefined && next.agentSandbox !== prev.agentSandbox) ||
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
      if (!isTrustedSenderForEvent(e, getMainWindow)) {
        return failure('Untrusted sender')
      }
      const parsed = z.object({}).strict().safeParse(params)
      if (!parsed.success) return failure(formatZodError(parsed.error))
      return success(await openMicrophoneSettings())
    } catch (err) {
      return failure(err instanceof Error ? err.message : String(err))
    }
  })

  ipcMain.handle('settings:getApproval', async (e, params: unknown): Promise<Result<{ settings: ApprovalSettings; memory: ReturnType<typeof approvalMemory.list> }>> => {
    try {
      if (!isTrustedSenderForEvent(e, getMainWindow)) return failure('Untrusted sender')
      const parsed = z.object({}).strict().safeParse(params ?? {})
      if (!parsed.success) return failure(formatZodError(parsed.error))
      return success({ settings: getApprovalSettings(), memory: approvalMemory.list() })
    } catch (err) {
      return failure(err instanceof Error ? err.message : String(err))
    }
  })

  ipcMain.handle('settings:setApproval', async (e, params: unknown): Promise<Result<ApprovalSettings>> => {
    try {
      if (!isTrustedSenderForEvent(e, getMainWindow)) return failure('Untrusted sender')
      const SetApprovalSchema = z.object({
        allowPatterns: z
          .array(z.string().max(APPROVAL_PATTERN_MAX_CHARS))
          .max(APPROVAL_PATTERN_MAX_COUNT)
          .optional(),
        denyPatterns: z
          .array(z.string().max(APPROVAL_PATTERN_MAX_CHARS))
          .max(APPROVAL_PATTERN_MAX_COUNT)
          .optional(),
        smartPolicy: z.string().max(APPROVAL_SMART_POLICY_MAX_CHARS).optional(),
        timeoutSec: z
          .number()
          .int()
          .min(APPROVAL_TIMEOUT_MIN_SEC)
          .max(APPROVAL_TIMEOUT_MAX_SEC)
          .optional(),
      })
      const parsed = SetApprovalSchema.safeParse(params)
      if (!parsed.success) return failure(formatZodError(parsed.error))
      return success(setApprovalSettings(parsed.data))
    } catch (err) {
      return failure(err instanceof Error ? err.message : String(err))
    }
  })

  ipcMain.handle('settings:revokeApprovalMemory', async (e, params: unknown): Promise<Result<{ removed: boolean; memory: ReturnType<typeof approvalMemory.list> }>> => {
    try {
      if (!isTrustedSenderForEvent(e, getMainWindow)) return failure('Untrusted sender')
      const parsed = z.object({ id: z.string().min(1) }).safeParse(params)
      if (!parsed.success) return failure(formatZodError(parsed.error))
      const removed = approvalMemory.revoke(parsed.data.id)
      return success({ removed, memory: approvalMemory.list() })
    } catch (err) {
      return failure(err instanceof Error ? err.message : String(err))
    }
  })

  ipcMain.handle('settings:clearApprovalMemory', async (e, params: unknown): Promise<Result<{ memory: ReturnType<typeof approvalMemory.list> }>> => {
    try {
      if (!isTrustedSenderForEvent(e, getMainWindow)) return failure('Untrusted sender')
      const parsed = z.object({}).strict().safeParse(params ?? {})
      if (!parsed.success) return failure(formatZodError(parsed.error))
      approvalMemory.clear()
      return success({ memory: approvalMemory.list() })
    } catch (err) {
      return failure(err instanceof Error ? err.message : String(err))
    }
  })
}

// theme is renderer-owned (localStorage); main keeps session-only themeSource.
export function registerThemeIpc(getMainWindow?: () => import('electron').BrowserWindow | null): void {
  if (getMainWindow) setMainWindowGetter(getMainWindow)
  ipcMain.on('theme:set', (event, mode: unknown) => {
    if (!isTrustedSenderForEvent(event, getMainWindow)) return
    if (mode === 'light' || mode === 'dark' || mode === 'system') nativeTheme.themeSource = mode
  })
}
