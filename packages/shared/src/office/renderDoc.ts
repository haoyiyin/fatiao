import type { DocBlock, DocModel, DocRun } from './model'
import { CJK_UI_FAMILIES, composeStack } from './fontFallback'

function esc(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
}

// CJK fallback: preference not override — emit run family first then guarantee CJK coverage.
// The chain and the CSS quoting now live in fontFallback.composeStack so the preview, the print
// wrapper and the pptx name picker share one table; CJK_FALLBACK stays exported (same bytes).
export const CJK_FALLBACK = ', ' + CJK_UI_FAMILIES.map((f) => `"${f}"`).join(', ') + ', sans-serif'

function renderRuns(runs: DocRun[]): string {
  if (!Array.isArray(runs) || runs.length === 0) return ''
  let out = ''
  for (const r of runs) {
    let text = esc(String((r as DocRun)?.text ?? ''))
    const bold = !!(r as DocRun)?.bold
    const italic = !!(r as DocRun)?.italic
    const underline = !!(r as DocRun)?.underline
    const color = typeof (r as DocRun)?.color === 'string' ? String((r as DocRun).color) : ''
    const size = typeof (r as DocRun)?.size === 'number' && Number.isFinite((r as DocRun).size as number) ? (r as DocRun).size as number : undefined
    const fontFamily = typeof (r as DocRun)?.fontFamily === 'string' ? String((r as DocRun).fontFamily) : ''
    const fontFamilyEa = typeof (r as DocRun)?.fontFamilyEa === 'string' ? String((r as DocRun).fontFamilyEa) : ''
    const fontFamilyCs = typeof (r as DocRun)?.fontFamilyCs === 'string' ? String((r as DocRun).fontFamilyCs) : ''
    // 高亮底色 / 上下标：w:highlight → #RRGGBB，w:vertAlign → sub/sup
    const highlight = typeof (r as DocRun)?.highlight === 'string' ? String((r as DocRun).highlight) : ''
    const vertAlign = (r as DocRun)?.vertAlign === 'sub' || (r as DocRun)?.vertAlign === 'sup' ? (r as DocRun).vertAlign as 'sub' | 'sup' : undefined
    const styleParts: string[] = []
    if (/^#[0-9A-Fa-f]{6}$/.test(color)) styleParts.push(`color:${color}`)
    if (/^#[0-9A-Fa-f]{6}$/.test(highlight)) styleParts.push(`background:${highlight}`)
    if (size != null) styleParts.push(`font-size:${size}pt`)
    // Declared families in script order (latin, east-asian, complex) so the stack covers the run's
    // scripts; un-styled runs keep emitting no font-family exactly as before.
    const declared = [fontFamily, fontFamilyEa, fontFamilyCs].filter((f) => f !== '')
    if (declared.length) styleParts.push(`font-family:${esc(composeStack(declared))}`)
    if (styleParts.length) text = `<span style="${styleParts.join(';')}">${text}</span>`
    if (vertAlign === 'sub') text = `<sub>${text}</sub>`
    if (vertAlign === 'sup') text = `<sup>${text}</sup>`
    if (underline) text = `<u>${text}</u>`
    if (bold && italic) {
      out += `<strong><em>${text}</em></strong>`
    } else if (bold) {
      out += `<strong>${text}</strong>`
    } else if (italic) {
      out += `<em>${text}</em>`
    } else {
      out += text
    }
  }
  return out
}

export function renderDocBlock(block: DocBlock, index: number): string {
  try {
    if (!block || typeof (block as DocBlock).kind !== 'string') return ''
    const i = index | 0
    switch ((block as DocBlock).kind) {
      case 'paragraph': {
        const b = block as Extract<DocBlock, { kind: 'paragraph' }>
        return `<p data-bp-block="${i}">${renderRuns(b.runs)}</p>`
      }
      case 'heading': {
        const b = block as Extract<DocBlock, { kind: 'heading' }>
        const lvl = (b as { level: number }).level
        const tag = lvl === 1 ? 'h1' : lvl === 2 ? 'h2' : lvl === 3 ? 'h3' : 'h3'
        return `<${tag} data-bp-block="${i}">${renderRuns(b.runs)}</${tag}>`
      }
      case 'listItem': {
        const b = block as Extract<DocBlock, { kind: 'listItem' }>
        return `<li data-bp-block="${i}">${renderRuns(b.runs)}</li>`
      }
      case 'table': {
        const b = block as Extract<DocBlock, { kind: 'table' }>
        const rows = Array.isArray(b.rows) ? b.rows : []
        let html = `<table data-bp-block="${i}">`
        for (const row of rows) {
          const cells = Array.isArray(row) ? row : []
          html += '<tr>'
          for (const cell of cells) {
            // a cell is `{runs, blocks?}` since the nested-table model; the bare runs array is the
            // pre-migration shape and still renders (old saved artifacts are not rewritten)
            const runs = Array.isArray(cell) ? (cell as DocRun[]) : ((cell as { runs?: DocRun[] })?.runs ?? [])
            const text = esc(runs.map((r) => String((r as DocRun)?.text ?? '')).join(''))
            const nested = Array.isArray(cell) ? [] : ((cell as { blocks?: DocBlock[] })?.blocks ?? [])
            let inner = text
            for (const nb of nested) inner += renderDocBlock(nb, i)
            html += `<td>${inner}</td>`
          }
          html += '</tr>'
        }
        html += '</table>'
        return html
      }
      default:
        return ''
    }
  } catch {
    return ''
  }
}

export function renderDoc(model: DocModel): string {
  try {
    if (!model || !Array.isArray((model as DocModel).blocks) || (model as DocModel).blocks.length === 0) return ''
    const blocks = (model as DocModel).blocks
    let html = '<div class="bp-doc">'
    let listBuf: { ordered: boolean; items: string[] } | null = null
    const flush = () => {
      if (!listBuf) return
      const tag = listBuf.ordered ? 'ol' : 'ul'
      html += `<${tag}>${listBuf.items.join('')}</${tag}>`
      listBuf = null
    }
    for (let i = 0; i < blocks.length; i++) {
      const b = blocks[i] as DocBlock
      if (!b || typeof (b as DocBlock).kind !== 'string') {
        flush()
        continue
      }
      if (b.kind === 'listItem') {
        const ordered = !!(b as Extract<DocBlock, { kind: 'listItem' }>).ordered
        const li = `<li data-bp-block="${i}">${renderRuns((b as Extract<DocBlock, { kind: 'listItem' }>).runs)}</li>`
        if (listBuf && listBuf.ordered === ordered) {
          listBuf.items.push(li)
        } else {
          flush()
          listBuf = { ordered, items: [li] }
        }
      } else {
        flush()
        html += renderDocBlock(b, i)
      }
    }
    flush()
    html += '</div>'
    return html
  } catch {
    return ''
  }
}
