import type { DocBlock, DocModel, DocRun } from './model'

function esc(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
}

// CJK fallback: preference not override — emit run family first then guarantee CJK coverage.
// Chose 3 widely-available CJK faces + generic fallback; covers Win/macOS/Linux Noto fallback.
function cssQuote(s: string): string {
  return '"' + s.replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"'
}
export const CJK_FALLBACK = ', "Microsoft YaHei", "PingFang SC", "Noto Sans SC", sans-serif'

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
    // ponytail: no w:highlight, w:vertAlign, theme colors. Upgrade when those land.
    const styleParts: string[] = []
    if (/^#[0-9A-Fa-f]{6}$/.test(color)) styleParts.push(`color:${color}`)
    if (size != null) styleParts.push(`font-size:${size}pt`)
    if (fontFamily) styleParts.push(`font-family:${esc(cssQuote(fontFamily) + CJK_FALLBACK)}`)
    if (styleParts.length) text = `<span style="${styleParts.join(';')}">${text}</span>`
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
          for (const cellRuns of cells) {
            const runs = Array.isArray(cellRuns) ? (cellRuns as DocRun[]) : []
            const text = esc(runs.map((r) => String((r as DocRun)?.text ?? '')).join(''))
            html += `<td>${text}</td>`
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
