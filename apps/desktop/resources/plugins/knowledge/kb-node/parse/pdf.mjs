// kb-node/parse/pdf.mjs — self-contained PDF text extractor (common case).
//
// Pure plugin: no pdfjs-dist. We scan the object graph ourselves, resolve page
// /Contents streams, inflate FlateDecode via node:zlib, then walk the content
// stream looking for the text-showing operators. Strings are decoded through a
// font's /ToUnicode CMap when present (covers CID/CJK PDFs), else Latin-1.
//
// Explicitly out of scope: encrypted PDFs, JBIG2/CCITT/JPX images, Type3 fonts,
// XObject /Form recursion, and rendering. A document with (almost) no extractable
// text is treated as a scan; rasterising needs a host renderer we do not ship, so
// callers get E_KB_PARSE_FAILED (recorded as a BLOCKER in the lane report).

import { inflateSync, inflateRawSync } from 'node:zlib'

function inflate(buf) {
  try { return inflateSync(buf) } catch { return inflateRawSync(buf) }
}

// ── content-stream tokenizer ────────────────────────────────────────────────
const WS = new Set([0x00, 0x09, 0x0a, 0x0c, 0x0d, 0x20])
const DELIM = new Set([0x28, 0x29, 0x3c, 0x3e, 0x5b, 0x5d, 0x7b, 0x7d, 0x2f, 0x25])

function hexToBytes(s) {
  const clean = s.replace(/[^0-9a-fA-F]/g, '')
  const out = Buffer.alloc(Math.floor(clean.length / 2))
  for (let i = 0; i < out.length; i++) out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16)
  return out
}

function parseLiteralString(buf, i) {
  // buf[i] === '('
  const out = []
  i++
  let depth = 1
  while (i < buf.length && depth > 0) {
    const c = buf[i]
    if (c === 0x5c) { // backslash
      const n = buf[i + 1]
      if (n === 0x6e) { out.push(0x0a); i += 2; continue }
      if (n === 0x72) { out.push(0x0d); i += 2; continue }
      if (n === 0x74) { out.push(0x09); i += 2; continue }
      if (n === 0x62) { out.push(0x08); i += 2; continue }
      if (n === 0x66) { out.push(0x0c); i += 2; continue }
      if (n === 0x28 || n === 0x29 || n === 0x5c) { out.push(n); i += 2; continue }
      if (n >= 0x30 && n <= 0x37) {
        let oct = ''
        let j = i + 1
        while (j < buf.length && buf[j] >= 0x30 && buf[j] <= 0x37 && oct.length < 3) { oct += String.fromCharCode(buf[j]); j++ }
        out.push(parseInt(oct, 8) & 0xff); i = j; continue
      }
      if (n === 0x0a) { i += 2; continue }
      if (n === 0x0d) { i += n === 0x0a ? 3 : 2; continue }
      out.push(n === undefined ? 0x5c : n); i += 2; continue
    }
    if (c === 0x28) depth++
    if (c === 0x29) { depth--; if (depth === 0) { i++; break } }
    out.push(c)
    i++
  }
  return { bytes: Buffer.from(out), next: i }
}

/** Tokenize a content stream into {type:'str'|'num'|'name'|'op'|'arr'} tokens. */
export function tokenizeContent(buf) {
  const tokens = []
  let i = 0
  const n = buf.length
  const readArray = () => {
    const items = []
    i++ // [
    while (i < n) {
      const c = buf[i]
      if (WS.has(c)) { i++; continue }
      if (c === 0x5d) { i++; break }
      if (c === 0x28) { const r = parseLiteralString(buf, i); items.push({ type: 'str', bytes: r.bytes }); i = r.next; continue }
      if (c === 0x3c) {
        if (buf[i + 1] === 0x3c) { i = skipDict(buf, i); continue }
        const end = buf.indexOf(0x3e, i + 1)
        items.push({ type: 'str', bytes: hexToBytes(buf.toString('latin1', i + 1, end < 0 ? n : end)) })
        i = end < 0 ? n : end + 1; continue
      }
      if (c === 0x2f) { const r = readName(buf, i); items.push({ type: 'name', value: r.value }); i = r.next; continue }
      if ((c >= 0x30 && c <= 0x39) || c === 0x2b || c === 0x2d || c === 0x2e) { const r = readNumber(buf, i); items.push({ type: 'num', value: r.value }); i = r.next; continue }
      i++
    }
    return items
  }
  while (i < n) {
    const c = buf[i]
    if (WS.has(c)) { i++; continue }
    if (c === 0x25) { while (i < n && buf[i] !== 0x0a && buf[i] !== 0x0d) i++; continue }
    if (c === 0x28) { const r = parseLiteralString(buf, i); tokens.push({ type: 'str', bytes: r.bytes }); i = r.next; continue }
    if (c === 0x3c) {
      if (buf[i + 1] === 0x3c) { i = skipDict(buf, i); continue }
      const end = buf.indexOf(0x3e, i + 1)
      tokens.push({ type: 'str', bytes: hexToBytes(buf.toString('latin1', i + 1, end < 0 ? n : end)) })
      i = end < 0 ? n : end + 1; continue
    }
    if (c === 0x5b) { tokens.push({ type: 'arr', items: readArray() }); continue }
    if (c === 0x5d || c === 0x7d) { i++; continue }
    if (c === 0x7b) { i++; continue }
    if (c === 0x2f) { const r = readName(buf, i); tokens.push({ type: 'name', value: r.value }); i = r.next; continue }
    if ((c >= 0x30 && c <= 0x39) || c === 0x2b || c === 0x2d || c === 0x2e) { const r = readNumber(buf, i); tokens.push({ type: 'num', value: r.value }); i = r.next; continue }
    // operator keyword
    let j = i
    while (j < n && !WS.has(buf[j]) && !DELIM.has(buf[j])) j++
    if (j === i) { i++; continue }
    tokens.push({ type: 'op', value: buf.toString('latin1', i, j) })
    i = j
  }
  return tokens
}

