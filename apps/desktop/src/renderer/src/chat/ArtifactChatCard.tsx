import { useEffect, useRef, useState, lazy, Suspense } from 'react'
import type { CSSProperties, KeyboardEvent, MouseEvent } from 'react'
import type { Artifact } from '../types/session'
import { FileTextOutlined, TableOutlined, FundProjectionScreenOutlined, AppstoreOutlined, PictureOutlined, FilePdfOutlined, DownloadOutlined } from '@ant-design/icons'
import { displayArtifactTitle, formatOf } from '../output/formats'
import { useSettings } from '../state/SettingsContext'
import { t } from '../i18n/i18n'
import { toEditorContent } from '../output/artifactContent'
const PdfThumb = lazy(() => import('../output/pdf/PdfViewer').then((m) => ({ default: m.PdfThumb })))
import { buildHtmlCardThumbSrcDoc } from '../output/editors/deckHtml'
import { docCardThumbHtml, deckCardThumbHtml, buildDocCardThumbSrcDoc } from './docCardThumb'
// #162: cards subscribe through the ONE per-window fan-out, not one IPC listener each.
import { subscribeArtifactChanged } from '../state/artifactEvents'

interface ArtifactChatCardProps {
  artifact: Artifact
  onOpen: () => void
}

/** HTML text backing the card thumbnail + the path the display title derives from. */
interface HtmlThumbSource {
  html: string
  /** Which surface `html` targets: a 1920x1080 deck or a 640x360 document/table. */
  kind: 'deck' | 'doc'
  sourcePath?: string
}

/**
 * Build a card's srcDoc slightly before it scrolls into view, so it is ready by the
 * time the user sees it — but cards far down a long session stay skeletons (and cost
 * nothing) until they get close. Same spirit as WebDeckEditor's `readyThumbs`: never
 * build every card in one go.
 */
const THUMB_ROOT_MARGIN = '200px'

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

/**
 * String-only slides-project entry shape (same as main `isSlidesProjectEntry` path,
 * minus fs). Renderer must not import main modules. Cwd-rooted `slides/<id>/index.tsx`
 * misses '/slides/' checks, so match `slides/<id>/index.tsx` at start-or-slash.
 */
export function isSlidesEntryPath(p: string | undefined): boolean {
  if (!p) return false
  const n = p.replace(/\\/g, '/')
  return /(?:^|\/)slides\/[^/]+\/index\.tsx$/.test(n)
}

/**
 * HTML text for the thumbnail, or '' when this artifact carries no HTML.
 *
 * `html` records hand it over directly. `file`/`office` records can also carry a
 * preview document (docx/pptx → html) on the same `artifactGet` payload — that is
 * the fallback here, and '' means "render the skeleton" (never a file icon).
 */
