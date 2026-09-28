// tavern/core/card.js — character card layer: PNG text chunks, format
// normalization (V1 / V2 / V3) and import/export for the three card formats.
//
// Shapes (frozen contract):
//   envelope = { spec: 'chara_card_v2' | 'chara_card_v3', spec_version, data: CardData }
//   CardData = { name, description, personality, scenario, first_mes, mes_example,
//                creator_notes, system_prompt, post_history_instructions,
//                alternate_greetings: string[], character_book?, tags: string[],
//                creator, character_version, group_only_greetings: string[],
//                nickname?, creator_notes_multilingual?, source?, assets?,
//                creation_date?, modification_date?, extensions, extra? }
//
// Unknown CardData fields are preserved verbatim on every round trip — cards in
// the wild carry tool-specific extras, and dropping them silently corrupts a
// user's card. The envelope itself stays exactly {spec, spec_version, data}.
//
// PNG: 'chara' holds base64(V2 JSON), 'ccv3' holds base64(V3 JSON), both as
// tEXt chunks (latin1). zTXt and iTXt are read for compatibility with other
// tools; we only ever write tEXt (or iTXt if the text is not latin1-safe).
//
// No dependencies: crc32 is implemented here, deflate comes from node:zlib,
// and ZIP handling lives in ./zip.js.

import { inflateSync } from 'node:zlib'

import { readZip, writeZip } from './zip.js'

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
const ZIP_LOCAL_SIG = Buffer.from([0x50, 0x4b, 0x03, 0x04])

const SPEC_V2 = 'chara_card_v2'
const SPEC_V3 = 'chara_card_v3'
const SPEC_V2_VERSION = '2.0'
const SPEC_V3_VERSION = '3.0'

// CardData keys owned by the V3 spec and dropped when exporting V2 (the V2
// schema has no place for them). `extra` is deliberately absent: it is the
// Fatiao-level escape hatch, not a V3 field, so it survives a V2 round trip.
const V3_ONLY_KEYS = [
  'nickname',
  'creator_notes_multilingual',
  'source',
  'group_only_greetings',
  'assets',
  'creation_date',
  'modification_date',
]

const STRING_FIELDS = [
  'name',
  'description',
  'personality',
  'scenario',
  'first_mes',
  'mes_example',
  'creator_notes',
  'system_prompt',
  'post_history_instructions',
  'creator',
  'character_version',
]
const STRING_ARRAY_FIELDS = ['alternate_greetings', 'tags', 'group_only_greetings']

// The six fields a V1 card had, and nothing else.
const V1_FLAT_FIELDS = new Set([
  'name',
  'description',
  'personality',
  'scenario',
  'first_mes',
  'mes_example',
])

const KNOWN_CARD_KEYS = new Set([
  ...STRING_FIELDS,
  ...STRING_ARRAY_FIELDS,
  ...V3_ONLY_KEYS,
  'character_book',
  'extensions',
  'extra',
])

// A minimal 1x1 PNG (red pixel). Used only when a caller exports a PNG card
// without supplying an avatar — better a placeholder than a hard failure.
const PLACEHOLDER_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC'

// ── crc32 ───────────────────────────────────────────────────────────────────
// Standard reflected CRC-32 (IEEE 802.3), table built once.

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

// ── PNG ─────────────────────────────────────────────────────────────────────

/** @returns {boolean} true when `buf` starts with the 8-byte PNG signature */
export function isPng(buf) {
  if (!buf || buf.length < 33) return false
  const b = Buffer.from(buf)
  if (!b.subarray(0, 8).equals(PNG_SIGNATURE)) return false
  // Signature alone let an 8-byte stub pass as an avatar (getCard then handed
  // the whole blob back to the UI as a data URL). Require the IHDR chunk too.
  return b.subarray(12, 16).toString('latin1') === 'IHDR'
}

function isZip(buf) {
  return Buffer.isBuffer(buf) && buf.length >= 4 && buf.subarray(0, 4).equals(ZIP_LOCAL_SIG)
}

function asBuffer(buf) {
  if (Buffer.isBuffer(buf)) return buf
  if (buf instanceof Uint8Array) return Buffer.from(buf.buffer, buf.byteOffset, buf.byteLength)
  throw new Error('card: expected a Buffer')
}

