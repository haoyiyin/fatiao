import { ArrowRightOutlined } from '@ant-design/icons'
import { useEffect, useState } from 'react'
import type { Artifact } from '../types/session'
import FormatGlyph from '../output/FormatGlyph'
import { displayArtifactTitle } from '../output/formats'
import type { DocBlock, DocRun } from '@fatiao/shared'
import { toEditorContent } from '../output/artifactContent'
import { PdfThumb } from '../output/pdf/PdfViewer'

interface ArtifactChatCardProps {
  artifact: Artifact
  onOpen: () => void
}

function previewSnippet(content: unknown): string | null {
  const c = toEditorContent(content)
  switch (c.type) {
    case 'document': {
      const text = c.markdown
        .replace(/```[\s\S]*?```/g, ' ')
        .replace(/[#>*`\-_[\]()!~|]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
      return text.length > 110 ? text.slice(0, 110) + '…' : text
    }
    case 'word': {
      const text = c.markdown
        .replace(/```[\s\S]*?```/g, ' ')
        .replace(/[#>*`\-_[\]()!~|]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
      return text.length > 110 ? text.slice(0, 110) + '…' : text
    }
    case 'spreadsheet': {
      const first = (c.rows[0] ?? []).join(' / ')
      const count = `${c.rows.length} × ${c.columns.length}`
      return first ? `${count} · ${first}` : count
    }
    case 'app': {
      const s = typeof c.payload === 'string' ? c.payload : JSON.stringify(c.payload)
      return s ? (s.length > 110 ? s.slice(0, 110) + '…' : s) : null
    }
    case 'image':
      return null
    case 'html': {
      const text = c.html
        .replace(/<script[\s\S]*?<\/script>/gi, ' ')
        .replace(/<style[\s\S]*?<\/style>/gi, ' ')
        .replace(/<[^>]+>/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
      return text.length > 110 ? text.slice(0, 110) + '…' : text
    }
    case 'pdf': {
      const text = c.markdown
        .replace(/```[\s\S]*?```/g, ' ')
        .replace(/[#>*`\-_[\]()!~|]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
      return text.length > 110 ? text.slice(0, 110) + '…' : text
    }
    case 'doc': {
      const text = c.doc.blocks.flatMap((b: DocBlock) => (b.kind === 'table' ? b.rows.flat(2).map((r: DocRun) => r.text) : b.runs.map((r: DocRun) => r.text))).join(' ')
        .replace(/\s+/g, ' ').trim()
      return text.length > 110 ? text.slice(0, 110) + '…' : text || null
    }
    case 'sheet': {
      const count = `${c.sheet.sheets.length} sheet(s)`
      return count
    }
    case 'deck': {
      return `${c.deck.slides.length} slide(s)`
    }
    case 'file':
    case 'office': {
      const name = c.name || c.path.split(/[/\\]/).pop() || ''
      const bits = [name]
      if (c.mime) bits.push(c.mime)
      if (typeof c.size === 'number') {
        const n = c.size
        const pretty = n < 1024 ? `${n} B` : n < 1024 * 1024 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`
        bits.push(pretty)
      }
      // previewable hint: inline or spill preview present
      const hasPreview = typeof (c as { previewHtml?: string }).previewHtml === 'string' || typeof (c as { previewRef?: string }).previewRef === 'string'
      if (hasPreview) bits.push('可预览')
      return bits.filter(Boolean).join(' · ') || null
    }
  }
}

export default function ArtifactChatCard({ artifact, onOpen }: ArtifactChatCardProps): JSX.Element {
  const [preview, setPreview] = useState<string | null>(null)
  const [imageSrc, setImageSrc] = useState<string | null>(null)
  const [pdfSrc, setPdfSrc] = useState<string | null>(null)
  const [sourcePath, setSourcePath] = useState<string | undefined>(undefined)

  useEffect(() => {
    let cancelled = false
    setPreview(null)
    setImageSrc(null)
    setPdfSrc(null)
    if (artifact.format === 'image') {
      void (async () => {
        const res = (await window.api.artifactGetImage({ id: artifact.id })) as {
          ok?: boolean
          value?: { dataUrl?: string }
        }
        if (!cancelled && res?.ok && res.value?.dataUrl) {
          setImageSrc(res.value.dataUrl)
        }
      })()
      return () => {
        cancelled = true
      }
    }
    if (artifact.format === 'pdf') {
      void (async () => {
        const res = (await window.api.artifactGetPdf({ id: artifact.id })) as {
          ok?: boolean
          value?: { dataUrl?: string }
        }
        if (!cancelled && res?.ok && res.value?.dataUrl) {
          setPdfSrc(res.value.dataUrl)
        }
      })()
    }
    void (async () => {
      const res = (await window.api.artifactGet({ id: artifact.id })) as {
        ok?: boolean
        value?: { content?: unknown; sourcePath?: string }
      }
      if (!cancelled && res?.ok && res.value) {
        const v = res.value
        if (typeof v.sourcePath === 'string') {
          setSourcePath(v.sourcePath)
        } else {
          const c = v.content as { format?: string; path?: string } | undefined
          if (
            c &&
            (c.format === 'file' || c.format === 'office') &&
            typeof c.path === 'string'
          ) {
            setSourcePath(c.path)
          }
        }
        if (v.content) {
          setPreview(previewSnippet(v.content))
        }
      }
    })()
    return () => {
      cancelled = true
    }
  }, [artifact.id, artifact.format])

  const displayTitle = displayArtifactTitle(artifact.title, sourcePath)

  return (
    <button
      className="ft-artifact-card"
      onClick={onOpen}
      disabled={!artifact.format}
      aria-label={displayTitle}
      title={displayTitle}
    >
      {pdfSrc ? (
        <span className="ft-artifact-card-thumb ft-artifact-card-thumb-img">
          <PdfThumb dataUrl={pdfSrc} title={displayTitle} />
        </span>
      ) : imageSrc ? (
        <span className="ft-artifact-card-thumb ft-artifact-card-thumb-img">
          <img src={imageSrc} alt={displayTitle} />
        </span>
      ) : (
        <span className="ft-artifact-card-thumb">
          <FormatGlyph format={artifact.format} size="lg" />
        </span>
      )}
      <span className="ft-artifact-card-body">
        <span className="ft-artifact-card-title">{displayTitle}</span>
        {preview && <span className="ft-artifact-card-preview">{preview}</span>}
      </span>
      <span className="ft-artifact-card-arrow">
        <ArrowRightOutlined />
      </span>
    </button>
  )
}
