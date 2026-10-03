// kb-node/worker/stubRuntime.mjs — in-process runtime with the deterministic stub
// embedder. Test-only: kb-node/worker/main.mjs selects it when
// FATIAO_KB_EMBED_STUB=1 (acceptance probe / worker selfcheck), so the REAL store,
// REAL splitText and REAL parseFile run against an embedder that needs no model.
//
// The production path is always kb-node/worker/client.mjs → a child process
// running createKnowledge(). This file exists because the embedder is chosen
// inside createKnowledge() and that module is not part of the L1 worker lane; the
// facade below mirrors its frozen surface so the two can never diverge silently.
// See docs/analysis/kb-offthread-runtime-plan.md §L1.

import { basename } from 'node:path'
import { randomUUID } from 'node:crypto'
import { KbError, KB_ERROR } from '../errors.mjs'
import { EMBED_SPACE } from '../types.mjs'

/**
 * @param {{ dataRoot: string, onProgress?: (e: object) => void, onLog?: (m: string) => void }} opts
 */
export async function createStubKnowledge({ dataRoot, onProgress, onLog } = {}) {
  if (!dataRoot) throw new KbError(KB_ERROR.KB_INGEST_FAILED, 'createStubKnowledge: dataRoot is required')
  const log = typeof onLog === 'function' ? onLog : () => {}
  const [{ openStore }, { parseFile }, { createIngestService }, { createStubEmbedder }] = await Promise.all([
    import('../store/index.mjs'),
    import('../parse/index.mjs'),
    import('../service/index.mjs'),
    import('../embed/stub.mjs'),
  ])

  const store = await openStore({ dataRoot, onLog: log })
  const embedder = createStubEmbedder()
  const service = await createIngestService({
    dataRoot,
    store,
    embedder,
    parseFile: (absPath, opts) => parseFile(absPath, { ...(opts || {}), dataRoot }),
    onProgress,
    onLog: log,
  })

  async function ingestFile(args) {
    try {
      store.saveOriginal?.(args.kbId, args.fileId, args.name, args.absPath)
    } catch (err) {
      log('saveOriginal failed: ' + (err && err.message ? err.message : err))
    }
    return service.enqueue(args)
  }

  async function rebuildFromOriginals(kb, ctx) {
    const files = ctx && Array.isArray(ctx.files) ? ctx.files : []
    for (const f of files) {
      const res = await ingestFile({ kbId: kb.id, fileId: f.fileId, name: f.name || basename(f.path), absPath: f.path })
      await service.waitJob(res.jobId)
    }
  }

  async function migrate() {
    if (typeof store.migrate !== 'function') return { rebuilt: [], needsReimport: [] }
    try {
      const target = { embedSpace: EMBED_SPACE, model: embedder.profile.id, dtype: embedder.profile.dtype, dim: embedder.dim }
      return await store.migrate({ rebuild: rebuildFromOriginals, target })
    } catch (err) {
      log('migration failed: ' + (err && err.message ? err.message : err))
      return { rebuilt: [], needsReimport: store.needsReimport?.() ?? [] }
    }
  }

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
      return { ok: false, code: KB_ERROR.KB_NEEDS_REIMPORT, message: '该知识库需要重新导入' }
    }
    const healthy = requested.filter((id) => !byId.get(id)?.needsReimport)
    const vectors = await embedder.embedQuery([query])
    const hits = store.search({ kbIds: healthy, queryVectors: vectors, limit: limit ?? 5 })
    if (!hits || hits.length === 0) {
      return { ok: false, code: KB_ERROR.KB_NOT_INGESTED, message: '知识库尚未入库文档' }
    }
    return { ok: true, items: hits.map((h) => ({ chunk: h.chunk, score: h.score, source: h.source, tag: h.tag ?? '' })) }
  }

  return {
    // ── store-backed CRUD (the surface backend.js / client use) ──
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

    // ── search / status / teardown ──
    ask,
    ensureReady: async () => ({ ok: true }),
    status: () => ({ state: 'ready', modelsReady: true, error: null }),
    stats: () => embedder.stats(),
    dispose: async () => {
      service.dispose()
      await embedder.dispose()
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
