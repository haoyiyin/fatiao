import { readFileSync } from 'fs'

const SINGLE_IMAGE_LIMIT = 4 * 1024 * 1024 // 4MB
const TOTAL_INLINE_LIMIT = 24 * 1024 * 1024 // 24MB

const MIME_FOR_EXT: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  bmp: 'image/bmp',
  webp: 'image/webp',
  svg: 'image/svg+xml',
}

function mimeForExt(ext: string): string | null {
  return MIME_FOR_EXT[ext.toLowerCase()] ?? null
}

export type ConvertToMdResult = {
  ok: boolean
  content: string // markdown
  warnings: string[]
  droppedCount: number // unsupported structures discarded
  droppedSheets?: string[] // always []
  imagesInlined: number
  imagesSkipped: number
  reason?: string
}

function xmlEscapeMd(text: string): string {
  // minimal; markdown itself not escaped here — raw text preserved
  return text
}

function headingLevel(styleVal: string): 1 | 2 | 3 | null {
  const low = styleVal.toLowerCase().trim()
  if (/(?:^|\s|heading|title|标题)h?\s*1\s*$/.test(low) || low === '1' || low === 'h1') return 1
  if (/(?:^|\s|heading|title|标题)h?\s*2\s*$/.test(low) || low === '2' || low === 'h2') return 2
  if (/(?:^|\s|heading|title|标题)h?\s*3\s*$/.test(low) || low === '3' || low === 'h3') return 3
  if (low.includes('heading1') || low.includes('heading 1')) return 1
  if (low.includes('heading2') || low.includes('heading 2')) return 2
  if (low.includes('heading3') || low.includes('heading 3')) return 3
  if (low.includes('标题1') || low.includes('标题 1')) return 1
  if (low.includes('标题2') || low.includes('标题 2')) return 2
  if (low.includes('标题3') || low.includes('标题 3')) return 3
  return null
}

function isOn(val: string | null): boolean {
  if (val == null || val.trim() === '') return true
  const v = val.trim().toLowerCase()
  return v === '1' || v === 'true' || v === 'on'
}

function formatRun(text: string, bold: boolean, italic: boolean, strike: boolean, code: boolean, underline: boolean): string {
  // ponytail: underline has no standard md; keep as plain (not __ to avoid confusion with bold). Upgrade when underline needs <u> in md+html.
  let t = text
  // escape markdown special chars inside code?
  if (code) return `\`${t.replace(/`/g, '\\`')}\``
  // A delimiter only opens/closes when it hugs the text, so boundary whitespace moves outside:
  // `<w:t>Bold </w:t>` bold must render as `**Bold** `, never `**Bold **` (the latter prints the
  // markers literally and stops emphasising the following runs as well).
  const m = /^(\s*)([\s\S]*?)(\s*)$/.exec(t)
  const lead = m ? m[1] : ''
  const core = m ? m[2] : t
  const trail = m ? m[3] : ''
  if (core === '') return t
  t = core
  if (bold && italic) t = `***${t}***`
  else if (bold) t = `**${t}**`
  else if (italic) t = `*${t}*`
  if (strike) t = `~~${t}~~`
  // underline dropped intentionally (no md equiv)
  void underline
  return lead + t + trail
}

function mdTable(rows: string[][]): string {
  if (rows.length === 0) return ''
  // escape pipe and normalize
  const esc = (s: string) => s.replace(/\|/g, '\\|').replace(/\n/g, ' ')
  // gridSpan / short rows: markdown needs one cell per logical column, so the width is the widest
  // row and every other row is padded with empty cells (never truncated to the first row)
  const width = rows.reduce((w, r) => Math.max(w, r.length), 0)
  const cell = (r: string[], idx: number) => esc(r[idx] ?? '')
  const lines: string[] = []
  lines.push(`| ${Array.from({ length: width }, (_, i) => cell(rows[0], i)).join(' | ')} |`)
  lines.push(`| ${Array.from({ length: width }, () => '---').join(' | ')} |`)
  for (let i = 1; i < rows.length; i++) {
    const r = rows[i]
    lines.push(`| ${Array.from({ length: width }, (_, idx) => cell(r, idx)).join(' | ')} |`)
  }
  return lines.join('\n')
}

async function loadZip(abs: string): Promise<import('jszip')> {
  const buf = readFileSync(abs)
  const { default: JSZipCtor } = await import('jszip')
  return (JSZipCtor as unknown as { loadAsync(b: Buffer): Promise<import('jszip')> }).loadAsync(buf) as unknown as Promise<import('jszip')>
}

