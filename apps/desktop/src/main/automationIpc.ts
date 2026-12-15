import { ipcMain, type BrowserWindow } from 'electron'
import { isTrustedSenderForEvent } from './ipcSender'
import { z } from 'zod'
// S5b: read the active windows pack backend so renderer-facing
// automation calls can resolve through its tool handlers (hostBridge is a
// cycle-free leaf — automationIpc is imported only by index.ts). Preferring
// the pack keeps the shippable koffi engine as source of truth with host
// fallback when the pack is absent.
import { activePackBackends, invokePluginService } from './plugins/hostBridge'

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
const MoveRSchema = z.object({ rx: z.number().int(), ry: z.number().int() })
const KeySchema = z.object({ vk: z.number().int().min(0).max(0xff) })
const GetColorSchema = z.object({ x: z.number().int(), y: z.number().int() })
const BindWindowSchema = z.object({
  hwnd: z.number().int(),
  display: z.string().default('normal'),
  mouse: z.string().default('normal'),
  keypad: z.string().default('normal'),
  mode: z.number().int().default(0)
})
const IsBindSchema = z.object({ hwnd: z.number().int() })
const FindWindowSchema = z.object({
  class_name: z.string().nullable().default(null),
  title: z.string().nullable().default(null)
})
const HwndSchema = z.object({ hwnd: z.number().int() })
const CaptureSchema = z.object({
  x1: z.number().int(), y1: z.number().int(),
  x2: z.number().int(), y2: z.number().int(),
  file: z.string()
})
const FindPicSchema = z.object({
  x1: z.number().int(), y1: z.number().int(),
  x2: z.number().int(), y2: z.number().int(),
  pic_name: z.string(),
  delta_color: z.string().default('000000'),
  sim: z.number().min(0).max(1).default(1)
})
const FindColorSchema = z.object({
  x1: z.number().int(), y1: z.number().int(),
  x2: z.number().int(), y2: z.number().int(),
  color: z.string(),
  sim: z.number().min(0).max(1).default(1)
})
const CmpColorSchema = z.object({
  x: z.number().int(), y: z.number().int(),
  color: z.string(),
  sim: z.number().min(0).max(1).default(1)
})

function isDxBind(params: { display: string; mouse: string; keypad: string }): boolean {
  const d = (params.display ?? '').toLowerCase()
  const m = (params.mouse ?? '').toLowerCase()
  const k = (params.keypad ?? '').toLowerCase()
  return d === 'dx' || d.startsWith('dx') || m.includes('dx') || k.includes('dx')
}

// ── Helpers ──
function formatZodError(err: z.ZodError): string {
  return (err.issues as { path: PropertyKey[]; message: string }[])
    .map((e) => `${e.path.join('.')}: ${e.message}`)
    .join('; ')
}

function mapError(err: unknown): { message: string; fatiaoCode?: string; zod?: boolean } {
  if (err instanceof z.ZodError) {
    return { message: formatZodError(err), zod: true }
  }
  const message = err instanceof Error ? err.message : String(err)
  return { message }
}

// ── Pack-backed resolution (S5b) ──
// Route renderer-facing automation calls through the windows pack backend's
// tool handlers (the same koffi engine, shippable independently). Fail-closed: if
// the pack backend is inactive or the tool is absent, throw (the caller maps the
// error onto a failure response). Pack tool handlers return Observation shapes;
// obsToResult maps them onto the {ok, value} contract the renderer already
// consumes so behavior is identical.
type PackObs = { ok: boolean; value?: unknown; message?: string; fatiaoCode?: string }

function obsToResult(obs: PackObs): Result<unknown> {
  return obs.ok
    ? success(obs.value)
    : failure({ message: obs.message ?? 'pack tool failed', fatiaoCode: obs.fatiaoCode })
}

