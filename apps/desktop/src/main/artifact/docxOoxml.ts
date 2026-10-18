import type { DocBlock, DocModel, DocRun } from './officeModel'

// ponytail: minimal OOXML doc writer — jszip + hardcoded styles/numbering (bullet numId 1 / ordered numId 2)
// + external hyperlink rels. Upgrade when needing images/footnotes/sections (images are patched in by
// markdownToDocxBuffer, which starts its rIds after the hyperlink rels allocated here — F4 req2).

function xmlEscape(s: string): string {
  s = s.replace(/[\x00-\x08\x0B\x0C\x0E-\x1F]/g, '')
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;')
}

// w:highlight 只接受 16 个命名色（ST_HighlightColor），不能写 #RRGGBB。
const HIGHLIGHT_HEX_TO_NAME: Record<string, string> = {
  '#000000': 'black', '#0000FF': 'blue', '#00FFFF': 'cyan', '#00FF00': 'green', '#FF00FF': 'magenta',
  '#FF0000': 'red', '#FFFF00': 'yellow', '#FFFFFF': 'white', '#000080': 'darkBlue', '#008080': 'darkCyan',
  '#008000': 'darkGreen', '#800080': 'darkMagenta', '#800000': 'darkRed', '#808000': 'darkYellow',
  '#A0A0A0': 'darkGray', '#C0C0C0': 'lightGray',
}

