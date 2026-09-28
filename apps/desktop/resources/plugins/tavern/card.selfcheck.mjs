// tavern card layer selfcheck — plain node, no framework.
//
// Run: node apps/desktop/resources/plugins/tavern/card.selfcheck.mjs
//
// Covers the frozen card contract: PNG text chunk read/write (tEXt + zTXt),
// V1 -> V2 promotion, unknown-field preservation across V2/V3 round trips,
// charx (zip) round trip with assets, and JSON/PNG export -> reparse.

import { deflateRawSync, deflateSync, inflateRawSync, inflateSync } from 'node:zlib'
import assert from 'node:assert/strict'

import { readZip, writeZip } from './core/zip.js'
import {
  isPng,
  readPngTextChunks,
  writePngTextChunk,
  normalizeCard,
  parseCardFile,
  exportCard,
} from './core/card.js'

// ── harness ─────────────────────────────────────────────────────────────────

let pass = 0
let fail = 0

function check(name, fn) {
  try {
    fn()
    pass++
  } catch (e) {
    fail++
    console.error('FAIL:', name, '-', e instanceof Error ? e.message : String(e))
  }
}

// ── fixtures ────────────────────────────────────────────────────────────────

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

// Standard reflected CRC-32, kept independent of card.js on purpose so the test
// would catch a broken crc32 rather than reusing it.
const CRC_TABLE = (() => {
  const t = new Uint32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    t[n] = c >>> 0
  }
  return t
})()
function refCrc32(buf) {
  let c = 0xffffffff
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

function rawChunk(type, data) {
  const len = Buffer.alloc(4)
  len.writeUInt32BE(data.length, 0)
  const typeBuf = Buffer.from(type, 'latin1')
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(refCrc32(Buffer.concat([typeBuf, data])), 0)
  return Buffer.concat([len, typeBuf, data, crc])
}

// A real 1x1 8-bit truecolor PNG (single red pixel), built from scratch.
function makePng() {
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(1, 0)
  ihdr.writeUInt32BE(1, 4)
  ihdr[8] = 8 // bit depth
  ihdr[9] = 2 // color type: truecolor
  const idat = deflateSync(Buffer.from([0x00, 0xff, 0x00, 0x00]))
  return Buffer.concat([
    PNG_SIG,
    rawChunk('IHDR', ihdr),
    rawChunk('IDAT', idat),
    rawChunk('IEND', Buffer.alloc(0)),
  ])
}

const PNG = makePng()

// The same 1x1 PNG pre-encoded as base64 (the fixture the card contract asks
// for: a real image embedded in this file, not downloaded). Asserted equal to
// the constructed one above, so the two paths cannot drift apart.
const PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC'
const PNG_FIXTURE = Buffer.from(PNG_BASE64, 'base64')

const BASE_CARD = {
  name: 'Aria',
  description: 'A curious archivist.',
  personality: 'Warm, precise.',
  scenario: 'The archive at dusk.',
  first_mes: 'The lamps are lit.',
  mes_example: '<START>\n{{user}}: hi\n{{char}}: hello',
  creator_notes: 'Made for testing.',
  system_prompt: 'Stay in character.',
  post_history_instructions: 'Never break character.',
  alternate_greetings: ['A second opening.'],
  tags: ['test', 'archivist'],
  creator: 'selfcheck',
  character_version: '1.2.3',
  group_only_greetings: [],
  extensions: {},
}

const json = (v) => JSON.stringify(v)

// ── a. PNG text chunks: write then read back ────────────────────────────────

check('fixture: embedded base64 PNG and constructed PNG agree', () => {
  assert.deepEqual(PNG_FIXTURE, PNG)
  assert.equal(isPng(PNG_FIXTURE), true)
  assert.equal(PNG.length, 69)
  // Sanity-check the image payload itself: IHDR says 1x1 truecolor and the
  // IDAT stream inflates to one filter byte plus one RGB pixel. PNG's IDAT is
  // zlib-wrapped, so this uses inflateSync (raw deflate is the *ZIP* case).
  assert.equal(PNG.readUInt32BE(16), 1, 'width')
  assert.equal(PNG.readUInt32BE(20), 1, 'height')
  assert.equal(PNG[24], 8, 'bit depth')
  assert.equal(PNG[25], 2, 'color type')
  assert.equal(PNG.toString('latin1', 37, 41), 'IDAT')
  const idatLen = PNG.readUInt32BE(33)
  const idat = PNG.subarray(41, 41 + idatLen)
  assert.deepEqual(inflateSync(idat), Buffer.from([0x00, 0xff, 0x00, 0x00]))
})

check('fixture: the embedded PNG is usable as an avatar', () => {
  const out = exportCard(BASE_CARD, { format: 'png', avatarPng: PNG_FIXTURE })
  const parsed = parseCardFile(out, 'x.png')
  assert.equal(isPng(parsed.avatarPng), true)
  // The whole PNG becomes the avatar; the original image chunks stay intact as
  // a prefix (new text chunks are only ever inserted before IEND).
  const imagePrefix = PNG_FIXTURE.subarray(0, PNG_FIXTURE.length - 12)
  assert.deepEqual(parsed.avatarPng.subarray(0, imagePrefix.length), imagePrefix)
})

check('isPng: accepts real PNG', () => assert.equal(isPng(PNG), true))
check('isPng: rejects JSON bytes', () => assert.equal(isPng(Buffer.from('{"a":1}')), false))
check('isPng: rejects short buffer', () => assert.equal(isPng(Buffer.from([0x89, 0x50])), false))

check('png: write chara/ccv3 then read back', () => {
  const v2 = json({ spec: 'chara_card_v2', spec_version: '2.0', data: { name: 'V2 card' } })
  const v3 = json({ spec: 'chara_card_v3', spec_version: '3.0', data: { name: 'V3 card' } })
  const withChara = writePngTextChunk(PNG, 'chara', Buffer.from(v2).toString('base64'))
  const both = writePngTextChunk(withChara, 'ccv3', Buffer.from(v3).toString('base64'))
  assert.equal(isPng(both), true)

  const chunks = readPngTextChunks(both)
  assert.equal(Buffer.from(chunks.chara, 'base64').toString('utf8'), v2)
  assert.equal(Buffer.from(chunks.ccv3, 'base64').toString('utf8'), v3)

  // Byte-identical image data: only new chunks were appended.
  const ihdrAt = PNG_SIG.length
  const origIhdrLen = PNG.readUInt32BE(ihdrAt)
  assert.equal(both.readUInt32BE(ihdrAt), origIhdrLen)
  assert.equal(both.readUInt32BE(ihdrAt + 4), 0x49484452) // 'IHDR'
})

check('png: chunk CRCs match an independent crc32', () => {
  const out = writePngTextChunk(PNG, 'chara', 'abc')
  let p = PNG_SIG.length
  let sawText = false
  while (p + 8 <= out.length) {
    const len = out.readUInt32BE(p)
    const covered = out.subarray(p + 4, p + 8 + len)
    const want = out.readUInt32BE(p + 8 + len)
    assert.equal(refCrc32(covered), want, 'crc mismatch')
    const type = out.toString('latin1', p + 4, p + 8)
    if (type === 'tEXt') sawText = true
    if (type === 'IEND') break
    p += 12 + len
  }
  assert.equal(sawText, true)
})

check('png: existing keyword is replaced, not duplicated', () => {
  const first = writePngTextChunk(PNG, 'chara', 'old')
  const second = writePngTextChunk(first, 'chara', 'new')
  const chunks = readPngTextChunks(second)
  assert.equal(chunks.chara, 'new')
  assert.equal(second.length, first.length - 'old'.length + 'new'.length)
  let count = 0
  let p = PNG_SIG.length
  while (p + 8 <= second.length) {
    const len = second.readUInt32BE(p)
    if (second.toString('latin1', p + 4, p + 8) === 'tEXt') count++
    p += 12 + len
  }
  assert.equal(count, 1)
})

check('png: IEND stays last', () => {
  const out = writePngTextChunk(PNG, 'chara', 'x')
  const tail = out.subarray(out.length - 12)
  assert.equal(tail.toString('latin1', 4, 8), 'IEND')
})

check('png: non-latin1 text survives via iTXt', () => {
  const text = '角色卡中文 — café ☕'
  const out = writePngTextChunk(PNG, 'chara', text)
  assert.equal(readPngTextChunks(out).chara, text)
})

check('png: bad keyword rejected', () => {
  assert.throws(() => writePngTextChunk(PNG, 'x'.repeat(80), 'v'))
  assert.throws(() => writePngTextChunk(PNG, '', 'v'))
})

check('png: readPngTextChunks rejects non-PNG', () =>
  assert.throws(() => readPngTextChunks(Buffer.from('nope'))))

// ── b. zTXt ─────────────────────────────────────────────────────────────────

check('png: reads zTXt (compressed text chunk)', () => {
  const payload = json({ spec: 'chara_card_v2', spec_version: '2.0', data: { name: 'zipped' } })
  const b64 = Buffer.from(payload).toString('base64')
  const ztxt = rawChunk(
    'zTXt',
    Buffer.concat([Buffer.from('chara\0', 'latin1'), Buffer.from([0]), deflateSync(Buffer.from(b64, 'latin1'))]),
  )
  const combined = Buffer.concat([PNG.subarray(0, PNG.length - 12), ztxt, PNG.subarray(PNG.length - 12)])
  assert.equal(readPngTextChunks(combined).chara, b64)
  assert.equal(parseCardFile(combined, 'card.png').card.data.name, 'zipped')
})

check('png: zTXt and tEXt coexist, mixed keywords', () => {
  const ztxt = rawChunk(
    'zTXt',
    Buffer.concat([Buffer.from('chara\0', 'latin1'), Buffer.from([0]), deflateSync(Buffer.from('from-z'))]),
  )
  const txt = rawChunk('tEXt', Buffer.concat([Buffer.from('ccv3\0', 'latin1'), Buffer.from('from-t')]))
  const combined = Buffer.concat([
    PNG.subarray(0, PNG.length - 12),
    ztxt,
    txt,
    PNG.subarray(PNG.length - 12),
  ])
  const chunks = readPngTextChunks(combined)
  assert.equal(chunks.chara, 'from-z')
  assert.equal(chunks.ccv3, 'from-t')
})

check('png: malformed zTXt is skipped without hiding other chunks', () => {
  const junk = rawChunk('zTXt', Buffer.from('chara\0\x00not-deflate', 'latin1'))
  const txt = rawChunk('zTXt', Buffer.concat([Buffer.from('ccv3\0', 'latin1'), Buffer.from([0]), deflateSync(Buffer.from('ok'))]))
  const combined = Buffer.concat([
    PNG.subarray(0, PNG.length - 12),
    junk,
    txt,
    PNG.subarray(PNG.length - 12),
  ])
  const chunks = readPngTextChunks(combined)
  assert.equal(chunks.chara, undefined)
  assert.equal(chunks.ccv3, 'ok')
})

// ── c. V1 flat -> V2 envelope ───────────────────────────────────────────────

check('normalize: V1 flat promotes to a complete V2 envelope', () => {
  const flat = {
    name: 'Old',
    description: 'desc',
    personality: 'pers',
    scenario: 'scen',
    first_mes: 'hi',
    mes_example: 'ex',
  }
  const out = normalizeCard(flat)
  assert.equal(out.spec, 'chara_card_v2')
  assert.equal(out.spec_version, '2.0')
  assert.deepEqual(Object.keys(out).sort(), ['data', 'spec', 'spec_version'])
  for (const [k, v] of Object.entries(flat)) assert.equal(out.data[k], v, k)
  // Fields absent from V1 come back as the right empty shapes, not undefined.
  assert.deepEqual(out.data.alternate_greetings, [])
  assert.deepEqual(out.data.tags, [])
  assert.equal(out.data.creator_notes, '')
  assert.equal(out.data.system_prompt, '')
  assert.equal(out.data.post_history_instructions, '')
  assert.equal(out.data.creator, '')
  assert.equal(out.data.character_version, '')
  assert.deepEqual(out.data.extensions, {})
})

check('normalize: V1 flat accepts JSON text input', () => {
  const out = normalizeCard(Buffer.from(json({ name: 'FromBuffer', description: 'd' })))
  assert.equal(out.spec, 'chara_card_v2')
  assert.equal(out.data.name, 'FromBuffer')
})

check('normalize: V1-detection survives a lone name field', () => {
  const out = normalizeCard({ name: 'OnlyName' })
  assert.equal(out.spec, 'chara_card_v2')
  assert.equal(out.data.name, 'OnlyName')
  assert.deepEqual(out.data.tags, [])
})

check('normalize: V1 flat plus unknown junk stays V2', () => {
  const out = normalizeCard({ name: 'J', description: 'd', toolJunk: { x: 1 } })
  assert.equal(out.spec, 'chara_card_v2')
  assert.deepEqual(out.data.toolJunk, { x: 1 })
})

check('normalize: a modern bare CardData is not mistaken for V1', () => {
  // 'tags' did not exist in V1, so this must not be downleveled and lose nickname.
  const out = normalizeCard({ name: 'Modern', description: 'd', tags: ['a'], nickname: 'Mod' })
  assert.equal(out.spec, 'chara_card_v3')
  assert.equal(out.data.nickname, 'Mod')
  assert.deepEqual(out.data.tags, ['a'])
})

check('normalize: a bare CardData with extensions keeps them', () => {
  const out = normalizeCard({ name: 'Bare', extensions: { custom: 1 }, extraKey: 'k' })
  assert.equal(out.spec, 'chara_card_v3')
  assert.deepEqual(out.data.extensions, { custom: 1 })
  assert.equal(out.data.extraKey, 'k')
})

check('normalize: V2 envelope keeps its spec_version and fills gaps', () => {
  const out = normalizeCard({ spec: 'chara_card_v2', spec_version: '2.1', data: { name: 'X', tags: 'nope' } })
  assert.equal(out.spec, 'chara_card_v2')
  assert.equal(out.spec_version, '2.1')
  assert.deepEqual(out.data.tags, [])
  assert.equal(out.data.description, '')
})

check('normalize: V3 data gets V3 defaults', () => {
  const out = normalizeCard({ spec: 'chara_card_v3', spec_version: '3.0', data: { name: 'Y' } })
  assert.equal(out.spec, 'chara_card_v3')
  assert.deepEqual(out.data.group_only_greetings, [])
  assert.equal(out.data.nickname, undefined)
})

check('normalize: an unknown spec string is inferred from the data', () => {
  const v3ish = normalizeCard({ spec: 'chara_card_v4', spec_version: '4.0', data: { name: 'Z', nickname: 'N' } })
  assert.equal(v3ish.spec, 'chara_card_v3')
  assert.equal(v3ish.spec_version, '4.0')
  assert.equal(v3ish.data.nickname, 'N')
  const v2ish = normalizeCard({ spec: 'chara_card_v1', data: { name: 'Z' } })
  assert.equal(v2ish.spec, 'chara_card_v2')
  assert.equal(v2ish.spec_version, '2.0')
})

check('normalize: BOM and whitespace tolerated', () => {
  const out = normalizeCard('\uFEFF' + json({ name: 'Bomly', description: 'd' }))
  assert.equal(out.data.name, 'Bomly')
})

check('normalize: garbage input throws', () => {
  assert.throws(() => normalizeCard('not json'))
  assert.throws(() => normalizeCard(null))
  assert.throws(() => normalizeCard(42))
  assert.throws(() => normalizeCard([]))
  assert.throws(() => normalizeCard({ spec: 'chara_card_v2', data: 'nope' }))
  assert.throws(() => normalizeCard({ spec: 'chara_card_v2', data: [] }))
  assert.throws(() => normalizeCard({ spec: 'chara_card_v3', data: null }))
})

// ── d. unknown-field preservation across round trips ────────────────────────

const EXOTIC_DATA = {
  ...BASE_CARD,
  nickname: 'Ari',
  source: ['https://example.com/card.png'],
  creator_notes_multilingual: { zh: '中文备注', en: 'English notes' },
  creation_date: 1700000000,
  modification_date: 1700000123,
  assets: [{ type: 'icon', uri: 'embeded://icon.png', name: 'icon', ext: 'png' }],
  extraKey: { nested: [1, 2, 3], keep: true },
  extra: { unknownTop: 'yes' },
  extensions: { custom: { depth: 3, list: ['a'] }, talkativeness: '0.4' },
  character_book: {
    name: 'Lore',
    entries: [{ keys: ['aria'], content: 'An archivist.', enabled: true }],
  },
}

check('roundtrip: V3 -> export json -> parse keeps every unknown field', () => {
  const input = { spec: 'chara_card_v3', spec_version: '3.0', data: EXOTIC_DATA }
  const round = normalizeCard(exportCard(input, { format: 'json', spec: 'v3' }))
  assert.equal(round.spec, 'chara_card_v3')
  assert.deepEqual(round.data.extensions, EXOTIC_DATA.extensions)
  assert.deepEqual(round.data.extensions.custom, { depth: 3, list: ['a'] })
  assert.deepEqual(round.data.extraKey, EXOTIC_DATA.extraKey)
  assert.deepEqual(round.data.extra, EXOTIC_DATA.extra)
  assert.deepEqual(round.data.creator_notes_multilingual, EXOTIC_DATA.creator_notes_multilingual)
  assert.deepEqual(round.data.assets, EXOTIC_DATA.assets)
  assert.equal(round.data.nickname, 'Ari')
  assert.equal(round.data.creation_date, 1700000000)
  assert.deepEqual(round.data.character_book, EXOTIC_DATA.character_book)
  assert.deepEqual(round.data, normalizeCard({ spec: 'chara_card_v3', spec_version: '3.0', data: EXOTIC_DATA }).data)
})

check('roundtrip: V2 -> export json -> parse keeps unknown fields', () => {
  const input = {
    spec: 'chara_card_v2',
    spec_version: '2.0',
    data: { ...BASE_CARD, extensions: { custom: { keep: 'me' } }, extraKey: 'v2-extra', extra: { unknownTop: 'yes' } },
  }
  const round = normalizeCard(exportCard(input, { format: 'json', spec: 'v2' }))
  assert.equal(round.spec, 'chara_card_v2')
  assert.deepEqual(round.data.extensions.custom, { keep: 'me' })
  assert.equal(round.data.extraKey, 'v2-extra')
  // V2 output must not carry V3-only keys.
  for (const k of ['nickname', 'group_only_greetings', 'assets', 'source']) {
    assert.equal(k in round.data, false, k)
  }
  // ...but `extra` is a Fatiao-level slot, so a V2 downlevel keeps it.
  assert.deepEqual(round.data.extra, { unknownTop: 'yes' })
})

check('normalize: nested objects are copied, not aliased', () => {
  const source = { spec: 'chara_card_v3', spec_version: '3.0', data: { ...BASE_CARD, extensions: { custom: { n: 1 } } } }
  const out = normalizeCard(source)
  out.data.extensions.custom.n = 99
  assert.equal(source.data.extensions.custom.n, 1)
})

check('roundtrip: full data equality through json export/import', () => {
  const input = { spec: 'chara_card_v3', spec_version: '3.0', data: EXOTIC_DATA }
  const round = normalizeCard(exportCard(input, { format: 'json', spec: 'v3' }))
  assert.deepEqual(round.data, normalizeCard(input).data)
})

// ── e. charx ────────────────────────────────────────────────────────────────

check('zip: store round trip with several entries', () => {
  const entries = [
    { name: 'card.json', data: Buffer.from('{"a":1}') },
    { name: 'assets/icon.png', data: PNG },
    { name: 'assets/空 白.txt', data: Buffer.from('你好 world', 'utf8') },
  ]
  const zip = writeZip(entries)
  assert.equal(zip.subarray(0, 4).toString('latin1'), 'PK\x03\x04')
  const back = readZip(zip)
  assert.equal(back.length, 3)
  for (let i = 0; i < entries.length; i++) {
    assert.equal(back[i].name, entries[i].name)
    assert.equal(back[i].method, 0)
    assert.deepEqual(back[i].data, entries[i].data)
  }
})

check('zip: UTF-8 filename flag (bit 11) is set', () => {
  const zip = writeZip([{ name: '卡片/assets/x.bin', data: Buffer.from([1]) }])
  assert.equal(zip.readUInt16LE(6) & 0x0800, 0x0800)
})

check('zip: reads method 8 (deflate) entries', () => {
  const payload = Buffer.from('deflated payload '.repeat(40), 'utf8')
  const compressed = deflateRawSync(payload)
  const name = Buffer.from('data.bin', 'utf8')
  const payloadCrc = refCrc32(payload)

  const local = Buffer.alloc(30)
  local.writeUInt32LE(0x04034b50, 0)
  local.writeUInt16LE(20, 4)
  local.writeUInt16LE(0x0800, 6)
  local.writeUInt16LE(8, 8)
  local.writeUInt32LE(payloadCrc, 14)
  local.writeUInt32LE(compressed.length, 18)
  local.writeUInt32LE(payload.length, 22)
  local.writeUInt16LE(name.length, 26)

  const central = Buffer.alloc(46)
  central.writeUInt32LE(0x02014b50, 0)
  central.writeUInt16LE(20, 4)
  central.writeUInt16LE(20, 6)
  central.writeUInt16LE(0x0800, 8)
  central.writeUInt16LE(8, 10)
  central.writeUInt32LE(payloadCrc, 16)
  central.writeUInt32LE(compressed.length, 20)
  central.writeUInt32LE(payload.length, 24)
  central.writeUInt16LE(name.length, 28)
  const cdOffset = 30 + name.length + compressed.length
  central.writeUInt32LE(0, 42) // local header offset

  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(1, 8)
  eocd.writeUInt16LE(1, 10)
  eocd.writeUInt32LE(46 + name.length, 12)
  eocd.writeUInt32LE(cdOffset, 16)

  const zip = Buffer.concat([local, name, compressed, central, name, eocd])
  const back = readZip(zip)
  assert.equal(back.length, 1)
  assert.equal(back[0].method, 8)
  assert.deepEqual(back[0].data, payload)
})

check('zip: EOCD found with a trailing archive comment', () => {
  const zip = writeZip([{ name: 'a.txt', data: Buffer.from('x') }])
  const withComment = Buffer.concat([zip.subarray(0, zip.length - 2), Buffer.from([0x03, 0x00]), Buffer.from('hey')])
  assert.equal(readZip(withComment)[0].name, 'a.txt')
})

check('zip: rejects non-zip input', () =>
  assert.throws(() => readZip(Buffer.from('definitely not a zip'))))

check('zip: truncated archive throws instead of returning junk', () => {
  const zip = writeZip([{ name: 'a.txt', data: Buffer.from('hello') }])
  assert.throws(() => readZip(zip.subarray(0, zip.length - 40)))
})

check('zip: rejects a non-store, non-deflate method', () => {
  // name 'a.txt' (5 bytes) + data 'x' (1 byte): central directory starts at 36,
  // and the method field sits 10 bytes into each central-directory record.
  const zip = writeZip([{ name: 'a.txt', data: Buffer.from('x') }])
  const cdOffset = 30 + 5 + 1
  assert.equal(zip.readUInt32LE(cdOffset), 0x02014b50, 'expected a central directory header')
  const broken = Buffer.from(zip)
  broken.writeUInt16LE(8, 8)
  broken.writeUInt16LE(14, cdOffset + 10) // LZMA
  assert.throws(() => readZip(broken))
})

check('charx: writeZip -> readZip -> parseCardFile round trip with an asset', () => {
  const card = { spec: 'chara_card_v3', spec_version: '3.0', data: { ...EXOTIC_DATA, assets: [] } }
  const charx = exportCard(card, {
    format: 'charx',
    assets: [{ name: 'assets/portrait.png', data: PNG }],
  })
  assert.equal(charx.subarray(0, 4).toString('latin1'), 'PK\x03\x04')

  const entries = readZip(charx)
  assert.deepEqual(entries.map((e) => e.name), ['card.json', 'assets/portrait.png'])
  assert.deepEqual(entries[1].data, PNG)

  const parsed = parseCardFile(charx, 'Aria.charx')
  assert.equal(parsed.source, 'charx')
  assert.equal(parsed.card.spec, 'chara_card_v3')
  assert.equal(parsed.card.data.name, 'Aria')
  assert.deepEqual(parsed.card.data.extensions, EXOTIC_DATA.extensions)
  assert.equal(parsed.card.data.extraKey.nested[1], 2)
  assert.equal(parsed.assets.length, 1)
  assert.equal(parsed.assets[0].name, 'assets/portrait.png')
  assert.deepEqual(parsed.assets[0].data, PNG)
})

check('charx: detects a source png as avatarPng when assets name it', () => {
  const data = { ...BASE_CARD, assets: [{ type: 'icon', uri: 'embeded://icon.png', name: 'main', ext: 'png' }] }
  const charx = exportCard({ spec: 'chara_card_v3', spec_version: '3.0', data }, {
    format: 'charx',
    assets: [{ name: 'icon.png', data: PNG }],
  })
  const parsed = parseCardFile(charx, 'x.charx')
  assert.notEqual(parsed.avatarPng, null)
  assert.deepEqual(parsed.avatarPng, PNG)
})

check('charx: archive without card.json throws', () => {
  const zip = writeZip([{ name: 'notes.txt', data: Buffer.from('nope') }])
  assert.throws(() => parseCardFile(zip, 'bad.charx'), /card\.json/)
})

check('charx: nested card.json is accepted', () => {
  const zip = writeZip([{ name: 'inner/card.json', data: Buffer.from(json(BASE_CARD)) }])
  assert.equal(parseCardFile(zip, 'x.charx').card.data.name, 'Aria')
})

// ── f. export -> parse ──────────────────────────────────────────────────────

check('export json: reparse keeps name/description and spec', () => {
  const out = exportCard({ spec: 'chara_card_v2', spec_version: '2.0', data: BASE_CARD }, { format: 'json' })
  const parsed = parseCardFile(out, 'Aria.json')
  assert.equal(parsed.source, 'json')
  assert.equal(parsed.avatarPng, null)
  assert.deepEqual(parsed.assets, [])
  assert.equal(parsed.card.data.name, BASE_CARD.name)
  assert.equal(parsed.card.data.description, BASE_CARD.description)
  assert.equal(parsed.card.data.first_mes, BASE_CARD.first_mes)
  assert.equal(parsed.card.spec, 'chara_card_v2')
  const text = out.toString('utf8')
  assert.equal(text.startsWith('{\n  "spec": "chara_card_v2"'), true, 'JSON should be 2-space indented')
  assert.equal(text.includes('\n    "name": "Aria"'), true, 'nested fields should be 4-space indented')
})

check('export json: spec option overrides the input spec', () => {
  const input = { spec: 'chara_card_v2', spec_version: '2.0', data: BASE_CARD }
  assert.equal(parseCardFile(exportCard(input, { format: 'json', spec: 'v3' })).card.spec, 'chara_card_v3')
  const v3input = { spec: 'chara_card_v3', spec_version: '3.0', data: { ...BASE_CARD, nickname: 'N' } }
  const asV2 = parseCardFile(exportCard(v3input, { format: 'json', spec: 'v2' })).card
  assert.equal(asV2.spec, 'chara_card_v2')
  assert.equal('nickname' in asV2.data, false)
})

check('export png: reparse keeps name/description, both chunks present', () => {
  const out = exportCard({ spec: 'chara_card_v3', spec_version: '3.0', data: BASE_CARD }, {
    format: 'png',
    avatarPng: PNG,
  })
  assert.equal(isPng(out), true)
  const chunks = readPngTextChunks(out)
  assert.equal(typeof chunks.chara, 'string')
  assert.equal(typeof chunks.ccv3, 'string')
  assert.equal(JSON.parse(Buffer.from(chunks.chara, 'base64').toString('utf8')).spec, 'chara_card_v2')
  assert.equal(JSON.parse(Buffer.from(chunks.ccv3, 'base64').toString('utf8')).spec, 'chara_card_v3')

  const parsed = parseCardFile(out, 'Aria.png')
  assert.equal(parsed.source, 'png')
  assert.equal(parsed.card.data.name, BASE_CARD.name)
  assert.equal(parsed.card.data.description, BASE_CARD.description)
  // ccv3 wins when both chunks exist.
  assert.equal(parsed.card.spec, 'chara_card_v3')
  assert.equal(parsed.avatarPng.length, out.length)
})

check('export png: re-export replaces chunks rather than stacking them', () => {
  const once = exportCard(BASE_CARD, { format: 'png', avatarPng: PNG })
  const twice = exportCard(BASE_CARD, { format: 'png', avatarPng: once })
  const chunks = readPngTextChunks(twice)
  const v2 = JSON.parse(Buffer.from(chunks.chara, 'base64').toString('utf8'))
  assert.equal(v2.data.name, BASE_CARD.name)
  let textChunks = 0
  let p = PNG_SIG.length
  while (p + 8 <= twice.length) {
    const len = twice.readUInt32BE(p)
    const type = twice.toString('latin1', p + 4, p + 8)
    if (type === 'tEXt' || type === 'zTXt' || type === 'iTXt') textChunks++
    if (type === 'IEND') break
    p += 12 + len
  }
  assert.equal(textChunks, 2)
})

check('export png: works without an avatar (placeholder)', () => {
  const parsed = parseCardFile(exportCard(BASE_CARD, { format: 'png' }), 'x.png')
  assert.equal(parsed.card.data.name, 'Aria')
  assert.equal(isPng(parsed.avatarPng), true)
})

check('export png: rejects a non-PNG avatar', () =>
  assert.throws(() => exportCard(BASE_CARD, { format: 'png', avatarPng: Buffer.from('nope') })))

check('export: unknown format throws', () =>
  assert.throws(() => exportCard(BASE_CARD, { format: 'yaml' })))

check('export charx: unsafe or duplicate asset names are rejected', () => {
  assert.throws(() => exportCard(BASE_CARD, { format: 'charx', assets: [{ name: '../evil', data: Buffer.alloc(0) }] }))
  assert.throws(() => exportCard(BASE_CARD, { format: 'charx', assets: [{ name: '/abs', data: Buffer.alloc(0) }] }))
  assert.throws(() => exportCard(BASE_CARD, { format: 'charx', assets: [{ name: 'card.json', data: Buffer.alloc(0) }] }))
  assert.throws(() =>
    exportCard(BASE_CARD, {
      format: 'charx',
      assets: [
        { name: 'a.bin', data: Buffer.alloc(0) },
        { name: 'a.bin', data: Buffer.alloc(0) },
      ],
    }),
  )
  assert.throws(() => exportCard(BASE_CARD, { format: 'charx', assets: {} }))
  // Missing data is a typo, not a crash: it becomes an empty entry.
  const zip = exportCard(BASE_CARD, { format: 'charx', assets: [{ name: 'a.bin' }] })
  assert.equal(readZip(zip)[1].data.length, 0)
})

check('parse: raw json buffer is accepted', () => {
  const parsed = parseCardFile(Buffer.from(json(BASE_CARD)), 'card.json')
  assert.equal(parsed.source, 'json')
  assert.equal(parsed.card.data.name, 'Aria')
})

check('parse: a .json file with UTF-8 BOM is accepted', () => {
  const parsed = parseCardFile(Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(json(BASE_CARD))]), 'card.json')
  assert.equal(parsed.card.data.name, 'Aria')
})