// Walk PNG chunks starting at `from`. Stops at IEND (inclusive) or truncation.
function* iterChunks(buf, from = PNG_SIGNATURE.length) {
  let p = from
  while (p + 8 <= buf.length) {
    const length = buf.readUInt32BE(p)
    const type = buf.toString('latin1', p + 4, p + 8)
    const dataStart = p + 8
    const dataEnd = dataStart + length
    if (dataEnd + 4 > buf.length) return
    yield { type, data: buf.subarray(dataStart, dataEnd), offset: p, end: dataEnd + 4 }
    if (type === 'IEND') return
    p = dataEnd + 4
  }
}

function splitKeyword(data) {
  const nul = data.indexOf(0)
  if (nul < 0) return null
  return { keyword: data.toString('latin1', 0, nul), rest: data.subarray(nul + 1) }
}

/**
 * Read every textual PNG chunk into a keyword -> text map.
 * Supports tEXt (latin1), zTXt (zlib) and iTXt (UTF-8, optionally zlib).
 * Later chunks win over earlier ones with the same keyword.
 * @param {Buffer} buf
 * @returns {Record<string,string>}
 */
export function readPngTextChunks(buf) {
  buf = asBuffer(buf)
  if (!isPng(buf)) throw new Error('card: not a PNG (bad signature)')
  const out = {}
  for (const chunk of iterChunks(buf)) {
    try {
      if (chunk.type === 'tEXt') {
        const parts = splitKeyword(chunk.data)
        if (!parts) continue
        out[parts.keyword] = parts.rest.toString('latin1')
      } else if (chunk.type === 'zTXt') {
        const parts = splitKeyword(chunk.data)
        if (!parts || parts.rest.length < 1) continue
        const method = parts.rest[0]
        if (method !== 0) continue // only deflate is defined
        out[parts.keyword] = inflateSync(parts.rest.subarray(1)).toString('latin1')
      } else if (chunk.type === 'iTXt') {
        const parts = splitKeyword(chunk.data)
        if (!parts) continue
        const compressionFlag = parts.rest[0]
        const compressionMethod = parts.rest[1]
        const rest = parts.rest.subarray(2)
        const langEnd = rest.indexOf(0)
        if (langEnd < 0) continue
        const afterLang = rest.subarray(langEnd + 1)
        const translatedEnd = afterLang.indexOf(0)
        if (translatedEnd < 0) continue
        let text = afterLang.subarray(translatedEnd + 1)
        if (compressionFlag === 1) {
          if (compressionMethod !== 0) continue
          text = inflateSync(text)
        }
        out[parts.keyword] = text.toString('utf8')
      }
    } catch {
      // A single malformed text chunk must not hide the others: real cards
      // sometimes carry junk keywords next to 'chara'.
    }
  }
  return out
}

function pngChunk(type, data) {
  const length = Buffer.alloc(4)
  length.writeUInt32BE(data.length, 0)
  const typeBuf = Buffer.from(type, 'latin1')
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0)
  return Buffer.concat([length, typeBuf, data, crc])
}

function isLatin1Safe(text) {
  for (const ch of text) if (ch.codePointAt(0) > 0xff) return false
  return true
}

function textChunkBytes(keyword, text) {
  const keywordBuf = Buffer.from(keyword, 'latin1')
  if (keyword.length === 0 || keyword.length > 79) {
    throw new Error('card: PNG text chunk keyword must be 1..79 bytes')
  }
  if (keywordBuf.includes(0)) throw new Error('card: PNG text chunk keyword must not contain NUL')
  if (isLatin1Safe(text)) {
    return pngChunk('tEXt', Buffer.concat([keywordBuf, Buffer.from([0]), Buffer.from(text, 'latin1')]))
  }
  // Non-latin1 text cannot survive a tEXt chunk; iTXt is the UTF-8 form.
  // Layout: keyword \0 <compFlag> <compMethod> \0 <translatedKeyword> \0 <text>
  const data = Buffer.concat([
    keywordBuf,
    Buffer.from([0]), // keyword separator
    Buffer.from([0, 0, 0]), // compression flag, compression method, empty language tag
    Buffer.from([0]), // empty translated keyword
    Buffer.from(text, 'utf8'),
  ])
  return pngChunk('iTXt', data)
}

/**
 * Insert (or replace) a text chunk in a PNG, immediately before IEND.
 * @param {Buffer} buf PNG file bytes
 * @param {string} keyword e.g. 'chara' / 'ccv3'
 * @param {string} text
 * @returns {Buffer}
 */
