import { readFileSync } from 'fs'
import type { DocBlock, DocModel, DocRun, DocTableCell } from './officeModel'
import { parseDocStyles, parseDocTheme, parseRunProperties, resolveStyleRuns } from './docxTheme'
import type { DocRunDefaults, DocStyles, DocTheme, ParsedDocStyles } from './docxTheme'

// ponytail: minimal OOXML doc parser — jszip + DOMParser(text/xml). Reads w:p/w:tbl/w:tr/w:tc/w:r/w:t plus w:rPr {w:b,w:i,w:u,w:color,w:highlight,w:vertAlign,w:sz,w:rFonts}.
// Ignores w:shd, w14/w15 extensions, images, numbering resolution. 文本框正文与脚注/尾注只搬文字（不做版式）。
// Upgrade when needing full style inheritance for tables/lists, or non-latin theme fonts.

async function loadZip(abs: string, signal?: AbortSignal): Promise<import('jszip')> {
  signal?.throwIfAborted?.()
  const buf = readFileSync(abs)
  signal?.throwIfAborted?.()
  const { default: JSZipCtor } = await import('jszip')
  if (signal?.aborted) throw new DOMException('Aborted', 'AbortError')
  const p = (JSZipCtor as unknown as { loadAsync(b: Buffer): Promise<import('jszip')> }).loadAsync(buf)
  if (!signal) return p as unknown as Promise<import('jszip')>
  return new Promise<import('jszip')>((resolve, reject) => {
    const onAbort = () => reject(new DOMException('Aborted', 'AbortError'))
    signal.addEventListener('abort', onAbort, { once: true })
    p.then(
      (v) => {
        signal.removeEventListener('abort', onAbort)
        resolve(v)
      },
      (e) => {
        signal.removeEventListener('abort', onAbort)
        reject(e)
      },
    )
  })
}

function headingLevel(styleVal: string): 1 | 2 | 3 | null {
  const low = styleVal.toLowerCase().trim()
  // Heading1 / heading 1 / 标题 1 / h1 / 1
  if (/(?:^|\s|heading|title|标题)h?\s*1\s*$/.test(low) || low === '1' || low === 'h1') return 1
  if (/(?:^|\s|heading|title|标题)h?\s*2\s*$/.test(low) || low === '2' || low === 'h2') return 2
  if (/(?:^|\s|heading|title|标题)h?\s*3\s*$/.test(low) || low === '3' || low === 'h3') return 3
  // Also handle compact forms: heading1
  if (low.includes('heading1') || low.includes('heading 1')) return 1
  if (low.includes('heading2') || low.includes('heading 2')) return 2
  if (low.includes('heading3') || low.includes('heading 3')) return 3
  // CJK forms
  if (low.includes('标题1') || low.includes('标题 1')) return 1
  if (low.includes('标题2') || low.includes('标题 2')) return 2
  if (low.includes('标题3') || low.includes('标题 3')) return 3
  return null
}

function isBoldOff(el: Element): boolean {
  const v = el.getAttribute('w:val') ?? el.getAttribute('val')
  if (v == null) return false
  const low = v.toLowerCase().trim()
  return low === '0' || low === 'false' || low === 'off'
}

// run-level explicit "off" (w:b/i/u val=0/false/none) must suppress style/docDefaults bold/italic/underline.
function runOffOverrides(rPr: Element | undefined): { boldOff?: boolean; italicOff?: boolean; underlineOff?: boolean } {
  const out: { boldOff?: boolean; italicOff?: boolean; underlineOff?: boolean } = {}
  if (!rPr) return out
  const b = rPr.getElementsByTagName('w:b')[0] as Element | undefined
  if (b && isBoldOff(b)) out.boldOff = true
  const i = rPr.getElementsByTagName('w:i')[0] as Element | undefined
  if (i && isBoldOff(i)) out.italicOff = true
  const u = rPr.getElementsByTagName('w:u')[0] as Element | undefined
  if (u) {
    const v = (u.getAttribute('w:val') ?? u.getAttribute('val') ?? '').toLowerCase().trim()
    if (v === 'none' || v === '0' || v === 'false') out.underlineOff = true
  }
  return out
}