check('parse: a text JSON string is accepted', () => {
  assert.equal(parseCardFile(json(BASE_CARD), 'card.json').card.data.name, 'Aria')
})

check('parse: an empty or bogus file throws instead of returning junk', () => {
  assert.throws(() => parseCardFile(Buffer.alloc(0)))
  assert.throws(() => parseCardFile(Buffer.from('<!doctype html><html>')))
})

check('parse: a .charx hint on non-zip bytes throws', () =>
  assert.throws(() => parseCardFile(Buffer.from('not a zip at all'), 'x.charx')))

check('parse: png without text chunks reports why', () =>
  assert.throws(() => parseCardFile(PNG, 'plain.png'), /chara/))

check('parse: png with a non-base64 chara chunk throws', () => {
  const bad = writePngTextChunk(PNG, 'chara', '!!! not base64 !!!')
  assert.throws(() => parseCardFile(bad, 'bad.png'))
})

check('parse: a broken ccv3 chunk falls back to a good chara chunk', () => {
  // The chara payload here is a bare CardData (no envelope). normalizeCard
  // promotes it to V3 (the superset) because it carries known non-V1 keys --
  // the point of this check is only that the good chunk is used, not the spec.
  const good = writePngTextChunk(PNG, 'chara', Buffer.from(json(BASE_CARD)).toString('base64'))
  const withBadV3 = writePngTextChunk(good, 'ccv3', 'not-json-at-all')
  const parsed = parseCardFile(withBadV3, 'mixed.png')
  assert.equal(parsed.card.data.name, 'Aria')
  assert.equal(parsed.card.data.first_mes, BASE_CARD.first_mes)
})

