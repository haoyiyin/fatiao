import { createHash } from 'crypto'
import { join, extname, sep } from 'path'
import { mkdirSync, existsSync, readFileSync, statSync, rmSync } from 'fs'
import { assertSafeArtifactId, bytesDirForSession, bytesDirOfArtifact } from './store'

import { writeFileAtomicSync } from './writeAtomic'

// ponytail: whitelist only renderable image types; upgrade when Office embeds video/audio or new formats need sidecars.
const ALLOWED_EXTS = new Set(['png', 'jpg', 'jpeg', 'gif', 'bmp', 'webp', 'svg', 'emf', 'wmf', 'tiff'])

export type MediaEntry = { ref: string; ext: string; bytes: Buffer }

const REF_RE = /^[0-9a-f]{40}\.[A-Za-z0-9]+$/

// ── Bounded zip decompression ──
// A tiny crafted OOXML archive can declare gigabytes of compressed XML/media and
// `entry.async(...)` would materialise all of it in the main process. Every zip
// entry read goes through the bounded stream helper below: per-entry cap, cumulative
// cap per archive pass, and an entry-count ceiling.
export const ZIP_ENTRY_MAX_BYTES = 32 * 1024 * 1024
export const ZIP_TOTAL_MAX_BYTES = 128 * 1024 * 1024
export const ZIP_MAX_ENTRIES = 256

export interface ZipReadBudget {
  entries: number
  totalBytes: number
  maxEntries: number
  maxEntryBytes: number
  maxTotalBytes: number
}

export function createZipReadBudget(
  limits: Partial<Pick<ZipReadBudget, 'maxEntries' | 'maxEntryBytes' | 'maxTotalBytes'>> = {},
): ZipReadBudget {
  return {
    entries: 0,
    totalBytes: 0,
    maxEntries: limits.maxEntries ?? ZIP_MAX_ENTRIES,
    maxEntryBytes: limits.maxEntryBytes ?? ZIP_ENTRY_MAX_BYTES,
    maxTotalBytes: limits.maxTotalBytes ?? ZIP_TOTAL_MAX_BYTES,
  }
}

type ZipEntryLike = {
  dir?: boolean
  nodeStream?: (type?: 'nodebuffer') => NodeJS.ReadableStream
  async?: (type: 'nodebuffer' | 'string') => Promise<unknown>
  _data?: { uncompressedSize?: unknown }
}

