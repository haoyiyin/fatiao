/**
 * desktopView/hostTransport.ts — Issue #254: the ELECTRON half of the view seam.
 *
 * `controller.ts` never imports electron; this file does, and is loaded only by the
 * main-process wiring. `desktopView.selfcheck.mjs` never imports it.
 *
 * Two adapters behind one interface:
 *   desktop      : `desktopCapturer` thumbnails + the `windows` pack GUI tools for
 *                  mouse/key input (the same tools the agent uses, minus the mutex).
 *   browser:<id> : the agent's native `WebContentsView` tab via CDP
 *                  (`Page.captureScreenshot` / `Input.dispatch*`).
 */
import { desktopCapturer, screen } from 'electron'
import type {
  DesktopViewBrowserOp,
  DesktopViewFrame,
  DesktopViewInputEvent,
  DesktopViewTransport,
} from './controller'

/** The `windows` pack surface used for desktop-side input. */
export type WindowsInputBackend = {
  call: (tool: string, args: Record<string, unknown>) => Promise<unknown>
}

export type DesktopViewHostDeps = {
  windowsBackend: () => Promise<WindowsInputBackend | null> | WindowsInputBackend | null
  /** The agent's browser tab (only its ACTIVE tab has a CDP session). */
  browser: {
    activeTabId: () => string | null
    withDebuggerLock: <T>(fn: () => Promise<T>) => Promise<T>
    cdpSend: (method: string, params?: Record<string, unknown>) => Promise<unknown>
    navigate: (url: string) => Promise<unknown> | unknown
    goBack: () => Promise<unknown> | unknown
    goForward: () => Promise<unknown> | unknown
    reload: () => Promise<unknown> | unknown
    /**
     * #269: size the PAGE (emulated viewport) instead of the native view. The panel is a
     * mirror inside `OutputPanel`; the native view stays a 1x1 probe, so nothing is covered.
     */
    setViewport?: (tabId: string, width: number, height: number) => Promise<unknown> | unknown
    /** #269: panel closed — drop the probe attach + the emulated viewport. */
    releaseSurface?: (tabId: string) => Promise<unknown> | unknown
  }
  clipboard: { read: () => string; write: (text: string) => void }
}

const BUTTON_MASK = { left: 0, middle: 1, right: 2 } as const
const MOUSE_BUTTON = { left: 'left', middle: 'middle', right: 'right' } as const
/** Windows pack / host-fallback tool ids for the panel's mouse input. */
const MOUSE_CLICK_TOOL = { left: 'mouse.leftClick', middle: 'mouse.middleClick', right: 'mouse.rightClick' } as const
const MOUSE_DOWN_TOOL = { left: 'mouse.leftDown', right: 'mouse.rightDown' } as const
const MOUSE_UP_TOOL = { left: 'mouse.leftUp', right: 'mouse.rightUp' } as const

/** Browser tab id from `browser:<id>`; `null` = the desktop adapter. */
export function parseDesktopViewSource(source: string): { kind: 'desktop' } | { kind: 'browser'; tabId: string } {
  if (source.startsWith('browser:')) return { kind: 'browser', tabId: source.slice('browser:'.length) }
  return { kind: 'desktop' }
}

/** CDP wants modifier bitmasks; the panel sends booleans. */
export function modifierMask(m?: { alt?: boolean; ctrl?: boolean; meta?: boolean; shift?: boolean }): number {
  if (!m) return 0
  return (m.alt ? 1 : 0) | (m.ctrl ? 2 : 0) | (m.meta ? 4 : 0) | (m.shift ? 8 : 0)
}

/**
 * CDP `Input.dispatchKeyEvent` params for one key. `key-press` becomes keyDown+keyUp
 * in `browserSendInput`; `text` lets printable keys actually type.
 */
export function cdpKeyEvent(type: 'keyDown' | 'keyUp', event: Extract<DesktopViewInputEvent, { type: 'key-down' | 'key-up' | 'key-press' }>): Record<string, unknown> {
  const modifiers = modifierMask(event.modifiers)
  const printable = event.key.length === 1
  return {
    type,
    key: event.key,
    code: event.code ?? event.key,
    modifiers,
    ...(type === 'keyDown' && printable ? { text: event.key, unmodifiedText: event.key } : {}),
  }
}

