import {
  setCursorPos, sendInput, getCursorPos,
  isWindow, setForegroundWindow, postMessageW,
  getKeyState as win32GetKeyState, clientToScreen
} from './native/win32'
import { findWindow } from './windows'

export { isWindow }
import {
  INPUT_MOUSE, INPUT_KEYBOARD,
  MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_LEFTUP,
  MOUSEEVENTF_RIGHTDOWN, MOUSEEVENTF_RIGHTUP,
  MOUSEEVENTF_MIDDLEDOWN, MOUSEEVENTF_MIDDLEUP,
  MOUSEEVENTF_WHEEL,
  KEYEVENTF_KEYUP, KEYEVENTF_UNICODE,
  WM_MOUSEMOVE, WM_LBUTTONDOWN, WM_LBUTTONUP,
  WM_RBUTTONDOWN, WM_RBUTTONUP,
  WM_MBUTTONDOWN, WM_MBUTTONUP,
  WM_MOUSEWHEEL, WM_KEYDOWN, WM_KEYUP,
  MK_LBUTTON, MK_RBUTTON, MK_MBUTTON,
  WHEEL_DELTA
} from './native/constants'
import { INPUT } from './native/input'
import {
  BindSession, createBindSession, clearBindSession,
  useWindowsMouse, useWindowsKeypad, makeLParam
} from './bindSession'
import koffi from 'koffi'

// Module-level bind session (mirror C# private readonly BindSession _session)
const _session: BindSession = createBindSession()

// ── Helpers ──

function mi(flags: number, dx = 0, dy = 0, data = 0) {
  return {
    type: INPUT_MOUSE,
    U: { mi: { dx, dy, mouseData: data, dwFlags: flags, time: 0, dwExtraInfo: 0 } }
  }
}

function ki(vk: number, flags = 0) {
  return {
    type: INPUT_KEYBOARD,
    U: { ki: { wVk: vk, wScan: 0, dwFlags: flags, time: 0, dwExtraInfo: 0 } }
  }
}

function sendOne(input: Record<string, unknown>): number {
  return sendInput(1, [input], koffi.sizeof(INPUT)) === 1 ? 1 : 0
}

function sendTwo(a: Record<string, unknown>, b: Record<string, unknown>): number {
  return sendInput(2, [a, b], koffi.sizeof(INPUT)) === 2 ? 1 : 0
}

function checkWindowHwnd(): number {
  return isWindow(_session.hwnd) ? _session.hwnd : 0
}

function toScreen(x: number, y: number): { sx: number; sy: number } {
  if (_session.isBound && _session.displayMode === 'gdi') {
    const h = _session.hwnd
    if (h !== 0 && isWindow(h)) {
      const pt = { x, y }
      if (clientToScreen(h, pt)) {
        return { sx: pt.x, sy: pt.y }
      }
    }
  }
  return { sx: x, sy: y }
}

// ── BindWindow ──
export function bindWindow(
  hwnd: number, display: string, mouse: string, keypad: string, mode: number
): number {
  display = (display ?? '').trim().toLowerCase()
  mouse = (mouse ?? '').trim().toLowerCase()
  keypad = (keypad ?? '').trim().toLowerCase()

  if (!display) return 0
  if (display === 'dx' || display.startsWith('dx')) return 0
  if (mouse.includes('dx') || keypad.includes('dx')) return 0

  let accept = false
  if (display === 'normal' && mouse === 'normal' && keypad === 'normal') accept = true
  else if (display === 'normal' && mouse === 'windows' && keypad === 'windows') accept = true
  else if (display === 'gdi' && mouse === 'windows' && keypad === 'windows') accept = true
  else if (display === 'gdi' && mouse === 'normal') accept = true

  if (!accept) return 0

  _session.hwnd = hwnd
  _session.displayMode = display
  _session.mouseMode = mouse
  _session.keypadMode = keypad
  _session.mode = mode
  _session.isBound = true
  _session.virtualX = 0
  _session.virtualY = 0

  // Best-effort foreground for normal-input modes
  if ((mode === 0 || mode === 1 || mode === 101) &&
      mouse === 'normal' && keypad === 'normal') {
    setForegroundWindow(hwnd)
  }

  return 1
}

export function unBindWindow(): number {
  clearBindSession(_session)
  return 1
}

export function isBind(hwnd: number): number {
  if (hwnd === 0) return 0
  return (_session.isBound && _session.hwnd === hwnd) ? 1 : 0
}

// ── moveTo ──
export function moveTo(x: number, y: number): number {
  if (useWindowsMouse(_session)) {
    const h = checkWindowHwnd()
    if (h === 0) return 0
    _session.virtualX = x
    _session.virtualY = y
    return postMessageW(h, WM_MOUSEMOVE, 0, makeLParam(x, y)) ? 1 : 0
  }
  const { sx, sy } = toScreen(x, y)
  return setCursorPos(sx, sy) ? 1 : 0
}

