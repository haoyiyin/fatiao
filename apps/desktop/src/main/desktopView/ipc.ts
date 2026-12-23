/**
 * desktopView/ipc.ts — Issue #254: the Electron shell around the pure handlers.
 *
 * `ipcMain.ts` owns the schemas, the controller and the state/frame pushes; it only
 * needs callables that touch electron AT CALL TIME. Keeping those here lets
 * `desktopView.selfcheck.mjs` drive the real handlers on plain node with a fake ipc
 * face (same split as `session/ingest.ts` vs `sessionIpc.ts`).
 */
import { BrowserWindow, clipboard, ipcMain } from 'electron'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { activePackBackends } from '../plugins/hostBridge'
import { isTrustedSender } from '../ipcSender'
import { browserViewHost } from '../browser/browserViewHost'
import {
  disposeDesktopView,
  registerDesktopViewHandlers,
  type DesktopViewBridge,
  type DesktopViewContainerHost,
  type DesktopViewIpcFace,
} from './ipcMain'
import { createContainerDesktop, type ContainerDesktopManager } from './containerDesktop'
import { setDesktopToolsHost } from '../tools/desktopTools'
import { createDesktopViewTransport, type DesktopViewHostDeps, type WindowsInputBackend } from './hostTransport'

/**
 * Host-native pointer fallback. The `windows` pack is workshop-only (not part of a
 * clean install), so a Take Over click/wheel must not depend on it being enabled.
 * Same tool ids as the pack so `createDesktopTransport.sendInput` stays uniform.
 */
let hostInputFallback: Promise<WindowsInputBackend | null> | null = null

function hostInputBackend(): Promise<WindowsInputBackend | null> {
  if (!hostInputFallback) hostInputFallback = createHostInputBackend()
  return hostInputFallback
}

async function createHostInputBackend(): Promise<WindowsInputBackend | null> {
  if (process.platform !== 'win32') return null
  try {
    type NativeFn = (...args: number[]) => unknown
    type NativeLib = { stdcall: (name: string, result: string, args: string[]) => NativeFn }
    const mod = (await import('koffi')) as unknown as { default?: { load: (path: string) => NativeLib } } & {
      load?: (path: string) => NativeLib
    }
    const koffi = (mod.default ?? mod) as { load: (path: string) => NativeLib }
    const user32 = koffi.load('user32.dll')
    const setCursorPos = user32.stdcall('SetCursorPos', 'bool', ['int32', 'int32'])
    const mouseEvent = user32.stdcall('mouse_event', 'void', ['uint32', 'uint32', 'uint32', 'int32', 'uintptr_t'])
    const mouse = (flags: number, data = 0) => mouseEvent(flags, 0, 0, data, 0)
    const click = (down: number, up: number) => {
      mouse(down)
      mouse(up)
    }
    const LEFT_DOWN = 0x0002
    const LEFT_UP = 0x0004
    const RIGHT_DOWN = 0x0008
    const RIGHT_UP = 0x0010
    const MIDDLE_DOWN = 0x0020
    const MIDDLE_UP = 0x0040
    const WHEEL = 0x0800
    const WHEEL_DELTA = 120

    return {
      call: async (tool, args) => {
        const a = args as { x?: number; y?: number }
        switch (tool) {
          case 'mouse.moveTo':
            return Boolean(setCursorPos(Math.round(a.x ?? 0), Math.round(a.y ?? 0)))
          case 'mouse.leftClick':
            click(LEFT_DOWN, LEFT_UP)
            return true
          case 'mouse.rightClick':
            click(RIGHT_DOWN, RIGHT_UP)
            return true
          case 'mouse.middleClick':
            click(MIDDLE_DOWN, MIDDLE_UP)
            return true
          case 'mouse.leftDown':
            mouse(LEFT_DOWN)
            return true
          case 'mouse.leftUp':
            mouse(LEFT_UP)
            return true
          case 'mouse.rightDown':
            mouse(RIGHT_DOWN)
            return true
          case 'mouse.rightUp':
            mouse(RIGHT_UP)
            return true
          case 'mouse.wheelUp':
            mouse(WHEEL, WHEEL_DELTA)
            return true
          case 'mouse.wheelDown':
            mouse(WHEEL, -WHEEL_DELTA)
            return true
          default:
            return false
        }
      },
    }
  } catch (err) {
    console.error('[desktopView] host input fallback unavailable:', err)
    return null
  }
}

/**
 * #273: the containerized Linux desktop. Created lazily — a user who never opens
 * Desktop View never spawns a docker CLI, and a machine without Docker simply gets a
 * `state:'unavailable'` status (never an exception, never a window).
 */
let containerDesktop: ContainerDesktopManager | null = null

/**
 * The shipped image spec (`extraResources` → `<resources>/virtual-desktop`). Packaged
 * builds read `process.resourcesPath`; a dev/unpacked run finds the repo copy from this
 * module's own `out/main` directory. The Dockerfile check is what makes a missing payload
 * a plain "no auto-build" instead of a `docker build` of the wrong directory.
 */
