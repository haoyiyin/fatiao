import { ArrowRightOutlined } from '@ant-design/icons'
import { useEffect, useState } from 'react'
import { useSession } from '../state/SessionContext'
import { useSettings } from '../state/SettingsContext'
import { t } from '../i18n/i18n'
import type { Artifact } from '../types/session'
import { FORMAT_META } from '../output/formats'
import FormatGlyph from '../output/FormatGlyph'
import { toEditorContent } from '../output/artifactContent'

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
    case 'slides': {
      const first = c.slides[0]?.title
      return first ? `${c.slides.length} 页 · ${first}` : `${c.slides.length} 页`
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
  }
}

export default function ArtifactChatCard({ artifact, onOpen }: ArtifactChatCardProps): JSX.Element {
  const { store } = useSession()
  const { settings } = useSettings()
  const { locale } = settings

  const session = store.sessions.find((s) => s.id === store.activeSessionId)
  const openedIds = session?.openedArtifactIds ?? []
  const isOpened = openedIds.includes(artifact.id)

  const meta = artifact.format ? FORMAT_META[artifact.format] : undefined
  const noun =
    locale === 'zh'
      ? (meta?.nounZh ?? artifact.format ?? 'artifact')
      : (meta?.nounEn ?? artifact.format ?? 'artifact')

  const subtitleKey = isOpened ? 'artifact.card.open' : 'artifact.card.preview'
  const subtitle = t(locale, subtitleKey, { noun })

  const [preview, setPreview] = useState<string | null>(null)
  const [imageSrc, setImageSrc] = useState<string | null>(null)

  useEffect(() => {
    let cancelled = false
    setPreview(null)
    setImageSrc(null)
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
    void (async () => {
      const res = (await window.api.artifactGet({ id: artifact.id })) as {
        ok?: boolean
        value?: { content?: unknown }
      }
      if (!cancelled && res?.ok && res.value?.content) {
        setPreview(previewSnippet(res.value.content))
      }
    })()
    return () => {
      cancelled = true
    }
  }, [artifact.id, artifact.format])

  return (
    <button
      className="ft-artifact-card"
      onClick={onOpen}
      disabled={!artifact.format}
      aria-label={artifact.title}
      title={artifact.title}
    >
      {imageSrc ? (
        <span className="ft-artifact-card-thumb ft-artifact-card-thumb-img">
          <img src={imageSrc} alt={artifact.title} />
        </span>
      ) : (
        <span className="ft-artifact-card-thumb">
          <FormatGlyph format={artifact.format} size="lg" />
        </span>
      )}
      <span className="ft-artifact-card-body">
        <span className="ft-artifact-card-title">{artifact.title}</span>
        <span className="ft-artifact-card-meta">
          {artifact.status === 'draft' && (
            <span className="ft-artifact-card-badge">{t(locale, 'artifact.draft')}</span>
          )}
          <span className="ft-artifact-card-sub">{subtitle}</span>
        </span>
        {preview && <span className="ft-artifact-card-preview">{preview}</span>}
      </span>
      <span className="ft-artifact-card-arrow">
        <ArrowRightOutlined />
      </span>
    </button>
  )
}
