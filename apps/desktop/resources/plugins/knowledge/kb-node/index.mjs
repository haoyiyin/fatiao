// kb-node/index.mjs — the pack-local runtime facade.
//
// This is the ONE module backend.js imports from. Lane entry points are pulled
// in lazily (dynamic import) so this file loads even while a lane is still being
// written, and so a broken module only fails the capability that needs it.
//
// Frozen surface (L0, see docs/plans/kb-node-embedding.md §3.3/§3.5/§3.6):
//   createEmbedder, createCloudEmbedder, parseFile, openStore, createIngestService,
//   KbError, KB_ERROR, constants, vendor.

import { createRequire } from 'node:module'

export * from './types.mjs'
export { KbError, KB_ERROR, KB_ERROR_MESSAGE, kbError, isKbError, asKbError } from './errors.mjs'

const require = createRequire(import.meta.url)

/** The vendored native runtime handle (onnxruntime-node + tokenizers). */
export const vendor = require('./vendor.cjs')

// ── L1 embed ────────────────────────────────────────────────────────────────
/**
 * Local ONNX embedder. @param {{modelDir:string, threads?:number, maxTokens?:number,
 * concurrency?:number, onLog?:(m:string)=>void}} opts @returns {Promise<import('./types.mjs').Embedder>}
 */
export async function createEmbedder(opts) {
  const mod = await import('./embed/index.mjs')
  return mod.createEmbedder(opts)
}

/**
 * OpenAI-compatible cloud embedder (same Embedder shape).
 * @param {{baseUrl?:string, apiKey?:string, model?:string, onLog?:(m:string)=>void}} opts
 */
export async function createCloudEmbedder(opts) {
  const mod = await import('./embed/cloud.mjs')
  return mod.createCloudEmbedder(opts)
}

// ── L2 parse ────────────────────────────────────────────────────────────────
/**
 * Extract plain text from one file. @param {string} absPath
 * @param {{dataRoot?:string, vendorDir?:string, onLog?:(m:string)=>void}} [opts]
 * @returns {Promise<import('./types.mjs').ParseResult>}
 */
export async function parseFile(absPath, opts) {
  const mod = await import('./parse/index.mjs')
  return mod.parseFile(absPath, opts)
}

// ── L3 store ────────────────────────────────────────────────────────────────
/**
 * Open the knowledge store rooted at <dataRoot>/knowledge.
 * @param {{dataRoot:string, onLog?:(m:string)=>void}} opts
 * @returns {Promise<import('./store/index.mjs').Store>}
 */
export async function openStore(opts) {
  const mod = await import('./store/index.mjs')
  return mod.openStore(opts)
}

// ── L4 service ──────────────────────────────────────────────────────────────
/**
 * Ingest queue (single worker, cancel, progress). Dependencies are injected so
 * the service can be exercised without the real embedder/store.
 * @param {{
 *   dataRoot: string,
 *   store: import('./store/index.mjs').Store,
 *   embedder: import('./types.mjs').Embedder,
 *   parseFile: (absPath: string, opts?: object) => Promise<import('./types.mjs').ParseResult>,
 *   onProgress?: (e: import('./types.mjs').KbProgress) => void,
 *   chunk?: (text: string) => string[],
 *   onLog?: (m: string) => void,
 * }} opts
 * @returns {Promise<import('./service/index.mjs').IngestService>}
 */
export async function createIngestService(opts) {
  const mod = await import('./service/index.mjs')
  return mod.createIngestService(opts)
}

// ── L4 high-level facade (store + embed + parse + ingest in one object) ──────
/**
 * Open a ready-to-use knowledge runtime for a data root.
 * @param {{packDir?:string, dataRoot:string, stage?:1|2, config?:object,
 *   onProgress?:(e:object)=>void, onLog?:(m:string)=>void}} opts
 */
export async function createKnowledge(opts) {
  const mod = await import('./service/knowledge.mjs')
  return mod.createKnowledge(opts)
}
