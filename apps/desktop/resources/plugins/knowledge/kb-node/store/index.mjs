// kb-node/store/index.mjs — the pure-Node knowledge store (replaces Chroma).
//
// Owns everything under <dataRoot>/knowledge except the legacy chroma/models/
// runtime/ dirs, which it never reads or removes:
//   index.json                          KB list (legacy {version,kbs:[…]} shape)
//   kb/<kbId>/{meta.json,chunks.jsonl,vectors.bin,vectors.idx.json}
//   originals/<kbId>/<fileId>/<name>    retained uploads (D4 rebuild source)
//   state/migration.json                migration idempotency marker
//   embed_space                         written 'node-onnx-v1' once migration completes
//
// Frozen interface: docs/plans/kb-node-embedding.md §3.5 + kb-node/TODO-lanes.md L3.
// Score semantics: chromaCosineScore(cos) = 1 − cos — the SAME space the retired
// Python created (hnsw:space:'cosine', kb-service/main.py:388), so the pack's
// model-facing `score < 1.2` copy keeps its original meaning. (The contract was
// briefly frozen as 2 − 2·cos; the parent corrected it on 2026-10-03 — see
// kb-node/types.mjs.)
//
// ponytail: writes are synchronous + per-file append (chunks/vectors) or atomic
// tmp+rename (all JSON). Rewriting whole vector files on deleteChunks is O(n);
// fine at current KB sizes. Add a compaction index when a single KB exceeds a
// few hundred MB.

