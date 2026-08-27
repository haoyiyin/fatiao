import { readFileSync, existsSync } from 'fs'
import { resolveUnderDataRoot, type RawImage } from './capture'
import { loadBmp } from './capture'

// ── Color helpers ──

interface Rgb { r: number; g: number; b: number }

/** Parse "RRGGBB" or "RRGGBB|RRGGBB". Returns null on invalid. */
export function parseColors(colorStr: string): Rgb[] | null {
  if (!colorStr) return null
  const parts = colorStr.split('|')
  const colors: Rgb[] = []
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

/** Per-channel max abs diff ≤ (1-sim)*255. sim clamped [0,1]. */
export function colorMatches(pixel: Rgb, target: Rgb, sim: number): boolean {
  if (sim < 0) sim = 0
  if (sim > 1) sim = 1
  const tol = Math.floor((1 - sim) * 255)
  return (
    Math.abs(pixel.r - target.r) <= tol &&
    Math.abs(pixel.g - target.g) <= tol &&
    Math.abs(pixel.b - target.b) <= tol
  )
}

/** Parse "RRGGBB" delta color string → per-channel tolerances. */
function parseDeltaColor(deltaColor: string): { dR: number; dG: number; dB: number } {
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

/** Load a template image file. Supports BMP only. ponytail: add PNG/JPEG loader when needed. */
function loadTemplate(path: string): RawImage | null {
  // Resolve path: try absolute, then under dataRoot
  if (existsSync(path)) {
    const buf = readFileSync(path)
    return loadBmp(buf)
  }
  try {
    const resolved = resolveUnderDataRoot(path)
    if (existsSync(resolved)) {
      const buf = readFileSync(resolved)
      return loadBmp(buf)
    }
  } catch { /* path jail reject */ }
  return null
}

// ── FindPic ──

export interface FindResult {
  ret: number // 0 = found, -1 = miss
  x: number
  y: number
}

/**
 * Template match in ROI.
 * ret=0 found (x,y absolute), ret=-1 miss.
 * dir ignored (L→R,T→B only). ponytail: add dir support if needed.
 */
export function findPic(
  roi: RawImage,
  roiX1: number,
  roiY1: number,
  picName: string,
  deltaColor: string,
  sim: number
): FindResult {
  if (!picName || !roi) return { ret: -1, x: 0, y: 0 }

  if (sim < 0) sim = 0
  if (sim > 1) sim = 1

  const { dR, dG, dB } = parseDeltaColor(deltaColor)
  const simTol = Math.floor((1 - sim) * 255)

  const roiW = roi.width
  const roiH = roi.height
  const roiBuf = roi.data // BGR row-major

  const paths = picName.split('|')
  for (const path of paths) {
    const p = path.trim()
    if (!p) continue

    const tmpl = loadTemplate(p)
    if (!tmpl) continue

    const tmplW = tmpl.width
    const tmplH = tmpl.height
    if (tmplW > roiW || tmplH > roiH) continue

    const tmplBuf = tmpl.data // BGR row-major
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

            // 24bpp BGR: [0]=B, [1]=G, [2]=R
            const rd = Math.abs(roiBuf[roiOff + 2]! - tmplBuf[tmplOff + 2]!)
            const gd = Math.abs(roiBuf[roiOff + 1]! - tmplBuf[tmplOff + 1]!)
            const bd = Math.abs(roiBuf[roiOff]! - tmplBuf[tmplOff]!)

            if ((rd <= dR || rd <= simTol) &&
                (gd <= dG || gd <= simTol) &&
                (bd <= dB || bd <= simTol)) {
              matchCount++
            }
          }
        }

        const ratio = matchCount / totalPixels
        if (ratio >= sim) {
          return { ret: 0, x: roiX1 + ox, y: roiY1 + oy }
        }
      }
    }
  }

  return { ret: -1, x: 0, y: 0 }
}

// ── FindColor ──

/**
 * Scan ROI for color. L→R, T→B. dir ignored.
 * ret=0 found, ret=-1 miss. Multi-color (|): any match succeeds.
 */
export function findColor(
  roi: RawImage,
  roiX1: number,
  roiY1: number,
  colorStr: string,
  sim: number
): FindResult {
  if (!roi) return { ret: -1, x: 0, y: 0 }

  const targets = parseColors(colorStr)
  if (!targets || targets.length === 0) return { ret: -1, x: 0, y: 0 }

  if (sim < 0) sim = 0
  if (sim > 1) sim = 1
  const tol = Math.floor((1 - sim) * 255)

  const w = roi.width
  const h = roi.height
  const buf = roi.data // BGR
  const stride = w * 3

  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const off = y * stride + x * 3
      const b = buf[off]!
      const g = buf[off + 1]!
      const r = buf[off + 2]!

      for (const t of targets) {
        if (Math.abs(r - t.r) <= tol &&
            Math.abs(g - t.g) <= tol &&
            Math.abs(b - t.b) <= tol) {
          return { ret: 0, x: roiX1 + x, y: roiY1 + y }
        }
      }
    }
  }

  return { ret: -1, x: 0, y: 0 }
}

// ── CmpColor ──

/** Check if pixel at (x,y) in ROI matches any target color. Returns 1 match, 0 miss. */
export function cmpColor(
  roi: RawImage,
  x: number,
  y: number,
  colorStr: string,
  sim: number
): number {
  if (!roi || x < 0 || y < 0 || x >= roi.width || y >= roi.height) return 0

  const targets = parseColors(colorStr)
  if (!targets || targets.length === 0) return 0

  if (sim < 0) sim = 0
  if (sim > 1) sim = 1

  const stride = roi.width * 3
  const off = y * stride + x * 3
  const pixel: Rgb = {
    b: roi.data[off]!,
    g: roi.data[off + 1]!,
    r: roi.data[off + 2]!
  }

  for (const t of targets) {
    if (colorMatches(pixel, t, sim)) return 1
  }
  return 0
}
