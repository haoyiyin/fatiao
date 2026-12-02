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
    /** Optional: get browser state for URL/nav sync */
    getState?: (tabId: string) => { url?: string; title?: string; canGoBack?: boolean; canGoForward?: boolean } | null
    /** Optional: get home URL */
    getHomeUrl?: () => string
    /** Optional: resolve address bar URL */
    resolveUrl?: (raw: string) => string
    /** Optional: focus emulation for input events */
    setFocusEmulation?: (tabId: string) => Promise<void>
  }
  clipboard: { read: () => string | Promise<string>; write: (text: string) => void }
}

const BUTTON_MASK = { left: 0, middle: 1, right: 2 } as const
const MOUSE_BUTTON = { left: 'left', middle: 'middle', right: 'right' } as const
/** Windows pack / host-fallback tool ids for the panel's mouse input. */
const MOUSE_CLICK_TOOL = { left: 'mouse.leftClick', middle: 'mouse.middleClick', right: 'mouse.rightClick' } as const
const MOUSE_DOWN_TOOL = { left: 'mouse.leftDown', right: 'mouse.rightDown' } as const
const MOUSE_UP_TOOL = { left: 'mouse.leftUp', right: 'mouse.rightUp' } as const

/** `browser:active` = whatever tab the agent has in front; `openBrowser` uses it. */
export const ACTIVE_TAB_TOKEN = 'active'

/** Browser tab id from `browser:<id>`; `null` = the desktop adapter. */
export function parseDesktopViewSource(source: string): { kind: 'desktop' } | { kind: 'browser'; tabId: string } | { kind: 'virtual-desktop' } {
  if (source.startsWith('browser:')) return { kind: 'browser', tabId: source.slice('browser:'.length) }
  if (source === 'virtual-desktop') return { kind: 'virtual-desktop' }
  return { kind: 'desktop' }
}

/** CDP wants modifier bitmasks; the panel sends booleans. */
export function modifierMask(m?: { alt?: boolean; ctrl?: boolean; meta?: boolean; shift?: boolean }): number {
  if (!m) return 0
  return (m.alt ? 1 : 0) | (m.ctrl ? 2 : 0) | (m.meta ? 4 : 0) | (m.shift ? 8 : 0)
}

/** Windows Virtual Key codes for special keys that CDP needs to type correctly. */
const WINDOWS_VIRTUAL_KEY_CODES: Record<string, number> = {
  // Navigation & editing
  Backspace: 8,
  Tab: 9,
  Enter: 13,
  Shift: 16,
  Control: 17,
  Alt: 18,
  Pause: 19,
  CapsLock: 20,
  Escape: 27,
  ' ': 32,
  PageUp: 33,
  PageDown: 34,
  End: 35,
  Home: 36,
  ArrowLeft: 37,
  ArrowUp: 38,
  ArrowRight: 39,
  ArrowDown: 40,
  Insert: 45,
  Delete: 46,
  Meta: 91,
  ContextMenu: 93,
  // Function keys
  F1: 112,
  F2: 113,
  F3: 114,
  F4: 115,
  F5: 116,
  F6: 117,
  F7: 118,
  F8: 119,
  F9: 120,
  F10: 121,
  F11: 122,
  F12: 123,
}

