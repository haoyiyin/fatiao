import {
  findWindowW, getWindowTextLengthW, getWindowTextW,
  getClientRect, clientToScreen, windowFromPoint,
  isWindow, getCursorPos, getForegroundWindow,
  isIconic, isZoomed, getWindowLongW, isHungAppWindow,
  enableWindow, showWindow, setWindowPos, getWindowRect,
  postMessageW, setWindowTextW, setLayeredWindowAttributes, setWindowLongW
} from './native/win32'
import {
  GWL_EXSTYLE, WS_EX_TOPMOST,
  HWND_TOPMOST, HWND_NOTOPMOST,
  SW_HIDE, SW_SHOW, SW_MINIMIZE, SW_SHOWMAXIMIZED,
  SWP_NOSIZE, SWP_NOMOVE, SWP_NOZORDER,
  WM_CLOSE
} from './native/constants'

// ── FindWindow ──
export function findWindow(className: string | null, title: string | null): number {
  if (!className && !title) return 0
  const h = findWindowW(
    className ?? null,
    title ?? null
  )
  return typeof h === 'number' ? h : 0
}

// ── GetWindowTitle ──
export function getWindowTitle(hwnd: number): string {
  if (hwnd === 0 || !isWindow(hwnd)) return ''
  const len = getWindowTextLengthW(hwnd)
  if (len <= 0) return ''
  const maxChars = len + 1
  const buf = Buffer.alloc(maxChars * 2)
  const n = getWindowTextW(hwnd, buf, maxChars)
  if (typeof n !== 'number' || n <= 0) return ''
  return buf.toString('utf16le', 0, n * 2)
}

// ── GetClientRect (returns screen-space) ──
export function getClientRectScreen(hwnd: number): {
  ok: boolean; x1: number; y1: number; x2: number; y2: number
} {
  const zero = { ok: false, x1: 0, y1: 0, x2: 0, y2: 0 }
  if (hwnd === 0 || !isWindow(hwnd)) return zero
  const rc = { left: 0, top: 0, right: 0, bottom: 0 }
  if (!getClientRect(hwnd, rc)) return zero
  const tl = { x: rc.left, y: rc.top }
  const br = { x: rc.right, y: rc.bottom }
  if (!clientToScreen(hwnd, tl) || !clientToScreen(hwnd, br)) return zero
  return { ok: true, x1: tl.x, y1: tl.y, x2: br.x, y2: br.y }
}

// ── GetMousePointWindow ──
export function getMousePointWindow(): number {
  const pt = { x: 0, y: 0 }
  if (!getCursorPos(pt)) return 0
  const h = windowFromPoint(pt)
  return typeof h === 'number' ? h : 0
}

// ── Window State ──

export interface WindowState {
  exists: boolean
  active: boolean
  minimized: boolean
  maximized: boolean
  topmost: boolean
  hung: boolean
  hwnd: number
}

export function getWindowState(hwnd: number): WindowState {
  const exists = hwnd !== 0 && isWindow(hwnd)
  if (!exists) {
    return { exists: false, active: false, minimized: false, maximized: false, topmost: false, hung: false, hwnd }
  }
  const active = getForegroundWindow() === hwnd
  const minimized = isIconic(hwnd)
  const maximized = isZoomed(hwnd)
  const topmost = (getWindowLongW(hwnd, GWL_EXSTYLE) & WS_EX_TOPMOST) !== 0
  // ponytail: IsHungAppWindow returns false when user32 detects no ghost window;
  // false negatives possible for short-lived hangs. Add heartbeat-based fallback if needed.
  const hung = isHungAppWindow(hwnd) === true
  return { exists, active, minimized, maximized, topmost, hung, hwnd }
}

type WindowStateAction =
  | 'close' | 'topmost' | 'untopmost' | 'lock' | 'unlock'
  | 'hide' | 'show' | 'minimize' | 'maximize'

export function setWindowState(hwnd: number, state: WindowStateAction): number {
  if (hwnd === 0 || !isWindow(hwnd)) return 0
  let ok: boolean
  switch (state) {
    case 'close':
      ok = postMessageW(hwnd, WM_CLOSE, 0, 0)
      break
    case 'topmost':
      ok = setWindowPos(hwnd, HWND_TOPMOST, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE)
      break
    case 'untopmost':
      ok = setWindowPos(hwnd, HWND_NOTOPMOST, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE)
      break
    case 'lock':
      ok = enableWindow(hwnd, false)
      break
    case 'unlock':
      ok = enableWindow(hwnd, true)
      break
    // ShowWindow return = previous visibility, NOT success. Treat as fire-and-check-alive.
    case 'hide':
      showWindow(hwnd, SW_HIDE)
      ok = isWindow(hwnd)
      break
    case 'show':
      showWindow(hwnd, SW_SHOW)
      ok = isWindow(hwnd)
      break
    case 'minimize':
      showWindow(hwnd, SW_MINIMIZE)
      ok = isWindow(hwnd)
      break
    case 'maximize':
      showWindow(hwnd, SW_SHOWMAXIMIZED)
      ok = isWindow(hwnd)
      break
    default:
      return 0
  }
  return ok ? 1 : 0
}

// ── Window Geometry ──

export function setWindowPosFn(hwnd: number, x: number, y: number): number {
  if (hwnd === 0 || !isWindow(hwnd)) return 0
  return setWindowPos(hwnd, 0, x, y, 0, 0, SWP_NOSIZE | SWP_NOZORDER) ? 1 : 0
}

export function setWindowSize(hwnd: number, width: number, height: number): number {
  if (hwnd === 0 || !isWindow(hwnd)) return 0
  return setWindowPos(hwnd, 0, 0, 0, width, height, SWP_NOMOVE | SWP_NOZORDER) ? 1 : 0
}

export function setWindowClientSize(hwnd: number, width: number, height: number): number {
  if (hwnd === 0 || !isWindow(hwnd)) return 0
  const rc = { left: 0, top: 0, right: 0, bottom: 0 }
  if (!getWindowRect(hwnd, rc)) return 0
  const outerW = rc.right - rc.left
  const outerH = rc.bottom - rc.top
  const cli = { left: 0, top: 0, right: 0, bottom: 0 }
  if (!getClientRect(hwnd, cli)) return 0
  const clientW = cli.right - cli.left
  const clientH = cli.bottom - cli.top
  const deltaW = outerW - clientW
  const deltaH = outerH - clientH
  return setWindowPos(hwnd, 0, 0, 0, width + deltaW, height + deltaH, SWP_NOMOVE | SWP_NOZORDER) ? 1 : 0
}

// ── Window Title ──

export function setWindowTitle(hwnd: number, title: string): number {
  if (hwnd === 0 || !isWindow(hwnd)) return 0
  return setWindowTextW(hwnd, title) ? 1 : 0
}

// ── Window Transparency ──

// Local consts to avoid expanding constants.ts (file budget)
const WS_EX_LAYERED = 0x00080000
const LWA_ALPHA = 0x00000002

export function setTransparent(hwnd: number, alpha: number): number {
  if (hwnd === 0 || !isWindow(hwnd)) return 0
  // Ensure WS_EX_LAYERED style is set
  const exStyle = getWindowLongW(hwnd, GWL_EXSTYLE)
  setWindowLongW(hwnd, GWL_EXSTYLE, exStyle | WS_EX_LAYERED)
  // Set alpha: 0=invisible, 255=opaque
  return setLayeredWindowAttributes(hwnd, 0, alpha, LWA_ALPHA) ? 1 : 0
}