export async function readZipEntryBounded(
  entry: unknown,
  budget: ZipReadBudget = createZipReadBudget(),
  encoding: 'nodebuffer' | 'string' = 'nodebuffer',
): Promise<Buffer | string> {
  const e = entry as ZipEntryLike | null | undefined
  if (!e || e.dir) return encoding === 'string' ? '' : Buffer.alloc(0)
  if (budget.entries + 1 > budget.maxEntries) {
    throw new Error(`ZIP entry count limit exceeded (${budget.maxEntries})`)
  }
  budget.entries += 1
  const declared = e._data?.uncompressedSize
  if (typeof declared === 'number' && Number.isFinite(declared) && declared > budget.maxEntryBytes) {
    throw new Error(`ZIP entry exceeds ${budget.maxEntryBytes} bytes`)
  }

  const finishBytes = (buf: Buffer): Buffer | string => {
    if (buf.length > budget.maxEntryBytes) {
      throw new Error(`ZIP entry exceeds ${budget.maxEntryBytes} bytes`)
    }
    if (budget.totalBytes + buf.length > budget.maxTotalBytes) {
      throw new Error(`ZIP total uncompressed size exceeds ${budget.maxTotalBytes} bytes`)
    }
    budget.totalBytes += buf.length
    return encoding === 'string' ? buf.toString('utf8') : buf
  }

  if (typeof e.nodeStream !== 'function') {
    // Compatibility fallback for non-stream JSZip-like objects (still cap-checked).
    const raw = e.async ? await e.async(encoding) : encoding === 'string' ? '' : Buffer.alloc(0)
    if (encoding === 'string') {
      const s = typeof raw === 'string' ? raw : Buffer.isBuffer(raw) ? raw.toString('utf8') : String(raw ?? '')
      return finishBytes(Buffer.from(s, 'utf8'))
    }
    const buf = Buffer.isBuffer(raw) ? raw : Buffer.from((raw as Uint8Array | undefined) ?? [])
    return finishBytes(buf)
  }

  const stream = e.nodeStream('nodebuffer') as unknown as {
    on: (event: string, listener: (...args: unknown[]) => void) => unknown
    removeListener?: (event: string, listener: (...args: unknown[]) => void) => unknown
    pause?: () => void
    destroy?: () => void
  }
  return await new Promise<Buffer | string>((resolve, reject) => {
    const chunks: Buffer[] = []
    let size = 0
    let settled = false
    const cleanup = (): void => {
      stream.removeListener?.('data', onData)
      stream.removeListener?.('end', onEnd)
      stream.removeListener?.('error', onError)
    }
    const fail = (err: Error): void => {
      if (settled) return
      settled = true
      chunks.length = 0
      cleanup()
      try { stream.pause?.() } catch { /* best-effort */ }
      try { stream.destroy?.() } catch { /* best-effort */ }
      reject(err)
    }
    const onData = (chunk: unknown): void => {
      if (settled) return
      const b = Buffer.isBuffer(chunk)
        ? chunk
        : typeof chunk === 'string'
          ? Buffer.from(chunk, 'utf8')
          : Buffer.from(chunk as Uint8Array)
      size += b.length
      if (size > budget.maxEntryBytes) {
        fail(new Error(`ZIP entry exceeds ${budget.maxEntryBytes} bytes`))
        return
      }
      if (budget.totalBytes + size > budget.maxTotalBytes) {
        fail(new Error(`ZIP total uncompressed size exceeds ${budget.maxTotalBytes} bytes`))
        return
      }
      chunks.push(b)
    }
    const onEnd = (): void => {
      if (settled) return
      settled = true
      cleanup()
      const buf = Buffer.concat(chunks, size)
      chunks.length = 0
      budget.totalBytes += size
      resolve(encoding === 'string' ? buf.toString('utf8') : buf)
    }
    const onError = (err: unknown): void => {
      fail(err instanceof Error ? err : new Error(String(err)))
    }
    stream.on('data', onData)
    stream.on('end', onEnd)
    stream.on('error', onError)
  })
}

export function readZipEntryBuffer(entry: unknown, budget?: ZipReadBudget): Promise<Buffer> {
  return readZipEntryBounded(entry, budget, 'nodebuffer') as Promise<Buffer>
}

export function readZipEntryString(entry: unknown, budget?: ZipReadBudget): Promise<string> {
  return readZipEntryBounded(entry, budget, 'string') as Promise<string>
}

export function refForBytes(bytes: Buffer, zipPath: string): string | null {
  const rawExt = extname(zipPath).slice(1).toLowerCase()
  if (!ALLOWED_EXTS.has(rawExt)) return null
  const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes as unknown as Uint8Array)
  const sha1 = createHash('sha1').update(buf).digest('hex')
  return `${sha1}.${rawExt}`
}

/**
 * Absolute media-sidecar dir for one artifact: `<session storage dir>/.artifacts/<id>.media`.
 * `sessionId` omitted ⇒ the owner comes from the index row / the doc; an artifact nothing knows
 * about yet still gets a deterministic per-id dir, so a read and a write always agree.
 */
export function mediaDirFor(artifactId: string, sessionId?: string): string {
  const safe = assertSafeArtifactId(artifactId)
  const dir = sessionId
    ? bytesDirForSession(sessionId)
    : (bytesDirOfArtifact(safe) ?? bytesDirForSession(`artifact:${safe}`))
  return join(dir, `${safe}.media`)
}

function validateRef(ref: string): void {
  if (!REF_RE.test(ref)) throw new Error('Invalid media ref')
}

