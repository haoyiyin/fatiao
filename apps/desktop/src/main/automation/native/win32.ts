import koffi from 'koffi'
import { INPUT, POINT } from './input'

const user32 = koffi.load('user32.dll')
const gdi32 = koffi.load('gdi32.dll')

export const RECT = koffi.struct('RECT', {
  left: 'int32',
  top: 'int32',
  right: 'int32',
  bottom: 'int32'
})

export const sendInput = user32.stdcall('SendInput', 'uint32', [
  'uint32', // cInputs
  koffi.pointer(INPUT), // pInputs (LPINPUT)
  'int32' // cbSize
])

export const setCursorPos = user32.stdcall('SetCursorPos', 'bool', [
  'int32', // X
  'int32' // Y
])

export const getCursorPos = user32.stdcall('GetCursorPos', 'bool', [
  koffi.inout(POINT) // lpPoint (LPPOINT)
])

export const findWindowW = user32.stdcall('FindWindowW', 'intptr_t', [
  'str16', // lpClassName (LPCWSTR)
  'str16' // lpWindowName (LPCWSTR)
])

export const getWindowTextW = user32.stdcall('GetWindowTextW', 'int32', [
  'intptr_t', // hWnd
  koffi.out('str16'), // lpString (LPWSTR)
  'int32' // nMaxCount
])

export const getWindowTextLengthW = user32.stdcall('GetWindowTextLengthW', 'int32', [
  'intptr_t' // hWnd
])

export const getClientRect = user32.stdcall('GetClientRect', 'bool', [
  'intptr_t', // hWnd
  koffi.inout(RECT) // lpRect (LPRECT)
])

export const clientToScreen = user32.stdcall('ClientToScreen', 'bool', [
  'intptr_t', // hWnd
  koffi.inout(POINT) // lpPoint (LPPOINT)
])

export const windowFromPoint = user32.stdcall('WindowFromPoint', 'intptr_t', [
  POINT // Point (by value)
])

export const isWindow = user32.stdcall('IsWindow', 'bool', [
  'intptr_t' // hWnd
])

export const getForegroundWindow = user32.stdcall('GetForegroundWindow', 'intptr_t', [])

export const setForegroundWindow = user32.stdcall('SetForegroundWindow', 'bool', [
  'intptr_t' // hWnd
])

export const postMessageW = user32.stdcall('PostMessageW', 'bool', [
  'intptr_t', // hWnd
  'uint32', // Msg
  'intptr_t', // wParam
  'intptr_t' // lParam
])

// ── GDI / DC ──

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

export const getDC = user32.stdcall('GetDC', 'intptr_t', ['intptr_t'])
export const releaseDC = user32.stdcall('ReleaseDC', 'int32', ['intptr_t', 'intptr_t'])
export const getWindowDC = user32.stdcall('GetWindowDC', 'intptr_t', ['intptr_t'])
export const printWindow = user32.stdcall('PrintWindow', 'bool', [
  'intptr_t', // hWnd
  'intptr_t', // hdcBlt
  'uint32' // nFlags
])

export const createCompatibleDC = gdi32.stdcall('CreateCompatibleDC', 'intptr_t', ['intptr_t'])
export const createCompatibleBitmap = gdi32.stdcall('CreateCompatibleBitmap', 'intptr_t', [
  'intptr_t', // hdc
  'int32', // cx
  'int32' // cy
])
export const selectObject = gdi32.stdcall('SelectObject', 'intptr_t', ['intptr_t', 'intptr_t'])
export const deleteDC = gdi32.stdcall('DeleteDC', 'bool', ['intptr_t'])
export const deleteObject = gdi32.stdcall('DeleteObject', 'bool', ['intptr_t'])
export const bitBlt = gdi32.stdcall('BitBlt', 'bool', [
  'intptr_t', // hdcDest
  'int32', // xDest
  'int32', // yDest
  'int32', // cx
  'int32', // cy
  'intptr_t', // hdcSrc
  'int32', // xSrc
  'int32', // ySrc
  'uint32' // rop
])
export const getPixel = gdi32.stdcall('GetPixel', 'uint32', [
  'intptr_t', // hdc
  'int32', // x
  'int32' // y
])
export const getDIBits = gdi32.stdcall('GetDIBits', 'int32', [
  'intptr_t', // hdc
  'intptr_t', // hbmp
  'uint32', // start
  'uint32', // cLines
  'uint8 *', // lpvBits
  koffi.inout(BITMAPINFOHEADER), // lpbmi
  'uint32' // usage
])

// ── GDI constants ──
export const SRCCOPY = 0x00CC0020
export const DIB_RGB_COLORS = 0
export const PW_RENDERFULLCONTENT = 2
