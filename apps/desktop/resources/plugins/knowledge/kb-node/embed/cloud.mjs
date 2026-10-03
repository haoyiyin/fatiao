// kb-node/embed/cloud.mjs — OpenAI-compatible /v1/embeddings embedder (L1).
//
// Same Embedder shape as the local ONNX path, same unit-vector contract.
// Unlike the local path this one requires all three settings up front: a
// missing baseUrl / apiKey / model is a KbError E_KB_EMBED_CLOUD with the
// frozen zh fallback message (never a silent fall back to a public endpoint).
// The apiKey never appears in error text.

import {
  KB_ERROR,
  KB_ERROR_MESSAGE,
  KbError,
  isKbError,
} from '../errors.mjs'
import {
  CLOUD_EMBED_BATCH,
  EMBED_API_KEY_ENV,
  EMBED_BASE_URL_ENV,
  EMBED_MODEL_ENV,
} from '../types.mjs'

function cloudError(message, cause) {
  return new KbError(
    KB_ERROR.KB_EMBED_CLOUD,
    message || KB_ERROR_MESSAGE[KB_ERROR.KB_EMBED_CLOUD],
    cause === undefined ? undefined : { cause },
  )
}

function normalizeInPlace(v) {
  let n = 0
  for (let i = 0; i < v.length; i++) n += v[i] * v[i]
  n = Math.sqrt(n)
  if (!(n > 1e-12)) return v
  const inv = 1 / n
  for (let i = 0; i < v.length; i++) v[i] *= inv
  return v
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * OpenAI-compatible cloud embedder.
 * @param {{baseUrl?: string, apiKey?: string, model?: string,
 *   onLog?: (m: string) => void}} opts
 * @returns {Promise<import('../types.mjs').Embedder>}
 */
export async function createCloudEmbedder(opts = {}) {
  const onLog = typeof opts.onLog === 'function' ? opts.onLog : () => {}
  const baseUrl = String(opts.baseUrl ?? process.env[EMBED_BASE_URL_ENV] ?? '')
    .trim()
    .replace(/\/+$/, '')
  const apiKey = String(opts.apiKey ?? process.env[EMBED_API_KEY_ENV] ?? '').trim()
  const model = String(opts.model ?? process.env[EMBED_MODEL_ENV] ?? '').trim()
  if (!baseUrl || !apiKey || !model) {
    throw cloudError()
  }
  onLog(`embed: cloud ${model} @ ${baseUrl}`)

  let dim = 0
  let batches = 0
  let encodes = 0
  let maxBatchSeen = 0
  let disposed = false

  async function postBatch(batch) {
    const headers = { 'content-type': 'application/json' }
    headers.authorization = `Bearer ${apiKey}`
    const payload = JSON.stringify({ model, input: batch })
    let lastErr = null
    for (let attempt = 0; attempt < 2; attempt++) {
      let res
      try {
        res = await fetch(`${baseUrl}/v1/embeddings`, { method: 'POST', headers, body: payload })
      } catch (err) {
        lastErr = cloudError('无法连接云端接口，请检查接口地址', err)
        continue
      }
      if (res.ok) {
        let json
        try {
          json = await res.json()
        } catch (err) {
          throw cloudError('云端接口返回数据不完整', err)
        }
        const data = Array.isArray(json && json.data) ? json.data : []
        if (data.length !== batch.length) throw cloudError('云端接口返回数据不完整')
        return data.map((entry) => {
          const vec = entry && entry.embedding
          if (!Array.isArray(vec) || vec.length === 0) throw cloudError('云端接口返回数据不完整')
          const out = Float32Array.from(vec, Number)
          normalizeInPlace(out)
          return out
        })
      }
      if (res.status === 401 || res.status === 403) {
        throw cloudError('云端接口拒绝访问，请检查接口地址和密钥')
      }
      if (res.status === 404) {
        throw cloudError('云端接口不存在，请检查接口地址或模型名称')
      }
      if (res.status === 429 || res.status >= 500) {
        lastErr = cloudError('云端接口暂时不可用')
        continue
      }
      throw cloudError(`云端接口异常 (HTTP ${res.status})`)
    }
    throw lastErr || cloudError()
  }

  async function encode(texts) {
    const list = texts.map((t) => String(t))
    if (list.length === 0) return []
    const out = []
    for (let i = 0; i < list.length; i += CLOUD_EMBED_BATCH) {
      if (disposed) throw cloudError()
      const batch = list.slice(i, i + CLOUD_EMBED_BATCH)
      encodes++
      const vectors = await postBatch(batch)
      batches++
      if (batch.length > maxBatchSeen) maxBatchSeen = batch.length
      if (!dim && vectors.length > 0) dim = vectors[0].length
      out.push(...vectors)
    }
    return out
  }

  async function embedQuery(texts) {
    return encode(Array.isArray(texts) ? texts : [])
  }
  async function embedDocs(texts) {
    return encode(Array.isArray(texts) ? texts : [])
  }

  function stats() {
    return {
      runtime: 'cloud',
      model,
      dtype: 'cloud',
      batchLimit: CLOUD_EMBED_BATCH,
      batches,
      maxBatch: maxBatchSeen,
      encodes,
      loadMs: 0,
    }
  }

  async function dispose() {
    if (disposed) return
    disposed = true
    await sleep(0)
  }

  return {
    get dim() {
      return dim
    },
    profile: { id: model, dtype: 'cloud', dim, maxTokens: 0, files: {} },
    embedQuery,
    embedDocs,
    stats,
    dispose,
  }
}
