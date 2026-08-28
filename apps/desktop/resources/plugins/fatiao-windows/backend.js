// fatiao-windows/backend.js — pack backend for the Windows automation family (S5a).
//
// Plain ESM. Self-contained reimplementation of the host koffi Win32 automation
// engine (apps/desktop/src/main/automation/*) so the family layer can overlay
// pack handlers over the host executors. Loaded by pluginRuntime.loadPackBackend
// via pathToFileURL import; the host bridge forwards registerTool(<id>, fn).
//
// ALL koffi usage flows through `const koffi = await hostRequire('koffi')` (lazy
// init). The dll handles and koffi struct types are cached once in module-level
// `lib` after the first init — mirroring win32.ts's module-level caching.
//
// Packs cannot import @fatiao/shared or host TS modules, so every helper,
// constant, struct, and FFI declaration below is inlined. Function names, arg
// orders, and return shapes are kept IDENTICAL to the TS source so S5b can swap
// handlers with zero semantic drift.
//
// Platform guard: non-win32 mirrors win32.ts — the FFI functions become stubs
// that throw "Windows-only (koffi Win32). Current platform: <platform>".

import { existsSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs'
import { dirname, join, resolve, sep, normalize } from 'node:path'

// Host require port. Captured at register() time from bridge.require so lib
// imports resolve from the HOST app root (packaged packs have no node_modules
// of their own). koffi resolves from the host app root; its native binding
// loads from its own node_modules dir.
let hostRequire = null

// Cached koffi struct types + bound FFI functions (built once on first init).
let lib = null

const isWin = process.platform === 'win32'

// ── Win32 constants (port of native/constants.ts) ──
const INPUT_MOUSE = 0
const INPUT_KEYBOARD = 1

const MOUSEEVENTF_LEFTDOWN = 0x0002
const MOUSEEVENTF_LEFTUP = 0x0004
const MOUSEEVENTF_RIGHTDOWN = 0x0008
const MOUSEEVENTF_RIGHTUP = 0x0010
const MOUSEEVENTF_MIDDLEDOWN = 0x0020
const MOUSEEVENTF_MIDDLEUP = 0x0040
const MOUSEEVENTF_WHEEL = 0x0800

const KEYEVENTF_KEYUP = 0x0002
const KEYEVENTF_UNICODE = 0x0004

const WM_MOUSEMOVE = 0x0200
const WM_LBUTTONDOWN = 0x0201
const WM_LBUTTONUP = 0x0202
const WM_RBUTTONDOWN = 0x0204
const WM_RBUTTONUP = 0x0205
const WM_MBUTTONDOWN = 0x0207
const WM_MBUTTONUP = 0x0208
const WM_MOUSEWHEEL = 0x020A
const WM_KEYDOWN = 0x0100
const WM_KEYUP = 0x0101
const WM_CLOSE = 0x0010

const MK_LBUTTON = 0x0001
const MK_RBUTTON = 0x0002
const MK_MBUTTON = 0x0010

const WHEEL_DELTA = 120

// Window Long indexes / styles
const GWL_EXSTYLE = -20
const WS_EX_TOPMOST = 0x00000008
const WS_EX_LAYERED = 0x00080000
const LWA_ALPHA = 0x00000002

const HWND_TOPMOST = -1
const HWND_NOTOPMOST = -2

const SW_HIDE = 0
const SW_SHOWNORMAL = 1
const SW_SHOWMAXIMIZED = 3
const SW_SHOW = 5
const SW_MINIMIZE = 6

const SWP_NOSIZE = 0x0001
const SWP_NOMOVE = 0x0002
const SWP_NOZORDER = 0x0004

// GDI
const SRCCOPY = 0x00cc0020
const DIB_RGB_COLORS = 0
const PW_RENDERFULLCONTENT = 2

// Sound
const SND_ASYNC = 0x0001
const SND_FILENAME = 0x00020000

// ── koffi init ──

// Names of every FFI function bound from user32/gdi32 (mirror win32.ts).
const FUNC_NAMES = [
  'sendInput', 'setCursorPos', 'getCursorPos', 'findWindowW', 'getWindowTextW',
  'getWindowTextLengthW', 'getClientRect', 'clientToScreen', 'windowFromPoint',
  'isWindow', 'getForegroundWindow', 'setForegroundWindow', 'postMessageW',
  'getDC', 'releaseDC', 'getWindowDC', 'printWindow', 'createCompatibleDC',
  'createCompatibleBitmap', 'selectObject', 'deleteDC', 'deleteObject',
  'bitBlt', 'getPixel', 'getDIBits', 'getKeyState', 'isIconic', 'isZoomed',
  'getWindowLongW', 'isHungAppWindow', 'enableWindow', 'showWindow',
  'setWindowPos', 'getWindowRect', 'setWindowTextW', 'setLayeredWindowAttributes',
  'setWindowLongW', 'messageBeep'
]

async function ensureLib() {
  if (lib) return lib
  const koffiMod = await hostRequire('koffi')
  const k = koffiMod.default ?? koffiMod

  // Structs are always safe (no DLL load).
  const POINT = k.struct('POINT', { x: 'int32', y: 'int32' })
  const MOUSEINPUT = k.struct('MOUSEINPUT', {
    dx: 'int32', dy: 'int32', mouseData: 'uint32', dwFlags: 'uint32',
    time: 'uint32', dwExtraInfo: 'intptr_t'
  })
  const KEYBDINPUT = k.struct('KEYBDINPUT', {
    wVk: 'uint16', wScan: 'uint16', dwFlags: 'uint32',
    time: 'uint32', dwExtraInfo: 'intptr_t'
  })
  const HARDWAREINPUT = k.struct('HARDWAREINPUT', {
    uMsg: 'uint32', wParamL: 'uint16', wParamH: 'uint16'
  })
  // NOTE: union (same-offset members), NOT struct — koffi.struct would lay
  // members sequentially and inflate sizeof(INPUT), breaking SendInput's
  // cbSize contract (mirrors input.ts:32 koffi.union).
  const INPUTUNION = k.union('INPUTUNION', { mi: MOUSEINPUT, ki: KEYBDINPUT, hi: HARDWAREINPUT })
  const INPUT = k.struct('INPUT', { type: 'uint32', U: INPUTUNION })
  const RECT = k.struct('RECT', { left: 'int32', top: 'int32', right: 'int32', bottom: 'int32' })
  const BITMAPINFOHEADER = k.struct('BITMAPINFOHEADER', {
    biSize: 'uint32', biWidth: 'int32', biHeight: 'int32', biPlanes: 'uint16',
    biBitCount: 'uint16', biCompression: 'uint32', biSizeImage: 'uint32',
    biXPelsPerMeter: 'int32', biYPelsPerMeter: 'int32', biClrUsed: 'uint32',
    biClrImportant: 'uint32'
  })

  let api
  if (isWin) {
    const user32 = k.load('user32.dll')
    const gdi32 = k.load('gdi32.dll')
    api = {
      sendInput: user32.stdcall('SendInput', 'uint32', ['uint32', k.pointer(INPUT), 'int32']),
      setCursorPos: user32.stdcall('SetCursorPos', 'bool', ['int32', 'int32']),
      getCursorPos: user32.stdcall('GetCursorPos', 'bool', [k.inout(k.pointer(POINT))]),
      findWindowW: user32.stdcall('FindWindowW', 'intptr_t', ['str16', 'str16']),
      getWindowTextW: user32.stdcall('GetWindowTextW', 'int32', ['intptr_t', 'void *', 'int32']),
      getWindowTextLengthW: user32.stdcall('GetWindowTextLengthW', 'int32', ['intptr_t']),
      getClientRect: user32.stdcall('GetClientRect', 'bool', ['intptr_t', k.inout(k.pointer(RECT))]),
      clientToScreen: user32.stdcall('ClientToScreen', 'bool', ['intptr_t', k.inout(k.pointer(POINT))]),
      windowFromPoint: user32.stdcall('WindowFromPoint', 'intptr_t', [POINT]),
      isWindow: user32.stdcall('IsWindow', 'bool', ['intptr_t']),
      getForegroundWindow: user32.stdcall('GetForegroundWindow', 'intptr_t', []),
      setForegroundWindow: user32.stdcall('SetForegroundWindow', 'bool', ['intptr_t']),
      postMessageW: user32.stdcall('PostMessageW', 'bool', ['intptr_t', 'uint32', 'intptr_t', 'intptr_t']),
      getDC: user32.stdcall('GetDC', 'intptr_t', ['intptr_t']),
      releaseDC: user32.stdcall('ReleaseDC', 'int32', ['intptr_t', 'intptr_t']),
      getWindowDC: user32.stdcall('GetWindowDC', 'intptr_t', ['intptr_t']),
      printWindow: user32.stdcall('PrintWindow', 'bool', ['intptr_t', 'intptr_t', 'uint32']),
      createCompatibleDC: gdi32.stdcall('CreateCompatibleDC', 'intptr_t', ['intptr_t']),
      createCompatibleBitmap: gdi32.stdcall('CreateCompatibleBitmap', 'intptr_t', ['intptr_t', 'int32', 'int32']),
      selectObject: gdi32.stdcall('SelectObject', 'intptr_t', ['intptr_t', 'intptr_t']),
      deleteDC: gdi32.stdcall('DeleteDC', 'bool', ['intptr_t']),
      deleteObject: gdi32.stdcall('DeleteObject', 'bool', ['intptr_t']),
      bitBlt: gdi32.stdcall('BitBlt', 'bool', [
        'intptr_t', 'int32', 'int32', 'int32', 'int32',
        'intptr_t', 'int32', 'int32', 'uint32'
      ]),
      getPixel: gdi32.stdcall('GetPixel', 'uint32', ['intptr_t', 'int32', 'int32']),
      getDIBits: gdi32.stdcall('GetDIBits', 'int32', [
        'intptr_t', 'intptr_t', 'uint32', 'uint32', 'uint8 *',
        k.inout(k.pointer(BITMAPINFOHEADER)), 'uint32'
      ]),
      getKeyState: user32.stdcall('GetKeyState', 'int16', ['int32']),
      isIconic: user32.stdcall('IsIconic', 'bool', ['intptr_t']),
      isZoomed: user32.stdcall('IsZoomed', 'bool', ['intptr_t']),
      getWindowLongW: user32.stdcall('GetWindowLongW', 'int32', ['intptr_t', 'int32']),
      isHungAppWindow: user32.stdcall('IsHungAppWindow', 'bool', ['intptr_t']),
      enableWindow: user32.stdcall('EnableWindow', 'bool', ['intptr_t', 'bool']),
      showWindow: user32.stdcall('ShowWindow', 'bool', ['intptr_t', 'int32']),
      setWindowPos: user32.stdcall('SetWindowPos', 'bool', [
        'intptr_t', 'intptr_t', 'int32', 'int32', 'int32', 'int32', 'uint32'
      ]),
      getWindowRect: user32.stdcall('GetWindowRect', 'bool', ['intptr_t', k.inout(k.pointer(RECT))]),
      setWindowTextW: user32.stdcall('SetWindowTextW', 'bool', ['intptr_t', 'str16']),
      setLayeredWindowAttributes: user32.stdcall('SetLayeredWindowAttributes', 'bool', ['intptr_t', 'uint32', 'uint8', 'uint32']),
      setWindowLongW: user32.stdcall('SetWindowLongW', 'int32', ['intptr_t', 'int32', 'int32']),
      messageBeep: user32.stdcall('MessageBeep', 'bool', ['uint32'])
    }
    // Mirror input.ts assertInputLayout (deferred to first init).
    const size = k.sizeof(INPUT)
    if (size !== 28 && size !== 40) {
      throw new Error(`INPUT size is ${size}, expected 28 (x86) or 40 (x64). Wrong platform target?`)
    }
  } else {
    api = {}
    for (const n of FUNC_NAMES) {
      api[n] = (() => {
        throw new Error(`${n}: Windows-only (koffi Win32). Current platform: ${process.platform}`)
      })
    }
  }

  lib = {
    koffi: k, POINT, MOUSEINPUT, KEYBDINPUT, HARDWAREINPUT, INPUTUNION, INPUT,
    RECT, BITMAPINFOHEADER, ...api
  }
  return lib
}

// ── Bind session (port of bindSession.ts) ──

function createBindSession() {
  return {
    hwnd: 0, displayMode: '', mouseMode: '', keypadMode: '',
    mode: 0, isBound: false, showErrorMsg: false, virtualX: 0, virtualY: 0
  }
}

function clearBindSession(s) {
  s.hwnd = 0; s.displayMode = ''; s.mouseMode = ''; s.keypadMode = ''
  s.mode = 0; s.isBound = false; s.showErrorMsg = false; s.virtualX = 0; s.virtualY = 0
}

function useWindowsMouse(s) { return s.isBound && s.mouseMode === 'windows' }
function useWindowsKeypad(s) { return s.isBound && s.keypadMode === 'windows' }
function makeLParam(x, y) { return ((y << 16) | (x & 0xFFFF)) >>> 0 }

const _session = createBindSession()

// ── Mouse/keyboard INPUT builders (port of backend.ts) ──

function mi(flags, dx = 0, dy = 0, data = 0) {
  return {
    type: INPUT_MOUSE,
    U: { mi: { dx, dy, mouseData: data, dwFlags: flags, time: 0, dwExtraInfo: 0 } }
  }
}

function ki(vk, flags = 0) {
  return {
    type: INPUT_KEYBOARD,
    U: { ki: { wVk: vk, wScan: 0, dwFlags: flags, time: 0, dwExtraInfo: 0 } }
  }
}

function kiUnicode(ch, flags) {
  return {
    type: INPUT_KEYBOARD,
    U: { ki: { wVk: 0, wScan: ch, dwFlags: flags, time: 0, dwExtraInfo: 0 } }
  }
}

function sendOne(input) {
  return lib.sendInput(1, [input], lib.koffi.sizeof(lib.INPUT)) === 1 ? 1 : 0
}

function sendTwo(a, b) {
  return lib.sendInput(2, [a, b], lib.koffi.sizeof(lib.INPUT)) === 2 ? 1 : 0
}

function checkWindowHwnd() {
  return lib.isWindow(_session.hwnd) ? _session.hwnd : 0
}

function toScreen(x, y) {
  if (_session.isBound && _session.displayMode === 'gdi') {
    const h = _session.hwnd
    if (h !== 0 && lib.isWindow(h)) {
      const pt = { x, y }
      if (lib.clientToScreen(h, pt)) return { sx: pt.x, sy: pt.y }
    }
  }
  return { sx: x, sy: y }
}

function delay(ms) { return new Promise((resolve) => setTimeout(resolve, ms)) }

// ── Win32 automation surface (port of backend.ts) ──

function bindWindow(hwnd, display, mouse, keypad, mode) {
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

  if ((mode === 0 || mode === 1 || mode === 101) &&
      mouse === 'normal' && keypad === 'normal') {
    lib.setForegroundWindow(hwnd)
  }
  return 1
}

function unBindWindow() {
  clearBindSession(_session)
  return 1
}

function isBind(hwnd) {
  if (hwnd === 0) return 0
  return (_session.isBound && _session.hwnd === hwnd) ? 1 : 0
}

function moveTo(x, y) {
  if (useWindowsMouse(_session)) {
    const h = checkWindowHwnd()
    if (h === 0) return 0
    _session.virtualX = x
    _session.virtualY = y
    return lib.postMessageW(h, WM_MOUSEMOVE, 0, makeLParam(x, y)) ? 1 : 0
  }
  const { sx, sy } = toScreen(x, y)
  return lib.setCursorPos(sx, sy) ? 1 : 0
}

function moveR(rx, ry) {
  if (useWindowsMouse(_session)) {
    const h = checkWindowHwnd()
    if (h === 0) return 0
    _session.virtualX += rx
    _session.virtualY += ry
    return lib.postMessageW(h, WM_MOUSEMOVE, 0, makeLParam(_session.virtualX, _session.virtualY)) ? 1 : 0
  }
  const pt = { x: 0, y: 0 }
  if (!lib.getCursorPos(pt)) return 0
  return lib.setCursorPos(pt.x + rx, pt.y + ry) ? 1 : 0
}

function leftClick() {
  if (useWindowsMouse(_session)) {
    const h = checkWindowHwnd()
    if (h === 0) return 0
    lib.postMessageW(h, WM_LBUTTONDOWN, MK_LBUTTON, 0)
    return lib.postMessageW(h, WM_LBUTTONUP, 0, 0) ? 1 : 0
  }
  const bound = checkWindowHwnd()
  if (bound) lib.setForegroundWindow(bound)
  return sendTwo(mi(MOUSEEVENTF_LEFTDOWN), mi(MOUSEEVENTF_LEFTUP))
}

function leftDown() {
  if (useWindowsMouse(_session)) {
    const h = checkWindowHwnd()
    if (h === 0) return 0
    return lib.postMessageW(h, WM_LBUTTONDOWN, MK_LBUTTON, 0) ? 1 : 0
  }
  return sendOne(mi(MOUSEEVENTF_LEFTDOWN))
}

function leftUp() {
  if (useWindowsMouse(_session)) {
    const h = checkWindowHwnd()
    if (h === 0) return 0
    return lib.postMessageW(h, WM_LBUTTONUP, 0, 0) ? 1 : 0
  }
  return sendOne(mi(MOUSEEVENTF_LEFTUP))
}

function rightClick() {
  if (useWindowsMouse(_session)) {
    const h = checkWindowHwnd()
    if (h === 0) return 0
    lib.postMessageW(h, WM_RBUTTONDOWN, MK_RBUTTON, 0)
    return lib.postMessageW(h, WM_RBUTTONUP, 0, 0) ? 1 : 0
  }
  return sendTwo(mi(MOUSEEVENTF_RIGHTDOWN), mi(MOUSEEVENTF_RIGHTUP))
}

function rightDown() {
  if (useWindowsMouse(_session)) {
    const h = checkWindowHwnd()
    if (h === 0) return 0
    return lib.postMessageW(h, WM_RBUTTONDOWN, MK_RBUTTON, 0) ? 1 : 0
  }
  return sendOne(mi(MOUSEEVENTF_RIGHTDOWN))
}

function rightUp() {
  if (useWindowsMouse(_session)) {
    const h = checkWindowHwnd()
    if (h === 0) return 0
    return lib.postMessageW(h, WM_RBUTTONUP, 0, 0) ? 1 : 0
  }
  return sendOne(mi(MOUSEEVENTF_RIGHTUP))
}

function middleClick() {
  if (useWindowsMouse(_session)) {
    const h = checkWindowHwnd()
    if (h === 0) return 0
    lib.postMessageW(h, WM_MBUTTONDOWN, MK_MBUTTON, 0)
    return lib.postMessageW(h, WM_MBUTTONUP, 0, 0) ? 1 : 0
  }
  return sendTwo(mi(MOUSEEVENTF_MIDDLEDOWN), mi(MOUSEEVENTF_MIDDLEUP))
}

async function doubleClick() {
  if (useWindowsMouse(_session)) {
    const h = checkWindowHwnd()
    if (h === 0) return 0
    lib.postMessageW(h, WM_LBUTTONDOWN, MK_LBUTTON, 0)
    lib.postMessageW(h, WM_LBUTTONUP, 0, 0)
    await delay(120)
    lib.postMessageW(h, WM_LBUTTONDOWN, MK_LBUTTON, 0)
    return lib.postMessageW(h, WM_LBUTTONUP, 0, 0) ? 1 : 0
  }
  if (sendTwo(mi(MOUSEEVENTF_LEFTDOWN), mi(MOUSEEVENTF_LEFTUP)) === 0) return 0
  await delay(120)
  return sendTwo(mi(MOUSEEVENTF_LEFTDOWN), mi(MOUSEEVENTF_LEFTUP))
}

function wheelUp() {
  if (useWindowsMouse(_session)) {
    const h = checkWindowHwnd()
    if (h === 0) return 0
    const wParam = (WHEEL_DELTA << 16) >>> 0
    return lib.postMessageW(h, WM_MOUSEWHEEL, wParam, makeLParam(_session.virtualX, _session.virtualY)) ? 1 : 0
  }
  return sendOne(mi(MOUSEEVENTF_WHEEL, 0, 0, WHEEL_DELTA))
}

function wheelDown() {
  if (useWindowsMouse(_session)) {
    const h = checkWindowHwnd()
    if (h === 0) return 0
    const wParam = ((-WHEEL_DELTA) << 16) >>> 0
    return lib.postMessageW(h, WM_MOUSEWHEEL, wParam, makeLParam(_session.virtualX, _session.virtualY)) ? 1 : 0
  }
  return sendOne(mi(MOUSEEVENTF_WHEEL, 0, 0, -WHEEL_DELTA))
}

function keyPress(vk) {
  if (useWindowsKeypad(_session)) {
    const h = checkWindowHwnd()
    if (h === 0) return 0
    lib.postMessageW(h, WM_KEYDOWN, vk, 1)
    return lib.postMessageW(h, WM_KEYUP, vk, 1) ? 1 : 0
  }
  return sendTwo(ki(vk, 0), ki(vk, KEYEVENTF_KEYUP))
}

function keyDown(vk) {
  if (useWindowsKeypad(_session)) {
    const h = checkWindowHwnd()
    if (h === 0) return 0
    return lib.postMessageW(h, WM_KEYDOWN, vk, 1) ? 1 : 0
  }
  return sendOne(ki(vk, 0))
}

function keyUp(vk) {
  if (useWindowsKeypad(_session)) {
    const h = checkWindowHwnd()
    if (h === 0) return 0
    return lib.postMessageW(h, WM_KEYUP, vk, 1) ? 1 : 0
  }
  return sendOne(ki(vk, KEYEVENTF_KEYUP))
}

function getKeyState(vk) {
  return lib.getKeyState(vk) < 0
}

function sendText(text, hwnd, title) {
  let target = 0
  if (hwnd !== undefined && hwnd !== 0) {
    if (lib.isWindow(hwnd)) target = hwnd
    else return { ok: false, message: `hwnd ${hwnd} is not a valid window` }
  } else if (title !== undefined && title !== '') {
    target = winFindWindow(null, title)
    if (target === 0) return { ok: false, message: `window with title "${title}" not found` }
  }
  if (target !== 0) lib.setForegroundWindow(target)
  for (let i = 0; i < text.length; i++) {
    const ch = text.charCodeAt(i)
    sendOne(kiUnicode(ch, KEYEVENTF_UNICODE))
    sendOne(kiUnicode(ch, KEYEVENTF_UNICODE | KEYEVENTF_KEYUP))
  }
  return { ok: true }
}

// ── Window queries (port of windows.ts) ──

function winFindWindow(className, title) {
  if (!className && !title) return 0
  const h = lib.findWindowW(className ?? null, title ?? null)
  return typeof h === 'number' ? h : 0
}

function getWindowTitle(hwnd) {
  if (hwnd === 0 || !lib.isWindow(hwnd)) return ''
  const len = lib.getWindowTextLengthW(hwnd)
  if (len <= 0) return ''
  const maxChars = len + 1
  const buf = Buffer.alloc(maxChars * 2)
  const n = lib.getWindowTextW(hwnd, buf, maxChars)
  if (typeof n !== 'number' || n <= 0) return ''
  return buf.toString('utf16le', 0, n * 2)
}

function getClientRect(hwnd) {
  const zero = { ok: false, x1: 0, y1: 0, x2: 0, y2: 0 }
  if (hwnd === 0 || !lib.isWindow(hwnd)) return zero
  const rc = { left: 0, top: 0, right: 0, bottom: 0 }
  if (!lib.getClientRect(hwnd, rc)) return zero
  const tl = { x: rc.left, y: rc.top }
  const br = { x: rc.right, y: rc.bottom }
  if (!lib.clientToScreen(hwnd, tl) || !lib.clientToScreen(hwnd, br)) return zero
  return { ok: true, x1: tl.x, y1: tl.y, x2: br.x, y2: br.y }
}

function getMousePointWindow() {
  const pt = { x: 0, y: 0 }
  if (!lib.getCursorPos(pt)) return 0
  const h = lib.windowFromPoint(pt)
  return typeof h === 'number' ? h : 0
}

function getWindowState(hwnd) {
  const exists = hwnd !== 0 && lib.isWindow(hwnd)
  if (!exists) {
    return { exists: false, active: false, minimized: false, maximized: false, topmost: false, hung: false, hwnd }
  }
  const active = lib.getForegroundWindow() === hwnd
  const minimized = lib.isIconic(hwnd)
  const maximized = lib.isZoomed(hwnd)
  const topmost = (lib.getWindowLongW(hwnd, GWL_EXSTYLE) & WS_EX_TOPMOST) !== 0
  const hung = lib.isHungAppWindow(hwnd) === true
  return { exists, active, minimized, maximized, topmost, hung, hwnd }
}

function setWindowState(hwnd, state) {
  if (hwnd === 0 || !lib.isWindow(hwnd)) return 0
  let ok
  switch (state) {
    case 'close': ok = lib.postMessageW(hwnd, WM_CLOSE, 0, 0); break
    case 'topmost': ok = lib.setWindowPos(hwnd, HWND_TOPMOST, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE); break
    case 'untopmost': ok = lib.setWindowPos(hwnd, HWND_NOTOPMOST, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE); break
    case 'lock': ok = lib.enableWindow(hwnd, false); break
    case 'unlock': ok = lib.enableWindow(hwnd, true); break
    case 'hide': lib.showWindow(hwnd, SW_HIDE); ok = lib.isWindow(hwnd); break
    case 'show': lib.showWindow(hwnd, SW_SHOW); ok = lib.isWindow(hwnd); break
    case 'minimize': lib.showWindow(hwnd, SW_MINIMIZE); ok = lib.isWindow(hwnd); break
    case 'maximize': lib.showWindow(hwnd, SW_SHOWMAXIMIZED); ok = lib.isWindow(hwnd); break
    default: return 0
  }
  return ok ? 1 : 0
}

function setWindowPosFn(hwnd, x, y) {
  if (hwnd === 0 || !lib.isWindow(hwnd)) return 0
  return lib.setWindowPos(hwnd, 0, x, y, 0, 0, SWP_NOSIZE | SWP_NOZORDER) ? 1 : 0
}

function setWindowSize(hwnd, width, height) {
  if (hwnd === 0 || !lib.isWindow(hwnd)) return 0
  return lib.setWindowPos(hwnd, 0, 0, 0, width, height, SWP_NOMOVE | SWP_NOZORDER) ? 1 : 0
}

function setWindowClientSize(hwnd, width, height) {
  if (hwnd === 0 || !lib.isWindow(hwnd)) return 0
  const rc = { left: 0, top: 0, right: 0, bottom: 0 }
  if (!lib.getWindowRect(hwnd, rc)) return 0
  const outerW = rc.right - rc.left
  const outerH = rc.bottom - rc.top
  const cli = { left: 0, top: 0, right: 0, bottom: 0 }
  if (!lib.getClientRect(hwnd, cli)) return 0
  const clientW = cli.right - cli.left
  const clientH = cli.bottom - cli.top
  const deltaW = outerW - clientW
  const deltaH = outerH - clientH
  return lib.setWindowPos(hwnd, 0, 0, 0, width + deltaW, height + deltaH, SWP_NOMOVE | SWP_NOZORDER) ? 1 : 0
}

function setWindowTitle(hwnd, title) {
  if (hwnd === 0 || !lib.isWindow(hwnd)) return 0
  return lib.setWindowTextW(hwnd, title) ? 1 : 0
}

function setTransparent(hwnd, alpha) {
  if (hwnd === 0 || !lib.isWindow(hwnd)) return 0
  const exStyle = lib.getWindowLongW(hwnd, GWL_EXSTYLE)
  lib.setWindowLongW(hwnd, GWL_EXSTYLE, exStyle | WS_EX_LAYERED)
  return lib.setLayeredWindowAttributes(hwnd, 0, alpha, LWA_ALPHA) ? 1 : 0
}

// ── Capture + find (port of capture.ts + findPic.ts) ──

let _dataRoot = ''

function setDataRoot(root) { _dataRoot = resolve(root) }

function getDataRoot() {
  if (!_dataRoot) _dataRoot = process.env['FATIAO_DATA_ROOT'] || resolve('.')
  return _dataRoot
}

function resolveUnderDataRoot(userPath) {
  const root = getDataRoot()
  const abs = resolve(root, userPath)
  const norm = normalize(abs)
  const normRoot = normalize(root)
  if (!norm.startsWith(normRoot + '\\') && norm !== normRoot) {
    throw new Error(`Path escapes dataRoot: ${userPath}`)
  }
  return norm
}

function writeBmp(img) {
  const { width, height, data } = img
  const rowSize = Math.floor((width * 3 + 3) / 4) * 4
  const pixelDataSize = rowSize * height
  const fileSize = 14 + 40 + pixelDataSize
  const buf = Buffer.alloc(fileSize)
  buf.write('BM', 0, 'ascii')
  buf.writeUInt32LE(fileSize, 2)
  buf.writeUInt32LE(0, 6)
  buf.writeUInt32LE(54, 10)
  buf.writeUInt32LE(40, 14)
  buf.writeInt32LE(width, 18)
  buf.writeInt32LE(-height, 22)
  buf.writeUInt16LE(1, 26)
  buf.writeUInt16LE(24, 28)
  buf.writeUInt32LE(0, 30)
  buf.writeUInt32LE(pixelDataSize, 34)
  buf.writeInt32LE(0, 38)
  buf.writeInt32LE(0, 42)
  buf.writeUInt32LE(0, 46)
  buf.writeUInt32LE(0, 50)
  for (let y = 0; y < height; y++) {
    const srcOff = y * width * 3
    const dstOff = 54 + y * rowSize
    data.copy(buf, dstOff, srcOff, srcOff + width * 3)
  }
  return buf
}

// ponytail: only 24bpp uncompressed BMP. Add PNG/JPEG via sharp when needed.
function readBmp(buf) {
  if (buf.length < 54 || buf.toString('ascii', 0, 2) !== 'BM') return null
  const pixelOffset = buf.readUInt32LE(10)
  const dibSize = buf.readUInt32LE(14)
  if (dibSize < 40) return null
  const width = buf.readInt32LE(18)
  let height = buf.readInt32LE(22)
  const topDown = height < 0
  if (topDown) height = -height
  const bpp = buf.readUInt16LE(28)
  const compression = buf.readUInt32LE(30)
  if (bpp !== 24 || compression !== 0) return null
  const rowSize = Math.floor((width * 3 + 3) / 4) * 4
  const data = Buffer.alloc(width * height * 3)
  for (let y = 0; y < height; y++) {
    const srcY = topDown ? y : height - 1 - y
    const srcOff = pixelOffset + srcY * rowSize
    const dstOff = y * width * 3
    buf.copy(data, dstOff, srcOff, srcOff + width * 3)
  }
  return { width, height, data }
}

function makeBiHeader(w, h) {
  return {
    biSize: 40, biWidth: w, biHeight: -h, biPlanes: 1, biBitCount: 24,
    biCompression: 0, biSizeImage: 0, biXPelsPerMeter: 0, biYPelsPerMeter: 0,
    biClrUsed: 0, biClrImportant: 0
  }
}

function extractPixels(hdcMem, hBmp, w, h) {
  const rowSize = Math.floor((w * 3 + 3) / 4) * 4
  const bufSize = rowSize * h
  const buf = Buffer.alloc(bufSize)
  const bi = makeBiHeader(w, h)
  let lines = lib.getDIBits(hdcMem, hBmp, 0, h, buf, bi, DIB_RGB_COLORS)
  let topDown = true
  if (lines === 0 || lines !== h) {
    bi.biHeight = h
    lines = lib.getDIBits(hdcMem, hBmp, 0, h, buf, bi, DIB_RGB_COLORS)
    topDown = false
    if (lines === 0 || lines !== h) return null
  }
  const packed = Buffer.alloc(w * h * 3)
  for (let y = 0; y < h; y++) {
    const srcY = topDown ? y : h - 1 - y
    buf.copy(packed, y * w * 3, srcY * rowSize, srcY * rowSize + w * 3)
  }
  return packed
}

function isAllBlack(data, w, h) {
  const stride = w * 3
  const xs = [0, w - 1, 0, w - 1, Math.floor(w / 2), Math.floor(w / 4), Math.floor(3 * w / 4)]
  const ys = [0, 0, h - 1, h - 1, Math.floor(h / 2), Math.floor(h / 4), Math.floor(3 * h / 4)]
  for (let i = 0; i < xs.length; i++) {
    const px = xs[i], py = ys[i]
    if (px < 0 || px >= w || py < 0 || py >= h) continue
    const off = py * stride + px * 3
    if (data[off] !== 0 || data[off + 1] !== 0 || data[off + 2] !== 0) return false
  }
  return true
}

function captureScreenRoi(x1, y1, x2, y2) {
  const w = x2 - x1
  const h = y2 - y1
  if (w <= 0 || h <= 0) return null
  const hdcScreen = lib.getDC(0)
  if (hdcScreen === 0) return null
  const hdcMem = lib.createCompatibleDC(hdcScreen)
  if (hdcMem === 0) { lib.releaseDC(0, hdcScreen); return null }
  const hBmp = lib.createCompatibleBitmap(hdcScreen, w, h)
  if (hBmp === 0) { lib.deleteDC(hdcMem); lib.releaseDC(0, hdcScreen); return null }
  const hOld = lib.selectObject(hdcMem, hBmp)
  const ok = lib.bitBlt(hdcMem, 0, 0, w, h, hdcScreen, x1, y1, SRCCOPY)
  lib.selectObject(hdcMem, hOld)
  let data = null
  if (ok) data = extractPixels(hdcMem, hBmp, w, h)
  lib.deleteObject(hBmp)
  lib.deleteDC(hdcMem)
  lib.releaseDC(0, hdcScreen)
  return data ? { width: w, height: h, data } : null
}

function captureWindowGdiFallback(hwnd, w, h) {
  const hdcWin = lib.getWindowDC(hwnd)
  if (hdcWin === 0) return null
  const hdcMem = lib.createCompatibleDC(hdcWin)
  if (hdcMem === 0) { lib.releaseDC(hwnd, hdcWin); return null }
  const hBmp = lib.createCompatibleBitmap(hdcWin, w, h)
  if (hBmp === 0) { lib.deleteDC(hdcMem); lib.releaseDC(hwnd, hdcWin); return null }
  const hOld = lib.selectObject(hdcMem, hBmp)
  lib.bitBlt(hdcMem, 0, 0, w, h, hdcWin, 0, 0, SRCCOPY)
  lib.selectObject(hdcMem, hOld)
  const data = extractPixels(hdcMem, hBmp, w, h)
  lib.deleteObject(hBmp)
  lib.deleteDC(hdcMem)
  lib.releaseDC(hwnd, hdcWin)
  return data ? { width: w, height: h, data } : null
}

function captureWindowFull(hwnd, w, h) {
  const hdcScreen = lib.getDC(0)
  if (hdcScreen === 0) return null
  const hdcMem = lib.createCompatibleDC(hdcScreen)
  if (hdcMem === 0) { lib.releaseDC(0, hdcScreen); return null }
  const hBmp = lib.createCompatibleBitmap(hdcScreen, w, h)
  if (hBmp === 0) { lib.deleteDC(hdcMem); lib.releaseDC(0, hdcScreen); return null }
  const hOld = lib.selectObject(hdcMem, hBmp)
  let pwOk = lib.printWindow(hwnd, hdcMem, PW_RENDERFULLCONTENT)
  if (!pwOk) lib.printWindow(hwnd, hdcMem, 0)
  lib.selectObject(hdcMem, hOld)
  const data = extractPixels(hdcMem, hBmp, w, h)
  lib.deleteObject(hBmp)
  lib.deleteDC(hdcMem)
  lib.releaseDC(0, hdcScreen)
  if (data && isAllBlack(data, w, h)) return captureWindowGdiFallback(hwnd, w, h)
  return data ? { width: w, height: h, data } : null
}

function captureWindowClient(hwnd, x1, y1, x2, y2) {
  if (hwnd === 0 || !lib.isWindow(hwnd)) return null
  const rc = { left: 0, top: 0, right: 0, bottom: 0 }
  if (!lib.getClientRect(hwnd, rc)) return null
  const fullW = rc.right - rc.left
  const fullH = rc.bottom - rc.top
  if (fullW <= 0 || fullH <= 0) return null
  const full = captureWindowFull(hwnd, fullW, fullH)
  if (!full) return null
  const cropW = x2 - x1
  const cropH = y2 - y1
  if (cropW <= 0 || cropH <= 0) return full
  let cx = x1, cy = y1, cw = cropW, ch = cropH
  if (cx < 0) { cw += cx; cx = 0 }
  if (cy < 0) { ch += cy; cy = 0 }
  if (cx + cw > fullW) cw = fullW - cx
  if (cy + ch > fullH) ch = fullH - cy
  if (cw <= 0 || ch <= 0) return null
  const srcStride = fullW * 3
  const dstStride = cw * 3
  const cropped = Buffer.alloc(cw * ch * 3)
  for (let row = 0; row < ch; row++) {
    const srcOff = (cy + row) * srcStride + cx * 3
    full.data.copy(cropped, row * dstStride, srcOff, srcOff + dstStride)
  }
  return { width: cw, height: ch, data: cropped }
}

function captureRoi(x1, y1, x2, y2, opts) {
  const hwnd = opts?.hwnd ?? 0
  const display = (opts?.displayMode ?? '').toLowerCase()
  if (hwnd !== 0 && lib.isWindow(hwnd)) {
    if (display === 'gdi') return captureWindowClient(hwnd, x1, y1, x2, y2)
    const tl = { x: x1, y: y1 }
    const br = { x: x2, y: y2 }
    if (lib.clientToScreen(hwnd, tl) && lib.clientToScreen(hwnd, br)) {
      return captureScreenRoi(tl.x, tl.y, br.x, br.y)
    }
  }
  return captureScreenRoi(x1, y1, x2, y2)
}

function captureToFile(x1, y1, x2, y2, file, opts) {
  if (!file) return 0
  const img = captureRoi(x1, y1, x2, y2, opts)
  if (!img) return 0
  try {
    const abs = resolveUnderDataRoot(file)
    const dir = abs.substring(0, abs.lastIndexOf('\\'))
    if (dir && !existsSync(dir)) mkdirSync(dir, { recursive: true })
    writeFileSync(abs, writeBmp(img))
    return 1
  } catch (err) {
    console.warn('captureToFile', err instanceof Error ? err.message : err)
    return 0
  }
}

function getPixelColor(x, y) {
  const hdc = lib.getDC(0)
  if (hdc === 0) return '000000'
  try {
    const pixel = lib.getPixel(hdc, x, y)
    const r = pixel & 0xFF
    const g = (pixel >> 8) & 0xFF
    const b = (pixel >> 16) & 0xFF
    return (
      r.toString(16).toUpperCase().padStart(2, '0') +
      g.toString(16).toUpperCase().padStart(2, '0') +
      b.toString(16).toUpperCase().padStart(2, '0')
    )
  } finally {
    lib.releaseDC(0, hdc)
  }
}

// ── findPic / findColor / cmpColor ──

function parseColors(colorStr) {
  if (!colorStr) return null
  const parts = colorStr.split('|')
  const colors = []
  for (const part of parts) {
    let hex = part.trim()
    if (hex.startsWith('#')) hex = hex.substring(1)
    if (hex.length !== 6) return null
    try {
      colors.push({
        r: parseInt(hex.substring(0, 2), 16),
        g: parseInt(hex.substring(2, 4), 16),
        b: parseInt(hex.substring(4, 6), 16)
      })
    } catch {
      return null
    }
  }
  return colors.length > 0 ? colors : null
}

function colorMatches(pixel, target, sim) {
  if (sim < 0) sim = 0
  if (sim > 1) sim = 1
  const tol = Math.floor((1 - sim) * 255)
  return (
    Math.abs(pixel.r - target.r) <= tol &&
    Math.abs(pixel.g - target.g) <= tol &&
    Math.abs(pixel.b - target.b) <= tol
  )
}

function parseDeltaColor(deltaColor) {
  let dR = 0, dG = 0, dB = 0
  if (!deltaColor) return { dR, dG, dB }
  let hex = deltaColor.trim()
  if (hex.startsWith('#')) hex = hex.substring(1)
  if (hex.length >= 6) {
    try {
      dR = parseInt(hex.substring(0, 2), 16)
      dG = parseInt(hex.substring(2, 4), 16)
      dB = parseInt(hex.substring(4, 6), 16)
    } catch { /* keep zeros */ }
  }
  return { dR, dG, dB }
}

function loadTemplate(path) {
  if (existsSync(path)) return readBmp(readFileSync(path))
  try {
    const resolved = resolveUnderDataRoot(path)
    if (existsSync(resolved)) return readBmp(readFileSync(resolved))
  } catch { /* path jail reject */ }
  return null
}

function findPic(roi, roiX1, roiY1, picName, deltaColor, sim) {
  if (!picName || !roi) return { ret: -1, x: 0, y: 0 }
  if (sim < 0) sim = 0
  if (sim > 1) sim = 1
  const { dR, dG, dB } = parseDeltaColor(deltaColor)
  const simTol = Math.floor((1 - sim) * 255)
  const roiW = roi.width
  const roiH = roi.height
  const roiBuf = roi.data
  const paths = picName.split('|')
  for (const path of paths) {
    const p = path.trim()
    if (!p) continue
    const tmpl = loadTemplate(p)
    if (!tmpl) continue
    const tmplW = tmpl.width
    const tmplH = tmpl.height
    if (tmplW > roiW || tmplH > roiH) continue
    const tmplBuf = tmpl.data
    const totalPixels = tmplW * tmplH
    const maxOY = roiH - tmplH
    const maxOX = roiW - tmplW
    for (let oy = 0; oy <= maxOY; oy++) {
      for (let ox = 0; ox <= maxOX; ox++) {
        let matchCount = 0
        for (let ty = 0; ty < tmplH; ty++) {
          const roiRowOff = (oy + ty) * roiW * 3 + ox * 3
          const tmplRowOff = ty * tmplW * 3
          for (let tx = 0; tx < tmplW; tx++) {
            const roiOff = roiRowOff + tx * 3
            const tmplOff = tmplRowOff + tx * 3
            const rd = Math.abs(roiBuf[roiOff + 2] - tmplBuf[tmplOff + 2])
            const gd = Math.abs(roiBuf[roiOff + 1] - tmplBuf[tmplOff + 1])
            const bd = Math.abs(roiBuf[roiOff] - tmplBuf[tmplOff])
            if ((rd <= dR || rd <= simTol) &&
                (gd <= dG || gd <= simTol) &&
                (bd <= dB || bd <= simTol)) {
              matchCount++
            }
          }
        }
        const ratio = matchCount / totalPixels
        if (ratio >= sim) return { ret: 0, x: roiX1 + ox, y: roiY1 + oy }
      }
    }
  }
  return { ret: -1, x: 0, y: 0 }
}

function findColor(roi, roiX1, roiY1, colorStr, sim) {
  if (!roi) return { ret: -1, x: 0, y: 0 }
  const targets = parseColors(colorStr)
  if (!targets || targets.length === 0) return { ret: -1, x: 0, y: 0 }
  if (sim < 0) sim = 0
  if (sim > 1) sim = 1
  const tol = Math.floor((1 - sim) * 255)
  const w = roi.width
  const h = roi.height
  const buf = roi.data
  const stride = w * 3
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const off = y * stride + x * 3
      const b = buf[off]
      const g = buf[off + 1]
      const r = buf[off + 2]
      for (const t of targets) {
        if (Math.abs(r - t.r) <= tol && Math.abs(g - t.g) <= tol && Math.abs(b - t.b) <= tol) {
          return { ret: 0, x: roiX1 + x, y: roiY1 + y }
        }
      }
    }
  }
  return { ret: -1, x: 0, y: 0 }
}

