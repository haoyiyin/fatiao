import koffi from 'koffi'
import { INPUT, POINT } from './input'

const isWin = process.platform === 'win32'

// Structs are always safe (no DLL load)
export const RECT = koffi.struct('RECT', {
  left: 'int32',
  top: 'int32',
  right: 'int32',
  bottom: 'int32'
})

export const BITMAPINFOHEADER = koffi.struct('BITMAPINFOHEADER', {
  biSize: 'uint32',
  biWidth: 'int32',
  biHeight: 'int32',
  biPlanes: 'uint16',
  biBitCount: 'uint16',
  biCompression: 'uint32',
  biSizeImage: 'uint32',
  biXPelsPerMeter: 'int32',
  biYPelsPerMeter: 'int32',
  biClrUsed: 'uint32',
  biClrImportant: 'uint32'
})

// ── GDI constants ──
export const SRCCOPY = 0x00cc0020
export const DIB_RGB_COLORS = 0
export const PW_RENDERFULLCONTENT = 2

// koffi `stdcall()` returns a KoffiFunction (`(...args: any[]) => any`); the
// call sites pass real arguments (numbers, pointers) and consume real return
// values, so the stub/bind signatures must be a permissive callable type, not
// `(...args: never[]) => never` (which poisoned every caller with `never`).
type AnyFn = (...args: any[]) => any

function stub(name: string): AnyFn {
  return (() => {
    throw new Error(`${name}: Windows-only (koffi Win32). Current platform: ${process.platform}`)
  }) as AnyFn
}

function bind(): {
  sendInput: AnyFn
  setCursorPos: AnyFn
  getCursorPos: AnyFn
  findWindowW: AnyFn
  getWindowTextW: AnyFn
  getWindowTextLengthW: AnyFn
  getClientRect: AnyFn
  clientToScreen: AnyFn
  windowFromPoint: AnyFn
  isWindow: AnyFn
  getForegroundWindow: AnyFn
  setForegroundWindow: AnyFn
  postMessageW: AnyFn
  getDC: AnyFn
  releaseDC: AnyFn
  getWindowDC: AnyFn
  printWindow: AnyFn
  createCompatibleDC: AnyFn
  createCompatibleBitmap: AnyFn
  selectObject: AnyFn
  deleteDC: AnyFn
  deleteObject: AnyFn
  bitBlt: AnyFn
  getPixel: AnyFn
  getDIBits: AnyFn
  getKeyState: AnyFn
  isIconic: AnyFn
  isZoomed: AnyFn
  getWindowLongW: AnyFn
  isHungAppWindow: AnyFn
  enableWindow: AnyFn
  showWindow: AnyFn
  setWindowPos: AnyFn
  getWindowRect: AnyFn
  setWindowTextW: AnyFn
  setLayeredWindowAttributes: AnyFn
  setWindowLongW: AnyFn
  messageBeep: AnyFn
} {
  if (!isWin) {
    const names = [
      'sendInput',
      'setCursorPos',
      'getCursorPos',
      'findWindowW',
      'getWindowTextW',
      'getWindowTextLengthW',
      'getClientRect',
      'clientToScreen',
      'windowFromPoint',
      'isWindow',
      'getForegroundWindow',
      'setForegroundWindow',
      'postMessageW',
      'getDC',
      'releaseDC',
      'getWindowDC',
      'printWindow',
      'createCompatibleDC',
      'createCompatibleBitmap',
      'selectObject',
      'deleteDC',
      'deleteObject',
      'bitBlt',
      'getPixel',
      'getDIBits',
      'getKeyState',
      'isIconic',
      'isZoomed',
      'getWindowLongW',
      'isHungAppWindow',
      'enableWindow',
      'showWindow',
      'setWindowPos',
      'getWindowRect',
      'setWindowTextW',
      'setLayeredWindowAttributes',
      'setWindowLongW',
      'messageBeep'
    ] as const
    return Object.fromEntries(names.map((n) => [n, stub(n)])) as ReturnType<typeof bind>
  }

  const user32 = koffi.load('user32.dll')
  const gdi32 = koffi.load('gdi32.dll')

  return {
    sendInput: user32.stdcall('SendInput', 'uint32', [
      'uint32',
      koffi.pointer(INPUT),
      'int32'
    ]),
    setCursorPos: user32.stdcall('SetCursorPos', 'bool', ['int32', 'int32']),
    getCursorPos: user32.stdcall('GetCursorPos', 'bool', [
      koffi.inout(koffi.pointer(POINT))
    ]),
    findWindowW: user32.stdcall('FindWindowW', 'intptr_t', ['str16', 'str16']),
    // lpString is caller-owned UTF-16 buffer (void*); koffi.out('str16') cannot be passed as 2-arg.
    getWindowTextW: user32.stdcall('GetWindowTextW', 'int32', [
      'intptr_t',
      'void *',
      'int32'
    ]),
    getWindowTextLengthW: user32.stdcall('GetWindowTextLengthW', 'int32', ['intptr_t']),
    getClientRect: user32.stdcall('GetClientRect', 'bool', [
      'intptr_t',
      koffi.inout(koffi.pointer(RECT))
    ]),
    clientToScreen: user32.stdcall('ClientToScreen', 'bool', [
      'intptr_t',
      koffi.inout(koffi.pointer(POINT))
    ]),
    windowFromPoint: user32.stdcall('WindowFromPoint', 'intptr_t', [POINT]),
    isWindow: user32.stdcall('IsWindow', 'bool', ['intptr_t']),
    getForegroundWindow: user32.stdcall('GetForegroundWindow', 'intptr_t', []),
    setForegroundWindow: user32.stdcall('SetForegroundWindow', 'bool', ['intptr_t']),
    postMessageW: user32.stdcall('PostMessageW', 'bool', [
      'intptr_t',
      'uint32',
      'intptr_t',
      'intptr_t'
    ]),
    getDC: user32.stdcall('GetDC', 'intptr_t', ['intptr_t']),
    releaseDC: user32.stdcall('ReleaseDC', 'int32', ['intptr_t', 'intptr_t']),
    getWindowDC: user32.stdcall('GetWindowDC', 'intptr_t', ['intptr_t']),
    printWindow: user32.stdcall('PrintWindow', 'bool', ['intptr_t', 'intptr_t', 'uint32']),
    createCompatibleDC: gdi32.stdcall('CreateCompatibleDC', 'intptr_t', ['intptr_t']),
    createCompatibleBitmap: gdi32.stdcall('CreateCompatibleBitmap', 'intptr_t', [
      'intptr_t',
      'int32',
      'int32'
    ]),
    selectObject: gdi32.stdcall('SelectObject', 'intptr_t', ['intptr_t', 'intptr_t']),
    deleteDC: gdi32.stdcall('DeleteDC', 'bool', ['intptr_t']),
    deleteObject: gdi32.stdcall('DeleteObject', 'bool', ['intptr_t']),
    bitBlt: gdi32.stdcall('BitBlt', 'bool', [
      'intptr_t',
      'int32',
      'int32',
      'int32',
      'int32',
      'intptr_t',
      'int32',
      'int32',
      'uint32'
    ]),
    getPixel: gdi32.stdcall('GetPixel', 'uint32', ['intptr_t', 'int32', 'int32']),
    getDIBits: gdi32.stdcall('GetDIBits', 'int32', [
      'intptr_t',
      'intptr_t',
      'uint32',
      'uint32',
      'uint8 *',
      koffi.inout(koffi.pointer(BITMAPINFOHEADER)),
      'uint32'
    ]),
    getKeyState: user32.stdcall('GetKeyState', 'int16', ['int32']),
    isIconic: user32.stdcall('IsIconic', 'bool', ['intptr_t']),
    isZoomed: user32.stdcall('IsZoomed', 'bool', ['intptr_t']),
    getWindowLongW: user32.stdcall('GetWindowLongW', 'int32', ['intptr_t', 'int32']),
    isHungAppWindow: user32.stdcall('IsHungAppWindow', 'bool', ['intptr_t']),
    enableWindow: user32.stdcall('EnableWindow', 'bool', ['intptr_t', 'bool']),
    showWindow: user32.stdcall('ShowWindow', 'bool', ['intptr_t', 'int32']),
    setWindowPos: user32.stdcall('SetWindowPos', 'bool', [
      'intptr_t',
      'intptr_t',
      'int32',
      'int32',
      'int32',
      'int32',
      'uint32'
    ]),
    getWindowRect: user32.stdcall('GetWindowRect', 'bool', [
      'intptr_t',
      koffi.inout(koffi.pointer(RECT))
    ]),
    setWindowTextW: user32.stdcall('SetWindowTextW', 'bool', ['intptr_t', 'str16']),
    setLayeredWindowAttributes: user32.stdcall('SetLayeredWindowAttributes', 'bool', [
      'intptr_t',
      'uint32',
      'uint8',
      'uint32'
    ]),
    setWindowLongW: user32.stdcall('SetWindowLongW', 'int32', ['intptr_t', 'int32', 'int32']),
    messageBeep: user32.stdcall('MessageBeep', 'bool', ['uint32'])
  }
}

