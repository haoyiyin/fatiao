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

type AnyFn = (...args: never[]) => never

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
      'getDIBits'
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
    getWindowTextW: user32.stdcall('GetWindowTextW', 'int32', [
      'intptr_t',
      koffi.out('str16'),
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
    ])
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