export function writePngTextChunk(buf, keyword, text) {
  buf = asBuffer(buf)
  if (!isPng(buf)) throw new Error('card: not a PNG (bad signature)')
  if (typeof keyword !== 'string' || typeof text !== 'string') {
    throw new Error('card: keyword and text must be strings')
  }
  const chunk = textChunkBytes(keyword, text)

  const pieces = [buf.subarray(0, PNG_SIGNATURE.length)]
  let iendAt = -1
  for (const c of iterChunks(buf)) {
    if (c.type === 'IEND') {
      iendAt = c.offset
      break
    }
    if (c.type === 'tEXt' || c.type === 'zTXt' || c.type === 'iTXt') {
      const parts = splitKeyword(c.data)
      if (parts && parts.keyword === keyword) continue // replaced below
    }
    pieces.push(buf.subarray(c.offset, c.end))
  }
  if (iendAt < 0) throw new Error('card: PNG has no IEND chunk')
  // Everything after IEND (should not exist) is preserved after the new IEND.
  const iendChunk = buf.subarray(iendAt, iendAt + 12)
  pieces.push(chunk, iendChunk, buf.subarray(iendAt + 12))
  return Buffer.concat(pieces)
}

// ── normalize ───────────────────────────────────────────────────────────────

function toText(value) {
  return typeof value === 'string' ? value : value == null ? '' : String(value)
}

function toTextArray(value) {
  if (!Array.isArray(value)) return []
  return value.map(toText)
}

function toPlainObject(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {}
}

// Normalization must not hand back references into the caller's object: a later
// edit of card.data.extensions would otherwise silently rewrite the source.
// Cards always originate from JSON, so a structured clone is lossless here.
function deepCopy(value) {
  try {
    return structuredClone(value)
  } catch {
    return JSON.parse(JSON.stringify(value))
  }
}

function looksLikeV1Flat(obj) {
  if ('spec' in obj || 'data' in obj) return false
  let hasV1Field = false
  for (const k of Object.keys(obj)) {
    if (V1_FLAT_FIELDS.has(k)) {
      if (k === 'name' || typeof obj[k] === 'string') hasV1Field = true
      continue
    }
    // Any other *known* CardData key means this is a modern card that simply
    // lost its envelope, not a V1 card: V1 never had tags/creator/assets/…
    // Unknown keys are ignored, since V1 files in the wild carry tool junk.
    if (KNOWN_CARD_KEYS.has(k)) return false
  }
  return hasV1Field
}

// Fill in the schema for a CardData object, keeping every unknown key.
function normalizeData(data, target) {
  const out = deepCopy(data)
  for (const key of STRING_FIELDS) out[key] = toText(out[key])
  for (const key of STRING_ARRAY_FIELDS) out[key] = toTextArray(out[key])
  if (target === SPEC_V3) {
    // V3-only fields get empty defaults; optional ones stay absent when absent.
    if (out.group_only_greetings === undefined) out.group_only_greetings = []
    if (out.nickname !== undefined) out.nickname = toText(out.nickname)
    if (out.source !== undefined) out.source = toText(out.source)
    if (out.creator_notes_multilingual !== undefined) {
      out.creator_notes_multilingual = toPlainObject(out.creator_notes_multilingual)
    }
    if (out.assets !== undefined) out.assets = Array.isArray(out.assets) ? out.assets : []
    if (out.extra !== undefined) out.extra = toPlainObject(out.extra)
  } else {
    for (const key of V3_ONLY_KEYS) delete out[key]
  }
  if (out.character_book !== undefined && out.character_book !== null) {
    out.character_book = toPlainObject(out.character_book)
  }
  out.extensions = toPlainObject(out.extensions)
  return out
}

function parseJsonInput(input, what) {
  if (typeof input === 'string' || Buffer.isBuffer(input) || input instanceof Uint8Array) {
    const text = (Buffer.isBuffer(input) ? input : Buffer.from(input)).toString('utf8').replace(/^\uFEFF/, '')
    try {
      return JSON.parse(text)
    } catch (e) {
      throw new Error(`card: ${what} is not valid JSON (${e instanceof Error ? e.message : e})`)
    }
  }
  return input
}

/**
 * Normalize any accepted card input into the frozen envelope shape.
 * @param {object|Buffer|string} input V1 flat object, V2/V3 envelope, or JSON text
 * @returns {{spec:string, spec_version:string, data:object}}
 */