function cmpColor(roi, x, y, colorStr, sim) {
  if (!roi || x < 0 || y < 0 || x >= roi.width || y >= roi.height) return 0
  const targets = parseColors(colorStr)
  if (!targets || targets.length === 0) return 0
  if (sim < 0) sim = 0
  if (sim > 1) sim = 1
  const stride = roi.width * 3
  const off = y * stride + x * 3
  const pixel = { b: roi.data[off], g: roi.data[off + 1], r: roi.data[off + 2] }
  for (const t of targets) {
    if (colorMatches(pixel, t, sim)) return 1
  }
  return 0
}

function findPicOp(x1, y1, x2, y2, picName, deltaColor, sim) {
  const roi = captureRoi(x1, y1, x2, y2, { hwnd: _session.hwnd, displayMode: _session.displayMode })
  if (!roi) return { ret: -1, x: 0, y: 0 }
  return findPic(roi, x1, y1, picName, deltaColor, sim)
}

function findColorOp(x1, y1, x2, y2, colorStr, sim) {
  const roi = captureRoi(x1, y1, x2, y2, { hwnd: _session.hwnd, displayMode: _session.displayMode })
  if (!roi) return { ret: -1, x: 0, y: 0 }
  return findColor(roi, x1, y1, colorStr, sim)
}

