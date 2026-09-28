// tavern/core/zip.js — minimal ZIP reader/writer, no dependencies.
//
// Enough for `charx` character cards: a charx is a plain ZIP holding
// `card.json` plus one entry per embedded asset. We therefore only implement
// the two shapes that are safe to round-trip:
//
//   read  — EOCD -> central directory -> local headers. Method 8 (deflate) is
//           inflated with node:zlib; method 0 (store) is copied as-is. Other
//           methods throw, because silently returning compressed bytes would
//           corrupt the caller's data.
//   write — everything is method 0 (store). No data descriptors, no data
//           encryption, no encryption flags: boring but unambiguously valid.
//
// Filenames are written as UTF-8 with the general-purpose flag bit 11 set, and
// decoded as UTF-8 on read regardless of the flag (that is what every real
// archiver produces, and this module never writes anything else).

import { inflateRawSync } from 'node:zlib'

const EOCD_SIG = 0x06054b50
const CEN_SIG = 0x02014b50
const LOC_SIG = 0x04034b50

const METHOD_STORE = 0
const METHOD_DEFLATE = 8

// Standard reflected CRC-32 (IEEE 802.3). Every entry needs a correct value:
// `unzip -t` and Windows Explorer both reject archives whose CRCs are zeroed,
// even though a hand-written reader would not notice.
const CRC_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    table[n] = c >>> 0
  }
  return table
})()

