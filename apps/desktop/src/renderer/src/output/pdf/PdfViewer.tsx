import { useCallback, useEffect, useRef, useState } from 'react'
import { Alert, Button } from 'antd'
import {
  ArrowLeftOutlined,
  ArrowRightOutlined,
  ZoomOutOutlined,
  ZoomInOutlined,
} from '@ant-design/icons'
import { useSettings } from '../../state/SettingsContext'
import { t } from '../../i18n/i18n'
import * as pdfjsLib from 'pdfjs-dist'
import workerSrc from 'pdfjs-dist/build/pdf.worker.mjs?url'

// ── pdfjs global setup (module-level, once) ──
if (typeof pdfjsLib.GlobalWorkerOptions.workerSrc === 'undefined' || !pdfjsLib.GlobalWorkerOptions.workerSrc) {
  pdfjsLib.GlobalWorkerOptions.workerSrc = workerSrc
}

// ── CSS for text layer ──
import 'pdfjs-dist/web/pdf_viewer.css'
import './PdfViewer.css'
import { containSize } from './pdfThumbFit'

// ── Module-level caches ──
// Bounded LRU (max 6 docs) keyed by a lightweight digest+length — NEVER the full
// 10-50MB Base64 string as a Map key (that retained every PDF ever opened forever).
export const PDF_DOC_CACHE_MAX = 6

export function pdfDocCacheKey(dataUrl: string): string {
  let h1 = 0x811c9dc5
  let h2 = 0x01000193
  // Sample head/middle/tail (bounded work) + total length so distinct PDFs differ.
  const len = dataUrl.length
  const sample = (dataUrl.slice(0, 256) + dataUrl.slice(Math.floor(len / 2), Math.floor(len / 2) + 256) + dataUrl.slice(-256))
  for (let i = 0; i < sample.length; i++) {
    const c = sample.charCodeAt(i)
    h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0
    h2 = Math.imul(h2 ^ (c + i), 0x811c9dc5) >>> 0
  }
  return `pdf:${len}:${h1.toString(16)}:${h2.toString(16)}`
}

type PdfDocEntry = { promise: Promise<pdfjsLib.PDFDocumentProxy>; doc: pdfjsLib.PDFDocumentProxy | null }
const pdfDocCache = new Map<string, PdfDocEntry>()
const textWrittenSet = new Set<string>()

function evictPdfDocCacheOverflow(): void {
  while (pdfDocCache.size > PDF_DOC_CACHE_MAX) {
    const oldestKey = pdfDocCache.keys().next().value as string | undefined
    if (oldestKey === undefined) break
    const evicted = pdfDocCache.get(oldestKey)
    pdfDocCache.delete(oldestKey)
    if (evicted?.doc) {
      void evicted.doc.destroy().catch(() => {})
    } else if (evicted) {
      // Still loading: destroy it when it lands so it can't leak either.
      void evicted.promise.then((d) => d.destroy().catch(() => {})).catch(() => {})
    }
  }
}

// ── Helpers ──

function dataUrlToArrayBuffer(dataUrl: string): ArrayBuffer {
  const base64 = dataUrl.slice(dataUrl.indexOf(',') + 1)
  const binary = atob(base64)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i)
  }
  return bytes.buffer as ArrayBuffer
}

function getPdfDoc(dataUrl: string): Promise<pdfjsLib.PDFDocumentProxy> {
  const key = pdfDocCacheKey(dataUrl)
  const hit = pdfDocCache.get(key)
  if (hit) {
    // LRU touch: re-insert as most-recently-used.
    pdfDocCache.delete(key)
    pdfDocCache.set(key, hit)
    return hit.promise
  }
  const entry: PdfDocEntry = { promise: null as unknown as Promise<pdfjsLib.PDFDocumentProxy>, doc: null }
  const promise = (async () => {
    const arrayBuffer = dataUrlToArrayBuffer(dataUrl)
    const doc = await pdfjsLib.getDocument({ data: arrayBuffer }).promise
    entry.doc = doc
    return doc
  })()
  // A rejected load must not stay poisoned in the cache: evict immediately so
  // reopening/retrying the same PDF can recover.
  const guarded = promise.catch((err: unknown) => {
    if (pdfDocCache.get(key) === entry) pdfDocCache.delete(key)
    throw err
  })
  entry.promise = guarded
  pdfDocCache.set(key, entry)
  evictPdfDocCacheOverflow()
  return guarded
}

