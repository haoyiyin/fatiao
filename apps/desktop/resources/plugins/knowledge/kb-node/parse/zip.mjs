// kb-node/parse/zip.mjs — minimal self-contained ZIP reader.
//
// L2 owns docx/pptx/xlsx/xlsm/epub, all ZIP+XML. No jszip in shipped code
// (pure plugin: node:* only), so read the central directory ourselves and
// inflate via node:zlib. Handles stored (0) and deflate (8) entries plus the
// ZIP64 EOCD/extras (Office rarely crosses 4 GiB, but the field is cheap).
// Only the ZIP64-less common case is required by the spec; encryption,
// bzip2/lzma and data descriptors in the central directory are not supported.

import { inflateRawSync } from 'node:zlib'

const EOCD_SIG = 0x06054b50
const EOCD64_SIG = 0x06064b50
const EOCD64_LOC_SIG = 0x07064b50
const CEN_SIG = 0x02014b50
const LOC_SIG = 0x04034b50

function findEocd(buf) {
  const min = Math.max(0, buf.length - 65557)
  for (let i = buf.length - 22; i >= min; i--) {
    if (buf.length - i >= 22 && buf.readUInt32LE(i) === EOCD_SIG) return i
  }
  return -1
}

/**
 * Parse a ZIP buffer.
 * @param {Buffer} buf
 * @returns {{ names: string[], has(name: string): boolean, read(name: string): Buffer|null }}
 */
export function readZip(buf) {
  if (!buf || buf.length < 22) throw new Error('zip: file too small')
  const eocd = findEocd(buf)
  if (eocd < 0) throw new Error('zip: end-of-central-directory not found')
  let entries = buf.readUInt16LE(eocd + 10)
  let cdSize = buf.readUInt32LE(eocd + 12)
  let cdOffset = buf.readUInt32LE(eocd + 16)
  if (entries === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
    const loc = eocd - 20
    if (loc >= 0 && buf.readUInt32LE(loc) === EOCD64_LOC_SIG) {
      const z64 = Number(buf.readBigUInt64LE(loc + 8))
      if (z64 >= 0 && z64 + 56 <= buf.length && buf.readUInt32LE(z64) === EOCD64_SIG) {
        entries = Number(buf.readBigUInt64LE(z64 + 32))
        cdSize = Number(buf.readBigUInt64LE(z64 + 40))
        cdOffset = Number(buf.readBigUInt64LE(z64 + 48))
      }
    }
  }
  if (cdOffset < 0 || cdOffset + cdSize > buf.length) throw new Error('zip: central directory out of range')

  const dir = new Map()
  let p = cdOffset
  for (let i = 0; i < entries; i++) {
    if (p + 46 > buf.length || buf.readUInt32LE(p) !== CEN_SIG) throw new Error('zip: bad central directory entry')
    const method = buf.readUInt16LE(p + 10)
    let compSize = buf.readUInt32LE(p + 20)
    let uncompSize = buf.readUInt32LE(p + 24)
    const fnLen = buf.readUInt16LE(p + 28)
    const exLen = buf.readUInt16LE(p + 30)
    const cmLen = buf.readUInt16LE(p + 32)
    let locOff = buf.readUInt32LE(p + 42)
    if (p + 46 + fnLen > buf.length) throw new Error('zip: truncated file name')
    const name = buf.toString('utf8', p + 46, p + 46 + fnLen)
    if (compSize === 0xffffffff || uncompSize === 0xffffffff || locOff === 0xffffffff) {
      let e = p + 46 + fnLen
      const end = e + exLen
      while (e + 4 <= end && e + 4 <= buf.length) {
        const id = buf.readUInt16LE(e)
        const sz = buf.readUInt16LE(e + 2)
        if (id === 0x0001) {
          let q = e + 4
          if (uncompSize === 0xffffffff && q + 8 <= end) { uncompSize = Number(buf.readBigUInt64LE(q)); q += 8 }
          if (compSize === 0xffffffff && q + 8 <= end) { compSize = Number(buf.readBigUInt64LE(q)); q += 8 }
          if (locOff === 0xffffffff && q + 8 <= end) { locOff = Number(buf.readBigUInt64LE(q)); q += 8 }
        }
        e += 4 + sz
      }
    }
    if (!dir.has(name)) dir.set(name, { name, method, compSize, uncompSize, locOff })
    p += 46 + fnLen + exLen + cmLen
  }

  return {
    names: [...dir.keys()],
    has(name) { return dir.has(name) },
    read(name) {
      const e = dir.get(name)
      if (!e) return null
      if (e.locOff + 30 > buf.length || buf.readUInt32LE(e.locOff) !== LOC_SIG) throw new Error(`zip: bad local header for ${name}`)
      const fnLen = buf.readUInt16LE(e.locOff + 26)
      const exLen = buf.readUInt16LE(e.locOff + 28)
      const start = e.locOff + 30 + fnLen + exLen
      if (start + e.compSize > buf.length) throw new Error(`zip: truncated data for ${name}`)
      const raw = buf.subarray(start, start + e.compSize)
      if (e.method === 0) return Buffer.from(raw)
      if (e.method === 8) return inflateRawSync(raw)
      throw new Error(`zip: unsupported compression method ${e.method} for ${name}`)
    },
  }
}
