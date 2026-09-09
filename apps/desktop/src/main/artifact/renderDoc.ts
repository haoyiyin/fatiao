import type { DocBlock, DocModel, DocRun } from './officeModel'

function esc(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
}

function renderRuns(runs: DocRun[]): string {
  if (!Array.isArray(runs) || runs.length === 0) return ''
  let out = ''
  for (const r of runs) {
    let t = esc(String((r as DocRun)?.text ?? ''))
    const bold = !!(r as DocRun)?.bold
    const italic = !!(r as DocRun)?.italic
    if (bold) t = `<strong>${t}</strong>`
    if (italic) t = `<em>${t}</em>`
    // when both true, nesting ends up <em><strong>x</strong></em> (or reverse); spec allows any order
    // To produce <strong><em>x</em></strong> we would need to wrap bold outer. Current order: bold inner, italic outer.
    // Fix: wrap both together explicitly so order stable.
    if (bold && italic) t = `<strong><em>${esc(String((r as DocRun)?.text ?? ''))}</em></strong>`
    out += t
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
        // dirty level -> h3 fallback; alternatively could be p but spec says h3 or p — choose h3
        return `<${tag} data-bp-block="${i}">${renderRuns(b.runs)}</${tag}>`
      }
      case 'listItem': {
        // not used directly; renderDoc handles grouping. Fallback single <li>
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
    // if nothing rendered inside, return '' per spec (empty model case already handled, but list-only etc.)
    // Only return '' when blocks empty — already returned. Non-empty blocks always produce container.
    return html
  } catch {
    return ''
  }
}