/** CDP mouse params (browser surface). */
export function cdpMouseEvent(event: Extract<DesktopViewInputEvent, { type: 'mouse-move' | 'mouse-down' | 'mouse-up' | 'click' | 'wheel' }>): Record<string, unknown> {
  const button = MOUSE_BUTTON[(event as { button?: keyof typeof MOUSE_BUTTON }).button ?? 'left']
  switch (event.type) {
    case 'mouse-move':
      return { type: 'mouseMoved', x: event.x, y: event.y, button: 'none', buttons: event.buttons ?? 0 }
    case 'mouse-down':
      return { type: 'mousePressed', x: event.x, y: event.y, button, buttons: 1 << BUTTON_MASK[button], clickCount: 1 }
    case 'mouse-up':
      return { type: 'mouseReleased', x: event.x, y: event.y, button, buttons: 0, clickCount: 1 }
    case 'wheel':
      return { type: 'mouseWheel', x: event.x, y: event.y, deltaX: event.deltaX ?? 0, deltaY: event.deltaY ?? 0 }
    case 'click':
    default:
      return { type: 'mousePressed', x: event.x, y: event.y, button, buttons: 1 << BUTTON_MASK[button], clickCount: 1 }
  }
}

/** The desktop adapter: capture the primary display, drive input through the pack. */
export function createDesktopTransport(deps: DesktopViewHostDeps): DesktopViewTransport {
  /** The panel sends down+up then a click; suppress that duplicate click after a real release. */
  let pressed: 'left' | 'middle' | 'right' | null = null
  let released: { button: 'left' | 'middle' | 'right'; at: number } | null = null
  return {
    source: 'desktop',
    surface() {
      const d = screen.getPrimaryDisplay()
      return { width: Math.round(d.size.width * d.scaleFactor), height: Math.round(d.size.height * d.scaleFactor) }
    },
    async captureFrame({ width }) {
      const sources = await desktopCapturer.getSources({
        types: ['screen'],
        thumbnailSize: { width, height: Math.round(width * 0.625) },
        fetchWindowIcons: false,
      })
      const thumb = sources[0]?.thumbnail
      if (!thumb || thumb.isEmpty()) return null
      const size = thumb.getSize()
      const frame: DesktopViewFrame = {
        dataUrl: thumb.toDataURL(),
        width: size.width,
        height: size.height,
        timestamp: Date.now(),
      }
      return frame
    },
    async sendInput(event) {
      const backend = await deps.windowsBackend()
      if (!backend) return false
      switch (event.type) {
        case 'mouse-move':
          await backend.call('mouse.moveTo', { x: event.x, y: event.y })
          return true
        case 'mouse-down': {
          const button = event.button ?? 'left'
          pressed = button
          await backend.call('mouse.moveTo', { x: event.x, y: event.y })
          const tool = MOUSE_DOWN_TOOL[button as keyof typeof MOUSE_DOWN_TOOL]
          if (tool) await backend.call(tool, {})
          return true
        }
        case 'mouse-up': {
          const button = event.button ?? 'left'
          const tool = MOUSE_UP_TOOL[button as keyof typeof MOUSE_UP_TOOL]
          // Mark the release BEFORE awaiting the backend: the panel fires the
          // following click without waiting, and it must see this synchronously.
          // Middle has no down/up tool; its click is still forwarded below.
          released = pressed === button && tool ? { button, at: Date.now() } : null
          pressed = null
          await backend.call('mouse.moveTo', { x: event.x, y: event.y })
          if (tool) await backend.call(tool, {})
          return true
        }
        case 'click': {
          const button = event.button ?? 'left'
          if (released && released.button === button && Date.now() - released.at < 1000) {
            released = null
            return true
          }
          await backend.call('mouse.moveTo', { x: event.x, y: event.y })
          await backend.call(MOUSE_CLICK_TOOL[button], {})
          return true
        }
        case 'wheel': {
          await backend.call('mouse.moveTo', { x: event.x, y: event.y })
          if ((event.deltaY ?? 0) !== 0) {
            await backend.call((event.deltaY ?? 0) < 0 ? 'mouse.wheelUp' : 'mouse.wheelDown', {})
          }
          return true
        }
        case 'clipboard-paste': {
          deps.clipboard.write(event.text)
          await backend.call('key.press', { key: 'v', modifiers: ['ctrl'] })
          return true
        }
        case 'clipboard-copy': {
          if (event.text !== undefined) deps.clipboard.write(event.text)
          await backend.call('key.press', { key: 'c', modifiers: ['ctrl'] })
          return true
        }
        case 'key-down':
        case 'key-up':
        case 'key-press':
          await backend.call('key.press', { key: event.key, modifiers: modifierNames(event.modifiers) })
          return true
        default:
          return false
      }
    },
  }
}

