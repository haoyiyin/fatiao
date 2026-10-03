// kb-node/parse/text.mjs — plain-text family extractors (txt/md/csv/json/yaml/
// ipynb/rtf/html). Self-written, node:* only. No turndown/linkedom/yaml deps.

import { stripTags, normalizeLines, decodeEntities } from './xml.mjs'

/** utf-8 → gb18030 → lossy utf-8, mirroring the retired Python `_decode_bytes`. */
export function decodeBytes(raw) {
  const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw || [])
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buf)
  } catch {
    try {
      return new TextDecoder('gb18030', { fatal: true }).decode(buf)
    } catch {
      return new TextDecoder('utf-8', { fatal: false }).decode(buf)
    }
  }
}

/** RFC4180-ish CSV parser: quoted fields, embedded commas/newlines, "" escape. */
export function parseCsv(text) {
  const rows = []
  let row = []
  let field = ''
  let inQuotes = false
  let i = 0
  const n = text.length
  let started = false
  while (i < n) {
    const ch = text[i]
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') { field += '"'; i += 2; continue }
        inQuotes = false; i++; continue
      }
      field += ch; i++; continue
    }
    if (ch === '"') { inQuotes = true; started = true; i++; continue }
    if (ch === ',' || ch === '\t' || ch === ';' || ch === '|') { row.push(field); field = ''; started = true; i++; continue }
    if (ch === '\r') { i++; continue }
    if (ch === '\n') { row.push(field); rows.push(row); row = []; field = ''; started = false; i++; continue }
    field += ch; started = true; i++
  }
  if (started || field.length || row.length) { row.push(field); rows.push(row) }
  return rows
}

export function readCsv(raw) {
  const text = decodeBytes(raw)
  return parseCsv(text).map((r) => r.map((c) => c.replace(/\s+/g, ' ').trim()).join('\t')).join('\n')
}

/** Collect every string value in a JSON tree, in document order. */
export function collectJsonStrings(value, out) {
  if (typeof value === 'string') { if (value.trim()) out.push(value); return }
  if (Array.isArray(value)) { for (const v of value) collectJsonStrings(v, out); return }
  if (value && typeof value === 'object') {
    for (const k of Object.keys(value)) {
      if (k.trim()) out.push(k)
      collectJsonStrings(value[k], out)
    }
  }
}

export function readJson(raw) {
  const data = JSON.parse(decodeBytes(raw))
  const out = []
  collectJsonStrings(data, out)
  return [...new Set(out)].join('\n')
}

export function readIpynb(raw) {
  const nb = JSON.parse(decodeBytes(raw))
  const parts = []
  for (const cell of nb.cells || []) {
    const src = Array.isArray(cell.source) ? cell.source.join('') : cell.source
    if (src && src.trim()) parts.push(src)
  }
  return parts.join('\n\n')
}

// ── minimal YAML subset ─────────────────────────────────────────────────────
// Supports: comments, `key: value`, nested maps by indentation, `- item` lists,
// quoted scalars and inline `[a, b]` / `{a: b}` flow collections. Emits a
// flattened, indentation-preserving `key: value` listing. Anchors, block scalars
// (| / >) and multi-document streams are out of scope; such input degrades to
// the raw text (never a hard failure) because a knowledge chunk still wants it.
function unquote(s) {
  const t = s.trim()
  if (t.length >= 2 && ((t[0] === '"' && t.endsWith('"')) || (t[0] === "'" && t.endsWith("'")))) return t.slice(1, -1).replace(/''/g, "'")
  return t
}

export function parseYaml(text) {
  const out = []
  const lines = text.replace(/\r\n?/g, '\n').split('\n')
  for (const rawLine of lines) {
    if (!rawLine.trim() || rawLine.trim().startsWith('#')) continue
    const indent = rawLine.match(/^ */)[0].length
    let line = rawLine.trim()
    const hashIdx = line.indexOf(' #')
    if (hashIdx > 0 && !/["']/.test(line)) line = line.slice(0, hashIdx)
    const pad = '  '.repeat(Math.floor(indent / 2))
    if (line.startsWith('- ')) { out.push(`${pad}- ${unquote(line.slice(2))}`); continue }
    if (line === '-') { out.push(`${pad}-`); continue }
    const ci = line.indexOf(': ')
    if (ci > 0) { out.push(`${pad}${line.slice(0, ci).trim()}: ${unquote(line.slice(ci + 2))}`); continue }
    if (line.endsWith(':')) { out.push(`${pad}${line.slice(0, -1).trim()}:`); continue }
    out.push(`${pad}${unquote(line)}`)
  }
  return out.join('\n')
}

export function readYaml(raw) {
  const text = decodeBytes(raw)
  try { return parseYaml(text) } catch { return normalizeLines(text) }
}

// ── RTF ─────────────────────────────────────────────────────────────────────
// Mirrors striprtf's shape: drop control words, honour \par/\line/\tab, decode
// \uN? and \'xx, skip destination groups ({\*\...}) and font/colour tables.
export function rtfToText(rtf) {
  const src = String(rtf || '')
  let out = ''
  let depth = 0
  let skipDepth = -1
  let ucSkip = 1
  let i = 0
  const n = src.length
  while (i < n) {
    const ch = src[i]
    if (ch === '\\') {
      const next = src[i + 1]
      if (next === '\\' || next === '{' || next === '}') { out += next; i += 2; continue }
      if (next === "'") {
        const hex = src.slice(i + 2, i + 4)
        const code = parseInt(hex, 16)
        if (Number.isFinite(code)) out += Buffer.from([code & 0xff]).toString('latin1')
        i += 4; continue
      }
      if (next === '*') { skipDepth = depth; i += 2; continue }
      if (next === 'u') {
        const m = /^\\u(-?\d+)/.exec(src.slice(i))
        if (m) {
          let code = parseInt(m[1], 10)
          if (code < 0) code += 65536
          out += String.fromCharCode(code)
          i += m[0].length
          let skipped = 0
          while (skipped < ucSkip && src[i] === '?') { i++; skipped++ }
          continue
        }
      }
      const word = /^\\([a-zA-Z]+)(-?\d+)? ?/.exec(src.slice(i))
      if (word) {
        const name = word[1]
        if (name === 'par' || name === 'line' || name === 'sect') out += '\n'
        else if (name === 'tab') out += '\t'
        else if (name === 'uc') ucSkip = Math.max(0, parseInt(word[2] || '1', 10))
        else if (name === 'u') { /* handled above */ }
        i += word[0].length
        continue
      }
      i += 2; continue
    }
    if (ch === '{') { depth++; i++; continue }
    if (ch === '}') { if (skipDepth >= 0 && depth <= skipDepth) skipDepth = -1; depth = Math.max(0, depth - 1); i++; continue }
    if (skipDepth >= 0) { i++; continue }
    if (ch === '\n' || ch === '\r') { i++; continue }
    out += ch
    i++
  }
  return normalizeLines(out)
}

export function readRtf(raw) {
  return rtfToText(decodeBytes(raw))
}

export function readHtml(raw) {
  return normalizeLines(stripTags(decodeBytes(raw)))
}

// ── Outlook .msg ────────────────────────────────────────────────────────────
// .msg is an OLE/CFB compound file. There is no stdlib CFB parser and no pure-JS
// CFB reader in the pack's dependency budget, so L2 cannot extract it. Throw an
// explicit KbError rather than returning '' (see lane report: BLOCKER).
export function msgUnsupported() {
  return new Error('msg: OLE/CFB compound-file parsing is not implemented in the pure-Node runtime')
}

export { decodeEntities }
