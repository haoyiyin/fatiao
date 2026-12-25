/**
 * Pure sizing / classification helpers for chat artifact cards.
 *
 * No React, Electron or DOM imports: this module is runnable in plain Node so the
 * media-card geometry contract can be asserted directly by a selfcheck.
 */

export const MEDIA_CARD_MAX_W = 280
export const MEDIA_CARD_MAX_H = 220
export const MEDIA_CARD_MIN_W = 120
export const MEDIA_CARD_MIN_H = 48

export interface MediaCardSize {
  imgW: number
  imgH: number
  boxW: number
  boxH: number
}

/** Scale a media intrinsic box into the compact card preview box (never upscale). */
export function computeMediaCardSize(
  naturalW: number,
  naturalH: number,
  maxW = MEDIA_CARD_MAX_W,
  maxH = MEDIA_CARD_MAX_H,
): MediaCardSize | null {
  const nums = [naturalW, naturalH, maxW, maxH]
  if (nums.some((v) => typeof v !== 'number' || !Number.isFinite(v) || v <= 0)) return null
  const scale = Math.min(1, maxW / naturalW, maxH / naturalH)
  const imgW = Math.max(1, Math.round(naturalW * scale))
  const imgH = Math.max(1, Math.round(naturalH * scale))
  const boxW = Math.min(maxW, Math.max(imgW, MEDIA_CARD_MIN_W))
  const boxH = Math.min(maxH, Math.max(imgH, MEDIA_CARD_MIN_H))
  return { imgW, imgH, boxW, boxH }
}

/** True when the path/name ends in a browser-previewable image extension. */
export function isImageExtension(pathOrName: string | undefined): boolean {
  if (typeof pathOrName !== 'string') return false
  const trimmed = pathOrName.trim()
  if (!trimmed) return false
  return /\.(png|jpe?g|gif|webp|bmp|svg)$/i.test(trimmed)
}

export type ChatCardMode = 'media' | 'bubble'

/**
 * Decide whether a chat artifact card renders as a scaled media preview or a
 * compact file bubble. Only previewable media (image/pdf/thumb-backed/image file)
 * may take the media path; every other format is a bubble.
 */
export function classifyChatCardMode(opts: {
  format?: string
  sourcePath?: string
  fileName?: string
  hasThumbDataUrl?: boolean
}): ChatCardMode {
  const format = opts?.format
  if (format === 'image' || format === 'pdf') return 'media'
  if (Boolean(opts?.hasThumbDataUrl)) return 'media'
  if (format === 'file' && isImageExtension(opts.sourcePath ?? opts.fileName)) return 'media'
  return 'bubble'
}

/** Human-readable file size for card metadata, or '' when unknown. */
export function formatArtifactBytes(bytes: number | null | undefined): string {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes < 0) return ''
  if (bytes < 1024) return `${Math.round(bytes)} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`
  return `${(bytes / 1024 / 1024 / 1024).toFixed(2)} GB`
}

function baseName(p: string | undefined): string {
  if (typeof p !== 'string') return ''
  const cleaned = p.trim().replace(/[\\/]+$/, '')
  if (!cleaned) return ''
  return cleaned.split(/[\\/]/).pop() ?? ''
}

function extensionOf(name: string): string {
  if (!name || name.startsWith('.')) return ''
  const dot = name.lastIndexOf('.')
  if (dot <= 0 || dot === name.length - 1) return ''
  const ext = name.slice(dot + 1)
  return /^[A-Za-z0-9]{1,8}$/.test(ext) ? ext : ''
}

function stemOf(name: string): string {
  const ext = extensionOf(name)
  return ext ? name.slice(0, -(ext.length + 1)) : name
}

function isPlaceholderTitle(title: string): boolean {
  const t = title.trim().toLowerCase()
  return t === '' || t === 'untitled' || t === 'index'
}

/**
 * Name shown on a compact file bubble. Preserves the file extension:
 * prefers an explicit attachment name, then the source path basename when the
 * artifact title is a placeholder or lacks the extension for the same stem.
 */
export function resolveBubbleFileName(
  artifactTitle: string,
  sourcePath?: string,
  explicitFileName?: string,
): string {
  const explicit = typeof explicitFileName === 'string' ? explicitFileName.trim() : ''
  if (explicit) return explicit

  const title = typeof artifactTitle === 'string' ? artifactTitle.trim() : ''
  const base = baseName(sourcePath)
  if (base) {
    if (isPlaceholderTitle(title)) return base
    const baseExt = extensionOf(base)
    if (baseExt && !extensionOf(title) && stemOf(base) === title) return base
  }
  return title || base || artifactTitle
}
