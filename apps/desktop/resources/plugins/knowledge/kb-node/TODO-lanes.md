# kb-node lane contract (L0 frozen)

Source of truth for the rewrite: `docs/plans/kb-node-embedding.md`.
This file is the **interface freeze** every lane codes against. Changing a name or
shape here is a cross-lane break — coordinate before doing it.

## File ownership (mutually exclusive; do not edit another lane's files)

| Lane | Owns |
|---|---|
| L1 embed | `kb-node/embed/**` |
| L2 parse | `kb-node/parse/**` |
| L3 store | `kb-node/store/**` |
| L4 service + backend | `backend.js`, `kb-node/service/**`, `plugin.json`, `options.json`, `locales.json`, `ui/client.js`, `askScope.selfcheck.mjs`, `kbTools.selfcheck.mjs`, `parseEmbedConfig.selfcheck.mjs` |
| L5 packaging | `apps/desktop/scripts/stage-kb-node/**` (new), `apps/desktop/scripts/kbBootstrap.selfcheck.mjs`, `apps/desktop/scripts/pluginPacks.selfcheck.mjs`, `apps/desktop/scripts/kbFresh.probe.mjs`, `.gitignore`, `apps/desktop/resources/plugins/knowledge/scripts/**` |
| L6 (parent) | delete `kb-service/**`, `wheels/**`, `runtime/**`, `models/**`; `AGENTS.md`; this repo's `docs/plans/**` |

L0 (done by the parent, already on disk): `kb-node/types.mjs`, `kb-node/errors.mjs`,
`kb-node/index.mjs`, `kb-node/vendor.cjs`, `kb-node/contract.selfcheck.mjs`, this file.

## Hard rules

- Pure plugin: no import of host modules (`pluginRuntime`, `artifact/*`, host TS).
  Only `node:*` + pack-relative paths + `kb-node/vendor.cjs` for native code.
- `backend.js` must not contain `python` / `uvicorn` / `venv` / `pip` /
  `python-build-standalone` literals and must not `child_process.spawn` anything.
  **Update 2026-10-04:** the runtime no longer runs on the host main thread. ONNX Run,
  `parseFile` and `splitText` are CPU-bound and froze the whole Electron main process,
  so the KB runtime now lives in a dedicated child process
  (`kb-node/worker/main.mjs`). The **only** sanctioned spawn site is
  `kb-node/worker/client.mjs`; it launches the child with `process.execPath` +
  `ELECTRON_RUN_AS_NODE=1`, no `shell:true`, and never python/pip. `backend.js` still
  must not spawn — it reaches the child through `openRemoteKnowledge()`.
  `apps/desktop/scripts/kbBootstrap.selfcheck.mjs` enforces both halves.
- Selfchecks: plain `node`, no framework, paths from `import.meta.url`
  (**never `process.cwd()`**), exit non-zero on failure.
- Never `require`/import the host `node_modules` copy of onnxruntime-node/tokenizers.

## L0 frozen API

```js
// kb-node/vendor.cjs (CJS)
loadOrt() -> onnxruntime-node   // throws E_KB_EMBED_NOT_READY when vendor/ is short
loadTokenizers() -> tokenizers
requireVendor(name) / vendorStatus() / vendorDir / packRoot
```

```js
// kb-node/index.mjs (ESM, all factories are async)
createEmbedder({ modelDir, threads?, maxTokens?, concurrency?, onLog? }) -> Promise<Embedder>
createCloudEmbedder({ baseUrl?, apiKey?, model?, onLog? })               -> Promise<Embedder>
parseFile(absPath, { dataRoot?, vendorDir?, onLog? }?)                   -> Promise<{ text, warnings }>
openStore({ dataRoot, onLog? })                                          -> Promise<Store>
createIngestService({ dataRoot, store, embedder, parseFile, onProgress?, chunk?, onLog? })
                                                                         -> Promise<IngestService>
```

`Embedder` = `{ dim, profile, embedQuery(texts), embedDocs(texts), stats(), dispose() }`
with `stats()` reporting `{ runtime:'node', model, dtype, batchLimit, batches, maxBatch, encodes, loadMs }`.

### L1 `kb-node/embed/index.mjs`

- `createEmbedder(opts)` per §3.3. Merge ceiling = `opts.concurrency` ??
  `FATIAO_KB_EMBED_CONCURRENCY` ?? 16, clamped 1..16; `1` disables merging.
- Exactly one `Run` at a time (a run lock covers the merge-disabled inline path too).
  Queries (`embedQuery`, priority 0) are served before docs and never share a batch
  with them. Output rows are always unit vectors.
- Pooling by profile: `sentence_embedding` | `last_token` | `mean`.
- `queryPrefix` applies to `embedQuery` only; `docSuffix` to `embedDocs` only.
- Profiles live in `kb-node/embed/profiles/<id>.json`; `<modelDir>/profile.json`
  wins when present (stage script copies it there too).
- **Phase 0 finding (do not regress):** the EmbeddingGemma graph segfaults the
  whole process when a left-padded Run follows any earlier Run on the same session
  (`sentence_embedding` specialization). Gemma profile **must** use `padSide:'right'`
  and every lane selfcheck that loads gemma must do several sequential Runs.
- L2/L5 own the mmap-free load: pass `graphOptimizationLevel:'all'`,
  `executionProviders:['cpu']`, `intraOpNumThreads` = `threads ?? min(4, cpus)`.

### L2 `kb-node/parse/index.mjs`

- `parseFile(absPath, opts)` → `{ text, warnings }`, throwing `KbError` with
  `E_KB_UNSUPPORTED_FORMAT` / `E_KB_PARSE_FAILED` / `E_KB_TESSERACT_FAILED` /
  `E_KB_AUDIO_UNAVAILABLE` (see `kb-node/errors.mjs`).
