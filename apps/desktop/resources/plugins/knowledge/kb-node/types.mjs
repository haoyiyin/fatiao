// kb-node/types.mjs — frozen shapes + constants for the pure-Node knowledge runtime.
//
// L0 contract (docs/plans/kb-node-embedding.md §3.3/§3.5/§3.6). Every lane codes
// against these names; changing one is a cross-lane break. JSDoc types only —
// this module loads with zero I/O and zero vendor access so selfchecks can
// import it anywhere.

// ── Knowledge base identity ─────────────────────────────────────────────────
/** kb ids are generated locally; keep them filesystem-safe (see index.json). */
export const KB_ID_RE = /^[A-Za-z0-9_-]{1,64}$/

/** index.json shape version (unchanged from the Python-era store). */
export const KB_INDEX_VERSION = 1

/** Marker written under <dataRoot>/knowledge/ once the Node store owns the dir. */
export const EMBED_SPACE = 'node-onnx-v1'

// ── Model profiles ──────────────────────────────────────────────────────────
/** Stage 1 profile id (behaviour-identical to the retired Python sidecar). */
export const PROFILE_GEMMA = 'embeddinggemma-300m'
/** Stage 2 profile id. */
export const PROFILE_QWEN3 = 'qwen3-embedding-0.6b'
/** profile.json is looked up inside each model directory. */
export const PROFILE_FILE = 'profile.json'

// ── Embedding contract (§3.3) ───────────────────────────────────────────────
/** Merge ceiling when neither the option nor the env var says otherwise. */
export const DEFAULT_CONCURRENCY = 16
/** Env override for the merge ceiling (1..16; 1 disables merging). */
export const CONCURRENCY_ENV = 'FATIAO_KB_EMBED_CONCURRENCY'
/** Toggle the whole local-embedding path to the OpenAI-compatible cloud API. */
export const EMBED_MODE_ENV = 'FATIAO_KB_EMBED_MODE'
export const EMBED_BASE_URL_ENV = 'FATIAO_KB_EMBED_BASE_URL'
export const EMBED_API_KEY_ENV = 'FATIAO_KB_EMBED_API_KEY'
export const EMBED_MODEL_ENV = 'FATIAO_KB_EMBED_MODEL'
/** Cloud embedder batch size (matches the retired Python CloudEmbeddingModel). */
export const CLOUD_EMBED_BATCH = 64

/**
 * @typedef {Object} EmbedProfile
 * @property {string} id            e.g. 'embeddinggemma-300m'
 * @property {string} dtype         e.g. 'int8' | 'q4'
 * @property {number} dim           output dimension
 * @property {number} maxTokens     truncation length
 * @property {string[]} inputs      graph input names (excluding kv past keys)
 * @property {string} output        graph output name to read
 * @property {'last_token'|'sentence_embedding'|'mean'} pooling
 * @property {'left'|'right'} [padSide]  default 'right'
 * @property {string|null} [queryPrefix] prepended by embedQuery only
 * @property {string|null} [docSuffix]   appended by embedDocs only
 * @property {{model:string, tokenizer:string}} files
 * @property {{names:string,dims:number[],tensorType:'float32'|'float16'}} [kvPast]
 */

/**
 * @typedef {Object} Embedder
 * @property {number} dim
 * @property {EmbedProfile} profile
 * @property {(texts: string[]) => Promise<Float32Array[]>} embedQuery
 * @property {(texts: string[]) => Promise<Float32Array[]>} embedDocs
 * @property {() => {runtime:'node'|'cloud', model:string, dtype:string, batchLimit:number,
 *   batches:number, maxBatch:number, encodes:number, loadMs:number}} stats
 * @property {() => Promise<void>} dispose
 */

