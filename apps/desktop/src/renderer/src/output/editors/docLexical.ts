import { $createParagraphNode, $getRoot, $isElementNode, $isParagraphNode, ParagraphNode } from 'lexical'
import { $createHeadingNode, $isHeadingNode, HeadingNode } from '@lexical/rich-text'
import { $createListItemNode, $createListNode, $isListItemNode, $isListNode, ListItemNode, ListNode } from '@lexical/list'
import {
  $createTableCellNode,
  $createTableNode,
  $createTableRowNode,
  $isTableCellNode,
  $isTableNode,
  $isTableRowNode,
  TableCellNode,
  TableNode,
  TableRowNode,
} from '@lexical/table'
import { $createTextNode, $isTextNode, TextNode } from 'lexical'
import type { DocBlock, DocModel, DocRun } from '@fatiao/shared'
import { CJK_FALLBACK } from '@fatiao/shared'
import type { EditorState, Klass, LexicalEditor, LexicalNode } from 'lexical'

// Verified from lexical@0.50.0 dist/Lexical.dev.js + LexicalConstants.d.ts:
//   IS_BOLD = 1, IS_ITALIC = 1<<1, IS_UNDERLINE = 1<<3  (IS_STRIKETHROUGH = 1<<2 between italic and underline)
//   TextNode holds `format: number` bitmask + `style: string` CSS text (e.g. "color:#FF0000;font-size:12pt").
//   HeadingNode holds `__tag: 'h1'|'h2'|...` via getTag()/setTag().

const IS_BOLD = 1
const IS_ITALIC = 1 << 1
const IS_UNDERLINE = 1 << 3

export const DOC_LEXICAL_NODES: Array<Klass<LexicalNode>> = [
  HeadingNode,
  ParagraphNode,
  ListNode,
  ListItemNode,
  TableNode,
  TableRowNode,
  TableCellNode,
]

function clampHeadingLevel(level: number): 'h1' | 'h2' | 'h3' {
  // clamp out-of-range level to 3 (h3) — matches renderDoc's fallback
  if (level === 1) return 'h1'
  if (level === 2) return 'h2'
  return 'h3'
}

function quoteFamily(s: string): string {
  return '"' + s.replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"'
}

function buildStyle(run: DocRun): string {
  const parts: string[] = []
  if (typeof run.color === 'string' && /^#[0-9A-Fa-f]{6}$/.test(run.color)) {
    parts.push(`color:${run.color.toUpperCase()}`)
  }
  if (typeof run.size === 'number' && Number.isFinite(run.size)) {
    parts.push(`font-size:${run.size}pt`)
  }
  if (typeof run.fontFamily === 'string' && run.fontFamily.length > 0) {
    parts.push(`font-family:${quoteFamily(run.fontFamily)}${CJK_FALLBACK}`)
  }
  return parts.join(';')
}