- Extension table = `SUPPORTED_EXTENSIONS` from `kb-node/types.mjs` (all 28 must work).
- Text decode fallback: utf-8 → gb18030 → replace.
- PDF: text first; sparse pages (`< PDF_SPARSE_PAGE_CHARS` per page or a small total)
  → rasterize + OCR. Images → OCR. Audio → transcribe, result text = `[<lang>] <text>`.
- OCR/audio payloads are read from `<pack>/vendor/ocr` and `<pack>/vendor/whisper`
  through `opts.vendorDir` when the caller passes it; default to `kb-node/vendor`.
- A missing/unusable OCR or audio payload must be an explicit `KbError`, never a
  silent empty string.

### L3 `kb-node/store/index.mjs`

```js
openStore({ dataRoot, onLog? }) -> Promise<Store>
Store = {
  list(): Kb[]                                  // index.json order, files[]
  get(id): Kb|undefined
  create(name): Kb                              // throws E_KB_DUPLICATE_NAME
  rename(id, name): Kb|undefined                // undefined when id missing
  remove(id): boolean                           // index + kb/<id> + originals/<id>
  addFile(kbId, { id, name, ext, size }): KbFile|undefined
  updateFile(kbId, fileId, patch): KbFile|undefined
  removeFile(kbId, fileId): KbFile|undefined
  files(kbId): KbFile[]
  isIngested(kbId): boolean
  names(ids): Array<{ id, name }>
  saveOriginal(kbId, fileId, name, srcPath): string        // abs path under originals/
  originalPath(kbId, fileId): string|null
  removeOriginals(kbId, fileId): void
  writeChunks({ kbId, fileId, source, texts, vectors, dim, model, dtype }): void
  deleteChunks(kbId, source): number
  chunkCount(kbId): number
  meta(kbId): { dim, model, dtype, chunks, files }|null
  search({ kbIds, queryVectors, limit }): SearchHit[]      // score = 1 - cos
  needsReimport(): Kb[]
  markNeedsReimport(kbId, reason): void
  migrate({ rebuild }): Promise<{ rebuilt: Kb[], needsReimport: Kb[] }>
  flush(): void
  close(): void
}
```

- On-disk layout per §3.5. `chunks.jsonl` and `vectors.bin` share row order;
  `vectors.idx.json` carries `{ dim, dtype, count, bytesPerRow }`.
- **No vectors are invented.** An old KB that has `index.json` entries but no
  `meta.json` and no `originals/` is marked `needsReimport:true` and is excluded
  from `search` — it must never return fake scores.
- `search` is brute-force cosine over the requested kbs, sorted by ascending score,
  capped at `limit`; `score = 1 - cos` — the same space the retired code used
  (Chroma collections created with `hnsw:space:'cosine'`, whose distance is `1 - cos`), so
  the pack's documented "cite only when score < 1.2" threshold keeps its meaning.
  (This was first frozen here as `2 - 2*cos`; the parent corrected it on 2026-10-03 —
  see `kb-node/types.mjs`.)

### L4 `kb-node/service/index.mjs` + `backend.js`

```js
createIngestService({ dataRoot, store, embedder, parseFile, onProgress?, chunk?, onLog? })
IngestService = {
  enqueue({ kbId, fileId, name, absPath }): Promise<{ jobId, chunks }>  // throws KbError on parse failure
  cancelFile(kbId, fileName): void
  cancelKb(kbId): void
  getJob(jobId): IngestJob|undefined
  counts(): { queued, running }
  stats(): object
  dispose(): void
}
```

- Single worker, FIFO, `cancel_file`/`cancel_kb` semantics preserved; a cancelled
  job must delete its partial chunks and never publish `done`.
- `chunk` defaults to `splitText` from `kb-node/service/chunk.mjs` (port of
  `kb-service/chunker.py`; adaptive chunk size 2000..8000, ~100 target chunks,
  overlap `min(200, size/6)`, recursive separator split).
- `backend.js` keeps its external surface byte-compatible: the two tools
  (`plugin.knowledge.kb`, `plugin.knowledge.ask`), the 9 `knowledge:*` IPC
  channels, the registered service names, `knowledge:progress` payload shape, and
  the `register(bridge)` / `dispose()` exports. `tools.json` is unchanged.
- Readiness replaces the sidecar state machine: `knowledge:status` reports
  `{ state, modelsReady, error, errorCode }`; the payload shape is unchanged except
  for the added `errorCode` (the renderer localizes `kb.err.<errorCode>`). The
  runtime executes in the worker child, not on the host main thread.
- D6 self-heal: a `knowledge:status` poll on `state==='failed'` also kicks one
  fire-and-forget readiness retry (dispose + recreate the child, then
  `ensureReady`), at most once per 30s and never concurrently. A deterministic
  config failure (`E_KB_EMBED_CLOUD`) is never retried.

## Phase 0 findings (evidence: docs/plans/kb-node-vendor-spike.md, kb-ocr-spike.md, kb-audio-spike.md)

1. `vendor.cjs` loading works (scoped `Module._resolveFilename` rewrite).
2. EmbeddingGemma must be right-padded; left padding crashes the process.
3. Qwen3-q4 needs `position_ids` + 56 empty `past_key_values.*` float32 tensors;
   model-card error ≈ 0.0936 (dim 1024).
   **RETIRED 2026-10-03:** the Qwen3 profile was never validated on a real machine and it
   doubled the payload (883 MB), so the model, its 5 pins and the stage switch are gone.
   This finding is kept as the record of what made it reachable on linux-x64 only.
