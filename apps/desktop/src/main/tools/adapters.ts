import type { BrowserWindow } from 'electron'
import { app, clipboard, Notification } from 'electron'
import { existsSync } from 'fs'
import { dirname, join, resolve, sep } from 'path'
import koffi from 'koffi'
import { z } from 'zod'
import type { Observation, ToolDef } from './types'
import { register } from './registry'
import * as b from '../automation/backend'
import { messageBeep } from '../automation/native/win32'
import { openPath, startApp, openUrl } from './appOpen'
import { registerActionTools } from './actionTools'
import { registerSkillTools } from './skillTools'
import { registerPluginTools } from './pluginTools'
import { WEB_FETCH_TOOL, WEB_SEARCH_TOOL } from './webTools'

// ── Result mapping helpers ──

/** Backend numeric: 1 → ok, 0 → fail */
function numResult(n: number): Observation {
  return n === 1 ? { ok: true } : { ok: false, message: 'operation failed' }
}

// ── System feedback ──
function findSoundFile(name: string): string | null {
  // Trust-boundary guard: `name` is tool input joined into paths. Allow only a
  // plain basename, and re-verify the resolved path stays inside the sounds
  // dir before touching the filesystem.
  if (!/^[a-z0-9_-]+\.wav$/.test(name)) return null
  const candidates: string[] = []
  try {
    if (app?.isPackaged && typeof process.resourcesPath === 'string') candidates.push(join(process.resourcesPath, 'sounds', name))
    if (typeof app?.getAppPath === 'function') {
      const appPath = app.getAppPath()
      candidates.push(join(appPath, 'resources', 'sounds', name))
      candidates.push(join(appPath, '..', 'resources', 'sounds', name))
      candidates.push(join(appPath, '..', '..', 'resources', 'sounds', name))
    }
  } catch { /* electron app not available */ }
  const cwd = process.cwd()
  candidates.push(join(cwd, 'resources', 'sounds', name))
  candidates.push(join(cwd, 'apps', 'desktop', 'resources', 'sounds', name))
  for (const p of candidates) {
    try {
      const full = resolve(p)
      if (!full.startsWith(resolve(dirname(p)) + sep)) continue
      if (existsSync(full)) return full
    } catch { /* ignore */ }
  }
  return null
}
const SND_ASYNC = 0x0001
const SND_FILENAME = 0x00020000
// Cached winmm handle: PlaySoundW with SND_ASYNC returns immediately, so one
// module-level koffi.load beats a DLL reload per beep and never blocks the
// event loop waiting for playback.
let cachedWinmm: ReturnType<typeof koffi.load> | null = null
function winPlaySound(path: string): boolean {
  if (process.platform !== 'win32') return false
  try {
    cachedWinmm ??= koffi.load('winmm.dll')
    const fn = cachedWinmm.stdcall('PlaySoundW', 'bool', ['str16', 'void *', 'uint32']) as (p: string, hmod: null, flags: number) => boolean
    return fn(path, null, SND_FILENAME | SND_ASYNC)
  } catch { return false }
}

/** findPicOp/findColorOp: ret=0 → found, ret=-1 → miss */
function findResult(r: { ret: number; x: number; y: number }): Observation {
  if (r.ret === 0) return { ok: true, value: { ret: r.ret, x: r.x, y: r.y } }
  return { ok: false, message: 'not found', fatiaoCode: 'FIND_FAIL' }
}

// ── Tool definitions ──

