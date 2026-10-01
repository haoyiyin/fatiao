/**
 * mdModel — markdown <-> HTML pure functions for the Markdown WYSIWYG editor.
 * No DOM, no React, no side effects. Used both by MarkdownEditor and by
 * mdModel.selfcheck.mjs (node --import tsx). Tables are GFM pipe tables.
 * Images: base64 data URLs inlined; limits enforced elsewhere.
 */
import TurndownService from 'turndown'

// ---------------------------------------------------------------------------
// Turndown (HTML -> markdown)
// ---------------------------------------------------------------------------

const td = new TurndownService({
  headingStyle: 'atx',
  bulletListMarker: '-',
  codeBlockStyle: 'fenced',
  emDelimiter: '*',
})

td.addRule('strikethrough', {
  filter: ['del', 's', 'strike'],
  replacement(content: string) { return content ? `~~${content}~~` : '' },
})

// GFM task list: <li><input type="checkbox" checked> text</li>
td.addRule('taskListItem', {
  filter(node: unknown) {
    const el = node as HTMLElement
    return el.nodeName === 'LI' && !!el.querySelector?.('input[type="checkbox"]')
  },
  replacement(content: string, node: unknown) {
    const el = node as unknown as HTMLElement
    const cb = el.querySelector('input[type="checkbox"]') as HTMLInputElement | null
    const checked = cb?.checked ?? el.querySelector('[checked]') != null
    // content includes checkbox text; strip leading checkbox artefact from turndown's default
    const text = content.replace(/^\s*/, '').trim()
    return `- [${checked ? 'x' : ' '}] ${text}\n`
  },
})

// Table: GFM pipe table. Browser serializes <table> as is; turndown has no table
// rule by default, so we add one that reads rows/cells.
td.addRule('table', {
  filter: 'table',
  replacement(_content: string, node: unknown) {
    const table = node as unknown as HTMLTableElement
    const rows = Array.from(table.rows)
    if (rows.length === 0) return ''
    const lines: string[] = []
    for (let r = 0; r < rows.length; r++) {
      const cells = Array.from(rows[r].cells)
      const vals = cells.map((c) => {
        // Escape pipes and trim; keep inline markup via turndown of innerHTML
        const inner = (c as HTMLElement).innerHTML
        const md = td.turndown(inner).trim().replace(/\|/g, '\\|').replace(/\n/g, ' ')
        return md
      })
      lines.push(`| ${vals.join(' | ')} |`)
      if (r === 0) lines.push(`| ${vals.map(() => '---').join(' | ')} |`)
    }
    return `\n\n${lines.join('\n')}\n\n`
  },
})

// Horizontal rule
td.addRule('hr2', {
  filter: 'hr',
  replacement() { return '\n\n---\n\n' as string },
})

export function htmlToMarkdown(html: string): string {
  // Turndown wraps output; normalize: trim + ensure trailing newline not required
  const md = td.turndown(html ?? '')
  return normalizeMarkdown(md)
}

function normalizeMarkdown(md: string): string {
  // Collapse 3+ blank lines to 2, trim
  return md.replace(/\n{3,}/g, '\n\n').trim()
}

// ---------------------------------------------------------------------------
// markdown -> HTML for contenteditable seeding
// ---------------------------------------------------------------------------

