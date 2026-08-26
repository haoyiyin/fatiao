import { join } from 'path'
import { readFileSync, writeFileSync, existsSync, mkdirSync, renameSync, rmSync, readdirSync } from 'fs'
import { randomUUID } from 'crypto'
import { FatiaoErrorCode } from '@fatiao/shared'
import type { FatiaoErrorCodeType } from '@fatiao/shared'

export type KBFileStatus = 'pending' | 'done' | 'error'

export interface KBFile {
  id: string
  name: string
  ext: string
  size: number
  status: KBFileStatus
  error?: string
  chunks?: number
  ingestedAt?: string
  /** ISO timestamp set when the file enters 'pending'. Used to heal stale uploads. */
  pendingAt?: string
  /** Sidecar job id when the embed job is running asynchronously. */
  jobId?: string
}

export interface KB {
  id: string
  name: string
  createdAt: string
  files: KBFile[]
}

interface KBIndex {
  version: 1
  kbs: KB[]
}

const INDEX_VERSION = 1
const EMBED_SPACE = 'gguf-q8-bare-v1'

/** Wipe all knowledge-base data (agent/knowledge + chroma) on plugin uninstall.
 * Idempotent: missing dirs are a no-op. A sidecar/db close hook would go here
 * if kbStore owned one — it does not, so we only rm the on-disk data. */
export function clearKnowledgeData(dataRoot: string): void {
  rmSync(join(dataRoot, 'knowledge'), { recursive: true, force: true })
  rmSync(join(dataRoot, 'chroma'), { recursive: true, force: true })
}

let dataRoot: string | null = null

type KBError = Error & { fatiaoCode?: FatiaoErrorCodeType }

function kbErr(message: string, code: FatiaoErrorCodeType): KBError {
  return Object.assign(new Error(message), { fatiaoCode: code })
}

function ensureDataRoot(): string {
  if (!dataRoot) throw new Error('Knowledge base dataRoot not initialized')
  return dataRoot
}

function kbDir(): string {
  return join(ensureDataRoot(), 'knowledge')
}

function indexPath(): string {
  return join(kbDir(), 'index.json')
}

function load(): KBIndex {
  const fp = indexPath()
  try {
    if (!existsSync(fp)) return { version: INDEX_VERSION, kbs: [] }
    const raw = readFileSync(fp, 'utf-8')
    const json = JSON.parse(raw) as Partial<KBIndex>
    if (!Array.isArray(json?.kbs)) throw new Error('invalid index')
    return { version: INDEX_VERSION, kbs: json.kbs }
  } catch {
    // Corrupt index — quarantine and start fresh
    try {
      if (existsSync(fp)) renameSync(fp, `${fp}.bak`)
    } catch {
      // best-effort
    }
    return { version: INDEX_VERSION, kbs: [] }
  }
}

function save(idx: KBIndex): void {
  const dir = kbDir()
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
  const fp = indexPath()
  const tmp = `${fp}.tmp`
  writeFileSync(tmp, JSON.stringify(idx, null, 2), 'utf-8')
  renameSync(tmp, fp)
}

function migrateEmbedSpace(): void {
  const markerPath = join(kbDir(), 'embed_space')
  const chromaPath = join(ensureDataRoot(), 'chroma')

  let markerValue = ''
  try {
    if (existsSync(markerPath)) markerValue = readFileSync(markerPath, 'utf-8').trim()
  } catch {
    // Unreadable marker counts as old — migrate.
  }
  if (markerValue === EMBED_SPACE) return

  try {
    rmSync(chromaPath, { recursive: true, force: true })
  } catch (err) {
    console.warn('[kbStore] embed-space migration: failed to wipe chroma dir', err)
  }

  let chromaStillNonEmpty = false
  try {
    chromaStillNonEmpty = existsSync(chromaPath) && readdirSync(chromaPath).length > 0
  } catch {
    chromaStillNonEmpty = existsSync(chromaPath)
  }
  if (chromaStillNonEmpty) {
    console.warn('[kbStore] embed-space migration: chroma dir still non-empty; skipping')
    return
  }

  writeFileSync(markerPath, EMBED_SPACE, 'utf-8')

  const idx = load()
  let dirty = false
  for (const kb of idx.kbs) {
    for (const f of kb.files) {
      if (f.status !== 'done') continue
      f.status = 'error'
      f.error = '嵌入空间已更新，请重新上传'
      delete f.chunks
      delete f.ingestedAt
      dirty = true
    }
  }
  if (dirty) save(idx)
}

