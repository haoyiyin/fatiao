// kb-node/embed/selftest.mjs — one-shot "can this embedder actually run?" probe.
//
// createEmbedder() / createCloudEmbedder() only prove that construction reached a
// return statement: an ONNX session that dies on its first real Run (the macOS
// Electron BFCArena SIGTRAP class this fix targets) still looks "ready" to
// everyone upstream. This module forces exactly one inference — embedQuery(["ping"])
// — and validates the frozen shape contract, so service readiness can mean
// "it ran once", not "it constructed".
//
// Pure: no native import, no I/O, no side effects, never throws. Consumed by
// service/knowledge.mjs (ensureEmbedder) and unit-tested from service.selfcheck.

/** Fixed probe text — short, ASCII, never empty (empty input skips the graph). */
const PROBE_TEXT = 'ping'
/** Unit-norm tolerance: normalizeInPlace already produces exact unit rows; this
 *  only absorbs float32 rounding, not a broken/unnormalized model. */
const NORM_TOLERANCE = 1e-3
const DEFAULT_ERROR_CODE = 'E_KB_EMBED_NOT_READY'

/** L2 norm of an array-like vector. */
function l2(view) {
  let sum = 0
  for (let i = 0; i < view.length; i++) sum += view[i] * view[i]
  return Math.sqrt(sum)
}

/** Fold a failure into the frozen result shape: the original thrown object is
 *  reported verbatim as `error` (a validation failure passes a fresh Error). */
function failure(err) {
  // `err.fatiaoCode || err.code || default` — a validation Error carries neither
  // and therefore reports the generic "not ready" code. `err != null` guards the
  // property reads; a thrown primitive simply falls through to the default.
  const errorCode = (err != null && (err.fatiaoCode || err.code)) || DEFAULT_ERROR_CODE
  return { ok: false, errorCode, error: err }
}

function validationFailure(message) {
  return failure(new Error(message))
}

/**
 * Run one real inference against `embedder` and validate the result contract.
 *
 * @param {import('../types.mjs').Embedder} embedder
 * @returns {Promise<{ok: true} | {ok: false, errorCode: string, error: Error}>}
 */
export async function runEmbedderSelftest(embedder) {
  try {
    const rows = await embedder.embedQuery([PROBE_TEXT])
    if (!Array.isArray(rows) || rows.length !== 1) {
      const n = Array.isArray(rows) ? rows.length : rows === undefined ? 'undefined' : typeof rows
      return validationFailure(`embed selftest: embedQuery returned ${n} rows, expected exactly 1`)
    }
    const row = rows[0]
    if (!row || typeof row.length !== 'number') {
      return validationFailure('embed selftest: embedQuery row is not an array-like vector')
    }
    // dim 0 means "not declared yet" (the cloud embedder learns it on first call,
    // the local one before) — accept the actual row length there, but a declared
    // dim that disagrees with the model is a hard failure.
    const dim = embedder && embedder.dim
    if (Number.isFinite(dim) && dim > 0 && row.length !== dim) {
      return validationFailure(`embed selftest: row dim ${row.length} !== embedder.dim ${dim}`)
    }
    const norm = l2(row)
    if (!(Math.abs(norm - 1) <= NORM_TOLERANCE)) {
      return validationFailure(`embed selftest: row is not a unit vector (L2 norm ${norm})`)
    }
    return { ok: true }
  } catch (err) {
    return failure(err)
  }
}
