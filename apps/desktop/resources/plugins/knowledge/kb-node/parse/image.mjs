// kb-node/parse/image.mjs — minimal PNG/BMP decoders + RGBA scaling helpers.
//
// OCR needs raw RGBA pixels. JPEG/TIFF/WebP have no stdlib decoder, so they are
// rejected upstream with E_KB_TESSERACT_FAILED (see index.mjs). PNG (zlib +
// unfiltering) and BMP are decoded here; node:zlib is the only dependency.

import { inflateSync } from 'node:zlib'

function paeth(a, b, c) {
  const p = a + b - c
  const pa = Math.abs(p - a)
  const pb = Math.abs(p - b)
  const pc = Math.abs(p - c)
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c
}

/** Decode a PNG buffer to { data: Uint8Array RGBA, width, height }. */
export function decodePng(buf) {
  const SIG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]
  for (let i = 0; i < 8; i++) if (buf[i] !== SIG[i]) throw new Error('png: bad signature')
  let off = 8
  let width = 0, height = 0, bitDepth = 8, colorType = 6, interlace = 0
  let palette = null, trns = null
  const idat = []
  while (off + 8 <= buf.length) {
    const len = buf.readUInt32BE(off)
    const type = buf.toString('latin1', off + 4, off + 8)
    const data = buf.subarray(off + 8, off + 8 + len)
    if (type === 'IHDR') {
      width = data.readUInt32BE(0)
      height = data.readUInt32BE(4)
      bitDepth = data[8]
      colorType = data[9]
      interlace = data[12]
    } else if (type === 'PLTE') {
      palette = Buffer.from(data)
    } else if (type === 'tRNS') {
      trns = Buffer.from(data)
    } else if (type === 'IDAT') {
      idat.push(Buffer.from(data))
    } else if (type === 'IEND') {
      break
    }
    off += 12 + len
  }
  if (interlace) throw new Error('png: Adam7 interlacing not supported')
  if (!width || !height) throw new Error('png: missing IHDR')
  const channels = colorType === 0 ? 1 : colorType === 2 ? 3 : colorType === 3 ? 1 : colorType === 4 ? 2 : 4
  if (bitDepth !== 8 && bitDepth !== 16 && !(bitDepth <= 8 && (colorType === 0 || colorType === 3))) {
    throw new Error(`png: unsupported bitDepth ${bitDepth} colorType ${colorType}`)
  }
  const bitsPerPixel = channels * bitDepth
  const rowBytes = Math.ceil((width * bitsPerPixel) / 8)
  const raw = inflateSync(Buffer.concat(idat))
  if (raw.length < height * (rowBytes + 1)) throw new Error('png: truncated image data')
  const bpp = Math.max(1, Math.ceil(bitsPerPixel / 8))
  const out = new Uint8Array(width * height * 4)
  const prev = Buffer.alloc(rowBytes)
  const cur = Buffer.alloc(rowBytes)
  let p = 0
  for (let y = 0; y < height; y++) {
    const filter = raw[p++]
    raw.copy(cur, 0, p, p + rowBytes)
    p += rowBytes
    for (let x = 0; x < rowBytes; x++) {
      const a = x >= bpp ? cur[x - bpp] : 0
      const b = prev[x]
      const c = x >= bpp ? prev[x - bpp] : 0
      let v = cur[x]
      if (filter === 1) v = (v + a) & 0xff
      else if (filter === 2) v = (v + b) & 0xff
      else if (filter === 3) v = (v + ((a + b) >> 1)) & 0xff
      else if (filter === 4) v = (v + paeth(a, b, c)) & 0xff
      cur[x] = v
    }
    const sample = (x, ch) => {
      if (bitDepth === 8) return cur[x * channels + ch]
      if (bitDepth === 16) return cur[(x * channels + ch) * 2]
      // packed 1/2/4-bit (grayscale or palette): single channel
      const perByte = 8 / bitDepth
      const byte = cur[Math.floor(x / perByte)]
      const shift = 8 - bitDepth - (x % perByte) * bitDepth
      return (byte >> shift) & ((1 << bitDepth) - 1)
    }
    for (let x = 0; x < width; x++) {
      const o = (y * width + x) * 4
      let r, g, bl, a = 255
      if (colorType === 3) {
        const idx = sample(x, 0)
        const pi = idx * 3
        r = palette ? palette[pi] : 0
        g = palette ? palette[pi + 1] : 0
        bl = palette ? palette[pi + 2] : 0
        if (trns && idx < trns.length) a = trns[idx]
      } else if (colorType === 0) {
        let v = sample(x, 0)
        if (bitDepth < 8) v = Math.round((v * 255) / ((1 << bitDepth) - 1))
        r = g = bl = v
        if (colorType === 0 && trns && trns.length >= 2) {
          const key = (trns[0] << 8) | trns[1]
          if (v === key) a = 0
        }
      } else if (colorType === 4) {
        r = g = bl = sample(x, 0)
        a = sample(x, 1)
      } else if (colorType === 2) {
        r = sample(x, 0); g = sample(x, 1); bl = sample(x, 2)
      } else {
        r = sample(x, 0); g = sample(x, 1); bl = sample(x, 2); a = sample(x, 3)
      }
      out[o] = r; out[o + 1] = g; out[o + 2] = bl; out[o + 3] = a
    }
    cur.copy(prev)
  }
  return { data: out, width, height }
}

