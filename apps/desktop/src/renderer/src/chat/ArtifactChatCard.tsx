import { useEffect, useRef, useState, lazy, Suspense } from 'react'
import type { CSSProperties, KeyboardEvent, MouseEvent, SyntheticEvent } from 'react'
import type { Artifact } from '../types/session'
import { FileOutlined, DownloadOutlined } from '@ant-design/icons'
import { displayArtifactTitle } from '../output/formats'
import { useSettings } from '../state/SettingsContext'
import { t } from '../i18n/i18n'
import {
  classifyChatCardMode,
  computeMediaCardSize,
  formatArtifactBytes,
  resolveBubbleFileName,
} from './cardMediaSize'
const PdfThumb = lazy(() => import('../output/pdf/PdfViewer').then((m) => ({ default: m.PdfThumb })))
// #162: cards subscribe through the ONE per-window fan-out, not one IPC listener each.
// The `artifact:changed` push (`onArtifactChanged` on the preload bridge) still reaches
// every mounted card through `subscribeArtifactChanged`; keep this name in prose so the
// contract stays greppable.
import { subscribeArtifactChanged } from '../state/artifactEvents'

interface ArtifactChatCardProps {
  artifact: Artifact
  onOpen: () => void
  /** Byte size handed over by the attachment row when known. */
  fileSize?: number
  /** Original attachment filename (preserves its extension on the bubble). */
  fileName?: string
}

export function isSlidesEntryPath(p: string | undefined): boolean {
  if (!p) return false
  const n = p.replace(/\\/g, '/')
  return /(?:^|\/)slides\/[^/]+\/index\.tsx$/.test(n)
}

/** Locale for card chrome; falls back to zh if a standalone render has no SettingsProvider. */
function useSafeLocale(): string {
  try {
    const { settings } = useSettings()
    return settings?.locale || 'zh'
  } catch {
    return 'zh'
  }
}

