// kb-node/service/knowledge.mjs — high-level knowledge facade over store + embed + parse + ingest.
//
// This is what backend.js (and the acceptance probe) consumes: one object that
// owns the store, the (lazily loaded) embedder and the ingest queue, and exposes
// the CRUD / search / status surface the pack needs.
//
// It imports the lane modules directly (embed / parse / store) — those are the
// frozen paths from kb-node/TODO-lanes.md. Loading this module therefore requires
// all three lanes to exist; it is only ever pulled in by `createKnowledge()`.

import { existsSync, realpathSync, statSync } from 'node:fs'
import { createRequire } from 'node:module'
import { randomUUID } from 'node:crypto'
import { basename, dirname, extname, join, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { asKbError, KbError, KB_ERROR } from '../errors.mjs'
import { EMBED_SPACE } from '../types.mjs'
import { runEmbedderSelftest } from '../embed/selftest.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
/** service/ → kb-node/ → <pack> */
const DEFAULT_PACK_DIR = dirname(dirname(HERE))
const require = createRequire(import.meta.url)

// The acceptance probe copies the pack WITHOUT vendor/ and symlinks vendor back.
// Node realpaths symlinked requires, so vendor.cjs's own hook (which compares
// against the symlink path) misses onnxruntime-node's internal
// `require('onnxruntime-common')`. Add a realpath-aware hook for the vendored
// specifiers before any lane module loads. Idempotent per resolved vendor dir.
const _vendorShimmed = new Set()
function installVendorShim(packDir) {
  let vendorReal
  try {
    vendorReal = realpathSync(join(packDir, 'vendor'))
  } catch {
    return
  }
  if (_vendorShimmed.has(vendorReal)) return
  _vendorShimmed.add(vendorReal)
  const map = {
    'onnxruntime-common': join(vendorReal, 'onnxruntime-common'),
    'onnxruntime-node': join(vendorReal, 'onnxruntime-node'),
    tokenizers: join(vendorReal, 'tokenizers'),
  }
  const Module = require('node:module')
  const orig = Module._resolveFilename
  Module._resolveFilename = function (request, parent, ...rest) {
    if (Object.prototype.hasOwnProperty.call(map, request)) {
      const from = parent && typeof parent.filename === 'string' ? parent.filename : ''
      if (from.startsWith(vendorReal + sep)) request = map[request]
    }
    return orig.call(this, request, parent, ...rest)
  }
}

/**
 * Pick the vendored model directory. EmbeddingGemma int8 is the only shipped model — the Qwen3
 * option was dropped (never validated on a real machine, and it doubled the payload). The second
 * entry only keeps an old data root working, where an earlier staging had left qwen3 behind.
 */
function pickModelDir(packDir) {
  const vendor = join(packDir, 'vendor')
  for (const dir of ['embeddinggemma-300m', 'qwen3-embedding-0.6b']) {
    const abs = join(vendor, dir)
    if (existsSync(abs)) return abs
  }
  return join(vendor, 'embeddinggemma-300m')
}

function resolveMode(config) {
  if (config && config.mode === 'cloud') return 'cloud'
  if (process.env['FATIAO_KB_EMBED_MODE'] === 'cloud') return 'cloud'
  return 'local'
}

function cloudOptions(config, log) {
  return {
    baseUrl: config?.baseUrl || process.env['FATIAO_KB_EMBED_BASE_URL'],
    apiKey: config?.apiKey || process.env['FATIAO_KB_EMBED_API_KEY'],
    model: config?.model || process.env['FATIAO_KB_EMBED_MODEL'],
    onLog: log,
  }
}

function fileView(file) {
  const view = { id: file.id, name: file.name, status: file.status }
  if (typeof file.ext === 'string') view.ext = file.ext
  if (typeof file.size === 'number') view.size = file.size
  if (typeof file.chunks === 'number') view.chunks = file.chunks
  if (file.error) view.error = file.error
  if (file.errorCode) view.errorCode = file.errorCode
  return view
}

function safeSize(absPath) {
  try {
    return statSync(absPath).size
  } catch {
    return 0
  }
}

/**
 * Open the knowledge runtime for a data root.
 *
 * @param {{
 *   packDir?: string,
 *   dataRoot: string,
 *   config?: { mode?: string, baseUrl?: string, apiKey?: string, model?: string, concurrency?: number|null },
 *   onProgress?: (e: import('../types.mjs').KbProgress) => void,
 *   onLog?: (m: string) => void,
 *   embedderFactory?: () => (import('../types.mjs').Embedder | Promise<import('../types.mjs').Embedder>),
 * }} opts
 */
export async function createKnowledge({ packDir = DEFAULT_PACK_DIR, dataRoot, config = {}, onProgress, onLog, embedderFactory } = {}) {
  if (!dataRoot) throw new KbError(KB_ERROR.KB_INGEST_FAILED, 'createKnowledge: dataRoot is required')
  const log = typeof onLog === 'function' ? onLog : () => {}
  const mode = resolveMode(config)
  const modelDir = pickModelDir(packDir)
  const profileId = basename(modelDir)

  // Install the vendored-runtime resolution hook BEFORE any lane module loads.
  installVendorShim(packDir)
  const [{ openStore }, { createEmbedder }, { createCloudEmbedder }, { parseFile }, { createIngestService }] = await Promise.all([
    import('../store/index.mjs'),
    import('../embed/index.mjs'),
    import('../embed/cloud.mjs'),
    import('../parse/index.mjs'),
    import('./index.mjs'),
  ])

  const store = await openStore({ dataRoot, onLog: log })

  // ── lazy embedder (the ONNX graph is a few hundred MB; load on first use) ──
  let state = 'idle'
  let loadError = null
  let embedder = null
  let pending = null

  async function ensureEmbedder() {
    if (embedder) return embedder
    if (pending) return pending
    state = 'initializing'
    pending = (async () => {
      try {
        // Test seam: a caller-supplied factory stands in for BOTH the local and
        // cloud embedders (used by service.selfcheck). Production (backend.js via
        // the worker) never passes it, so the create* path below is unchanged.
        const created = embedderFactory
          ? await embedderFactory()
          : mode === 'cloud'
            ? await createCloudEmbedder(cloudOptions(config, log))
            : await createEmbedder({
                modelDir,
                concurrency: Number.isInteger(config?.concurrency) ? config.concurrency : undefined,
                onLog: log,
              })
        // Construction is not readiness: run ONE real inference before declaring
        // the embedder usable. On the macOS Electron BFCArena crash class the
        // session creates fine and dies on the first Run — caught here as a
        // KbError(E_KB_EMBED_SELFTEST) so status()/ensureReady() expose it.
        const selftest = await runEmbedderSelftest(created)
        if (!selftest.ok) {
          // The session constructed but cannot run: release it before surfacing the
          // failure so the D6 self-heal retry does not stack a leaked session (the
          // lazyEmbedder proxy never saw this `created`, so its dispose cannot).
          try {
            await created?.dispose?.()
          } catch {
            /* best effort */
          }
          throw new KbError(KB_ERROR.KB_EMBED_SELFTEST, selftest.error?.message, { cause: selftest.error })
        }
        embedder = created
        state = 'ready'
        loadError = null
        return created
      } catch (err) {
        const e = asKbError(err, KB_ERROR.KB_EMBED_NOT_READY)
        state = 'failed'
        loadError = e
        throw e
      } finally {
        pending = null
      }
    })()
    return pending
  }

  // The service is handed this proxy so it can be built before the model loads.
  const lazyEmbedder = {
    get dim() {
      return embedder ? embedder.dim : 0
    },
    get profile() {
      return embedder ? embedder.profile : { id: profileId, dtype: 'unknown', dim: 0 }
    },
    embedQuery: (texts) => ensureEmbedder().then((e) => e.embedQuery(texts)),
    embedDocs: (texts) => ensureEmbedder().then((e) => e.embedDocs(texts)),
    stats: () =>
      embedder
        ? embedder.stats()
        : { runtime: 'node', model: profileId, dtype: 'unknown', batchLimit: 0, batches: 0, maxBatch: 0, encodes: 0, loadMs: 0 },
    dispose: async () => {
      const e = embedder
      embedder = null
      if (e) {
        try {
          await e.dispose()
        } catch {
          /* best effort */
        }
      }
    },
  }

  const service = await createIngestService({
    dataRoot,
    store,
    embedder: lazyEmbedder,
    parseFile: (absPath, opts) => parseFile(absPath, { ...(opts || {}), dataRoot }),
    onProgress,
    onLog: log,
  })

  // Retain the upload under originals/ so a later embedding-model switch can
  // rebuild the index (D4). Best effort: a failed copy must not fail ingest.
  async function ingestFile(args) {
    try {
      store.saveOriginal?.(args.kbId, args.fileId, args.name, args.absPath)
    } catch (err) {
      log('saveOriginal failed: ' + (err && err.message ? err.message : err))
    }
    return service.enqueue(args)
  }

  // L3's migrate rebuild hook: `(kb, { files: [{fileId,name,path}] })`.
  async function rebuildFromOriginals(kb, ctx) {
    const files = ctx && Array.isArray(ctx.files) ? ctx.files : []
    for (const f of files) {
      const res = await ingestFile({ kbId: kb.id, fileId: f.fileId, name: f.name || basename(f.path), absPath: f.path })
      await service.waitJob(res.jobId)
    }
  }

  /** One-shot migration pass; safe to call on every boot (idempotent in L3). */
  async function migrate() {
    if (typeof store.migrate !== 'function') return { rebuilt: [], needsReimport: [] }
    try {
      // Target carries the running profile so a Stage-1 → Stage-2 switch is seen
      // as a different embedding space and triggers a rebuild.
      let target = { embedSpace: EMBED_SPACE }
      try {
        const emb = await ensureEmbedder()
        target = { embedSpace: EMBED_SPACE, model: emb.profile?.id, dtype: emb.profile?.dtype, dim: emb.dim }
      } catch {
        /* model not ready: let L3 classify with index/originals only */
      }
      return await store.migrate({ rebuild: rebuildFromOriginals, target })
    } catch (err) {
      log('migration failed: ' + (err && err.message ? err.message : err))
      return { rebuilt: [], needsReimport: store.needsReimport?.() ?? [] }
    }
  }

  // ── search ──
  async function ask({ query, kbIds, limit } = {}) {
    if (typeof query !== 'string' || !query.trim()) {
      return { ok: false, code: KB_ERROR.KB_INVALID_QUERY, message: '检索内容不能为空' }
    }
    const all = store.list()
    if (all.length === 0) return { ok: false, code: KB_ERROR.KB_NOT_FOUND, message: '还没有任何知识库' }
    const requested = Array.isArray(kbIds) && kbIds.length > 0 ? kbIds : all.map((kb) => kb.id)
    const byId = new Map(all.map((kb) => [kb.id, kb]))
    const missing = requested.filter((id) => !byId.has(id))
    if (missing.length > 0) {
      return { ok: false, code: KB_ERROR.KB_NOT_FOUND, message: '知识库不存在：' + missing.join('、') }
    }
    const flagged = requested.filter((id) => byId.get(id)?.needsReimport)
    if (flagged.length > 0 && flagged.length === requested.length) {
      const names = flagged.map((id) => byId.get(id).name).join('、')
      return { ok: false, code: KB_ERROR.KB_NEEDS_REIMPORT, message: '该知识库需要重新导入：' + names }
    }
    const healthy = requested.filter((id) => !byId.get(id)?.needsReimport)
    const emb = await ensureEmbedder()
    const vectors = await emb.embedQuery([query])
    const hits = store.search({ kbIds: healthy, queryVectors: vectors, limit: limit ?? 5 })
    if (!hits || hits.length === 0) {
      return { ok: false, code: KB_ERROR.KB_NOT_INGESTED, message: '知识库尚未入库文档' }
    }
    const items = hits.map((h) => ({ chunk: h.chunk, score: h.score, source: h.source, tag: h.tag ?? '' }))
    return { ok: true, items }
  }

  return {
    // ── probe / high-level surface ──
    createKb: ({ name } = {}) => store.create(name),
    listFiles: ({ kbId } = {}) => ({ files: store.files(kbId).map(fileView) }),
    addFiles: async ({ kbId, paths } = {}) => {
      const list = Array.isArray(paths) ? paths : []
      const files = []
      let chunks = 0
      for (const absPath of list) {
        const name = basename(absPath)
        const meta = { id: randomUUID(), name, ext: extname(name).slice(1).toLowerCase(), size: safeSize(absPath) }
        const file = store.addFile(kbId, meta)
        if (!file) {
          files.push({ path: absPath, name, status: 'error', error: '知识库不存在', errorCode: KB_ERROR.KB_NOT_FOUND })
          continue
        }
        try {
          const res = await ingestFile({ kbId, fileId: file.id, name, absPath })
          chunks += res.chunks
          store.updateFile(kbId, file.id, { status: 'pending', chunks: res.chunks })
          files.push({ path: absPath, name, fileId: file.id, jobId: res.jobId, chunks: res.chunks, status: 'pending' })
        } catch (err) {
          const e = asKbError(err, KB_ERROR.KB_INGEST_FAILED)
          store.updateFile(kbId, file.id, { status: 'error', error: e.message, errorCode: e.code })
          files.push({ path: absPath, name, fileId: file.id, status: 'error', error: e.message, errorCode: e.code })
        }
      }
      return { files, jobIds: files.filter((f) => f.jobId).map((f) => f.jobId), chunks }
    },
    ask,

    // ── store-backed CRUD (used by backend.js) ──
    list: () => store.list(),
    get: (id) => store.get(id),
    create: (name) => store.create(name),
    rename: (id, name) => store.rename(id, name),
    remove: (id) => {
      service.cancelKb(id)
      return store.remove(id)
    },
    addFile: (kbId, meta) => store.addFile(kbId, meta),
    updateFile: (kbId, fileId, patch) => store.updateFile(kbId, fileId, patch),
    removeFile: (kbId, fileId) => {
      const file = store.files(kbId).find((f) => f.id === fileId)
      if (file) {
        service.cancelFile(kbId, file.name)
        try {
          store.deleteChunks?.(kbId, file.name)
        } catch {
          /* best effort */
        }
      }
      try {
        store.removeOriginals?.(kbId, fileId)
      } catch {
        /* best effort */
      }
      return store.removeFile(kbId, fileId)
    },
    files: (kbId) => store.files(kbId),
    isIngested: (kbId) => store.isIngested(kbId),
    nameMap: (ids) => {
      const out = {}
      for (const row of store.names(ids) || []) out[row.id] = row.name
      return out
    },
    needsReimport: () => (typeof store.needsReimport === 'function' ? store.needsReimport() : []),
    migrate,

    // ── ingest ──
    ingest: (args) => ingestFile(args),
    cancelFile: (kbId, fileName) => service.cancelFile(kbId, fileName),
    cancelKb: (kbId) => service.cancelKb(kbId),
    getJob: (jobId) => service.getJob(jobId),
    counts: () => service.counts(),

    // ── status / stats / teardown ──
    ensureReady: async () => {
      try {
        await ensureEmbedder()
        return { ok: true }
      } catch (err) {
        const e = asKbError(err, KB_ERROR.KB_EMBED_NOT_READY)
        return { ok: false, message: e.message, fatiaoCode: e.code }
      }
    },
    status: () => ({
      state,
      modelsReady: state === 'ready',
      error: loadError ? String(loadError.message || loadError) : null,
      // The renderer localizes `kb.err.<errorCode>`; the message is only the fallback.
      errorCode: loadError ? loadError.fatiaoCode || loadError.code || null : null,
    }),
    stats: () => lazyEmbedder.stats(),
    store,
    dispose: async () => {
      service.dispose()
      await lazyEmbedder.dispose()
      try {
        store.flush?.()
      } catch {
        /* best effort */
      }
      try {
        store.close?.()
      } catch {
        /* best effort */
      }
    },
  }
}