function closestRun(el: Element): Element | null {
  let cur = el.parentNode as Element | null
  while (cur) {
    if (localTag(cur) === 'r') return cur
    cur = cur.parentNode as Element | null
  }
  return null
}

function extractRuns(pEl: Element, defaults: DocRunDefaults, theme?: DocTheme, rels?: Map<string, string>): DocRun[] {
  const runs: DocRun[] = []
  const walk = (children: ArrayLike<Element>, link?: string): void => {
  for (const child of Array.from(children)) {
    const tag = localTag(child)
    if (tag === 'del') continue
    if (tag === 'ins' || tag === 'smartTag' || tag === 'sdtContent' || tag === 'fldSimple') {
      walk(child.children as unknown as ArrayLike<Element>, link)
      continue
    }
    if (tag === 'hyperlink') {
      const rid = child.getAttribute('r:id') ?? child.getAttribute('id')
      const target = rid ? rels?.get(rid) : undefined
      walk(child.children as unknown as ArrayLike<Element>, target ?? link)
      continue
    }
    if (tag !== 'r') continue
    // w:r may contain w:rPr, w:t, w:br, w:tab etc. Collect w:t texts
    const rPr = child.getElementsByTagName('w:rPr')[0] as Element | undefined
    const parsed = parseRunProperties(rPr, theme)
    const offs = runOffOverrides(rPr)
    const bold = offs.boldOff ? undefined : (parsed.bold ?? defaults.bold)
    const italic = offs.italicOff ? undefined : (parsed.italic ?? defaults.italic)
    const underline = offs.underlineOff ? undefined : (parsed.underline ?? defaults.underline)
    const color = parsed.color ?? defaults.color
    const size = parsed.size ?? defaults.size
    const fontFamily = parsed.fontFamily ?? defaults.fontFamily
    const fontFamilyEa = parsed.fontFamilyEa ?? defaults.fontFamilyEa
    const fontFamilyCs = parsed.fontFamilyCs ?? defaults.fontFamilyCs
    // 只取属于该 run 的 w:t：文本框（w:pict → w:txbxContent）里的 w:t 是后代，不能算进宿主 run（否则整段重复）；
    // 文本框自己的段落由 textboxBlocks 单独解析。
    const tEls = Array.from(child.getElementsByTagName('w:t')).filter((el) => closestRun(el as Element) === child)
    if (tEls.length === 0) {
      // No text: could be <w:br/> — skip (no text run)
      continue
    }
    for (const tEl of Array.from(tEls) as Element[]) {
      const text = tEl.textContent ?? ''
      if (text === '') continue
      const run: DocRun = { text }
      if (bold) run.bold = true
      if (italic) run.italic = true
      if (underline) run.underline = true
      if (color) run.color = color
      if (size != null && Number.isFinite(size)) run.size = size
      if (fontFamily) run.fontFamily = fontFamily
      if (fontFamilyEa) run.fontFamilyEa = fontFamilyEa
      if (fontFamilyCs) run.fontFamilyCs = fontFamilyCs
      if (parsed.highlight) run.highlight = parsed.highlight
      if (parsed.vertAlign) run.vertAlign = parsed.vertAlign
      if (link && /^https?:\/\//i.test(link)) run.link = link
      runs.push(run)
    }
  }
  }
  walk(pEl.children as unknown as ArrayLike<Element>)
  return runs
}

function pStyleVal(pEl: Element): string | undefined {
  const pStyle = pEl.getElementsByTagName('w:pStyle')[0] as Element | undefined
  if (!pStyle) return undefined
  const v = (pStyle.getAttribute('w:val') ?? pStyle.getAttribute('val') ?? '').trim()
  return v || undefined
}

function parseP(pEl: Element, parsedStyles?: ParsedDocStyles, theme?: DocTheme, rels?: Map<string, string>): DocBlock | null {
  const styleId = pStyleVal(pEl)
  // paragraphs referencing a style id resolve that style's run defaults (basedOn chain + docDefaults); un-styled paragraphs stay as today
  const defaults = parsedStyles && styleId ? resolveStyleRuns(parsedStyles, styleId) : {}
  const runs = extractRuns(pEl, defaults, theme, rels)
  // Detect heading via pStyle
  if (styleId) {
    const lvl = headingLevel(styleId)
    if (lvl != null) {
      // heading with possibly empty runs — emit heading even if empty? keep as heading with runs
      if (runs.length === 0) return null
      return { kind: 'heading', level: lvl, runs }
    }
  }
  // listItem: presence of w:numPr (inside w:pPr) — ancestor check scoped to this w:p
  // w:pPr is direct child of w:p; numPr inside it => list
  const numPr = pEl.getElementsByTagName('w:numPr')[0] as Element | undefined
  // Ensure numPr is descendant of this p's pPr, not from nested table etc.
  // Since we only search within pEl (not nested tc's p's), and our p is top-level, this is safe.
  // But to avoid false positives from inline? numPr only appears in pPr so fine.
  if (numPr) {
    if (runs.length === 0) return null
    return { kind: 'listItem', ordered: false, level: 0, runs }
  }
  if (runs.length === 0) return null
  return { kind: 'paragraph', runs }
}

function parseTable(tblEl: Element, parsedStyles?: ParsedDocStyles, theme?: DocTheme, rels?: Map<string, string>): DocBlock | null {
  const rows: DocTableCell[][] = []
  // Direct children only. The old walk used tc.getElementsByTagName('w:p'), which reached THROUGH a
  // nested w:tbl and pasted the inner table's paragraphs into the outer cell's text ("A"+"B" glued
  // together, the issue-#134 flatten). A nested table now lands in its own cell slot as `blocks`.
  for (const tr of Array.from(tblEl.children)) {
    if (tr.tagName !== 'w:tr') continue
    const row: DocTableCell[] = []
    for (const tc of Array.from(tr.children)) {
      if (tc.tagName !== 'w:tc') continue
      const cellRuns: DocRun[] = []
      const cellBlocks: DocBlock[] = []
      for (const child of Array.from(tc.children)) {
        const tag = (child as Element).tagName
        if (tag === 'w:tbl') {
          const nested = parseTable(child as Element, parsedStyles, theme, rels)
          if (nested) cellBlocks.push(nested)
          continue
        }
        if (tag !== 'w:p') continue
        const pStyle = pStyleVal(child as Element)
        const defaults = parsedStyles && pStyle ? resolveStyleRuns(parsedStyles, pStyle) : {}
        const prs = extractRuns(child as Element, defaults, theme, rels)
        if (prs.length === 0) continue
        cellRuns.push(...prs)
        // 单元格里的文本框：文字并入该单元格（与 convertToMd 的“cell text”一致）
        for (const tb of textboxBlocks(child as Element, parsedStyles, theme, rels)) {
          if (tb.kind === 'paragraph') cellRuns.push(...tb.runs)
        }
      }
      row.push(cellBlocks.length > 0 ? { runs: cellRuns, blocks: cellBlocks } : { runs: cellRuns })
    }
    if (row.length > 0) rows.push(row)
  }
  if (rows.length === 0) return null
  return { kind: 'table', rows }
}

function localTag(el: Element): string {
  const t = (el.tagName ?? '') as string
  const i = t.indexOf(':')
  return i >= 0 ? t.slice(i + 1) : t
}

// 文本框正文：w:pict / mc:AlternateContent / wps:txbx 都包在 w:txbxContent 里。只把里面的段落
// 搬成独立 paragraph 块（数据不丢，不做版式）；嵌在表格单元格里的走 parseTable 的 getElementsByTagName('w:p')。
function closestTxbxContent(el: Element): Element | null {
  let cur = el.parentNode as Element | null
  while (cur) {
    if (localTag(cur) === 'txbxContent') return cur
    cur = cur.parentNode as Element | null
  }
  return null
}

function textboxBlocks(pEl: Element, parsedStyles?: ParsedDocStyles, theme?: DocTheme, rels?: Map<string, string>): DocBlock[] {
  const out: DocBlock[] = []
  for (const content of Array.from(pEl.getElementsByTagName('w:txbxContent')) as Element[]) {
    for (const p of Array.from(content.getElementsByTagName('w:p')) as Element[]) {
      if (closestTxbxContent(p) !== content) continue
      const styleId = pStyleVal(p)
      const defaults = parsedStyles && styleId ? resolveStyleRuns(parsedStyles, styleId) : {}
      const runs = extractRuns(p, defaults, theme, rels)
      if (runs.length > 0) out.push({ kind: 'paragraph', runs })
    }
  }
  return out
}

/** Plain text of a note element (w:footnote / w:endnote), paragraphs joined with a space. */
function noteText(el: Element): string {
  const paras: string[] = []
  for (const p of Array.from(el.getElementsByTagName('w:p')) as Element[]) {
    let text = ''
    for (const t of Array.from(p.getElementsByTagName('w:t')) as Element[]) text += t.textContent ?? ''
    if (text.trim() !== '') paras.push(text)
  }
  return paras.join(' ').trim()
}

async function readDocRels(zip: import('jszip'), DOMParserCtor: typeof import('linkedom').DOMParser): Promise<Map<string, string>> {
  const out = new Map<string, string>()
  const file = zip.file('word/_rels/document.xml.rels')
  if (!file) return out
  const doc = new DOMParserCtor().parseFromString(await file.async('string'), 'text/xml') as unknown as Document
  for (const rel of Array.from(doc.getElementsByTagName('Relationship')) as Element[]) {
    const id = rel.getAttribute('Id') ?? ''
    const target = rel.getAttribute('Target') ?? ''
    const mode = rel.getAttribute('TargetMode') ?? ''
    if (id && target && mode.toLowerCase() === 'external' && /^https?:\/\//i.test(target)) out.set(id, target)
  }
  return out
}

function normalizeWordTarget(target: string): string {
  let s = target.trim().replace(/\\/g, '/')
  if (s.startsWith('/')) s = s.slice(1)
  else if (!s.startsWith('word/')) s = 'word/' + s
  const out: string[] = []
  for (const seg of s.split('/')) {
    if (seg === '' || seg === '.') continue
    if (seg === '..') { out.pop(); continue }
    out.push(seg)
  }
  return out.join('/')
}

// 脚注/尾注：从文档 rels 找 part（名字不固定），按文档里引用出现的顺序输出一段 [脚注 N] 文字。
// 只读 id ≥ 1（-1/0 是 separator / continuationSeparator），不声称版式。
async function noteBlocks(
  zip: import('jszip'),
  doc: Document,
  DOMParserCtor: typeof import('linkedom').DOMParser,
  label: string,
  refTag: string,
  partSuffix: string,
): Promise<DocBlock[]> {
  const out: DocBlock[] = []
  const relsFile = zip.file('word/_rels/document.xml.rels')
  if (!relsFile) return out
  const relsDoc = new DOMParserCtor().parseFromString(await relsFile.async('string'), 'text/xml') as unknown as Document
  let partName: string | null = null
  for (const rel of Array.from(relsDoc.getElementsByTagName('Relationship')) as Element[]) {
    const type = rel.getAttribute('Type') ?? ''
    const target = rel.getAttribute('Target') ?? ''
    if (target && type.endsWith('/' + partSuffix)) { partName = normalizeWordTarget(target); break }
  }
  if (!partName) return out
  const partFile = zip.file(partName)
  if (!partFile) return out
  const partDoc = new DOMParserCtor().parseFromString(await partFile.async('string'), 'text/xml') as unknown as Document
  const noteEls = Array.from(partDoc.getElementsByTagName('w:' + partSuffix.replace(/s$/, ''))) as Element[]
  const byId = new Map<string, string>()
  for (const el of noteEls) {
    const id = (el.getAttribute('w:id') ?? el.getAttribute('id') ?? '').trim()
    if (!id || Number(id) < 1) continue
    byId.set(id, noteText(el))
  }
  for (const ref of Array.from(doc.getElementsByTagName(refTag)) as Element[]) {
    const id = (ref.getAttribute('w:id') ?? ref.getAttribute('id') ?? '').trim()
    const text = byId.get(id)
    if (!text) continue
    out.push({ kind: 'paragraph', runs: [{ text: `[${label} ${id}] ${text}` }] })
  }
  return out
}

function buildDocStylesField(parsedStyles: ParsedDocStyles | undefined, theme: DocTheme | undefined): DocStyles | undefined {
  const hasDocDefaults = !!parsedStyles?.docDefaults
  const hasStyles = !!parsedStyles && parsedStyles.styles.length > 0
  const hasTheme = !!theme && (!!theme.majorFont || !!theme.minorFont || !!theme.majorFontEa || !!theme.majorFontCs || !!theme.minorFontEa || !!theme.minorFontCs || !!(theme.colors && Object.keys(theme.colors).length))
  if (!hasDocDefaults && !hasStyles && !hasTheme) return undefined
  const out: DocStyles = {}
  if (parsedStyles?.docDefaults) out.docDefaults = parsedStyles.docDefaults
  if (parsedStyles && parsedStyles.styles.length) out.styles = parsedStyles.styles
  if (hasTheme && theme) out.theme = theme
  return out
}

export async function parseDoc(abs: string, signal?: AbortSignal): Promise<DocModel | null> {
  try {
    signal?.throwIfAborted?.()
    const zip = await loadZip(abs, signal)
    signal?.throwIfAborted?.()
    const file = zip.file('word/document.xml')
    if (!file) return null
    const xml = await file.async('string')
    signal?.throwIfAborted?.()
    const { DOMParser } = await import('linkedom')
    const doc = new DOMParser().parseFromString(xml, 'text/xml')
    signal?.throwIfAborted?.()

    let docRels = new Map<string, string>()
    try { docRels = await readDocRels(zip, DOMParser) } catch { /* optional relationships */ }

    // theme + styles (optional additive — absent parts degrade exactly as before)
    let theme: DocTheme | undefined
    let parsedStyles: ParsedDocStyles | undefined
    try {
      const themeFile = zip.file('word/theme/theme1.xml')
      if (themeFile) {
        const themeXml = await themeFile.async('string')
        theme = parseDocTheme(themeXml)
      }
    } catch {
      theme = undefined
    }
    try {
      const stylesFile = zip.file('word/styles.xml')
      if (stylesFile) {
        const stylesXml = await stylesFile.async('string')
        parsedStyles = parseDocStyles(stylesXml, theme)
      }
    } catch {
      parsedStyles = undefined
    }
    const styles = buildDocStylesField(parsedStyles, theme)

    // Find w:body
    const bodies = doc.getElementsByTagName('w:body')
    const body = bodies[0] as Element | undefined
    if (!body) return { version: 1, blocks: [], ...(styles ? { styles } : {}) }
    const blocks: DocBlock[] = []
    for (const child of Array.from(body.children)) {
      if (signal?.aborted) throw new DOMException('Aborted', 'AbortError')
      const tag = (child as Element).tagName
      if (tag === 'w:p') {
        const b = parseP(child as Element, parsedStyles, theme, docRels)
        if (b) blocks.push(b)
        // 文本框正文跟在宿主段落之后，本身也是 paragraph（不丢字，不声称版式）
        blocks.push(...textboxBlocks(child as Element, parsedStyles, theme, docRels))
        // empty paragraph (no runs) -> skip (explained below)
      } else if (tag === 'w:tbl') {
        const b = parseTable(child as Element, parsedStyles, theme, docRels)
        if (b) blocks.push(b)
      } else {
        // w:sectPr, w:bookmarkStart, w:sdt etc. -> ignore
      }
    }
    // 脚注/尾注追加在块列表末尾，按正文引用顺序。part 缺失或损坏时安静降级（与今天一致）。
    try {
      blocks.push(...(await noteBlocks(zip, doc as unknown as Document, DOMParser, '脚注', 'w:footnoteReference', 'footnotes')))
      blocks.push(...(await noteBlocks(zip, doc as unknown as Document, DOMParser, '尾注', 'w:endnoteReference', 'endnotes')))
    } catch {
      /* additive only */
    }
    return { version: 1, blocks, ...(styles ? { styles } : {}) }
  } catch (e) {
    if ((e as DOMException)?.name === 'AbortError') throw e
    if (e instanceof DOMException && e.name === 'AbortError') throw e
    return null
  }
}