check('parse: a good ccv3 chunk wins over a broken chara chunk', () => {
  const v3 = { spec: 'chara_card_v3', spec_version: '3.0', data: BASE_CARD }
  const good = writePngTextChunk(PNG, 'ccv3', Buffer.from(json(v3)).toString('base64'))
  const withBadV2 = writePngTextChunk(good, 'chara', 'not-json-at-all')
  const parsed = parseCardFile(withBadV2, 'mixed.png')
  assert.equal(parsed.card.spec, 'chara_card_v3')
  assert.equal(parsed.card.data.name, 'Aria')
})

check('parse: a png whose only chunk is undecodable throws', () => {
  const bad = writePngTextChunk(PNG, 'ccv3', 'not-json')
  assert.throws(() => parseCardFile(bad, 'bad.png'), /ccv3/)
})

check('zip: written CRCs are correct and independently verified', () => {
  const payload = Buffer.from('checksum me '.repeat(30), 'utf8')
  const zip = writeZip([
    { name: 'a.bin', data: payload },
    { name: 'b.bin', data: Buffer.alloc(0) },
  ])
  // Local header of the first entry starts at 0; CRC lives at offset 14.
  assert.equal(zip.readUInt32LE(14), refCrc32(payload), 'local header CRC')
  const cdOffset = zip.readUInt32LE(zip.length - 22 + 16)
  assert.equal(zip.readUInt32LE(cdOffset), 0x02014b50)
  assert.equal(zip.readUInt32LE(cdOffset + 16), refCrc32(payload), 'central directory CRC')
  assert.equal(zip.readUInt32LE(cdOffset + 24), payload.length, 'uncompressed size')
})

