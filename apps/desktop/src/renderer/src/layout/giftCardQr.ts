/**
 * Pure TypeScript ISO/IEC 18004 QR encoder for gift card redemption URLs.
 *
 * Supports Versions 1–5 at Error Correction Level L in byte mode (UTF-8):
 *   V1 21×21 (19 data codewords) · V2 25×25 (34) · V3 29×29 (55)
 *   V4 33×33 (80) · V5 37×37 (108)
 * which covers up to 106 UTF-8 payload bytes after the 4-bit mode + 8-bit
 * length header. Uses GF(256) poly 0x11d Reed–Solomon EC, the standard
 * finder/timing/alignment patterns and mask pattern 0 ((r + c) % 2 === 0).
 *
 * No DOM / Node dependency, so both the renderer and node selfchecks can use
 * it directly.
 */

interface QrVersionSpec {
  version: number
  size: number
  dataCodewords: number
  ecCodewords: number
  alignment: number[]
}

const VERSION_SPECS: readonly QrVersionSpec[] = [
  { version: 1, size: 21, dataCodewords: 19, ecCodewords: 7, alignment: [] },
  { version: 2, size: 25, dataCodewords: 34, ecCodewords: 10, alignment: [6, 18] },
  { version: 3, size: 29, dataCodewords: 55, ecCodewords: 15, alignment: [6, 22] },
  { version: 4, size: 33, dataCodewords: 80, ecCodewords: 20, alignment: [6, 26] },
  { version: 5, size: 37, dataCodewords: 108, ecCodewords: 26, alignment: [6, 30] },
]

// ECC-L, mask pattern 0 (000) format information string, MSB first.
const ECC_L_MASK_0_FORMAT_BITS = '111011111000100'

const GF_EXP = new Uint8Array(512)
const GF_LOG = new Uint8Array(256)
{
  let value = 1
  for (let i = 0; i < 255; i++) {
    GF_EXP[i] = value
    GF_LOG[value] = i
    value <<= 1
    if (value & 0x100) value ^= 0x11d
  }
  for (let i = 255; i < 512; i++) GF_EXP[i] = GF_EXP[i - 255]
}

function gfMultiply(a: number, b: number): number {
  if (a === 0 || b === 0) return 0
  return GF_EXP[GF_LOG[a] + GF_LOG[b]]
}

function reedSolomonDivisor(degree: number): number[] {
  const result: number[] = new Array(degree - 1).fill(0)
  result.push(1)
  let root = 1
  for (let i = 0; i < degree; i++) {
    for (let j = 0; j < result.length; j++) {
      result[j] = gfMultiply(result[j], root)
      if (j + 1 < result.length) result[j] ^= result[j + 1]
    }
    root = gfMultiply(root, 0x02)
  }
  return result
}

function reedSolomonRemainder(data: readonly number[], divisor: readonly number[]): number[] {
  const result: number[] = divisor.map(() => 0)
  for (const byte of data) {
    const factor = byte ^ (result.shift() ?? 0)
    result.push(0)
    for (let i = 0; i < divisor.length; i++) {
      result[i] ^= gfMultiply(divisor[i], factor)
    }
  }
  return result
}

function utf8Bytes(text: string): number[] {
  if (typeof TextEncoder !== 'undefined') {
    return Array.from(new TextEncoder().encode(text))
  }
  const encoded = unescape(encodeURIComponent(text))
  const out: number[] = []
  for (let i = 0; i < encoded.length; i++) out.push(encoded.charCodeAt(i) & 0xff)
  return out
}

function selectVersion(byteLength: number): QrVersionSpec | null {
  const neededBits = 4 + 8 + byteLength * 8
  for (const spec of VERSION_SPECS) {
    if (neededBits <= spec.dataCodewords * 8) return spec
  }
  return null
}

function encodeDataCodewords(bytes: readonly number[], spec: QrVersionSpec): number[] {
  const bits: number[] = []
  const appendBits = (value: number, length: number): void => {
    for (let i = length - 1; i >= 0; i--) bits.push((value >>> i) & 1)
  }
  appendBits(0b0100, 4)
  appendBits(bytes.length, 8)
  for (const byte of bytes) appendBits(byte, 8)

  const capacityBits = spec.dataCodewords * 8
  const terminatorLength = Math.min(4, Math.max(0, capacityBits - bits.length))
  for (let i = 0; i < terminatorLength; i++) bits.push(0)
  while (bits.length % 8 !== 0) bits.push(0)

  const codewords: number[] = []
  for (let i = 0; i < bits.length; i += 8) {
    let byte = 0
    for (let j = 0; j < 8; j++) byte = (byte << 1) | (bits[i + j] ?? 0)
    codewords.push(byte)
  }
  const padBytes = [0xec, 0x11]
  let padIndex = 0
  while (codewords.length < spec.dataCodewords) {
    codewords.push(padBytes[padIndex % 2])
    padIndex++
  }
  return codewords
}

/**
 * Encode `text` as a QR matrix (0 = light, 1 = dark). Returns `null` when the
 * UTF-8 payload cannot fit into Version 5 at ECC-L (i.e. > 106 bytes).
 */
