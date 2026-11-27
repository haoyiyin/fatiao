/**
 * desktopView/ipc.ts — Issue #254: the Electron shell around the pure handlers.
 *
 * `ipcMain.ts` owns the schemas, the controller and the state/frame pushes; it only
 * needs callables that touch electron AT CALL TIME. Keeping those here lets
 * `desktopView.selfcheck.mjs` drive the real handlers on plain node with a fake ipc
 * face (same split as `session/ingest.ts` vs `sessionIpc.ts`).
 */
import { BrowserWindow, app, clipboard, ipcMain } from 'electron'
import { activePackBackends } from '../plugins/hostBridge'
import { isTrustedSender } from '../ipcSender'
import { browserViewHost } from '../browser/browserViewHost'
import {
  disposeDesktopView,
  registerDesktopViewHandlers,
  type DesktopViewBridge,
  type DesktopViewIpcFace,
} from './ipcMain'
import { createDesktopViewTransport, type DesktopViewHostDeps } from './hostTransport'

/** `windows` pack backend wrapper (tool name -> handler), or `null` when the pack is off. */
function windowsBackend(): DesktopViewHostDeps['windowsBackend'] {
  return async () => {
    const pack = activePackBackends.get('windows')
    if (!pack) return null
    return {
      call: async (tool: string, args: Record<string, unknown>) => {
        const handler = pack.tools.get(tool)
        if (!handler) throw new Error(`windows pack has no tool: ${tool}`)
        return await handler.fn(args)
      },
    }
  }
}

function hostDeps(): DesktopViewHostDeps {
  return {
    windowsBackend: windowsBackend(),
    browser: {
      activeTabId: () => browserViewHost.getActiveTabId(),
      withDebuggerLock: <T>(fn: () => Promise<T>) =>
        browserViewHost.withDebuggerLock(fn) as Promise<T>,
      cdpSend: (method: string, params?: Record<string, unknown>) =>
        browserViewHost.cdpSend(method, params) as Promise<unknown>,
      navigate: (url: string) => browserViewHost.navigate(url),
      goBack: () => browserViewHost.goBack(),
      goForward: () => browserViewHost.goForward(),
      reload: () => browserViewHost.reload(),
    },
    clipboard: {
      read: () => clipboard.readText(),
      write: (text: string) => clipboard.writeText(text),
    },
  } as unknown as DesktopViewHostDeps
}

/**
 * Register `desktopView:*` + lifecycle cleanup.
 *
 * Cleanup is bound to (a) `before-quit`, (b) the main window's `close`/`closed`, and
 * (c) `session:…` deletion indirectly: the session store calls `closeDesktopViewForSessions`.
 * Every path funnels into `disposeDesktopView`, so a parked agent mutex is always
 * released and the frame timer is always cleared — no orphaned 2 fps capture loop.
 */
export function registerDesktopViewIpc(getWin: () => BrowserWindow | null): void {
  const bridge: DesktopViewBridge = {
    send: (channel, payload) => {
      const w = getWin()
      if (w && !w.isDestroyed()) w.webContents.send(channel, payload)
    },
    closeSessions: () => ({ closed: [] }),
    isOpen: () => {
      const w = getWin()
      return !!w && !w.isDestroyed()
    },
    host: {
      createTransport: (source: string) => createDesktopViewTransport(hostDeps(), source),
    },
  }

  const face: DesktopViewIpcFace = {
    handle: (channel, fn) =>
      ipcMain.handle(channel, (evt, payload) => {
        const win = getWin()
        if (!win || !isTrustedSender(evt.senderFrame ?? evt.sender, win.webContents)) {
          return { ok: false, message: 'untrusted sender' }
        }
        return fn(evt, payload)
      }),
  }
  registerDesktopViewHandlers(face, () => bridge)

  // (a) app quit
  app.on('before-quit', () => {
    void disposeDesktopView()
  })
  // (b) window close — the panel's frames and its parked agent mutex die with it.
  const win = getWin()
  if (win && !win.isDestroyed()) {
    win.once('closed', () => {
      void disposeDesktopView()
    })
  }
}

/**
 * Session store hook: a conversation was deleted, so the desktop view attached to it
 * ends. `null` ids = the view is not session-scoped; leave it (the window/quit hooks own it).
 */
export async function closeDesktopViewForSessions(sessionIds: string[]): Promise<void> {
  if (sessionIds.length === 0) return
  await disposeDesktopView(sessionIds)
}