function crc32(buf) {
  let c = 0xffffffff
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

// The EOCD has no fixed offset: it is followed by a variable-length comment.
// Scan the last 64 KiB + 22 bytes, which is the theoretical maximum.
const EOCD_MIN_SIZE = 22
const EOCD_MAX_SCAN = 0xffff + EOCD_MIN_SIZE

function findEocd(buf) {
  const from = Math.max(0, buf.length - EOCD_MAX_SCAN)
  for (let i = buf.length - EOCD_MIN_SIZE; i >= from; i--) {
    if (buf.readUInt32LE(i) !== EOCD_SIG) continue
    const commentLen = buf.readUInt16LE(i + 20)
    if (i + EOCD_MIN_SIZE + commentLen !== buf.length) continue
    return i
  }
  return -1
}

function useRawCopy(method, flags) {
  const encrypted = (flags & 0x0001) !== 0
  if (encrypted) throw new Error('zip: encrypted entries are not supported')
  if (method === METHOD_DEFLATE) return false
  if (method === METHOD_STORE) return true
  throw new Error(`zip: unsupported compression method ${method}`)
}

function decodeEntryRaw(buf, versionNeeded, flags, method, compSize, nameLen, extraLen, base) {
  if (base + nameLen > buf.length) throw new Error('zip: truncated local header')
  const name = buf.toString('utf8', base, base + nameLen)
  const dataStart = base + nameLen + extraLen
  if (versionNeeded >= 45) {
    throw new Error('ZIP64 archives are not supported')
  }
  if (dataStart + compSize > buf.length) throw new Error('zip: truncated entry data')
  const raw = buf.subarray(dataStart, dataStart + compSize)
  return { name, data: useRawCopy(method, flags) ? Buffer.from(raw) : inflateRawSync(raw) }
}

/**
 * Parse a ZIP archive.
 * @param {Buffer|Uint8Array} buf
 * @returns {{name:string,data:Buffer,method:number}[]} entries in central-directory order
 */
export function readZip(buf) {
  if (!Buffer.isBuffer(buf)) buf = Buffer.from(buf)
  const eocd = findEocd(buf)
  if (eocd < 0) throw new Error('zip: not a ZIP archive (no end-of-central-directory record)')

  const entryCount = buf.readUInt16LE(eocd + 10)
  const cdSize = buf.readUInt32LE(eocd + 12)
  const cdOffset = buf.readUInt32LE(eocd + 16)
  if (entryCount === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
    throw new Error('ZIP64 archives are not supported')
  }
  if (cdOffset + cdSize > buf.length) throw new Error('zip: central directory runs past end of file')

  const out = []
  let p = cdOffset
  for (let i = 0; i < entryCount; i++) {
    if (p + 46 > buf.length || buf.readUInt32LE(p) !== CEN_SIG) {
      throw new Error(`zip: corrupt central directory (entry ${i})`)
    }
    const flags = buf.readUInt16LE(p + 8)
    const method = buf.readUInt16LE(p + 10)
    const compSize = buf.readUInt32LE(p + 20)
    const uncompSize = buf.readUInt32LE(p + 24)
    const crcExpected = buf.readUInt32LE(p + 16)
    const nameLen = buf.readUInt16LE(p + 28)
    const extraLen = buf.readUInt16LE(p + 30)
    const commentLen = buf.readUInt16LE(p + 32)
    const localOffset = buf.readUInt32LE(p + 42)
    const name = buf.toString('utf8', p + 46, p + 46 + nameLen)
    p += 46 + nameLen + extraLen + commentLen

    if (compSize === 0xffffffff || uncompSize === 0xffffffff || localOffset === 0xffffffff) {
      throw new Error('ZIP64 archives are not supported')
    }

    if (localOffset + 30 > buf.length || buf.readUInt32LE(localOffset) !== LOC_SIG) {
      throw new Error(`zip: missing local header for ${name}`)
    }
    const nameLenAtLocal = buf.readUInt16LE(localOffset + 26)
    const extraLenAtLocal = buf.readUInt16LE(localOffset + 28)
    const entry = decodeEntryRaw(
      buf,
      buf.readUInt16LE(localOffset + 4),
      flags,
      method,
      compSize,
      nameLenAtLocal,
      extraLenAtLocal,
      localOffset + 30,
    )
    // The central directory's name is authoritative (local headers are sometimes
    // written before the name is known, e.g. by streaming writers).
    // A zeroed CRC means the writer was broken (or the file is truncated); say
    // so rather than handing back data we cannot vouch for.
    if (entry.data.length !== uncompSize) {
      throw new Error(`zip: size mismatch for ${name} (header says ${uncompSize}, got ${entry.data.length})`)
    }
    // Verify the checksum. A zeroed value is special-cased in the message only
    // because it is the signature of a broken/streaming writer; an entry whose
    // genuine CRC-32 happens to be 0 is still accepted (it verifies).
    const actual = crc32(entry.data)
    if (actual !== crcExpected) {
      throw crcExpected === 0
        ? new Error(`zip: entry ${name} has a zeroed CRC-32 (corrupt archive)`)
        : new Error(`zip: CRC-32 mismatch for ${name} (archive is corrupt)`)
    }
    out.push({ name, data: entry.data, method })
  }
  return out
}

/**
 * Build a ZIP archive with every entry stored uncompressed (method 0).
 * @param {{name:string,data:Buffer|Uint8Array|string}[]} entries
 * @returns {Buffer}
 */
export function writeZip(entries) {
  if (!Array.isArray(entries)) throw new Error('zip: entries must be an array')
  // The EOCD count is a 16-bit field: refuse to write an archive that would
  // silently truncate that number.
  if (entries.length > 0xffff) throw new Error('zip: too many entries for a non-ZIP64 archive')
  const locals = []
  const centrals = []
  let offset = 0

  for (const entry of entries) {
    if (!entry || typeof entry.name !== 'string' || entry.name === '') {
      throw new Error('zip: every entry needs a non-empty name')
    }
    const data = Buffer.isBuffer(entry.data)
      ? entry.data
      : entry.data === undefined
        ? Buffer.alloc(0)
        : Buffer.from(entry.data)
    const name = Buffer.from(entry.name, 'utf8')
    if (name.length > 0xffff) throw new Error('zip: entry name is too long')
    const checksum = crc32(data)
    // bit 11 = filename is UTF-8. Nothing else is set: no data descriptor,
    // no encryption, sizes known up front.
    const flags = 0x0800

    const local = Buffer.alloc(30)
    local.writeUInt32LE(LOC_SIG, 0)
    local.writeUInt16LE(20, 4) // version needed: 2.0
    local.writeUInt16LE(flags, 6)
    local.writeUInt16LE(METHOD_STORE, 8)
    local.writeUInt16LE(0, 10) // mod time
    local.writeUInt16LE(0x21, 12) // mod date: 1980-01-01, a valid minimum DOS date
    local.writeUInt32LE(checksum, 14)
    local.writeUInt32LE(data.length, 18)
    local.writeUInt32LE(data.length, 22)
    local.writeUInt16LE(name.length, 26)
    local.writeUInt16LE(0, 28) // extra length
    locals.push(local, name, data)

    const central = Buffer.alloc(46)
    central.writeUInt32LE(CEN_SIG, 0)
    central.writeUInt16LE(20, 4) // version made by
    central.writeUInt16LE(20, 6) // version needed
    central.writeUInt16LE(flags, 8)
    central.writeUInt16LE(METHOD_STORE, 10)
    central.writeUInt16LE(0, 12)
    central.writeUInt16LE(0x21, 14)
    central.writeUInt32LE(checksum, 16)
    central.writeUInt32LE(data.length, 20)
    central.writeUInt32LE(data.length, 24)
    central.writeUInt16LE(name.length, 28)
    central.writeUInt16LE(0, 30) // extra
    central.writeUInt16LE(0, 32) // comment
    central.writeUInt16LE(0, 34) // disk number start
    central.writeUInt16LE(0, 36) // internal attrs
    central.writeUInt32LE(0, 38) // external attrs
    central.writeUInt32LE(offset, 42)
    centrals.push(central, name)

    offset += local.length + name.length + data.length
  }

  const cd = Buffer.concat(centrals)
  const eocd = Buffer.alloc(EOCD_MIN_SIZE)
  eocd.writeUInt32LE(EOCD_SIG, 0)
  eocd.writeUInt16LE(0, 4) // this disk
  eocd.writeUInt16LE(0, 6) // disk with central directory
  eocd.writeUInt16LE(entries.length, 8)
  eocd.writeUInt16LE(entries.length, 10)
  eocd.writeUInt32LE(cd.length, 12)
  eocd.writeUInt32LE(offset, 16)
  eocd.writeUInt16LE(0, 20) // comment length

  return Buffer.concat([...locals, cd, eocd])
}