function isRenderingCancelled(err: unknown): boolean {
  return err instanceof Error && (err.name === 'RenderingCancelledException' || /RenderingCancelledException/i.test(err.message))
}

async function extractText(doc: pdfjsLib.PDFDocumentProxy): Promise<string> {
  const parts: string[] = []
  for (let i = 1; i <= doc.numPages; i++) {
    const page = await doc.getPage(i)
    const textContent = await page.getTextContent()
    const pageText = textContent.items
      .map((item) => ('str' in item ? (item as { str: string }).str : ''))
      .join(' ')
    parts.push(pageText)
  }
  return parts.join('\n')
}

async function writeTextBack(artifactId: string, text: string, pageCount: number) {
  if (textWrittenSet.has(artifactId)) return
  try {
    const res = (await window.api.artifactGet({ id: artifactId })) as {
      ok?: boolean
      value?: { content?: Record<string, unknown> }
    }
    if (!res?.ok || !res.value?.content) return
    const existing = res.value.content as Record<string, unknown>
    // Only write if text is not already present
    if (typeof existing['text'] === 'string' && existing['text'].length > 0) {
      textWrittenSet.add(artifactId)
      return
    }
    const merged = { ...existing, text, pageCount }
    await window.api.artifactUpdate({ id: artifactId, content: merged })
    textWrittenSet.add(artifactId)
  } catch {
    // Silently ignore write-back failures — text is non-critical
  }
}

// ── Text-layer classification (issue #160) ──

export type PdfTextLayerKind = 'text' | 'scan' | 'unknown'

/**
 * What the artifact's own content says about its text layer.
 *
 * The artifact schema documents `markdown: ''` as "no text layer (a scan) or extraction
 * skipped", and the import path fails open (`extractText` returns `{ text: '', pageCount: 0 }`
 * on any failure) — so an empty body alone cannot distinguish a scan from a skipped/failed
 * extraction. `pageCount` can: the importer records the REAL page count as soon as pdf.js
 * opened the file, even when zero characters came out of it. Hence:
 *   - any non-whitespace markdown  ⇒ 'text'    (a normal PDF; no notice)
 *   - empty + at least one page    ⇒ 'scan'    (raster-only PDF — say so)
 *   - empty + no page count        ⇒ 'unknown' (nothing to say; stay silent)
 * Whitespace-only markdown is trimmed first: a PDF whose extraction returned `"   "` is still
 * a scan. Pure + exported so the gate can call the shipped decision, not a copy of it.
 */
export function pdfTextLayerKind(
  content: { markdown?: unknown; pageCount?: unknown } | null | undefined,
): PdfTextLayerKind {
  const markdown = typeof content?.markdown === 'string' ? content.markdown.trim() : ''
  if (markdown.length > 0) return 'text'
  const pageCount =
    typeof content?.pageCount === 'number' && Number.isFinite(content.pageCount) ? content.pageCount : 0
  return pageCount >= 1 ? 'scan' : 'unknown'
}

// ── PdfViewer ──

interface PdfViewerProps {
  artifactId: string
}