/** Map code names to virtual key codes for alphanumeric and punctuation. */
function virtualKeyCodeFor(key: string, code?: string): number | null {
  // Direct lookup from the map
  if (key in WINDOWS_VIRTUAL_KEY_CODES) {
    return WINDOWS_VIRTUAL_KEY_CODES[key]
  }
  // Code fallbacks for KeyA–KeyZ (65–90)
  if (code?.startsWith('Key')) {
    const char = code.slice(3).toUpperCase()
    if (/^[A-Z]$/.test(char)) {
      return char.charCodeAt(0)
    }
  }
  // Digit0–Digit9 (48–57)
  if (code?.startsWith('Digit')) {
    const digit = code.slice(5)
    if (/^[0-9]$/.test(digit)) {
      return 48 + parseInt(digit, 10)
    }
  }
  // Numpad0–Numpad9 (96–105)
  if (code?.startsWith('Numpad')) {
    const digit = code.slice(6)
    if (/^[0-9]$/.test(digit)) {
      return 96 + parseInt(digit, 10)
    }
  }
  // Punctuation codes
  const punctMap: Record<string, number> = {
    Semicolon: 186,
    Equal: 187,
    Comma: 188,
    Minus: 189,
    Period: 190,
    Slash: 191,
    Backquote: 192,
    BracketLeft: 219,
    Backslash: 220,
    BracketRight: 221,
    Quote: 222,
  }
  if (code && code in punctMap) {
    return punctMap[code]
  }
  // Single ASCII printable character fallback
  if (key.length === 1) {
    return key.toUpperCase().charCodeAt(0)
  }
  return null
}

/**
 * CDP `Input.dispatchKeyEvent` params for one key.
 *
 * Root cause of #254: `cdpKeyEvent` omitted `windowsVirtualKeyCode` / `nativeVirtualKeyCode`
 * (Chromium CDP defaults keyCode to `0`, so Blink ignores Backspace, Delete, ArrowLeft/Right/Up/Down,
 * Home, End, PageUp, PageDown, Tab, Escape, Enter!).
 *
 * Fix: compute windowsVirtualKeyCode from a WINDOWS_VIRTUAL_KEY_CODES map and include it
 * in the emitted event. For keyDown with printable characters, emit text/unmodifiedText.
 * For non-printable keys (Backspace, Delete, Arrows, etc.) or command-modified keys,
 * emit rawKeyDown without text fields.
 */
export function cdpKeyEvent(type: 'keyDown' | 'keyUp', event: Extract<DesktopViewInputEvent, { type: 'key-down' | 'key-up' | 'key-press' }>): Record<string, unknown> {
  const modifiers = modifierMask(event.modifiers)
  const printable = event.key.length === 1
  const vk = virtualKeyCodeFor(event.key, event.code)
  
  // Handle keyUp: always emit keyUp with vk
  if (type === 'keyUp') {
    return {
      type: 'keyUp',
      key: event.key,
      code: event.code ?? event.key,
      modifiers,
      ...(vk ? { windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk } : {}),
    }
  }
  
  // For keyDown, distinguish between printable and non-printable keys
  const hasCommandMod = Boolean(event.modifiers?.ctrl || event.modifiers?.meta || event.modifiers?.alt)
  
  if (event.key === 'Enter') {
    // Enter always emits text '\r'
    return {
      type: 'keyDown',
      key: 'Enter',
      code: event.code ?? 'Enter',
      modifiers,
      text: '\r',
      unmodifiedText: '\r',
      ...(vk ? { windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk } : {}),
    }
  }
  
  if (printable && !hasCommandMod) {
    // Printable single-char keys without command mod: emit text
    return {
      type: 'keyDown',
      key: event.key,
      code: event.code ?? event.key,
      modifiers,
      text: event.key,
      unmodifiedText: event.key,
      ...(vk ? { windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk } : {}),
    }
  }
  
  // Non-printable keys (Backspace, Delete, Arrows, Home, End, Tab, Escape, PageUp, PageDown)
  // or command-modified keys: emit rawKeyDown without text fields
  return {
    type: 'rawKeyDown',
    key: event.key,
    code: event.code ?? event.key,
    modifiers,
    ...(vk ? { windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk } : {}),
  }
}

