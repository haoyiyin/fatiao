import { join, resolve, basename, normalize, isAbsolute, sep } from 'path'
import { readFileSync, writeFileSync, existsSync, mkdirSync, unlinkSync, renameSync } from 'fs'
import {
  ArtifactDocument,
  ArtifactMeta,
  type ArtifactDocumentType,
  type ArtifactMetaType,
} from './schema'

// ── ID helpers ──

let counter = 0
function genId(prefix: string): string {
  counter++
  const rnd = Math.floor(Math.random() * 0x100000000).toString(16).padStart(8, '0')
  return `${prefix}${Date.now().toString(36)}_${rnd}_${counter}`
}

export function genArtifactId(): string {
  return genId('art_')
}

// ── Index ──

const INDEX_VERSION = 1

interface ArtifactIndex {
  version: number
  items: ArtifactMetaType[]
}

// ── Internal state ──

let dataRoot: string | null = null

export function setArtifactDataRoot(root: string): void {
  dataRoot = root
}

function ensureDataRoot(): string {
  if (!dataRoot) throw new Error('Artifact dataRoot not initialized')
  return dataRoot
}

function artifactsDir(): string {
  return join(ensureDataRoot(), 'artifacts')
}

/** Resolve a user/agent-supplied path under dataRoot; reject escapes (image artifact paths). */
export function resolveArtifactPath(userPath: string): string {
  const root = ensureDataRoot()
  const abs = isAbsolute(userPath) ? userPath : join(root, userPath)
  const norm = normalize(abs)
  const rootNorm = normalize(root) + sep
  if (!norm.toLowerCase().startsWith(rootNorm.toLowerCase())) {
    throw new Error('Path escapes data root')
  }
  return norm
}

/** Unlink a file if it exists; swallow ENOENT. */
function tryUnlinkSync(fp: string): void {
  try {
    if (existsSync(fp)) unlinkSync(fp)
  } catch {
    // swallow — file may not exist or may already be gone
  }
}

/** Unlink a PDF artifact's data + hash cache files together. */
function tryUnlinkPdfFiles(id: string): void {
  const pdf = pdfPath(id)
  tryUnlinkSync(pdf)
  tryUnlinkSync(`${pdf}.mdhash`)
}

/** Absolute filesystem path for a PDF artifact file. */
export function pdfPath(id: string): string {
  const safe = assertSafeArtifactId(id)
  return join(artifactsDir(), `${safe}.pdf`)
}

/** Reject path traversal / separators in artifact ids. */
export function assertSafeArtifactId(id: unknown): string {
  if (typeof id !== 'string' || !id || id.length > 128) {
    throw new Error('Invalid artifact id')
  }
  if (id !== basename(id) || id === '.' || id === '..') {
    throw new Error('Invalid artifact id')
  }
  if (/[\\/]/.test(id) || id.includes('..')) {
    throw new Error('Invalid artifact id')
  }
  if (!/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(id)) {
    throw new Error('Invalid artifact id')
  }
  return id
}

function docPath(id: string): string {
  const safe = assertSafeArtifactId(id)
  const dir = resolve(artifactsDir())
  const fp = resolve(dir, `${safe}.json`)
  const expected = join(dir, `${safe}.json`)
  if (resolve(fp) !== resolve(expected)) {
    throw new Error('Invalid artifact id path')
  }
  return fp
}

function indexPath(): string {
  return join(artifactsDir(), 'index.json')
}

// ── Index helpers ──

function loadIndex(): ArtifactIndex {
  const fp = indexPath()
  try {
    if (!existsSync(fp)) return { version: INDEX_VERSION, items: [] }
    const raw = readFileSync(fp, 'utf-8')
    const json = JSON.parse(raw)
    return { version: json.version ?? INDEX_VERSION, items: Array.isArray(json.items) ? json.items : [] }
  } catch {
    return { version: INDEX_VERSION, items: [] }
  }
}

function saveIndex(idx: ArtifactIndex): void {
  const dir = artifactsDir()
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
  writeFileSync(indexPath(), JSON.stringify(idx, null, 2), 'utf-8')
}

function upsertIndexEntry(meta: ArtifactMetaType): void {
  const idx = loadIndex()
  const pos = idx.items.findIndex((it) => it.id === meta.id)
  if (pos >= 0) {
    idx.items[pos] = meta
  } else {
    idx.items.push(meta)
  }
  saveIndex(idx)
}

function removeIndexEntry(id: string): void {
  const idx = loadIndex()
  idx.items = idx.items.filter((it) => it.id !== id)
  saveIndex(idx)
}

// ── Document I/O ──

function loadDoc(id: string): ArtifactDocumentType | null {
  const fp = docPath(id)
  try {
    if (!existsSync(fp)) return null
    const raw = readFileSync(fp, 'utf-8')
    return ArtifactDocument.parse(JSON.parse(raw))
  } catch {
    // Quarantine corrupt file
    try {
      const ts = Date.now()
      const dst = `${fp}.corrupt.${ts}`
      renameSync(fp, dst)
      console.warn(`[artifact store] quarantined corrupt artifact: ${id} → ${basename(dst)}`)
    } catch {
      // best-effort
    }
    return null
  }
}

function saveDoc(doc: ArtifactDocumentType): void {
  const dir = artifactsDir()
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
  const fp = docPath(doc.id)
  const tmp = `${fp}.tmp`
  // tmp-then-rename for crash safety
  writeFileSync(tmp, JSON.stringify(doc, null, 2), 'utf-8')
  renameSync(tmp, fp)
}

// ── Public API ──

export function listArtifactMeta(opts?: { sessionId?: string }): ArtifactMetaType[] {
  const idx = loadIndex()
  let items = idx.items
  if (opts?.sessionId) {
    items = items.filter((it) => it.sessionId === opts.sessionId)
  }
  return items.sort((a, b) => b.updatedAt - a.updatedAt)
}

export function getArtifactBySession(sessionId: string): ArtifactMetaType[] {
  return listArtifactMeta({ sessionId })
}

export function loadArtifact(id: string): Promise<ArtifactDocumentType | null> {
  return Promise.resolve(loadDoc(id))
}

export function saveArtifact(doc: ArtifactDocumentType): Promise<ArtifactMetaType> {
  saveDoc(doc)
  const sizeHint = JSON.stringify(doc.content).length
  const meta: ArtifactMetaType = ArtifactMeta.parse({
    id: doc.id,
    sessionId: doc.sessionId,
    format: doc.format,
    title: doc.title,
    status: doc.status,
    updatedAt: doc.updatedAt,
    sizeHint,
  })
  upsertIndexEntry(meta)
  return Promise.resolve(meta)
}

export function deleteArtifact(id: string): Promise<boolean> {
  const fp = docPath(id)
  try {
    if (existsSync(fp)) unlinkSync(fp)
    tryUnlinkPdfFiles(id)
    removeIndexEntry(id)
    return Promise.resolve(true)
  } catch {
    return Promise.resolve(false)
  }
}

export function deleteArtifactsBySession(sessionId: string): Promise<number> {
  const meta = getArtifactBySession(sessionId)
  let count = 0
  for (const m of meta) {
    try {
      const fp = docPath(m.id)
      if (existsSync(fp)) unlinkSync(fp)
      tryUnlinkPdfFiles(m.id)
      removeIndexEntry(m.id)
      count++
    } catch {
      // continue
    }
  }
  return Promise.resolve(count)
}