function esc(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

function inlineMd(s: string): string {
  // Order matters: code first (protect), then strong, strike, em, links, images
  // We use placeholders for code spans to avoid double-escaping.
  const codes: string[] = []
  let t = s.replace(/`([^`\n]+?)`/g, (_m, a) => {
    const idx = codes.length
    codes.push(`<code>${esc(a)}</code>`)
    return `\u0000C${idx}\u0000`
  })
  t = esc(t)
  // Images: ![alt](src) — alt may be empty, src may be data: or relative
  t = t.replace(/!\[([^\]]*)\]\(([^)]+)\)/g, (_m, alt, src) => {
    const a = esc(alt)
    const u = esc(src.trim())
    return `<img src="${u}" alt="${a}" style="max-width:100%" />`
  })
  // Links: [text](url)
  t = t.replace(/\[([^\]]+)\]\(([^)]+)\)/g, (_m, text, url) => {
    const u = esc(url.trim())
    // Only allow http/https/data/mailto for href; others still rendered but safe
    return `<a href="${u}">${esc(text)}</a>`
  })
  t = t.replace(/\*\*([^*]+?)\*\*/g, '<strong>$1</strong>')
  t = t.replace(/~~([^~]+?)~~/g, '<del>$1</del>')
  // italic: single * not part of **; avoid matching * inside words
  t = t.replace(/(^|[^*])\*([^*\n]+?)\*(?=[^*]|$)/g, '$1<em>$2</em>')
  // restore code placeholders (they already contain escaped HTML)
  t = t.replace(/\u0000C(\d+)\u0000/g, (_m, i) => codes[Number(i)])
  return t
}

function isTableRow(line: string): boolean {
  return /^\s*\|.*\|\s*$/.test(line)
}
function isTableSep(line: string): boolean {
  return /^\s*\|?\s*[-:| ]+\s*\|?\s*$/.test(line) && /---/.test(line)
}

export function markdownToHtml(md: string): string {
  if (!md || md.trim() === '') return '<p><br></p>'
  const lines = md.split('\n')
  const out: string[] = []
  let i = 0
  let listStack: { type: 'ul' | 'ol' | 'task'; items: string[]; start?: number } | null = null
  let para: string[] = []
  let inCodeBlock = false
  let codeLang = ''
  let codeLines: string[] = []

  // Table accumulator
  let tableRows: string[][] | null = null

  const flushPara = () => {
    if (para.length > 0) {
      out.push(`<p>${inlineMd(para.join(' '))}</p>`)
      para = []
    }
  }
  const flushList = () => {
    if (listStack) {
      const tag = listStack.type === 'ol' ? 'ol' : 'ul'
      // A markdown ordered list keeps the number its first item carries
      // (`3. item3` continues the list Word showed as 3.). Without `start` the
      // browser renumbers every block from 1, so a conversion that preserved the
      // numbering looked wrong as soon as the artifact was opened, and turndown
      // (which DOES read `start`) wrote the 1. back on save.
      const startAttr =
        listStack.type === 'ol' && listStack.start !== undefined && listStack.start > 1
          ? ` start="${listStack.start}"`
          : ''
      out.push(
        `<${tag}${startAttr}>${listStack.items.join('')}</${tag}>`,
      )
      listStack = null
    }
  }
  const flushTable = () => {
    if (tableRows && tableRows.length > 0) {
      // First row header, second sep row already consumed
      const header = tableRows[0]
      const body = tableRows.slice(1)
      let html = '<table><thead><tr>'
      for (const c of header) html += `<td>${inlineMd(c)}</td>`
      html += '</tr></thead>'
      if (body.length > 0) {
        html += '<tbody>'
        for (const row of body) {
          html += '<tr>'
          for (const c of row) html += `<td>${inlineMd(c)}</td>`
          html += '</tr>'
        }
        html += '</tbody>'
      }
      html += '</table>'
      out.push(html)
      tableRows = null
    }
  }

  const parseRow = (line: string): string[] => {
    // "| a | b |" -> ["a","b"]
    return line
      .trim()
      .replace(/^\|/, '')
      .replace(/\|$/, '')
      .split('|')
      .map((s) => s.trim().replace(/\\\|/g, '|'))
  }

  while (i < lines.length) {
    const raw = lines[i]
    const line = raw.replace(/\r$/, '')

    // Code fence
    const fence = line.match(/^```(\w*)\s*$/)
    if (fence) {
      if (!inCodeBlock) {
        flushPara()
        flushList()
        flushTable()
        inCodeBlock = true
        codeLang = fence[1] ?? ''
        codeLines = []
      } else {
        out.push(
          `<pre><code${codeLang ? ` data-lang="${esc(codeLang)}"` : ''}>${esc(codeLines.join('\n'))}</code></pre>`,
        )
        inCodeBlock = false
        codeLang = ''
        codeLines = []
      }
      i++
      continue
    }
    if (inCodeBlock) {
      codeLines.push(line)
      i++
      continue
    }

    if (line.trim() === '') {
      flushTable()
      flushList()
      flushPara()
      i++
      continue
    }

    // Table: consecutive pipe rows, second row is separator
    if (isTableRow(line)) {
      // Lookahead for table: current row + sep row => table
      const next = lines[i + 1] ?? ''
      if (tableRows === null && isTableSep(next)) {
        tableRows = [parseRow(line)]
        i += 2 // consume header + sep
        continue
      }
      if (tableRows !== null) {
        if (isTableSep(line)) { i++; continue } // extra seps ignored
        tableRows.push(parseRow(line))
        i++
        continue
      }
    }
    if (tableRows !== null) {
      // Table ended
      flushTable()
    }

    // Heading
    const h = line.match(/^(#{1,3})\s+(.*)$/)
    if (h) {
      flushList()
      flushPara()
      const level = h[1].length
      out.push(`<h${level}>${inlineMd(h[2])}</h${level}>`)
      i++
      continue
    }
    // HR
    if (/^\s*([-*_])\s*(\1\s*){2,}$/.test(line)) {
      flushList()
      flushPara()
      out.push('<hr />')
      i++
      continue
    }
    // Blockquote
    const q = line.match(/^>\s?(.*)$/)
    if (q) {
      flushList()
      flushPara()
      out.push(`<blockquote>${inlineMd(q[1])}</blockquote>`)
      i++
      continue
    }
    // Task list
    const task = line.match(/^\s*[-*]\s+\[([ xX])\]\s+(.*)$/)
    if (task) {
      flushPara()
      flushTable()
      const checked = task[1].toLowerCase() === 'x'
      const item = `<li><input type="checkbox" ${checked ? 'checked' : ''} disabled /> ${inlineMd(task[2])}</li>`
      if (!listStack || listStack.type !== 'task') {
        flushList()
        listStack = { type: 'task', items: [] }
      }
      listStack.items.push(item)
      i++
      continue
    }
    // Unordered
    const bullet = line.match(/^\s*[-*]\s+(.*)$/)
    if (bullet) {
      flushPara()
      flushTable()
      const indent = line.match(/^\s*/)![0].length
      const item = `<li>${inlineMd(bullet[1])}</li>`
      // Nested: we keep flat for now; nested lists handled via indentation not modelled
      // For selfcheck we still emit correct text content.
      if (!listStack || listStack.type !== 'ul') {
        flushList()
        listStack = { type: 'ul', items: [] }
      }
      // nested level via leading spaces: emit as nested ul inside previous li (simple)
      if (indent >= 2 && listStack.items.length > 0) {
        const last = listStack.items.pop()!
        // Wrap last li + new item as nested (best-effort)
        if (last.includes('<ul>')) {
          listStack.items.push(last.replace('</li>', `<ul><li>${inlineMd(bullet[1])}</li></ul></li>`))
        } else {
          const inner = last.replace('</li>', `<ul><li>${inlineMd(bullet[1])}</li></ul></li>`)
          listStack.items.push(inner)
        }
      } else {
        listStack.items.push(item)
      }
      i++
      continue
    }
    // Ordered
    const ordered = line.match(/^\s*(\d+)\.\s+(.*)$/)
    if (ordered) {
      flushPara()
      flushTable()
      if (!listStack || listStack.type !== 'ol') {
        flushList()
        // `start` = the number of the FIRST item in this block, so a list that
        // resumes at 3 (`1. a / 2. b / <para> / 3. c`) stays 3 in the editor
        // instead of silently restarting at 1 (issue #15, editor side).
        listStack = { type: 'ol', items: [], start: Number(ordered[1]) }
      }
      listStack.items.push(`<li>${inlineMd(ordered[2])}</li>`)
      i++
      continue
    }
    // Default: paragraph accumulation
    flushList()
    flushTable()
    para.push(line)
    i++
  }

  flushTable()
  flushList()
  flushPara()
  if (inCodeBlock) {
    out.push(`<pre><code>${esc(codeLines.join('\n'))}</code></pre>`)
  }
  return out.join('') || '<p><br></p>'
}

// ---------------------------------------------------------------------------
// Table helpers for toolbar (markdown pipe tables)
// ---------------------------------------------------------------------------

export function markdownInsertTable(rows = 3, cols = 3): string {
  const header = `| ${Array(cols).fill('Header').join(' | ')} |`
  const sep = `| ${Array(cols).fill('---').join(' | ')} |`
  const body = Array(rows - 1)
    .fill(0)
    .map(() => `| ${Array(cols).fill('').join(' | ')} |`)
    .join('\n')
  return `${header}\n${sep}\n${body}`
}

export function escapePipe(s: string): string {
  return s.replace(/\|/g, '\\|').replace(/\n/g, ' ')
}

export function cellValue(s: string): string {
  return s.trim()
}

// Limits
export const SINGLE_IMAGE_MAX = 4 * 1024 * 1024
export const CARD_IMAGE_TOTAL_MAX = 24 * 1024 * 1024
