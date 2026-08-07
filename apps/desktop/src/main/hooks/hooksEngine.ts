import { watch, existsSync, statSync } from 'fs'
import { globalShortcut } from 'electron'
import { join } from 'path'
import {
  listHooks,
  markHookFired,
  getHooksDataRoot,
  type Hook,
} from './hooksStore'
import { getImapConfig } from './imapConfig'
import {
  startImapPolling,
  stopImapPolling,
  type NewMailPayload,
} from './imapPoller'
import {
  startWebhookServer,
  stopWebhookServer,
  syncWebhookServer,
} from './webhookServer'

// ── Types ──

export interface HookEmitPayload {
  hookId: string
  workflowId: string
  source: Hook['source']
  payload: Record<string, unknown>
  firedAt: number
}

export type HookEmitFn = (event: HookEmitPayload) => void

// ── State ──

let emitFn: HookEmitFn | null = null
let running = false

// Per-hook file-watch state: one entry per hookId with multiple watchers
interface FileWatchEntry {
  watchers: ReturnType<typeof watch>[]
  timers: Map<string, ReturnType<typeof setTimeout>>
}
const fileWatches = new Map<string, FileWatchEntry>()

// Hotkey state
const registeredAccelerators = new Map<string, string>() // accelerator -> hookId

// Hot-reload state
let hooksReloadTimer: ReturnType<typeof setInterval> | null = null
let lastHooksMtime = 0

// ── Public lifecycle ──

export function startHooksEngine(emit: HookEmitFn): void {
  if (running) return
  running = true
  emitFn = emit

  syncAllHooks()
  startHooksFileWatch()

  // ── B2a: IMAP polling ──
  startImapPolling({
    getConfig: () => getImapConfig(),
    onNewMail: (hook: Hook, payload: NewMailPayload) => {
      fireHook(hook, payload as unknown as Record<string, unknown>)
    },
    onError: (hookId: string, message: string) => {
      console.error(`[hooks] imap error (hook=${hookId}): ${message}`)
    },
  })

  // ── B2b: Webhook server ──
  startWebhookServer((hook: Hook, payload: Record<string, unknown>) => {
    fireHook(hook, payload)
  })
}

export function stopHooksEngine(): void {
  running = false

  // Stop all file watchers
  for (const [, entry] of fileWatches) {
    for (const w of entry.watchers) {
      try { w.close() } catch { /* ignore */ }
    }
    for (const timer of entry.timers.values()) {
      clearTimeout(timer)
    }
  }
  fileWatches.clear()

  // Unregister all hotkeys
  for (const [accelerator] of registeredAccelerators) {
    try {
      globalShortcut.unregister(accelerator)
    } catch {
      // ignore
    }
  }
  registeredAccelerators.clear()

  // Stop hooks.json hot-reload
  stopHooksFileWatch()

  // Stop IMAP polling
  stopImapPolling()

  // Stop webhook server
  stopWebhookServer()

  emitFn = null
}

// ── Hot-reload: poll hooks.json every 5s ──

function startHooksFileWatch(): void {
  const fp = getHooksFilePath()
  try {
    if (existsSync(fp)) {
      lastHooksMtime = statSync(fp).mtimeMs
    }
  } catch { /* ignore */ }

  hooksReloadTimer = setInterval(() => {
    checkHooksFileChanged()
  }, 5000)
}

function stopHooksFileWatch(): void {
  if (hooksReloadTimer) {
    clearInterval(hooksReloadTimer)
    hooksReloadTimer = null
  }
}

function getHooksFilePath(): string {
  return join(getHooksDataRoot(), 'hooks.json')
}

function checkHooksFileChanged(): void {
  const fp = getHooksFilePath()
  try {
    if (!existsSync(fp)) return
    const mtime = statSync(fp).mtimeMs
    if (mtime > lastHooksMtime) {
      lastHooksMtime = mtime
      resyncAllHooks()
    }
  } catch { /* ignore */ }
}

// ── Sync logic ──

function syncAllHooks(): void {
  const hooks = listHooks()
  const hookIds = new Set(hooks.map((h) => h.id))

  // Remove watchers for hooks that no longer exist
  for (const [hookId, entry] of fileWatches) {
    if (!hookIds.has(hookId)) {
      for (const w of entry.watchers) try { w.close() } catch { /* ignore */ }
      for (const timer of entry.timers.values()) clearTimeout(timer)
      fileWatches.delete(hookId)
    }
  }
  // Remove hotkeys for hooks that no longer exist
  for (const [accelerator, hookId] of registeredAccelerators) {
    if (!hookIds.has(hookId)) {
      try { globalShortcut.unregister(accelerator) } catch { /* ignore */ }
      registeredAccelerators.delete(accelerator)
    }
  }

  // Register watchers/hotkeys for enabled hooks
  for (const hook of hooks) {
    if (!hook.enabled) {
      // Ensure disabled hooks are not active
      const existing = fileWatches.get(hook.id)
      if (existing) {
        for (const w of existing.watchers) try { w.close() } catch { /* ignore */ }
        for (const timer of existing.timers.values()) clearTimeout(timer)
        fileWatches.delete(hook.id)
      }
      // Remove hotkey for this hook if disabled
      for (const [acc, hid] of registeredAccelerators) {
        if (hid === hook.id) {
          try { globalShortcut.unregister(acc) } catch { /* ignore */ }
          registeredAccelerators.delete(acc)
        }
      }
      continue
    }

    if (hook.source.kind === 'fileWatch') {
      registerFileWatch(hook)
    } else if (hook.source.kind === 'hotkey') {
      registerHotkey(hook)
    }
    // imap — handled by imapPoller
    // webhook — handled by webhookServer
  }
}

