import { useCallback, useEffect, useRef, useState } from 'react'
import { Button } from 'antd'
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
const pdfDocCache = new Map<string, Promise<pdfjsLib.PDFDocumentProxy>>()
const textWrittenSet = new Set<string>()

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
  let cached = pdfDocCache.get(dataUrl)
  if (cached) return cached
  const promise = (async () => {
    const arrayBuffer = dataUrlToArrayBuffer(dataUrl)
    return pdfjsLib.getDocument({ data: arrayBuffer }).promise
  })()
  pdfDocCache.set(dataUrl, promise)
  return promise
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
          .catch(() => {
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
}

export function PdfThumb({ dataUrl, title }: PdfThumbProps): JSX.Element {
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const thumbRef = useRef<HTMLSpanElement>(null)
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
        if (!ctx) return
        await page.render({ canvasContext: ctx, viewport }).promise
        if (cancelled) return
        setPageSize({ w: viewport.width, h: viewport.height })
        setLoaded(true)
      } catch {
        // Silently fail
      }
    })()
    return () => {
      cancelled = true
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