function cmpColorOp(x, y, colorStr, sim) {
  const roi = captureRoi(x, y, x + 1, y + 1, { hwnd: _session.hwnd, displayMode: _session.displayMode })
  if (!roi) return 0
  return cmpColor(roi, 0, 0, colorStr, sim)
}

// ── Sound (port of adapters.ts system.beep / system.playSound) ──

let cachedWinmm = null

function findSoundFile(name) {
  // Trust-boundary guard: `name` is tool input joined into paths. Allow only a
  // plain basename, and re-verify the resolved path stays inside the sounds dir.
  if (!/^[a-z0-9_-]+\.wav$/.test(name)) return null
  const candidates = []
  try {
    let app = null
    try { app = hostRequire('electron')?.app } catch { /* no electron */ }
    if (app?.isPackaged && typeof process.resourcesPath === 'string') {
      candidates.push(join(process.resourcesPath, 'sounds', name))
    }
    if (typeof app?.getAppPath === 'function') {
      const appPath = app.getAppPath()
      candidates.push(join(appPath, 'resources', 'sounds', name))
      candidates.push(join(appPath, '..', 'resources', 'sounds', name))
      candidates.push(join(appPath, '..', '..', 'resources', 'sounds', name))
    }
  } catch { /* electron app not available */ }
  const cwd = process.cwd()
  candidates.push(join(cwd, 'resources', 'sounds', name))
  candidates.push(join(cwd, 'apps', 'desktop', 'resources', 'sounds', name))
  for (const p of candidates) {
    try {
      const full = resolve(p)
      if (!full.startsWith(resolve(dirname(p)) + sep)) continue
      if (existsSync(full)) return full
    } catch { /* ignore */ }
  }
  return null
}

