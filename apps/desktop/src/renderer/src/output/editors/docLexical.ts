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

function clampListLevel(level: unknown): number {
  if (typeof level !== 'number' || !Number.isFinite(level)) return 0
  const f = Math.floor(level)
  return f < 0 ? 0 : f
}

function appendRunsToListItem(item: ListItemNode, runs: DocRun[]): void {
  if (runs.length === 0) return
  for (const t of runsToParagraphChildren(runs)) item.append(t)
}

export function docModelToLexicalState(model: DocModel, editor: LexicalEditor): void {
  editor.update(
    () => {
      const root = $getRoot()
      root.clear()
      const blocks: DocBlock[] = Array.isArray(model?.blocks) ? model.blocks : []
      let listStack: ListNode[] = []
      let itemStack: ListItemNode[] = []
      let prevEffective = -1
      const resetLists = () => {
        listStack = []
        itemStack = []
        prevEffective = -1
      }
      for (const block of blocks) {
        if (!block || typeof (block as DocBlock).kind !== 'string') {
          resetLists()
          root.append($createParagraphNode())
          continue
        }
        if (block.kind === 'paragraph') {
          resetLists()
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
          resetLists()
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
        } else if (block.kind === 'listItem') {
          const rawLevel = (block as Extract<DocBlock, { kind: 'listItem' }>).level
          const rawOrdered = (block as Extract<DocBlock, { kind: 'listItem' }>).ordered
          const clampedLevel = clampListLevel(rawLevel)
          const ordered = rawOrdered === true
          const desiredType = ordered ? 'number' : 'bullet'
          let effectiveLevel: number
          if (prevEffective === -1) {
            // first item in this run always level 0
            effectiveLevel = Math.min(clampedLevel, 0)
          } else if (clampedLevel > prevEffective + 1) {
            // level jump >1 is clamped to one deeper only
            effectiveLevel = prevEffective + 1
          } else {
            effectiveLevel = clampedLevel
          }
          const runs = Array.isArray((block as Extract<DocBlock, { kind: 'listItem' }>).runs)
            ? (block as Extract<DocBlock, { kind: 'listItem' }>).runs
            : []
          // ensure stacks sized correctly before inserting
          if (listStack.length === 0) {
            // must be level 0 after clamping
            effectiveLevel = 0
            const list = $createListNode(desiredType as 'bullet' | 'number')
            root.append(list)
            listStack = [list]
            const item = $createListItemNode()
            appendRunsToListItem(item, runs)
            list.append(item)
            itemStack = [item]
          } else {
            const curDepth = listStack.length - 1
            if (effectiveLevel > curDepth) {
              // nest one level deeper inside previous item
              const parentItem = itemStack[curDepth]!
              const list = $createListNode(desiredType as 'bullet' | 'number')
              parentItem.append(list)
              listStack.push(list)
              const item = $createListItemNode()
              appendRunsToListItem(item, runs)
              list.append(item)
              if (itemStack.length <= effectiveLevel) itemStack.length = effectiveLevel + 1
              itemStack[effectiveLevel] = item
            } else if (effectiveLevel === curDepth) {
              const curList = listStack[effectiveLevel]!
              if (curList.getListType() !== desiredType) {
                // same-level ordered switch starts new sibling list
                const parent = effectiveLevel === 0 ? root : itemStack[effectiveLevel - 1]!
                const list = $createListNode(desiredType as 'bullet' | 'number')
                parent.append(list)
                listStack[effectiveLevel] = list
                const item = $createListItemNode()
                appendRunsToListItem(item, runs)
                list.append(item)
                itemStack[effectiveLevel] = item
              } else {
                const item = $createListItemNode()
                appendRunsToListItem(item, runs)
                curList.append(item)
                itemStack[effectiveLevel] = item
              }
            } else {
              // effectiveLevel < curDepth — going shallower
              listStack.length = effectiveLevel + 1
              itemStack.length = effectiveLevel + 1
              const curList = listStack[effectiveLevel]!
              if (curList.getListType() !== desiredType) {
                const parent = effectiveLevel === 0 ? root : itemStack[effectiveLevel - 1]!
                const list = $createListNode(desiredType as 'bullet' | 'number')
                parent.append(list)
                listStack[effectiveLevel] = list
                const item = $createListItemNode()
                appendRunsToListItem(item, runs)
                list.append(item)
                if (itemStack.length <= effectiveLevel) itemStack.length = effectiveLevel + 1
                itemStack[effectiveLevel] = item
              } else {
                const item = $createListItemNode()
                appendRunsToListItem(item, runs)
                curList.append(item)
                itemStack[effectiveLevel] = item
              }
            }
          }
          prevEffective = effectiveLevel
        } else if (block.kind === 'table') {
          resetLists()
          const rawRows = Array.isArray((block as Extract<DocBlock, { kind: 'table' }>).rows)
            ? (block as Extract<DocBlock, { kind: 'table' }>).rows
            : []
          // Empty table: still materialise an empty TableNode so round-trip preserves kind:'table'
          // (Lexical TableNode is structurally valid with zero rows; no colWidths needed).
          const tableNode = $createTableNode()
          if (rawRows.length === 0) {
            root.append(tableNode)
          } else {
            for (const rawRow of rawRows) {
              const row = $createTableRowNode()
              const cells: unknown[] = Array.isArray(rawRow) ? rawRow : []
              if (cells.length === 0) {
                // row with no cells still gets one empty cell so Lexical structure stays valid;
                // export will pad/normalise anyway — keep minimal invalid-free state
                const cell = $createTableCellNode()
                cell.append($createParagraphNode())
                row.append(cell)
              } else {
                for (const rawCell of cells) {
                  const runs: DocRun[] = Array.isArray(rawCell) ? (rawCell as DocRun[]) : []
                  const cell = $createTableCellNode()
                  const p = $createParagraphNode()
                  // reuse existing run helpers — do not duplicate mark/style logic
                  for (const t of runsToParagraphChildren(runs)) p.append(t)
                  cell.append(p)
                  row.append(cell)
                }
              }
              tableNode.append(row)
            }
            root.append(tableNode)
          }
        } else {
          resetLists()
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

function collectListItemRuns(item: ListItemNode): DocRun[] {
  const runs: DocRun[] = []
  for (const c of item.getChildren()) {
    if ($isListNode(c)) continue
    if ($isTextNode(c)) {
      const run = textNodeToRun(c as TextNode)
      const hasAttrs = !!run.bold || !!run.italic || !!run.underline || !!run.color || run.size !== undefined || !!run.fontFamily
      if (run.text === '' && !hasAttrs) continue
      if (runs.length > 0 && runsEqual(runs[runs.length - 1]!, run)) {
        runs[runs.length - 1]!.text += run.text
      } else {
        runs.push(run)
      }
    } else if ($isElementNode(c)) {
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
  return runs
}

function walkListNode(list: ListNode, depth: number, out: DocBlock[]): void {
  const type = typeof (list as ListNode).getListType === 'function' ? (list as ListNode).getListType() : 'bullet'
  const ordered = type === 'number'
  for (const child of list.getChildren()) {
    if (!$isListItemNode(child)) continue
    const li = child as ListItemNode
    // collect nested lists (Lexical expresses sub-level as a ListNode inside a ListItemNode)
    const nestedLists: ListNode[] = []
    for (const c of li.getChildren()) {
      if ($isListNode(c)) nestedLists.push(c as ListNode)
    }
    const runs = collectListItemRuns(li)
    out.push({ kind: 'listItem', ordered: ordered === true, level: depth, runs })
    for (const nl of nestedLists) walkListNode(nl, depth + 1, out)
  }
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
      } else if ($isListNode(child)) {
        walkListNode(child as ListNode, 0, blocks)
      } else if ($isListItemNode(child)) {
        const orphan = child as ListItemNode
        const nested: ListNode[] = []
        for (const c of orphan.getChildren()) if ($isListNode(c)) nested.push(c as ListNode)
        const runs = collectListItemRuns(orphan)
        blocks.push({ kind: 'listItem', ordered: false, level: 0, runs })
        for (const nl of nested) walkListNode(nl, 1, blocks)
      } else if ($isTableNode(child)) {
        const table = child as TableNode
        const rowNodes: TableRowNode[] = []
        for (const c of table.getChildren()) if ($isTableRowNode(c)) rowNodes.push(c as TableRowNode)
        if (rowNodes.length === 0) {
          blocks.push({ kind: 'table', rows: [] })
        } else {
          // Lexical tables are rectangular; export pads ragged rows to maxCols with []
          // so re-import does not grow text (padded cells are empty, not "").
          let maxCols = 0
          const cellRows: TableCellNode[][] = rowNodes.map((r) => {
            const cells: TableCellNode[] = []
            for (const c of r.getChildren()) if ($isTableCellNode(c)) cells.push(c as TableCellNode)
            if (cells.length > maxCols) maxCols = cells.length
            return cells
          })
          const rows: DocRun[][][] = []
          for (const cells of cellRows) {
            const row: DocRun[][] = []
            for (let ci = 0; ci < cells.length; ci++) {
              const cell = cells[ci]!
              // ponytail: cell may contain multiple paragraphs (user edits); ceiling is concatenate with newline between paragraphs. Upgrade to per-paragraph arrays when model gains multi-para cells.
              const paras: ParagraphNode[] = []
              for (const ch of cell.getChildren()) {
                if ($isParagraphNode(ch)) paras.push(ch as ParagraphNode)
                else if ($isElementNode(ch)) {
                  // unlikely wrapper — treat its text children as paragraph-like
                  for (const gc of (ch as unknown as { getChildren: () => LexicalNode[] }).getChildren()) {
                    if ($isParagraphNode(gc)) paras.push(gc as ParagraphNode)
                  }
                }
              }
              // Fallback: cell with no paragraph still yields []
              if (paras.length === 0) {
                row.push([])
                continue
              }
              const runs: DocRun[] = []
              for (let pi = 0; pi < paras.length; pi++) {
                const para = paras[pi]!
                if (pi > 0) {
                  // join paragraphs with "\n" — preserve boundary without merging attributes across paras
                  const prev = runs[runs.length - 1]
                  if (prev) {
                    // newline is inert text; attach to previous run's style would bleed — use plain "\n"
                    // but must not merge with prev if styles differ: push as separate run
                    // simplest: extend previous run text (styles already split by runsEqual later is not needed)
                    // we push a plain-text "\n" run; collector will merge only if styles match
                    runs.push({ text: '\n' })
                  } else {
                    runs.push({ text: '\n' })
                  }
                }
                for (const c of para.getChildren()) {
                  if ($isTextNode(c)) {
                    const run = textNodeToRun(c as TextNode)
                    const hasAttrs = !!run.bold || !!run.italic || !!run.underline || !!run.color || run.size !== undefined || !!run.fontFamily
                    if (run.text === '' && !hasAttrs) continue
                    if (runs.length > 0 && runsEqual(runs[runs.length - 1]!, run)) {
                      runs[runs.length - 1]!.text += run.text
                    } else {
                      runs.push(run)
                    }
                  } else if ($isElementNode(c)) {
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
              }
              // Collapse no-op: if cell was empty paragraph, runs is [] (exported empty, not [{text:""}])
              // Filter out bare "\n"-only junk from empty multi-para edge? keep as-is; "\n" runs are meaningful only when paras>1 and non-empty
              // Drop leading "\n" if first para was empty
              while (runs.length > 0 && runs[0]!.text === '\n') runs.shift()
              while (runs.length > 0 && runs[runs.length - 1]!.text === '\n') runs.pop()
              // Collapse "\n"-only cell to [] (empty cell)
              const allNewline = runs.length > 0 && runs.every((r) => r.text === '\n')
              row.push(allNewline ? [] : runs)
            }
            // pad ragged row to rectangle
            while (row.length < maxCols) row.push([])
            rows.push(row)
          }
          blocks.push({ kind: 'table', rows })
        }
      } else if ($isTableRowNode(child) || $isTableCellNode(child)) {
        // Orphan row/cell at root (should not occur outside a table) — degrade to empty paragraph for safety
        blocks.push({ kind: 'paragraph', runs: [] })
      } else {
        // unknown node kind — degrade gracefully
        blocks.push({ kind: 'paragraph', runs: [] })
      }
    }
  })
  return { version: 1, blocks }
}


