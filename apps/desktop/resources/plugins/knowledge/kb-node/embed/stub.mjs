// kb-node/embed/stub.mjs — deterministic local embedder for the worker selfcheck.
//
// Zero I/O, zero native code: a bag-of-words FNV hash projected into 64 dims and
// normalised to a unit vector. Same text ⇒ same vector; overlapping text ⇒
// overlapping direction, which is all the acceptance probe needs to prove the
// real store + splitText + parseFile + RPC path end to end.
//
// Used ONLY by kb-node/worker/main.mjs when FATIAO_KB_EMBED_STUB=1. The shipped
// runtime never loads this module.

/** Output dimension — small on purpose (cheap, deterministic). */
export const STUB_DIM = 64
export const STUB_PROFILE_ID = 'stub-local'

const CJK = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uac00-\ud7af]/

/** FNV-1a 32-bit. */
function hashToken(token) {
  let h = 0x811c9dc5
  for (let i = 0; i < token.length; i++) {
    h ^= token.charCodeAt(i)
    h = Math.imul(h, 0x01000193) >>> 0
  }
  return h >>> 0
}

/** Latin runs stay whole; CJK runs become chars + bigrams so substring queries hit. */
function tokenize(text) {
  const out = []
  for (const run of String(text).toLowerCase().match(/[\p{L}\p{N}]+/gu) || []) {
    if (CJK.test(run)) {
      for (let i = 0; i < run.length; i++) {
        out.push(run[i])
        if (i + 1 < run.length) out.push(run.slice(i, i + 2))
      }
    } else {
      out.push(run)
    }
  }
  return out
}

function vectorFor(text) {
  const v = new Float32Array(STUB_DIM)
  const tokens = tokenize(text)
  if (tokens.length === 0) {
    v[0] = 1
    return v
  }
  for (const token of tokens) {
    const h = hashToken(token)
    v[h % STUB_DIM] += 1
    v[(h >>> 8) % STUB_DIM] += 0.5
  }
  let n = 0
  for (let i = 0; i < STUB_DIM; i++) n += v[i] * v[i]
  n = Math.sqrt(n)
  if (n > 1e-12) {
    const inv = 1 / n
    for (let i = 0; i < STUB_DIM; i++) v[i] *= inv
  }
  return v
}

/**
 * @returns {import('../types.mjs').Embedder}
 */
export function createStubEmbedder() {
  let batches = 0
  let maxBatch = 0
  let encodes = 0
  const startedAt = Date.now()
  return {
    dim: STUB_DIM,
    profile: { id: STUB_PROFILE_ID, dtype: 'stub', dim: STUB_DIM, maxTokens: 0, pooling: 'mean' },
    async embedQuery(texts) {
      return encode(texts)
    },
    async embedDocs(texts) {
      return encode(texts)
    },
    stats() {
      return {
        runtime: 'node',
        model: STUB_PROFILE_ID,
        dtype: 'stub',
        batchLimit: 1,
        batches,
        maxBatch,
        encodes,
        loadMs: Date.now() - startedAt,
      }
    },
    async dispose() {
      /* nothing to release */
    },
  }

  function encode(texts) {
    const list = Array.isArray(texts) ? texts : [texts]
    batches++
    encodes += list.length
    if (list.length > maxBatch) maxBatch = list.length
    return list.map((t) => vectorFor(t))
  }
}