check('zip: a corrupted payload is refused, not returned', () => {
  const zip = writeZip([{ name: 'a.txt', data: Buffer.from('hello world') }])
  const broken = Buffer.from(zip)
  broken[30 + 6 + 0] ^= 0xff // flip a data byte
  assert.throws(() => readZip(broken), /CRC-32 mismatch/)
})

check('zip: an all-zero CRC from a broken writer is refused', () => {
  const zip = writeZip([{ name: 'a.txt', data: Buffer.from('hello world') }])
  const broken = Buffer.from(zip)
  const cdOffset = broken.readUInt32LE(broken.length - 22 + 16)
  broken.writeUInt32LE(0, 14)
  broken.writeUInt32LE(0, cdOffset + 16)
  assert.throws(() => readZip(broken), /zeroed CRC-32/)
})

check('zip: a declared uncompressed size that disagrees is refused', () => {
  // Deflate bombs / lying headers are a classic archive hazard: the reader
  // must not silently return data whose size does not match the header.
  const payload = Buffer.from('inflating more than promised '.repeat(20))
  const compressed = deflateRawSync(payload)
  const name = Buffer.from('bomb.bin', 'utf8')
  const crc = refCrc32(payload)
  const local = Buffer.alloc(30)
  local.writeUInt32LE(0x04034b50, 0)
  local.writeUInt16LE(20, 4)
  local.writeUInt16LE(8, 8)
  local.writeUInt32LE(crc, 14)
  local.writeUInt32LE(compressed.length, 18)
  local.writeUInt32LE(1, 22) // lies: real size is payload.length
  local.writeUInt16LE(name.length, 26)
  const central = Buffer.alloc(46)
  central.writeUInt32LE(0x02014b50, 0)
  central.writeUInt16LE(20, 6)
  central.writeUInt16LE(8, 10)
  central.writeUInt32LE(crc, 16)
  central.writeUInt32LE(compressed.length, 20)
  central.writeUInt32LE(1, 24)
  central.writeUInt16LE(name.length, 28)
  const cdOffset = 30 + name.length + compressed.length
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(1, 8)
  eocd.writeUInt16LE(1, 10)
  eocd.writeUInt32LE(46 + name.length, 12)
  eocd.writeUInt32LE(cdOffset, 16)
  const archive = Buffer.concat([local, name, compressed, central, name, eocd])
  assert.throws(() => readZip(archive), /size mismatch/)
})