export function PdfViewer({ artifactId }: PdfViewerProps): JSX.Element {
  const { settings } = useSettings()
  const { locale } = settings
  const [dataUrl, setDataUrl] = useState<string | null>(null)
  const [numPages, setNumPages] = useState(0)
  const [pageNum, setPageNum] = useState(1)
  const [scale, setScale] = useState(1.0)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  // #160: what the artifact's content says about its text layer. 'unknown' renders nothing, so
  // a document with text — and any PDF we could not classify — looks exactly as it did before.
  const [textLayerKind, setTextLayerKind] = useState<PdfTextLayerKind>('unknown')

  const canvasRef = useRef<HTMLCanvasElement>(null)
  const textLayerRef = useRef<HTMLDivElement>(null)
  const renderTaskRef = useRef<pdfjsLib.RenderTask | null>(null)
  const abortRef = useRef(false)

  // Load PDF dataUrl
  useEffect(() => {
    let cancelled = false
    setLoading(true)
    setError(null)
    void (async () => {
      try {
        const res = (await window.api.artifactGetPdf({ id: artifactId })) as {
          ok?: boolean
          value?: { dataUrl?: string }
        }
        if (cancelled) return
        if (res?.ok && res.value?.dataUrl) {
          setDataUrl(res.value.dataUrl)
          // Reset page state when switching between PDF artifacts — the same
          // PdfViewer instance is reused across artifacts (no key on parent).
          setPageNum(1)
          setNumPages(0)
        } else {
          setError('Failed to load PDF')
        }
      } catch {
        if (!cancelled) setError('Failed to load PDF')
      } finally {
        if (!cancelled) setLoading(false)
      }
    })()
    return () => {
      cancelled = true
    }
  }, [artifactId])

  // #160: ONE `artifact:get` per artifact (never per page-turn) for the text-layer facts.
  // `artifactGetPdf` only hands over the bytes; `markdown`/`pageCount` live on the artifact.
  // An empty `markdown` is NOT a load failure — the canvas path below is untouched by this.
  useEffect(() => {
    let cancelled = false
    setTextLayerKind('unknown')
    void (async () => {
      try {
        const res = (await window.api.artifactGet({ id: artifactId })) as {
          ok?: boolean
          value?: { content?: Record<string, unknown> }
        }
        if (cancelled) return
        const content = res?.ok && res.value?.content ? res.value.content : null
        setTextLayerKind(pdfTextLayerKind(content))
      } catch {
        if (!cancelled) setTextLayerKind('unknown')
      }
    })()
    return () => {
      cancelled = true
    }
  }, [artifactId])

  // Open document when dataUrl ready
  useEffect(() => {
    if (!dataUrl) return
    let cancelled = false
    void (async () => {
      try {
        const doc = await getPdfDoc(dataUrl)
        if (cancelled) return
        setNumPages(doc.numPages)

        // Background text extraction
        void (async () => {
          try {
            const text = await extractText(doc)
            if (!cancelled) {
              await writeTextBack(artifactId, text, doc.numPages)
            }
          } catch {
            // Text extraction is best-effort
          }
        })()
      } catch {
        if (!cancelled) setError('Failed to open PDF document')
      }
    })()
    return () => {
      cancelled = true
    }
  }, [dataUrl, artifactId])

  // Render page
  useEffect(() => {
    if (!dataUrl || numPages === 0) return
    const canvas = canvasRef.current
    const textLayerDiv = textLayerRef.current
    if (!canvas || !textLayerDiv) return

    abortRef.current = false
    let cancelled = false

    void (async () => {
      try {
        const doc = await getPdfDoc(dataUrl)
        if (cancelled || abortRef.current) return
        const page = await doc.getPage(pageNum)
        if (cancelled || abortRef.current) return

        const viewport = page.getViewport({ scale })

        canvas.width = viewport.width
        canvas.height = viewport.height
        canvas.style.width = `${viewport.width}px`
        canvas.style.height = `${viewport.height}px`

        const ctx = canvas.getContext('2d')
        if (!ctx) return

        // Clear text layer
        textLayerDiv.innerHTML = ''
        textLayerDiv.style.width = `${viewport.width}px`
        textLayerDiv.style.height = `${viewport.height}px`
        // Set scale factor CSS variable for textLayer positioning
        textLayerDiv.style.setProperty('--scale-factor', String(scale))

        // Cancel + await any in-flight render on this canvas BEFORE starting a
        // new one, so fast page-turn/zoom never hits "Cannot use the same
        // canvas during multiple render() operations".
        const prevTask = renderTaskRef.current
        if (prevTask) {
          try { prevTask.cancel() } catch { /* already settled */ }
          await prevTask.promise.catch(() => {})
          if (cancelled || abortRef.current) return
          renderTaskRef.current = null
        }

        const renderTask = page.render({
          canvasContext: ctx,
          viewport,
        })

        // Get the internal text layer renderer promise (renderTask resolves when main canvas is done)
        renderTaskRef.current = renderTask

        // After canvas render, create text layer
        renderTask.promise
          .then(async () => {
            if (cancelled || abortRef.current) return
            const textContent = await page.getTextContent()
            if (cancelled || abortRef.current) return
            // pdfjs-dist v5: TextLayer class (not standalone renderTextLayer)
            const textLayer = new pdfjsLib.TextLayer({
              textContentSource: textContent,
              container: textLayerDiv,
              viewport,
            })
            await textLayer.render()
          })
          .catch((err: unknown) => {
            if (isRenderingCancelled(err)) return
            // Text layer rendering is best-effort
          })
      } catch {
        if (!cancelled) {
          // Page render error — silently ignored for stale renders
        }
      }
    })()

    return () => {
      cancelled = true
      abortRef.current = true
      if (renderTaskRef.current) {
        renderTaskRef.current.cancel()
        renderTaskRef.current = null
      }
    }
  }, [dataUrl, numPages, pageNum, scale])

  const handlePrev = useCallback(() => {
    setPageNum((p) => Math.max(1, p - 1))
  }, [])

  const handleNext = useCallback(() => {
    setPageNum((p) => Math.min(numPages, p + 1))
  }, [numPages])

  const handleZoomOut = useCallback(() => {
    setScale((s) => Math.max(0.5, s - 0.25))
  }, [])

  const handleZoomIn = useCallback(() => {
    setScale((s) => Math.min(3, s + 0.25))
  }, [])

  if (loading) {
    return (
      <div className="ft-pdf-viewer">
        <span className="ft-pdf-loading">{t(locale, 'output.artifactLoading')}</span>
      </div>
    )
  }

  if (error || !dataUrl) {
    return (
      <div className="ft-pdf-viewer">
        <span className="ft-pdf-error">{error ?? t(locale, 'artifact.err.notFound')}</span>
      </div>
    )
  }

  return (
    <div className="ft-pdf-viewer">
      <div className="ft-pdf-toolbar">
        <Button
          size="small"
          type="text"
          icon={<ZoomOutOutlined />}
          disabled={scale <= 0.5}
          onClick={handleZoomOut}
          title={t(locale, 'output.pdfZoomOut')}
          aria-label={t(locale, 'output.pdfZoomOut')}
        />
        <Button
          size="small"
          type="text"
          icon={<ZoomInOutlined />}
          disabled={scale >= 3}
          onClick={handleZoomIn}
          title={t(locale, 'output.pdfZoomIn')}
          aria-label={t(locale, 'output.pdfZoomIn')}
        />
        <span className="ft-pdf-toolbar-spacer" />
        <Button
          size="small"
          type="text"
          icon={<ArrowLeftOutlined />}
          disabled={pageNum <= 1}
          onClick={handlePrev}
          title={t(locale, 'output.pdfPrevPage')}
          aria-label={t(locale, 'output.pdfPrevPage')}
        />
        <span className="ft-pdf-page-label">
          {t(locale, 'output.pdfPageOf', { cur: pageNum, total: numPages })}
        </span>
        <Button
          size="small"
          type="text"
          icon={<ArrowRightOutlined />}
          disabled={pageNum >= numPages}
          onClick={handleNext}
          title={t(locale, 'output.pdfNextPage')}
          aria-label={t(locale, 'output.pdfNextPage')}
        />
      </div>
      {textLayerKind === 'scan' ? (
        <Alert
          className="ft-pdf-no-text-layer"
          type="info"
          showIcon
          message={t(locale, 'output.pdfNoTextLayer')}
        />
      ) : null}
      <div className="ft-pdf-page-wrap">
        <div className="ft-pdf-canvas-wrap">
          <canvas ref={canvasRef} className="ft-pdf-canvas" />
          <div
            ref={textLayerRef}
            className="textLayer ft-pdf-text-layer"
          />
        </div>
      </div>
    </div>
  )
}