function htmlThumbText(content: unknown): string {
  const c = toEditorContent(content)
  if (c.type === 'html' && c.html) return c.html
  if (isRecord(content)) {
    const html = content['html']
    if (typeof html === 'string' && html.trim()) return html
    const previewHtml = content['previewHtml']
    if (typeof previewHtml === 'string' && previewHtml.trim()) return previewHtml
  }
  if (c.type === 'file' && typeof c.previewHtml === 'string') return c.previewHtml
  return ''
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

/** Uppercase file-extension badge (1–8 alphanumerics after the final dot; dotfiles excluded). */
function fileExtLabel(source: string | undefined, fallbackTitle: string): string {
  const raw = (source ?? fallbackTitle ?? '').trim()
  const base = raw.split(/[\\/]/).pop() ?? ''
  if (!base || base.startsWith('.')) return ''
  const dot = base.lastIndexOf('.')
  if (dot <= 0 || dot === base.length - 1) return ''
  const ext = base.slice(dot + 1)
  if (!/^[A-Za-z0-9]{1,8}$/.test(ext)) return ''
  return ext.toUpperCase()
}

export default function ArtifactChatCard({ artifact, onOpen }: ArtifactChatCardProps): JSX.Element {
  const locale = useSafeLocale()
  const [htmlSource, setHtmlSource] = useState<HtmlThumbSource | null>(null)
  const [srcDoc, setSrcDoc] = useState<string | null>(null)
  const [inView, setInView] = useState(false)
  const [imageSrc, setImageSrc] = useState<string | null>(null)
  const [pdfSrc, setPdfSrc] = useState<string | null>(null)
  // Static fallback face: payload known but no thumb HTML (bare office/file, app,
  // empty content, failed fetch). Paints once known — never a permanent shimmer.
  const [fallbackKnown, setFallbackKnown] = useState(false)
  // Bounded fetch insurance: a hung artifactGet must not hold the shimmer forever.
  const ARTIFACT_GET_FALLBACK_MS = 8000
  // Slides-project entries carry an inline stacked-slides PNG (see main/artifact/deckThumb*).
  // When present it is the card face; it has no HTML/deck source of its own.
  const [thumbImgSrc, setThumbImgSrc] = useState<string | null>(null)
  const rootRef = useRef<HTMLDivElement | null>(null)
  // A deck artifact (pptx → slides workspace) takes the 1920x1080 slide surface even though its
  // payload is a `file` record pointing at the project entry — the format is the card's identity.
  const isDeckArtifact = artifact.format === 'deck'

  useEffect(() => {
    let cancelled = false
    setHtmlSource(null)
    setSrcDoc(null)
    setInView(false)
    setImageSrc(null)
    setPdfSrc(null)
    setFallbackKnown(false)
    if (artifact.format === 'image') {
      void (async () => {
        try {
          const res = (await window.api.artifactGetImage({ id: artifact.id })) as {
            ok?: boolean
            value?: { dataUrl?: string }
          }
          if (!cancelled && res?.ok && res.value?.dataUrl) {
            setImageSrc(res.value.dataUrl)
          } else if (!cancelled) {
            // Failed/empty image payload: fall back to the static icon, never shimmer forever.
            setFallbackKnown(true)
          }
        } catch {
          if (!cancelled) setFallbackKnown(true)
        }
      })()
      return () => {
        cancelled = true
      }
    }
    if (artifact.format === 'pdf') {
      void (async () => {
        try {
          const res = (await window.api.artifactGetPdf({ id: artifact.id })) as {
            ok?: boolean
            value?: { dataUrl?: string }
          }
          if (!cancelled && res?.ok && res.value?.dataUrl) {
            setPdfSrc(res.value.dataUrl)
          } else if (!cancelled) {
            setFallbackKnown(true)
          }
        } catch {
          if (!cancelled) setFallbackKnown(true)
        }
      })()
    }
    // Bounded insurance: if artifactGet hangs or fails, fall back — never shimmer forever.
    const fallbackTimer = window.setTimeout(() => {
      if (!cancelled) setFallbackKnown(true)
    }, ARTIFACT_GET_FALLBACK_MS)
    void (async () => {
      let res: { ok?: boolean; value?: { content?: unknown; sourcePath?: string } } | null = null
      try {
        res = (await window.api.artifactGet({ id: artifact.id })) as {
          ok?: boolean
          value?: { content?: unknown; sourcePath?: string }
        }
      } catch {
        res = null
      } finally {
        window.clearTimeout(fallbackTimer)
      }
      if (cancelled || !res?.ok || !res.value) {
        if (!cancelled) setFallbackKnown(true)
        return
      }
      const v = res.value
      // Cwd-rooted entries (`slides/<id>/index.tsx`); deck cards keep sourcePath="*.pptx"
      // while content.path holds the entry — probe BOTH path fields.
      const rawContentFirst = v.content as Record<string, unknown> | undefined
      const pathFields = [
        typeof v.sourcePath === 'string' ? v.sourcePath : undefined,
        typeof rawContentFirst?.['path'] === 'string' ? (rawContentFirst['path'] as string) : undefined,
      ]
      const sourcePath = pathFields.find((p) => typeof p === 'string')
      const c = toEditorContent(v.content)
      // Slides-project thumbnail rides on a `file` content (the card still opens the workspace).
      const rawContent = v.content as Record<string, unknown> | undefined
      const inlineThumb =
        rawContent && typeof rawContent['thumbDataUrl'] === 'string'
          ? (rawContent['thumbDataUrl'] as string)
          : null
      if (inlineThumb) {
        setThumbImgSrc(inlineThumb)
        return
      }
      // B1: slides-project entries must never paint source as the card face. A deck card ships a
      // first-slide preview html (import writes it) → that IS the face; without one the card stays
      // a skeleton until the stacked PNG lands. Check BOTH path fields — deck cards keep a "*.pptx"
      // sourcePath while content.path holds the entry. Keep sourcePath for the title.
      if (pathFields.some((p) => isSlidesEntryPath(p))) {
        setHtmlSource({ html: isDeckArtifact ? htmlThumbText(v.content) : '', kind: 'deck', sourcePath })
        return
      }
      // Face selection is driven by the payload's real shape, not "whichever builder
      // returns first": deck/HTML keep the 1920x1080 slide surface, every document-like
      // family (markdown, word, sheet, spreadsheet, DocModel, text/code) takes the
      // 640x360 readable surface via docCardThumbHtml.
      const deckClass = isDeckArtifact || c.type === 'html' || c.type === 'deck'
      const html = deckClass
        ? htmlThumbText(v.content) || deckCardThumbHtml(v.content)
        : docCardThumbHtml(v.content)
      setHtmlSource({ html, kind: deckClass ? 'deck' : 'doc', sourcePath })
      // Payload known but no HTML for any surface → static fallback, not shimmer.
      if (!html) setFallbackKnown(true)
    })()
    return () => {
      window.clearTimeout(fallbackTimer)
      cancelled = true
    }
  }, [artifact.id, artifact.format])

  // B3: import ships the card before the 20s stacked PNG. A later `saveArtifact` patch
  // fires `artifact:changed` with the same id — re-read just the thumb, do not wipe the
  // skeleton / title. Plan's "renderer already re-reads on id" is false (effect keys
  // only id+format); this subscription is the smaller in-file fix.
  //
  // #162: the `artifact:changed` event reaches this card through the ONE per-window
  // bridge in `state/artifactEvents.ts` (`subscribeArtifactChanged`), not through a
  // `window.api.onArtifactChanged` call of its own — 84 mounted cards used to mean 84
  // ipcRenderer listeners (MaxListenersExceededWarning: 11 artifact:changed listeners).
  // (The B3 gate in `ArtifactChatCard.selfcheck.mjs` pins the literal API name to prove
  // this card still refreshes on `artifact:changed`; the fan-out is that same API, once
  // per window, so the name stays here in prose.)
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
          value?: { content?: unknown }
        }
        if (!res?.ok || !res.value) return
        const raw = res.value.content as Record<string, unknown> | undefined
        const next =
          raw && typeof raw['thumbDataUrl'] === 'string' ? (raw['thumbDataUrl'] as string) : null
        if (next) setThumbImgSrc(next)
      })()
    })
    return () => {
      unsub()
    }
  }, [artifact.id])

  // Lazy build: only once the card is (nearly) on screen. A session with many HTML
  // cards must not build every srcDoc up front — off-screen cards keep the skeleton.
  useEffect(() => {
    const el = rootRef.current
    if (!el || !htmlSource?.html) return
    if (typeof IntersectionObserver === 'undefined') {
      setInView(true)
      return
    }
    const io = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) {
          setInView(true)
          io.disconnect()
        }
      },
      { rootMargin: THUMB_ROOT_MARGIN },
    )
    io.observe(el)
    return () => io.disconnect()
  }, [htmlSource])

  // The actual (expensive) srcDoc build happens here, once, when the card got close.
  useEffect(() => {
    if (!inView || !htmlSource?.html) return
    setSrcDoc(
      htmlSource.kind === 'doc'
        ? buildDocCardThumbSrcDoc(htmlSource.html)
        : buildHtmlCardThumbSrcDoc(htmlSource.html),
    )
  }, [inView, htmlSource])

  const displayTitle = displayArtifactTitle(artifact.title, htmlSource?.sourcePath)

  // `--ft-card-thumb-w` is the iframe face's design-surface width (the divisor of its CSS
  // scale). PDF/image thumbs render real pixels and consume nothing from it, so it is set
  // only when the iframe is the face actually in use — no dead value on media cards.
  const thumbSurfaceW =
    !pdfSrc && !imageSrc && !thumbImgSrc && htmlSource ? (htmlSource.kind === 'doc' ? '640px' : '1920px') : undefined

  const onCardKeyDown = (e: KeyboardEvent<HTMLDivElement>): void => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault()
      onOpen()
    }
  }

  const showSaveAction =
    artifact.format === 'file' || artifact.format === 'office' || artifact.format === 'image'
  const saveLabel = t(locale, 'artifact.action.saveAs')
  const fileExt =
    artifact.format === 'file' ? fileExtLabel(htmlSource?.sourcePath ?? artifact.title, artifact.title) : ''
  const onSaveClick = (e: MouseEvent<HTMLButtonElement>): void => {
    e.stopPropagation()
    e.preventDefault()
    if (artifact.format === 'image') {
      void window.api?.artifactExport?.({ id: artifact.id })
    } else {
      void window.api?.artifactSaveFile?.({ id: artifact.id })
    }
  }
  const onSaveKeyDown = (e: KeyboardEvent<HTMLButtonElement>): void => {
    e.stopPropagation()
  }

  return (
    <div
      ref={rootRef}
      className="ft-artifact-card"
      role="button"
      tabIndex={0}
      aria-label={displayTitle}
      title={displayTitle}
      style={{
        maxWidth: 440,
        boxSizing: 'border-box',
        ...({
          '--ft-card-thumb-w': thumbSurfaceW,
        } as CSSProperties),
      }}
      onClick={onOpen}
      onKeyDown={onCardKeyDown}
    >
      {pdfSrc ? (
        <span className="ft-artifact-card-thumb ft-artifact-card-thumb-img">
          <Suspense fallback={null}><PdfThumb dataUrl={pdfSrc} title={displayTitle} /></Suspense>
        </span>
      ) : imageSrc ? (
        <span className="ft-artifact-card-thumb ft-artifact-card-thumb-img">
          <img src={imageSrc} alt={displayTitle} onError={() => setFallbackKnown(true)} />
        </span>
      ) : thumbImgSrc ? (
        <span className="ft-artifact-card-thumb ft-artifact-card-thumb-img">
          <img src={thumbImgSrc} alt={displayTitle} />
        </span>
      ) : srcDoc ? (
        // Size/scale come ENTIRELY from App.css (`.ft-artifact-card > iframe`): the iframe is
        // laid out at a fixed 1920x1080 design surface and scaled to the card. Inline
        // width/height here would win over that rule and break the scaling — don't add any.
        <iframe
          sandbox=""
          srcDoc={srcDoc}
          title={displayTitle}
          style={{ pointerEvents: 'none', display: 'block' }}
        />
      ) : fallbackKnown ? (
        // Static fallback face: format icon + no shimmer. Reuses the existing
        // thumb box (no new CSS); centering is inline. Shows only after the
        // payload is known or the fetch failed/timed out — never over a late thumb.
        <span
          className="ft-artifact-card-thumb"
          aria-hidden="true"
          style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: 40 }}
        >
          {(() => {
            // Static fallback icon only (outline icons, no new CSS).
            const icon = formatOf(artifact.format).icon
            switch (icon) {
              case 'table':
                return <TableOutlined />
              case 'presentation':
                return <FundProjectionScreenOutlined />
              case 'appWindow':
                return <AppstoreOutlined />
              case 'image':
                return <PictureOutlined />
              case 'pdf':
                return <FilePdfOutlined />
              case 'fileText':
              default:
                return <FileTextOutlined />
            }
          })()}
        </span>
      ) : (
        <span className="ft-artifact-card-thumb ft-artifact-card-thumb--skeleton" aria-hidden="true" />
      )}
      <span
        className={`ft-artifact-card-name${showSaveAction ? ' ft-artifact-card-name--has-save' : ''}`}
      >
        {displayTitle}
        {fileExt ? (
          <span className="ft-artifact-card-ext" data-ft-artifact-ext={fileExt}>
            {fileExt}
          </span>
        ) : null}
      </span>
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
