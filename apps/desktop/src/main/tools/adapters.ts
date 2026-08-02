import type { BrowserWindow } from 'electron'
import { z } from 'zod'
import type { Observation, ToolDef } from './types'
import { register } from './registry'
import * as b from '../automation/backend'
import { openPath, startApp } from './appOpen'
import { registerWorkflowTools } from './workflowTools'

// ── Result mapping helpers ──

/** Backend numeric: 1 → ok, 0 → fail */
function numResult(n: number): Observation {
  return n === 1 ? { ok: true } : { ok: false, message: 'operation failed' }
}

/** findPicOp/findColorOp: ret=0 → found, ret=-1 → miss */
function findResult(r: { ret: number; x: number; y: number }): Observation {
  if (r.ret === 0) return { ok: true, value: { ret: r.ret, x: r.x, y: r.y } }
  return { ok: false, message: 'not found', fatiaoCode: 'FIND_FAIL' }
}

// ── Tool definitions ──

export const CORE_TOOLS: ToolDef[] = [
  // ── Mouse ──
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
  }
]

// ── Self-check ──
export const CORE_TOOL_NAMES = CORE_TOOLS.map(t => t.name)
if (!CORE_TOOL_NAMES.includes('mouse.moveTo')) throw new Error('core tool check: missing mouse.moveTo')
if (!CORE_TOOL_NAMES.includes('app.openPath') || !CORE_TOOL_NAMES.includes('app.start')) {
  throw new Error('core tool check: missing app.openPath/app.start')
}

export function registerCoreTools(
  getMainWindow: () => BrowserWindow | null,
): void {
  for (const def of CORE_TOOLS) {
    register(def)
  }
  registerWorkflowTools(getMainWindow)
}
