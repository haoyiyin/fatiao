// Pure helpers for DeckEditor — extracted for runtime selfcheck (sheetCells.ts pattern)
// ponytail: 96dpi points→px 1:1 assumption, upgrade when precise DPI scaling needed.
// rendering (renderRun/renderPara/renderBlockInner/buildSlideHtml) lives in @fatiao/shared — bullet, <table, esc(, chartLabel, Chart, lines Array.isArray, object-fit, placeholder/alt handled via shared
import type { DeckBlock, DeckModel } from '../artifactContent'
import { esc, normHex, clampPct, renderRun, renderPara, renderBlockInner, buildSlideHtml as sharedBuildSlideHtml } from '@fatiao/shared'
import type { RenderOpts } from '@fatiao/shared'

export { esc, normHex, clampPct, renderRun, renderPara, renderBlockInner }
export type { RenderOpts }

export function getDesignSize(model: unknown): { width: number; height: number } {
  const rec = model != null && typeof model === 'object' && !Array.isArray(model) ? (model as Record<string, unknown>) : null
  const w = rec && typeof rec['width'] === 'number' && Number.isFinite(rec['width'] as number) && (rec['width'] as number) > 0 ? (rec['width'] as number) : 1280
  const h = rec && typeof rec['height'] === 'number' && Number.isFinite(rec['height'] as number) && (rec['height'] as number) > 0 ? (rec['height'] as number) : 720
  return { width: w, height: h }
}

export function computeStageScale(availableWidth: number, designWidth: number): number {
  if (!Number.isFinite(availableWidth) || availableWidth <= 0) return 1
  if (!Number.isFinite(designWidth) || designWidth <= 0) return 1
  return availableWidth / designWidth
}

export function isValidBlockCoords(b: unknown): boolean {
  if (!b || typeof b !== 'object') return false
  const r = b as Record<string, unknown>
  return typeof r['x'] === 'number' && Number.isFinite(r['x'] as number) && typeof r['y'] === 'number' && Number.isFinite(r['y'] as number) && typeof r['w'] === 'number' && Number.isFinite(r['w'] as number) && typeof r['h'] === 'number' && Number.isFinite(r['h'] as number)
}

export function bytesToDataUrl(bytes: Uint8Array, ref: string): string {
  const ext = (ref.split('.').pop() ?? 'png').toLowerCase()
  const mimeMap: Record<string, string> = { jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif', webp: 'image/webp', bmp: 'image/bmp', svg: 'image/svg+xml', tiff: 'image/tiff', tif: 'image/tiff' }
  const mime = mimeMap[ext] ?? 'image/png'
  let binary = ''
  const CHUNK = 0x8000
  for (let i = 0; i < bytes.length; i += CHUNK) {
    const chunk = bytes.subarray(i, i + CHUNK)
    // avoid spread overflow: chunk length <= 0x8000
    binary += String.fromCharCode(...Array.from(chunk))
  }
  const b64 = typeof btoa !== 'undefined' ? btoa(binary) : Buffer.from(binary, 'binary').toString('base64')
  return `data:${mime};base64,${b64}`
}

// slide frame keeps overflow:hidden (fixed box) — text blocks overflow:visible with overflow-wrap:anywhere
// ponytail: delegate preserves editor robustness (clamp + anywhere)

export function buildSlideHtml(slide: import('../artifactContent').DeckSlide, index: number, w: number, h: number, opts?: RenderOpts): string {
  // editor must keep robust coords + anywhere wrap — delegate to shared with flags
  return sharedBuildSlideHtml(slide as unknown as import('@fatiao/shared').DeckSlide, index, w, h, { ...opts, clampCoords: true, wrapMode: 'anywhere' })
}

export function buildStageSrcDoc(slideHtml: string, w: number, h: number): string {
  // html,body intentionally NOT overflow:hidden — slide frame itself clips (fixed box); outer page must not clip
  return `<!DOCTYPE html><html><head><meta charset="utf-8"><style>html,body{margin:0;width:${w}px;height:${h}px;background:transparent}section.slide{box-sizing:border-box}</style></head><body>${slideHtml}</body></html>`
}

export function buildThumbSrcDoc(slideHtml: string, w: number, h: number): string {
  return `<!DOCTYPE html><html><head><meta charset="utf-8"><style>html,body{margin:0;width:${w}px;height:${h}px;background:transparent}section.slide{box-sizing:border-box;width:${w}px!important;height:${h}px!important;margin:0!important;overflow:hidden!important}</style></head><body>${slideHtml}</body></html>`
}
