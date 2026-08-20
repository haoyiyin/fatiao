import { resolve, normalize } from 'path'
import { existsSync, mkdirSync, writeFileSync, readFileSync } from 'fs'
import {
  getDC, releaseDC, getWindowDC,
  createCompatibleDC, createCompatibleBitmap, selectObject,
  deleteDC, deleteObject,
  bitBlt, getDIBits, getPixel, printWindow,
  isWindow, getClientRect, clientToScreen,
  SRCCOPY, DIB_RGB_COLORS, PW_RENDERFULLCONTENT
} from './native/win32'

// ── pathJail ──

let _dataRoot = ''

/** Set the data root for file operations (capture + template resolution). */
export function setDataRoot(root: string): void {
  _dataRoot = resolve(root)
}

function getDataRoot(): string {
  if (!_dataRoot) {
    // Lazy default: FATIAO_DATA_ROOT env or fallback
    _dataRoot = process.env['FATIAO_DATA_ROOT'] || resolve('.')
  }
  return _dataRoot
}

/** Resolve user-path under dataRoot. Throw if path escapes via .. or is absolute. */
export function resolveUnderDataRoot(userPath: string): string {
  const root = getDataRoot()
  // Normalize and resolve relative to root, then check still under root
  const abs = resolve(root, userPath)
  const norm = normalize(abs)
  const normRoot = normalize(root)
  if (!norm.startsWith(normRoot + '\\') && norm !== normRoot) {
    throw new Error(`Path escapes dataRoot: ${userPath}`)
  }
  return norm
}

// ── BMP read/write (24bpp uncompressed, top-down via negative height) ──

export interface RawImage {
  width: number
  height: number
  /** BGR bytes, row-major (top-down), width*height*3 bytes */
  data: Buffer
}

function writeBmp(img: RawImage): Buffer {
  const { width, height, data } = img
  const rowSize = Math.floor((width * 3 + 3) / 4) * 4
  const pixelDataSize = rowSize * height
  const fileSize = 14 + 40 + pixelDataSize
  const buf = Buffer.alloc(fileSize)

  // BMP file header
  buf.write('BM', 0, 'ascii')
  buf.writeUInt32LE(fileSize, 2)
  buf.writeUInt32LE(0, 6) // reserved
  buf.writeUInt32LE(54, 10) // pixel offset

  // DIB header (BITMAPINFOHEADER)
  buf.writeUInt32LE(40, 14) // biSize
  buf.writeInt32LE(width, 18) // biWidth
  buf.writeInt32LE(-height, 22) // biHeight (negative = top-down)
  buf.writeUInt16LE(1, 26) // biPlanes
  buf.writeUInt16LE(24, 28) // biBitCount
  buf.writeUInt32LE(0, 30) // biCompression (BI_RGB)
  buf.writeUInt32LE(pixelDataSize, 34) // biSizeImage
  buf.writeInt32LE(0, 38) // biXPelsPerMeter
  buf.writeInt32LE(0, 42) // biYPelsPerMeter
  buf.writeUInt32LE(0, 46) // biClrUsed
  buf.writeUInt32LE(0, 50) // biClrImportant

  // Pixel data (top-down)
  for (let y = 0; y < height; y++) {
    const srcOff = y * width * 3
    const dstOff = 54 + y * rowSize
    data.copy(buf, dstOff, srcOff, srcOff + width * 3)
  }

  return buf
}

