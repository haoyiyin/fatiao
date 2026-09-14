import { readFileSync } from 'fs'
const SINGLE_IMAGE_LIMIT = 4 * 1024 * 1024
const TOTAL_INLINE_LIMIT = 24 * 1024 * 1024

const MIME_FOR_EXT: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  bmp: 'image/bmp',
  webp: 'image/webp',
  svg: 'image/svg+xml',
}
function mimeForExt(ext: string): string | null { return MIME_FOR_EXT[ext.toLowerCase()] ?? null }

export type ConvertDeckResult = {
  ok: boolean
  content: string // html
  warnings: string[]
  droppedCount: number
  droppedSheets: string[]
  imagesInlined: number
  imagesSkipped: number
  reason?: string
}

async function mediaDataUri(ref: string, readMedia: (ref: string) => Promise<Buffer | null>): Promise<string | null> {
  try {
    const buf = await readMedia(ref)
    if (!buf) return null
    const bytes = Buffer.isBuffer(buf) ? buf : Buffer.from(buf as unknown as Uint8Array)
    if (bytes.length === 0) return null
    if (bytes.length > SINGLE_IMAGE_LIMIT) return null
    const ext = ref.split('.').pop()?.toLowerCase() ?? ''
    const mime = mimeForExt(ext)
    if (!mime) return null
    return `data:${mime};base64,${bytes.toString('base64')}`
  } catch { return null }
}

export async function convertPptxToHtml(abs: string): Promise<ConvertDeckResult> {
  try {
    const { parseDeck } = await import('./parseDeck')
    const mod = await import('./renderDeck')
    const renderDeck: (m: unknown, opts?: unknown) => string = (mod as unknown as { renderDeck: (m: unknown, o?: unknown) => string }).renderDeck
    const { readMediaFile } = await import('./pptxMedia')

    const model = await parseDeck(abs)
    if (!model || !Array.isArray((model as unknown as { slides?: unknown[] }).slides) || (model as unknown as { slides: unknown[] }).slides.length === 0) {
      return { ok: false, content: '', warnings: ['无法解析演示文稿'], droppedCount: 0, droppedSheets: [], imagesInlined: 0, imagesSkipped: 0, reason: '无法解析演示文稿' }
    }

    // Build html via canonical renderer then wrap each slide section with data-page
    // deckToHtml already renders sections; we reuse it and post-process for data-page guarantee + inline images
    const warnings: string[] = []
    let droppedCount = 0
    void droppedCount

    // Collect media refs from model
    const refs = new Set<string>()
    for (const sl of (model as unknown as { slides: Array<{ blocks: Array<{ mediaRef?: string; fill?: { mediaRef?: string } }>; bgMediaRef?: string }> }).slides) {
      if (sl.bgMediaRef) refs.add(sl.bgMediaRef)
      for (const b of sl.blocks ?? []) {
        if (b.mediaRef) refs.add(b.mediaRef)
        if (b.fill?.mediaRef) refs.add(b.fill.mediaRef)
      }
    }

    // Inline with limits 4MB per, 24MB total.
    // parseDeck stores content-addressed refs (sha1.ext). Native Office zips keep
    // ppt/media/imageN.ext — look up by hash of zip bytes, not by filename.
    const inlineMap = new Map<string, string>()
    let totalInline = 0
    let imagesInlined = 0
    let imagesSkipped = 0
    let zipMediaByRef: Map<string, Buffer> | null = null
    async function bytesForRef(ref: string): Promise<Buffer | null> {
      try {
        const fromCache = await readMediaFile('__convertDeck_tmp__', ref)
        if (fromCache && fromCache.length) return fromCache
      } catch { /* convert path has no artifact cache */ }
      if (!zipMediaByRef) {
        zipMediaByRef = new Map()
        try {
          const zipBuf = readFileSync(abs)
          const { default: JSZip } = await import('jszip')
          const zip = await JSZip.loadAsync(zipBuf)
          const { extractPptxMedia } = await import('./pptxMedia')
          const entries = await extractPptxMedia(zip as unknown as import('jszip'))
          for (const e of entries) zipMediaByRef.set(e.ref, e.bytes)
        } catch { /* zip unreadable → every ref stays missing */ }
      }
      return zipMediaByRef.get(ref) ?? null
    }
    for (const ref of refs) {
      const ext = ref.split('.').pop()?.toLowerCase() ?? ''
      if (!mimeForExt(ext)) { imagesSkipped++; warnings.push(`不支持的图片格式跳过 ${ref}`); continue }
      const buf = await bytesForRef(ref)
      if (!buf || buf.length === 0) { imagesSkipped++; warnings.push(`图片缺失跳过 ${ref}`); continue }
      if (buf.length > SINGLE_IMAGE_LIMIT) { imagesSkipped++; warnings.push(`单图超 4MB 跳过 ${ref}`); continue }
      if (totalInline + buf.length > TOTAL_INLINE_LIMIT) { imagesSkipped++; warnings.push(`总量超 24MB 跳过 ${ref}`); continue }
      totalInline += buf.length
      imagesInlined++
      const mime = mimeForExt(ext) ?? 'image/png'
      inlineMap.set(ref, `data:${mime};base64,${buf.toString('base64')}`)
    }

    // Render base html using canonical renderer with inline resolver
    const rawHtml: string = renderDeck(model as unknown as Parameters<typeof renderDeck>[0], {
      mediaDataUri: (ref: string) => inlineMap.get(ref) ?? null,
    } as unknown as Parameters<typeof renderDeck>[1])

    // Inject data-page per section via regex (linkedom fragment parse drops sibling sections when first node is <style>).
    // Also strip scripts/frames and onerror handlers.
    let contentBody = rawHtml.replace(/<script[\s\S]*?<\/script>/gi, '').replace(/<(iframe|object|embed)[\s\S]*?<\/\1>/gi, '').replace(/\son\w+="[^"]*"/gi, "").replace(/\son\w+='[^']*'/gi, '')
    let secIdx = 0
    contentBody = contentBody.replace(/<section\b([^>]*)>/gi, (_m, attrs: string) => {
      secIdx++
      if (/\bdata-page\s*=/.test(attrs)) return `<section${attrs}>`
      // ensure data-bp-slide preserved alongside new data-page
      return `<section data-page="${secIdx}"${attrs}>`
    })
    // Wrap in standalone html with minimal inline styles (rawHtml already has <style> + inline styles), guarantee doctype
    const hasHtml = /<html[\s>]/i.test(contentBody)
    const content = hasHtml ? (contentBody.includes('<!DOCTYPE') ? contentBody : `<!DOCTYPE html>\n${contentBody}`) : `<!DOCTYPE html>\n<html><head><meta charset="utf-8"></head><body>${contentBody}</body></html>`

    return { ok: true, content, warnings, droppedCount: 0, droppedSheets: [], imagesInlined, imagesSkipped }
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e)
    return { ok: false, content: '', warnings: [msg], droppedCount: 0, droppedSheets: [], imagesInlined: 0, imagesSkipped: 0, reason: msg }
  }
}