function readName(buf, i) {
  let j = i + 1
  while (j < buf.length && !WS.has(buf[j]) && !DELIM.has(buf[j])) j++
  return { value: buf.toString('latin1', i + 1, j), next: j }
}
function readNumber(buf, i) {
  let j = i
  while (j < buf.length && /[0-9+\-.eE]/.test(String.fromCharCode(buf[j]))) j++
  return { value: parseFloat(buf.toString('latin1', i, j)), next: j }
}
function skipDict(buf, i) {
  let depth = 0
  let j = i
  while (j < buf.length) {
    if (buf[j] === 0x3c && buf[j + 1] === 0x3c) { depth++; j += 2; continue }
    if (buf[j] === 0x3e && buf[j + 1] === 0x3e) { depth--; j += 2; if (depth <= 0) return j; continue }
    j++
  }
  return j
}

// ── ToUnicode CMap ──────────────────────────────────────────────────────────
function decodeUtf16BE(bytes) {
  let s = ''
  for (let i = 0; i + 1 < bytes.length; i += 2) s += String.fromCharCode((bytes[i] << 8) | bytes[i + 1])
  return bytes.length % 2 ? s + String.fromCharCode(bytes[bytes.length - 1] << 8) : s
}

export function parseToUnicode(text) {
  const map = new Map()
  const bfchar = /beginbfchar([\s\S]*?)endbfchar/g
  let m
  while ((m = bfchar.exec(text))) {
    const pairRe = /<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>/g
    let p
    while ((p = pairRe.exec(m[1]))) map.set(parseInt(p[1], 16), decodeUtf16BE(hexToBytes(p[2])))
  }
  const bfrange = /beginbfrange([\s\S]*?)endbfrange/g
  while ((m = bfrange.exec(text))) {
    const body = m[1]
    const re = /<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>\s*(?:<([0-9a-fA-F]+)>|\[([\s\S]*?)\])/g
    let r
    while ((r = re.exec(body))) {
      const lo = parseInt(r[1], 16)
      const hi = parseInt(r[2], 16)
      if (r[3] !== undefined) {
        const base = hexToBytes(r[3])
        const baseNum = base.length >= 2 ? (base[0] << 8) | base[1] : base[0]
        for (let c = lo; c <= hi && c - lo < 65536; c++) map.set(c, decodeUtf16BE(Buffer.from([((baseNum + (c - lo)) >> 8) & 0xff, (baseNum + (c - lo)) & 0xff])))
      } else if (r[4] !== undefined) {
        const items = [...r[4].matchAll(/<([0-9a-fA-F]+)>/g)].map((x) => x[1])
        items.forEach((h, k) => map.set(lo + k, decodeUtf16BE(hexToBytes(h))))
      }
    }
  }
  return map
}

function decodeString(bytes, font) {
  if (font && font.toUnicode && font.toUnicode.size) {
    const twoByte = font.twoByte !== false
    let s = ''
    if (twoByte) {
      for (let i = 0; i + 1 < bytes.length; i += 2) {
        const code = (bytes[i] << 8) | bytes[i + 1]
        s += font.toUnicode.get(code) ?? ''
      }
      if (bytes.length % 2) s += font.toUnicode.get(bytes[bytes.length - 1]) ?? ''
    } else {
      for (const b of bytes) s += font.toUnicode.get(b) ?? String.fromCharCode(b)
    }
    return s
  }
  return bytes.toString('latin1')
}