// ── moveR ──
export function moveR(rx: number, ry: number): number {
  if (useWindowsMouse(_session)) {
    const h = checkWindowHwnd()
    if (h === 0) return 0
    _session.virtualX += rx
    _session.virtualY += ry
    return postMessageW(h, WM_MOUSEMOVE, 0, makeLParam(_session.virtualX, _session.virtualY)) ? 1 : 0
  }
  const pt = { x: 0, y: 0 }
  if (!getCursorPos(pt)) return 0
  return setCursorPos(pt.x + rx, pt.y + ry) ? 1 : 0
}

// ── Mouse buttons ──

export function leftClick(): number {
  if (useWindowsMouse(_session)) {
    const h = checkWindowHwnd()
    if (h === 0) return 0
    postMessageW(h, WM_LBUTTONDOWN, MK_LBUTTON, 0)
    return postMessageW(h, WM_LBUTTONUP, 0, 0) ? 1 : 0
  }
  // SendInput is ignored unless this process just owned foreground.
  const bound = checkWindowHwnd()
  if (bound) setForegroundWindow(bound)
  return sendTwo(mi(MOUSEEVENTF_LEFTDOWN), mi(MOUSEEVENTF_LEFTUP))
}

export function leftDown(): number {
  if (useWindowsMouse(_session)) {
    const h = checkWindowHwnd()
    if (h === 0) return 0
    return postMessageW(h, WM_LBUTTONDOWN, MK_LBUTTON, 0) ? 1 : 0
  }
  return sendOne(mi(MOUSEEVENTF_LEFTDOWN))
}

export function leftUp(): number {
  if (useWindowsMouse(_session)) {
    const h = checkWindowHwnd()
    if (h === 0) return 0
    return postMessageW(h, WM_LBUTTONUP, 0, 0) ? 1 : 0
  }
  return sendOne(mi(MOUSEEVENTF_LEFTUP))
}

export function rightClick(): number {
  if (useWindowsMouse(_session)) {
    const h = checkWindowHwnd()
    if (h === 0) return 0
    postMessageW(h, WM_RBUTTONDOWN, MK_RBUTTON, 0)
    return postMessageW(h, WM_RBUTTONUP, 0, 0) ? 1 : 0
  }
  return sendTwo(mi(MOUSEEVENTF_RIGHTDOWN), mi(MOUSEEVENTF_RIGHTUP))
}

export function rightDown(): number {
  if (useWindowsMouse(_session)) {
    const h = checkWindowHwnd()
    if (h === 0) return 0
    return postMessageW(h, WM_RBUTTONDOWN, MK_RBUTTON, 0) ? 1 : 0
  }
  return sendOne(mi(MOUSEEVENTF_RIGHTDOWN))
}

export function rightUp(): number {
  if (useWindowsMouse(_session)) {
    const h = checkWindowHwnd()
    if (h === 0) return 0
    return postMessageW(h, WM_RBUTTONUP, 0, 0) ? 1 : 0
  }
  return sendOne(mi(MOUSEEVENTF_RIGHTUP))
}

export function middleClick(): number {
  if (useWindowsMouse(_session)) {
    const h = checkWindowHwnd()
    if (h === 0) return 0
    postMessageW(h, WM_MBUTTONDOWN, MK_MBUTTON, 0)
    return postMessageW(h, WM_MBUTTONUP, 0, 0) ? 1 : 0
  }
  return sendTwo(mi(MOUSEEVENTF_MIDDLEDOWN), mi(MOUSEEVENTF_MIDDLEUP))
}

