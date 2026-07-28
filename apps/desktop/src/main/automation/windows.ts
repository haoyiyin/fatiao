import {
  findWindowW, getWindowTextLengthW, getWindowTextW,
  getClientRect, clientToScreen, windowFromPoint,
  isWindow, getCursorPos
} from './native/win32'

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
  const ret = getWindowTextW(hwnd, len + 1)
  return typeof ret === 'string' ? ret : ''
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