// ── object graph ────────────────────────────────────────────────────────────
function parseObjects(buf) {
  const objects = new Map()
  const latin = buf.toString('latin1')
  const re = /(?:^|[^\d])(\d{1,10})\s+(\d{1,5})\s+obj\b/g
  let m
  const marks = []
  while ((m = re.exec(latin))) {
    const bodyStart = m.index + m[0].length
    marks.push({ num: parseInt(m[1], 10), bodyStart })
  }
  for (let k = 0; k < marks.length; k++) {
    const { num, bodyStart } = marks[k]
    const limit = k + 1 < marks.length ? marks[k + 1].bodyStart : buf.length
    let end = latin.indexOf('endobj', bodyStart)
    if (end < 0 || end > limit) end = limit
    const body = buf.subarray(bodyStart, end)
    const bodyText = body.toString('latin1')
    let stream = null
    const sm = /stream(\r\n|\n|\r)/.exec(bodyText)
    if (sm) {
      const dataStart = sm.index + sm[0].length
      const dictText = bodyText.slice(0, sm.index)
      let dataEnd = bodyText.indexOf('endstream', dataStart)
      if (dataEnd < 0) dataEnd = body.length
      let data = body.subarray(dataStart, dataEnd)
      // strip a single trailing EOL before endstream
      if (data.length && data[data.length - 1] === 0x0a) data = data.subarray(0, data.length - 1)
      if (data.length && data[data.length - 1] === 0x0d) data = data.subarray(0, data.length - 1)
      const filters = /\/Filter\s*(\[[^\]]*\]|\/\w+)/.exec(dictText)
      const fstr = filters ? filters[1] : ''
      if (/FlateDecode/.test(fstr)) {
        try { data = inflate(data) } catch { /* keep raw */ }
      }
      stream = data
      objects.set(num, { num, text: dictText, stream })
      continue
    }
    objects.set(num, { num, text: bodyText, stream })
  }
  // Expand object streams (PDF 1.5+): many modern PDFs keep page objects inside
  // a /Type /ObjStm FlateDecode stream rather than as top-level `N 0 obj` blocks.
  const expanded = []
  for (const obj of objects.values()) {
    if (!obj.stream || !/\/Type\s*\/ObjStm\b/.test(obj.text)) continue
    const nMatch = /\/N\s+(\d+)/.exec(obj.text)
    const firstMatch = /\/First\s+(\d+)/.exec(obj.text)
    if (!nMatch || !firstMatch) continue
    const count = parseInt(nMatch[1], 10)
    const first = parseInt(firstMatch[1], 10)
    const header = obj.stream.subarray(0, first).toString('latin1').trim().split(/\s+/).map(Number)
    for (let k = 0; k < count; k++) {
      const num = header[k * 2]
      const off = header[k * 2 + 1]
      const nextOff = k + 1 < count ? header[(k + 1) * 2 + 1] : obj.stream.length - first
      if (!Number.isFinite(num) || !Number.isFinite(off)) continue
      const body = obj.stream.subarray(first + off, first + nextOff).toString('latin1')
      if (!objects.has(num)) expanded.push([num, { num, text: body, stream: null }])
    }
  }
  for (const [num, obj] of expanded) objects.set(num, obj)
  return objects
}

function dictValue(obj, key, objects) {
  if (!obj) return null
  const re = new RegExp(`/${key}\\s+`)
  const m = re.exec(obj.text)
  if (!m) return null
  let idx = m.index + m[0].length
  // inline dictionary? `<</Font << /F1 5 0 R >> >>`
  if (obj.text[idx] === '<' && obj.text[idx + 1] === '<') {
    let depth = 0
    const start = idx
    while (idx < obj.text.length) {
      if (obj.text[idx] === '<' && obj.text[idx + 1] === '<') { depth++; idx += 2; continue }
      if (obj.text[idx] === '>' && obj.text[idx + 1] === '>') { depth--; idx += 2; if (depth <= 0) break; continue }
      idx++
    }
    return { text: obj.text.slice(start, idx) }
  }
  const ref = /^(\d+)\s+\d+\s+R/.exec(obj.text.slice(idx))
  if (ref) return objects.get(parseInt(ref[1], 10)) || null
  return null
}