function modifierNames(m?: { alt?: boolean; ctrl?: boolean; meta?: boolean; shift?: boolean }): string[] {
  if (!m) return []
  const out: string[] = []
  if (m.ctrl) out.push('ctrl')
  if (m.alt) out.push('alt')
  if (m.shift) out.push('shift')
  if (m.meta) out.push('meta')
  return out
}

/** The browser adapter: screenshot + synthetic input over the agent's own tab. */
export function createBrowserTransport(deps: DesktopViewHostDeps, tabId: string): DesktopViewTransport {
  return {
    source: `browser:${tabId}`,
    surface() {
      return null
    },
    async captureFrame({ width, height }) {
      const res = (await deps.browser.withDebuggerLock(async () => {
        // Same lock as the capture: the viewport must be the panel's size BEFORE the
        // frame is grabbed (a 1x1 probe would otherwise screenshot 1x1). Never a
        // native `setBounds` — that is what covered the window in #269.
        if (width > 0 && height > 0) await deps.browser.setViewport?.(tabId, width, height)
        return await deps.browser.cdpSend('Page.captureScreenshot', {
          format: 'png',
          captureBeyondViewport: false,
        })
      })) as { data?: string } | null
      if (!res?.data) return null
      return {
        dataUrl: `data:image/png;base64,${res.data}`,
        width: 0,
        height: 0,
        timestamp: Date.now(),
      }
    },
    async sendInput(event) {
      switch (event.type) {
        case 'mouse-move':
        case 'mouse-down':
        case 'mouse-up':
        case 'click':
        case 'wheel':
          // Only the ACTIVE tab owns a CDP session; a background tab is status-only.
          if (deps.browser.activeTabId() !== tabId) return false
          await deps.browser.withDebuggerLock(async () => {
            await deps.browser.cdpSend('Input.dispatchMouseEvent', cdpMouseEvent(event))
          })
          return true
        case 'key-down':
        case 'key-up':
          if (deps.browser.activeTabId() !== tabId) return false
          await deps.browser.withDebuggerLock(async () => {
            await deps.browser.cdpSend('Input.dispatchKeyEvent', cdpKeyEvent(event.type === 'key-down' ? 'keyDown' : 'keyUp', event))
          })
          return true
        case 'key-press':
          if (deps.browser.activeTabId() !== tabId) return false
          await deps.browser.withDebuggerLock(async () => {
            await deps.browser.cdpSend('Input.dispatchKeyEvent', cdpKeyEvent('keyDown', event))
            await deps.browser.cdpSend('Input.dispatchKeyEvent', cdpKeyEvent('keyUp', event))
          })
          return true
        case 'clipboard-paste': {
          if (deps.browser.activeTabId() !== tabId) return false
          const params = JSON.stringify(event.text)
          await deps.browser.withDebuggerLock(async () => {
            await deps.browser.cdpSend('Runtime.evaluate', {
              expression: `document.execCommand('insertText', false, ${params})`,
            })
          })
          return true
        }
        case 'clipboard-copy':
          deps.clipboard.write(event.text ?? '')
          return true
        default:
          return false
      }
    },
    async navigate(url: string, op: DesktopViewBrowserOp) {
      const b = deps.browser
      if (op === 'back' || op === 'forward' || op === 'reload') {
        // Focus the tab we are driving: history/reload primitives act on the ACTIVE tab.
        const active = b.activeTabId()
        if (active !== tabId) return false
        if (op === 'back') b.goBack()
        else if (op === 'forward') b.goForward()
        else b.reload()
        return true
      }
      if (url.length === 0) return false
      await b.navigate(url)
      return true
    },
    /** #269: leaving the panel must not leave a native view attached to the window. */
    async dispose() {
      try {
        await deps.browser.releaseSurface?.(tabId)
      } catch {
        // window already tearing down — nothing to release
      }
    },
  }
}

export function createDesktopViewTransport(deps: DesktopViewHostDeps, source = 'desktop'): DesktopViewTransport {
  const parsed = parseDesktopViewSource(source)
  if (parsed.kind === 'browser') return createBrowserTransport(deps, parsed.tabId)
  return createDesktopTransport(deps)
}
