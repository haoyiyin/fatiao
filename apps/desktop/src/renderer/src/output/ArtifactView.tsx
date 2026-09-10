import { useCallback, useEffect, useState } from 'react'
import { Button, Empty, Spin, Typography } from 'antd'
import { useSettings } from '../state/SettingsContext'
import { t } from '../i18n/i18n'
import { Markdown } from '../chat/Markdown'
import type { ArtifactFormat } from '../types/session'
import { toEditorContent, type EditorContent } from './artifactContent'
import { PdfViewer } from './pdf/PdfViewer'
import { CURRENT_PIPELINE_VERSION } from '@fatiao/shared'

const { Text } = Typography

interface ArtifactData {
  id: string
  title: string
  format: ArtifactFormat
  content?: unknown
  status?: 'draft' | 'final'
  pipelineVersion?: number
  sourcePath?: string
}

interface FilePreviewState {
  html: string | null
  loading: boolean
  hasPreview: boolean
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
  const [filePreview, setFilePreview] = useState<FilePreviewState>({ html: null, loading: false, hasPreview: false })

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

  // Resolve file preview (inline previewHtml or lazy previewRef via IPC)
  useEffect(() => {
    let cancelled = false
    setFilePreview({ html: null, loading: false, hasPreview: false })
    if (!data) return
    const c = toEditorContent(data.content) as unknown as { type: string; previewHtml?: string; previewRef?: string }
    if (c.type !== 'file') return
    const inline = typeof c.previewHtml === 'string' ? c.previewHtml : ''
    const ref = typeof c.previewRef === 'string' ? c.previewRef : ''
    if (inline) {
      setFilePreview({ html: inline, loading: false, hasPreview: true })
      return
    }
    if (!ref) {
      setFilePreview({ html: null, loading: false, hasPreview: false })
      return
    }
    setFilePreview({ html: null, loading: true, hasPreview: true })
    void (async () => {
      try {
        const res = (await window.api.artifactGetFilePreview({ id: artifactId })) as {
          ok?: boolean
          value?: { html?: string }
        }
        if (cancelled) return
        if (res?.ok && typeof res.value?.html === 'string') {
          setFilePreview({ html: res.value.html, loading: false, hasPreview: true })
        } else {
          setFilePreview({ html: null, loading: false, hasPreview: false })
        }
      } catch {
        if (!cancelled) setFilePreview({ html: null, loading: false, hasPreview: false })
      }
    })()
    return () => { cancelled = true }
  }, [artifactId, data])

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
      case 'office': {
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
        const toolbar = (
          <div style={{ display: 'flex', gap: 8, alignItems: 'center', padding: '8px 0', borderBottom: filePreview.hasPreview ? '1px solid var(--ant-color-border-secondary, #f0f0f0)' : undefined }}>
            <Text type="secondary" style={{ flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{meta}</Text>
            <Button size="small" type="primary" onClick={handleOpen}>
              {locale === 'zh' ? '打开' : 'Open'}
            </Button>
            <Button size="small" onClick={() => { void window.api.artifactSaveFile({ id: artifactId }) }}>
              {locale === 'zh' ? '另存为' : 'Save as'}
            </Button>
          </div>
        )
        if (filePreview.loading) {
          return (
            <div className="ft-artifact-file">
              {toolbar}
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, padding: 16 }}><Spin size="small" /><Text type="secondary">{t(locale, 'output.artifactLoading')}</Text></div>
            </div>
          )
        }
        if (filePreview.html) {
          return (
            <div className="ft-artifact-file" style={{ display: 'flex', flexDirection: 'column', height: '100%' }}>
              {toolbar}
              <div className="ft-artifact-html" style={{ flex: 1, minHeight: 0 }}>
                <iframe className="ft-html-preview" sandbox="" srcDoc={filePreview.html} title={name} style={{ width: '100%', height: '100%', border: 0 }} />
              </div>
            </div>
          )
        }
        return (
          <div className="ft-artifact-file">
            {toolbar}
            <Text type="secondary" style={{ display: 'block', marginTop: 12 }}>{locale === 'zh' ? '此文件不支持预览，请用“打开/另存为”查看。' : 'No preview available. Use Open / Save as.'}</Text>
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

  const isPreview =
    data != null &&
    (() => {
      const t = toEditorContent(data.content).type
      return t === 'html' || t === 'pdf' || t === 'image' || t === 'file'
    })()
  const needsRefresh = data != null && (data.pipelineVersion == null || data.pipelineVersion < CURRENT_PIPELINE_VERSION)
  const canReingest = needsRefresh && (() => {
    const c = data?.content as unknown as Record<string, unknown> | undefined
    const sp = typeof data?.sourcePath === 'string' ? data.sourcePath : ''
    const cp = c && typeof c['path'] === 'string' ? (c['path'] as string) : ''
    return !!(sp || cp)
  })()
  const handleReingest = async (): Promise<void> => {
    const msg = locale === 'zh'
      ? '从源文件刷新将丢弃编辑器中的修改，但不会修改磁盘上的源文件。是否继续？'
      : 'Refresh from source will discard edits made in the editor. The original file on disk will not be modified. Continue?'
    if (!window.confirm(msg)) return
    const res = (await (window.api as unknown as { artifactReingest: (p: { id: string }) => Promise<{ ok?: boolean; message?: string }> }).artifactReingest({ id: artifactId })) as { ok?: boolean; message?: string }
    if (res?.ok) {
      load()
    } else {
      window.alert(res?.message ?? (locale === 'zh' ? '刷新失败' : 'Refresh failed'))
    }
  }
  return (
    <div className={isPreview ? 'ft-artifact-view ft-artifact-view--preview' : 'ft-artifact-view'}>
      {canReingest && (
        <div style={{ display: 'flex', justifyContent: 'flex-end', padding: '4px 0' }}>
          <Button size="small" onClick={handleReingest}>
            {locale === 'zh' ? '从源文件刷新' : 'Refresh from source'}
          </Button>
        </div>
      )}
      {renderContent()}
    </div>
  )
}