async function resolveWindowsTool(
  toolId: string,
  args: Record<string, unknown>,
): Promise<Result<unknown>> {
  const be = activePackBackends.get('windows')
  const t = be?.tools.get(toolId)
  if (!be || !t) {
    throw new Error('[automationIpc] windows pack backend not active')
  }
  try {
    const obs = (await t.fn(args)) as PackObs
    return obsToResult(obs)
  } catch (err) {
    return failure(mapError(err))
  }
}

// ── Pack-backed resolution (S6b) ──
// Backend-function-level services (windows pack) for the 5 Win32 ops that
// have no tool-layer equivalent (isBind/getClientRect/findPicOp/findColorOp/
// cmpColorOp). Service arg/return shapes are byte-identical to host backend.ts,
// so the same success()/error wrapping applies unchanged around the returned
// value. Fail-closed: if the pack backend is inactive or the service is
// unregistered, throw (caller maps to failure). Mid-execution errors propagate.
async function resolveWindowsService(
  name: string,
  args: Record<string, unknown>,
): Promise<Result<unknown>> {
  const be = activePackBackends.get('windows')
  if (!be || !be.services.has(name)) {
    throw new Error('[automationIpc] windows pack backend not active')
  }
  // Service present: run it. Mid-execution errors propagate (no host fallback).
  return success(await invokePluginService('windows', name, args))
}