function runXml(run: DocRun, linkRels?: Map<string, string>): string {
  const t = xmlEscape(run.text)
  // ponytail: rPr omits w:shd and theme colors. Upgrade when shading/theme colours are imported.
  // canonical OOXML order inside w:rPr: rFonts, b, i, highlight, u, color, sz, szCs, vertAlign
  let rPr = ''
  if (run.fontFamily) {
    const ff = xmlEscape(run.fontFamily)
    rPr += `<w:rFonts w:ascii="${ff}" w:hAnsi="${ff}" w:eastAsia="${ff}" w:cs="${ff}"/>`
  }
  if (run.bold) rPr += '<w:b/>'
  if (run.italic) rPr += '<w:i/>'
  const highlightName = run.highlight ? HIGHLIGHT_HEX_TO_NAME[String(run.highlight).toUpperCase()] : undefined
  if (highlightName) rPr += `<w:highlight w:val="${highlightName}"/>`
  if (run.underline) rPr += '<w:u w:val="single"/>'
  if (run.color) {
    const hex = String(run.color).replace(/^#/, '').toUpperCase()
    if (/^[0-9A-F]{6}$/.test(hex)) rPr += `<w:color w:val="${hex}"/>`
  }
  if (typeof run.size === 'number' && Number.isFinite(run.size)) {
    const half = Math.max(1, Math.round(run.size * 2))
    rPr += `<w:sz w:val="${half}"/><w:szCs w:val="${half}"/>`
  }
  if (run.vertAlign === 'sub') rPr += '<w:vertAlign w:val="subscript"/>'
  else if (run.vertAlign === 'sup') rPr += '<w:vertAlign w:val="superscript"/>'
  const rPrXml = rPr ? `<w:rPr>${rPr}</w:rPr>` : ''
  const runBody = `<w:r>${rPrXml}<w:t xml:space="preserve">${t}</w:t></w:r>`
  // F4 req2/req3: a linked run is wrapped in w:hyperlink keyed to a resolved external rel. A link without
  // a rel entry (empty/unresolvable destination) stays PLAIN TEXT — never emits r:id="undefined".
  const rId = run.link ? linkRels?.get(run.link) : undefined
  return rId ? `<w:hyperlink r:id="${rId}">${runBody}</w:hyperlink>` : runBody
}

function runsXml(runs: DocRun[], linkRels?: Map<string, string>): string {
  if (!runs || runs.length === 0) return '<w:r><w:t xml:space="preserve"></w:t></w:r>'
  return runs.map((r) => runXml(r, linkRels)).join('')
}

/**
 * rIds for external hyperlink relationships in document order, deduped by URL: rId1=styles,
 * rId2=numbering, links from rId3. markdownToDocxBuffer MUST start its image rIds after this map's
 * size so link and image rels can never collide (F4 req2).
 */
export function collectLinkRels(model: DocModel): Map<string, string> {
  const map = new Map<string, string>()
  const addRuns = (runs: DocRun[] | undefined) => {
    for (const run of runs ?? []) {
      if (run.link && !map.has(run.link)) map.set(run.link, `rId${3 + map.size}`)
    }
  }
  // A cell can hold a nested table, so the walk has to recurse through `cell.blocks` — a link that
  // only exists inside an inner table would otherwise be written with no rel and open as dead text.
  const addBlocks = (blocks: DocBlock[] | undefined): void => {
    for (const block of blocks ?? []) {
      if (block.kind === 'table') {
        for (const row of block.rows ?? []) {
          for (const cell of row ?? []) {
            addRuns(cell?.runs)
            addBlocks(cell?.blocks)
          }
        }
      } else {
        addRuns((block as { runs?: DocRun[] }).runs)
      }
    }
  }
  addBlocks(Array.isArray(model?.blocks) ? model.blocks : [])
  return map
}

function blockXml(block: DocBlock, linkRels?: Map<string, string>): string {
  switch (block.kind) {
    case 'paragraph':
      return `<w:p>${runsXml(block.runs, linkRels)}</w:p>`
    case 'heading': {
      const lvl = block.level
      return `<w:p><w:pPr><w:pStyle w:val="Heading${lvl}"/></w:pPr>${runsXml(block.runs, linkRels)}</w:p>`
    }
    case 'listItem': {
      // F4 req1: ordered → numId 2 (decimal abstractNum 1, lvlText "%1.") / unordered → numId 1 (bullet).
      // parseDoc detects a list by w:numPr presence only (no numFmt resolution) so it cannot tell them
      // apart; convertDocxToMarkdown resolves decimal vs bullet — see docxOoxml.selfcheck 8.
      const numId = block.ordered ? 2 : 1
      return `<w:p><w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="${numId}"/></w:numPr></w:pPr>${runsXml(block.runs, linkRels)}</w:p>`
    }
    case 'table': {
      const rows = block.rows
      if (!rows || rows.length === 0) {
        return `<w:p><w:r><w:t xml:space="preserve"></w:t></w:r></w:p>`
      }
      const colCount = Math.max(...rows.map((r) => r.length), 1)
      const gridCols = Array.from({ length: colCount }, () => '<w:gridCol w:w="2880"/>').join('')
      const trs = rows
        .map((row) => {
          const tcs = row
            .map((cell) => {
              const cellRuns = cell?.runs ?? []
              const cellContent = cellRuns.length > 0 ? runsXml(cellRuns, linkRels) : '<w:r><w:t xml:space="preserve"></w:t></w:r>'
              // 嵌套表必须落在同一个 w:tc 里（Word 的合法形态），否则导出再导入就又拍平一次。
              const nested = (cell?.blocks ?? []).filter((b) => b.kind === 'table').map((b) => blockXml(b, linkRels)).join('')
              return `<w:tc><w:tcPr><w:tcW w:w="0" w:type="auto"/></w:tcPr><w:p>${cellContent}</w:p>${nested}</w:tc>`
            })
            .join('')
          return `<w:tr>${tcs}</w:tr>`
        })
        .join('')
      return `<w:tbl><w:tblPr><w:tblW w:w="0" w:type="auto"/></w:tblPr><w:tblGrid>${gridCols}</w:tblGrid>${trs}</w:tbl>`
    }
    default:
      return `<w:p>${runsXml((block as { runs: DocRun[] }).runs ?? [], linkRels)}</w:p>`
  }
}

// parseDoc renders a footnote/endnote as a trailing paragraph `[脚注 N] text` (the shipped shape the
// markdown card depends on). Writing that text back verbatim made the note a plain body line, so
// export→import silently dropped the reference. Turn those paragraphs back into real
// `w:footnoteReference` runs plus a `word/footnotes.xml` part, keeping the original numeric id.
const NOTE_PARA_RE = /^\[(脚注|尾注) (\d+)\]\s*([\s\S]*)$/

type DocNote = { kind: 'footnote' | 'endnote'; id: number; text: string }

function noteFromBlock(block: DocBlock): DocNote | null {
  if (block.kind !== 'paragraph') return null
  const text = (block.runs ?? []).map((r) => r.text).join('')
  const m = NOTE_PARA_RE.exec(text)
  if (!m) return null
  return { kind: m[1] === '脚注' ? 'footnote' : 'endnote', id: Number(m[2]), text: m[3] }
}

function noteRunsXml(note: DocNote): string {
  const tag = note.kind === 'footnote' ? 'footnoteReference' : 'endnoteReference'
  return `<w:p><w:r><w:rPr><w:rStyle w:val="NoteReference"/></w:rPr><w:${tag} w:id="${note.id}"/></w:r></w:p>`
}

function notePartXml(noteTag: 'footnote' | 'endnote', notes: DocNote[]): string {
  const NS = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"'
  const sep = (id: number, type: 'separator' | 'continuationSeparator') =>
    `<w:${noteTag} w:type="${type}" w:id="${id}"><w:p><w:pPr><w:spacing w:after="0" w:line="240" w:lineRule="auto"/></w:pPr><w:r><w:${type === 'separator' ? 'separator' : 'continuationSeparator'}/></w:r></w:p></w:${noteTag}>`
  const body = notes
    .map((n) => `<w:${noteTag} w:id="${n.id}"><w:p><w:pPr><w:pStyle w:val="NoteText"/></w:pPr><w:r><w:rPr><w:rStyle w:val="NoteReference"/></w:rPr><w:${noteTag}Ref/></w:r><w:r><w:t xml:space="preserve"> ${xmlEscape(n.text)}</w:t></w:r></w:p></w:${noteTag}>`)
    .join('')
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:${noteTag}s ${NS}>${sep(-1, 'separator')}${sep(0, 'continuationSeparator')}${body}</w:${noteTag}s>`
}

export async function docToDocx(model: DocModel): Promise<Buffer> {
  const { default: JSZip } = await import('jszip')
  const zip = new JSZip()
  // jszip 3.x synthesizes a `dir/` entry for every nested path; OPC writers (Microsoft,
  // openpyxl) emit no directory entries and some phone/web viewers are picky — opt out per part.
  const noFolders = { createFolders: false }

  const blocks = Array.isArray(model?.blocks) ? model.blocks : []
  const linkRels = collectLinkRels(model)
  const footnotes: DocNote[] = []
  const endnotes: DocNote[] = []
  const bodyInner = blocks
    .map((b) => {
      const note = noteFromBlock(b)
      if (!note) return blockXml(b, linkRels)
      ;(note.kind === 'footnote' ? footnotes : endnotes).push(note)
      return noteRunsXml(note)
    })
    .join('')

  zip.file(
    '[Content_Types].xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/><Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/><Override PartName="/word/numbering.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.numbering+xml"/><Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/>${footnotes.length ? '<Override PartName="/word/footnotes.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.footnotes+xml"/>' : ''}${endnotes.length ? '<Override PartName="/word/endnotes.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.endnotes+xml"/>' : ''}</Types>`,
    noFolders,
  )
  zip.file(
    '_rels/.rels',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/></Relationships>`,
    noFolders,
  )
  // External hyperlink relationships for collected run links (rId3+; TargetMode="External" per F4 req2).
  const linkRelXml = [...linkRels]
    .map(([url, id]) => `<Relationship Id="${id}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" Target="${xmlEscape(url)}" TargetMode="External"/>`)
    .join('')
  zip.file(
    'word/_rels/document.xml.rels',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/numbering" Target="numbering.xml"/>${linkRelXml}${footnotes.length ? '<Relationship Id="rIdFn" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/footnotes" Target="footnotes.xml"/>' : ''}${endnotes.length ? '<Relationship Id="rIdEn" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/endnotes" Target="endnotes.xml"/>' : ''}</Relationships>`,
    noFolders,
  )
  zip.file(
    'word/styles.xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:docDefaults><w:rPrDefault><w:rPr><w:rFonts w:ascii="Calibri" w:hAnsi="Calibri" w:eastAsia="Microsoft YaHei" w:cs="Calibri"/><w:sz w:val="22"/><w:szCs w:val="22"/></w:rPr></w:rPrDefault><w:pPrDefault/></w:docDefaults><w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/><w:qFormat/></w:style><w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:pPr><w:keepNext/><w:keepLines/><w:outlineLvl w:val="0"/></w:pPr><w:rPr><w:b/><w:sz w:val="28"/><w:szCs w:val="28"/></w:rPr></w:style><w:style w:type="paragraph" w:styleId="Heading2"><w:name w:val="heading 2"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:pPr><w:keepNext/><w:keepLines/><w:outlineLvl w:val="1"/></w:pPr><w:rPr><w:b/><w:sz w:val="26"/><w:szCs w:val="26"/></w:rPr></w:style><w:style w:type="paragraph" w:styleId="Heading3"><w:name w:val="heading 3"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:pPr><w:keepNext/><w:keepLines/><w:outlineLvl w:val="2"/></w:pPr><w:rPr><w:b/><w:sz w:val="24"/><w:szCs w:val="24"/></w:rPr></w:style></w:styles>`,
    noFolders,
  )
  zip.file(
    'word/numbering.xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:numbering xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:abstractNum w:abstractNumId="0"><w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="bullet"/><w:lvlText w:val="•"/><w:lvlJc w:val="left"/><w:pPr><w:ind w:left="720" w:hanging="360"/></w:pPr></w:lvl><w:lvl w:ilvl="1"><w:start w:val="1"/><w:numFmt w:val="bullet"/><w:lvlText w:val="○"/><w:lvlJc w:val="left"/><w:pPr><w:ind w:left="1440" w:hanging="360"/></w:pPr></w:lvl></w:abstractNum><w:abstractNum w:abstractNumId="1"><w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="decimal"/><w:lvlText w:val="%1."/><w:lvlJc w:val="left"/><w:pPr><w:ind w:left="720" w:hanging="360"/></w:pPr></w:lvl><w:lvl w:ilvl="1"><w:start w:val="1"/><w:numFmt w:val="decimal"/><w:lvlText w:val="%2."/><w:lvlJc w:val="left"/><w:pPr><w:ind w:left="1440" w:hanging="360"/></w:pPr></w:lvl></w:abstractNum><w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num><w:num w:numId="2"><w:abstractNumId w:val="1"/></w:num></w:numbering>`,
    noFolders,
  )
  zip.file(
    'docProps/core.xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"><dc:creator>Fatiao</dc:creator><cp:revision>1</cp:revision><dcterms:created xsi:type="dcterms:W3CDTF">2026-09-09T00:00:00Z</dcterms:created><dcterms:modified xsi:type="dcterms:W3CDTF">2026-09-09T00:00:00Z</dcterms:modified></cp:coreProperties>`,
    noFolders,
  )
  if (footnotes.length) zip.file('word/footnotes.xml', notePartXml('footnote', footnotes), noFolders)
  if (endnotes.length) zip.file('word/endnotes.xml', notePartXml('endnote', endnotes), noFolders)
  zip.file(
    'word/document.xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><w:body>${bodyInner}<w:sectPr><w:pgSz w:w="11906" w:h="16838"/></w:sectPr></w:body></w:document>`,
    noFolders,
  )

  void notePartXml
  const buf = await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' })
  return Buffer.from(buf)
}