function parseStyle(style: string): { color?: string; size?: number; fontFamily?: string } {
  const out: { color?: string; size?: number; fontFamily?: string } = {}
  if (!style) return out
  // style is like "color:#FF0000;font-size:12pt;font-family:"Foo", ..."
  for (const part of style.split(';')) {
    const seg = part.trim()
    if (!seg) continue
    const colon = seg.indexOf(':')
    if (colon === -1) continue
    const key = seg.slice(0, colon).trim().toLowerCase()
    const val = seg.slice(colon + 1).trim()
    if (key === 'color') {
      const m = val.match(/^#[0-9A-Fa-f]{6}$/)
      if (m) out.color = m[0].toUpperCase()
    } else if (key === 'font-size') {
      const m = val.match(/^([0-9]+(?:\.[0-9]+)?)pt$/i)
      if (m) {
        const n = Number(m[1])
        if (Number.isFinite(n)) out.size = n
      }
    } else if (key === 'font-family') {
      // extract first quoted family before CJK fallback
      // e.g. "\"My Font\", \"Microsoft YaHei\", ..."
      const q = val.match(/^\s*"((?:\\"|[^"])*)"/)
      if (q) {
        out.fontFamily = q[1].replace(/\\"/g, '"').replace(/\\\\/g, '\\')
      } else {
        const first = val.split(',')[0]?.trim()
        if (first) out.fontFamily = first.replace(/^"|"$/g, '')
      }
    }
  }
  return out
}

export function runToTextNode(run: DocRun): TextNode {
  const node = $createTextNode(run.text ?? '')
  let fmt = 0
  if (run.bold) fmt |= IS_BOLD
  if (run.italic) fmt |= IS_ITALIC
  if (run.underline) fmt |= IS_UNDERLINE
  if (fmt) node.setFormat(fmt)
  const style = buildStyle(run)
  if (style) node.setStyle(style)
  return node
}

export function textNodeToRun(node: TextNode): DocRun {
  const text = node.getTextContent()
  const fmt = node.getFormat()
  const style = node.getStyle()
  const parsed = parseStyle(style)
  const run: DocRun = { text }
  if (fmt & IS_BOLD) run.bold = true
  if (fmt & IS_ITALIC) run.italic = true
  if (fmt & IS_UNDERLINE) run.underline = true
  if (parsed.color) run.color = parsed.color
  if (parsed.size !== undefined) run.size = parsed.size
  if (parsed.fontFamily) run.fontFamily = parsed.fontFamily
  return run
}

function runsToParagraphChildren(runs: DocRun[]): TextNode[] {
  return runs.map((r) => runToTextNode(r))
}

export function docModelToLexicalState(model: DocModel, editor: LexicalEditor): void {
  editor.update(
    () => {
      const root = $getRoot()
      root.clear()
      const blocks: DocBlock[] = Array.isArray(model?.blocks) ? model.blocks : []
      for (const block of blocks) {
        if (!block || typeof (block as DocBlock).kind !== 'string') {
          root.append($createParagraphNode())
          continue
        }
        if (block.kind === 'paragraph') {
          const para = $createParagraphNode()
          const runs = Array.isArray((block as Extract<DocBlock, { kind: 'paragraph' }>).runs)
            ? (block as Extract<DocBlock, { kind: 'paragraph' }>).runs
            : []
          if (runs.length === 0) {
            root.append(para)
          } else {
            for (const t of runsToParagraphChildren(runs)) para.append(t)
            root.append(para)
          }
        } else if (block.kind === 'heading') {
          const lvl = (block as { level: number }).level
          const tag = clampHeadingLevel(typeof lvl === 'number' ? lvl : 3)
          const h = $createHeadingNode(tag)
          const runs = Array.isArray((block as Extract<DocBlock, { kind: 'heading' }>).runs)
            ? (block as Extract<DocBlock, { kind: 'heading' }>).runs
            : []
          if (runs.length === 0) {
            root.append(h)
          } else {
            for (const t of runsToParagraphChildren(runs)) h.append(t)
            root.append(h)
          }
        } else if (block.kind === 'listItem' || block.kind === 'table') {
          // ponytail: listItem/table mapping lands in the next two slices; degraded to a paragraph for now
          const para = $createParagraphNode()
          let flatRuns: DocRun[] = []
          if (block.kind === 'listItem') {
            flatRuns = Array.isArray((block as Extract<DocBlock, { kind: 'listItem' }>).runs)
              ? (block as Extract<DocBlock, { kind: 'listItem' }>).runs
              : []
          } else {
            const rows = Array.isArray((block as Extract<DocBlock, { kind: 'table' }>).rows)
              ? (block as Extract<DocBlock, { kind: 'table' }>).rows
              : []
            // first cell only
            const firstRow = Array.isArray(rows[0]) ? rows[0] : null
            const firstCell = firstRow && Array.isArray(firstRow[0]) ? (firstRow[0] as DocRun[]) : null
            flatRuns = Array.isArray(firstCell) ? firstCell : []
          }
          if (flatRuns.length > 0) {
            for (const t of runsToParagraphChildren(flatRuns)) para.append(t)
          }
          root.append(para)
        } else {
          root.append($createParagraphNode())
        }
      }
    },
    { discrete: true },
  )
}

function runsEqual(a: DocRun, b: DocRun): boolean {
  return (
    !!a.bold === !!b.bold &&
    !!a.italic === !!b.italic &&
    !!a.underline === !!b.underline &&
    (a.color ?? '') === (b.color ?? '') &&
    (a.size ?? -1) === (b.size ?? -1) &&
    (a.fontFamily ?? '') === (b.fontFamily ?? '')
  )
}

export function lexicalStateToDocModel(state: EditorState): DocModel {
  let blocks: DocBlock[] = []
  state.read(() => {
    const root = $getRoot()
    const children = root.getChildren()
    for (const child of children) {
      if ($isParagraphNode(child) || $isHeadingNode(child)) {
        const isHeading = $isHeadingNode(child)
        // Collect TextNodes; skip non-text children (future list/table)
        const runs: DocRun[] = []
        for (const c of (child as ParagraphNode | HeadingNode).getChildren()) {
          if ($isTextNode(c)) {
            const run = textNodeToRun(c as TextNode)
            // drop exactly-attribute-less empty text nodes
            const hasAttrs = !!run.bold || !!run.italic || !!run.underline || !!run.color || run.size !== undefined || !!run.fontFamily
            if (run.text === '' && !hasAttrs) continue
            // merge adjacent identical
            if (runs.length > 0 && runsEqual(runs[runs.length - 1]!, run)) {
              runs[runs.length - 1]!.text += run.text
            } else {
              runs.push(run)
            }
          } else if ($isElementNode(c)) {
            // inline wrapper unlikely; flatten its text children
            for (const gc of (c as unknown as { getChildren: () => LexicalNode[] }).getChildren()) {
              if ($isTextNode(gc)) {
                const run = textNodeToRun(gc as TextNode)
                const hasAttrs = !!run.bold || !!run.italic || !!run.underline || !!run.color || run.size !== undefined || !!run.fontFamily
                if (run.text === '' && !hasAttrs) continue
                if (runs.length > 0 && runsEqual(runs[runs.length - 1]!, run)) {
                  runs[runs.length - 1]!.text += run.text
                } else {
                  runs.push(run)
                }
              }
            }
          }
        }
        // empty paragraph still exports as {kind:'paragraph', runs:[]}
        if (isHeading) {
          const tag = (child as HeadingNode).getTag()
          const level: 1 | 2 | 3 = tag === 'h1' ? 1 : tag === 'h2' ? 2 : 3
          blocks.push({ kind: 'heading', level, runs })
        } else {
          blocks.push({ kind: 'paragraph', runs })
        }
      } else if ($isListNode(child) || $isListItemNode(child) || $isTableNode(child) || $isTableRowNode(child) || $isTableCellNode(child)) {
        // ponytail: listItem/table mapping lands in the next two slices; degraded to a paragraph for now
        // flatten text for degraded export
        const texts: string[] = []
        const collect = (n: LexicalNode) => {
          if ($isTextNode(n)) texts.push((n as TextNode).getTextContent())
          else if ($isElementNode(n)) {
            for (const ch of (n as unknown as { getChildren: () => LexicalNode[] }).getChildren()) collect(ch)
          }
        }
        collect(child)
        const joined = texts.join('')
        if (joined) blocks.push({ kind: 'paragraph', runs: [{ text: joined }] })
        else blocks.push({ kind: 'paragraph', runs: [] })
      } else {
        // unknown node kind — degrade gracefully
        blocks.push({ kind: 'paragraph', runs: [] })
      }
    }
  })
  return { version: 1, blocks }
}


