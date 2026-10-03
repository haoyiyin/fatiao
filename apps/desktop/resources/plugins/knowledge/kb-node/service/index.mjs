// kb-node/service/index.mjs — ingest queue (single worker, FIFO, cancel, progress).
//
// Ported from kb-service/jobs.py + main.py's worker, now in-process. No HTTP, no
// sidecar, no Python. Dependencies (store / embedder / parseFile) are injected so
// the queue can be exercised without loading a real model.
//
// Frozen shape (kb-node/TODO-lanes.md, docs/plans/kb-node-embedding.md §3.9):
//   createIngestService({ dataRoot, store, embedder, parseFile, onProgress?, chunk?, onLog? })
//     → { enqueue, cancelFile, cancelKb, getJob, counts, stats, dispose }

import { randomUUID } from 'node:crypto'
import { asKbError, isKbError, KbError, KB_ERROR } from '../errors.mjs'
import { splitText } from './chunk.mjs'

/** Preserve a KbError or any error already carrying an E_KB_* code. */
function toKbError(err, fallback) {
  if (isKbError(err)) return err
  if (err && typeof err.code === 'string' && /^E_KB_/.test(err.code)) return new KbError(err.code, err.message)
  return asKbError(err, fallback)
}

/** Embedding batch size (mirrors the retired Python worker's BATCH = 8). */
const BATCH = 8

/**
 * @param {{
 *   dataRoot: string,
 *   store: import('../store/index.mjs').Store,
 *   embedder: import('../types.mjs').Embedder,
 *   parseFile: (absPath: string, opts?: object) => Promise<import('../types.mjs').ParseResult>,
 *   onProgress?: (e: import('../types.mjs').KbProgress) => void,
 *   chunk?: (text: string) => string[],
 *   onLog?: (m: string) => void,
 * }} opts
 */
