import { useCallback, useEffect, useRef, useState, lazy, Suspense } from 'react'
import { App, Button, Empty, Popconfirm, Spin, Typography } from 'antd'
import { useSettings } from '../state/SettingsContext'
import { t } from '../i18n/i18n'
import { Markdown } from '../chat/Markdown'
import type { ArtifactFormat } from '../types/session'
import { toEditorContent, type EditorContent } from './artifactContent'
import { previewTabs, SHEET_PREVIEW_COLS, SHEET_PREVIEW_ROWS } from './editors/sheetModelView'
// #162: the panel subscribes through the ONE per-window fan-out, not one IPC listener each.
import { subscribeArtifactChanged } from '../state/artifactEvents'
// #157: the ONE deleted-payload predicate — a deleted id must not be re-fetched/re-rendered.
import { isArtifactGone } from '../state/SessionContext'

const PdfViewer = lazy(() => import('./pdf/PdfViewer').then((m) => ({ default: m.PdfViewer })))

const { Text } = Typography

interface ArtifactData {
  id: string
  title: string
  format: ArtifactFormat
  content?: unknown
  status?: 'draft' | 'final'
  pipelineVersion?: number
  sourcePath?: string
  /** P1-D1: dataRoot-relative ref to the engine-rendered fidelity preview of the imported original. */
  fidelityPdfRef?: string
  /** P1-D1②: dataRoot-relative ref to the PRESERVED ORIGINAL copy of the imported Office file. */
  originalRef?: string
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
  const { message: msg } = App.useApp()

  const [data, setData] = useState<ArtifactData | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<'notFound' | null>(null)
  const [imageSrc, setImageSrc] = useState<string | null>(null)
  const [filePreview, setFilePreview] = useState<FilePreviewState>({ html: null, loading: false, hasPreview: false })
  // P1-D1: a converted digest can carry an engine render of the ORIGINAL it came from. The fidelity
  // file is a comparison aid, so it is a TOGGLE of the preview area — never the default view and never
  // editable (the md/sheet model stays the SoR).
  const [showFidelity, setShowFidelity] = useState(false)

  // F10: `artifact:openFile` / `artifact:saveFile` resolve a coded failure (dev server down,
  // toolchain missing, file gone, ...). Fire-and-forget swallowed it — the button looked dead
  // while the real reason sat in a discarded Result. Surface message (and code, when present).
  const runFileAction = useCallback(
    async (invoke: () => Promise<unknown>) => {
      const res = (await invoke()) as { ok?: boolean; message?: string; fatiaoCode?: string } | undefined
      if (res && res.ok === false) {
        const text = res.message || t(locale, 'chat.unknownError')
        msg.error(res.fatiaoCode ? `${text}（${res.fatiaoCode}）` : text)
      }
    },
    [msg, locale],
  )