const api = bind()

export const sendInput = api.sendInput
export const setCursorPos = api.setCursorPos
export const getCursorPos = api.getCursorPos
export const findWindowW = api.findWindowW
export const getWindowTextW = api.getWindowTextW
export const getWindowTextLengthW = api.getWindowTextLengthW
export const getClientRect = api.getClientRect
export const clientToScreen = api.clientToScreen
export const windowFromPoint = api.windowFromPoint
export const isWindow = api.isWindow
export const getForegroundWindow = api.getForegroundWindow
export const setForegroundWindow = api.setForegroundWindow
export const postMessageW = api.postMessageW
export const getDC = api.getDC
export const releaseDC = api.releaseDC
export const getWindowDC = api.getWindowDC
export const printWindow = api.printWindow
export const createCompatibleDC = api.createCompatibleDC
export const createCompatibleBitmap = api.createCompatibleBitmap
export const selectObject = api.selectObject
export const deleteDC = api.deleteDC
export const deleteObject = api.deleteObject
export const bitBlt = api.bitBlt
export const getPixel = api.getPixel
export const getDIBits = api.getDIBits
export const getKeyState = api.getKeyState
export const isIconic = api.isIconic
export const isZoomed = api.isZoomed
export const getWindowLongW = api.getWindowLongW
export const isHungAppWindow = api.isHungAppWindow
export const enableWindow = api.enableWindow
export const showWindow = api.showWindow
export const setWindowPos = api.setWindowPos
export const getWindowRect = api.getWindowRect
export const setWindowTextW = api.setWindowTextW
export const setLayeredWindowAttributes = api.setLayeredWindowAttributes
export const setWindowLongW = api.setWindowLongW
export const messageBeep = api.messageBeep
