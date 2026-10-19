// ponytail: validates PE headers and minimum ARM64 LibreOffice payload; extend only when upstream changes layout.
import { closeSync, openSync, readSync } from 'node:fs'

export function peMachine(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 0x40 || buffer.toString('ascii', 0, 2) !== 'MZ') return null
  const pe = buffer.readUInt32LE(0x3c)
  if (pe + 6 > Math.min(buffer.length, 0x200) || buffer.toString('ascii', pe, pe + 4) !== 'PE\0\0') return null
  return buffer.readUInt16LE(pe + 4)
}

export function readPeHeader(file) {
  const fd = openSync(file, 'r')
  try {
    const buffer = Buffer.alloc(0x200)
    const bytes = readSync(fd, buffer, 0, buffer.length, 0)
    return buffer.subarray(0, bytes)
  } finally {
    closeSync(fd)
  }
}

export function assertPeMachine(buffer, target) {
  const expected = target === 'win32-arm64' ? 0xaa64 : target === 'win32-x64' ? 0x8664 : null
  if (expected === null) return []
  const got = peMachine(buffer)
  return got === expected ? [] : [`Fatiao.exe PE machine mismatch for ${target}: expected 0x${expected.toString(16)}, got ${got === null ? 'invalid PE' : `0x${got.toString(16)}`}`]
}

export function arm64OfficeProblems(files) {
  const pkg = '@deepseek-ai/libreoffice-kit-win32-arm64'
  const missing = []
  if (!files.some((p) => /(?:^|\/)soffice\.exe$/i.test(p))) missing.push('soffice.exe')
  if (!files.some((p) => /\.dll$/i.test(p))) missing.push('DLL files (*.dll)')
  return missing.map((f) => `payload ${pkg} missing required ${f}`)
}