check('zip: an empty entry is allowed', () => {
  const zip = writeZip([{ name: 'empty.txt', data: Buffer.alloc(0) }])
  const back = readZip(zip)
  assert.equal(back[0].name, 'empty.txt')
  assert.equal(back[0].data.length, 0)
})

check('zip: entry count limit is enforced', () =>
  assert.throws(() => writeZip(new Array(70_000).fill({ name: 'a', data: Buffer.alloc(0) })), /too many entries/))

check('zip: deflate entries use the raw (headerless) codec', () => {
  const payload = Buffer.from('round trip through zlib')
  assert.deepEqual(inflateRawSync(deflateRawSync(payload)), payload)
  // A zlib-wrapped stream must NOT be fed to inflateRawSync: that is exactly
  // the mistake this module avoids by using raw deflate throughout (and the
  // converse mistake the PNG reader must avoid: PNG's IDAT IS zlib-wrapped).
  assert.throws(() => inflateRawSync(deflateSync(payload)))
  assert.deepEqual(inflateSync(deflateSync(payload)), payload)
})

// ── summary ─────────────────────────────────────────────────────────────────

if (fail === 0) {
  console.log(`OK ${pass} checks`)
} else {
  console.error(`${fail} of ${pass + fail} checks failed`)
  process.exitCode = 1
}