export function resolveVirtualDesktopSpecDir(candidates?: string[]): string | null {
  const list = candidates ?? [
    process.resourcesPath ? join(process.resourcesPath, 'virtual-desktop') : '',
    join(__dirname, '..', '..', 'resources', 'virtual-desktop'),
  ]
  for (const dir of list) {
    if (dir.length > 0 && existsSync(join(dir, 'Dockerfile'))) return dir
  }
  return null
}

function containerHost(): DesktopViewContainerHost {
  if (!containerDesktop) {
    containerDesktop = createContainerDesktop({ buildContextDir: resolveVirtualDesktopSpecDir() })
  }
  const manager = containerDesktop
  return {
    status: (sessionId) => manager.status(sessionId),
    start: (sessionId) => manager.start(sessionId),
    stop: (sessionId) => manager.stop(sessionId),
    removeBotData: (botId) => manager.removeBotData(botId),
  }
}

/** App quit: stop the containers WE started (a dev-owned desktop is left alone). */
export async function disposeContainerDesktop(): Promise<void> {
  const manager = containerDesktop
  containerDesktop = null
  if (!manager) return
  try {
    await manager.dispose()
  } catch {
    // quit must never throw
  }
}

/** `windows` pack backend wrapper (tool name -> handler), or the host fallback. */
function windowsBackend(): DesktopViewHostDeps['windowsBackend'] {
  return async () => {
    const pack = activePackBackends.get('windows')
    if (!pack) return hostInputBackend()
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
        method === 'Page.captureScreenshot' ? browserViewHost.cdpSend(method, params, 2500) : browserViewHost.cdpSend(method, params),
      navigate: (url: string) => browserViewHost.navigate(url),
      goBack: () => browserViewHost.goBack(),
      goForward: () => browserViewHost.goForward(),
      reload: () => browserViewHost.reload(),
      // #269: the panel is a mirror; it sizes the PAGE, never the native view.
      setViewport: (tabId: string, width: number, height: number) =>
        browserViewHost.emulateTabViewport(tabId, width, height),
      releaseSurface: (tabId: string) => browserViewHost.releaseTabSurface(tabId),
      // Lane 2: optional browser state hooks for URL/nav sync
      getState: (tabId: string) => browserViewHost.getState(tabId),
      getHomeUrl: () => (browserViewHost as { getHomeUrl?: () => string }).getHomeUrl?.() ?? 'https://www.bing.com/',
      resolveUrl: (raw: string) => {
        const fn = (browserViewHost as { resolveAddressBarUrl?: (u: string) => { ok: boolean; url?: string } }).resolveAddressBarUrl
        const r = fn?.(raw)
        return r?.ok && r.url ? r.url : raw
      },
      setFocusEmulation: async (tabId: string) => {
        await browserViewHost.cdpSend('Emulation.setFocusEmulationEnabled', { enabled: true }).catch(() => undefined)
      },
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
 * Cleanup is bound to (a) index.ts's central before-quit barrier (which awaits
 * `disposeDesktopView` + `disposeContainerDesktop`), (b) the main window's
 * `close`/`closed`, and (c) `session:…` deletion indirectly: the session store
 * calls `closeDesktopViewForSessions`. Every path funnels into
 * `disposeDesktopView`, so a parked agent mutex is always released and the
 * frame timer is always cleared — no orphaned 2 fps capture loop.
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
      container: containerHost(),
      clipboard: {
        read: () => Promise.resolve(clipboard.readText()),
        write: (text: string) => clipboard.writeText(text),
      },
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

  // Wire the virtual desktop agent tool (`desktop.use`) to the same ContainerDesktopManager.
  setDesktopToolsHost({
    status: (botId) => {
      containerHost()
      return containerDesktop!.status(botId)
    },
    start: (botId) => {
      containerHost()
      return containerDesktop!.start(botId)
    },
    exec: (botId, argv, opts) => {
      containerHost()
      return containerDesktop!.exec(botId, argv, opts)
    },
    execWithStdin: (botId, argv, stdinData, opts) => {
      containerHost()
      return containerDesktop!.execWithStdin(botId, argv, stdinData, opts)
    },
    copyFrom: (botId, containerPath, hostDestPath) => {
      containerHost()
      return containerDesktop!.copyFrom(botId, containerPath, hostDestPath)
    },
  })

  // (a) app quit is awaited centrally by index.ts's bounded barrier (no
  // standalone fire-and-forget before-quit listener here).
  // (b) window close — the panel's frames and its parked agent mutex die with it.
  const win = getWin()
  if (win && !win.isDestroyed()) {
    win.once('closed', () => {
      void disposeDesktopView()
    })
  }
}


export { disposeDesktopView }

/** Export for renderer IPC - purge bot desktop data */
export async function purgeBotDesktopData(botId: string): Promise<void> {
  await containerHost().removeBotData?.(botId)
}

/**
 * Session store hook: a conversation was deleted, so the desktop view attached to it
 * ends. `null` ids = the view is not session-scoped; leave it (the window/quit hooks own it).
 */
export async function closeDesktopViewForSessions(sessionIds: string[]): Promise<void> {
  if (sessionIds.length === 0) return
  await disposeDesktopView(sessionIds)
}