import {
  appendFileSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { join, basename } from 'node:path'
import { randomUUID } from 'node:crypto'
import { KB_ID_RE, KB_INDEX_VERSION, EMBED_SPACE, chromaCosineScore } from '../types.mjs'
import { KbError, KB_ERROR, kbError } from '../errors.mjs'

const SAFE_SEGMENT_RE = /^[A-Za-z0-9._-]{1,128}$/
const DTYPE_BYTES = { float32: 4, float16: 2, int8: 1 }
const DEFAULT_LIMIT = 5
const NAME_MAX = 120

/** Legacy marker value and reason text (spike §2), kept byte-compatible. */
const MIGRATE_REASON = (n) => `嵌入空间已更新，${n} 个文件缺少原始文件，无法自动重建，请重新导入`

const nowIso = () => new Date().toISOString()

function sanitizeName(raw) {
  return String(raw ?? '').replace(/\s+/g, ' ').trim().slice(0, NAME_MAX)
}

function requireSegment(id) {
  if (typeof id !== 'string' || !SAFE_SEGMENT_RE.test(id)) {
    throw kbError(KB_ERROR.KB_INVALID_ID)
  }
  return id
}

/** tmp+rename so a crash never leaves half a JSON document. */
function atomicWrite(file, data) {
  const tmp = `${file}.${process.pid}.tmp`
  writeFileSync(tmp, data)
  renameSync(tmp, file)
}
function atomicWriteJson(file, obj) {
  atomicWrite(file, JSON.stringify(obj, null, 2))
}

function readJson(file) {
  try {
    if (!existsSync(file)) return null
    return JSON.parse(readFileSync(file, 'utf-8'))
  } catch {
    return null
  }
}

/**
 * Open the knowledge store rooted at <dataRoot>/knowledge.
 * @param {{ dataRoot: string, onLog?: (m: string) => void }} opts
 * @returns {Promise<import('./index.mjs').Store>}
 */
export async function openStore({ dataRoot, onLog } = {}) {
  if (typeof dataRoot !== 'string' || !dataRoot) throw new Error('openStore: dataRoot is required')
  const log = typeof onLog === 'function' ? onLog : () => {}

  const knowledgeDir = join(dataRoot, 'knowledge')
  const indexFile = join(knowledgeDir, 'index.json')
  const embedSpaceFile = join(knowledgeDir, 'embed_space')
  const kbDir = join(knowledgeDir, 'kb')
  const originalsDir = join(knowledgeDir, 'originals')
  const stateDir = join(knowledgeDir, 'state')
  const migrationFile = join(stateDir, 'migration.json')

  const kbRoot = (kbId) => join(kbDir, requireSegment(kbId))
  const metaFile = (kbId) => join(kbRoot(kbId), 'meta.json')
  const chunksFile = (kbId) => join(kbRoot(kbId), 'chunks.jsonl')
  const vectorsFile = (kbId) => join(kbRoot(kbId), 'vectors.bin')
  const vectorsIdxFile = (kbId) => join(kbRoot(kbId), 'vectors.idx.json')
  const originalDir = (kbId, fileId) => join(originalsDir, requireSegment(kbId), requireSegment(fileId))

  let closed = false

  // ── index.json (legacy shape; per-KB flags are additive) ──────────────────
  function loadIndex() {
    const raw = readJson(indexFile)
    if (!raw || !Array.isArray(raw.kbs)) {
      if (existsSync(indexFile)) {
        try {
          renameSync(indexFile, `${indexFile}.bak`)
        } catch {
          /* best-effort */
        }
      }
      return { version: KB_INDEX_VERSION, kbs: [] }
    }
    return { version: KB_INDEX_VERSION, kbs: raw.kbs }
  }
  function saveIndex(idx) {
    mkdirSync(knowledgeDir, { recursive: true })
    atomicWriteJson(indexFile, { version: KB_INDEX_VERSION, kbs: idx.kbs })
  }

  // ── meta.json ─────────────────────────────────────────────────────────────
  function readMeta(kbId) {
    const m = readJson(metaFile(kbId))
    return m && typeof m === 'object' ? m : null
  }
  function writeMeta(kbId, meta) {
    mkdirSync(kbRoot(kbId), { recursive: true })
    atomicWriteJson(metaFile(kbId), meta)
  }

  // ── chunks + vectors ──────────────────────────────────────────────────────
  function readIdx(kbId) {
    const i = readJson(vectorsIdxFile(kbId))
    if (!i || typeof i !== 'object') return null
    return i
  }
  /** All rows for a KB (brute-force read). Returns null when nothing is stored. */
  function readRows(kbId) {
    const idx = readIdx(kbId)
    if (!idx || !Number.isInteger(idx.count) || idx.count <= 0) return null
    const dim = Number(idx.dim)
    const bytesPerRow = Number(idx.bytesPerRow) || (dim * (DTYPE_BYTES[idx.dtype] || 4))
    if (!Number.isFinite(dim) || dim <= 0 || !Number.isFinite(bytesPerRow) || bytesPerRow <= 0) return null
    let buf
    try {
      buf = readFileSync(vectorsFile(kbId))
    } catch {
      return null
    }
    const chunks = []
    try {
      const raw = readFileSync(chunksFile(kbId), 'utf-8')
      for (const line of raw.split('\n')) {
        if (!line) continue
        try {
          chunks.push(JSON.parse(line))
        } catch {
          /* skip a torn trailing line */
        }
      }
    } catch {
      return null
    }
    const count = Math.min(idx.count, chunks.length, Math.floor(buf.length / bytesPerRow))
    if (count <= 0) return null
    return { dim, count, bytesPerRow, buf, chunks }
  }

  function rowAt(rows, i) {
    const off = i * rows.bytesPerRow
    return new Float32Array(rows.buf.buffer, rows.buf.byteOffset + off, rows.dim)
  }

  // ── public: KB CRUD ───────────────────────────────────────────────────────
  function list() {
    return loadIndex().kbs
  }
  function get(id) {
    if (typeof id !== 'string') return undefined
    return loadIndex().kbs.find((k) => k.id === id)
  }
  function create(name) {
    const trimmed = sanitizeName(name)
    if (!trimmed) throw new Error('知识库名称不能为空')
    const idx = loadIndex()
    if (idx.kbs.some((kb) => kb.name === trimmed)) throw kbError(KB_ERROR.KB_DUPLICATE_NAME)
    const id = randomUUID()
    if (!KB_ID_RE.test(id)) throw kbError(KB_ERROR.KB_INVALID_ID)
    const kb = { id, name: trimmed, createdAt: nowIso(), files: [] }
    idx.kbs.push(kb)
    saveIndex(idx)
    return kb
  }
  function rename(id, name) {
    const trimmed = sanitizeName(name)
    if (!trimmed) throw new Error('知识库名称不能为空')
    const idx = loadIndex()
    const kb = idx.kbs.find((k) => k.id === id)
    if (!kb) return undefined
    if (idx.kbs.some((k) => k.id !== id && k.name === trimmed)) throw kbError(KB_ERROR.KB_DUPLICATE_NAME)
    kb.name = trimmed
    saveIndex(idx)
    return kb
  }
  function remove(id) {
    const idx = loadIndex()
    const before = idx.kbs.length
    idx.kbs = idx.kbs.filter((k) => k.id !== id)
    const found = idx.kbs.length !== before
    if (found) saveIndex(idx)
    // Clean derived dirs regardless (idempotent); the index is the source of truth.
    if (typeof id === 'string' && KB_ID_RE.test(id)) {
      rmSync(kbRoot(id), { recursive: true, force: true })
      rmSync(join(originalsDir, id), { recursive: true, force: true })
    }
    return found
  }

  // ── public: files ─────────────────────────────────────────────────────────
  function addFile(kbId, meta) {
    const idx = loadIndex()
    const kb = idx.kbs.find((k) => k.id === kbId)
    if (!kb) return undefined
    const file = { status: 'pending', pendingAt: nowIso(), ...meta }
    kb.files.push(file)
    saveIndex(idx)
    return file
  }
  function updateFile(kbId, fileId, patch) {
    const idx = loadIndex()
    const file = idx.kbs.find((k) => k.id === kbId)?.files.find((f) => f.id === fileId)
    if (!file) return undefined
    Object.assign(file, patch)
    saveIndex(idx)
    return file
  }
  function removeFile(kbId, fileId) {
    const idx = loadIndex()
    const kb = idx.kbs.find((k) => k.id === kbId)
    if (!kb) return undefined
    const i = kb.files.findIndex((f) => f.id === fileId)
    if (i < 0) return undefined
    const [removed] = kb.files.splice(i, 1)
    saveIndex(idx)
    return removed
  }
  function files(kbId) {
    return get(kbId)?.files ?? []
  }
  function isIngested(kbId) {
    const kb = get(kbId)
    if (!kb || kb.files.length === 0) return false
    return kb.files.some((f) => f.status === 'done')
  }
  function names(ids) {
    const idx = loadIndex()
    const out = []
    for (const id of Array.isArray(ids) ? ids : []) {
      const kb = idx.kbs.find((k) => k.id === id)
      if (kb) out.push({ id: kb.id, name: kb.name })
    }
    return out
  }

  // ── public: originals (D4 rebuild source) ─────────────────────────────────
  function saveOriginal(kbId, fileId, name, srcPath) {
    const dir = originalDir(kbId, fileId)
    mkdirSync(dir, { recursive: true })
    const safeName = basename(String(name || 'file')).replace(/[\\/]/g, '') || 'file'
    const dst = join(dir, safeName)
    copyFileSync(srcPath, dst)
    return dst
  }
  function originalPath(kbId, fileId) {
    if (typeof kbId !== 'string' || typeof fileId !== 'string') return null
    if (!KB_ID_RE.test(kbId) || !SAFE_SEGMENT_RE.test(fileId)) return null
    const dir = join(originalsDir, kbId, fileId)
    if (!existsSync(dir)) return null
    let entries
    try {
      entries = readdirSync(dir)
    } catch {
      return null
    }
    for (const name of entries) {
      const p = join(dir, name)
      try {
        if (statSync(p).isFile()) return p
      } catch {
        /* ignore */
      }
    }
    return null
  }
  function removeOriginals(kbId, fileId) {
    if (typeof kbId !== 'string' || typeof fileId !== 'string') return
    if (!KB_ID_RE.test(kbId) || !SAFE_SEGMENT_RE.test(fileId)) return
    rmSync(join(originalsDir, kbId, fileId), { recursive: true, force: true })
  }

  // ── public: chunks + vectors ──────────────────────────────────────────────
  function writeChunks({ kbId, fileId, source, texts, vectors, dim, model, dtype } = {}) {
    requireSegment(kbId)
    const cleanTexts = Array.isArray(texts) ? texts.map((t) => String(t)) : []
    const rows = Array.isArray(vectors) ? vectors : []
    if (cleanTexts.length !== rows.length) {
      throw kbError(KB_ERROR.KB_INGEST_FAILED, 'chunk/vector count mismatch')
    }
    if (cleanTexts.length === 0) return

    const f32 = rows.map((v) => (v instanceof Float32Array ? v : Float32Array.from(v)))
    const rowDim = Number.isInteger(dim) && dim > 0 ? dim : f32[0]?.length
    if (!Number.isFinite(rowDim) || rowDim <= 0) {
      throw kbError(KB_ERROR.KB_INGEST_FAILED, 'missing vector dimension')
    }
    for (const v of f32) {
      if (v.length !== rowDim) throw kbError(KB_ERROR.KB_INGEST_FAILED, 'vector dimension mismatch')
    }
    // float32 only — the frozen contract pins dtype "float32" (L3 TODO).
    const useDtype = 'float32'
    const bytesPerRow = rowDim * DTYPE_BYTES[useDtype]

    const prev = readIdx(kbId)
    if (prev && prev.count > 0 && Number(prev.dim) !== rowDim) {
      throw kbError(KB_ERROR.KB_INGEST_FAILED, `vector dim changed ${prev.dim} -> ${rowDim}`)
    }
    const fid = typeof fileId === 'string' && fileId ? fileId : String(source ?? 'file')
    const src = String(source ?? fid)

    mkdirSync(kbRoot(kbId), { recursive: true })
    const lines = cleanTexts.map((text, i) => JSON.stringify({ id: `${fid}:${i}`, source: src, chunk_i: i, text }))
    appendFileSync(chunksFile(kbId), lines.join('\n') + '\n')
    appendFileSync(vectorsFile(kbId), Buffer.concat(f32.map((v) => Buffer.from(v.buffer, v.byteOffset, v.byteLength))))

    const count = (prev?.count ?? 0) + cleanTexts.length
    atomicWriteJson(vectorsIdxFile(kbId), { dim: rowDim, dtype: useDtype, count, bytesPerRow })

    const meta = readMeta(kbId) || { schema: 1, embedSpace: EMBED_SPACE, files: {}, rebuilt: [] }
    meta.schema = meta.schema ?? 1
    meta.embedSpace = EMBED_SPACE
    meta.dim = rowDim
    meta.model = model ?? meta.model ?? null
    meta.dtype = useDtype
    meta.chunks = count
    meta.files = meta.files && typeof meta.files === 'object' ? meta.files : {}
    meta.files[src] = (meta.files[src] ?? 0) + cleanTexts.length
    meta.rebuilt = Array.isArray(meta.rebuilt) ? meta.rebuilt : []
    if (!meta.rebuilt.includes(fid)) meta.rebuilt.push(fid)
    writeMeta(kbId, meta)
  }

  function deleteChunks(kbId, source) {
    requireSegment(kbId)
    const rows = readRows(kbId)
    if (!rows) return 0
    const keep = []
    let removed = 0
    for (let i = 0; i < rows.count; i++) {
      if (rows.chunks[i]?.source === source) removed++
      else keep.push(i)
    }
    if (removed === 0) return 0
    // Rewrite both data files so chunk row i always maps to vector row i.
    const chunkText = keep.map((i) => JSON.stringify(rows.chunks[i])).join('\n')
    atomicWrite(chunksFile(kbId), chunkText ? `${chunkText}\n` : '')
    const vecBuffers = keep.map((i) => {
      const off = i * rows.bytesPerRow
      return rows.buf.subarray(off, off + rows.bytesPerRow)
    })
    atomicWrite(vectorsFile(kbId), Buffer.concat(vecBuffers))
    atomicWriteJson(vectorsIdxFile(kbId), {
      dim: rows.dim,
      dtype: 'float32',
      count: keep.length,
      bytesPerRow: rows.bytesPerRow,
    })
    const meta = readMeta(kbId)
    if (meta) {
      meta.chunks = keep.length
      if (meta.files && typeof meta.files === 'object') delete meta.files[source]
      writeMeta(kbId, meta)
    }
    return removed
  }

  function chunkCount(kbId) {
    return readMeta(kbId)?.chunks ?? 0
  }

  function meta(kbId) {
    const m = readMeta(kbId)
    if (!m) return null
    return {
      dim: m.dim ?? null,
      model: m.model ?? null,
      dtype: m.dtype ?? null,
      chunks: m.chunks ?? 0,
      files: m.files && typeof m.files === 'object' ? m.files : {},
    }
  }

  // ── public: search (brute-force cosine, 1 − cos) ──────────────────────────
  function cosine(a, b) {
    let dot = 0
    let na = 0
    let nb = 0
    for (let i = 0; i < a.length && i < b.length; i++) {
      dot += a[i] * b[i]
      na += a[i] * a[i]
      nb += b[i] * b[i]
    }
    const denom = Math.sqrt(na) * Math.sqrt(nb)
    return denom > 0 ? dot / denom : NaN
  }

  /**
   * Search the requested KBs. Missing ids are SKIPPED (logged), KBs flagged
   * needsReimport are excluded, empty KBs yield no hits. Throws
   * E_KB_INVALID_QUERY only when there is no query vector at all.
   */
  function search({ kbIds, queryVectors, limit } = {}) {
    const queries = Array.isArray(queryVectors) ? queryVectors : []
    if (queries.length === 0) throw kbError(KB_ERROR.KB_INVALID_QUERY)
    const lim = limit == null ? DEFAULT_LIMIT : Math.max(0, Math.floor(Number(limit) || 0))
    const ids = Array.isArray(kbIds) && kbIds.length ? kbIds : loadIndex().kbs.map((k) => k.id)
    const best = new Map()
    for (const id of ids) {
      if (typeof id !== 'string' || !KB_ID_RE.test(id)) {
        log(`[store] search: skipping invalid kb id ${String(id)}`)
        continue
      }
      const kb = get(id)
      if (!kb) {
        log(`[store] search: skipping missing kb ${id}`)
        continue
      }
      if (kb.needsReimport === true) continue
      const rows = readRows(id)
      if (!rows) continue
      for (const rawQ of queries) {
        const q = rawQ instanceof Float32Array ? rawQ : Float32Array.from(rawQ ?? [])
        if (q.length !== rows.dim) {
          log(`[store] search: kb ${id} dim ${rows.dim} != query dim ${q.length}; skipping kb`)
          break
        }
        for (let i = 0; i < rows.count; i++) {
          const cos = cosine(q, rowAt(rows, i))
          if (!Number.isFinite(cos)) continue
          const score = chromaCosineScore(cos)
          const c = rows.chunks[i]
          const key = `${id}\u0000${c.source}\u0000${c.chunk_i}`
          const prev = best.get(key)
          if (!prev || score < prev.score) {
            best.set(key, { source: String(c.source), tag: '', chunk: String(c.text), score })
          }
        }
      }
    }
    if (lim === 0) return []
    return [...best.values()].sort((a, b) => a.score - b.score).slice(0, lim)
  }

  // ── public: reimport flag ─────────────────────────────────────────────────
  function needsReimport() {
    return loadIndex().kbs.filter((k) => k.needsReimport === true)
  }
  function markNeedsReimport(kbId, reason) {
    const idx = loadIndex()
    const kb = idx.kbs.find((k) => k.id === kbId)
    if (!kb) return
    kb.needsReimport = true
    kb.needsReimportReason = String(reason ?? '')
    saveIndex(idx)
  }

  // ── public: migration (state machine from kb-migration-spike.md) ──────────
  function readMarker() {
    const m = readJson(migrationFile)
    return m && typeof m === 'object' ? m : null
  }
  function writeMarker(marker) {
    mkdirSync(stateDir, { recursive: true })
    marker.updatedAt = nowIso()
    atomicWriteJson(migrationFile, marker)
  }
  const TERMINAL = new Set(['rebuilt', 'needsReimport', 'empty'])
  const terminal = (status, extra) => ({ status, rebuiltFiles: [], missingFiles: [], ...extra, completedAt: nowIso() })

  function sameTarget(a, b) {
    if (!a || !b) return false
    for (const k of Object.keys(b)) {
      if (b[k] !== undefined && a[k] !== b[k]) return false
    }
    return true
  }
  function isDue(idx, marker, target) {
    if (!marker) return true
    if (marker.complete !== true) return true
    if (!sameTarget(marker.target, target)) return true
    for (const kb of idx.kbs) {
      if (!kb.files.some((f) => f.status === 'done')) continue
      const m = readMeta(kb.id)
      if (!m) return true
      if (target.dim && Number(m.dim) !== Number(target.dim)) return true
      if (target.model && m.model && m.model !== target.model) return true
    }
    return false
  }

  /**
   * Drive the Chroma→Node migration. The store cannot embed, so the caller
   * injects `rebuild(kb, { files })` where `files = [{ fileId, name, path }]`
   * are the originals that still exist. The hook re-parses + re-embeds and is
   * expected to call store.writeChunks (which records the per-file marker in
   * meta.rebuilt[]). Idempotent via state/migration.json; never touches chroma/.
   *
   * @param {{ rebuild?: (kb: object, ctx: { files: Array<{fileId:string,name:string,path:string}> }) => Promise<void>|void,
   *           target?: object }} [opts]
   * @returns {Promise<{rebuilt: object[], needsReimport: object[], pending: object[]}>}
   */
  async function migrate(opts = {}) {
    const rebuild = typeof opts.rebuild === 'function' ? opts.rebuild : null
    const target = opts.target && typeof opts.target === 'object' ? opts.target : { embedSpace: EMBED_SPACE }
    const result = { rebuilt: [], needsReimport: [], pending: [] }
    const idx = loadIndex()
    let marker = readMarker()
    if (!isDue(idx, marker, target)) {
      result.needsReimport = idx.kbs.filter((k) => k.needsReimport === true)
      return result
    }
    if (!marker) {
      marker = { version: 1, target, complete: false, startedAt: nowIso(), updatedAt: nowIso(), kbs: {} }
    } else {
      marker.target = target
    }
    marker.complete = false
    writeMarker(marker)

    for (const kb of idx.kbs) {
      const led = marker.kbs[kb.id]
      if (led && TERMINAL.has(led.status)) {
        if (kb.needsReimport === true) result.needsReimport.push(kb)
        continue
      }
      const done = kb.files.filter((f) => f.status === 'done')
      if (done.length === 0) {
        marker.kbs[kb.id] = terminal('empty')
        writeMarker(marker)
        continue
      }
      const withOrig = []
      const missing = []
      for (const f of done) {
        const p = originalPath(kb.id, f.id)
        if (p) withOrig.push({ fileId: f.id, name: f.name ?? basename(p), path: p })
        else missing.push(f.id)
      }
      const existing = readMeta(kb.id)
      const already = new Set(Array.isArray(existing?.rebuilt) ? existing.rebuilt : [])
      const todo = withOrig.filter((x) => !already.has(x.fileId))

      let rebuiltOk = false
      if (rebuild && todo.length > 0) {
        try {
          await rebuild(kb, { files: todo })
        } catch (err) {
          log(`[store] migrate: rebuild failed for ${kb.id}: ${err?.message ?? err}`)
        }
      }
      if (rebuild) rebuiltOk = !!readMeta(kb.id)

      if (missing.length === 0 && rebuiltOk) {
        marker.kbs[kb.id] = terminal('rebuilt', {
          rebuiltFiles: withOrig.map((x) => x.fileId),
          missingFiles: [],
        })
        result.rebuilt.push(kb)
      } else if (missing.length > 0) {
        const reason = MIGRATE_REASON(missing.length)
        if (!kb.needsReimport) {
          kb.needsReimport = true
          kb.needsReimportReason = reason
          saveIndex(idx)
        }
        marker.kbs[kb.id] = terminal('needsReimport', {
          rebuiltFiles: withOrig.map((x) => x.fileId),
          missingFiles: missing,
          reason,
        })
        result.needsReimport.push(kb)
      } else {
        // Rebuildable, but no hook (or the hook did not produce meta yet).
        result.pending.push(kb)
      }
      writeMarker(marker)
    }

    const allTerminal = idx.kbs.every((k) => marker.kbs[k.id] && TERMINAL.has(marker.kbs[k.id].status))
    if (allTerminal && result.pending.length === 0) {
      marker.complete = true
      writeMarker(marker)
      writeFileSync(embedSpaceFile, EMBED_SPACE, 'utf-8')
    } else {
      writeMarker(marker)
    }
    return result
  }

  // ── lifecycle ─────────────────────────────────────────────────────────────
  function flush() {
    // Every write is synchronous; nothing is buffered. Safe to call twice.
  }
  function close() {
    closed = true
    // No open handles are held. Safe to call twice.
  }

  // Ensure the base layout exists (the store owns these dirs).
  mkdirSync(knowledgeDir, { recursive: true })
  mkdirSync(kbDir, { recursive: true })
  mkdirSync(originalsDir, { recursive: true })
  mkdirSync(stateDir, { recursive: true })

  return {
    // KB CRUD
    list,
    get,
    create,
    rename,
    remove,
    // files
    addFile,
    updateFile,
    removeFile,
    files,
    isIngested,
    names,
    // originals
    saveOriginal,
    originalPath,
    removeOriginals,
    // chunks + vectors
    writeChunks,
    deleteChunks,
    chunkCount,
    meta,
    search,
    // reimport
    needsReimport,
    markNeedsReimport,
    // migration
    migrate,
    // lifecycle
    flush,
    close,
    // introspection (not part of the frozen surface; harmless extras)
    get dataRoot() {
      return dataRoot
    },
    get knowledgeDir() {
      return knowledgeDir
    },
    get isClosed() {
      return closed
    },
  }
}