/** Decode a BMP buffer (BI_RGB / BI_BITFIELDS, 8/24/32 bpp) to RGBA. */
export function decodeBmp(buf) {
  if (buf.toString('latin1', 0, 2) !== 'BM') throw new Error('bmp: bad signature')
  const dataOffset = buf.readUInt32LE(10)
  const headerSize = buf.readUInt32LE(14)
  if (headerSize < 40) throw new Error('bmp: unsupported header')
  const width = buf.readInt32LE(18)
  let height = buf.readInt32LE(22)
  const bpp = buf.readUInt16LE(28)
  const compression = buf.readUInt32LE(30)
  if (compression !== 0 && compression !== 3) throw new Error(`bmp: unsupported compression ${compression}`)
  const topDown = height < 0
  height = Math.abs(height)
  if (![8, 24, 32].includes(bpp)) throw new Error(`bmp: unsupported bpp ${bpp}`)
  const rowStride = Math.floor((bpp * width + 31) / 32) * 4
  const out = new Uint8Array(width * height * 4)
  let palette = null
  if (bpp === 8) {
    const count = Math.max(0, Math.min(256, Math.floor((dataOffset - 14 - headerSize) / 4)))
    palette = buf.subarray(14 + headerSize, 14 + headerSize + count * 4)
  }
  for (let y = 0; y < height; y++) {
    const srcY = topDown ? y : height - 1 - y
    const rowOff = dataOffset + srcY * rowStride
    for (let x = 0; x < width; x++) {
      const o = (y * width + x) * 4
      if (bpp === 24) {
        const i = rowOff + x * 3
        out[o] = buf[i + 2]; out[o + 1] = buf[i + 1]; out[o + 2] = buf[i]; out[o + 3] = 255
      } else if (bpp === 32) {
        const i = rowOff + x * 4
        out[o] = buf[i + 2]; out[o + 1] = buf[i + 1]; out[o + 2] = buf[i]
        out[o + 3] = buf[i + 3] || 255
      } else {
        const idx = buf[rowOff + x]
        const pi = idx * 4
        out[o] = palette ? palette[pi + 2] : 0
        out[o + 1] = palette ? palette[pi + 1] : 0
        out[o + 2] = palette ? palette[pi] : 0
        out[o + 3] = 255
      }
    }
  }
  return { data: out, width, height }
}

async function decodeImageBuffer(buf, ext) {
  if (ext === 'png') return decodePng(buf)
  if (ext === 'bmp') return decodeBmp(buf)
  throw new Error(`image: no stdlib decoder for .${ext}`)
}

/** Bilinear resize of an RGBA image. */
export function resizeRgba(src, dstW, dstH) {
  const { data, width, height } = src
  const out = new Uint8Array(dstW * dstH * 4)
  const sx = width / dstW
  const sy = height / dstH
  for (let y = 0; y < dstH; y++) {
    const fy = Math.min(height - 1, Math.max(0, (y + 0.5) * sy - 0.5))
    const y0 = Math.floor(fy)
    const y1 = Math.min(height - 1, y0 + 1)
    const wy = fy - y0
    for (let x = 0; x < dstW; x++) {
      const fx = Math.min(width - 1, Math.max(0, (x + 0.5) * sx - 0.5))
      const x0 = Math.floor(fx)
      const x1 = Math.min(width - 1, x0 + 1)
      const wx = fx - x0
      const o = (y * dstW + x) * 4
      for (let c = 0; c < 4; c++) {
        const a = data[(y0 * width + x0) * 4 + c]
        const b = data[(y0 * width + x1) * 4 + c]
        const cc = data[(y1 * width + x0) * 4 + c]
        const d = data[(y1 * width + x1) * 4 + c]
        out[o + c] = Math.round(
          a * (1 - wx) * (1 - wy) + b * wx * (1 - wy) + cc * (1 - wx) * wy + d * wx * wy,
        )
      }
    }
  }
  return { data: out, width: dstW, height: dstH }
}

/** Crop an RGBA image (clamped to the source). */
export function cropRgba(src, x, y, w, h) {
  const x0 = Math.max(0, Math.min(src.width - 1, Math.floor(x)))
  const y0 = Math.max(0, Math.min(src.height - 1, Math.floor(y)))
  const x1 = Math.max(x0 + 1, Math.min(src.width, Math.floor(x + w)))
  const y1 = Math.max(y0 + 1, Math.min(src.height, Math.floor(y + h)))
  const cw = x1 - x0
  const ch = y1 - y0
  const out = new Uint8Array(cw * ch * 4)
  for (let yy = 0; yy < ch; yy++) {
    const srcOff = ((y0 + yy) * src.width + x0) * 4
    out.set(src.data.subarray(srcOff, srcOff + cw * 4), yy * cw * 4)
  }
  return { data: out, width: cw, height: ch }
}

/** Rotate an RGBA image by 180 degrees. */
export function rotate180Rgba(src) {
  const { data, width, height } = src
  const out = new Uint8Array(data.length)
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const srcO = (y * width + x) * 4
      const dstO = ((height - 1 - y) * width + (width - 1 - x)) * 4
      out[dstO] = data[srcO]; out[dstO + 1] = data[srcO + 1]
      out[dstO + 2] = data[srcO + 2]; out[dstO + 3] = data[srcO + 3]
    }
  }
  return { data: out, width, height }
}

export { decodeImageBuffer }
