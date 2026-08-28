import type { BrowserWindow } from 'electron'
import { z } from 'zod'
import type { ToolDef } from './types'
import { register } from './registry'
import { registerSkillTools } from './skillTools'
import { registerPluginTools } from './pluginTools'
import { WEB_FETCH_TOOL, WEB_SEARCH_TOOL } from './webTools'

// Fail-closed guard: windowsOps executors are overlaid at registration time by the
// fatiao-windows pack backend (familyTools.loadFamilyExecutors). If the pack is
// absent the family is never registered, so this only fires as a last-resort guard.
const throwUnavailable = (): never => {
  throw new Error('[windowsOps] executor unavailable: fatiao-windows pack backend not active')
}

// ── Tool definitions ──

// ── Mouse ──
export const CORE_TOOLS: ToolDef[] = [
  {
    name: 'mouse.moveTo',
    description: '移动鼠标到绝对坐标。当需要把鼠标移动到屏幕指定坐标操作目标时使用 / Use when you need to move the mouse to an exact screen position to act on a target.',
    schema: z.object({ x: z.number(), y: z.number() }),
    fn: () => throwUnavailable(),
  },
  {
    name: 'mouse.moveR',
    description: '相对移动鼠标。当需要从当前位置按相对偏移移动鼠标时使用 / Use when you need to move the mouse by a relative offset from its current position.',
    schema: z.object({ rx: z.number(), ry: z.number() }),
    fn: () => throwUnavailable(),
  },
  {
    name: 'mouse.leftClick',
    description: '鼠标左键单击。当需要点击鼠标左键触发一次操作时使用 / Use when you need to click the left mouse button to trigger an action.',
    schema: z.object({}),
    fn: () => throwUnavailable(),
  },
  {
    name: 'mouse.rightClick',
    description: '鼠标右键单击。当需要点击鼠标右键打开上下文菜单时使用 / Use when you need to click the right mouse button to open a context menu.',
    schema: z.object({}),
    fn: () => throwUnavailable(),
  },
  {
    name: 'mouse.middleClick',
    description: '鼠标中键单击。当需要点击鼠标中键时使用 / Use when you need to click the middle mouse button.',
    schema: z.object({}),
    fn: () => throwUnavailable(),
  },
  {
    name: 'mouse.leftDown',
    description: '鼠标左键按下。当需要按住左键不放以进行拖拽或连续选择时使用 / Use when you need to press and hold the left button for dragging or continuous selection.',
    schema: z.object({}),
    fn: () => throwUnavailable(),
  },
  {
    name: 'mouse.leftUp',
    description: '鼠标左键弹起。当需要松开左键完成拖拽或选择时使用 / Use when you need to release the left button to finish a drag or selection.',
    schema: z.object({}),
    fn: () => throwUnavailable(),
  },
  {
    name: 'mouse.rightDown',
    description: '鼠标右键按下。当需要按住右键不放时使用 / Use when you need to press and hold the right mouse button.',
    schema: z.object({}),
    fn: () => throwUnavailable(),
  },
  {
    name: 'mouse.rightUp',
    description: '鼠标右键弹起。当需要松开右键时使用 / Use when you need to release the right mouse button.',
    schema: z.object({}),
    fn: () => throwUnavailable(),
  },
  {
    name: 'mouse.wheelUp',
    description: '滚轮向上。当需要向上滚动页面或列表时使用 / Use when you need to scroll up a page or list.',
    schema: z.object({}),
    fn: () => throwUnavailable(),
  },
  {
    name: 'mouse.wheelDown',
    description: '滚轮向下。当需要向下滚动页面或列表时使用 / Use when you need to scroll down a page or list.',
    schema: z.object({}),
    fn: () => throwUnavailable(),
  },
  {
    name: 'mouse.doubleClick',
    description: '鼠标左键双击。当需要双击打开文件或程序时使用 / Use when you need to double-click to open a file or app.',
    schema: z.object({}),
    fn: () => throwUnavailable(),
  },

  // ── Keyboard ──
  {
    name: 'key.press',
    description: '按键按下并弹起。当需要模拟一次完整按键（按下后弹起）时使用 / Use when you need to simulate a full keystroke (press then release).',
    schema: z.object({ vk: z.number() }),
    fn: () => throwUnavailable(),
  },
  {
    name: 'key.down',
    description: '按键按下。当需要按住某个键不放时使用 / Use when you need to press and hold a key.',
    schema: z.object({ vk: z.number() }),
    fn: () => throwUnavailable(),
  },
  {
    name: 'key.up',
    description: '按键弹起。当需要松开之前按下的键时使用 / Use when you need to release a key you held down.',
    schema: z.object({ vk: z.number() }),
    fn: () => throwUnavailable(),
  },
  {
    name: 'key.getState',
    description: '获取按键状态（按下为 true，弹起为 false）。当需要判断某个键当前是否被按下时使用 / Use when you need to check whether a key is currently held down.',
    schema: z.object({ vk: z.number() }),
    fn: () => throwUnavailable(),
  },
  {
    name: 'key.sendText',
    description: '发送 Unicode 文本到指定窗口或前台窗口。当需要向聚焦窗口输入一段文本时使用 / Use when you need to type a block of text into the focused window.',
    schema: z.object({
      text: z.string().min(1).max(8192),
      title: z.string().optional(),
      hwnd: z.number().optional()
    }),
    fn: () => throwUnavailable(),
  },

  // ── Vision ──
  {
    name: 'vision.capture',
    description: '截取指定区域保存到文件。当需要把屏幕某区域截图保存下来时使用 / Use when you need to capture a screen region and save it to a file.',
    schema: z.object({ x1: z.number(), y1: z.number(), x2: z.number(), y2: z.number(), file: z.string() }),
    fn: () => throwUnavailable(),
  },
  {
    name: 'vision.getColor',
    description: '获取指定坐标颜色。当需要读取屏幕上某个点的颜色值时使用 / Use when you need to read the color value at a specific point on screen.',
    schema: z.object({ x: z.number(), y: z.number() }),
    fn: () => throwUnavailable(),
  },
  {
    name: 'vision.findPic',
    description: '区域找图。当需要在屏幕区域中查找目标图片的位置时使用 / Use when you need to locate a target image within a screen region.',
    schema: z.object({
      x1: z.number(), y1: z.number(), x2: z.number(), y2: z.number(),
      picName: z.string(),
      deltaColor: z.string().optional().default(''),
      sim: z.number().optional().default(0.9)
    }),
    fn: () => throwUnavailable(),
  },
  {
    name: 'vision.findColor',
    description: '区域找色。当需要在屏幕区域中查找指定颜色的位置时使用 / Use when you need to locate a specific color within a screen region.',
    schema: z.object({
      x1: z.number(), y1: z.number(), x2: z.number(), y2: z.number(),
      color: z.string(),
      sim: z.number().optional().default(0.9)
    }),
    fn: () => throwUnavailable(),
  },
  {
    name: 'vision.cmpColor',
    description: '比较指定坐标颜色。当需要判断某点的颜色是否与预期匹配时使用 / Use when you need to check whether a point matches an expected color.',
    schema: z.object({
      x: z.number(), y: z.number(),
      color: z.string(),
      sim: z.number().optional().default(0.9)
    }),
    fn: () => throwUnavailable(),
  },

  // ── Window ──
  {
    name: 'window.find',
    description: '查找窗口。当需要按标题或类名定位窗口句柄时使用 / Use when you need to locate a window by its title or class name.',
    schema: z.object({
      className: z.string().optional(),
      title: z.string().optional()
    }),
    fn: () => throwUnavailable(),
  },
  {
    name: 'window.bind',
    description: '绑定窗口。当需要把窗口绑定为后台操作目标时使用 / Use when you need to bind a window as the target for background operations.',
    schema: z.object({
      hwnd: z.number(),
      display: z.string().optional().default('normal'),
      mouse: z.string().optional().default('normal'),
      keypad: z.string().optional().default('normal'),
      public: z.boolean().optional().default(false)
    }),
    fn: () => throwUnavailable(),
  },
  {
    name: 'window.unbind',
    description: '解除窗口绑定。当需要解除当前窗口绑定以恢复前台操作时使用 / Use when you need to unbind the current window and return to normal foreground operation.',
    schema: z.object({}),
    fn: () => throwUnavailable(),
  },
  {
    name: 'window.isBind',
    description: '检查窗口是否已绑定。当需要确认某个窗口是否处于绑定状态时使用 / Use when you need to check whether a window is bound.',
    schema: z.object({ hwnd: z.number() }),
    fn: () => throwUnavailable(),
  },
  {
    name: 'window.getTitle',
    description: '获取窗口标题。当需要读取窗口的标题文本时使用 / Use when you need to read the title text of a window.',
    schema: z.object({ hwnd: z.number() }),
    fn: () => throwUnavailable(),
  },
  {
    name: 'window.getClientRect',
    description: '获取窗口客户区屏幕坐标。当需要获取窗口客户区在屏幕上的位置与尺寸时使用 / Use when you need the on-screen position and size of the client area.',
    schema: z.object({ hwnd: z.number() }),
    fn: () => throwUnavailable(),
  },
  {
    name: 'window.getMousePointWindow',
    description: '获取鼠标所在窗口句柄。当需要知道鼠标当前悬停的窗口时使用 / Use when you need to find which window the mouse is currently over.',
    schema: z.object({}),
    fn: () => throwUnavailable(),
  },
  {
    name: 'window.getState',
    description: '获取窗口状态（是否存在、激活、最小化、最大化、置顶、挂起等）。当需要查询窗口的显示与激活状态时使用 / Use when you need to query the visible and active state of a window.',
    schema: z.object({ hwnd: z.number() }),
    fn: () => throwUnavailable(),
  },
  {
    name: 'window.setState',
    description: '设置窗口状态。当需要最小化、最大化、隐藏或置顶某个窗口时使用 / Use when you need to minimize, maximize, hide, or pin a window.',
    schema: z.object({
      hwnd: z.number(),
      state: z.enum(['close', 'topmost', 'untopmost', 'lock', 'unlock', 'hide', 'show', 'minimize', 'maximize'])
    }),
    fn: () => throwUnavailable(),
  },
  {
    name: 'window.setPos',
    description: '设置窗口位置。当需要把窗口移动到指定屏幕坐标时使用 / Use when you need to move a window to a specific screen position.',
    schema: z.object({ hwnd: z.number(), x: z.number(), y: z.number() }),
    fn: () => throwUnavailable(),
  },
  {
    name: 'window.setSize',
    description: '设置窗口大小。当需要调整窗口的外框尺寸时使用 / Use when you need to resize a window by its outer frame.',
    schema: z.object({ hwnd: z.number(), width: z.number(), height: z.number() }),
    fn: () => throwUnavailable(),
  },
  {
    name: 'window.setClientSize',
    description: '设置窗口客户区大小。当需要调整窗口客户区的宽高时使用 / Use when you need to resize the client area of a window.',
    schema: z.object({ hwnd: z.number(), width: z.number(), height: z.number() }),
    fn: () => throwUnavailable(),
  },
  {
    name: 'window.setTitle',
    description: '设置窗口标题。当需要修改窗口的标题文本时使用 / Use when you need to change the title text of a window.',
    schema: z.object({ hwnd: z.number(), title: z.string().max(2048) }),
    fn: () => throwUnavailable(),
  },
  {
    name: 'window.setTransparent',
    description: '设置窗口透明度（0=完全透明/不可见，255=完全不透明）。当需要让窗口半透明或完全透明时使用 / Use when you need to make a window semi-transparent or fully invisible.',
    schema: z.object({ hwnd: z.number(), alpha: z.number().min(0).max(255) }),
    fn: () => throwUnavailable(),
  },

  // ── Click convenience ──
  {
    name: 'window.clickClient',
    description: '点击窗口客户区指定百分比位置（0-100）。当需要按客户区百分比坐标点击窗口内部时使用 / Use when you need to click inside a window at a percentage position of its client area.',
    schema: z.object({
      hwnd: z.number().optional(),
      title: z.string().optional(),
      percentX: z.number().min(0).max(100),
      percentY: z.number().min(0).max(100),
      button: z.enum(['left', 'right']).optional().default('left')
    }),
    fn: () => throwUnavailable(),
  },
  {
    name: 'vision.clickPic',
    description: '找图并点击（找到则移动+点击，找不到返回 FIND_FAIL）。当需要点击屏幕上匹配的图像位置时使用 / Use when you need to click at the location of a matching image on screen.',
    schema: z.object({
      x1: z.number(), y1: z.number(), x2: z.number(), y2: z.number(),
      picName: z.string(),
      deltaColor: z.string().optional().default(''),
      sim: z.number().optional().default(0.9),
      offsetX: z.number().optional().default(0),
      offsetY: z.number().optional().default(0),
      button: z.enum(['left', 'right']).optional().default('left')
    }),
    fn: () => throwUnavailable(),
  },

  // ── System ──
  {
    name: 'system.beep',
    description: '播放系统提示音。当需要发出短暂提示音提醒用户时使用 / Use when you need to play a short beep to alert the user.',
    schema: z.object({
      times: z.number().int().min(1).max(10).optional().default(1)
    }),
    fn: () => throwUnavailable(),
  },
  {
    name: 'system.playSound',
    description: '播放提示音（done/error/notify，三连音，间隔 150ms）。当需要播放完成、错误或通知的提示音时使用 / Use when you need to play a done, error, or notify chime.',
    // `volume` is best-effort: PlaySoundW ignores it. Schema kept for API stability.
    schema: z.object({ name: z.enum(['done', 'error', 'notify']).optional().default('done'), volume: z.number().min(0).max(1).optional() }),
    fn: () => throwUnavailable(),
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

]

// ── Self-check ──
export const CORE_TOOL_NAMES = CORE_TOOLS.map(t => t.name)
if (!CORE_TOOL_NAMES.includes('mouse.moveTo')) throw new Error('core tool check: missing mouse.moveTo')
if (!CORE_TOOL_NAMES.includes('mouse.doubleClick')) throw new Error('core tool check: missing mouse.doubleClick')
if (!CORE_TOOL_NAMES.includes('key.getState')) throw new Error('core tool check: missing key.getState')

// ponytail: registerCoreTools survives only to register CORE_TOOLS (incl. process.kill)
// for the toolsE2e process.kill deny-list test. Move it into a test harness when that
// process.kill test path is reworked; it must NOT register via family tools.
export function registerCoreTools(
  getMainWindow: () => BrowserWindow | null,
): void {
  for (const def of CORE_TOOLS) {
    register(def)
  }
  registerSkillTools()
  registerPluginTools()
}
