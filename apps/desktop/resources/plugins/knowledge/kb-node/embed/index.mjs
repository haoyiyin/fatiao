// kb-node/embed/index.mjs — local ONNX embedder (L1, spec §3.3).
//
// One InferenceSession + one tokenizer per embedder. Concurrent embedQuery /
// embedDocs calls are coalesced into a SINGLE Run (onnxruntime's intra-op pool
// belongs to the session and overlapping Runs thrash it — measured in Phase 0 /
// by the retired Python `_OnnxBatcher`). Queries (priority 0) are served before
// docs and the two classes never share a batch. Exactly one Run is in flight at
// any time: the merge-disabled inline path goes through the same run lock.
//
// Native code is only reachable through ../vendor.cjs (D5); bare-requiring
// onnxruntime-node / tokenizers does NOT resolve from the pack.
//
// Profiles live in ./profiles/<id>.json; a profile.json inside modelDir wins.

import { existsSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { cpus } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { KB_ERROR, KB_ERROR_MESSAGE, KbError, isKbError } from '../errors.mjs'
import { CONCURRENCY_ENV, DEFAULT_CONCURRENCY, PROFILE_FILE } from '../types.mjs'

const require = createRequire(import.meta.url)
const vendor = require('../vendor.cjs')

/** kb-node/embed/ */
const EMBED_DIR = dirname(fileURLToPath(import.meta.url))
const PROFILES_DIR = join(EMBED_DIR, 'profiles')
/** Coalescing window: lets a burst of near-simultaneous calls join one Run. */
const DRAIN_MS = 2

/** KbError E_KB_EMBED_NOT_READY with the frozen zh fallback message. */
function notReady(cause) {
  return new KbError(
    KB_ERROR.KB_EMBED_NOT_READY,
    undefined,
    cause === undefined ? undefined : { cause },
  )
}

/** Never leak a non-KbError out of the embedding path. */
function toKbError(err) {
  return isKbError(err) ? err : notReady(err)
}

/** Merge ceiling: opts.concurrency ?? env ?? 16, clamped to 1..16. */
function resolveBatchLimit(override) {
  const raw =
    override === undefined || override === null || override === ''
      ? process.env[CONCURRENCY_ENV]
      : override
  if (raw === undefined || raw === null || raw === '') return DEFAULT_CONCURRENCY
  const n = Number(raw)
  if (!Number.isFinite(n)) return DEFAULT_CONCURRENCY
  return Math.min(DEFAULT_CONCURRENCY, Math.max(1, Math.trunc(n)))
}

/** Read the profile for modelDir; ./profiles/<id>.json is the fallback. */
function resolveProfile(modelDir, profileId) {
  const inModel = join(modelDir, PROFILE_FILE)
  if (existsSync(inModel)) {
    try {
      return JSON.parse(readFileSync(inModel, 'utf8'))
    } catch (err) {
      throw notReady(err)
    }
  }
  const id = profileId || basename(modelDir)
  const fallback = join(PROFILES_DIR, `${id}.json`)
  if (!existsSync(fallback)) {
    throw notReady(new Error(`no profile for ${id} (looked in ${inModel} and ${fallback})`))
  }
  try {
    return JSON.parse(readFileSync(fallback, 'utf8'))
  } catch (err) {
    throw notReady(err)
  }
}

/** Copy one row out of the ORT tensor — its buffer is reused by the next Run. */
function copyRow(data, start, dim) {
  const row = new Float32Array(dim)
  for (let k = 0; k < dim; k++) row[k] = data[start + k]
  return row
}

/** In-place L2 normalisation. A zero vector is left untouched. */
function normalizeInPlace(v) {
  let n = 0
  for (let i = 0; i < v.length; i++) n += v[i] * v[i]
  n = Math.sqrt(n)
  if (!(n > 1e-12)) return v
  const inv = 1 / n
  for (let i = 0; i < v.length; i++) v[i] *= inv
  return v
}

/**
 * Pick the next batch. Pure (exported for the selfcheck).
 * Queries (lower priority number) go first; a batch never mixes priorities;
 * `max` bounds the summed row count; overflow waits for the next round.
 */
function pickBatch(pending, max) {
  const sorted = [...pending].sort((a, b) => a.priority - b.priority || a.seq - b.seq)
  const cls = sorted[0].priority
  const chosen = []
  const rest = []
  let rows = 0
  for (const req of sorted) {
    if (req.priority !== cls) {
      rest.push(req)
      continue
    }
    if (chosen.length > 0 && rows + req.texts.length > max) {
      rest.push(req)
      continue
    }
    chosen.push(req)
    rows += req.texts.length
  }
  return { chosen, rest }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * Local ONNX embedder over one model directory.
 * @param {{modelDir: string, profileId?: string, threads?: number, maxTokens?: number,
 *   concurrency?: number, onLog?: (m: string) => void, onRun?: (info: {priority:number, rows:number}) => void}} opts
 * @returns {Promise<import('../types.mjs').Embedder>}
 */
export async function createEmbedder(opts = {}) {
  const t0 = Date.now()
  const onLog = typeof opts.onLog === 'function' ? opts.onLog : () => {}

  const modelDir = opts.modelDir
  if (!modelDir || typeof modelDir !== 'string') {
    throw notReady(new Error('modelDir is required'))
  }

  const profile = resolveProfile(modelDir, opts.profileId)
  const model = profile.id
  const dtype = profile.dtype || 'unknown'
  const batchLimit = resolveBatchLimit(opts.concurrency)
  const padLeft = (profile.padSide || 'right') === 'left'
  const outputName = profile.output
  const kvPast = profile.kvPast || null
  const onRun = typeof opts.onRun === 'function' ? opts.onRun : null

  // ── native runtime (pack vendor only) ─────────────────────────────────────
  let ort
  let Tokenizer
  try {
    ort = vendor.loadOrt()
    ;({ Tokenizer } = vendor.loadTokenizers())
  } catch (err) {
    throw notReady(err)
  }

  const threads = Number.isFinite(opts.threads)
    ? Math.max(1, Math.trunc(opts.threads))
    : Math.min(4, Math.max(1, cpus().length))

  // ── session + tokenizer ───────────────────────────────────────────────────
  let session
  let tokenizer
  try {
    // macOS/Electron crash guard — DO NOT remove the enableCpuMemArena line.
    //
    // Under Electron only, ORT's CPU memory arena dies with SIGTRAP inside
    // BFCArena::Extend (posix_memalign) on the first run(), taking the whole
    // app down with it. It is a native abort, so JS cannot catch it. Verified on
    // the real Mac: onnxruntime-node 1.21.1 / 1.23.2 / 1.24.3 / 1.26.0 / 1.27.0
    // / 1.30.0 all SIGTRAP; plain Node is clean; enableMemPattern:false,
    // graphOptimizationLevel:'disabled', and executionMode:'sequential' with
    // intraOpNumThreads:1 all still SIGTRAP; only enableCpuMemArena:false turns
    // every version green. Upstream: microsoft/onnxruntime#29763, #15087; same
    // crash in AnythingLLM #5936. Evidence & end-to-end repro:
    // docs/analysis/kb-macos-ort-arena.md
    session = await ort.InferenceSession.create(join(modelDir, profile.files.model), {
      graphOptimizationLevel: 'all',
      executionProviders: ['cpu'],
      intraOpNumThreads: threads,
      enableCpuMemArena: false, // DO NOT remove this line.
    })
    tokenizer = Tokenizer.fromFile(join(modelDir, profile.files.tokenizer))
    tokenizer.setTruncation(Number.isFinite(opts.maxTokens) ? opts.maxTokens : profile.maxTokens)
  } catch (err) {
    throw notReady(err)
  }

  const inputNames = session.inputNames
  const resolvedOutput = session.outputNames.includes(outputName) ? outputName : session.outputNames[0]
  onLog(`embed: loaded ${model} (${dtype}) threads=${threads} batchLimit=${batchLimit}`)

  // ── stats ─────────────────────────────────────────────────────────────────
  let batches = 0
  let maxBatchSeen = 0
  let encodes = 0
  const loadMs = Date.now() - t0

  let dim = Number.isFinite(profile.dim) ? profile.dim : 0
  let disposed = false

  // ── one Run at a time ─────────────────────────────────────────────────────
  let runChain = Promise.resolve()
  function withRunLock(fn) {
    const run = runChain.then(fn)
    runChain = run.then(() => {}, () => {})
    return run
  }

  /** Tokenize, pad, feed and pool one batch; returns unit Float32Arrays. */
  async function encodeBatch(texts) {
    const n = texts.length
    const encodings = await tokenizer.encodeBatch(texts)
    let width = 0
    for (let i = 0; i < n; i++) width = Math.max(width, encodings[i].getIds().length)

    const total = n * width
    const ids = new BigInt64Array(total)
    const mask = new BigInt64Array(total)
    const needPos = inputNames.includes('position_ids')
    const pos = needPos ? new BigInt64Array(total) : null
    for (let i = 0; i < n; i++) {
      const a = encodings[i].getIds()
      const off = padLeft ? width - a.length : 0
      const base = i * width
      for (let j = 0; j < a.length; j++) {
        const k = base + off + j
        ids[k] = BigInt(a[j])
        mask[k] = 1n
        if (pos) pos[k] = BigInt(j)
      }
    }

    const shape = [n, width]
    const feed = {}
    if (inputNames.includes('input_ids')) feed.input_ids = new ort.Tensor('int64', ids, shape)
    if (inputNames.includes('attention_mask')) {
      feed.attention_mask = new ort.Tensor('int64', mask, shape)
    }
    if (needPos) feed.position_ids = new ort.Tensor('int64', pos, shape)
    if (inputNames.includes('token_type_ids')) {
      feed.token_type_ids = new ort.Tensor('int64', new BigInt64Array(total), shape)
    }
    if (kvPast) {
      const dims = [n, ...kvPast.dims]
      for (const name of inputNames) {
        if (name.startsWith('past_key_values.')) {
          feed[name] = new ort.Tensor(kvPast.tensorType || 'float32', new Float32Array(0), dims)
        }
      }
    }
    for (const name of inputNames) {
      if (!(name in feed)) throw notReady(new Error(`unhandled graph input ${name}`))
    }

    const outputs = await session.run(feed)
    const tensor = outputs[resolvedOutput]
    if (!tensor) throw notReady(new Error(`missing graph output ${resolvedOutput}`))

    const data = tensor.data
    const rows = new Array(n)
    if (tensor.dims.length === 2) {
      const rowDim = tensor.dims[1]
      for (let i = 0; i < n; i++) rows[i] = copyRow(data, i * rowDim, rowDim)
    } else if (tensor.dims.length === 3) {
      const width3 = tensor.dims[1]
      const rowDim = tensor.dims[2]
      const mode = profile.pooling === 'last_token' ? 'last_token' : 'mean'
      for (let i = 0; i < n; i++) {
        const base = i * width3 * rowDim
        const mbase = i * width
        if (mode === 'last_token') {
          let last = 0
          for (let j = width - 1; j >= 0; j--) {
            if (mask[mbase + j] === 1n) {
              last = j
              break
            }
          }
          rows[i] = copyRow(data, base + last * rowDim, rowDim)
        } else {
          const out = new Float32Array(rowDim)
          let count = 0
          for (let j = 0; j < width; j++) {
            if (mask[mbase + j] !== 1n) continue
            count++
            const b = base + j * rowDim
            for (let k = 0; k < rowDim; k++) out[k] += data[b + k]
          }
          const inv = count > 0 ? 1 / count : 0
          for (let k = 0; k < rowDim; k++) out[k] *= inv
          rows[i] = out
        }
      }
    } else {
      throw notReady(new Error(`unexpected output rank ${tensor.dims.length}`))
    }
    for (let i = 0; i < n; i++) normalizeInPlace(rows[i])

    const actualDim = rows.length > 0 ? rows[0].length : dim
    if (!dim) dim = actualDim
    else if (actualDim !== dim) throw notReady(new Error(`dim mismatch: profile ${dim}, model ${actualDim}`))
    return rows
  }

  /** Serialise one Run and record stats. */
  function runBatch(texts, priority) {
    return withRunLock(async () => {
      encodes++
      let rows
      try {
        rows = await encodeBatch(texts)
      } catch (err) {
        throw toKbError(err)
      }
      batches++
      if (texts.length > maxBatchSeen) maxBatchSeen = texts.length
      if (onRun) onRun({ priority, rows: texts.length })
      return rows
    })
  }

  // ── batch merging ─────────────────────────────────────────────────────────
  let pending = []
  let seq = 0
  let draining = false
  let drainTimer = null

  function scheduleDrain() {
    if (draining || drainTimer) return
    drainTimer = setTimeout(() => {
      drainTimer = null
      void drain()
    }, DRAIN_MS)
  }

  async function drain() {
    if (draining) return
    draining = true
    try {
      while (pending.length) {
        const { chosen, rest } = pickBatch(pending, batchLimit)
        pending = rest
        const texts = chosen.flatMap((r) => r.texts)
        try {
          const rows = await runBatch(texts, chosen[0].priority)
          let offset = 0
          for (const req of chosen) {
            req.resolve(rows.slice(offset, offset + req.texts.length))
            offset += req.texts.length
          }
        } catch (err) {
          for (const req of chosen) req.reject(err)
        }
        if (pending.length) await sleep(DRAIN_MS)
      }
    } finally {
      draining = false
      if (pending.length) scheduleDrain()
    }
  }

  function submit(texts, priority) {
    if (texts.length === 0) return Promise.resolve([])
    if (disposed) return Promise.reject(notReady(new Error('embedder disposed')))
    if (batchLimit <= 1 || texts.length >= batchLimit) return runBatch(texts, priority)
    return new Promise((resolve, reject) => {
      pending.push({ texts, priority, seq: seq++, resolve, reject })
      scheduleDrain()
    })
  }

  const toTexts = (texts) => (Array.isArray(texts) ? texts.map((t) => String(t)) : [])

  async function embedQuery(texts) {
    const list = toTexts(texts)
    const prefix = profile.queryPrefix
    return submit(prefix ? list.map((t) => prefix + t) : list, 0)
  }

  async function embedDocs(texts) {
    const list = toTexts(texts)
    const suffix = profile.docSuffix
    return submit(suffix ? list.map((t) => t + suffix) : list, 1)
  }

  function stats() {
    return {
      runtime: 'node',
      model,
      dtype,
      batchLimit,
      batches,
      maxBatch: maxBatchSeen,
      encodes,
      loadMs,
    }
  }

  async function dispose() {
    if (disposed) return
    disposed = true
    try {
      if (typeof session.release === 'function') await session.release()
    } catch (err) {
      onLog(`embed: dispose failed: ${err && err.message ? err.message : err}`)
    }
  }

  return {
    get dim() {
      return dim
    },
    profile,
    embedQuery,
    embedDocs,
    stats,
    dispose,
  }
}

/** Pure helpers, exported for the lane selfcheck (not part of the frozen API). */
export const _internals = { pickBatch, resolveBatchLimit, normalizeInPlace, resolveProfile }