export function normalizeCard(input) {
  const obj = parseJsonInput(input, 'card input')
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    throw new Error('card: expected an object or JSON text')
  }

  if (looksLikeV1Flat(obj)) {
    const data = normalizeData(obj, SPEC_V2)
    return { spec: SPEC_V2, spec_version: SPEC_V2_VERSION, data }
  }

  if ('data' in obj && (typeof obj.data !== 'object' || obj.data === null || Array.isArray(obj.data))) {
    throw new Error('card: envelope has an invalid data field (expected an object)')
  }

  if (obj.data && typeof obj.data === 'object' && !Array.isArray(obj.data)) {
    const rawSpec = typeof obj.spec === 'string' ? obj.spec : ''
    const spec =
      rawSpec === SPEC_V3 || rawSpec === SPEC_V2
        ? rawSpec
        : obj.data.group_only_greetings !== undefined ||
            obj.data.assets !== undefined ||
            obj.data.nickname !== undefined
          ? SPEC_V3
          : SPEC_V2
    const fallbackVersion = spec === SPEC_V3 ? SPEC_V3_VERSION : SPEC_V2_VERSION
    const spec_version =
      typeof obj.spec_version === 'string' && obj.spec_version !== ''
        ? obj.spec_version
        : typeof obj.spec_version === 'number'
          ? String(obj.spec_version)
          : fallbackVersion
    return { spec, spec_version, data: normalizeData(obj.data, spec) }
  }

  // A bare CardData with no envelope at all: treat it as V3 (the superset).
  return { spec: SPEC_V3, spec_version: SPEC_V3_VERSION, data: normalizeData(obj, SPEC_V3) }
}

// ── import ──────────────────────────────────────────────────────────────────

function decodeBase64Json(text, label) {
  const trimmed = text.trim()
  try {
    return JSON.parse(Buffer.from(trimmed, 'base64').toString('utf8'))
  } catch (e) {
    throw new Error(`card: embedded ${label} is not base64 JSON (${e instanceof Error ? e.message : e})`)
  }
}

function baseName(p) {
  const i = p.lastIndexOf('/')
  return i < 0 ? p : p.slice(i + 1)
}

function isDirectoryEntry(name) {
  return name.endsWith('/') || name.startsWith('__MACOSX/')
}

function pickAvatarEntry(entries, assetsMeta) {
  const pngs = entries.filter((e) => isPng(e.data))
  if (pngs.length === 0) return null
  const meta = Array.isArray(assetsMeta) ? assetsMeta : []
  for (const item of meta) {
    if (!item || typeof item !== 'object' || item.type !== 'icon' || typeof item.uri !== 'string') continue
    const uri = item.uri
    const hit = pngs.find((e) => e.name === uri || baseName(e.name) === baseName(uri))
    if (hit) return hit
  }
  const named = pngs.find((e) => /^(icon|avatar|main)\.png$/i.test(baseName(e.name)))
  return named ?? null
}

/**
 * Parse any supported card file.
 * @param {Buffer|Uint8Array|string} buf file bytes (a string is treated as UTF-8 text)
 * @param {string} [filenameHint] original file name (disambiguates odd inputs)
 * @returns {{card:{spec,spec_version,data}, avatarPng:Buffer|null, assets:{name,data}[], source:'png'|'json'|'charx'}}
 */
export function parseCardFile(buf, filenameHint) {
  buf = typeof buf === 'string' ? Buffer.from(buf, 'utf8') : asBuffer(buf)
  const hint = typeof filenameHint === 'string' ? filenameHint.toLowerCase() : ''

  if (isPng(buf)) {
    const chunks = readPngTextChunks(buf)
    // Prefer the V3 chunk, but fall back to the V2 one if -- and only if -- the
    // preferred chunk cannot be decoded. Third-party tools do emit a broken
    // ccv3 next to a perfectly good chara, and refusing the whole file would
    // lose a card we can partly read.
    const order = ['ccv3', 'chara'].filter((k) => chunks[k] !== undefined)
    if (order.length === 0) {
      throw new Error("card: PNG has no 'chara' or 'ccv3' text chunk")
    }
    let lastError = null
    for (const keyword of order) {
      try {
        const card = normalizeCard(decodeBase64Json(chunks[keyword], `${keyword} chunk`))
        return { card, avatarPng: buf, assets: [], source: 'png' }
      } catch (e) {
        lastError = e
      }
    }
    throw lastError
  }

  if (isZip(buf) || hint.endsWith('.charx') || hint.endsWith('.zip')) {
    let entries
    try {
      entries = readZip(buf)
    } catch (e) {
      throw new Error(`card: could not read charx archive (${e instanceof Error ? e.message : e})`)
    }
    const files = entries.filter((e) => !isDirectoryEntry(e.name))
    const cardEntry =
      files.find((e) => e.name.toLowerCase() === 'card.json') ??
      files.find((e) => baseName(e.name).toLowerCase() === 'card.json')
    if (!cardEntry) throw new Error('card: charx archive has no card.json')
    const card = normalizeCard(parseJsonInput(cardEntry.data, 'card.json'))
    const assets = files
      .filter((e) => e !== cardEntry)
      .map((e) => ({ name: e.name, data: e.data }))
    const avatar = pickAvatarEntry(assets, card.data.assets)
    return {
      card,
      avatarPng: avatar ? avatar.data : null,
      assets,
      source: 'charx',
    }
  }

  const card = normalizeCard(parseJsonInput(buf, 'card file'))
  return { card, avatarPng: null, assets: [], source: 'json' }
}