// ── Parse contract (§3.6) ───────────────────────────────────────────────────
/** Every extension the import gate accepts, in tools.json order. */
export const SUPPORTED_EXTENSIONS = Object.freeze([
  'txt', 'md', 'pdf', 'docx', 'pptx', 'xlsx', 'xlsm', 'csv', 'html', 'htm',
  'json', 'yaml', 'yml', 'epub', 'rtf', 'msg', 'ipynb', 'png', 'jpg', 'jpeg',
  'bmp', 'tiff', 'webp', 'mp3', 'wav', 'm4a', 'flac', 'ogg',
])
export const IMAGE_EXTENSIONS = Object.freeze(['png', 'jpg', 'jpeg', 'bmp', 'tiff', 'webp'])
export const AUDIO_EXTENSIONS = Object.freeze(['mp3', 'wav', 'm4a', 'flac', 'ogg'])
/** Upload ceiling, enforced before parse (5 MiB — mirrors the old backend). */
export const MAX_FILE_BYTES = 5 * 1024 * 1024
/** A PDF page with less text than this is treated as a scan → OCR. */
export const PDF_SPARSE_PAGE_CHARS = 200

/**
 * @typedef {Object} ParseResult
 * @property {string} text
 * @property {string[]} warnings
 */

// ── Store contract (§3.5) ───────────────────────────────────────────────────
/**
 * Distance value for the model-facing `score` field: 1 − cos, i.e. the Chroma
 * **cosine** space the retired sidecar actually used.
 *
 * PARENT FIX (2026-10-03): this was frozen as `2 − 2·cos` (squared-L2 for unit
 * vectors), which was wrong on both counts. The retired store was created with
 * `metadata={"hnsw:space": "cosine"}` (`kb-service/main.py:388`), so its distance
 * was `1 − cos ∈ [0,2]`; and the pack's model-facing docs — `tools.json` and
 * `plugin.json`, whose text is unchanged — still say "Chroma cosine distance" and
 * "cite a chunk only when score < 1.2". Under `2 − 2·cos` that same threshold
 * silently becomes `cos > 0.4` instead of `cos > -0.2`, i.e. relevant chunks get
 * dropped. `1 − cos` restores byte-parity and keeps the documented threshold true.
 */
export function chromaCosineScore(cos) {
  return 1 - cos
}

/**
 * @typedef {Object} KbFile
 * @property {string} id
 * @property {string} name
 * @property {string} ext
 * @property {number} size
 * @property {'pending'|'done'|'error'} [status]
 * @property {number} [chunks]
 * @property {string} [error]
 * @property {string} [errorCode]
 * @property {number} [embeddingDone]
 * @property {number} [embeddingTotal]
 * @property {boolean} [preparingAudio]
 * @property {string} [ingestedAt]
 * @property {string} [jobId]
 */

/**
 * @typedef {Object} Kb
 * @property {string} id
 * @property {string} name
 * @property {string} createdAt
 * @property {KbFile[]} files
 * @property {boolean} [needsReimport]
 * @property {string} [needsReimportReason]
 */

/**
 * @typedef {Object} SearchHit
 * @property {string} source  original file name
 * @property {string} tag     always '' (kept for the tool payload shape)
 * @property {string} chunk
 * @property {number} score   1 − cos, same scale as the retired Chroma cosine space
 */

// ── Service contract (§3.9) ─────────────────────────────────────────────────
/**
 * @typedef {Object} IngestJob
 * @property {string} job_id
 * @property {'queued'|'running'|'done'|'failed'} status
 * @property {number} chunks
 * @property {number} done_chunks
 * @property {string|null} error
 * @property {string|null} code
 */

/** Progress event pushed to the renderer (shape unchanged from the Python era). */
/**
 * @typedef {Object} KbProgress
 * @property {string} kbId
 * @property {string} [fileId]
 * @property {string} [name]
 * @property {'uploading'|'preparing-audio'|'embedding'|'done'|'error'} phase
 * @property {number} [current]
 * @property {number} [total]
 * @property {number} [chunks]
 * @property {string} [error]
 * @property {string} [code]
 */

// ── Layout (owned by store/index.mjs) ───────────────────────────────────────
//  <dataRoot>/knowledge/index.json          KB list (unchanged shape)
//  <dataRoot>/knowledge/kb/<kbId>/meta.json per-KB stats (dim/model/dtype/chunks/files)
//  <dataRoot>/knowledge/kb/<kbId>/chunks.jsonl + vectors.bin + vectors.idx.json
//  <dataRoot>/knowledge/originals/<kbId>/<fileId>/<name>   retained uploads (D4)
//  <dataRoot>/knowledge/state/              queue + migration state
// Only store/index.mjs resolves these paths; other lanes must call the store.