export function qrMatrixForText(text: string): number[][] | null {
  const bytes = utf8Bytes(String(text ?? ''))
  const spec = selectVersion(bytes.length)
  if (!spec) return null

  const dataCodewords = encodeDataCodewords(bytes, spec)
  const ecCodewords = reedSolomonRemainder(dataCodewords, reedSolomonDivisor(spec.ecCodewords))
  const allCodewords = dataCodewords.concat(ecCodewords)

  const size = spec.size
  const modules: boolean[][] = Array.from({ length: size }, () => new Array<boolean>(size).fill(false))
  const isFunction: boolean[][] = Array.from({ length: size }, () => new Array<boolean>(size).fill(false))

  const setFunction = (row: number, col: number, dark: boolean): void => {
    if (row < 0 || row >= size || col < 0 || col >= size) return
    modules[row][col] = dark
    isFunction[row][col] = true
  }

  const drawFinder = (originRow: number, originCol: number): void => {
    for (let dy = -1; dy <= 7; dy++) {
      for (let dx = -1; dx <= 7; dx++) {
        const row = originRow + dy
        const col = originCol + dx
        if (row < 0 || row >= size || col < 0 || col >= size) continue
        const inside = dy >= 0 && dy < 7 && dx >= 0 && dx < 7
        let dark = false
        if (inside) {
          const ring = dy === 0 || dy === 6 || dx === 0 || dx === 6
          const center = dy >= 2 && dy <= 4 && dx >= 2 && dx <= 4
          dark = ring || center
        }
        setFunction(row, col, dark)
      }
    }
  }

  drawFinder(0, 0)
  drawFinder(0, size - 7)
  drawFinder(size - 7, 0)

  // Timing patterns along row 6 and column 6 between the finder separators.
  for (let i = 8; i < size - 8; i++) {
    if (!isFunction[6][i]) setFunction(6, i, i % 2 === 0)
    if (!isFunction[i][6]) setFunction(i, 6, i % 2 === 0)
  }

  // Alignment patterns for V2–V5 (skip combinations overlapping finders).
  for (const row of spec.alignment) {
    for (const col of spec.alignment) {
      if (isFunction[row][col]) continue
      for (let dy = -2; dy <= 2; dy++) {
        for (let dx = -2; dx <= 2; dx++) {
          const distance = Math.max(Math.abs(dy), Math.abs(dx))
          setFunction(row + dy, col + dx, distance !== 1)
        }
      }
    }
  }

  const formatValue = parseInt(ECC_L_MASK_0_FORMAT_BITS, 2)
  const formatBit = (index: number): boolean => ((formatValue >>> index) & 1) !== 0

  // Reserve + draw both copies of the format information and the dark module.
  for (let i = 0; i <= 5; i++) setFunction(i, 8, formatBit(i))
  setFunction(7, 8, formatBit(6))
  setFunction(8, 8, formatBit(7))
  setFunction(8, 7, formatBit(8))
  for (let i = 9; i < 15; i++) setFunction(8, 14 - i, formatBit(i))
  for (let i = 0; i < 8; i++) setFunction(8, size - 1 - i, formatBit(i))
  for (let i = 8; i < 15; i++) setFunction(size - 15 + i, 8, formatBit(i))
  setFunction(size - 8, 8, true)

  let bitIndex = 0
  const totalBits = allCodewords.length * 8
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5
    for (let vert = 0; vert < size; vert++) {
      for (let j = 0; j < 2; j++) {
        const col = right - j
        const upward = ((right + 1) & 2) === 0
        const row = upward ? size - 1 - vert : vert
        if (isFunction[row][col]) continue
        let dark = false
        if (bitIndex < totalBits) {
          const byte = allCodewords[bitIndex >>> 3]
          dark = ((byte >>> (7 - (bitIndex & 7))) & 1) !== 0
        }
        modules[row][col] = dark
        bitIndex++
      }
    }
  }

  // Mask pattern 0: invert data modules where (row + col) % 2 === 0.
  const matrix: number[][] = Array.from({ length: size }, () => new Array<number>(size).fill(0))
  for (let row = 0; row < size; row++) {
    for (let col = 0; col < size; col++) {
      let dark = modules[row][col]
      if (!isFunction[row][col] && (row + col) % 2 === 0) dark = !dark
      matrix[row][col] = dark ? 1 : 0
    }
  }
  return matrix
}

/** Draw the QR matrix for `text` into a 2D context inside the `size`×`size` box. */
export function drawGiftCardQr(
  ctx: CanvasRenderingContext2D,
  text: string,
  x: number,
  y: number,
  size: number,
): boolean {
  const matrix = qrMatrixForText(text)
  if (!matrix || !ctx) return false
  const count = matrix.length
  const cell = Math.max(1, Math.floor(size / count))
  const drawn = cell * count
  const offsetX = x + (size - drawn) / 2
  const offsetY = y + (size - drawn) / 2
  const previousFill = ctx.fillStyle
  ctx.fillStyle = '#111111'
  for (let row = 0; row < count; row++) {
    for (let col = 0; col < count; col++) {
      if (!matrix[row][col]) continue
      ctx.fillRect(offsetX + col * cell, offsetY + row * cell, cell, cell)
    }
  }
  ctx.fillStyle = previousFill
  return true
}