// ── PdfThumb ──

interface PdfThumbProps {
  dataUrl: string
  title?: string
  onPageSize?: (size: { w: number; h: number }) => void
  onError?: () => void
}

export function PdfThumb({ dataUrl, title, onPageSize, onError }: PdfThumbProps): JSX.Element {
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const thumbRef = useRef<HTMLSpanElement>(null)
  const thumbRenderTaskRef = useRef<pdfjsLib.RenderTask | null>(null)
  const onPageSizeRef = useRef(onPageSize)
  const onErrorRef = useRef(onError)
  onPageSizeRef.current = onPageSize
  onErrorRef.current = onError
  const [loaded, setLoaded] = useState(false)
  const [pageSize, setPageSize] = useState<{ w: number; h: number } | null>(null)
  const [boxSize, setBoxSize] = useState<{ w: number; h: number } | null>(null)

  useEffect(() => {
    let cancelled = false
    setLoaded(false)
    setPageSize(null)
    void (async () => {
      try {
        const doc = await getPdfDoc(dataUrl)
        if (cancelled) return
        const page = await doc.getPage(1)
        if (cancelled) return
        const canvas = canvasRef.current
        if (!canvas) return
        // 1:1 page scale (1 CSS px = 1 PDF pt). The contain fit below only resizes the
        // canvas' CSS box, so a card resize never needs a re-render — and the aspect
        // ratio we fit to is the real page's, not a chosen render scale.
        const viewport = page.getViewport({ scale: 1 })
        canvas.width = viewport.width
        canvas.height = viewport.height
        const ctx = canvas.getContext('2d')
        if (!ctx) {
          onErrorRef.current?.()
          return
        }
        // Track + cancel/await any prior render on this canvas before re-rendering.
        const prevTask = thumbRenderTaskRef.current
        if (prevTask) {
          try { prevTask.cancel() } catch { /* already settled */ }
          await prevTask.promise.catch(() => {})
          if (cancelled) return
          thumbRenderTaskRef.current = null
        }
        const task = page.render({ canvasContext: ctx, viewport })
        thumbRenderTaskRef.current = task
        await task.promise
        if (cancelled) return
        setPageSize({ w: viewport.width, h: viewport.height })
        setLoaded(true)
        onPageSizeRef.current?.({ w: viewport.width, h: viewport.height })
      } catch (err) {
        if (isRenderingCancelled(err)) return
        if (!cancelled) onErrorRef.current?.()
      }
    })()
    return () => {
      cancelled = true
      const task = thumbRenderTaskRef.current
      if (task) {
        try { task.cancel() } catch { /* already settled */ }
        thumbRenderTaskRef.current = null
      }
    }
  }, [dataUrl])

  // Measure the space the card actually hands us (this span is 100%x100% of the card's
  // thumbnail area, i.e. already net of the pill band). Re-measured on every layout
  // change, so the fit always comes from real geometry — never from a constant.
  useEffect(() => {
    const el = thumbRef.current
    if (!el) return
    const measure = (): void => {
      const r = el.getBoundingClientRect()
      setBoxSize({ w: r.width, h: r.height })
    }
    measure()
    if (typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver(measure)
    ro.observe(el)
    return () => ro.disconnect()
  }, [])

  // Contain: biggest page-aspect box that fits the measured thumb box. The flex rules
  // in PdfViewer.css centre it, so the letterbox margin is split evenly on both sides.
  useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas || !pageSize || !boxSize) return
    const fit = containSize(boxSize, pageSize)
    if (!fit) return
    canvas.style.width = `${fit.w}px`
    canvas.style.height = `${fit.h}px`
  }, [pageSize, boxSize])

  return (
    <span className="ft-pdf-thumb" ref={thumbRef}>
      <canvas
        ref={canvasRef}
        className="ft-pdf-thumb-canvas"
        style={{ visibility: loaded ? 'visible' : 'hidden' }}
        title={title}
        aria-label={title}
      />
    </span>
  )
}

export default PdfViewer
