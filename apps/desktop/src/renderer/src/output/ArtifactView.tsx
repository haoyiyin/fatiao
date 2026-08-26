import { useCallback, useEffect, useState } from 'react'
import { Button, Empty, Spin, Typography } from 'antd'
import { useSettings } from '../state/SettingsContext'
import { t } from '../i18n/i18n'
import { Markdown } from '../chat/Markdown'
import type { ArtifactFormat } from '../types/session'
import { toEditorContent, type EditorContent } from './artifactContent'
import { PdfViewer } from './pdf/PdfViewer'

const { Text } = Typography

interface ArtifactData {
  id: string
  title: string
  format: ArtifactFormat
  content?: unknown
  status?: 'draft' | 'final'
}

interface ArtifactViewProps {
  artifactId: string
  sessionId: string
}



export default function ArtifactView({ artifactId, sessionId }: ArtifactViewProps): JSX.Element {
  const { settings } = useSettings()
  const { locale } = settings

  const [data, setData] = useState<ArtifactData | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<'notFound' | null>(null)
  const [imageSrc, setImageSrc] = useState<string | null>(null)

  const load = useCallback(async () => {
    try {
      setLoading(true)
      setError(null)
      const res = (await window.api.artifactGet({ id: artifactId })) as {
        ok?: boolean
        value?: ArtifactData
        error?: { code?: string }
      }
      if (res?.ok && res.value) {
        setData(res.value)
      } else if (res?.error?.code === 'E_ARTIFACT_NOT_FOUND') {
        setError('notFound')
      } else {
        setError('notFound')
      }
    } catch {
      setError('notFound')
    } finally {
      setLoading(false)
    }
  }, [artifactId])

  useEffect(() => {
    load()
  }, [load])

  // Load image payload for image artifacts
  useEffect(() => {
    let cancelled = false
    setImageSrc(null)
    void (async () => {
      const res = (await window.api.artifactGetImage({ id: artifactId })) as {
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
  }, [artifactId])

  // Subscribe artifact changes
  useEffect(() => {
    const unsub = window.api.onArtifactChanged((payload: unknown) => {
      const p = payload as { artifactId?: string }
      if (p.artifactId === artifactId) {
        load()
      }
    })
    return () => {
      unsub()
    }
  }, [artifactId, load])

  if (loading) {
    return (
      <div className="ft-artifact-view ft-artifact-loading">
        <Spin size="small" />
        <Text type="secondary" style={{ marginLeft: 8 }}>
          {t(locale, 'output.artifactLoading')}
        </Text>
      </div>
    )
  }

  if (error === 'notFound' || !data) {
    return (
      <div className="ft-artifact-view">
        <Empty
          description={t(locale, 'artifact.err.notFound')}
          image={Empty.PRESENTED_IMAGE_SIMPLE}
          style={{ marginTop: 32 }}
        />
      </div>
    )
  }

  const renderContent = (): JSX.Element => {
    const c = toEditorContent(data.content)

    switch (c.type) {
      case 'document': {
        if (c.markdown) {
          return (
            <div className="ft-artifact-doc">
              <Markdown>{c.markdown}</Markdown>
            </div>
          )
        }
        return (
          <Text type="secondary">{t(locale, 'output.artifactEmpty')}</Text>
        )
      }
      case 'word': {
        return (
          <div className="ft-artifact-doc">
            <Markdown>{c.markdown}</Markdown>
          </div>
        )
      }
      case 'spreadsheet': {
        const { columns, rows } = c
        return (
          <div className="ft-artifact-sheet">
            <table className="ft-artifact-table">
              <thead>
                <tr>
                  {columns.map((col) => (
                    <th key={col}>{col}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {rows.map((row, i) => (
                  <tr key={i}>
                    {columns.map((col, j) => (
                      <td key={col + j}>{String(row[j] ?? '')}</td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )
      }
      case 'image': {
        return imageSrc ? (
          <div className="ft-artifact-image-wrap">
            <img className="ft-artifact-image" src={imageSrc} alt={c.alt ?? data.title} />
          </div>
        ) : (
          <Text type="secondary">{t(locale, 'output.artifactLoading')}</Text>
        )
      }
      case 'html': {
        return (
          <div className="ft-artifact-html">
            {/* sandbox="" blocks scripts/forms/popups — safe preview without dangerouslySetInnerHTML */}
            <iframe className="ft-html-preview" sandbox="" srcDoc={c.html} title={data.title} />
          </div>
        )
      }
      case 'pdf': {
        return <PdfViewer artifactId={artifactId} />
      }
      case 'office':
      case 'file': {
        const name = c.name || c.path.split(/[/\\]/).pop() || data.title
        const meta = [name, c.mime, typeof c.size === 'number' ? `${c.size} B` : '']
          .filter(Boolean)
          .join(' · ')
        const DANGEROUS_EXTS = ['.exe', '.bat', '.cmd', '.msi', '.ps1', '.com', '.scr', '.vbs', '.js', '.jse', '.wsf', '.reg', '.lnk', '.jar']
        const isDangerous = DANGEROUS_EXTS.some((ext) =>
          (c.name || c.path).toLowerCase().endsWith(ext)
        )
        const handleOpen = (): void => {
          if (isDangerous) {
            const ok = window.confirm(
              locale === 'zh'
                ? `即将打开可执行文件“${name}”，该文件可能会在您的电脑上运行程序。确定要继续吗？`
                : `You are about to open the executable file "${name}", which may run a program on your computer. Continue?`
            )
            if (!ok) return
          }
          void window.api.artifactOpenFile({ id: artifactId })
        }
        return (
          <div className="ft-artifact-file">
            <Text>{meta}</Text>
            <div style={{ marginTop: 12, display: 'flex', gap: 8 }}>
              <Button type="primary" onClick={handleOpen}>
                {locale === 'zh' ? '打开' : 'Open'}
              </Button>
              <Button
                onClick={() => {
                  void window.api.artifactSaveFile({ id: artifactId })
                }}
              >
                {locale === 'zh' ? '另存为' : 'Save as'}
              </Button>
            </div>
          </div>
        )
      }
      case 'app': {
        return (
          <Text type="secondary">
            {locale === 'zh' ? '此产物格式暂不支持预览' : 'This artifact format is not supported for preview'}
          </Text>
        )
      }
      default:
        return (
          <Text type="secondary">{t(locale, 'output.artifactEmpty')}</Text>
        )
    }
  }

  return (
    <div className="ft-artifact-view">
      {renderContent()}
    </div>
  )
}
