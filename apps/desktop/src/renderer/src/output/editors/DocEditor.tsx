import { useCallback, useEffect, useRef } from 'react'
import type { EditorContent, DocModel, DocBlock, DocRun } from '../artifactContent'

type ArtifactContent = EditorContent

interface DocEditorProps {
  draft: ArtifactContent | null
  setDraft: (next: ArtifactContent) => void
  locale: string
}

function isDocContent(c: ArtifactContent | null): c is { type: 'doc'; doc: DocModel } {
  return c != null && c.type === 'doc' && typeof (c as { doc?: unknown }).doc === 'object'
}

function esc(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
}

function renderRuns(runs: DocRun[]): string {
  if (!Array.isArray(runs) || runs.length === 0) return ''
  let out = ''
  for (const r of runs) {
    const text = esc(String((r as DocRun)?.text ?? ''))
    const bold = !!(r as DocRun)?.bold
    const italic = !!(r as DocRun)?.italic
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

function renderDocBlock(block: DocBlock, index: number): string {
  if (!block || typeof (block as DocBlock).kind !== 'string') return ''
  const i = index | 0
  switch ((block as DocBlock).kind) {
    case 'paragraph': {
      const b = block as Extract<DocBlock, { kind: 'paragraph' }>
      return `<p data-bp-block="${i}">${renderRuns(b.runs)}</p>`
    }
    case 'heading': {
      const b = block as Extract<DocBlock, { kind: 'heading' }>
      const raw = (b as { level: number }).level
      const tag = raw === 1 ? 'h1' : raw === 2 ? 'h2' : 'h3'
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
}

// Renderer-local copy of renderDoc (mirrors apps/desktop/src/main/artifact/renderDoc.ts)
function renderDoc(model: DocModel): string {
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
}

function buildSrcDoc(inner: string): string {
  return `<!DOCTYPE html><html><head><meta charset="utf-8"><style>html,body{margin:0;padding:16px;font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;line-height:1.6;color:#111}table{border-collapse:collapse;width:100%}td,th{border:1px solid #ddd;padding:6px 8px}[data-bp-block]{cursor:text;outline:none}[data-bp-block][contenteditable="true"]{outline:2px solid #5b8def;outline-offset:2px}</style></head><body>${inner}</body></html>`
}

export default function DocEditor({ draft, setDraft, locale }: DocEditorProps): JSX.Element {
  const isDoc = isDocContent(draft)
  const doc = isDoc ? draft.doc : null

  const iframeRef = useRef<HTMLIFrameElement | null>(null)
  const docRef = useRef<DocModel | null>(doc)
  const setDraftRef = useRef(setDraft)
  const editingRef = useRef(false)
  const isComposingRef = useRef(false)

  useEffect(() => { docRef.current = doc }, [doc])
  useEffect(() => { setDraftRef.current = setDraft }, [setDraft])

  const handleLoad = useCallback(() => {
    const iframe = iframeRef.current
    const cur = docRef.current
    if (!iframe || !cur) return
    const docEl = iframe.contentDocument
    if (!docEl) return

    const handleClick = (e: MouseEvent) => {
      if (editingRef.current) return
      let node: Node | null = e.target as Node | null
      if (node && node.nodeType === Node.TEXT_NODE) node = (node as Text).parentElement
      let el: HTMLElement | null = null
      while (node && node.nodeType === Node.ELEMENT_NODE) {
        const h = node as HTMLElement
        if (h.hasAttribute('data-bp-block')) { el = h; break }
        // tables: data-bp-block is on <table>, child <td> doesn't carry it — only edit non-table blocks
        if (h.tagName === 'HTML' || h.tagName === 'BODY' || h.classList.contains('bp-doc')) break
        node = h.parentElement
      }
      if (!el) return
      const blockAttr = el.getAttribute('data-bp-block')
      if (blockAttr === null) return
      const blockIdx = Number(blockAttr)
      if (!Number.isFinite(blockIdx)) return

      // Skip table blocks for now (renders text-joined cells, no per-cell data-bp-block)
      const curDoc = docRef.current
      if (!curDoc) return
      const block = curDoc.blocks[blockIdx]
      if (!block || block.kind === 'table') return

      editingRef.current = true
      isComposingRef.current = false
      el.contentEditable = 'true'
      el.focus()

      const onCompositionStart = () => { isComposingRef.current = true }
      const onCompositionEnd = () => { isComposingRef.current = false }

      const onBlur = () => {
        if (isComposingRef.current) return
        el!.removeEventListener('blur', onBlur)
        el!.removeEventListener('compositionstart', onCompositionStart)
        el!.removeEventListener('compositionend', onCompositionEnd)
        el!.removeEventListener('keydown', onKeyDown)
        el!.contentEditable = 'false'
        el!.removeAttribute('contenteditable')
        editingRef.current = false

        const cur2 = docRef.current
        if (!cur2) return
        const target = cur2.blocks[blockIdx]
        if (!target || target.kind === 'table') return

        // plain text from edited element (strip inner tags from bold/italic)
        const newText = (el!.innerText ?? el!.textContent ?? '').replace(/\u00A0/g, ' ')

        const origRuns = (target as { runs: DocRun[] }).runs
        let nextRuns: DocRun[]
        if (!Array.isArray(origRuns) || origRuns.length === 0) {
          nextRuns = [{ text: newText }]
        } else if (origRuns.length === 1) {
          const r = origRuns[0]!
          nextRuns = [{ text: newText, ...(r.bold ? { bold: true } : {}), ...(r.italic ? { italic: true } : {}) }]
        } else {
          // multi-run: collapse to single run, preserve first run's bold/italic
          const first = origRuns[0]!
          nextRuns = [{ text: newText, ...(first.bold ? { bold: true } : {}), ...(first.italic ? { italic: true } : {}) }]
        }

        const nextBlocks = cur2.blocks.map((b, i) => {
          if (i !== blockIdx) return b
          return { ...b, runs: nextRuns }
        })
        const next: DocModel = { ...cur2, blocks: nextBlocks }
        setDraftRef.current({ type: 'doc', doc: next })
      }

      const onKeyDown = (ke: KeyboardEvent) => {
        if (ke.key !== 'Escape') return
        ke.preventDefault()
        ke.stopPropagation()
        el!.removeEventListener('blur', onBlur)
        el!.removeEventListener('compositionstart', onCompositionStart)
        el!.removeEventListener('compositionend', onCompositionEnd)
        el!.removeEventListener('keydown', onKeyDown)
        editingRef.current = false
        isComposingRef.current = false
        el!.contentEditable = 'false'
        el!.removeAttribute('contenteditable')
      }

      el.addEventListener('blur', onBlur)
      el.addEventListener('compositionstart', onCompositionStart)
      el.addEventListener('compositionend', onCompositionEnd)
      el.addEventListener('keydown', onKeyDown)
    }

    const prev = (docEl as unknown as { __bpClick?: (e: MouseEvent) => void }).__bpClick
    if (prev) docEl.removeEventListener('click', prev)
    ;(docEl as unknown as { __bpClick: (e: MouseEvent) => void }).__bpClick = handleClick
    docEl.addEventListener('click', handleClick)
  }, [])

  if (!isDoc || !doc) {
    return (
      <div className="ft-pres-empty">
        <span className="ft-pres-empty-text">{locale === 'zh' ? '无文档内容' : 'No document content'}</span>
      </div>
    )
  }

  const inner = renderDoc(doc)
  const srcDoc = buildSrcDoc(inner)

  return (
    <div className="bp-doc-editor" style={{ height: '100%', overflow: 'hidden' }}>
      <iframe
        ref={iframeRef}
        className="bp-doc-iframe"
        sandbox="allow-same-origin"
        srcDoc={srcDoc}
        title="Document preview"
        onLoad={handleLoad}
        style={{ width: '100%', height: '100%', border: 0, background: '#fff' }}
      />
    </div>
  )
}