function winPlaySound(path) {
  if (!isWin) return false
  try {
    cachedWinmm ??= lib.koffi.load('winmm.dll')
    const fn = cachedWinmm.stdcall('PlaySoundW', 'bool', ['str16', 'void *', 'uint32'])
    return fn(path, null, SND_FILENAME | SND_ASYNC)
  } catch { return false }
}

// ── Observation helpers (mirror adapters.ts) ──

function numResult(n) {
  return n === 1 ? { ok: true } : { ok: false, message: 'operation failed' }
}

function findResult(r) {
  if (r.ret === 0) return { ok: true, value: { ret: r.ret, x: r.x, y: r.y } }
  return { ok: false, message: 'not found', fatiaoCode: 'FIND_FAIL' }
}

function sleep(ms) { return new Promise((resolve) => setTimeout(resolve, ms)) }

// ── Tool handlers ──

async function hMoveTo(a) { await ensureLib(); return numResult(moveTo(a.x, a.y)) }
async function hMoveR(a) { await ensureLib(); return numResult(moveR(a.rx, a.ry)) }
async function hLeftClick() { await ensureLib(); return numResult(leftClick()) }
async function hRightClick() { await ensureLib(); return numResult(rightClick()) }
async function hMiddleClick() { await ensureLib(); return numResult(middleClick()) }
async function hLeftDown() { await ensureLib(); return numResult(leftDown()) }
async function hLeftUp() { await ensureLib(); return numResult(leftUp()) }
async function hRightDown() { await ensureLib(); return numResult(rightDown()) }
async function hRightUp() { await ensureLib(); return numResult(rightUp()) }
async function hWheelUp() { await ensureLib(); return numResult(wheelUp()) }
async function hWheelDown() { await ensureLib(); return numResult(wheelDown()) }
async function hDoubleClick() { await ensureLib(); return numResult(await doubleClick()) }
async function hKeyPress(a) { await ensureLib(); return numResult(keyPress(a.vk)) }
async function hKeyDown(a) { await ensureLib(); return numResult(keyDown(a.vk)) }
async function hKeyUp(a) { await ensureLib(); return numResult(keyUp(a.vk)) }
async function hKeyGetState(a) { await ensureLib(); return { ok: true, value: getKeyState(a.vk) } }
async function hKeySendText(a) { await ensureLib(); return sendText(a.text, a.hwnd, a.title) }
async function hVisionCapture(a) { await ensureLib(); return numResult(captureToFile(a.x1, a.y1, a.x2, a.y2, a.file, { hwnd: _session.hwnd, displayMode: _session.displayMode })) }
async function hVisionGetColor(a) { await ensureLib(); return { ok: true, value: getPixelColor(a.x, a.y) } }
async function hVisionFindPic(a) { await ensureLib(); return findResult(findPicOp(a.x1, a.y1, a.x2, a.y2, a.picName, a.deltaColor ?? '', a.sim ?? 0.9)) }
async function hVisionFindColor(a) { await ensureLib(); return findResult(findColorOp(a.x1, a.y1, a.x2, a.y2, a.color, a.sim ?? 0.9)) }
async function hVisionCmpColor(a) { await ensureLib(); return { ok: true, value: cmpColorOp(a.x, a.y, a.color, a.sim ?? 0.9) === 1 } }
async function hWindowFind(a) { await ensureLib(); return { ok: true, value: winFindWindow(a.className ?? null, a.title ?? null) } }
async function hWindowBind(a) {
  await ensureLib()
  const mode = a.public ? 1 : 0
  return numResult(bindWindow(a.hwnd, a.display ?? 'normal', a.mouse ?? 'normal', a.keypad ?? 'normal', mode))
}
async function hWindowUnbind() { await ensureLib(); return numResult(unBindWindow()) }
async function hWindowIsBind(a) { await ensureLib(); return { ok: true, value: isBind(a.hwnd) === 1 } }
async function hWindowGetTitle(a) { await ensureLib(); return { ok: true, value: getWindowTitle(a.hwnd) } }
async function hWindowGetClientRect(a) {
  await ensureLib()
  const rect = getClientRect(a.hwnd)
  if (!rect.ok) return { ok: false, message: '获取窗口客户区失败' }
  return { ok: true, value: { x1: rect.x1, y1: rect.y1, x2: rect.x2, y2: rect.y2 } }
}
async function hWindowGetMousePointWindow() { await ensureLib(); return { ok: true, value: getMousePointWindow() } }
async function hWindowGetState(a) { await ensureLib(); return { ok: true, value: getWindowState(a.hwnd) } }
async function hWindowSetState(a) { await ensureLib(); return numResult(setWindowState(a.hwnd, a.state)) }
async function hWindowSetPos(a) { await ensureLib(); return numResult(setWindowPosFn(a.hwnd, a.x, a.y)) }
async function hWindowSetSize(a) { await ensureLib(); return numResult(setWindowSize(a.hwnd, a.width, a.height)) }
async function hWindowSetClientSize(a) { await ensureLib(); return numResult(setWindowClientSize(a.hwnd, a.width, a.height)) }
async function hWindowSetTitle(a) { await ensureLib(); return numResult(setWindowTitle(a.hwnd, a.title)) }
async function hWindowSetTransparent(a) { await ensureLib(); return numResult(setTransparent(a.hwnd, a.alpha)) }
async function hWindowClickClient(a) {
  await ensureLib()
  let h = a.hwnd
  if (h == null || !lib.isWindow(h)) {
    if (a.title) h = winFindWindow(null, a.title)
  }
  if (!h || !lib.isWindow(h)) return { ok: false, message: 'window not found' }
  const rect = getClientRect(h)
  if (!rect.ok) return { ok: false, message: 'getClientRect failed' }
  const sx = rect.x1 + (rect.x2 - rect.x1) * a.percentX / 100
  const sy = rect.y1 + (rect.y2 - rect.y1) * a.percentY / 100
  moveTo(Math.round(sx), Math.round(sy))
  const btn = a.button ?? 'left'
  const clickR = btn === 'right' ? rightClick() : leftClick()
  return numResult(clickR)
}
async function hVisionClickPic(a) {
  await ensureLib()
  const fr = findPicOp(a.x1, a.y1, a.x2, a.y2, a.picName, a.deltaColor ?? '', a.sim ?? 0.9)
  if (fr.ret !== 0) return { ok: false, message: 'not found', fatiaoCode: 'FIND_FAIL' }
  const cx = fr.x + (a.offsetX ?? 0)
  const cy = fr.y + (a.offsetY ?? 0)
  moveTo(cx, cy)
  const btn = a.button ?? 'left'
  btn === 'right' ? rightClick() : leftClick()
  return { ok: true, value: { x: fr.x, y: fr.y } }
}
async function hSystemBeep(a) {
  await ensureLib()
  const n = a.times ?? 1
  for (let i = 0; i < n; i++) {
    lib.messageBeep(0)
    if (i < n - 1) await sleep(150)
  }
  return { ok: true }
}
async function hSystemPlaySound(a) {
  await ensureLib()
  const wav = a.name === 'done' ? findSoundFile('done.wav') : null
  for (let i = 0; i < 3; i++) {
    if (!wav || !winPlaySound(wav)) lib.messageBeep(0)
    if (i < 2) await sleep(150)
  }
  return { ok: true }
}

