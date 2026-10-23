/**
 * mdSanitize — pure (no DOM, no React) normaliser for the markdown WYSIWYG
 * canvas. `document.execCommand('insertUnorderedList')` inside a heading or a
 * paragraph produces invalid nesting (`<h1><ul>…</ul></h1>`, `<p><ul>…</ul></p>`)
 * and turndown then saves it as the wrong block (or loses the text). The editor
 * runs `normalizeMarkdownHtml` on the canvas HTML after every block command.
 *
 * Rules:
 *  - unwrap `ul`/`ol`/`blockquote`/`table`/`pre` that landed inside `p`/`h1`-`h6`,
 *    keeping document order (a wrapper that held `before <ul> after` becomes
 *    `<p>before</p><ul>…</ul><p>after</p>`);
 *  - a heading that received a list keeps its text: the heading is re-emitted
 *    before the list, seeded from the list text when the heading has no inline
 *    text of its own (`<h1><ul><li>x</li></ul></h1>` -> `<h1>x</h1><ul><li>x</li></ul>`);
 *  - a blockquote that holds nothing but a list/table/pre is unwrapped (quote
 *    applied to a list item must save as the list, not as a quote);
 *  - no text is dropped; wrappers emptied by the move are removed.
 */
type TextNode = { kind: 'text'; text: string }
type ElNode = { kind: 'el'; tag: string; attrs: string; children: MdNode[] }
type MdNode = TextNode | ElNode

const VOID_TAGS = new Set([
  'area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr',
])
const FLOW_BLOCKS = new Set(['ul', 'ol', 'blockquote', 'table', 'pre'])
const SPLITTABLE = new Set(['p', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6'])

export function escapeHtmlText(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

export function escapeHtmlAttr(s: string): string {
  return escapeHtmlText(s).replace(/"/g, '&quot;')
}

/** Inline-code HTML for a selection (empty selection -> empty `<code>`). */
export function inlineCodeHtml(text: string): string {
  return `<code>${escapeHtmlText(text)}</code>`
}

function parseHtml(html: string): ElNode {
  const root: ElNode = { kind: 'el', tag: '', attrs: '', children: [] }
  const stack: ElNode[] = [root]
  const re = /<!--[\s\S]*?-->|<\/?([a-zA-Z][^\s/>]*)((?:"[^"]*"|'[^']*'|[^>"'])*?)(\/?)>/g
  let last = 0
  let m: RegExpExecArray | null
  while ((m = re.exec(html)) != null) {
    const top = stack[stack.length - 1]
    if (m.index > last) top.children.push({ kind: 'text', text: html.slice(last, m.index) })
    last = re.lastIndex
    const tag = (m[1] ?? '').toLowerCase()
    if (tag === '') continue // comment — dropped
    if (m[0].startsWith('</')) {
      for (let i = stack.length - 1; i > 0; i--) {
        if (stack[i].tag === tag) { stack.length = i; break }
      }
      continue
    }
    const el: ElNode = { kind: 'el', tag, attrs: (m[2] ?? '').trim(), children: [] }
    top.children.push(el)
    if (!VOID_TAGS.has(tag) && m[3] !== '/') stack.push(el)
  }
  if (last < html.length) stack[stack.length - 1].children.push({ kind: 'text', text: html.slice(last) })
  return root
}

function serialize(nodes: MdNode[]): string {
  let out = ''
  for (const n of nodes) {
    if (n.kind === 'text') { out += n.text; continue }
    const attrs = n.attrs ? ` ${n.attrs}` : ''
    out += VOID_TAGS.has(n.tag)
      ? `<${n.tag}${attrs}>`
      : `<${n.tag}${attrs}>${serialize(n.children)}</${n.tag}>`
  }
  return out
}

function textOf(nodes: MdNode[]): string {
  return nodes.map((n) => (n.kind === 'text' ? n.text : textOf(n.children))).join('')
}

function isFlowBlock(n: MdNode): n is ElNode {
  return n.kind === 'el' && FLOW_BLOCKS.has(n.tag)
}

function splitWrapper(wrapper: ElNode, children: MdNode[]): MdNode[] {
  const seq: Array<{ kind: 'inline'; nodes: MdNode[] } | { kind: 'block'; node: ElNode }> = []
  for (const c of children) {
    if (isFlowBlock(c)) { seq.push({ kind: 'block', node: c }); continue }
    const tail = seq[seq.length - 1]
    if (tail && tail.kind === 'inline') tail.nodes.push(c)
    else seq.push({ kind: 'inline', nodes: [c] })
  }
  const out: MdNode[] = []
  let keptInline = false
  for (const item of seq) {
    if (item.kind === 'block') { out.push(item.node); continue }
    if (item.nodes.every((x) => x.kind === 'text' && x.text.trim() === '')) continue
    out.push({ kind: 'el', tag: wrapper.tag, attrs: wrapper.attrs, children: item.nodes })
    keptInline = true
  }
  if (!keptInline && /^h[1-6]$/.test(wrapper.tag)) {
    // Heading text moved into the list by execCommand — give it back.
    const firstBlock = seq.find((s) => s.kind === 'block') as { kind: 'block'; node: ElNode } | undefined
    const text = firstBlock ? textOf(firstBlock.node.children).replace(/\s+/g, ' ').trim() : ''
    if (text !== '') {
      out.unshift({ kind: 'el', tag: wrapper.tag, attrs: wrapper.attrs, children: [{ kind: 'text', text }] })
    }
  }
  return out
}

function normalizeNodes(nodes: MdNode[]): MdNode[] {
  const out: MdNode[] = []
  for (const n of nodes) {
    if (n.kind === 'text') { out.push(n); continue }
    const children = normalizeNodes(n.children)
    if (n.tag === 'blockquote') {
      const meaningful = children.filter((c) => c.kind === 'el' || c.text.trim() !== '')
      const only = meaningful.length === 1 ? meaningful[0] : null
      if (only && isFlowBlock(only) && only.tag !== 'blockquote') { out.push(only); continue }
      out.push({ kind: 'el', tag: n.tag, attrs: n.attrs, children })
      continue
    }
    if (SPLITTABLE.has(n.tag) && children.some(isFlowBlock)) {
      out.push(...splitWrapper(n, children))
      continue
    }
    out.push({ kind: 'el', tag: n.tag, attrs: n.attrs, children })
  }
  return out
}

export function normalizeMarkdownHtml(html: string): string {
  if (!html) return html
  return serialize(normalizeNodes(parseHtml(html).children))
}
