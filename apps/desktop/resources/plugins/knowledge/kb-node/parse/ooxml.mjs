// kb-node/parse/ooxml.mjs — ZIP+XML text extractors for docx/pptx/xlsx/xlsm/epub.
//
// Pure plugin rules: node:* + pack-relative only, so jszip/exceljs/linkedom are
// out. The ZIP reader is ours (zip.mjs) and the XML scanning is a tiny helper
// (xml.mjs). Output mirrors the retired Python handlers closely enough for
// embedding: paragraphs / slides / rows / spine order.

import { findElements, getAttr, decodeEntities, stripTags, normalizeLines } from './xml.mjs'

function textOfRuns(xml, localName) {
  return findElements(xml, localName).map((el) => decodeEntities(el.text)).join('')
}

/** docx: word/document.xml, w:t runs grouped by w:p (tables are w:p too). */
export function extractDocx(zip) {
  const xml = zip.read('word/document.xml')
  if (!xml) throw new Error('docx: word/document.xml missing')
  const src = xml.toString('utf8')
  const lines = []
  for (const p of findElements(src, 'p')) {
    let inner = p.text
      .replace(/<w:tab\b[^>]*\/?>/g, '\t')
      .replace(/<w:(?:br|cr)\b[^>]*\/?>/g, '\n')
      .replace(/<w:noBreakHyphen\b[^>]*\/?>/g, '-')
    inner = textOfRuns(inner, 't')
    for (const line of inner.replace(/\r\n?/g, '\n').split('\n')) {
      const trimmed = line.replace(/\t/g, ' ').replace(/[ \u00a0]+/g, ' ').trimEnd()
      if (trimmed.length) lines.push(trimmed)
    }
  }
  return lines.join('\n')
}

/** pptx: ppt/slides/slideN.xml, a:t runs in slide-number order. */
export function extractPptx(zip) {
  const slides = zip.names
    .filter((n) => /^ppt\/slides\/slide\d+\.xml$/.test(n))
    .sort((a, b) => parseInt(a.match(/(\d+)/)[1], 10) - parseInt(b.match(/(\d+)/)[1], 10))
  if (!slides.length) throw new Error('pptx: no slides found')
  const out = []
  slides.forEach((name, i) => {
    const src = zip.read(name).toString('utf8')
    const paragraphs = []
    for (const p of findElements(src, 'p')) {
      const text = textOfRuns(p.text, 't')
      if (text.trim()) paragraphs.push(text.trim())
    }
    out.push(`--- Slide ${i + 1} ---`)
    if (paragraphs.length) out.push(paragraphs.join('\n'))
  })
  return out.join('\n')
}

function sharedStrings(zip) {
  const buf = zip.read('xl/sharedStrings.xml')
  if (!buf) return []
  const src = buf.toString('utf8')
  return findElements(src, 'si').map((si) => textOfRuns(si.text, 't'))
}

