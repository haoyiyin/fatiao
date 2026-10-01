import { readFileSync } from 'fs'
import type { DocBlock, DocModel, DocRun } from './officeModel'
import { parseDocStyles, parseDocTheme, parseRunProperties, resolveStyleRuns } from './docxTheme'
import type { DocRunDefaults, DocStyles, DocTheme, ParsedDocStyles } from './docxTheme'

// ponytail: minimal OOXML doc parser — jszip + DOMParser(text/xml). Reads w:p/w:tbl/w:tr/w:tc/w:r/w:t plus w:rPr {w:b,w:i,w:u,w:color,w:sz,w:rFonts}.
// Ignores w:highlight, w:vertAlign, w:shd, w14/w15 extensions, images, footnotes, numbering resolution.
// Style-based formatting: word/styles.xml docDefaults + paragraph style rPr (via pStyle) resolved onto runs; theme fonts/colours from word/theme/theme1.xml (docxTheme.ts).
// Upgrade when needing highlight/vertAlign, full style inheritance for tables/lists, or non-latin theme fonts.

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

function extractRuns(pEl: Element, defaults: DocRunDefaults, theme?: DocTheme): DocRun[] {
  const runs: DocRun[] = []
  for (const child of Array.from(pEl.children)) {
    if (child.tagName !== 'w:r') continue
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
    const tEls = child.getElementsByTagName('w:t')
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
      runs.push(run)
    }
  }
  return runs
}

function pStyleVal(pEl: Element): string | undefined {
  const pStyle = pEl.getElementsByTagName('w:pStyle')[0] as Element | undefined
  if (!pStyle) return undefined
  const v = (pStyle.getAttribute('w:val') ?? pStyle.getAttribute('val') ?? '').trim()
  return v || undefined
}

function parseP(pEl: Element, parsedStyles?: ParsedDocStyles, theme?: DocTheme): DocBlock | null {
  const styleId = pStyleVal(pEl)
  // paragraphs referencing a style id resolve that style's run defaults (basedOn chain + docDefaults); un-styled paragraphs stay as today
  const defaults = parsedStyles && styleId ? resolveStyleRuns(parsedStyles, styleId) : {}
  const runs = extractRuns(pEl, defaults, theme)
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

function parseTable(tblEl: Element, parsedStyles?: ParsedDocStyles, theme?: DocTheme): DocBlock | null {
  const rows: DocRun[][][] = []
  for (const tr of Array.from(tblEl.children)) {
    if (tr.tagName !== 'w:tr') continue
    const row: DocRun[][] = []
    for (const tc of Array.from(tr.children)) {
      if (tc.tagName !== 'w:tc') continue
      // tc contains w:p blocks; flatten their runs joined with space? Spec: rows[row][cell]=DocRun[]
      // Concatenate runs from all paragraphs inside cell
      const cellRuns: DocRun[] = []
      for (const p of Array.from(tc.getElementsByTagName('w:p') as unknown as Element[])) {
        // Only direct? tc.getElementsByTagName returns nested too but tc only has p children, flat.
        // To avoid nested tables, filter: parent is tc or descendant p in tc — for minimal parser accept all.
        const pStyle = pStyleVal(p)
        const defaults = parsedStyles && pStyle ? resolveStyleRuns(parsedStyles, pStyle) : {}
        const prs = extractRuns(p, defaults, theme)
        if (prs.length === 0) continue
        if (cellRuns.length > 0) {
          // separate paragraphs in same cell with a space run? spec doesn't define; just concat runs
        }
        cellRuns.push(...prs)
      }
      row.push(cellRuns)
    }
    // Include row even if all cells empty? Push row with whatever cells found
    if (row.length > 0) rows.push(row)
  }
  if (rows.length === 0) return null
  return { kind: 'table', rows }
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
        const b = parseP(child as Element, parsedStyles, theme)
        if (b) blocks.push(b)
        // empty paragraph (no runs) -> skip (explained below)
      } else if (tag === 'w:tbl') {
        const b = parseTable(child as Element, parsedStyles, theme)
        if (b) blocks.push(b)
      } else {
        // w:sectPr, w:bookmarkStart, w:sdt etc. -> ignore
      }
    }
    return { version: 1, blocks, ...(styles ? { styles } : {}) }
  } catch (e) {
    if ((e as DOMException)?.name === 'AbortError') throw e
    if (e instanceof DOMException && e.name === 'AbortError') throw e
    return null
  }
}