/** ponytail: only 24bpp uncompressed BMP. Add PNG/JPEG via sharp when needed. */
export function readBmp(buf: Buffer): RawImage | null {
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

// ── GDI helpers ──

/** Build BITMAPINFOHEADER struct for GetDIBits (top-down). */
function makeBiHeader(w: number, h: number) {
  return {
    biSize: 40,
    biWidth: w,
    biHeight: -h,
    biPlanes: 1,
    biBitCount: 24,
    biCompression: 0,
    biSizeImage: 0,
    biXPelsPerMeter: 0,
    biYPelsPerMeter: 0,
    biClrUsed: 0,
    biClrImportant: 0
  }
}

/** Extract raw BGR pixels from a GDI bitmap via GetDIBits.
 * Caller MUST deselect `hBmp` from `hdcMem` first — MSDN: hbmp must not be selected into a DC. */
function extractPixels(hdcMem: number, hBmp: number, w: number, h: number): Buffer | null {
  const rowSize = Math.floor((w * 3 + 3) / 4) * 4
  const bufSize = rowSize * h
  const buf = Buffer.alloc(bufSize)
  const bi = makeBiHeader(w, h)

  let lines = getDIBits(hdcMem, hBmp, 0, h, buf, bi, DIB_RGB_COLORS)
  let topDown = true
  if (lines === 0 || lines !== h) {
    // Some GDI paths reject top-down (negative biHeight). Retry bottom-up.
    bi.biHeight = h
    lines = getDIBits(hdcMem, hBmp, 0, h, buf, bi, DIB_RGB_COLORS)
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

/** Sample pixels to detect all-black PrintWindow failure. */
function isAllBlack(data: Buffer, w: number, h: number): boolean {
  const stride = w * 3
  // Sample corners + center
  const xs = [0, w - 1, 0, w - 1, Math.floor(w / 2), Math.floor(w / 4), Math.floor(3 * w / 4)]
  const ys = [0, 0, h - 1, h - 1, Math.floor(h / 2), Math.floor(h / 4), Math.floor(3 * h / 4)]
  for (let i = 0; i < xs.length; i++) {
    const px = xs[i], py = ys[i]
    if (px < 0 || px >= w || py < 0 || py >= h) continue
    const off = py * stride + px * 3
    // BGR: [0]=B, [1]=G, [2]=R
    if (data[off] !== 0 || data[off + 1] !== 0 || data[off + 2] !== 0) return false
  }
  return true
}

// ── Screen capture ──

/** Capture screen ROI via BitBlt. Returns RawImage or null. */
function captureScreenRoi(x1: number, y1: number, x2: number, y2: number): RawImage | null {
  const w = x2 - x1
  const h = y2 - y1
  if (w <= 0 || h <= 0) return null

  const hdcScreen = getDC(0)
  if (hdcScreen === 0) return null

  const hdcMem = createCompatibleDC(hdcScreen)
  if (hdcMem === 0) { releaseDC(0, hdcScreen); return null }

  const hBmp = createCompatibleBitmap(hdcScreen, w, h)
  if (hBmp === 0) { deleteDC(hdcMem); releaseDC(0, hdcScreen); return null }

  const hOld = selectObject(hdcMem, hBmp)

  const ok = bitBlt(hdcMem, 0, 0, w, h, hdcScreen, x1, y1, SRCCOPY)
  selectObject(hdcMem, hOld)

  let data: Buffer | null = null
  if (ok) {
    data = extractPixels(hdcMem, hBmp, w, h)
  }

  deleteObject(hBmp)
  deleteDC(hdcMem)
  releaseDC(0, hdcScreen)

  return data ? { width: w, height: h, data } : null
}

// ── Window capture ──

/** Capture full window client area via PrintWindow, fallback BitBlt. */
function captureWindowFull(hwnd: number, w: number, h: number): RawImage | null {
  const hdcScreen = getDC(0)
  if (hdcScreen === 0) return null

  const hdcMem = createCompatibleDC(hdcScreen)
  if (hdcMem === 0) { releaseDC(0, hdcScreen); return null }

  const hBmp = createCompatibleBitmap(hdcScreen, w, h)
  if (hBmp === 0) { deleteDC(hdcMem); releaseDC(0, hdcScreen); return null }

  const hOld = selectObject(hdcMem, hBmp)

  // Try PrintWindow twice (full content, then basic)
  let pwOk = printWindow(hwnd, hdcMem, PW_RENDERFULLCONTENT)
  if (!pwOk) printWindow(hwnd, hdcMem, 0)

  selectObject(hdcMem, hOld)
  const data = extractPixels(hdcMem, hBmp, w, h)

  deleteObject(hBmp)
  deleteDC(hdcMem)
  releaseDC(0, hdcScreen)

  // Fallback: if all black, use GetWindowDC + BitBlt
  if (data && isAllBlack(data, w, h)) {
    return captureWindowGdiFallback(hwnd, w, h)
  }

  return data ? { width: w, height: h, data } : null
}

function captureWindowGdiFallback(hwnd: number, w: number, h: number): RawImage | null {
  const hdcWin = getWindowDC(hwnd)
  if (hdcWin === 0) return null

  const hdcMem = createCompatibleDC(hdcWin)
  if (hdcMem === 0) { releaseDC(hwnd, hdcWin); return null }

  const hBmp = createCompatibleBitmap(hdcWin, w, h)
  if (hBmp === 0) { deleteDC(hdcMem); releaseDC(hwnd, hdcWin); return null }

  const hOld = selectObject(hdcMem, hBmp)
  bitBlt(hdcMem, 0, 0, w, h, hdcWin, 0, 0, SRCCOPY)
  selectObject(hdcMem, hOld)

  const data = extractPixels(hdcMem, hBmp, w, h)

  deleteObject(hBmp)
  deleteDC(hdcMem)
  releaseDC(hwnd, hdcWin)

  return data ? { width: w, height: h, data } : null
}

/** Capture window client ROI. x1,y1,x2,y2 in client coords. */
function captureWindowClient(
  hwnd: number, x1: number, y1: number, x2: number, y2: number
): RawImage | null {
  if (hwnd === 0 || !isWindow(hwnd)) return null

  const rc = { left: 0, top: 0, right: 0, bottom: 0 }
  if (!getClientRect(hwnd, rc)) return null

  const fullW = rc.right - rc.left
  const fullH = rc.bottom - rc.top
  if (fullW <= 0 || fullH <= 0) return null

  const full = captureWindowFull(hwnd, fullW, fullH)
  if (!full) return null

  const cropW = x2 - x1
  const cropH = y2 - y1
  if (cropW <= 0 || cropH <= 0) return full

  // Clamp crop rect
  let cx = x1, cy = y1, cw = cropW, ch = cropH
  if (cx < 0) { cw += cx; cx = 0 }
  if (cy < 0) { ch += cy; cy = 0 }
  if (cx + cw > fullW) cw = fullW - cx
  if (cy + ch > fullH) ch = fullH - cy
  if (cw <= 0 || ch <= 0) return null

  // Crop
  const srcStride = fullW * 3
  const dstStride = cw * 3
  const cropped = Buffer.alloc(cw * ch * 3)
  for (let row = 0; row < ch; row++) {
    const srcOff = (cy + row) * srcStride + cx * 3
    full.data.copy(cropped, row * dstStride, srcOff, srcOff + dstStride)
  }

  return { width: cw, height: ch, data: cropped }
}

// ── Public: capture to RawImage ──

export interface CaptureOptions {
  hwnd: number
  displayMode: string
}

/** Capture ROI. Respects hwnd+bind mode for client-to-screen or window capture. */
export function captureRoi(
  x1: number, y1: number, x2: number, y2: number,
  opts?: CaptureOptions
): RawImage | null {
  const hwnd = opts?.hwnd ?? 0
  const display = (opts?.displayMode ?? '').toLowerCase()

  if (hwnd !== 0 && isWindow(hwnd)) {
    if (display === 'gdi') {
      return captureWindowClient(hwnd, x1, y1, x2, y2)
    }
    // Normal: convert client coords to screen
    const tl = { x: x1, y: y1 }
    const br = { x: x2, y: y2 }
    if (clientToScreen(hwnd, tl) && clientToScreen(hwnd, br)) {
      return captureScreenRoi(tl.x, tl.y, br.x, br.y)
    }
  }

  return captureScreenRoi(x1, y1, x2, y2)
}

// ── Public: capture to file ──

/** Capture ROI and save as BMP under dataRoot. Returns 1 ok, 0 fail. */
export function captureToFile(
  x1: number, y1: number, x2: number, y2: number,
  file: string, opts?: CaptureOptions
): number {
  if (!file) return 0
  const img = captureRoi(x1, y1, x2, y2, opts)
  if (!img) return 0

  try {
    const abs = resolveUnderDataRoot(file)
    const dir = abs.substring(0, abs.lastIndexOf('\\'))
    if (dir && !existsSync(dir)) mkdirSync(dir, { recursive: true })
    const bmp = writeBmp(img)
    writeFileSync(abs, bmp)
    return 1
  } catch (err) {
    console.warn('captureToFile', err instanceof Error ? err.message : err)
    return 0
  }
}

// ── Public: get pixel color from screen ──

/** Get pixel color as "RRGGBB" (uppercase hex). */
export function getPixelColor(x: number, y: number): string {
  const hdc = getDC(0)
  if (hdc === 0) return '000000'
  try {
    const pixel = getPixel(hdc, x, y)
    // pixel is 0x00BBGGRR → format as RRGGBB
    const r = pixel & 0xFF
    const g = (pixel >> 8) & 0xFF
    const b = (pixel >> 16) & 0xFF
    return (
      r.toString(16).toUpperCase().padStart(2, '0') +
      g.toString(16).toUpperCase().padStart(2, '0') +
      b.toString(16).toUpperCase().padStart(2, '0')
    )
  } finally {
    releaseDC(0, hdc)
  }
}

// Re-export readBmp for findPic
export { readBmp as loadBmp }
