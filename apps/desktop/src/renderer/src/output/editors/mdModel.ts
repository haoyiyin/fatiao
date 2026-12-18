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
        // Escape pipes and trim; keep inline markup via turndown of innerHTML.
        // A line break inside a cell (`x<br>y`, or two blocks in one cell) is
        // written back as the literal `<br>`: turndown renders <br> as a hard
        // break (`"  \n"`), and collapsing that newline to a space lost the
        // break for good (bug #5). `<br>` is read back as a line break by
        // inlineMd, so the cell is a fixed point.
        const inner = (c as HTMLElement).innerHTML
        const md = td.turndown(inner).trim().replace(/\|/g, '\\|').replace(/[ \t]*\n[ \t]*/g, '<br>')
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

/** Escape text for interpolation inside a double- or single-quoted HTML attribute. */
export function escAttr(s: string): string {
  return esc(s)
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

// URL validation is deliberately conservative: browsers ignore ASCII control
// characters and whitespace inside URL schemes (`java\nscript:`), so inspect a
// compact form without them before deciding whether a scheme is allowed.
const URL_CONTROL_AND_SPACE = /[\u0000-\u0020\u007f-\u009f]/g

/** `<a href>` / applyLink allowlist: http(s), mailto, or a scheme-less relative/anchor URL. */
export function isSafeLinkUrl(raw: string): boolean {
  const url = typeof raw === 'string' ? raw.trim() : ''
  if (url === '') return false
  const compact = url.replace(URL_CONTROL_AND_SPACE, '')
  if (compact === '') return false
  if (/^(?:#|\/|\.\.?\/|\?)/.test(compact)) return true
  const scheme = compact.match(/^([a-z][a-z0-9+.-]*):/i)
  if (scheme) {
    const s = scheme[1].toLowerCase()
    return s === 'http' || s === 'https' || s === 'mailto'
  }
  return true
}

/** `<img src>` allowlist: http(s) or non-SVG data:image/ URLs. */
export function isSafeImageSrc(raw: string): boolean {
  const url = typeof raw === 'string' ? raw.trim() : ''
  if (url === '') return false
  const compact = url.replace(URL_CONTROL_AND_SPACE, '')
  if (compact === '') return false
  const lower = compact.toLowerCase()
  if (lower.startsWith('http:') || lower.startsWith('https:')) return true
  if (lower.startsWith('data:image/')) return !lower.startsWith('data:image/svg')
  return false
}

// Exactly the characters turndown escapes on the write path: its
// `markdownEscapes` (`\\ \` \* \_ \[ \]` and a leading `#`), its
// `escapeLinkDestination` (`( )`), plus the pipe the table rule adds. A
// backslash before anything else is literal text, so `C:\temp` and a
// two-character `\n` survive as written.
const MD_ESCAPABLE = '\\`*_[]()|#'

/**
 * Single unescape step for every markdown-text -> HTML-text site: the one place
 * that decides what `\\x` means. `onEscaped` receives the escaped character,
 * so inlineMd can turn it into literal text *before* the inline-markup pass
 * instead of after it (otherwise the `*` in `2 \\* 3 \\* 4` is re-read as an
 * emphasis delimiter and the user's asterisks disappear).
 */
function mapEscapes(s: string, onEscaped: (ch: string) => string): string {
  let out = ''
  for (let i = 0; i < s.length; i++) {
    if (s[i] === '\\' && i + 1 < s.length && MD_ESCAPABLE.includes(s[i + 1])) out += onEscaped(s[++i])
    else out += s[i]
  }
  return out
}

/** Markdown text -> the text the user sees. */
export function unescapeMd(s: string): string {
  return mapEscapes(s, (ch) => ch)
}

function inlineMd(s: string): string {
  // Order matters, and it is load-bearing:
  //   1. hold back code spans / `<br>` / links / images (literal content),
  //   2. unescape what turndown escaped,
  //   3. HTML-escape the remaining text,
  //   4. inline markup, then put the held fragments back.
  // Code spans come first because turndown never escapes inside <code>
  // (`node.isCode`): a `\_` there is a real backslash and underscore.
  const held: string[] = []
  const hold = (html: string): string => `\u0000C${held.push(html) - 1}\u0000`
  let t = s.replace(/`([^`\n]+?)`/g, (_m, a) => hold(`<code>${esc(a)}</code>`))
  // `<br>` is how a line break travels inside a table cell / list item; escaping
  // it to `&lt;br&gt;` is what showed the user the literal characters.
  t = t.replace(/<br\s*\/?>/gi, () => hold('<br>'))
  // Links and images are parsed BEFORE the unescape so a `\)` inside the URL is
  // content and not the closing delimiter (turndown writes
  // `[t](https://x/a\_\(b\)\_c)`), then attribute-escaped exactly once — the
  // old order escaped already-escaped text, so `&` grew a level per save (bug #4).
  // One level of *unescaped* parens is also accepted, because hand-written
  // markdown (`[t](https://x/a_(b)_c)`, an agent import) would otherwise have the
  // href truncated at the first `)`.
  t = t.replace(/!\[((?:\\.|[^\]\\])*)\]\(((?:\\.|[^)\\()]|\((?:[^()\\]|\\.)*\))+)\)/g, (_m, alt: string, src: string) => {
    const rawAlt = unescapeMd(alt)
    const rawSrc = unescapeMd(src.trim())
    if (!isSafeImageSrc(rawSrc)) return hold(esc(rawAlt))
    return hold(`<img src="${escAttr(rawSrc)}" alt="${escAttr(rawAlt)}" style="max-width:100%" />`)
  })
  t = t.replace(/\[((?:\\.|[^\]\\])+)\]\(((?:\\.|[^)\\()]|\((?:[^()\\]|\\.)*\))+)\)/g, (_m, text: string, url: string) => {
    const rawText = unescapeMd(text)
    const rawUrl = unescapeMd(url.trim())
    if (!isSafeLinkUrl(rawUrl)) return hold(esc(rawText))
    return hold(`<a href="${escAttr(rawUrl)}">${esc(rawText)}</a>`)
  })
  // Steps 2 then 3: the escaped character becomes literal text (held, so the
  // emphasis pass below cannot re-read it as a delimiter) and the rest is
  // HTML-escaped. Without the unescape the backslashes turndown wrote are shown
  // to the user and double on every save (bug #1, 118 -> 311 chars in 4 cycles).
  t = mapEscapes(esc(t), (ch) => hold(esc(ch)))
  t = t.replace(/\*\*([^*]+?)\*\*/g, '<strong>$1</strong>')
  t = t.replace(/~~([^~]+?)~~/g, '<del>$1</del>')
  // italic: single * not part of **; avoid matching * inside words
  t = t.replace(/(^|[^*])\*([^*\n]+?)\*(?=[^*]|$)/g, '$1<em>$2</em>')
  // restore held fragments (they already contain escaped HTML)
  t = t.replace(/\u0000C(\d+)\u0000/g, (_m, i) => held[Number(i)] ?? '')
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
          ? ` start="${escAttr(String(listStack.start))}"`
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
    // "| a | b |" -> ["a","b"]. Split on UNESCAPED pipes only: a `\|` is cell
    // content, and the escape is left in place for the shared unescape step
    // (splitting first and repairing afterwards turned `x\|y` into the cells
    // `x\` + `y` — a stray column plus a literal backslash, bug #3).
    const body = line.trim().replace(/^\|/, '').replace(/\|$/, '')
    const cells: string[] = []
    let cur = ''
    for (let k = 0; k < body.length; k++) {
      if (body[k] === '\\' && body[k + 1] === '|') {
        cur += '\\|'
        k++
      } else if (body[k] === '|') {
        cells.push(cur)
        cur = ''
      } else {
        cur += body[k]
      }
    }
    cells.push(cur)
    return cells.map((s) => s.trim())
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
          `<pre><code${codeLang ? ` data-lang="${escAttr(codeLang)}"` : ''}>${esc(codeLines.join('\n'))}</code></pre>`,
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

    // Heading. `#{1,6}`: a Word import's `#### Section` used to render as the
    // literal text `#### Section`, which the next save escaped to `\####`, and it
    // grew from there (bug #2). A leading `\#` is not a heading — it is text.
    const h = line.match(/^(#{1,6})\s+(.*)$/)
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
      const item = `<li><input type="checkbox" ${checked ? 'checked' : ''} disabled /> ${inlineMd(task[2].trimEnd())}</li>`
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
      const item = `<li>${inlineMd(bullet[1].trimEnd())}</li>`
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
          listStack.items.push(last.replace('</li>', `<ul><li>${inlineMd(bullet[1].trimEnd())}</li></ul></li>`))
        } else {
          const inner = last.replace('</li>', `<ul><li>${inlineMd(bullet[1].trimEnd())}</li></ul></li>`)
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
      listStack.items.push(`<li>${inlineMd(ordered[2].trimEnd())}</li>`)
      i++
      continue
    }
    // Continuation of the previous list item. Turndown writes a `<br>` inside an
    // <li> as a hard break plus an indented line (`-   a  \n    b`); without this
    // the second line fell out of the list and the item reopened as a paragraph
    // (bug #5). The break is emitted as `<br>` — the same shape the table cell
    // uses — so the next save writes the same markdown back: a fixed point.
    if (listStack && /^\s{2,}\S/.test(line)) {
      const last = listStack.items.pop()!
      listStack.items.push(last.replace(/<\/li>$/, `<br>${inlineMd(line.trim())}</li>`))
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