// ── Registration ──

export function register(bridge) {
  hostRequire = bridge.require
  const reg = bridge.registerTool
  reg('mouse.moveTo', hMoveTo)
  reg('mouse.moveR', hMoveR)
  reg('mouse.leftClick', hLeftClick)
  reg('mouse.rightClick', hRightClick)
  reg('mouse.middleClick', hMiddleClick)
  reg('mouse.leftDown', hLeftDown)
  reg('mouse.leftUp', hLeftUp)
  reg('mouse.rightDown', hRightDown)
  reg('mouse.rightUp', hRightUp)
  reg('mouse.wheelUp', hWheelUp)
  reg('mouse.wheelDown', hWheelDown)
  reg('mouse.doubleClick', hDoubleClick)
  reg('key.press', hKeyPress)
  reg('key.down', hKeyDown)
  reg('key.up', hKeyUp)
  reg('key.getState', hKeyGetState)
  reg('key.sendText', hKeySendText)
  reg('vision.capture', hVisionCapture)
  reg('vision.getColor', hVisionGetColor)
  reg('vision.findPic', hVisionFindPic)
  reg('vision.findColor', hVisionFindColor)
  reg('vision.cmpColor', hVisionCmpColor)
  reg('window.find', hWindowFind)
  reg('window.bind', hWindowBind)
  reg('window.unbind', hWindowUnbind)
  reg('window.isBind', hWindowIsBind)
  reg('window.getTitle', hWindowGetTitle)
  reg('window.getClientRect', hWindowGetClientRect)
  reg('window.getMousePointWindow', hWindowGetMousePointWindow)
  reg('window.getState', hWindowGetState)
  reg('window.setState', hWindowSetState)
  reg('window.setPos', hWindowSetPos)
  reg('window.setSize', hWindowSetSize)
  reg('window.setClientSize', hWindowSetClientSize)
  reg('window.setTitle', hWindowSetTitle)
  reg('window.setTransparent', hWindowSetTransparent)
  reg('window.clickClient', hWindowClickClient)
  reg('vision.clickPic', hVisionClickPic)
  reg('system.beep', hSystemBeep)
  reg('system.playSound', hSystemPlaySound)

  // setDataRoot: sanctioned non-tool channel (mirrors host AutomationBackend.setDataRoot).
  // Invoked from the host via invokePluginService('fatiao-windows', 'setDataRoot', { root }),
  // NOT registered as a tool. process.env.FATIAO_DATA_ROOT fallback is preserved in getDataRoot().
  bridge.registerService('setDataRoot', (args) => { setDataRoot(args?.root) })

  // S6b: backend-function-level services mirroring host backend.ts exports 1:1.
  // automationIpc resolves these pack-first (service route) so the shippable koffi
  // engine is source of truth, falling back to the host backend only when the pack
  // backend is inactive / the service is unregistered. Arg shapes match host
  // backend.ts EXACTLY (single args object; multi-arg fns destructure by host param
  // name). Reuse the ported internal functions directly — do NOT re-derive.
  //   isBind:           { hwnd }                              -> number
  //   getClientRect:    { hwnd }                              -> { ok,x1,y1,x2,y2 }
  //   findPicOp:        { x1,y1,x2,y2,picName,deltaColor,sim } -> { ret,x,y }
  //   findColorOp:      { x1,y1,x2,y2,colorStr,sim }          -> { ret,x,y }
  //   cmpColorOp:       { x,y,colorStr,sim }                  -> number
  bridge.registerService('isBind', (args) => isBind(args.hwnd))
  bridge.registerService('getClientRect', (args) => getClientRect(args.hwnd))
  bridge.registerService('findPicOp', (args) =>
    findPicOp(args.x1, args.y1, args.x2, args.y2, args.picName, args.deltaColor, args.sim))
  bridge.registerService('findColorOp', (args) =>
    findColorOp(args.x1, args.y1, args.x2, args.y2, args.colorStr, args.sim))
  bridge.registerService('cmpColorOp', (args) =>
    cmpColorOp(args.x, args.y, args.colorStr, args.sim))
}

// Optional cleanup for module unload (no explicit host cleanup; reset caches).
export function dispose() {
  lib = null
  cachedWinmm = null
}