function fontForPage(resources, objects) {
  const fonts = {}
  if (!resources) return fonts
  const fm = /\/Font\s*<<([\s\S]*?)>>/.exec(resources.text)
  if (!fm) return fonts
  const re = /\/([^\s/]+)\s+(\d+)\s+\d+\s+R/g
  let m
  while ((m = re.exec(fm[1]))) {
    const fontObj = objects.get(parseInt(m[2], 10))
    if (!fontObj) continue
    const entry = { toUnicode: null, twoByte: /\/Type0/.test(fontObj.text) }
    const tu = /\/ToUnicode\s+(\d+)\s+\d+\s+R/.exec(fontObj.text)
    if (tu) {
      const tuObj = objects.get(parseInt(tu[1], 10))
      if (tuObj && tuObj.stream) entry.toUnicode = parseToUnicode(tuObj.stream.toString('latin1'))
    }
    if (/\/Encoding\s*\/Identity-H/.test(fontObj.text)) entry.twoByte = true
    if (fontObj.stream) entry.toUnicode = parseToUnicode(fontObj.stream.toString('latin1'))
    fonts[m[1]] = entry
  }
  return fonts
}

// ── text extraction per page ────────────────────────────────────────────────
function extractPageText(content, fonts) {
  const tokens = tokenizeContent(content)
  let currentFont = null
  const pieces = []
  const operands = []
  const newline = () => {
    if (pieces.length && pieces[pieces.length - 1] !== '\n') pieces.push('\n')
  }
  const show = (bytes) => {
    pieces.push(decodeString(bytes, currentFont))
  }
  for (const t of tokens) {
    if (t.type !== 'op') { operands.push(t); continue }
    const op = t.value
    if (op === 'Tf') {
      const nameTok = operands[operands.length - 2]
      if (nameTok && nameTok.type === 'name') currentFont = fonts[nameTok.value] || null
    } else if (op === 'Tj') {
      const s = operands[operands.length - 1]
      if (s && s.type === 'str') show(s.bytes)
    } else if (op === "'" || op === '"') {
      const s = operands[operands.length - 1]
      if (s && s.type === 'str') show(s.bytes)
      newline()
    } else if (op === 'TJ') {
      const arr = operands[operands.length - 1]
      if (arr && arr.type === 'arr') for (const item of arr.items) if (item.type === 'str') show(item.bytes)
    } else if (op === 'Td' || op === 'TD' || op === 'T*' || op === 'Tm') {
      // any text-positioning operator starts a fresh line; relative Td/TD operands
      // are not absolute coordinates, so a positional delta is not reliable.
      newline()
    } else if (op === 'ET') {
      newline()
    }
    operands.length = 0
  }
  return pieces.join('').replace(/\n{2,}/g, '\n').trim()
}

/**
 * Extract text from a PDF buffer.
 * @param {Buffer} buf
 * @returns {{ text: string, pages: number, sparsePages: number[], total: number }}
 */
export function extractPdf(buf) {
  if (buf.length < 5 || buf.toString('latin1', 0, 5) !== '%PDF-') {
    throw new Error('pdf: missing %PDF- header')
  }
  const objects = parseObjects(buf)
  const pages = []
  for (const obj of objects.values()) {
    if (obj.stream) continue
    if (!/\/Type\s*\/Page\b/.test(obj.text)) continue
    pages.push(obj)
  }
  // fall back to objects that own a /Contents stream when /Type /Page is absent
  if (!pages.length) {
    for (const obj of objects.values()) {
      if (!obj.stream && /\/Contents\b/.test(obj.text)) pages.push(obj)
    }
  }
  const pageTexts = []
  const sparse = []
  for (const page of pages) {
    const resources = dictValue(page, 'Resources', objects)
    const fonts = fontForPage(resources, objects)
    const contents = []
    const cm = /\/Contents\s*(\[\s*([\s\S]*?)\s*\]|(\d+)\s+\d+\s+R)/.exec(page.text)
    if (cm) {
      if (cm[2] !== undefined) {
        for (const r of cm[2].matchAll(/(\d+)\s+\d+\s+R/g)) {
          const o = objects.get(parseInt(r[1], 10))
          if (o && o.stream) contents.push(o.stream)
        }
      } else if (cm[3] !== undefined) {
        const o = objects.get(parseInt(cm[3], 10))
        if (o && o.stream) contents.push(o.stream)
      }
    }
    const text = contents.map((c) => extractPageText(c, fonts)).join('\n')
    pageTexts.push(text)
    const rounded = text.replace(/\s/g, '').length
    if (rounded < 200) sparse.push(pageTexts.length - 1)
  }
  const total = pageTexts.join('\n').trim()
  return { text: total, pages: pages.length, sparsePages: sparse, total: total.length }
}