function resyncAllHooks(): void {
  // Stop everything and re-sync
  for (const [, entry] of fileWatches) {
    for (const w of entry.watchers) try { w.close() } catch { /* ignore */ }
    for (const timer of entry.timers.values()) clearTimeout(timer)
  }
  fileWatches.clear()
  for (const [acc] of registeredAccelerators) {
    try { globalShortcut.unregister(acc) } catch { /* ignore */ }
  }
  registeredAccelerators.clear()

  // Re-sync webhook server on hot-reload
  syncWebhookServer((hook: Hook, payload: Record<string, unknown>) => {
    fireHook(hook, payload)
  })

  syncAllHooks()
}

// ── File watch ──

function registerFileWatch(hook: Hook): void {
  if (hook.source.kind !== 'fileWatch') return

  // Already watching this hook
  if (fileWatches.has(hook.id)) return

  const paths = hook.source.paths
  const debounceMs = Math.max(0, hook.source.debounceMs ?? 0)
  const timers = new Map<string, ReturnType<typeof setTimeout>>()
  const watchers: ReturnType<typeof watch>[] = []

  // One fs.FSWatcher per path, recursive:false
  for (const p of paths) {
    try {
      const watcher = watch(p, { recursive: false }, (eventType, filename) => {
        if (!running) return

        // Debounce per-path
        const existing = timers.get(p)
        if (existing) clearTimeout(existing)

        timers.set(
          p,
          setTimeout(() => {
            timers.delete(p)
            fireHook(hook, { changedPaths: [filename ?? p] })
          }, debounceMs),
        )
      })

      watcher.on('error', (err) => {
        logHookEmit(hook, `文件监控错误: ${err.message}`)
      })

      watchers.push(watcher)
    } catch (err) {
      logHookEmit(hook, `无法监控路径 ${p}: ${String(err)}`)
      markHookFired(hook.id, 'fail')
    }
  }

  fileWatches.set(hook.id, { watchers, timers })
}

// ── Hotkey ──

function registerHotkey(hook: Hook): void {
  if (hook.source.kind !== 'hotkey') return

  const accelerator = hook.source.accelerator.trim()
  if (!accelerator) return

  // Already registered
  for (const [, hid] of registeredAccelerators) {
    if (hid === hook.id) return
  }

  // Check if this accelerator is already taken
  if (globalShortcut.isRegistered(accelerator)) {
    logHookEmit(hook, `快捷键 "${accelerator}" 已被占用`)
    markHookFired(hook.id, 'fail')
    return
  }

  try {
    const ok = globalShortcut.register(accelerator, () => {
      if (!running) return
      fireHook(hook, { accelerator })
    })

    if (!ok) {
      logHookEmit(hook, `快捷键 "${accelerator}" 注册失败`)
      markHookFired(hook.id, 'fail')
      return
    }

    registeredAccelerators.set(accelerator, hook.id)
  } catch (err) {
    logHookEmit(hook, `快捷键 "${accelerator}" 格式无效: ${String(err)}`)
    markHookFired(hook.id, 'fail')
  }
}

// ── Fire hook (B2b-2: trigger workflow run wiring) ──

function fireHook(hook: Hook, payload: Record<string, unknown>): void {
  // Call the external emit FIRST so consumers see the fire event
  if (emitFn) {
    emitFn({
      hookId: hook.id,
      workflowId: hook.workflowId,
      source: hook.source,
      payload,
      firedAt: Date.now(),
    })
  }

  // Trigger the referenced workflow run (fire-and-forget; status
  // is written back to the hook record by triggerWorkflowRun).
  import('./trigger').then(({ triggerWorkflowRun }) => {
    triggerWorkflowRun(hook, payload).catch((err) => {
      console.error(`[hooks] triggerWorkflowRun failed for ${hook.id}:`, err)
    })
  })
}

function logHookEmit(hook: Hook, message: string): void {
  console.log(`[hooks] ${hook.id} (workflow=${hook.workflowId}): ${message}`)
}