export function init(dataRootPath: string): void {
  dataRoot = dataRootPath
  const dir = kbDir()
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
  migrateEmbedSpace()
  load()
}

const STALE_PENDING_MS = 30 * 60 * 1000

export function list(): KB[] {
  const idx = load()
  const now = Date.now()
  let dirty = false
  for (const kb of idx.kbs) {
    for (const f of kb.files) {
      if (f.status !== 'pending' || !f.pendingAt) continue
      const t = Date.parse(f.pendingAt)
      if (!Number.isFinite(t) || now - t < STALE_PENDING_MS) continue
      f.status = 'error'
      f.error = f.error || '上传超时'
      dirty = true
    }
  }
  if (dirty) save(idx)
  return idx.kbs
}

export function create(name: string): KB {
  const trimmed = name.trim()
  if (!trimmed) throw new Error('知识库名称不能为空')
  const idx = load()
  if (idx.kbs.some((kb) => kb.name === trimmed)) {
    throw kbErr('知识库名称已存在', FatiaoErrorCode.KB_DUPLICATE_NAME)
  }
  const kb: KB = {
    id: randomUUID(),
    name: trimmed,
    createdAt: new Date().toISOString(),
    files: [],
  }
  idx.kbs.push(kb)
  save(idx)
  return kb
}

export function rename(id: string, name: string): KB {
  const trimmed = name.trim()
  if (!trimmed) throw new Error('知识库名称不能为空')
  const idx = load()
  const kb = idx.kbs.find((k) => k.id === id)
  if (!kb) throw kbErr('知识库不存在', FatiaoErrorCode.KB_NOT_FOUND)
  if (idx.kbs.some((k) => k.id !== id && k.name === trimmed)) {
    throw kbErr('知识库名称已存在', FatiaoErrorCode.KB_DUPLICATE_NAME)
  }
  kb.name = trimmed
  save(idx)
  return kb
}

export function remove(id: string): boolean {
  const idx = load()
  const before = idx.kbs.length
  idx.kbs = idx.kbs.filter((kb) => kb.id !== id)
  if (idx.kbs.length === before) return false
  save(idx)
  return true
}

export function removeFile(kbId: string, fileId: string): boolean {
  const idx = load()
  const kb = idx.kbs.find((k) => k.id === kbId)
  if (!kb) return false
  const before = kb.files.length
  kb.files = kb.files.filter((f) => f.id !== fileId)
  if (kb.files.length === before) return false
  save(idx)
  return true
}

export function isIngested(kbId: string): boolean {
  const kb = load().kbs.find((k) => k.id === kbId)
  if (!kb || kb.files.length === 0) return false
  // A KB is callable once at least one file is indexed; pending siblings do
  // not gate — their results land later via the background poller.
  return kb.files.some((f) => f.status === 'done')
}

export function addFile(
  kbId: string,
  meta: { id: string; name: string; ext: string; size: number },
): KBFile | null {
  const idx = load()
  const kb = idx.kbs.find((k) => k.id === kbId)
  if (!kb) return null
  const file: KBFile = { status: 'pending', pendingAt: new Date().toISOString(), ...meta }
  kb.files.push(file)
  save(idx)
  return file
}

export function updateFile(
  kbId: string,
  fileId: string,
  patch: Partial<KBFile>,
): KBFile | null {
  const idx = load()
  const file = idx.kbs.find((k) => k.id === kbId)?.files.find((f) => f.id === fileId)
  if (!file) return null
  Object.assign(file, patch)
  save(idx)
  return file
}

export function getNames(ids: string[]): Record<string, string> {
  const idx = load()
  const out: Record<string, string> = {}
  for (const id of ids) {
    const kb = idx.kbs.find((k) => k.id === id)
    if (kb) out[id] = kb.name
  }
  return out
}
