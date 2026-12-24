/**
 * Pure helpers for saving/copying generated gift card PNG images.
 *
 * Kept free of top-level `electron` imports so it can be loaded under plain
 * Node (selfchecks) and is safe for the worker bundle. Runtime Electron
 * adapters (`dialog`, `clipboard`, `nativeImage`) are injected by `ipc.ts`.
 */
export const GIFT_CARD_PNG_MAX_BYTES = 4 * 1024 * 1024
export const GIFT_CARD_PNG_MIN_BYTES = 64
export const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

const GIFT_CARD_CODE_RE = /FTGC-[A-Za-z0-9-]+/gi
const DATA_URI_PNG_PREFIX_RE = /^data:image\/png;base64,/i
const BASE64_BODY_RE = /^[A-Za-z0-9+/]+={0,2}$/

export function scrubGiftCardError(message: string): string {
  return String(message ?? '').replace(GIFT_CARD_CODE_RE, '[REDACTED]')
}

export function parseGiftCardPngBase64(raw: string): Buffer {
  if (typeof raw !== 'string') throw new Error('Invalid gift card image data')
  let normalized = raw.trim()
  if (normalized.length === 0) throw new Error('Gift card image data is empty')
  if (DATA_URI_PNG_PREFIX_RE.test(normalized)) {
    normalized = normalized.replace(DATA_URI_PNG_PREFIX_RE, '').trim()
  }
  normalized = normalized.replace(/\s+/g, '')
  if (normalized.length === 0) throw new Error('Gift card image data is empty')
  if (normalized.length % 4 !== 0 || !BASE64_BODY_RE.test(normalized)) {
    throw new Error('Invalid gift card image encoding')
  }
  const maxEncodedLength = Math.ceil(GIFT_CARD_PNG_MAX_BYTES / 3) * 4
  if (normalized.length > maxEncodedLength) {
    throw new Error('Gift card image exceeds size limit')
  }
  const buffer = Buffer.from(normalized, 'base64')
  if (buffer.length < GIFT_CARD_PNG_MIN_BYTES || buffer.length > GIFT_CARD_PNG_MAX_BYTES) {
    throw new Error('Gift card image size is out of range')
  }
  if (
    buffer.length < PNG_MAGIC.length ||
    !buffer.subarray(0, PNG_MAGIC.length).equals(PNG_MAGIC)
  ) {
    throw new Error('Invalid gift card image: not a PNG')
  }
  return buffer
}

export function sanitizeGiftCardFileName(raw?: string): string {
  const source = typeof raw === 'string' ? raw : ''
  const leaf =
    source
      .split(/[\\/]/)
      .filter((segment) => segment !== '' && segment !== '.' && segment !== '..')
      .pop() ?? ''
  let stem = leaf
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/[^A-Za-z0-9._-]/g, '')
    .replace(/\.{2,}/g, '.')
    .replace(/^[.-]+|[.]+$/g, '')
  if (/\.png$/i.test(stem)) {
    stem = stem.slice(0, -4)
  } else if (/\.[A-Za-z0-9]+$/.test(stem)) {
    stem = stem.replace(/\.[A-Za-z0-9]+$/, '')
  }
  stem = stem.replace(/^[.-]+|[.]+$/g, '')
  if (!stem) return 'fatiaoai-giftcard.png'
  return `${stem}.png`
}

export interface SaveGiftCardDialogOptions {
  defaultPath: string
  filters: Array<{ name: string; extensions: string[] }>
}

export interface SaveGiftCardDeps {
  showSaveDialog: (
    options: SaveGiftCardDialogOptions,
  ) => Promise<{ canceled?: boolean; filePath?: string }>
  writeFile: (filePath: string, data: Buffer) => Promise<void>
}

export async function saveGiftCardPngImage(
  params: { pngBase64: string; defaultFileName?: string },
  deps: SaveGiftCardDeps,
): Promise<{ saved: boolean; canceled?: boolean }> {
  const pngBuffer = parseGiftCardPngBase64(params?.pngBase64)
  const defaultPath = sanitizeGiftCardFileName(params?.defaultFileName)
  const result = await deps.showSaveDialog({
    defaultPath,
    filters: [{ name: 'PNG Image', extensions: ['png'] }],
  })
  if (result.canceled || !result.filePath) return { saved: false, canceled: true }
  await deps.writeFile(result.filePath, pngBuffer)
  return { saved: true }
}

export interface CopyGiftCardDeps {
  writeClipboardPng: (pngBuffer: Buffer) => void | Promise<void>
}

export async function copyGiftCardPngImage(
  params: { pngBase64: string },
  deps: CopyGiftCardDeps,
): Promise<{ copied: true }> {
  const pngBuffer = parseGiftCardPngBase64(params?.pngBase64)
  await deps.writeClipboardPng(pngBuffer)
  return { copied: true }
}
