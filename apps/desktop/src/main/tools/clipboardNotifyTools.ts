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

export const systemBeepTool: ToolDef = {
  name: 'system.beep',
  description: '播放系统提示音。当需要发出短暂提示音提醒用户时使用 / Use when you need to play a short beep to alert the user.',
  schema: z.object({
    times: z.number().int().min(1).max(10).optional().default(1),
  }),
  // Host fallback only. The real handler comes from the notify pack backend
  // (sound ownership moved there from the windows pack so macOS gets sound too:
  // the windows pack is excluded from every shipped build). Fail-closed when the
  // notify pack is absent or disabled.
  fn: () => ({ ok: false as const, message: '系统提示音不可用（notify 插件未启用）' }),
}

export const systemPlaySoundTool: ToolDef = {
  name: 'system.playSound',
  description: '播放提示音（done/error/notify，三连音，间隔 150ms）。当需要播放完成、错误或通知的提示音时使用 / Use when you need to play a done, error, or notify chime.',
  // `volume` is best-effort and has always been ignored by the executor. Schema
  // kept for API stability.
  schema: z.object({
    name: z.enum(['done', 'error', 'notify']).optional().default('done'),
    volume: z.number().min(0).max(1).optional(),
  }),
  fn: () => ({ ok: false as const, message: '系统提示音不可用（notify 插件未启用）' }),
}

export const CLIPBOARD_NOTIFY_TOOLS: ToolDef[] = [
  clipboardGetTool,
  clipboardSetTool,
  systemNotifyTool,
  // Sound moved here from adapters.ts (windowsOps/koffi module) — see the
  // headers above. Keeps the systemNotify family symmetric: the same pack
  // (notify) declares the tools and supplies the real handlers.
  systemBeepTool,
  systemPlaySoundTool,
]
