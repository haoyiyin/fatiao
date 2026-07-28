import { ipcMain } from 'electron'
import { z } from 'zod'

export type AutomationBackend = {
  moveTo(x: number, y: number): number
  moveR(rx: number, ry: number): number
  leftClick(): number
  leftDown(): number
  leftUp(): number
  rightClick(): number
  rightDown(): number
  rightUp(): number
  middleClick(): number
  wheelUp(): number
  wheelDown(): number
  keyPress(vk: number): number
  keyDown(vk: number): number
  keyUp(vk: number): number
  bindWindow(hwnd: number, display: string, mouse: string, keypad: string, mode: number): number
  unBindWindow(): number
  isBind(hwnd: number): number
  findWindow(className: string | null, title: string | null): number
  getWindowTitle(hwnd: number): string
  getClientRect(hwnd: number): { ok: boolean; x1: number; y1: number; x2: number; y2: number }
  getMousePointWindow(): number
  capture(x1: number, y1: number, x2: number, y2: number, file: string): number
  getColor(x: number, y: number): string
  findPicOp(x1: number, y1: number, x2: number, y2: number, picName: string, deltaColor: string, sim: number): { ret: number; x: number; y: number }
  findColorOp(x1: number, y1: number, x2: number, y2: number, colorStr: string, sim: number): { ret: number; x: number; y: number }
  cmpColorOp(x: number, y: number, colorStr: string, sim: number): number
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

// ── Register handlers ──
export function registerAutomationIpc(backend: AutomationBackend): void {
  // Dashboard connectivity probe (preload automationPing / App.tsx)
  ipcMain.handle('automation:ping', async () => success({ pong: true as const }))

  // ── Mouse ──

  ipcMain.handle('automation:moveTo', async (_e, params: unknown) => {
    try {
      const { x, y } = MoveToSchema.parse(params)
      return success(backend.moveTo(x, y))
    } catch (err) {
      return failure(mapError(err))
    }
  })

  ipcMain.handle('automation:moveR', async (_e, params: unknown) => {
    try {
      const { rx, ry } = MoveRSchema.parse(params)
      return success(backend.moveR(rx, ry))
    } catch (err) {
      return failure(mapError(err))
    }
  })

  ipcMain.handle('automation:leftClick', async () => {
    try {
      return success(backend.leftClick())
    } catch (err) {
      return failure(mapError(err))
    }
  })

  ipcMain.handle('automation:leftDown', async () => {
    try {
      return success(backend.leftDown())
    } catch (err) {
      return failure(mapError(err))
    }
  })

  ipcMain.handle('automation:leftUp', async () => {
    try {
      return success(backend.leftUp())
    } catch (err) {
      return failure(mapError(err))
    }
  })

  ipcMain.handle('automation:rightClick', async () => {
    try {
      return success(backend.rightClick())
    } catch (err) {
      return failure(mapError(err))
    }
  })

  ipcMain.handle('automation:rightDown', async () => {
    try {
      return success(backend.rightDown())
    } catch (err) {
      return failure(mapError(err))
    }
  })

  ipcMain.handle('automation:rightUp', async () => {
    try {
      return success(backend.rightUp())
    } catch (err) {
      return failure(mapError(err))
    }
  })

  ipcMain.handle('automation:middleClick', async () => {
    try {
      return success(backend.middleClick())
    } catch (err) {
      return failure(mapError(err))
    }
  })

  ipcMain.handle('automation:wheelUp', async () => {
    try {
      return success(backend.wheelUp())
    } catch (err) {
      return failure(mapError(err))
    }
  })

  ipcMain.handle('automation:wheelDown', async () => {
    try {
      return success(backend.wheelDown())
    } catch (err) {
      return failure(mapError(err))
    }
  })

  // ── Keyboard ──

  ipcMain.handle('automation:keyPress', async (_e, params: unknown) => {
    try {
      const { vk } = KeySchema.parse(params)
      return success(backend.keyPress(vk))
    } catch (err) {
      return failure(mapError(err))
    }
  })

  ipcMain.handle('automation:keyDown', async (_e, params: unknown) => {
    try {
      const { vk } = KeySchema.parse(params)
      return success(backend.keyDown(vk))
    } catch (err) {
      return failure(mapError(err))
    }
  })

  ipcMain.handle('automation:keyUp', async (_e, params: unknown) => {
    try {
      const { vk } = KeySchema.parse(params)
      return success(backend.keyUp(vk))
    } catch (err) {
      return failure(mapError(err))
    }
  })

  // ── Bind ──

  ipcMain.handle('automation:bindWindow', async (_e, params: unknown) => {
    try {
      const p = BindWindowSchema.parse(params)
      if (isDxBind(p)) {
        return failure({ message: 'Bind DX mode not supported', fatiaoCode: 'E_BIND_DX' })
      }
      return success(backend.bindWindow(p.hwnd, p.display, p.mouse, p.keypad, p.mode))
    } catch (err) {
      return failure(mapError(err))
    }
  })

  ipcMain.handle('automation:unBindWindow', async () => {
    try {
      return success(backend.unBindWindow())
    } catch (err) {
      return failure(mapError(err))
    }
  })

  ipcMain.handle('automation:isBind', async (_e, params: unknown) => {
    try {
      const { hwnd } = IsBindSchema.parse(params)
      return success(backend.isBind(hwnd))
    } catch (err) {
      return failure(mapError(err))
    }
  })

  // ── Window queries ──

  ipcMain.handle('automation:findWindow', async (_e, params: unknown) => {
    try {
      const { class_name, title } = FindWindowSchema.parse(params)
      return success(backend.findWindow(class_name, title))
    } catch (err) {
      return failure(mapError(err))
    }
  })

  ipcMain.handle('automation:getWindowTitle', async (_e, params: unknown) => {
    try {
      const { hwnd } = HwndSchema.parse(params)
      return success(backend.getWindowTitle(hwnd))
    } catch (err) {
      return failure(mapError(err))
    }
  })

  ipcMain.handle('automation:getClientRect', async (_e, params: unknown) => {
    try {
      const { hwnd } = HwndSchema.parse(params)
      return success(backend.getClientRect(hwnd))
    } catch (err) {
      return failure(mapError(err))
    }
  })

  ipcMain.handle('automation:getMousePointWindow', async () => {
    try {
      return success(backend.getMousePointWindow())
    } catch (err) {
      return failure(mapError(err))
    }
  })

  // ── Capture / Image ──

  ipcMain.handle('automation:capture', async (_e, params: unknown) => {
    try {
      const p = CaptureSchema.parse(params)
      return success(backend.capture(p.x1, p.y1, p.x2, p.y2, p.file))
    } catch (err) {
      return failure(mapError(err))
    }
  })

  ipcMain.handle('automation:getColor', async (_e, params: unknown) => {
    try {
      const p = GetColorSchema.parse(params)
      return success(backend.getColor(p.x, p.y))
    } catch (err) {
      return failure(mapError(err))
    }
  })

  ipcMain.handle('automation:findPic', async (_e, params: unknown) => {
    try {
      const p = FindPicSchema.parse(params)
      return success(backend.findPicOp(p.x1, p.y1, p.x2, p.y2, p.pic_name, p.delta_color, p.sim))
    } catch (err) {
      return failure(mapError(err))
    }
  })

  ipcMain.handle('automation:findColor', async (_e, params: unknown) => {
    try {
      const p = FindColorSchema.parse(params)
      return success(backend.findColorOp(p.x1, p.y1, p.x2, p.y2, p.color, p.sim))
    } catch (err) {
      return failure(mapError(err))
    }
  })

  ipcMain.handle('automation:cmpColor', async (_e, params: unknown) => {
    try {
      const p = CmpColorSchema.parse(params)
      return success(backend.cmpColorOp(p.x, p.y, p.color, p.sim))
    } catch (err) {
      return failure(mapError(err))
    }
  })
}