export async function createIngestService({ dataRoot, store, embedder, parseFile, onProgress, chunk, onLog }) {
  if (!store) throw new KbError(KB_ERROR.KB_INGEST_FAILED, 'createIngestService: store is required')
  if (!embedder) throw new KbError(KB_ERROR.KB_EMBED_NOT_READY, 'createIngestService: embedder is required')
  if (typeof parseFile !== 'function') throw new KbError(KB_ERROR.KB_PARSE_FAILED, 'createIngestService: parseFile is required')

  const log = typeof onLog === 'function' ? onLog : () => {}
  const split = typeof chunk === 'function' ? chunk : splitText
  const emit = typeof onProgress === 'function' ? onProgress : () => {}

  /** @type {Map<string, any>} jobId → job */
  const jobs = new Map()
  /** @type {string[]} */
  const queue = []
  /** @type {Map<string, (job:any)=>void>} */
  const waiters = new Map()
  let running = false
  let disposed = false

  function progress(payload) {
    // A renderer push must never break ingest.
    try {
      emit(payload)
    } catch (err) {
      log('progress listener threw: ' + (err && err.message ? err.message : err))
    }
  }

  function settle(job) {
    const w = waiters.get(job.job_id)
    if (w) {
      waiters.delete(job.job_id)
      w(job)
    }
  }

  function cleanup(job) {
    try {
      store.deleteChunks?.(job.kbId, job.file_name)
    } catch (err) {
      log('deleteChunks failed: ' + (err && err.message ? err.message : err))
    }
  }

  function failJob(job, error, code, cancelled) {
    if (job.status === 'done') return
    job.status = 'failed'
    job.error = error
    job.code = code || null
    job.texts = []
    if (cancelled) job.cancelled = true
    try {
      store.updateFile?.(job.kbId, job.fileId, { status: 'error', error, errorCode: code || KB_ERROR.KB_INGEST_FAILED })
    } catch (err) {
      log('updateFile(failed) threw: ' + (err && err.message ? err.message : err))
    }
    progress({ kbId: job.kbId, fileId: job.fileId, name: job.file_name, phase: 'error', error, code: code || undefined })
    settle(job)
  }

  function makeJob({ kbId, fileId, name, texts }) {
    const job = {
      job_id: randomUUID().replace(/-/g, ''),
      kbId,
      fileId,
      file_name: name,
      texts,
      status: 'queued',
      chunks: texts.length,
      done_chunks: 0,
      error: null,
      code: null,
      cancelled: false,
    }
    jobs.set(job.job_id, job)
    queue.push(job.job_id)
    return job
  }

  async function runJob(job) {
    const source = job.file_name
    if (job.cancelled) {
      cleanup(job)
      failJob(job, '已取消', 'cancelled', true)
      return
    }
    job.status = 'running'
    try {
      // Drop any rows left behind by an earlier failed/cancelled attempt of the
      // same file before writing this run's batches.
      store.deleteChunks?.(job.kbId, source)
      for (let i = 0; i < job.texts.length; i += BATCH) {
        if (job.cancelled || disposed) {
          cleanup(job)
          failJob(job, '已取消', 'cancelled', true)
          return
        }
        const batch = job.texts.slice(i, i + BATCH)
        const vectors = await embedder.embedDocs(batch)
        store.writeChunks?.({
          kbId: job.kbId,
          fileId: job.fileId,
          source,
          texts: batch,
          vectors,
          dim: embedder.dim,
          model: embedder.profile?.id,
          dtype: embedder.profile?.dtype,
        })
        job.done_chunks = Math.min(job.texts.length, i + batch.length)
        progress({
          kbId: job.kbId,
          fileId: job.fileId,
          name: job.file_name,
          phase: 'embedding',
          current: job.done_chunks,
          total: job.chunks,
          chunks: job.chunks,
        })
      }
      if (job.cancelled || disposed) {
        cleanup(job)
        failJob(job, '已取消', 'cancelled', true)
        return
      }
      try {
        store.updateFile?.(job.kbId, job.fileId, {
          status: 'done',
          chunks: job.chunks,
          ingestedAt: new Date().toISOString(),
        })
      } catch (err) {
        log('updateFile(done) threw: ' + (err && err.message ? err.message : err))
      }
      job.status = 'done'
      job.texts = []
      progress({ kbId: job.kbId, fileId: job.fileId, name: job.file_name, phase: 'done', chunks: job.chunks })
      settle(job)
    } catch (err) {
      const e = toKbError(err, KB_ERROR.KB_INGEST_FAILED)
      cleanup(job)
      failJob(job, e.message, e.code)
    }
  }

  function kick() {
    if (running || disposed) return
    while (queue.length > 0) {
      const jobId = queue.shift()
      const job = jobs.get(jobId)
      if (!job) continue
      running = true
      void runJob(job).finally(() => {
        running = false
        if (!disposed) kick()
      })
      return
    }
  }

  function setCancelled(pred) {
    let count = 0
    for (const job of jobs.values()) {
      if (!pred(job)) continue
      job.cancelled = true
      if (job.status === 'queued') {
        // Flip now so a status read does not keep saying "queued" while the
        // worker is busy with an earlier file.
        job.status = 'failed'
        job.error = '已取消'
        job.code = 'cancelled'
        job.texts = []
        cleanup(job)
        try {
          store.updateFile?.(job.kbId, job.fileId, { status: 'error', error: '已取消', errorCode: 'cancelled' })
        } catch {
          /* best effort */
        }
        progress({ kbId: job.kbId, fileId: job.fileId, name: job.file_name, phase: 'error', error: '已取消', code: 'cancelled' })
        settle(job)
      }
      count++
    }
    return count
  }

  /** @param {{kbId:string, fileId:string, name:string, absPath:string}} args */
  async function enqueue({ kbId, fileId, name, absPath }) {
    if (disposed) throw new KbError(KB_ERROR.KB_INGEST_FAILED, '知识库服务已关闭')
    let parsed
    try {
      parsed = await parseFile(absPath, { dataRoot })
    } catch (err) {
      throw toKbError(err, KB_ERROR.KB_PARSE_FAILED)
    }
    const text = parsed && typeof parsed.text === 'string' ? parsed.text : ''
    if (!text.trim()) throw new KbError(KB_ERROR.KB_PARSE_FAILED, '文件内容为空')
    let texts
    try {
      texts = split(text)
    } catch (err) {
      throw asKbError(err, KB_ERROR.KB_PARSE_FAILED)
    }
    if (!Array.isArray(texts) || texts.length === 0) throw new KbError(KB_ERROR.KB_PARSE_FAILED, '文件内容为空')
    const job = makeJob({ kbId, fileId, name, texts })
    kick()
    return { jobId: job.job_id, chunks: job.chunks }
  }

  return {
    enqueue,
    cancelFile(kbId, fileName) {
      return setCancelled((job) => job.kbId === kbId && job.file_name === fileName)
    },
    cancelKb(kbId) {
      return setCancelled((job) => job.kbId === kbId)
    },
    getJob(jobId) {
      const job = jobs.get(jobId)
      if (!job) return undefined
      // Host-facing subset — never leak the chunk texts.
      return {
        job_id: job.job_id,
        status: job.status,
        chunks: job.chunks,
        done_chunks: job.done_chunks,
        error: job.error,
        code: job.code,
      }
    },
    counts() {
      let queued = 0
      let active = 0
      for (const job of jobs.values()) {
        if (job.status === 'queued') queued++
        else if (job.status === 'running') active++
      }
      return { queued, running: active }
    },
    stats() {
      return embedder.stats()
    },
    /** Resolve when a job reaches a terminal state (extra, not in the frozen shape). */
    waitJob(jobId) {
      const job = jobs.get(jobId)
      if (!job || job.status === 'done' || job.status === 'failed') return Promise.resolve(undefined)
      return new Promise((resolve) => waiters.set(jobId, resolve))
    },
    dispose() {
      if (disposed) return
      disposed = true
      for (const jobId of queue) {
        const job = jobs.get(jobId)
        if (job && job.status === 'queued') {
          job.status = 'failed'
          job.error = '已取消'
          job.code = 'cancelled'
          job.texts = []
          settle(job)
        }
      }
      queue.length = 0
    },
  }
}