/** Resolve a rel Target against word/ (rels targets are relative to the part's folder). */
function resolveWordTarget(t: string): string {
  const out: string[] = []
  for (const seg of ('word/' + t.replace(/\\/g, '/').replace(/^\//, '')).split('/')) {
    if (seg === '' || seg === '.') continue
    if (seg === '..') { out.pop(); continue }
    out.push(seg)
  }
  return out.join('/')
}

function localName(el: Element): string {
  const t = ((el as unknown as { localName?: string }).localName ?? (el as unknown as { tagName?: string }).tagName ?? '') as string
  const idx = t.indexOf(':')
  return idx >= 0 ? t.slice(idx + 1) : t
}
function getAttr(el: Element, name: string): string | null {
  // linkedom keeps prefix in attr names, so check both
  const attrs = (el as unknown as { attributes?: ArrayLike<{ name?: string; value?: string | null } | null> }).attributes
  if (attrs) {
    for (let i = 0; i < attrs.length; i++) {
      const a = attrs[i]
      if (!a) continue
      const qn = a.name ?? ''
      if (qn === name || qn.endsWith(':' + name)) return a.value ?? null
    }
  }
  return el.getAttribute(name)
}

export async function convertDocxToMarkdown(abs: string): Promise<ConvertToMdResult> {
  try {
    const zip = await loadZip(abs)
    const file = (zip as unknown as { file: (n: string) => { async: (t: string) => Promise<string | Buffer> } | null }).file('word/document.xml')
    if (!file) return { ok: false, content: '', warnings: ['word/document.xml 缺失'], droppedCount: 0, droppedSheets: [], imagesInlined: 0, imagesSkipped: 0, reason: 'word/document.xml 缺失' }
    const xml = await file.async('string') as string
    const { DOMParser } = await import('linkedom')
    const doc = new DOMParser().parseFromString(xml, 'text/xml') as unknown as Document

    // rels for images
    const relMap = new Map<string, string>()
    // header/footer parts are addressed only through the rels (their names are arbitrary)
    const hfTargets: string[] = []
    // footnotes/endnotes parts are addressed only through the rels as well
    const noteTargets: { kind: 'footnotes' | 'endnotes'; target: string }[] = []
    const relsFile = (zip as unknown as { file: (n: string) => { async: (t: string) => Promise<string> } | null }).file('word/_rels/document.xml.rels')
    if (relsFile) {
      try {
        const relsXml = await relsFile.async('string') as string
        const rDoc = new DOMParser().parseFromString(relsXml, 'text/xml') as unknown as Document
        const rels = rDoc.getElementsByTagName('Relationship')
        for (let i = 0; i < rels.length; i++) {
          const el = rels[i] as unknown as Element
          const id = el.getAttribute('Id') ?? getAttr(el, 'Id')
          const target = el.getAttribute('Target') ?? getAttr(el, 'Target')
          if (id && target) relMap.set(id, target)
          const type = el.getAttribute('Type') ?? getAttr(el, 'Type') ?? ''
          if (target && /\/(?:header|footer)$/i.test(type)) hfTargets.push(target)
          if (target && /\/footnotes$/i.test(type)) noteTargets.push({ kind: 'footnotes', target })
          if (target && /\/endnotes$/i.test(type)) noteTargets.push({ kind: 'endnotes', target })
        }
      } catch {}
    }

    // numbering.xml: w:numId -> w:abstractNumId, and w:abstractNumId + ilvl -> w:numFmt val
    const numIdToAbstract = new Map<string, string>()
    const abstractNumFmt = new Map<string, string>() // `${abstractNumId}|${ilvl}` -> numFmt val
    const numOverrideFmt = new Map<string, string>() // `${numId}|${ilvl}` from w:num > w:lvlOverride > w:lvl
    const abstractStyleLink = new Map<string, string>() // abstractNumId -> styleId (w:abstractNum > w:styleLink)
    const abstractNumStyleLink = new Map<string, string>() // abstractNumId -> styleId (w:abstractNum > w:numStyleLink)
    const styleNumId = new Map<string, string>() // numbering styleId -> numId (styles.xml)
    try {
      const numFile = (zip as unknown as { file: (n: string) => { async: (t: string) => Promise<string> } | null }).file('word/numbering.xml')
      if (numFile) {
        const numXml = await numFile.async('string') as string
        const nDoc = new DOMParser().parseFromString(numXml, 'text/xml') as unknown as Document
        const nums = nDoc.getElementsByTagName('w:num')
        for (let i = 0; i < nums.length; i++) {
          const el = nums[i] as unknown as Element
          const numId = getAttr(el, 'numId')
          const absEl = el.getElementsByTagName('w:abstractNumId')[0] as unknown as Element | undefined
          const absId = absEl ? getAttr(absEl, 'val') : null
          if (numId && absId) numIdToAbstract.set(numId, absId)
          if (!numId) continue
          // w:num > w:lvlOverride > w:lvl > w:numFmt: per-(numId, ilvl) override beats the abstract level
          const overrides = el.getElementsByTagName('w:lvlOverride')
          for (let oi = 0; oi < overrides.length; oi++) {
            const ovEl = overrides[oi] as unknown as Element
            const ovIlvl = getAttr(ovEl, 'ilvl')
            const ovLvl = ovEl.getElementsByTagName('w:lvl')[0] as unknown as Element | undefined
            if (!ovLvl) continue // startOverride-only override: format still comes from the abstract
            const ovIlvlEff = ovIlvl ?? getAttr(ovLvl, 'ilvl')
            const ovFmtEl = ovLvl.getElementsByTagName('w:numFmt')[0] as unknown as Element | undefined
            const ovFmt = ovFmtEl ? getAttr(ovFmtEl, 'val') : null
            if (ovIlvlEff != null && ovFmt) numOverrideFmt.set(`${numId}|${ovIlvlEff}`, ovFmt)
          }
        }
        const absNums = nDoc.getElementsByTagName('w:abstractNum')
        for (let i = 0; i < absNums.length; i++) {
          const el = absNums[i] as unknown as Element
          const absId = getAttr(el, 'abstractNumId')
          if (!absId) continue
          // Both links live on CT_AbstractNum (wml.xsd), never on CT_Num
          const slEl = el.getElementsByTagName('w:styleLink')[0] as unknown as Element | undefined
          const slVal = slEl ? getAttr(slEl, 'val') : null
          if (slVal) abstractStyleLink.set(absId, slVal)
          const nslEl = el.getElementsByTagName('w:numStyleLink')[0] as unknown as Element | undefined
          const nslVal = nslEl ? getAttr(nslEl, 'val') : null
          if (nslVal) abstractNumStyleLink.set(absId, nslVal)
          const lvls = el.getElementsByTagName('w:lvl')
          for (let li = 0; li < lvls.length; li++) {
            const lvlEl = lvls[li] as unknown as Element
            const ilvl = getAttr(lvlEl, 'ilvl') ?? '0'
            const fmtEl = lvlEl.getElementsByTagName('w:numFmt')[0] as unknown as Element | undefined
            const fmt = fmtEl ? getAttr(fmtEl, 'val') : null
            if (fmt) abstractNumFmt.set(`${absId}|${ilvl}`, fmt)
          }
        }
      }
      // styles.xml: numbering styleId -> numId (target of w:numStyleLink / w:styleLink)
      const stylesFile = (zip as unknown as { file: (n: string) => { async: (t: string) => Promise<string> } | null }).file('word/styles.xml')
      if (stylesFile) {
        const stylesXml = await stylesFile.async('string') as string
        const sDoc = new DOMParser().parseFromString(stylesXml, 'text/xml') as unknown as Document
        const styles = sDoc.getElementsByTagName('w:style')
        for (let i = 0; i < styles.length; i++) {
          const el = styles[i] as unknown as Element
          const styleId = getAttr(el, 'styleId')
          const numEl = el.getElementsByTagName('w:numId')[0] as unknown as Element | undefined
          const numId = numEl ? getAttr(numEl, 'val') : null
          if (styleId && numId) styleNumId.set(styleId, numId)
        }
      }
    } catch {}

    // Resolve a (numId, ilvl) to its w:numFmt. ilvl is constant through the whole recursion and the
    // maps do not change, so a num that failed to resolve under a smaller seen-set cannot succeed
    // under a larger one (extra entries only prune paths) -> the seen-set guard is sound and breaks
    // style-link cycles (selfcheck 16).
    const resolveNumFmt = (numId: string, ilvl: string, seen: Set<string> = new Set()): string | undefined => {
      if (seen.has(numId)) return undefined
      seen.add(numId)
      const ov = numOverrideFmt.get(`${numId}|${ilvl}`)
      if (ov) return ov
      const absId = numIdToAbstract.get(numId)
      if (!absId) return undefined
      // w:numStyleLink: the linked numbering style's num supplies the definition, superseding this abstract
      const styleLink = abstractNumStyleLink.get(absId)
      const linkedNumId = styleLink ? styleNumId.get(styleLink) : undefined
      if (linkedNumId) {
        const linkedFmt = resolveNumFmt(linkedNumId, ilvl, seen)
        if (linkedFmt) return linkedFmt
      }
      const ownFmt = abstractNumFmt.get(`${absId}|${ilvl}`)
      if (ownFmt) return ownFmt
      // w:styleLink is the back-reference naming this abstract; use its levels only to fill gaps
      const backLink = abstractStyleLink.get(absId)
      const backNumId = backLink ? styleNumId.get(backLink) : undefined
      return backNumId ? resolveNumFmt(backNumId, ilvl, seen) : undefined
    }

    // w:numId carried by a paragraph's w:numPr (null when there is none). It is the identity of a
    // numbering run: two runs with different numId are different lists even when both are ordered.
    const numIdIn = (numPr: Element | undefined): string | null => {
      if (!numPr) return null
      const numIdEl = numPr.getElementsByTagName('w:numId')[0] as unknown as Element | undefined
      return numIdEl ? getAttr(numIdEl, 'val') : null
    }

    const listOrderedFor = (numPr: Element | undefined, styleVal: string): boolean | null => {
      if (numPr) {
        const numId = numIdIn(numPr)
        // w:numId val="0" is the defined "no numbering" value (Word writes it to clear numbering
        // inside a list range) -> not a list item at all
        if (numId != null && numId.trim() === '0') return null
        const ilvlEl = numPr.getElementsByTagName('w:ilvl')[0] as unknown as Element | undefined
        // w:ilvl inside w:numPr carries the level in w:val (w:lvl carries it in w:ilvl)
        const ilvl = (ilvlEl ? getAttr(ilvlEl, 'val') ?? getAttr(ilvlEl, 'ilvl') : null) ?? '0'
        const fmt = numId ? resolveNumFmt(numId, ilvl) : undefined
        if (fmt) {
          const lower = fmt.toLowerCase()
          // w:numFmt val="none" (ST_NumberFormat) = the level paints no marker -> plain paragraph,
          // exactly like w:numId val="0" above
          if (lower === 'none') return null
          return lower !== 'bullet'
        }
        // Unresolvable numbering (missing numbering.xml / dangling numId / numPr without numId):
        // treat as ordered. OOXML's default numFmt is 'decimal', and silently downgrading a real
        // numbered list to bullets loses information markdown cannot recover. Genuine bullets
        // resolve to 'bullet' above, so they are unaffected. Selfcheck 12/15 lock this decision.
        return true
      }
      // style-based list (w:pStyle ListBullet/ListNumber) without numPr
      return /number|ordered|编号/i.test(styleVal)
    }

    // Depth of a list item: w:numPr/w:ilvl (level lives in w:val) or, for style-based lists, the
    // trailing digit of ListBullet2 / ListNumber3. markdown nests by indentation, two spaces/level.
    const listLevelFor = (numPr: Element | undefined, styleVal: string): number => {
      const clampLvl = (n: number) => Math.min(8, Math.max(0, n))
      if (numPr) {
        const ilvlEl = numPr.getElementsByTagName('w:ilvl')[0] as unknown as Element | undefined
        const raw = (ilvlEl ? getAttr(ilvlEl, 'val') ?? getAttr(ilvlEl, 'ilvl') : null) ?? '0'
        const n = Number.parseInt(raw.trim(), 10)
        return clampLvl(Number.isFinite(n) ? n : 0)
      }
      const m = /^(?:list\s*)?(?:bullet|number)\s*(\d)$/i.exec(styleVal.trim())
      return m ? clampLvl(Number.parseInt(m[1], 10) - 1) : 0
    }

    // collect word/media entries bytes map for inline
    const mediaBytes = new Map<string, { bytes: Buffer; ext: string }>()
    // enumerate files
    const files: Record<string, unknown> = (zip as unknown as { files: Record<string, unknown> }).files ?? {}
    for (const name of Object.keys(files)) {
      if (!name.startsWith('word/media/')) continue
      const ext = name.split('.').pop()?.toLowerCase() ?? ''
      if (!MIME_FOR_EXT[ext]) continue
      const entry = (zip as unknown as { file: (n: string) => { async: (t: string) => Promise<Buffer> } | null }).file(name)
      if (!entry) continue
      try {
        const b = await entry.async('nodebuffer') as Buffer
        const buf = Buffer.isBuffer(b) ? b : Buffer.from(b as unknown as Uint8Array)
        mediaBytes.set(name, { bytes: buf, ext })
      } catch {}
    }

    // helper to resolve rId -> data URI with limits
    let totalInline = 0
    let imagesInlined = 0
    let imagesSkipped = 0
    const warnings: string[] = []
    let droppedCount = 0

    // A6: headers/footers live in their own parts, so the body walk never sees them and their loss
    // would be silent. Report each non-empty part and count it as dropped.
    {
      let hfParts = 0
      for (const target of hfTargets) {
        const entry = (zip as unknown as { file: (n: string) => { async: (t: string) => Promise<string> } | null }).file(resolveWordTarget(target))
        if (!entry) continue
        try {
          const partXml = await entry.async('string') as string
          const partDoc = new DOMParser().parseFromString(partXml, 'text/xml') as unknown as Document
          const tEls = partDoc.getElementsByTagName('w:t')
          let text = ''
          for (let i = 0; i < tEls.length; i++) text += (tEls[i] as unknown as Element).textContent ?? ''
          if (text.trim() !== '') hfParts++
        } catch {}
      }
      if (hfParts > 0) {
        droppedCount += hfParts
        warnings.push(`页眉/页脚 ${hfParts} 处未导入`)
      }
    }

    function resolveImageDataUri(embed: string): string | null {
      const target = relMap.get(embed)
      if (!target) return null
      // target like "media/image1.png" relative to word/
      let full = target.trim()
      if (!full.startsWith('word/')) full = 'word/' + full.replace(/^\//, '')
      // normalize ../ ?
      full = full.replace(/\\/g, '/')
      const entry = mediaBytes.get(full)
      if (!entry) {
        // try alternative: if target already word/media/...
        const alt = target.startsWith('word/media/') ? target : 'word/' + target
        const e2 = mediaBytes.get(alt)
        if (!e2) return null
        if (e2.bytes.length > SINGLE_IMAGE_LIMIT) { imagesSkipped++; warnings.push(`单图超 4MB 跳过 ${alt}`); return null }
        if (totalInline + e2.bytes.length > TOTAL_INLINE_LIMIT) { imagesSkipped++; warnings.push(`总量超 24MB 跳过 ${alt}`); return null }
        const mime = mimeForExt(e2.ext)
        if (!mime) return null
        totalInline += e2.bytes.length
        imagesInlined++
        return `data:${mime};base64,${e2.bytes.toString('base64')}`
      }
      if (entry.bytes.length > SINGLE_IMAGE_LIMIT) { imagesSkipped++; warnings.push(`单图超 4MB 跳过 ${full}`); return null }
      if (totalInline + entry.bytes.length > TOTAL_INLINE_LIMIT) { imagesSkipped++; warnings.push(`总量超 24MB 跳过 ${full}`); return null }
      const mime = mimeForExt(entry.ext)
      if (!mime) return null
      totalInline += entry.bytes.length
      imagesInlined++
      return `data:${mime};base64,${entry.bytes.toString('base64')}`
    }

    // F3: w:hyperlink / w:ins / w:del / w:sdt(w:sdtContent) / w:smartTag / w:fldSimple are
    // transparent containers around runs — their descendant text must be read in document order.
    // w:del is a tracked deletion whose payload (w:delText) is NOT visible, so it is skipped.
    type InlineSink = { md: string[]; any: boolean }
    const pushRunImages = (node: Element, sink: InlineSink) => {
      const blips = node.getElementsByTagName('a:blip')
      for (let bi = 0; bi < blips.length; bi++) {
        const blip = blips[bi] as unknown as Element
        const embed = getAttr(blip, 'embed') ?? blip.getAttribute('r:embed') ?? blip.getAttribute('embed')
        if (!embed) continue
        const uri = resolveImageDataUri(embed)
        if (!uri) continue // skipped already warned
        const altEl = node.getElementsByTagName('cNvPr')[0] as unknown as Element | undefined
        const alt = altEl ? (getAttr(altEl, 'descr') ?? altEl.getAttribute('descr') ?? 'image') : 'image'
        sink.md.push(`![${alt}](${uri})`)
        sink.any = true
      }
    }
    const walkRun = (node: Element, sink: InlineSink) => {
      // images inside r: w:drawing -> a:blip
      if (node.getElementsByTagName('a:blip').length > 0) pushRunImages(node, sink)
      const rPr = node.getElementsByTagName('w:rPr')[0] as unknown as Element | undefined
      const bold = !!(rPr?.getElementsByTagName('w:b')[0])
      const italic = !!(rPr?.getElementsByTagName('w:i')[0])
      const strike = !!(rPr?.getElementsByTagName('w:strike')[0] ?? rPr?.getElementsByTagName('w:dstrike')[0])
      const codeRun = !!(rPr?.getElementsByTagName('w:vertAlign')[0]) // not accurate; treat rStyle Code?
      // also check explicit val off
      let boldOff = false, italicOff = false
      if (rPr) {
        const bEl = rPr.getElementsByTagName('w:b')[0] as unknown as Element | undefined
        if (bEl) { const v = getAttr(bEl, 'val') ?? bEl.getAttribute('w:val') ?? bEl.getAttribute('val'); if (v && (v === '0' || v.toLowerCase() === 'false')) boldOff = true }
        const iEl = rPr.getElementsByTagName('w:i')[0] as unknown as Element | undefined
        if (iEl) { const v = getAttr(iEl, 'val') ?? iEl.getAttribute('w:val') ?? iEl.getAttribute('val'); if (v && (v === '0' || v.toLowerCase() === 'false')) italicOff = true }
      }
      const fmtBold = bold && !boldOff
      const fmtItalic = italic && !italicOff
      // code inline: rStyle containing "code" (the vertAlign guess only counts when the text is
      // backticked, otherwise sub/superscript runs would turn into code spans)
      const rStyle = rPr?.getElementsByTagName('w:rStyle')[0] as unknown as Element | undefined
      const rStyleVal = rStyle ? (getAttr(rStyle, 'val') ?? '') : ''
      const codeStyle = rStyleVal.toLowerCase().includes('code')
      // runs must be read child-by-child: w:br / w:tab are siblings of w:t and carry visible layout
      for (const part of Array.from(node.children) as Element[]) {
        const pn = localName(part)
        if (pn === 't') {
          const raw = part.textContent ?? ''
          if (raw === '') continue
          sink.any = true
          sink.md.push(formatRun(raw, fmtBold, fmtItalic, strike, codeStyle || (codeRun && raw.includes('`')), false))
          continue
        }
        // w:br = soft line break (w:type="page"/"column" are layout breaks, not text)
        if (pn === 'br') {
          const kind = (getAttr(part, 'type') ?? '').trim().toLowerCase()
          if (kind === '' || kind === 'textwrapping') { sink.md.push('\n'); sink.any = true }
          continue
        }
        // w:tab = literal tab; the table-cell path collapses it to a space
        if (pn === 'tab') { sink.md.push('\t'); sink.any = true }
      }
    }
    const walkInline = (children: ArrayLike<Element>, sink: InlineSink) => {
      for (const node of Array.from(children)) {
        const ln = localName(node)
        if (ln === 'r') { walkRun(node, sink); continue }
        if (ln === 'drawing' || ln === 'pict') { pushRunImages(node, sink); continue }
        if (ln === 'del') continue // tracked deletion: its text (w:delText) is not visible
        if (ln === 'ins' || ln === 'smartTag' || ln === 'fldSimple') { walkInline(node.children as unknown as ArrayLike<Element>, sink); continue }
        if (ln === 'sdt') {
          // inline content control: only w:sdtContent holds runs (w:sdtPr is metadata)
          const content = Array.from(node.children).find(c => localName(c as Element) === 'sdtContent') as Element | undefined
          if (content) walkInline(content.children as unknown as ArrayLike<Element>, sink)
          continue
        }
        if (ln === 'hyperlink') {
          const inner: InlineSink = { md: [], any: false }
          walkInline(node.children as unknown as ArrayLike<Element>, inner)
          const rid = getAttr(node, 'id')
          const target = rid ? relMap.get(rid) : null
          const innerText = inner.md.join('')
          // [text](url) only when an anchor with visible text resolves to a rel target; a
          // missing/dangling rId or an anchor-only (w:anchor) link keeps the plain text
          if (inner.any && innerText !== '' && target) {
            sink.md.push(`[${innerText}](${target})`)
            sink.any = true
          } else {
            sink.md.push(...inner.md)
            if (inner.any) sink.any = true
          }
          continue
        }
      }
    }

    // 文本框正文（w:pict / mc:AlternateContent / wps:txbx 都包在 w:txbxContent 里）。
    // 宿主段落自身的 walkInline 看不到它们（pict 只当图片处理），所以单独搬文字。
    const collectTextBoxTexts = (node: Element): string[] => {
      const out: string[] = []
      for (const content of Array.from(node.getElementsByTagName('w:txbxContent')) as Element[]) {
        for (const p of Array.from(content.getElementsByTagName('w:p')) as Element[]) {
          let text = ''
          for (const t of Array.from(p.getElementsByTagName('w:t')) as Element[]) text += t.textContent ?? ''
          if (text.trim() !== '') out.push(text.trim())
        }
      }
      return out
    }

    const bodies = doc.getElementsByTagName('w:body')
    const body = bodies[0] as unknown as Element | undefined
    if (!body) return { ok: true, content: '', warnings, droppedCount, droppedSheets: [], imagesInlined, imagesSkipped }

    const mdLines: string[] = []
    let listBuffer: { ordered: boolean; lines: Array<{ level: number; text: string }>; start: number; numId: string | null } | null = null
    // Set when a numbered run is cut by a w:numId="0" / w:numFmt="none" paragraph (Word keeps
    // counting through such paragraphs, so the next item of the SAME list shows 3., not 1.). The
    // next run of the matching numId resumes at `start`; any other content between drops it.
    let resumeNumbering: { numId: string | null; start: number } | null = null
    const flushList = (opts?: { keepContinuation?: boolean }) => {
      if (listBuffer) {
        for (let i = 0; i < listBuffer.lines.length; i++) {
          const item = listBuffer.lines[i]
          const prefix = listBuffer.ordered ? `${listBuffer.start + i}. ` : '- '
          mdLines.push('  '.repeat(item.level) + prefix + item.text)
        }
        mdLines.push('') // blank line after list
        listBuffer = null
      }
      // Emitting anything other than the invisible interruption (a suppressed-numbering paragraph
      // or a blank one) ends the continuation for good.
      if (!opts?.keepContinuation) resumeNumbering = null
    }

    // A markdown table cannot contain another table, so a w:tbl nested inside a cell is emitted as
    // its own table right after the outer one (recursively). Flattening it into the hosting cell
    // instead would merge unrelated cells, and mdTable collapses newlines, so a flattened nested
    // table would always collapse into a single cell anyway.
    const renderTable = (tblEl: Element, out: string[]) => {
      const rows: string[][] = []
      const nestedTables: Array<{ table: Element; row: number; col: number }> = []
      let rowIndex = 0
      for (const tr of Array.from(tblEl.children) as Element[]) {
        if (localName(tr) !== 'tr') continue
        const row: string[] = []
        for (const tc of Array.from(tr.children) as Element[]) {
          if (localName(tc) !== 'tc') continue
          const tcPr = Array.from(tc.children).find(c => localName(c as Element) === 'tcPr') as Element | undefined
          // w:gridSpan: this tc owns N logical columns (merged horizontally)
          const gsEl = tcPr?.getElementsByTagName('w:gridSpan')[0] as unknown as Element | undefined
          const spanRaw = gsEl ? getAttr(gsEl, 'val') : null
          const span = Math.min(64, Math.max(1, Number.parseInt((spanRaw ?? '1').trim(), 10) || 1))
          // w:vMerge without val (or val="continue") is the continuation of a vertical merge:
          // the cell paints nothing, it only holds the row's grid slot
          const vmEl = tcPr?.getElementsByTagName('w:vMerge')[0] as unknown as Element | undefined
          const vmVal = (vmEl ? getAttr(vmEl, 'val') ?? '' : '').trim().toLowerCase()
          const vMergeContinue = !!vmEl && vmVal !== 'restart'
          // paragraphs are walked (not raw w:t) so w:tab / w:br inside a cell take the same inline
          // path as body text; the whitespace collapse below turns them into one space. Nested
          // tables are collected, never read through: their cells must not land in this cell.
          const cellParts: string[] = []
          let colIndex = row.length + 1
          for (const cellChild of Array.from(tc.children) as Element[]) {
            const cln = localName(cellChild)
            if (cln === 'tbl') { nestedTables.push({ table: cellChild, row: rowIndex + 1, col: colIndex }); continue }
            if (cln !== 'p') continue
            const cellSink: InlineSink = { md: [], any: false }
            walkInline(cellChild.children as unknown as ArrayLike<Element>, cellSink)
            if (cellSink.any) cellParts.push(cellSink.md.join(''))
            // 单元格里的文本框：文字并入该单元格，不另开行（与 parseDoc 的“appended inside that cell”一致）
            cellParts.push(...collectTextBoxTexts(cellChild))
          }
          const cellText = vMergeContinue ? '' : cellParts.join(' ').replace(/\s+/g, ' ').trim()
          row.push(cellText)
          // the merged-away columns still occupy a slot: keep the grid rectangular
          for (let extra = 1; extra < span; extra++) row.push('')
        }
        if (row.length) { rows.push(row); rowIndex++ }
      }
      if (rows.length) {
        out.push(mdTable(rows))
        out.push('')
      }
      for (const inner of nestedTables) {
        out.push(`> 嵌套表（外层表第 ${inner.row} 行第 ${inner.col} 列）：`)
        out.push('')
        renderTable(inner.table, out)
      }
    }

    for (const child of Array.from(body.children) as Element[]) {
      const tag = localName(child)
      if (tag === 'sectPr' || tag === 'bookmarkStart' || tag === 'bookmarkEnd' || tag === 'sdt') {
        droppedCount++
        warnings.push(`丢弃 ${tag}`)
        continue
      }
      if (tag === 'tbl') {
        flushList()
        renderTable(child, mdLines)
        continue
      }
      if (tag === 'p') {
        // 文本框正文跟在宿主段落之后输出；每一处 continue 前都要先落地。
        const tbxTexts = collectTextBoxTexts(child)
        const tbAfter = () => {
          for (const tt of tbxTexts) {
            flushList()
            mdLines.push(`> 文本框：${tt}`)
            mdLines.push('')
          }
        }
        // Check for horizontal rule: w:pBdr with w:bottom? treat as --- if paragraph empty with pBdr
        const pPr = Array.from(child.children).find(c => localName(c as Element) === 'pPr') as Element | undefined
        let isHr = false
        if (pPr) {
          const pBdr = Array.from(pPr.children).find(c => localName(c as Element) === 'pBdr') as Element | undefined
          if (pBdr) {
            const hasBorder = pBdr.getElementsByTagName('w:bottom').length > 0 || pBdr.innerHTML?.includes('w:bottom')
            // empty paragraph with border = hr
            const hasText = child.getElementsByTagName('w:t').length > 0
            if (hasBorder && !hasText) isHr = true
          }
        }
        // detect heading / list
        const pStyleEl = pPr?.getElementsByTagName('w:pStyle')[0] as unknown as Element | undefined
        const styleVal = pStyleEl ? (getAttr(pStyleEl, 'val') ?? pStyleEl.getAttribute('w:val') ?? pStyleEl.getAttribute('val') ?? '') : ''
        const lvl = styleVal ? headingLevel(styleVal) : null
        const numPr = pPr?.getElementsByTagName('w:numPr')[0] as unknown as Element | undefined
        // bullet/number style names only — ListParagraph (generic indentation style) has no numbering by itself
        const listStyle = /bullet|number|^list\s*\d*$|项目符号|编号/i.test(styleVal.trim())
        const isList = !!numPr || listStyle

        // detect quote: style contains Quote?
        const isQuote = styleVal.toLowerCase().includes('quote')
        // detect code block: style contains code?
        const isCodeBlock = styleVal.toLowerCase().includes('code')

        // walk child nodes in document order: w:r / w:drawing plus the transparent wrapper
        // elements (w:hyperlink / w:ins / w:del / w:sdt / w:smartTag / w:fldSimple) — F3
        const inline: InlineSink = { md: [], any: false }
        walkInline(child.children as unknown as ArrayLike<Element>, inline)
        const runs = inline.md
        const textJoined = runs.join('')
        // a paragraph carrying only break/tab runs paints nothing
        const hasRuns = inline.any && !/^[\n\t]*$/.test(textJoined)

        if (isHr) {
          flushList()
          mdLines.push('---')
          mdLines.push('')
          tbAfter()
          continue
        }
        if (!hasRuns) {
          // empty paragraph -> blank line; it renders nothing, so it keeps a pending continuation
          flushList({ keepContinuation: true })
          // if pPr has spacing/indent but no text, count dropped? no
          tbAfter()
          continue
        }

        if (isCodeBlock) {
          flushList()
          mdLines.push('```')
          mdLines.push(textJoined)
          mdLines.push('```')
          mdLines.push('')
          tbAfter()
          continue
        }
        if (lvl) {
          flushList()
          mdLines.push(`${'#'.repeat(lvl)} ${textJoined}`)
          mdLines.push('')
          tbAfter()
          continue
        }
        if (isList) {
          const ordered = listOrderedFor(numPr, styleVal)
          if (ordered === null) {
            // w:numId="0" / w:numFmt="none": numbering explicitly suppressed -> plain paragraph.
            // It must not join the neighbouring run, but Word keeps a cut numbered list counting
            // (the item after the interruption renders as 3., not 1.), so remember where the same
            // list has to resume. Unordered lists have no number to continue -> nothing to remember.
            const cut = listBuffer && listBuffer.ordered
              ? { numId: listBuffer.numId, start: listBuffer.start + listBuffer.lines.length }
              : null
            flushList({ keepContinuation: true })
            if (cut) resumeNumbering = cut
            mdLines.push(textJoined)
            mdLines.push('')
            tbAfter()
            continue
          }
          if (!listBuffer || listBuffer.ordered !== ordered) {
            // markdown ordered lists carry a start number ("3. item" renders as 3.), so a run cut
            // by a suppressed-numbering paragraph resumes where the same list left off
            const runNumId = numIdIn(numPr)
            const resumed: number = ordered && resumeNumbering && resumeNumbering.numId === runNumId
              ? resumeNumbering.start
              : 1
            flushList()
            resumeNumbering = null // a different list / any other content drops the continuation
            listBuffer = { ordered, lines: [], start: resumed, numId: runNumId }
          }
          listBuffer.lines.push({ level: listLevelFor(numPr, styleVal), text: textJoined })
          tbAfter()
          continue
        }
        flushList()
        if (isQuote) {
          mdLines.push(`> ${textJoined}`)
          mdLines.push('')
        } else {
          mdLines.push(textJoined)
          mdLines.push('')
        }
        tbAfter()
        continue
      }
      // other tags: altContent, etc.
      droppedCount++
      warnings.push(`丢弃 ${tag}`)
    }
    flushList()
    // 脚注/尾注：只搬文字，追加在结尾；只取 id ≥ 1（-1/0 是分隔符），按正文引用顺序。
    for (const nt of noteTargets) {
      const entry = (zip as unknown as { file: (n: string) => { async: (t: string) => Promise<string> } | null }).file(resolveWordTarget(nt.target))
      if (!entry) continue
      try {
        const partXml = await entry.async('string') as string
        const partDoc = new DOMParser().parseFromString(partXml, 'text/xml') as unknown as Document
        const elTag = nt.kind === 'footnotes' ? 'w:footnote' : 'w:endnote'
        const refTag = nt.kind === 'footnotes' ? 'w:footnoteReference' : 'w:endnoteReference'
        const label = nt.kind === 'footnotes' ? '脚注' : '尾注'
        const byId = new Map<string, string>()
        const els = partDoc.getElementsByTagName(elTag)
        for (let i = 0; i < els.length; i++) {
          const el = els[i] as unknown as Element
          const id = (getAttr(el, 'id') ?? el.getAttribute('w:id') ?? '').trim()
          if (!id || Number(id) < 1) continue
          const ps = el.getElementsByTagName('w:p')
          const parts: string[] = []
          for (let pi = 0; pi < ps.length; pi++) {
            const ts = (ps[pi] as unknown as Element).getElementsByTagName('w:t')
            let text = ''
            for (let ti = 0; ti < ts.length; ti++) text += (ts[ti] as unknown as Element).textContent ?? ''
            if (text.trim() !== '') parts.push(text)
          }
          if (parts.length) byId.set(id, parts.join(' ').trim())
        }
        const refs = body.getElementsByTagName(refTag)
        for (let i = 0; i < refs.length; i++) {
          const id = (getAttr(refs[i] as unknown as Element, 'id') ?? '').trim()
          const text = byId.get(id)
          if (!text) continue
          mdLines.push(`[${label} ${id}] ${text}`)
          mdLines.push('')
        }
      } catch {}
    }
    // trim trailing empty lines
    while (mdLines.length && mdLines[mdLines.length - 1] === '') mdLines.pop()
    const content = mdLines.join('\n')
    return { ok: true, content, warnings, droppedCount, droppedSheets: [], imagesInlined, imagesSkipped }
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e)
    return { ok: false, content: '', warnings: [msg], droppedCount: 0, droppedSheets: [], imagesInlined: 0, imagesSkipped: 0, reason: msg }
  }
}