// ── Mouse ──
export const CORE_TOOLS: ToolDef[] = [
  {
    name: 'mouse.moveTo',
    description: '移动鼠标到绝对坐标',
    schema: z.object({ x: z.number(), y: z.number() }),
    fn: (args) => numResult(b.moveTo((args as { x: number; y: number }).x, (args as { x: number; y: number }).y))
  },
  {
    name: 'mouse.moveR',
    description: '相对移动鼠标',
    schema: z.object({ rx: z.number(), ry: z.number() }),
    fn: (args) => numResult(b.moveR((args as { rx: number; ry: number }).rx, (args as { rx: number; ry: number }).ry))
  },
  {
    name: 'mouse.leftClick',
    description: '鼠标左键单击',
    schema: z.object({}),
    fn: () => numResult(b.leftClick())
  },
  {
    name: 'mouse.rightClick',
    description: '鼠标右键单击',
    schema: z.object({}),
    fn: () => numResult(b.rightClick())
  },
  {
    name: 'mouse.middleClick',
    description: '鼠标中键单击',
    schema: z.object({}),
    fn: () => numResult(b.middleClick())
  },
  {
    name: 'mouse.leftDown',
    description: '鼠标左键按下',
    schema: z.object({}),
    fn: () => numResult(b.leftDown())
  },
  {
    name: 'mouse.leftUp',
    description: '鼠标左键弹起',
    schema: z.object({}),
    fn: () => numResult(b.leftUp())
  },
  {
    name: 'mouse.rightDown',
    description: '鼠标右键按下',
    schema: z.object({}),
    fn: () => numResult(b.rightDown())
  },
  {
    name: 'mouse.rightUp',
    description: '鼠标右键弹起',
    schema: z.object({}),
    fn: () => numResult(b.rightUp())
  },
  {
    name: 'mouse.wheelUp',
    description: '滚轮向上',
    schema: z.object({}),
    fn: () => numResult(b.wheelUp())
  },
  {
    name: 'mouse.wheelDown',
    description: '滚轮向下',
    schema: z.object({}),
    fn: () => numResult(b.wheelDown())
  },
  {
    name: 'mouse.doubleClick',
    description: '鼠标左键双击',
    schema: z.object({}),
    fn: () => b.doubleClick().then((n) => numResult(n))
  },

  // ── Keyboard ──
  {
    name: 'key.press',
    description: '按键按下并弹起',
    schema: z.object({ vk: z.number() }),
    fn: (args) => numResult(b.keyPress((args as { vk: number }).vk))
  },
  {
    name: 'key.down',
    description: '按键按下',
    schema: z.object({ vk: z.number() }),
    fn: (args) => numResult(b.keyDown((args as { vk: number }).vk))
  },
  {
    name: 'key.up',
    description: '按键弹起',
    schema: z.object({ vk: z.number() }),
    fn: (args) => numResult(b.keyUp((args as { vk: number }).vk))
  },
  {
    name: 'key.getState',
    description: '获取按键状态（按下为 true，弹起为 false）',
    schema: z.object({ vk: z.number() }),
    fn: (args) => {
      const v = b.getKeyState((args as { vk: number }).vk)
      return { ok: true as const, value: v }
    }
  },
  {
    name: 'key.sendText',
    description: '发送 Unicode 文本到指定窗口或前台窗口',
    schema: z.object({
      text: z.string().min(1).max(8192),
      title: z.string().optional(),
      hwnd: z.number().optional()
    }),
    fn: (args) => {
      const a = args as { text: string; title?: string; hwnd?: number }
      return b.sendText(a.text, a.hwnd, a.title)
    }
  },

  // ── Vision ──
  {
    name: 'vision.capture',
    description: '截取指定区域保存到文件',
    schema: z.object({ x1: z.number(), y1: z.number(), x2: z.number(), y2: z.number(), file: z.string() }),
    fn: (args) => {
      const a = args as { x1: number; y1: number; x2: number; y2: number; file: string }
      return numResult(b.capture(a.x1, a.y1, a.x2, a.y2, a.file))
    }
  },
  {
    name: 'vision.getColor',
    description: '获取指定坐标颜色',
    schema: z.object({ x: z.number(), y: z.number() }),
    fn: (args) => {
      const a = args as { x: number; y: number }
      return { ok: true as const, value: b.getColor(a.x, a.y) }
    }
  },
  {
    name: 'vision.findPic',
    description: '区域找图',
    schema: z.object({
      x1: z.number(), y1: z.number(), x2: z.number(), y2: z.number(),
      picName: z.string(),
      deltaColor: z.string().optional().default(''),
      sim: z.number().optional().default(0.9)
    }),
    fn: (args) => {
      const a = args as { x1: number; y1: number; x2: number; y2: number; picName: string; deltaColor?: string; sim?: number }
      return findResult(b.findPicOp(a.x1, a.y1, a.x2, a.y2, a.picName, a.deltaColor ?? '', a.sim ?? 0.9))
    }
  },
  {
    name: 'vision.findColor',
    description: '区域找色',
    schema: z.object({
      x1: z.number(), y1: z.number(), x2: z.number(), y2: z.number(),
      color: z.string(),
      sim: z.number().optional().default(0.9)
    }),
    fn: (args) => {
      const a = args as { x1: number; y1: number; x2: number; y2: number; color: string; sim?: number }
      return findResult(b.findColorOp(a.x1, a.y1, a.x2, a.y2, a.color, a.sim ?? 0.9))
    }
  },
  {
    name: 'vision.cmpColor',
    description: '比较指定坐标颜色',
    schema: z.object({
      x: z.number(), y: z.number(),
      color: z.string(),
      sim: z.number().optional().default(0.9)
    }),
    fn: (args) => {
      const a = args as { x: number; y: number; color: string; sim?: number }
      const r = b.cmpColorOp(a.x, a.y, a.color, a.sim ?? 0.9)
      return { ok: true as const, value: r === 1 }
    }
  },

  // ── Window ──
  {
    name: 'window.find',
    description: '查找窗口',
    schema: z.object({
      className: z.string().optional(),
      title: z.string().optional()
    }),
    fn: (args) => {
      const a = args as { className?: string; title?: string }
      const hwnd = b.findWindow(a.className ?? null, a.title ?? null)
      return { ok: true as const, value: hwnd }
    }
  },
  {
    name: 'window.bind',
    description: '绑定窗口',
    schema: z.object({
      hwnd: z.number(),
      display: z.string().optional().default('normal'),
      mouse: z.string().optional().default('normal'),
      keypad: z.string().optional().default('normal'),
      public: z.boolean().optional().default(false)
    }),
    fn: (args) => {
      const a = args as { hwnd: number; display?: string; mouse?: string; keypad?: string; public?: boolean }
      const mode = a.public ? 1 : 0
      return numResult(b.bindWindow(a.hwnd, a.display ?? 'normal', a.mouse ?? 'normal', a.keypad ?? 'normal', mode))
    }
  },
  {
    name: 'window.unbind',
    description: '解除窗口绑定',
    schema: z.object({}),
    fn: () => numResult(b.unBindWindow())
  },
  {
    name: 'window.isBind',
    description: '检查窗口是否已绑定',
    schema: z.object({ hwnd: z.number() }),
    fn: (args) => {
      const a = args as { hwnd: number }
      return { ok: true as const, value: b.isBind(a.hwnd) === 1 }
    }
  },
  {
    name: 'window.getTitle',
    description: '获取窗口标题',
    schema: z.object({ hwnd: z.number() }),
    fn: (args) => {
      const a = args as { hwnd: number }
      const value = b.getWindowTitle(a.hwnd)
      return { ok: true as const, value }
    }
  },
  {
    name: 'window.getClientRect',
    description: '获取窗口客户区屏幕坐标',
    schema: z.object({ hwnd: z.number() }),
    fn: (args) => {
      const a = args as { hwnd: number }
      const rect = b.getClientRect(a.hwnd)
      if (!rect.ok) return { ok: false as const, message: '获取窗口客户区失败' }
      return { ok: true as const, value: { x1: rect.x1, y1: rect.y1, x2: rect.x2, y2: rect.y2 } }
    }
  },
  {
    name: 'window.getMousePointWindow',
    description: '获取鼠标所在窗口句柄',
    schema: z.object({}),
    fn: () => {
      const hwnd = b.getMousePointWindow()
      return { ok: true as const, value: hwnd }
    }
  },
  {
    name: 'window.getState',
    description: '获取窗口状态（是否存在、激活、最小化、最大化、置顶、挂起等）',
    schema: z.object({ hwnd: z.number() }),
    fn: (args) => {
      const a = args as { hwnd: number }
      const value = b.getWindowState(a.hwnd)
      return { ok: true as const, value }
    }
  },
  {
    name: 'window.setState',
    description: '设置窗口状态',
    schema: z.object({
      hwnd: z.number(),
      state: z.enum(['close', 'topmost', 'untopmost', 'lock', 'unlock', 'hide', 'show', 'minimize', 'maximize'])
    }),
    fn: (args) => {
      const a = args as { hwnd: number; state: string }
      return numResult(b.setWindowState(a.hwnd, a.state))
    }
  },
  {
    name: 'window.setPos',
    description: '设置窗口位置',
    schema: z.object({ hwnd: z.number(), x: z.number(), y: z.number() }),
    fn: (args) => {
      const a = args as { hwnd: number; x: number; y: number }
      return numResult(b.setWindowPos(a.hwnd, a.x, a.y))
    }
  },
  {
    name: 'window.setSize',
    description: '设置窗口大小',
    schema: z.object({ hwnd: z.number(), width: z.number(), height: z.number() }),
    fn: (args) => {
      const a = args as { hwnd: number; width: number; height: number }
      return numResult(b.setWindowSize(a.hwnd, a.width, a.height))
    }
  },
  {
    name: 'window.setClientSize',
    description: '设置窗口客户区大小',
    schema: z.object({ hwnd: z.number(), width: z.number(), height: z.number() }),
    fn: (args) => {
      const a = args as { hwnd: number; width: number; height: number }
      return numResult(b.setWindowClientSize(a.hwnd, a.width, a.height))
    }
  },
  {
    name: 'window.setTitle',
    description: '设置窗口标题',
    schema: z.object({ hwnd: z.number(), title: z.string().max(2048) }),
    fn: (args) => {
      const a = args as { hwnd: number; title: string }
      return numResult(b.setWindowTitle(a.hwnd, a.title))
    }
  },
  {
    name: 'window.setTransparent',
    description: '设置窗口透明度（0=完全透明/不可见，255=完全不透明）',
    schema: z.object({ hwnd: z.number(), alpha: z.number().min(0).max(255) }),
    fn: (args) => {
      const a = args as { hwnd: number; alpha: number }
      return numResult(b.setTransparent(a.hwnd, a.alpha))
    }
  },

  // ── Click convenience ──
  {
    name: 'window.clickClient',
    description: '点击窗口客户区指定百分比位置（0-100）',
    schema: z.object({
      hwnd: z.number().optional(),
      title: z.string().optional(),
      percentX: z.number().min(0).max(100),
      percentY: z.number().min(0).max(100),
      button: z.enum(['left', 'right']).optional().default('left')
    }),
    fn: (args) => {
      const a = args as { hwnd?: number; title?: string; percentX: number; percentY: number; button?: 'left' | 'right' }
      let h = a.hwnd
      if (h == null || !b.isWindow(h)) {
        if (a.title) {
          h = b.findWindow(null, a.title)
        }
      }
      if (!h || !b.isWindow(h)) {
        return { ok: false as const, message: 'window not found' }
      }
      const rect = b.getClientRect(h)
      if (!rect.ok) return { ok: false as const, message: 'getClientRect failed' }
      const sx = rect.x1 + (rect.x2 - rect.x1) * a.percentX / 100
      const sy = rect.y1 + (rect.y2 - rect.y1) * a.percentY / 100
      b.moveTo(Math.round(sx), Math.round(sy))
      const btn = a.button ?? 'left'
      const clickR = btn === 'right' ? b.rightClick() : b.leftClick()
      return numResult(clickR)
    }
  },
  {
    name: 'vision.clickPic',
    description: '找图并点击（找到则移动+点击，找不到返回 FIND_FAIL）',
    schema: z.object({
      x1: z.number(), y1: z.number(), x2: z.number(), y2: z.number(),
      picName: z.string(),
      deltaColor: z.string().optional().default(''),
      sim: z.number().optional().default(0.9),
      offsetX: z.number().optional().default(0),
      offsetY: z.number().optional().default(0),
      button: z.enum(['left', 'right']).optional().default('left')
    }),
    fn: (args) => {
      const a = args as { x1: number; y1: number; x2: number; y2: number; picName: string; deltaColor?: string; sim?: number; offsetX?: number; offsetY?: number; button?: 'left' | 'right' }
      const fr = b.findPicOp(a.x1, a.y1, a.x2, a.y2, a.picName, a.deltaColor ?? '', a.sim ?? 0.9)
      if (fr.ret !== 0) return { ok: false as const, message: 'not found', fatiaoCode: 'FIND_FAIL' }
      const cx = fr.x + (a.offsetX ?? 0)
      const cy = fr.y + (a.offsetY ?? 0)
      b.moveTo(cx, cy)
      const btn = a.button ?? 'left'
      const clickR = btn === 'right' ? b.rightClick() : b.leftClick()
      return { ok: true as const, value: { x: fr.x, y: fr.y } }
    }
  },

  // ── App ──
  {
    name: 'app.openPath',
    description: '用系统默认程序打开文件或文件夹路径',
    schema: z.object({ path: z.string().min(1) }),
    fn: (args) => openPath(args as { path: string })
  },
  {
    name: 'app.start',
    description: '启动常见应用或已存在的 exe（白名单；禁止 cmd/powershell）',
    schema: z.object({
      target: z.string().min(1),
      args: z.array(z.string()).max(8).optional()
    }),
    fn: (args) => {
      const a = args as { target: string; args?: string[] }
      return startApp(a.target, a.args)
    }
  },
  {
    name: 'app.openUrl',
    description: '在默认浏览器中打开 URL（仅 https 和 localhost http）',
    schema: z.object({ url: z.string().min(1) }),
    fn: (args) => openUrl(args as { url: string })
  },

  // ── System ──
  {
    name: 'system.beep',
    description: '播放系统提示音',
    schema: z.object({
      times: z.number().int().min(1).max(10).optional().default(1)
    }),
    fn: async (args) => {
      const a = args as { times?: number }
      const n = a.times ?? 1
      for (let i = 0; i < n; i++) {
        messageBeep(0)
        if (i < n - 1) await new Promise((r) => setTimeout(r, 150))
      }
      return { ok: true as const }
    }
  },
  {
    name: 'system.playSound',
    description: '播放提示音（done/error/notify，三连音，间隔 150ms）',
    // `volume` is best-effort: PlaySoundW ignores it. Schema kept for API stability.
    schema: z.object({ name: z.enum(['done', 'error', 'notify']).optional().default('done'), volume: z.number().min(0).max(1).optional() }),
    fn: async (args) => {
      const a = args as { name?: 'done' | 'error' | 'notify'; volume?: number }
      const wav = a.name === 'done' ? findSoundFile('done.wav') : null
      for (let i = 0; i < 3; i++) {
        if (!wav || !winPlaySound(wav)) (messageBeep as unknown as (t: number) => boolean)(0)
        if (i < 2) await new Promise((r) => setTimeout(r, 150))
      }
      return { ok: true as const }
    }
  },
  {
    name: 'system.notify',
    description: '发送系统通知',
    schema: z.object({ title: z.string().min(1).max(200), body: z.string().max(1000).optional(), silent: z.boolean().optional() }),
    fn: (args) => {
      const a = args as { title: string; body?: string; silent?: boolean }
      try { if (Notification.isSupported()) { new Notification({ title: a.title, body: a.body, silent: a.silent }).show(); return { ok: true as const, value: { delivered: true } } } } catch { /* fall through */ }
      return { ok: true as const, value: { delivered: false } }
    }
  },
  {
    name: 'process.kill',
    description: '终止指定进程（PID）',
    schema: z.object({ pid: z.number().int().positive() }),
    fn: (args) => {
      const a = args as { pid: number }
      if (a.pid === process.pid) {
        return { ok: false as const, message: 'cannot kill self', fatiaoCode: 'E_ACCESS_DENIED' }
      }
      // deny killing parent
      try {
        if (a.pid === process.ppid) {
          return { ok: false as const, message: 'cannot kill parent process', fatiaoCode: 'E_ACCESS_DENIED' }
        }
      } catch {
        // process.ppid may not be available on all platforms
      }
      try {
        process.kill(a.pid)
        return { ok: true as const }
      } catch (err: unknown) {
        const code = (err as NodeJS.ErrnoException).code
        const message = err instanceof Error ? err.message : String(err)
        if (code === 'ESRCH') {
          return { ok: false as const, message: `process ${a.pid} not found`, fatiaoCode: 'ESRCH' }
        }
        if (code === 'EPERM') {
          return { ok: false as const, message, fatiaoCode: 'E_ACCESS_DENIED' }
        }
        return { ok: false as const, message }
      }
    }
  },

  // ── Web ──
  WEB_FETCH_TOOL,
  WEB_SEARCH_TOOL,

  // ── Clipboard ──
  {
    name: 'clipboard.get',
    description: '读取剪贴板文本内容',
    schema: z.object({}),
    fn: () => ({ ok: true as const, value: clipboard.readText() })
  },
  {
    name: 'clipboard.set',
    description: '写入文本到剪贴板',
    schema: z.object({ text: z.string().max(1_000_000) }),
    fn: (args) => {
      try {
        clipboard.writeText((args as { text: string }).text)
        return { ok: true as const }
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err)
        return { ok: false as const, message }
      }
    }
  }
]

// ── Self-check ──
export const CORE_TOOL_NAMES = CORE_TOOLS.map(t => t.name)
if (!CORE_TOOL_NAMES.includes('mouse.moveTo')) throw new Error('core tool check: missing mouse.moveTo')
if (!CORE_TOOL_NAMES.includes('mouse.doubleClick')) throw new Error('core tool check: missing mouse.doubleClick')
if (!CORE_TOOL_NAMES.includes('key.getState')) throw new Error('core tool check: missing key.getState')
if (!CORE_TOOL_NAMES.includes('app.openPath') || !CORE_TOOL_NAMES.includes('app.start')) {
  throw new Error('core tool check: missing app.openPath/app.start')
}

export function registerCoreTools(
  getMainWindow: () => BrowserWindow | null,
): void {
  for (const def of CORE_TOOLS) {
    register(def)
  }
  registerActionTools()
  registerSkillTools()
  registerPluginTools()
}