  // Monotonic request id: rapid artifact:changed events must never let an
  // older artifactGet response overwrite a newer one (or resurrect stale data).
  const loadSeqRef = useRef(0)
  const load = useCallback(async () => {
    const seq = ++loadSeqRef.current
    try {
      setLoading(true)
      setError(null)
      const res = (await window.api.artifactGet({ id: artifactId })) as {
        ok?: boolean
        value?: ArtifactData
        error?: { code?: string }
      }
      if (seq !== loadSeqRef.current) return
      if (res?.ok && res.value) {
        setData(res.value)
      } else if (res?.error?.code === 'E_ARTIFACT_NOT_FOUND') {
        setError('notFound')
      } else {
        setError('notFound')
      }
    } catch {
      if (seq !== loadSeqRef.current) return
      setError('notFound')
    } finally {
      if (seq === loadSeqRef.current) setLoading(false)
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

  // Subscribe artifact changes (#162: through the one per-window bridge)
  useEffect(() => {
    const unsub = subscribeArtifactChanged((payload) => {
      const p = payload as { artifactId?: string; id?: string; deleted?: boolean }
      if ((p.artifactId ?? p.id) !== artifactId) return
      // #157: the document was deleted. Re-running `load()` re-fetched nothing (the file is
      // gone), so the panel kept showing the stale document AND the viewer kept polling
      // (`artifactGetPdf`/preview). Stop here; the store drops the card and closes the tab.
      if (isArtifactGone(payload, artifactId)) {
        setData(null)
        setError('notFound')
        setLoading(false)
        return
      }
      load()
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
      case 'sheet': {
        // 全表模型（.xlsx 导入的一等格式）。只读视图把所有工作表**都**列出来——「预览只显示第一张」
        // 正是「跳过 N 张」的老毛病（导入 warnings 里也会明说）。
        // 截断规则在 sheetModelView.previewTabs 里（可测），clipped 必须显示出来，不许静默截断。
        const tabs = previewTabs(c.sheet)
        if (tabs.length === 0) return <div className="ft-artifact-empty">{t(locale, 'artifact.sheet.emptyWorkbook')}</div>
        return (
          <div className="ft-artifact-sheet">
            {tabs.map((tab, ti) => (
              <div key={`${tab.name}-${ti}`} className="ft-artifact-sheet-tab">
                <div className="ft-artifact-sheet-tabname">{tab.name}</div>
                <table className="ft-artifact-table">
                  <tbody>
                    {tab.rows.map((row, i) => (
                      <tr key={i}>
                        {row.map((cell, j) => (
                          <td key={j}>{cell}</td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
                {tab.clipped ? (
                  <div className="ft-artifact-note">
                    {t(locale, 'artifact.sheet.previewLimited', { rows: SHEET_PREVIEW_ROWS, cols: SHEET_PREVIEW_COLS })}
                  </div>
                ) : null}
              </div>
            ))}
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
        return <Suspense fallback={<Spin />}><PdfViewer artifactId={artifactId} /></Suspense>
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
          void runFileAction(() => window.api.artifactOpenFile({ id: artifactId }))
        }
        const openBtn = (
          <Button type="primary" onClick={isDangerous ? undefined : handleOpen}>
            {t(locale, 'artifact.action.open')}
          </Button>
        )
        return (
          <div className="ft-artifact-file">
            <Text>{meta}</Text>
            <div style={{ marginTop: 12, display: 'flex', gap: 8 }}>
              {isDangerous ? (
                <Popconfirm
                  title={t(locale, 'chat.openDangerousFile')}
                  okText={t(locale, 'artifact.action.open')}
                  cancelText={t(locale, 'common.cancel')}
                  onConfirm={handleOpen}
                >
                  {openBtn}
                </Popconfirm>
              ) : (
                openBtn
              )}
              <Button
                onClick={() => {
                  void runFileAction(() => window.api.artifactSaveFile({ id: artifactId }))
                }}
              >
                {t(locale, 'artifact.action.saveAs')}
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
        const rawContent = data.content as Record<string, unknown> | null | undefined
        const fileImagePreview =
          rawContent &&
          typeof rawContent['thumbDataUrl'] === 'string' &&
          rawContent['thumbDataUrl'].startsWith('data:image/')
            ? rawContent['thumbDataUrl']
            : null
        const DANGEROUS_EXTS = ['.exe', '.bat', '.cmd', '.msi', '.ps1', '.com', '.scr', '.vbs', '.js', '.jse', '.wsf', '.reg', '.lnk', '.jar']
        const isDangerous = DANGEROUS_EXTS.some((ext) =>
          (c.name || c.path).toLowerCase().endsWith(ext)
        )
        const handleOpen = (): void => {
          void runFileAction(() => window.api.artifactOpenFile({ id: artifactId }))
        }
        const fileOpenBtn = (
          <Button size="small" type="primary" onClick={isDangerous ? undefined : handleOpen}>
            {t(locale, 'artifact.action.open')}
          </Button>
        )
        const toolbar = (
          <div style={{ display: 'flex', gap: 8, alignItems: 'center', padding: '8px 0', borderBottom: filePreview.hasPreview || fileImagePreview ? '1px solid var(--ant-color-border-secondary, #f0f0f0)' : undefined }}>
            <Text type="secondary" style={{ flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{meta}</Text>
            {isDangerous ? (
              <Popconfirm
                title={t(locale, 'chat.openDangerousFile')}
                okText={t(locale, 'artifact.action.open')}
                cancelText={t(locale, 'common.cancel')}
                onConfirm={handleOpen}
              >
                {fileOpenBtn}
              </Popconfirm>
            ) : (
              fileOpenBtn
            )}
            <Button size="small" onClick={() => { void runFileAction(() => window.api.artifactSaveFile({ id: artifactId })) }}>
              {t(locale, 'artifact.action.saveAs')}
            </Button>
          </div>
        )
        if (fileImagePreview) {
          return (
            <div className="ft-artifact-file">
              {toolbar}
              <div className="ft-artifact-image-wrap">
                <img className="ft-artifact-image" src={fileImagePreview} alt={name} />
              </div>
            </div>
          )
        }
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
            <Text type="secondary" style={{ display: 'block', marginTop: 12 }}>{t(locale, 'artifact.file.noPreview')}</Text>
          </div>
        )
      }
      case 'app': {
        return (
          <Text type="secondary">
            {t(locale, 'artifact.format.unsupportedPreview')}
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
  // The "refresh from source" control was removed by request; the host-side
  // `artifact:reingest` channel is intentionally kept (see ipc.ts / preload).
  return (
    <div className={isPreview ? 'ft-artifact-view ft-artifact-view--preview' : 'ft-artifact-view'}>
      {/* P1-D1: annotate, never block — the card also holds an engine render of somebody else's
          Office file. Reuses the existing note style so this is a label, not a new UI shape. */}
      {data.fidelityPdfRef ? (
        <div className="ft-artifact-note" role="note" style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <span>{t(locale, 'artifact.fidelity.note')}</span>
          <Button size="small" type="link" onClick={() => setShowFidelity((v) => !v)}>
            {t(locale, showFidelity ? 'artifact.fidelity.back' : 'artifact.fidelity.view')}
          </Button>
        </div>
      ) : null}
      {/* P1-D1②: the import also KEPT the original bytes (under dataRoot/artifacts) so "export PDF"
          re-renders the file's OWN layout through the engine instead of re-setting our md/sheet model.
          Plain fact label beside the fidelity note; same i18n keys as the rest of this view. */}
      {data.originalRef ? (
        <div className="ft-artifact-note" role="note">
          {t(locale, 'artifact.fidelity.originalKept')}
        </div>
      ) : null}
      {showFidelity ? <Suspense fallback={<Spin />}><PdfViewer artifactId={artifactId} /></Suspense> : renderContent()}
    </div>
  )
}
