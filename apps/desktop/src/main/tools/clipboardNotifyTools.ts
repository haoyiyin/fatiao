import { clipboard, Notification } from 'electron'
import { z } from 'zod'
import type { ToolDef } from './types'

// Shifted out of adapters.ts (the windows/koffi executor module) into a
// cross-platform electron module. Behavior unchanged; registration wiring is a
// later slice (plugin-enabled register/unregister).

export const clipboardGetTool: ToolDef = {
  name: 'clipboard.get',
  description: '读取剪贴板文本内容。当需要获取用户复制到剪贴板的内容时使用 / Use when you need to read the text the user has copied to the clipboard.',
  schema: z.object({}),
  fn: async () => ({ ok: true as const, value: await clipboard.readText() })
}

export const clipboardSetTool: ToolDef = {
  name: 'clipboard.set',
  description: '写入文本到剪贴板。当需要把内容复制到剪贴板供用户粘贴时使用 / Use when you need to copy text to the clipboard for the user to paste.',
  schema: z.object({ text: z.string().max(1_000_000) }),
  fn: async (args) => {
    try {
      await clipboard.writeText((args as { text: string }).text)
      return { ok: true as const }
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err)
      return { ok: false as const, message }
    }
  }
}

export const systemNotifyTool: ToolDef = {
  name: 'system.notify',
  description: '发送系统通知。当需要向用户弹桌面通知时使用 / Use when you need to show the user a desktop notification.',
  schema: z.object({ title: z.string().min(1).max(200), body: z.string().max(1000).optional(), silent: z.boolean().optional() }),
  fn: (args) => {
    const a = args as { title: string; body?: string; silent?: boolean }
    try { if (Notification.isSupported()) { new Notification({ title: a.title, body: a.body, silent: a.silent }).show(); return { ok: true as const, value: { delivered: true } } } } catch { /* fall through */ }
    return { ok: true as const, value: { delivered: false } }
  }
}

export const CLIPBOARD_NOTIFY_TOOLS: ToolDef[] = [
  clipboardGetTool,
  clipboardSetTool,
  systemNotifyTool,
]