// ── Register handlers ──
export function registerAutomationIpc(getMainWindow?: () => BrowserWindow | null): void {
  // Dashboard connectivity probe (preload automationPing / App.tsx)
  ipcMain.handle('automation:ping', async (e) => {
    if (!isTrustedSenderForEvent(e, getMainWindow)) return failure({ message: 'Untrusted sender' })
    return success({ pong: true as const })
  })

  // ── Mouse ──

  ipcMain.handle('automation:moveTo', async (e, params: unknown) => {
    if (!isTrustedSenderForEvent(e, getMainWindow)) return failure({ message: 'Untrusted sender' })
    try {
      const { x, y } = MoveToSchema.parse(params)
      return await resolveWindowsTool('mouse.moveTo', { x, y })
    } catch (err) {
      return failure(mapError(err))
    }
  })

  ipcMain.handle('automation:moveR', async (e, params: unknown) => {
    if (!isTrustedSenderForEvent(e, getMainWindow)) return failure({ message: 'Untrusted sender' })
    try {
      const { rx, ry } = MoveRSchema.parse(params)
      return await resolveWindowsTool('mouse.moveR', { rx, ry })
    } catch (err) {
      return failure(mapError(err))
    }
  })

  ipcMain.handle('automation:leftClick', async (e) => {
    if (!isTrustedSenderForEvent(e, getMainWindow)) return failure({ message: 'Untrusted sender' })
    try {
      return await resolveWindowsTool('mouse.leftClick', {})
    } catch (err) {
      return failure(mapError(err))
    }
  })

  ipcMain.handle('automation:leftDown', async (e) => {
    if (!isTrustedSenderForEvent(e, getMainWindow)) return failure({ message: 'Untrusted sender' })
    try {
      return await resolveWindowsTool('mouse.leftDown', {})
    } catch (err) {
      return failure(mapError(err))
    }
  })

  ipcMain.handle('automation:leftUp', async (e) => {
    if (!isTrustedSenderForEvent(e, getMainWindow)) return failure({ message: 'Untrusted sender' })
    try {
      return await resolveWindowsTool('mouse.leftUp', {})
    } catch (err) {
      return failure(mapError(err))
    }
  })

  ipcMain.handle('automation:rightClick', async (e) => {
    if (!isTrustedSenderForEvent(e, getMainWindow)) return failure({ message: 'Untrusted sender' })
    try {
      return await resolveWindowsTool('mouse.rightClick', {})
    } catch (err) {
      return failure(mapError(err))
    }
  })

  ipcMain.handle('automation:rightDown', async (e) => {
    if (!isTrustedSenderForEvent(e, getMainWindow)) return failure({ message: 'Untrusted sender' })
    try {
      return await resolveWindowsTool('mouse.rightDown', {})
    } catch (err) {
      return failure(mapError(err))
    }
  })

  ipcMain.handle('automation:rightUp', async (e) => {
    if (!isTrustedSenderForEvent(e, getMainWindow)) return failure({ message: 'Untrusted sender' })
    try {
      return await resolveWindowsTool('mouse.rightUp', {})
    } catch (err) {
      return failure(mapError(err))
    }
  })

  ipcMain.handle('automation:middleClick', async (e) => {
    if (!isTrustedSenderForEvent(e, getMainWindow)) return failure({ message: 'Untrusted sender' })
    try {
      return await resolveWindowsTool('mouse.middleClick', {})
    } catch (err) {
      return failure(mapError(err))
    }
  })

  ipcMain.handle('automation:wheelUp', async (e) => {
    if (!isTrustedSenderForEvent(e, getMainWindow)) return failure({ message: 'Untrusted sender' })
    try {
      return await resolveWindowsTool('mouse.wheelUp', {})
    } catch (err) {
      return failure(mapError(err))
    }
  })

  ipcMain.handle('automation:wheelDown', async (e) => {
    if (!isTrustedSenderForEvent(e, getMainWindow)) return failure({ message: 'Untrusted sender' })
    try {
      return await resolveWindowsTool('mouse.wheelDown', {})
    } catch (err) {
      return failure(mapError(err))
    }
  })

  // ── Keyboard ──

  ipcMain.handle('automation:keyPress', async (e, params: unknown) => {
    if (!isTrustedSenderForEvent(e, getMainWindow)) return failure({ message: 'Untrusted sender' })
    try {
      const { vk } = KeySchema.parse(params)
      return await resolveWindowsTool('key.press', { vk })
    } catch (err) {
      return failure(mapError(err))
    }
  })

  ipcMain.handle('automation:keyDown', async (e, params: unknown) => {
    if (!isTrustedSenderForEvent(e, getMainWindow)) return failure({ message: 'Untrusted sender' })
    try {
      const { vk } = KeySchema.parse(params)
      return await resolveWindowsTool('key.down', { vk })
    } catch (err) {
      return failure(mapError(err))
    }
  })

  ipcMain.handle('automation:keyUp', async (e, params: unknown) => {
    if (!isTrustedSenderForEvent(e, getMainWindow)) return failure({ message: 'Untrusted sender' })
    try {
      const { vk } = KeySchema.parse(params)
      return await resolveWindowsTool('key.up', { vk })
    } catch (err) {
      return failure(mapError(err))
    }
  })

  // ── Bind ──

  ipcMain.handle('automation:bindWindow', async (e, params: unknown) => {
    if (!isTrustedSenderForEvent(e, getMainWindow)) return failure({ message: 'Untrusted sender' })
    try {
      const p = BindWindowSchema.parse(params)
      if (isDxBind(p)) {
        return failure({ message: 'Bind DX mode not supported', fatiaoCode: 'E_BIND_DX' })
      }
      return await resolveWindowsTool(
        'window.bind',
        { hwnd: p.hwnd, display: p.display, mouse: p.mouse, keypad: p.keypad, public: p.mode === 1 }
      )
    } catch (err) {
      return failure(mapError(err))
    }
  })

  ipcMain.handle('automation:unBindWindow', async (e) => {
    if (!isTrustedSenderForEvent(e, getMainWindow)) return failure({ message: 'Untrusted sender' })
    try {
      return await resolveWindowsTool('window.unbind', {})
    } catch (err) {
      return failure(mapError(err))
    }
  })

  ipcMain.handle('automation:isBind', async (e, params: unknown) => {
    if (!isTrustedSenderForEvent(e, getMainWindow)) return failure({ message: 'Untrusted sender' })
    try {
      const { hwnd } = IsBindSchema.parse(params)
      return await resolveWindowsService('isBind', { hwnd })
    } catch (err) {
      return failure(mapError(err))
    }
  })

  // ── Window queries ──

  ipcMain.handle('automation:findWindow', async (e, params: unknown) => {
    if (!isTrustedSenderForEvent(e, getMainWindow)) return failure({ message: 'Untrusted sender' })
    try {
      const { class_name, title } = FindWindowSchema.parse(params)
      return await resolveWindowsTool('window.find', { className: class_name, title })
    } catch (err) {
      return failure(mapError(err))
    }
  })

  ipcMain.handle('automation:getWindowTitle', async (e, params: unknown) => {
    if (!isTrustedSenderForEvent(e, getMainWindow)) return failure({ message: 'Untrusted sender' })
    try {
      const { hwnd } = HwndSchema.parse(params)
      return await resolveWindowsTool('window.getTitle', { hwnd })
    } catch (err) {
      return failure(mapError(err))
    }
  })

  ipcMain.handle('automation:getClientRect', async (e, params: unknown) => {
    if (!isTrustedSenderForEvent(e, getMainWindow)) return failure({ message: 'Untrusted sender' })
    try {
      const { hwnd } = HwndSchema.parse(params)
      return await resolveWindowsService('getClientRect', { hwnd })
    } catch (err) {
      return failure(mapError(err))
    }
  })

  ipcMain.handle('automation:getMousePointWindow', async (e) => {
    if (!isTrustedSenderForEvent(e, getMainWindow)) return failure({ message: 'Untrusted sender' })
    try {
      return await resolveWindowsTool('window.getMousePointWindow', {})
    } catch (err) {
      return failure(mapError(err))
    }
  })

  // ── Capture / Image ──

  ipcMain.handle('automation:capture', async (e, params: unknown) => {
    if (!isTrustedSenderForEvent(e, getMainWindow)) return failure({ message: 'Untrusted sender' })
    try {
      const p = CaptureSchema.parse(params)
      return await resolveWindowsTool('vision.capture', { x1: p.x1, y1: p.y1, x2: p.x2, y2: p.y2, file: p.file })
    } catch (err) {
      return failure(mapError(err))
    }
  })

  ipcMain.handle('automation:getColor', async (e, params: unknown) => {
    if (!isTrustedSenderForEvent(e, getMainWindow)) return failure({ message: 'Untrusted sender' })
    try {
      const p = GetColorSchema.parse(params)
      return await resolveWindowsTool('vision.getColor', { x: p.x, y: p.y })
    } catch (err) {
      return failure(mapError(err))
    }
  })

  ipcMain.handle('automation:findPic', async (e, params: unknown) => {
    if (!isTrustedSenderForEvent(e, getMainWindow)) return failure({ message: 'Untrusted sender' })
    try {
      const p = FindPicSchema.parse(params)
      return await resolveWindowsService(
        'findPicOp',
        { x1: p.x1, y1: p.y1, x2: p.x2, y2: p.y2, picName: p.pic_name, deltaColor: p.delta_color, sim: p.sim }
      )
    } catch (err) {
      return failure(mapError(err))
    }
  })

  ipcMain.handle('automation:findColor', async (e, params: unknown) => {
    if (!isTrustedSenderForEvent(e, getMainWindow)) return failure({ message: 'Untrusted sender' })
    try {
      const p = FindColorSchema.parse(params)
      return await resolveWindowsService(
        'findColorOp',
        { x1: p.x1, y1: p.y1, x2: p.x2, y2: p.y2, colorStr: p.color, sim: p.sim }
      )
    } catch (err) {
      return failure(mapError(err))
    }
  })

  ipcMain.handle('automation:cmpColor', async (e, params: unknown) => {
    if (!isTrustedSenderForEvent(e, getMainWindow)) return failure({ message: 'Untrusted sender' })
    try {
      const p = CmpColorSchema.parse(params)
      return await resolveWindowsService(
        'cmpColorOp',
        { x: p.x, y: p.y, colorStr: p.color, sim: p.sim }
      )
    } catch (err) {
      return failure(mapError(err))
    }
  })
}