/** 只有“存在且 size>0”才算已写过：崩溃留下的 0 字节半成品必须重写，不能被永久跳过。 */
function existsNonEmpty(fp: string): boolean {
  try {
    return statSync(fp).size > 0
  } catch {
    return false
  }
}

export async function extractPptxMedia(
  zip: import('jszip'),
  budget: ZipReadBudget = createZipReadBudget(),
): Promise<MediaEntry[]> {
  const out = new Map<string, MediaEntry>()
  const prefix = 'ppt/media/'
  const candidates: string[] = []
  if (typeof (zip as unknown as { forEach?: unknown }).forEach === 'function') {
    ;(zip as unknown as { forEach: (cb: (p: string) => void) => void }).forEach((p) => {
      if (p.startsWith(prefix)) candidates.push(p)
    })
  } else {
    const files: Record<string, unknown> = (zip as unknown as { files: Record<string, unknown> }).files ?? {}
    for (const n of Object.keys(files)) if (n.startsWith(prefix)) candidates.push(n)
  }
  for (const name of candidates) {
    const entry = (zip as unknown as { file: (n: string) => { dir: boolean; async: (t: string) => Promise<Buffer> } | null }).file(name)
    if (!entry || entry.dir) continue
    const rawExt = extname(name).slice(1).toLowerCase()
    const ext = rawExt || 'bin'
    // ponytail: extension whitelist — only png/jpg/jpeg/gif/bmp/webp/svg/emf/wmf/tiff are renderable; others are fonts/thumbnails.
    // ceiling: skips non-image blobs; upgrade when Office embeds video/audio that need sidecars.
    if (!ALLOWED_EXTS.has(ext)) continue
    const bytes = await readZipEntryBuffer(entry, budget)
    const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes as unknown as Uint8Array)
    const sha1 = createHash('sha1').update(buf).digest('hex')
    const ref = `${sha1}.${ext}`
    if (!out.has(ref)) out.set(ref, { ref, ext, bytes: buf })
  }
  return [...out.values()]
}

export async function writeMediaFiles(
  artifactId: string,
  entries: MediaEntry[],
  sessionId: string,
): Promise<number> {
  const dir = mediaDirFor(artifactId, sessionId)
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
  const seen = new Set<string>()
  let written = 0
  for (const e of entries) {
    validateRef(e.ref)
    const ext = e.ext.toLowerCase().replace(/^\./, '')
    // ponytail: extension whitelist — only png/jpg/jpeg/gif/bmp/webp/svg/emf/wmf/tiff are renderable images.
    // ceiling: skips fonts/thumbnails/other blobs; upgrade when new Office media types need sidecar storage.
    if (!ALLOWED_EXTS.has(ext)) continue
    const refExt = e.ref.split('.').pop()!.toLowerCase()
    if (refExt !== ext) continue
    if (seen.has(e.ref)) continue
    seen.add(e.ref)
    const fp = join(dir, e.ref)
    if (!fp.startsWith(dir + sep) && fp !== dir) throw new Error('Invalid media ref')
    if (existsNonEmpty(fp)) continue
    writeFileAtomicSync(fp, e.bytes)
    written++
  }
  return written
}

export async function readMediaFile(
  artifactId: string,
  ref: string,
  sessionId?: string,
): Promise<Buffer | null> {
  validateRef(ref)
  const dir = mediaDirFor(artifactId, sessionId)
  const fp = join(dir, ref)
  if (!fp.startsWith(dir + sep)) throw new Error('Invalid media ref')
  if (!existsSync(fp)) return null
  const st = statSync(fp)
  if (st.size > 64 * 1024 * 1024) throw new Error('Media file too large')
  return readFileSync(fp)
}

export async function removeMediaDir(artifactId: string, sessionId?: string): Promise<void> {
  const dir = mediaDirFor(artifactId, sessionId)
  try {
    rmSync(dir, { recursive: true, force: true })
  } catch {
    // swallow — dir may not exist
  }
}