// ── export ──────────────────────────────────────────────────────────────────

function envelopeFor(data, spec) {
  return {
    spec,
    spec_version: spec === SPEC_V3 ? SPEC_V3_VERSION : SPEC_V2_VERSION,
    data: normalizeData(data, spec),
  }
}

function jsonBuffer(value) {
  return Buffer.from(JSON.stringify(value, null, 2), 'utf8')
}

/**
 * Serialize a card.
 * @param {object|Buffer} card CardData or envelope (anything normalizeCard accepts)
 * @param {object} opts
 * @param {'png'|'json'|'charx'} opts.format
 * @param {Buffer} [opts.avatarPng] base PNG for the png format
 * @param {{name:string,data:Buffer}[]} [opts.assets] written verbatim into charx
 * @param {'v2'|'v3'} [opts.spec] JSON format only; PNG always writes both
 * @returns {Buffer}
 */
export function exportCard(card, opts = {}) {
  const normalized = normalizeCard(card)
  const format = opts.format ?? 'json'
  const wantV3 =
    opts.spec === 'v3'
      ? true
      : opts.spec === 'v2'
        ? false
        : normalized.spec === SPEC_V3

  if (format === 'json') {
    return jsonBuffer(envelopeFor(normalized.data, wantV3 ? SPEC_V3 : SPEC_V2))
  }

  if (format === 'png') {
    const base = opts.avatarPng
      ? asBuffer(opts.avatarPng)
      : Buffer.from(PLACEHOLDER_PNG_BASE64, 'base64')
    if (!isPng(base)) throw new Error('card: avatarPng is not a PNG')
    // 'chara' is the V2 view of the card, 'ccv3' the V3 view: readers pick the
    // richest one they understand, and tools that only know V2 stay correct.
    const withChara = writePngTextChunk(
      base,
      'chara',
      jsonBuffer(envelopeFor(normalized.data, SPEC_V2)).toString('base64'),
    )
    return writePngTextChunk(
      withChara,
      'ccv3',
      jsonBuffer(envelopeFor(normalized.data, SPEC_V3)).toString('base64'),
    )
  }

  if (format === 'charx') {
    const entries = [{ name: 'card.json', data: jsonBuffer(envelopeFor(normalized.data, SPEC_V3)) }]
    const assets = opts.assets ?? []
    if (!Array.isArray(assets)) throw new Error('card: opts.assets must be an array')
    const seen = new Set(['card.json'])
    for (const asset of assets) {
      if (!asset || typeof asset.name !== 'string' || !asset.name) {
        throw new Error('card: every charx asset needs a name')
      }
      // Archives are written to disk and re-read by other tools: a '..' segment
      // or a duplicate name is a correctness problem, not just a style one.
      if (asset.name.startsWith('/') || asset.name.split('/').includes('..')) {
        throw new Error(`card: unsafe charx asset name '${asset.name}'`)
      }
      if (seen.has(asset.name)) throw new Error(`card: duplicate charx asset name '${asset.name}'`)
      seen.add(asset.name)
      entries.push({ name: asset.name, data: asset.data === undefined ? Buffer.alloc(0) : asBuffer(asset.data) })
    }
    return writeZip(entries)
  }

  throw new Error(`card: unknown export format '${format}'`)
}

export { SPEC_V2, SPEC_V3, SPEC_V2_VERSION, SPEC_V3_VERSION }
