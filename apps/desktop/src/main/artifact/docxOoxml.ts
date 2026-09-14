import type { DocBlock, DocModel, DocRun } from './officeModel'

// ponytail: minimal OOXML doc writer — jszip + hardcoded styles/numbering. Upgrade when needing images/footnotes/sections.

function xmlEscape(s: string): string {
  s = s.replace(/[\x00-\x08\x0B\x0C\x0E-\x1F]/g, '')
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;')
}

function runXml(run: DocRun): string {
  const t = xmlEscape(run.text)
  // ponytail: rPr omits w:highlight, w:vertAlign, w:shd, theme colors. Upgrade when highlight/vertAlign needed.
  // canonical OOXML order inside w:rPr: rFonts, b, i, u, color, sz, szCs
  let rPr = ''
  if (run.fontFamily) {
    const ff = xmlEscape(run.fontFamily)
    rPr += `<w:rFonts w:ascii="${ff}" w:hAnsi="${ff}" w:eastAsia="${ff}" w:cs="${ff}"/>`
  }
  if (run.bold) rPr += '<w:b/>'
  if (run.italic) rPr += '<w:i/>'
  if (run.underline) rPr += '<w:u w:val="single"/>'
  if (run.color) {
    const hex = String(run.color).replace(/^#/, '').toUpperCase()
    if (/^[0-9A-F]{6}$/.test(hex)) rPr += `<w:color w:val="${hex}"/>`
  }
  if (typeof run.size === 'number' && Number.isFinite(run.size)) {
    const half = Math.max(1, Math.round(run.size * 2))
    rPr += `<w:sz w:val="${half}"/><w:szCs w:val="${half}"/>`
  }
  const rPrXml = rPr ? `<w:rPr>${rPr}</w:rPr>` : ''
  return `<w:r>${rPrXml}<w:t xml:space="preserve">${t}</w:t></w:r>`
}

function runsXml(runs: DocRun[]): string {
  if (!runs || runs.length === 0) return '<w:r><w:t xml:space="preserve"></w:t></w:r>'
  return runs.map(runXml).join('')
}

function blockXml(block: DocBlock): string {
  switch (block.kind) {
    case 'paragraph':
      return `<w:p>${runsXml(block.runs)}</w:p>`
    case 'heading': {
      const lvl = block.level
      return `<w:p><w:pPr><w:pStyle w:val="Heading${lvl}"/></w:pPr>${runsXml(block.runs)}</w:p>`
    }
    case 'listItem': {
      // emits numPr + requires numbering.xml (see below); parseDoc detects list via w:numPr presence
      return `<w:p><w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr></w:pPr>${runsXml(block.runs)}</w:p>`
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
            .map((cellRuns) => {
              const cellContent = cellRuns && cellRuns.length > 0 ? runsXml(cellRuns as DocRun[]) : '<w:r><w:t xml:space="preserve"></w:t></w:r>'
              return `<w:tc><w:tcPr><w:tcW w:w="0" w:type="auto"/></w:tcPr><w:p>${cellContent}</w:p></w:tc>`
            })
            .join('')
          return `<w:tr>${tcs}</w:tr>`
        })
        .join('')
      return `<w:tbl><w:tblPr><w:tblW w:w="0" w:type="auto"/></w:tblPr><w:tblGrid>${gridCols}</w:tblGrid>${trs}</w:tbl>`
    }
    default:
      return `<w:p>${runsXml((block as { runs: DocRun[] }).runs ?? [])}</w:p>`
  }
}

export async function docToDocx(model: DocModel): Promise<Buffer> {
  const { default: JSZip } = await import('jszip')
  const zip = new JSZip()
  // jszip 3.x synthesizes a `dir/` entry for every nested path; OPC writers (Microsoft,
  // openpyxl) emit no directory entries and some phone/web viewers are picky — opt out per part.
  const noFolders = { createFolders: false }

  const blocks = Array.isArray(model?.blocks) ? model.blocks : []
  const bodyInner = blocks.map(blockXml).join('')

  zip.file(
    '[Content_Types].xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/><Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/><Override PartName="/word/numbering.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.numbering+xml"/><Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/></Types>`,
    noFolders,
  )
  zip.file(
    '_rels/.rels',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/></Relationships>`,
    noFolders,
  )
  zip.file(
    'word/_rels/document.xml.rels',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/numbering" Target="numbering.xml"/></Relationships>`,
    noFolders,
  )
  zip.file(
    'word/styles.xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:docDefaults><w:rPrDefault><w:rPr><w:rFonts w:ascii="Calibri" w:hAnsi="Calibri" w:eastAsia="Microsoft YaHei" w:cs="Calibri"/><w:sz w:val="22"/><w:szCs w:val="22"/></w:rPr></w:rPrDefault><w:pPrDefault/></w:docDefaults><w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/><w:qFormat/></w:style><w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:pPr><w:keepNext/><w:keepLines/><w:outlineLvl w:val="0"/></w:pPr><w:rPr><w:b/><w:sz w:val="28"/><w:szCs w:val="28"/></w:rPr></w:style><w:style w:type="paragraph" w:styleId="Heading2"><w:name w:val="heading 2"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:pPr><w:keepNext/><w:keepLines/><w:outlineLvl w:val="1"/></w:pPr><w:rPr><w:b/><w:sz w:val="26"/><w:szCs w:val="26"/></w:rPr></w:style><w:style w:type="paragraph" w:styleId="Heading3"><w:name w:val="heading 3"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:pPr><w:keepNext/><w:keepLines/><w:outlineLvl w:val="2"/></w:pPr><w:rPr><w:b/><w:sz w:val="24"/><w:szCs w:val="24"/></w:rPr></w:style></w:styles>`,
    noFolders,
  )
  zip.file(
    'word/numbering.xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:numbering xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:abstractNum w:abstractNumId="0"><w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="bullet"/><w:lvlText w:val="•"/><w:lvlJc w:val="left"/><w:pPr><w:ind w:left="720" w:hanging="360"/></w:pPr></w:lvl><w:lvl w:ilvl="1"><w:start w:val="1"/><w:numFmt w:val="bullet"/><w:lvlText w:val="○"/><w:lvlJc w:val="left"/><w:pPr><w:ind w:left="1440" w:hanging="360"/></w:pPr></w:lvl></w:abstractNum><w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num></w:numbering>`,
    noFolders,
  )
  zip.file(
    'docProps/core.xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"><dc:creator>Fatiao</dc:creator><cp:revision>1</cp:revision><dcterms:created xsi:type="dcterms:W3CDTF">2026-09-09T00:00:00Z</dcterms:created><dcterms:modified xsi:type="dcterms:W3CDTF">2026-09-09T00:00:00Z</dcterms:modified></cp:coreProperties>`,
    noFolders,
  )
  zip.file(
    'word/document.xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${bodyInner}<w:sectPr><w:pgSz w:w="11906" w:h="16838"/></w:sectPr></w:body></w:document>`,
    noFolders,
  )

  const buf = await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' })
  return Buffer.from(buf)
}