/** CDP mouse params (browser surface). */
export function cdpMouseEvent(event: Extract<DesktopViewInputEvent, { type: 'mouse-move' | 'mouse-down' | 'mouse-up' | 'click' | 'wheel' }>): Record<string, unknown> {
  const button = MOUSE_BUTTON[(event as { button?: keyof typeof MOUSE_BUTTON }).button ?? 'left']
  const clickCount = Math.max(1, Math.min(4, (event as { clickCount?: number }).clickCount ?? 1))
  switch (event.type) {
    case 'mouse-move':
      return { type: 'mouseMoved', x: event.x, y: event.y, button: 'none', buttons: event.buttons ?? 0 }
    case 'mouse-down':
      return { type: 'mousePressed', x: event.x, y: event.y, button, buttons: 1 << BUTTON_MASK[button], clickCount }
    case 'mouse-up':
      return { type: 'mouseReleased', x: event.x, y: event.y, button, buttons: 0, clickCount }
    case 'wheel':
      return { type: 'mouseWheel', x: event.x, y: event.y, deltaX: event.deltaX ?? 0, deltaY: event.deltaY ?? 0 }
    case 'click':
    default:
      return { type: 'mousePressed', x: event.x, y: event.y, button, buttons: 1 << BUTTON_MASK[button], clickCount }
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
          if (event.text !== undefined) deps.clipboard.write(event.text)
          await backend.call('key.press', { key: 'v', modifiers: ['ctrl'] })
          return true
        }
        case 'clipboard-cut': {
          // Cut: if text was provided (via clipboard-paste), write it first; otherwise
          // just send Ctrl+X to trigger native cut in the target application
          const evt = event as Extract<DesktopViewInputEvent, { type: 'clipboard-cut' | 'clipboard-paste' }>
          if ('text' in evt && evt.text !== undefined && evt.text.length > 0) {
            deps.clipboard.write(evt.text)
          }
          await backend.call('key.press', { key: 'x', modifiers: ['ctrl'] })
          return true
        }
        case 'clipboard-copy': {
          if (event.text !== undefined) deps.clipboard.write(event.text)
          await backend.call('key.press', { key: 'c', modifiers: ['ctrl'] })
          return true
        }
        case 'key-up':
          // The pack only exposes an atomic `key.press`; the panel sends down AND up, so
          // replaying it here would type every keystroke twice. The press already happened.
          return true
        case 'key-down':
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
  /** Track focus-emulated tab to avoid redundant CDP calls */
  let focusEmulatedTab: string | null = null
  const ensureFocusEmulated = async (target: string) => {
    if (focusEmulatedTab !== target) {
      await deps.browser.setFocusEmulation?.(target).catch(() => undefined)
      focusEmulatedTab = target
    }
  }
  /** Same panel sequence as the desktop adapter: down, up, then a duplicate click. */
  let pressed: 'left' | 'middle' | 'right' | null = null
  let released: { button: 'left' | 'middle' | 'right'; at: number } | null = null
  /** Last tab the token resolved to — `dispose` must never hand `'active'` to the host. */
  let bound: string | null = tabId === ACTIVE_TAB_TOKEN ? null : tabId
  /**
   * The viewport the probe is already emulating. Re-issuing the same
   * `Emulation.setDeviceMetricsOverride` 2×/s makes a static page look busy to the
   * compositor and costs a CDP round trip under the debugger lock on every frame.
   */
  let lastViewport: { tabId: string; width: number; height: number } | null = null
  /** Track origin to detect cross-process RFH swaps */
  let lastOrigin: string | null = null
  const originOf = (url?: string): string => {
    if (!url) return ''
    try {
      const u = new URL(url)
      return u.origin
    } catch {
      // file:// URLs: return 'file://'
      if (url.startsWith('file://')) return 'file://'
      return ''
    }
  }
  /**
   * The tab to drive RIGHT NOW; `null` = nothing live, so every caller fails closed.
   * `browser:active` follows the front tab; a pinned `browser:<id>` stays strict, so a
   * backgrounded tab never receives the panel's input.
   */
  const liveTabId = (): string | null => {
    const active = deps.browser.activeTabId()
    const target = tabId === ACTIVE_TAB_TOKEN ? active : active === tabId ? tabId : null
    if (target) bound = target
    return target
  }
  return {
    source: `browser:${tabId}`,
    surface() {
      const target = liveTabId()
      if (!target || !deps.browser.getState) return null
      const st = deps.browser.getState(target)
      return {
        width: 1280,
        height: 800,
        browserUrl: st?.url ?? '',
        browserTitle: st?.title ?? '',
        canGoBack: Boolean(st?.canGoBack),
        canGoForward: Boolean(st?.canGoForward),
      }
    },
    async captureFrame({ width, height }) {
      const target = liveTabId()
      if (!target) return null
      // Track origin changes and reset viewport on cross-process RFH swaps
      let curOrigin: string | null = null
      if (deps.browser.getState) {
        const st = deps.browser.getState(target)
        curOrigin = originOf(st?.url)
      }
      if (curOrigin !== null && lastOrigin !== null && curOrigin !== lastOrigin) {
        // Cross-origin navigation: new RFH drops emulation state
        lastViewport = null
        focusEmulatedTab = null
      }
      lastOrigin = curOrigin
      
      const res = (await deps.browser.withDebuggerLock(async () => {
        // Same lock as the capture: the viewport must be the panel's size BEFORE the
        // frame is grabbed (a 1x1 probe would otherwise screenshot 1x1). Never a
        // native `setBounds` — that is what covered the window in #269.
        if (
          width > 0 &&
          height > 0 &&
          (lastViewport?.tabId !== target || lastViewport.width !== width || lastViewport.height !== height)
        ) {
          await deps.browser.setViewport?.(target, width, height)
          lastViewport = { tabId: target, width, height }
        }
        // Ensure focus emulation is active before any capture (so clicks/keystrokes work)
        await ensureFocusEmulated(target)
        try {
          const result = await deps.browser.cdpSend('Page.captureScreenshot', {
            format: 'jpeg',
            quality: 82,
            captureBeyondViewport: false,
          })
          return result
        } catch (err) {
          // Transient navigation / screenshot timeout errors: reset viewport memo and return null
          const msg = err instanceof Error ? err.message : String(err)
          if (/timeout|Cannot find context|Inspected target navigated|Execution context|Target closed|Session closed|detached|Protocol error|Not attached to an active page|No target|Unable to capture|Render frame/i.test(msg)) {
            lastViewport = null
            focusEmulatedTab = null
            return null
          }
          throw err
        }
      })) as { data?: string } | null
      if (!res?.data) return null
      return {
        dataUrl: `data:image/jpeg;base64,${res.data}`,
        width: 0,
        height: 0,
        timestamp: Date.now(),
      }
    },
    async sendInput(event) {
      switch (event.type) {
        case 'mouse-move':
        case 'wheel':
          // Only the ACTIVE tab owns a CDP session; a background tab is status-only.
          if (!liveTabId()) return false
          await deps.browser.withDebuggerLock(async () => {
            await deps.browser.cdpSend('Input.dispatchMouseEvent', cdpMouseEvent(event))
          })
          return true
        case 'mouse-down': {
          if (!liveTabId()) return false
          const target = liveTabId()!
          pressed = event.button ?? 'left'
          await deps.browser.withDebuggerLock(async () => {
            await deps.browser.cdpSend('Input.dispatchMouseEvent', cdpMouseEvent(event))
          })
          return true
        }
        case 'mouse-up': {
          if (!liveTabId()) return false
          const button = event.button ?? 'left'
          // Mark the release BEFORE the CDP round trip: the panel fires the following
          // click without waiting, and it must see this synchronously.
          released = pressed === button ? { button, at: Date.now() } : null
          pressed = null
          await deps.browser.withDebuggerLock(async () => {
            await deps.browser.cdpSend('Input.dispatchMouseEvent', cdpMouseEvent(event))
          })
          return true
        }
        case 'click': {
          if (!liveTabId()) return false
          const button = event.button ?? 'left'
          if (released && released.button === button && Date.now() - released.at < 1000) {
            released = null
            return true
          }
          // #254: a bare click must be a PRESS + RELEASE. Dispatching only
          // `mousePressed` left the left button stuck down in the tab forever.
          await deps.browser.withDebuggerLock(async () => {
            await deps.browser.cdpSend('Input.dispatchMouseEvent', cdpMouseEvent(event))
            await deps.browser.cdpSend(
              'Input.dispatchMouseEvent',
              cdpMouseEvent({ type: 'mouse-up', x: event.x, y: event.y, button: event.button }),
            )
          })
          return true
        }
        case 'key-down':
        case 'key-up':
          if (!liveTabId()) return false
          const targetKey = liveTabId()!
          await deps.browser.withDebuggerLock(async () => {
            await ensureFocusEmulated(targetKey)
            // Handle Cmd/Ctrl+A select-all reliably in off-screen Chromium (macOS + Win/Linux).
            if (
              event.type === 'key-down' &&
              event.key.toLowerCase() === 'a' &&
              (event.modifiers?.meta || event.modifiers?.ctrl) &&
              !event.modifiers?.alt
            ) {
              await deps.browser.cdpSend('Input.dispatchKeyEvent', {
                ...cdpKeyEvent('keyDown', event),
                commands: ['selectAll'],
              })
            } else {
              await deps.browser.cdpSend('Input.dispatchKeyEvent', cdpKeyEvent(event.type === 'key-down' ? 'keyDown' : 'keyUp', event))
            }
          })
          return true
        case 'key-press':
          if (!liveTabId()) return false
          const targetPress = liveTabId()!
          await deps.browser.withDebuggerLock(async () => {
            await ensureFocusEmulated(targetPress)
            await deps.browser.cdpSend('Input.dispatchKeyEvent', cdpKeyEvent('keyDown', event))
            await deps.browser.cdpSend('Input.dispatchKeyEvent', cdpKeyEvent('keyUp', event))
          })
          return true
        case 'clipboard-paste': {
          if (!liveTabId()) return false
          const rawText = event.text !== undefined ? event.text : await deps.clipboard.read()
          const text = typeof rawText === 'string' ? rawText : ''
          if (text.length === 0) return true
          const encoded = JSON.stringify(text)
          await deps.browser.withDebuggerLock(async () => {
            await deps.browser.cdpSend('Runtime.evaluate', {
              expression: `(() => {
                const text = ${encoded};
                if (document.execCommand('insertText', false, text)) return true;
                const el = document.activeElement;
                if (el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA') && typeof el.setRangeText === 'function') {
                  const start = el.selectionStart ?? el.value.length;
                  const end = el.selectionEnd ?? start;
                  el.setRangeText(text, start, end, 'end');
                  el.dispatchEvent(new Event('input', { bubbles: true }));
                  return true;
                }
                return false;
              })()`,
              returnByValue: true,
            })
          })
          return true
        }
        case 'text-input':
          if (!liveTabId()) return false
          if (!event.text) return true
          const targetInput = liveTabId()!
          await deps.browser.withDebuggerLock(async () => {
            await ensureFocusEmulated(targetInput)
            await deps.browser.cdpSend('Input.insertText', { text: event.text })
          })
          return true
        case 'clipboard-copy': {
          if (event.text !== undefined) {
            deps.clipboard.write(event.text)
            return true
          }
          // The panel sends no text: the selection lives INSIDE the tab. Read it there,
          // and never overwrite the user's clipboard with an empty string.
          if (!liveTabId()) return false
          const res = (await deps.browser.withDebuggerLock(async () =>
            await deps.browser.cdpSend('Runtime.evaluate', {
              expression: `(() => {
                const el = document.activeElement;
                if (el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA')) {
                  const start = el.selectionStart;
                  const end = el.selectionEnd;
                  if (typeof start === 'number' && typeof end === 'number' && start !== end) {
                    return el.value.slice(start, end);
                  }
                }
                return String(window.getSelection?.() ?? '');
              })()`,
              returnByValue: true,
            }),
          )) as { result?: { value?: unknown } } | null
          const selected = typeof res?.result?.value === 'string' ? res.result.value : ''
          if (selected.length > 0) deps.clipboard.write(selected)
          return true
        }
        case 'clipboard-cut': {
          if (!liveTabId()) return false
          const res = (await deps.browser.withDebuggerLock(async () =>
            await deps.browser.cdpSend('Runtime.evaluate', {
              expression: `(() => {
                const el = document.activeElement;
                if (el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA')) {
                  const start = el.selectionStart;
                  const end = el.selectionEnd;
                  if (typeof start === 'number' && typeof end === 'number' && start !== end) {
                    const selected = el.value.slice(start, end);
                    if (typeof el.setRangeText === 'function') {
                      el.setRangeText('', start, end, 'start');
                      el.dispatchEvent(new Event('input', { bubbles: true }));
                    } else {
                      document.execCommand('delete');
                    }
                    return selected;
                  }
                }
                const sel = String(window.getSelection?.() ?? '');
                if (sel.length > 0) {
                  document.execCommand('delete');
                }
                return sel;
              })()`,
              returnByValue: true,
            }),
          )) as { result?: { value?: unknown } } | null
          const selected = typeof res?.result?.value === 'string' ? res.result.value : ''
          if (selected.length > 0) deps.clipboard.write(selected)
          return true
        }
        default:
          return false
      }
    },
    async navigate(url: string, op: DesktopViewBrowserOp) {
      const b = deps.browser
      if (op === 'home') {
        if (!liveTabId()) return false
        const homeUrl = deps.browser.getHomeUrl?.() ?? 'https://www.bing.com/'
        await b.navigate(homeUrl)
        return true
      }
      if (op === 'back' || op === 'forward' || op === 'reload') {
        // Focus the tab we are driving: history/reload primitives act on the ACTIVE tab.
        if (!liveTabId()) return false
        if (op === 'back') b.goBack()
        else if (op === 'forward') b.goForward()
        else b.reload()
        return true
      }
      if (url.length === 0) return false
      // Resolve URL if resolver is available
      const resolved = deps.browser.resolveUrl ? deps.browser.resolveUrl(url) : url
      await b.navigate(resolved)
      return true
    },
    /** #269: leaving the panel must not leave a native view attached to the window. */
    async dispose() {
      lastViewport = null
      focusEmulatedTab = null
      lastOrigin = null
      // The tab that actually got the probe, not "whatever is in front" at close time.
      const target = bound ?? liveTabId()
      if (!target) return
      try {
        await deps.browser.releaseSurface?.(target)
      } catch {
        // window already tearing down — nothing to release
      }
    },
  }
}

/** Virtual desktop transport: noVNC iframe paints the actual desktop, zero desktopCapturer. */
export function createVirtualDesktopTransport(): DesktopViewTransport {
  return {
    source: 'virtual-desktop',
    surface() {
      return { width: 1280, height: 800 }
    },
    async captureFrame({ width, height }) {
      // Zero desktopCapturer call — noVNC iframe paints the actual desktop!
      return { dataUrl: '', width: 1280, height: 800, timestamp: Date.now() }
    },
    async sendInput() {
      return true
    },
  }
}

export function createDesktopViewTransport(deps: DesktopViewHostDeps, source = 'desktop'): DesktopViewTransport {
  const parsed = parseDesktopViewSource(source)
  if (parsed.kind === 'virtual-desktop') return createVirtualDesktopTransport()
  if (parsed.kind === 'browser') return createBrowserTransport(deps, parsed.tabId)
  return createDesktopTransport(deps)
}