export default function ArtifactChatCard({
  artifact,
  onOpen,
  fileSize,
  fileName,
}: ArtifactChatCardProps): JSX.Element {
  const locale = useSafeLocale()
  const [sourcePath, setSourcePath] = useState<string | null>(null)
  const [thumbImgSrc, setThumbImgSrc] = useState<string | null>(null)
  const [imageSrc, setImageSrc] = useState<string | null>(null)
  const [pdfSrc, setPdfSrc] = useState<string | null>(null)
  const [fetchedFileSize, setFetchedFileSize] = useState<number | null>(null)
  const [docSettled, setDocSettled] = useState(false)
  // Media load failed / came back empty → degrade to the compact file bubble.
  const [fallbackKnown, setFallbackKnown] = useState(false)
  const [imgDims, setImgDims] = useState<{ w: number; h: number } | null>(null)
  const [pdfDims, setPdfDims] = useState<{ w: number; h: number } | null>(null)
  const rootRef = useRef<HTMLDivElement | null>(null)
  // Bounded fetch insurance: a hung fetch must not hold the loading placeholder forever.
  const ARTIFACT_GET_FALLBACK_MS = 8000

  useEffect(() => {
    let cancelled = false
    setSourcePath(null)
    setThumbImgSrc(null)
    setImageSrc(null)
    setPdfSrc(null)
    setFetchedFileSize(null)
    setDocSettled(false)
    setFallbackKnown(false)
    setImgDims(null)
    setPdfDims(null)

    if (artifact.format === 'image') {
      void (async () => {
        try {
          const res = (await window.api.artifactGetImage({ id: artifact.id })) as {
            ok?: boolean
            value?: { dataUrl?: string; fileSize?: number }
          }
          if (cancelled) return
          if (res?.ok && res.value?.dataUrl) {
            setImageSrc(res.value.dataUrl)
            if (typeof res.value.fileSize === 'number' && Number.isFinite(res.value.fileSize) && res.value.fileSize >= 0) {
              setFetchedFileSize(res.value.fileSize)
            }
          } else {
            setFallbackKnown(true)
          }
        } catch {
          if (!cancelled) setFallbackKnown(true)
        }
      })()
    }
    if (artifact.format === 'pdf') {
      void (async () => {
        try {
          const res = (await window.api.artifactGetPdf({ id: artifact.id })) as {
            ok?: boolean
            value?: { dataUrl?: string; fileSize?: number }
          }
          if (cancelled) return
          if (res?.ok && res.value?.dataUrl) {
            setPdfSrc(res.value.dataUrl)
            if (typeof res.value.fileSize === 'number' && Number.isFinite(res.value.fileSize) && res.value.fileSize >= 0) {
              setFetchedFileSize(res.value.fileSize)
            }
          } else {
            setFallbackKnown(true)
          }
        } catch {
          if (!cancelled) setFallbackKnown(true)
        }
      })()
    }

    const fallbackTimer = window.setTimeout(() => {
      if (cancelled) return
      setDocSettled(true)
      if (artifact.format === 'image' || artifact.format === 'pdf') setFallbackKnown(true)
    }, ARTIFACT_GET_FALLBACK_MS)

    void (async () => {
      let res: {
        ok?: boolean
        value?: { content?: unknown; sourcePath?: string; fileSize?: number }
      } | null = null
      try {
        res = (await window.api.artifactGet({ id: artifact.id })) as {
          ok?: boolean
          value?: { content?: unknown; sourcePath?: string; fileSize?: number }
        }
      } catch {
        res = null
      } finally {
        window.clearTimeout(fallbackTimer)
      }
      if (cancelled) return
      if (res?.ok && res.value) {
        const v = res.value
        const rawContent = v.content as Record<string, unknown> | undefined
        const pathFields = [
          typeof v.sourcePath === 'string' ? v.sourcePath : undefined,
          rawContent && typeof rawContent['path'] === 'string' ? (rawContent['path'] as string) : undefined,
        ]
        const sp = pathFields.find((p) => typeof p === 'string')
        if (sp) setSourcePath(sp)
        if (rawContent && typeof rawContent['thumbDataUrl'] === 'string') {
          setThumbImgSrc(rawContent['thumbDataUrl'])
        }
        if (typeof v.fileSize === 'number' && Number.isFinite(v.fileSize) && v.fileSize >= 0) {
          setFetchedFileSize(v.fileSize)
        }
        // Slides-project entries start as a bubble and upgrade to a media preview
        // when a later `artifact:changed` push supplies their thumbDataUrl.
        void pathFields.some((p) => isSlidesEntryPath(p))
      }
      setDocSettled(true)
    })()

    return () => {
      cancelled = true
      window.clearTimeout(fallbackTimer)
    }
  }, [artifact.id, artifact.format])

  // A later `artifact:changed` push for the same id (e.g. the stacked slides PNG
  // finishing) re-reads the payload and upgrades the bubble to the media face.
  useEffect(() => {
    const api = window.api
    if (!api?.artifactGet) return
    const unsub = subscribeArtifactChanged((payload) => {
      const p = payload as { artifactId?: string; id?: string }
      const hit = p.artifactId === artifact.id || p.id === artifact.id
      if (!hit) return
      void (async () => {
        const res = (await api.artifactGet({ id: artifact.id })) as {
          ok?: boolean
          value?: { content?: unknown; sourcePath?: string; fileSize?: number }
        }
        if (!res?.ok || !res.value) return
        const raw = res.value.content as Record<string, unknown> | undefined
        const next = raw && typeof raw['thumbDataUrl'] === 'string' ? (raw['thumbDataUrl'] as string) : null
        if (next) {
          setThumbImgSrc(next)
          setFallbackKnown(false)
          setImgDims(null)
        }
        if (typeof res.value.sourcePath === 'string') setSourcePath(res.value.sourcePath)
        if (typeof res.value.fileSize === 'number' && Number.isFinite(res.value.fileSize) && res.value.fileSize >= 0) {
          setFetchedFileSize(res.value.fileSize)
        }
      })()
    })
    return () => {
      unsub()
    }
  }, [artifact.id])

  const displayTitle = displayArtifactTitle(artifact.title, sourcePath ?? undefined)
  const bubbleName = resolveBubbleFileName(artifact.title, sourcePath ?? undefined, fileName)
  const baseMode = classifyChatCardMode({
    format: artifact.format,
    sourcePath: sourcePath ?? undefined,
    fileName: fileName ?? artifact.title,
    hasThumbDataUrl: Boolean(thumbImgSrc),
  })
  const mediaImageSrc = imageSrc ?? thumbImgSrc
  const mediaSourcesMissing = !mediaImageSrc && !pdfSrc
  const docBackedMediaFailed =
    baseMode === 'media' &&
    mediaSourcesMissing &&
    docSettled &&
    artifact.format !== 'image' &&
    artifact.format !== 'pdf'
  const mode = baseMode === 'media' && !fallbackKnown && !docBackedMediaFailed ? 'media' : 'bubble'

  const mediaSize =
    mode === 'media'
      ? pdfSrc && pdfDims
        ? computeMediaCardSize(pdfDims.w, pdfDims.h)
        : mediaImageSrc && imgDims
          ? computeMediaCardSize(imgDims.w, imgDims.h)
          : null
      : null

  const propFileSize =
    typeof fileSize === 'number' && Number.isFinite(fileSize) && fileSize >= 0 ? fileSize : null
  const effectiveFileSize = propFileSize ?? fetchedFileSize
  const sizeLabel = formatArtifactBytes(effectiveFileSize)
  const showSaveAction =
    artifact.format === 'file' ||
    artifact.format === 'office' ||
    artifact.format === 'image' ||
    artifact.format === 'pdf'
  const saveLabel = t(locale, 'artifact.action.saveAs')
  const onSaveClick = (e: MouseEvent<HTMLButtonElement>): void => {
    e.stopPropagation()
    e.preventDefault()
    if (artifact.format === 'image' || artifact.format === 'pdf') {
      void window.api?.artifactExport?.({ id: artifact.id })
    } else {
      void window.api?.artifactSaveFile?.({ id: artifact.id })
    }
  }
  const onSaveKeyDown = (e: KeyboardEvent<HTMLButtonElement>): void => {
    e.stopPropagation()
  }

  const onCardKeyDown = (e: KeyboardEvent<HTMLDivElement>): void => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault()
      onOpen()
    }
  }

  const onImageLoad = (e: SyntheticEvent<HTMLImageElement>): void => {
    const img = e.currentTarget
    const w = img.naturalWidth
    const h = img.naturalHeight
    if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) {
      setFallbackKnown(true)
      return
    }
    setImgDims({ w, h })
  }

  const onMediaError = (): void => {
    setFallbackKnown(true)
  }

  const onPdfPageSize = (size: { w: number; h: number }): void => {
    if (!Number.isFinite(size.w) || !Number.isFinite(size.h) || size.w <= 0 || size.h <= 0) {
      setFallbackKnown(true)
      return
    }
    setPdfDims({ w: size.w, h: size.h })
  }

  const label = mode === 'bubble' ? bubbleName : displayTitle

  if (mode === 'bubble') {
    return (
      <div
        ref={rootRef}
        className="ft-artifact-card ft-artifact-card--bubble"
        data-ft-has-save={showSaveAction ? '1' : undefined}
        role="button"
        tabIndex={0}
        aria-label={label}
        title={label}
        onClick={onOpen}
        onKeyDown={onCardKeyDown}
      >
        <FileOutlined className="ft-artifact-card-icon" aria-hidden="true" />
        <span className="ft-artifact-card-name" title={bubbleName}>
          {bubbleName}
        </span>
        {sizeLabel ? <span className="ft-artifact-card-size">{sizeLabel}</span> : null}
        {showSaveAction ? (
          <button
            type="button"
            className="ft-artifact-card-save"
            data-ft-artifact-save={artifact.id}
            aria-label={saveLabel}
            title={saveLabel}
            onClick={onSaveClick}
            onKeyDown={onSaveKeyDown}
          >
            <DownloadOutlined />
          </button>
        ) : null}
      </div>
    )
  }

  const cardStyle: CSSProperties = { width: mediaSize ? `${mediaSize.boxW}px` : '180px' }
  const stageStyle: CSSProperties | undefined = mediaSize
    ? { width: '100%', height: `${mediaSize.boxH}px` }
    : undefined
  const imgStyle: CSSProperties = mediaSize
    ? { width: `${mediaSize.imgW}px`, height: `${mediaSize.imgH}px`, maxWidth: '100%' }
    : { position: 'absolute', opacity: 0, pointerEvents: 'none' }

  return (
    <div
      ref={rootRef}
      className="ft-artifact-card ft-artifact-card--media"
      style={cardStyle}
      data-ft-has-save={showSaveAction ? '1' : undefined}
      role="button"
      tabIndex={0}
      aria-label={displayTitle}
      title={displayTitle}
      onClick={onOpen}
      onKeyDown={onCardKeyDown}
    >
      <div
        className={`ft-artifact-card-media${mediaSize ? '' : ' ft-artifact-card-media--loading'}`}
        style={stageStyle}
      >
        {pdfSrc ? (
          <Suspense fallback={null}><PdfThumb
            dataUrl={pdfSrc}
            title={displayTitle}
            onPageSize={onPdfPageSize}
            onError={onMediaError}
          /></Suspense>
        ) : mediaImageSrc ? (
          <img
            src={mediaImageSrc}
            alt={displayTitle}
            onLoad={onImageLoad}
            onError={() => setFallbackKnown(true)}
            style={imgStyle}
          />
        ) : (
          <span className="ft-artifact-card-loading" aria-hidden="true" />
        )}
      </div>
      <div className="ft-artifact-card-footer">
        <span className="ft-artifact-card-name" title={displayTitle}>
          {displayTitle}
        </span>
        {sizeLabel ? <span className="ft-artifact-card-size">{sizeLabel}</span> : null}
        {showSaveAction ? (
          <button
            type="button"
            className="ft-artifact-card-save"
            data-ft-artifact-save={artifact.id}
            aria-label={saveLabel}
            title={saveLabel}
            onClick={onSaveClick}
            onKeyDown={onSaveKeyDown}
          >
            <DownloadOutlined />
          </button>
        ) : null}
      </div>
    </div>
  )
}