function sheetFiles(zip) {
  const names = zip.names.filter((n) => /^xl\/worksheets\/sheet[^/]*\.xml$/.test(n))
  let wb = null
  let rels = null
  try {
    const wbBuf = zip.read('xl/workbook.xml')
    if (wbBuf) wb = wbBuf.toString('utf8')
  } catch { wb = null }
  try {
    const relBuf = zip.read('xl/_rels/workbook.xml.rels')
    if (relBuf) rels = relBuf.toString('utf8')
  } catch { rels = null }
  const relMap = new Map()
  if (rels) {
    for (const r of findElements(rels, 'Relationship')) {
      const id = getAttr(r.attrs, 'Id')
      const target = getAttr(r.attrs, 'Target')
      if (id && target) relMap.set(id, target)
    }
  }
  if (wb) {
    const ordered = []
    for (const sheet of findElements(wb, 'sheet')) {
      const name = getAttr(sheet.attrs, 'name') || `Sheet${ordered.length + 1}`
      const rid = getAttr(sheet.attrs, 'r:id') || getAttr(sheet.attrs, 'id')
      let target = rid ? relMap.get(rid) : null
      let full = null
      if (target) {
        full = target.replace(/^\//, '')
        if (!full.includes('/')) full = `xl/${full}`
        else if (/^worksheets\//.test(full)) full = `xl/${full}`
        if (!zip.has(full)) full = null
      }
      ordered.push({ name, file: full || names[ordered.length] || null })
    }
    const valid = ordered.filter((s) => s.file)
    if (valid.length) return valid
  }
  return names.sort().map((n, i) => ({ name: `Sheet${i + 1}`, file: n }))
}

/** xlsx / xlsm: sharedStrings + worksheet cells (shared + inline strings). */
export function extractXlsx(zip) {
  const strings = sharedStrings(zip)
  const sheets = sheetFiles(zip)
  if (!sheets.length) throw new Error('xlsx: no worksheets found')
  const out = []
  for (const sheet of sheets) {
    const buf = zip.read(sheet.file)
    if (!buf) continue
    const src = buf.toString('utf8')
    out.push(`=== ${sheet.name} ===`)
    const rows = []
    for (const row of findElements(src, 'row')) {
      const cells = []
      for (const c of findElements(row.text, 'c')) {
        const type = getAttr(c.attrs, 't')
        let value = ''
        if (type === 'inlineStr') {
          value = textOfRuns(c.text, 't')
        } else {
          const v = findElements(c.text, 'v')[0]
          if (v) {
            const raw = decodeEntities(v.text)
            if (type === 's') value = strings[parseInt(raw, 10)] ?? ''
            else if (type === 'b') value = raw === '1' ? 'TRUE' : 'FALSE'
            else value = raw
          }
        }
        cells.push(value.replace(/\s+/g, ' ').trim())
      }
      rows.push(cells.join('\t'))
    }
    out.push(rows.join('\n'))
  }
  return out.join('\n')
}

/** epub: META-INF/container.xml -> OPF spine -> xhtml text in spine order. */
export function extractEpub(zip) {
  const container = zip.read('META-INF/container.xml')
  if (!container) throw new Error('epub: META-INF/container.xml missing')
  const rootfile = findElements(container.toString('utf8'), 'rootfile')[0]
  const opfPath = rootfile ? getAttr(rootfile.attrs, 'full-path') : null
  if (!opfPath || !zip.has(opfPath)) throw new Error('epub: OPF not found')
  const opf = zip.read(opfPath).toString('utf8')
  const baseDir = opfPath.includes('/') ? opfPath.slice(0, opfPath.lastIndexOf('/') + 1) : ''
  const manifest = new Map()
  for (const item of findElements(opf, 'item')) {
    const id = getAttr(item.attrs, 'id')
    const href = getAttr(item.attrs, 'href')
    if (id && href) manifest.set(id, href)
  }
  const spine = findElements(opf, 'itemref').map((r) => getAttr(r.attrs, 'idref')).filter(Boolean)
  const docs = spine.length ? spine : [...manifest.keys()]
  const parts = []
  for (const idref of docs) {
    const href = manifest.get(idref)
    if (!href) continue
    let full = decodeURIComponent(href).replace(/^\.\//, '')
    if (baseDir) full = baseDir + full
    if (!zip.has(full)) continue
    const text = normalizeLines(stripTags(zip.read(full).toString('utf8')))
    if (text) parts.push(text)
  }
  if (!parts.length) throw new Error('epub: no readable spine documents')
  return parts.join('\n\n')
}

/**
 * Dispatch a ZIP-based OOXML/EPUB input by extension.
 * @param {import('./zip.mjs').readZip extends Function ? any : any} zip
 * @param {string} ext
 */
export function extractZipFormat(zip, ext) {
  switch (ext) {
    case 'docx': return extractDocx(zip)
    case 'pptx': return extractPptx(zip)
    case 'xlsx':
    case 'xlsm': return extractXlsx(zip)
    case 'epub': return extractEpub(zip)
    default: throw new Error(`no zip extractor for .${ext}`)
  }
}