export async function doubleClick(): Promise<number> {
  if (useWindowsMouse(_session)) {
    const h = checkWindowHwnd()
    if (h === 0) return 0
    postMessageW(h, WM_LBUTTONDOWN, MK_LBUTTON, 0)
    postMessageW(h, WM_LBUTTONUP, 0, 0)
    await delay(120)
    postMessageW(h, WM_LBUTTONDOWN, MK_LBUTTON, 0)
    return postMessageW(h, WM_LBUTTONUP, 0, 0) ? 1 : 0
  }
  if (sendTwo(mi(MOUSEEVENTF_LEFTDOWN), mi(MOUSEEVENTF_LEFTUP)) === 0) return 0
  await delay(120)
  return sendTwo(mi(MOUSEEVENTF_LEFTDOWN), mi(MOUSEEVENTF_LEFTUP))
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

// ── Wheel ──
export function wheelUp(): number {
  if (useWindowsMouse(_session)) {
    const h = checkWindowHwnd()
    if (h === 0) return 0
    const wParam = (WHEEL_DELTA << 16) >>> 0
    return postMessageW(h, WM_MOUSEWHEEL, wParam, makeLParam(_session.virtualX, _session.virtualY)) ? 1 : 0
  }
  return sendOne(mi(MOUSEEVENTF_WHEEL, 0, 0, WHEEL_DELTA))
}

export function wheelDown(): number {
  if (useWindowsMouse(_session)) {
    const h = checkWindowHwnd()
    if (h === 0) return 0
    const wParam = ((-WHEEL_DELTA << 16) >>> 0)
    return postMessageW(h, WM_MOUSEWHEEL, wParam, makeLParam(_session.virtualX, _session.virtualY)) ? 1 : 0
  }
  return sendOne(mi(MOUSEEVENTF_WHEEL, 0, 0, -WHEEL_DELTA))
}

// ── Keyboard ──

export function keyPress(vk: number): number {
  if (useWindowsKeypad(_session)) {
    const h = checkWindowHwnd()
    if (h === 0) return 0
    postMessageW(h, WM_KEYDOWN, vk, 1)
    return postMessageW(h, WM_KEYUP, vk, 1) ? 1 : 0
  }
  return sendTwo(ki(vk, 0), ki(vk, KEYEVENTF_KEYUP))
}

export function keyDown(vk: number): number {
  if (useWindowsKeypad(_session)) {
    const h = checkWindowHwnd()
    if (h === 0) return 0
    return postMessageW(h, WM_KEYDOWN, vk, 1) ? 1 : 0
  }
  return sendOne(ki(vk, 0))
}

export function keyUp(vk: number): number {
  if (useWindowsKeypad(_session)) {
    const h = checkWindowHwnd()
    if (h === 0) return 0
    return postMessageW(h, WM_KEYUP, vk, 1) ? 1 : 0
  }
  return sendOne(ki(vk, KEYEVENTF_KEYUP))
}

export function getKeyState(vk: number): boolean {
  return win32GetKeyState(vk) < 0
}

// ── Unicode text input ──
// Uses SendInput with KEYEVENTF_UNICODE per UTF-16 code unit.
// Surrogate pairs (emoji, CJK ext-B) work naturally: each surrogate sent as separate down+up pair.
// PostMessage WM_CHAR not used here — SendInput is the reliable cross-application path.

function kiUnicode(ch: number, flags: number) {
  return {
    type: INPUT_KEYBOARD,
    U: { ki: { wVk: 0, wScan: ch, dwFlags: flags, time: 0, dwExtraInfo: 0 } }
  }
}

export function sendText(
  text: string,
  hwnd?: number,
  title?: string
): { ok: boolean; message?: string } {
  // Resolve target: hwnd > title > foreground
  let target = 0
  if (hwnd !== undefined && hwnd !== 0) {
    if (isWindow(hwnd)) {
      target = hwnd
    } else {
      return { ok: false, message: `hwnd ${hwnd} is not a valid window` }
    }
  } else if (title !== undefined && title !== '') {
    target = findWindow(null, title)
    if (target === 0) {
      return { ok: false, message: `window with title "${title}" not found` }
    }
  }

  // Bring target to foreground (skip if no target = use current foreground)
  if (target !== 0) {
    setForegroundWindow(target)
  }

  // Send each UTF-16 code unit (handles BMP + surrogate pairs)
  for (let i = 0; i < text.length; i++) {
    const ch = text.charCodeAt(i)
    sendOne(kiUnicode(ch, KEYEVENTF_UNICODE))
    sendOne(kiUnicode(ch, KEYEVENTF_UNICODE | KEYEVENTF_KEYUP))
  }

  return { ok: true }
}

// ── Re-export window queries (for AutomationBackend interface) ──
export {
  findWindow, getWindowTitle, getClientRectScreen as getClientRect,
  getMousePointWindow,
  getWindowState, setWindowState,
  setWindowPosFn as setWindowPos, setWindowSize, setWindowClientSize,
  setWindowTitle, setTransparent
} from './windows'
export type { WindowState } from './windows'

// ── Image / Capture (in-process only) ──
import { captureRoi, captureToFile, getPixelColor, setDataRoot } from './capture'
import { findPic, findColor, cmpColor } from './findPic'

export { setDataRoot }

export function capture(x1: number, y1: number, x2: number, y2: number, file: string): number {
  return captureToFile(x1, y1, x2, y2, file, {
    hwnd: _session.hwnd,
    displayMode: _session.displayMode
  })
}

export function getColor(x: number, y: number): string {
  return getPixelColor(x, y)
}

export function findPicOp(
  x1: number, y1: number, x2: number, y2: number,
  picName: string, deltaColor: string, sim: number
): { ret: number; x: number; y: number } {
  const roi = captureRoi(x1, y1, x2, y2, {
    hwnd: _session.hwnd,
    displayMode: _session.displayMode
  })
  if (!roi) return { ret: -1, x: 0, y: 0 }
  return findPic(roi, x1, y1, picName, deltaColor, sim)
}

export function findColorOp(
  x1: number, y1: number, x2: number, y2: number,
  colorStr: string, sim: number
): { ret: number; x: number; y: number } {
  const roi = captureRoi(x1, y1, x2, y2, {
    hwnd: _session.hwnd,
    displayMode: _session.displayMode
  })
  if (!roi) return { ret: -1, x: 0, y: 0 }
  return findColor(roi, x1, y1, colorStr, sim)
}

export function cmpColorOp(
  x: number, y: number, colorStr: string, sim: number
): number {
  const roi = captureRoi(x, y, x + 1, y + 1, {
    hwnd: _session.hwnd,
    displayMode: _session.displayMode
  })
  if (!roi) return 0
  return cmpColor(roi, 0, 0, colorStr, sim)
}
