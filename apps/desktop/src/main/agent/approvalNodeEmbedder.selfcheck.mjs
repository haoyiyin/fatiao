#!/usr/bin/env node
/**
 * approvalNodeEmbedder selfcheck — the in-process Node embedding backend, plain node (no Electron,
 * no network, no Python). Migrated from the retired `approvalPyWorker.selfcheck.mjs`: the load-bearing
 * assertions there were "the payload is self-contained and never throws" — both survive here, with
 * the node_modules/model paths replaced by the Node runtime's.
 *
 * WHAT THIS LOCKS
 *   1. fail-soft: a missing model dir, a missing/broken node_modules tree, a non-string batch and an
 *      empty batch each produce `null` / `[]` — never a throw. A verdict must fall through, not crash.
 *   2. resolution is LOCAL: the embedder resolves `onnxruntime-node` / `tokenizers` from the
 *      `nodeModulesDir` it is handed, NOT from the repo or app.asar. Proven with a decoy tree whose
 *      package throws a sentinel: a real embed there returns null, which it could not if resolution
 *      had escaped to the working copy.
 *   3. lifecycle: `disposeApprovalNodeEmbedder()` is idempotent, `nodeEmbedderAlive()` reflects state,
 *      and a session can be rebuilt after a dispose.
 *   4. (when the model + staged runtime are present) the recipe reproduces the committed golden
 *      vectors within 1e-5.
 *
 * THE MODEL IS GITIGNORED, so a clean clone has none. Per the repo contract a missing model is an
 * explicit SKIP with a printed reason (never a silent pass): the structural + fail-soft + resolution
 * assertions above still run, and the inference/golden assertions are marked SKIP.
 *
 * Run: node --import tsx apps/desktop/src/main/agent/approvalNodeEmbedder.selfcheck.mjs
 */
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  embedWithNodeRuntime,
  disposeApprovalNodeEmbedder,
  nodeEmbedderAlive,
  poolAndNormalize,
  describeApprovalEmbedder,
  approvalEmbedderTarget,
  onnxRuntimeBindingPath,
  approvalEmbedderLastFailure,
  clearApprovalEmbedderLastFailure,
} from './approvalNodeEmbedder'
import { findApprovalModelDir, approvalModelOnnxDir, loadHead } from './approvalLocalEngine'

let passed = 0
let failed = 0
let skipped = 0
function check(name, cond, detail) {
  if (cond) {
    passed++
    console.log(`  ok   ${name}`)
  } else {
    failed++
    console.log(`  FAIL ${name}${detail ? ` — ${detail}` : ''}`)
  }
}
function skip(name, reason) {
  skipped++
  console.log(`  SKIP ${name} — ${reason}`)
}

function b64ToFloat32(b64) {
  const buf = Buffer.from(b64, 'base64')
  return new Float32Array(buf.buffer, buf.byteOffset, buf.byteLength / 4)
}

const scratch = mkdtempSync(join(tmpdir(), 'fatiao-nodeembedder-'))

try {
  // ── 1. structural ──────────────────────────────────────────────────────────
  check('embedWithNodeRuntime is a function', typeof embedWithNodeRuntime === 'function')
  check('disposeApprovalNodeEmbedder is a function', typeof disposeApprovalNodeEmbedder === 'function')
  check('nodeEmbedderAlive is a function', typeof nodeEmbedderAlive === 'function')
  check('nothing is alive before any embed', nodeEmbedderAlive() === false)

  // ── 2. fail-soft, no modules needed ────────────────────────────────────────
  const empty = await embedWithNodeRuntime([], { modelDir: join(scratch, 'nope') })
  check('an empty batch → [] (not null, not a throw)', Array.isArray(empty) && empty.length === 0, JSON.stringify(empty))

  const nonString = await embedWithNodeRuntime(['ok', 42], { modelDir: join(scratch, 'nope') })
  check('a non-string batch → null', nonString === null, String(nonString))

  const missingModel = await embedWithNodeRuntime(['x'], { modelDir: join(scratch, 'no-model'), nodeModulesDir: join(scratch, 'no-modules') })
  check('a missing model dir → null, never throws', missingModel === null, String(missingModel))

  // A model dir that exists but has no tokenizer/onnx → null (does not reach the module load).
  const bareModel = join(scratch, 'bare-model')
  mkdirSync(bareModel, { recursive: true })
  const bare = await embedWithNodeRuntime(['x'], { modelDir: bareModel, nodeModulesDir: join(scratch, 'no-modules') })
  check('a model dir without tokenizer.json → null', bare === null, String(bare))

  // ── 3. resolution is LOCAL (the decoy tree) ─────────────────────────────────
  // A model dir with the right file NAMES (so the loader proceeds to the module load) and a
  // node_modules whose onnxruntime-node throws a sentinel. If the embedder resolved from anywhere
  // else (the repo's copy is a WORKING onnxruntime-node) it would return vectors; a null here is
  // only possible if the given nodeModulesDir was honoured.
  const decoyModel = join(scratch, 'decoy-model')
  mkdirSync(decoyModel, { recursive: true })
  writeFileSync(join(decoyModel, 'tokenizer.json'), '{}')
  writeFileSync(join(decoyModel, 'model_quantized.onnx'), 'not-onnx')
  const decoyModules = join(scratch, 'decoy-modules')
  for (const name of ['onnxruntime-node', 'tokenizers']) {
    const dir = join(decoyModules, name)
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name, version: '0.0.0', main: 'index.js' }))
    writeFileSync(join(dir, 'index.js'), `throw new Error('DECOY_${name}_LOADED')\n`)
  }
  const decoy = await embedWithNodeRuntime(['x'], { modelDir: decoyModel, nodeModulesDir: decoyModules })
  check(
    'a decoy nodeModulesDir whose package throws → null (proves local resolution, no fallback)',
    decoy === null,
    String(decoy),
  )
  check('the decoy load leaves no live session', nodeEmbedderAlive() === false)

  // A failed load must be REPORTABLE (the whole point of this lane): naming the host triple, the
  // exact binding path tried, and the loader's own error text — never a bare "unavailable".
  const decoyFailure = approvalEmbedderLastFailure()
  check('a failed load records a failure (not silence)', decoyFailure !== null, JSON.stringify(decoyFailure))
  check(
    'the recorded failure names the host triple',
    decoyFailure?.target === `${process.platform}-${process.arch}`,
    JSON.stringify(decoyFailure),
  )
  check(
    'the recorded failure carries the loader error text',
    typeof decoyFailure?.detail === 'string' && decoyFailure.detail.includes('onnxruntime-node'),
    JSON.stringify(decoyFailure),
  )
  check(
    'the recorded failure names the exact binding path it tried',
    typeof decoyFailure?.bindingPath === 'string' &&
      decoyFailure.bindingPath.endsWith(
        join('onnxruntime-node', 'bin', 'napi-v6', process.platform, process.arch, 'onnxruntime_binding.node'),
      ),
    JSON.stringify(decoyFailure),
  )
  clearApprovalEmbedderLastFailure()
  check('clearApprovalEmbedderLastFailure drops the record', approvalEmbedderLastFailure() === null)

  // ── 3b. the synchronous loadability report ─────────────────────────────────
  const hostTarget = approvalEmbedderTarget()
  check('approvalEmbedderTarget is the host triple', hostTarget === `${process.platform}-${process.arch}`, hostTarget)
  const missingStatus = describeApprovalEmbedder({
    modelDir: join(scratch, 'no-model'),
    nodeModulesDir: join(scratch, 'no-modules'),
  })
  check('a missing payload reports available:false', missingStatus.available === false, JSON.stringify(missingStatus))
  check('… and names the host triple', missingStatus.reason.includes(hostTarget), missingStatus.reason)
  check(
    '… and names a path it looked in',
    missingStatus.reason.includes(join(scratch, 'no-model')) || missingStatus.reason.includes(join(scratch, 'no-modules')),
    missingStatus.reason,
  )
  check(
    'the reported binding path is the exact one onnxruntime-node will require',
    missingStatus.bindingPath ===
      join(scratch, 'no-modules', 'onnxruntime-node', 'bin', 'napi-v6', process.platform, process.arch, 'onnxruntime_binding.node'),
    missingStatus.bindingPath,
  )
  check(
    'onnxRuntimeBindingPath agrees with describeApprovalEmbedder',
    onnxRuntimeBindingPath(join(scratch, 'no-modules')) === missingStatus.bindingPath,
  )
  // A runtime whose packages exist but whose HOST slice was never staged (the arm/mac failure mode).
  const noHostSlice = join(scratch, 'no-host-slice')
  for (const pkg of ['onnxruntime-node', 'tokenizers']) {
    mkdirSync(join(noHostSlice, pkg), { recursive: true })
    writeFileSync(join(noHostSlice, pkg, 'package.json'), '{}')
  }
  const noSlice = describeApprovalEmbedder({ modelDir: decoyModel, nodeModulesDir: noHostSlice })
  check('a present runtime with no host slice reports available:false', noSlice.available === false, JSON.stringify(noSlice))
  check('… and names the exact binding path', noSlice.reason.includes(noSlice.bindingPath), noSlice.reason)
  check(
    '… and the binding path is under the host triple dir',
    noSlice.bindingPath.includes(join('napi-v6', process.platform, process.arch)),
    noSlice.bindingPath,
  )

  // An EMPTY nodeModulesDir → the module cannot resolve at all → null.
  const emptyModules = join(scratch, 'empty-modules')
  mkdirSync(emptyModules, { recursive: true })
  const unresolved = await embedWithNodeRuntime(['x'], { modelDir: decoyModel, nodeModulesDir: emptyModules })
  check('an empty nodeModulesDir → null (unresolvable module)', unresolved === null, String(unresolved))

  // ── 4. lifecycle ───────────────────────────────────────────────────────────
  let disposeThrew = false
  try {
    disposeApprovalNodeEmbedder()
    disposeApprovalNodeEmbedder() // idempotent
  } catch {
    disposeThrew = true
  }
  check('dispose is idempotent and never throws', !disposeThrew)
  check('dispose on an empty state leaves it not alive', nodeEmbedderAlive() === false)

  // ── 5. real inference + golden equivalence (SKIP when the model is absent) ──
  const payload = findApprovalModelDir()
  const modelDir = payload ? approvalModelOnnxDir(payload) : null
  const nodeModulesDir = payload ? join(payload, 'node_modules') : null
  const modelPresent = !!modelDir && existsSync(join(modelDir, 'tokenizer.json')) && existsSync(join(modelDir, 'model_quantized.onnx'))
  const runtimePresent = !!nodeModulesDir && existsSync(join(nodeModulesDir, 'onnxruntime-node', 'package.json')) && existsSync(join(nodeModulesDir, 'tokenizers', 'package.json'))

  if (!modelPresent || !runtimePresent) {
    const why = !modelPresent ? 'the EmbeddingGemma model is gitignored and not staged' : 'the Node runtime is not staged under resources/approval-model/node_modules'
    skip('real inference + golden equivalence', `${why} (run: node apps/desktop/scripts/stage-approval-model.mjs)`)
  } else {
    const opts = { modelDir, nodeModulesDir }
    const vectors = await embedWithNodeRuntime(['hello world'], opts)
    check('a real embed returns one 768-d row', Array.isArray(vectors) && vectors.length === 1 && vectors[0].length === 768, `got ${Array.isArray(vectors) ? vectors.length : vectors}`)
    check('a session is parked after a successful embed', nodeEmbedderAlive() === true)

    const norm = vectors && vectors[0] ? Math.hypot(...vectors[0]) : 0
    check('the vector is L2-normalized', Math.abs(norm - 1) < 1e-3, `|v|=${norm.toFixed(6)}`)

    // The loadability report the lane's acceptance asks for: available / reason / dim / headLoaded /
    // cold+warm ms. Printed unconditionally so a real run's numbers land in the raw output.
    {
      disposeApprovalNodeEmbedder()
      const tCold = Date.now()
      const coldVectors = await embedWithNodeRuntime(['hello world'], opts)
      const coldMs = Date.now() - tCold
      const tWarm = Date.now()
      await embedWithNodeRuntime(['hello world'], opts)
      const warmMs = Date.now() - tWarm
      const status = describeApprovalEmbedder(opts)
      const headLoaded = loadHead(join(payload, 'head.json')) !== null
      console.log(
        `  report ${JSON.stringify({
          available: status.available,
          reason: status.reason,
          target: status.target,
          dim: coldVectors?.[0]?.length ?? null,
          headLoaded,
          coldMs,
          warmMs,
        })}`,
      )
      check('loadability report: the host slice is available', status.available === true, status.reason)
    }

    // Golden records 8/9 are the only ones whose plaintext is recoverable (sha256("") / sha256("a")).
    const goldenPath = payload ? join(payload, 'embed-golden.json') : null
    if (goldenPath && existsSync(goldenPath)) {
      const golden = JSON.parse(readFileSync(goldenPath, 'utf8'))
      // Every record carries its own `text` — the source string its vector was generated from — so the
      // whole golden set is exercised. Checking a degenerate pair ('' / 'a') is not equivalence: it
      // cannot see truncation, long prompts, or anything the real approval states actually look like.
      const cases = golden.records
        .map((r, idx) => ({ idx, text: r.text }))
        .filter((c) => typeof c.text === 'string')
      if (cases.length === 0) cases.push({ idx: 8, text: '' }, { idx: 9, text: 'a' })
      const got = await embedWithNodeRuntime(cases.map((c) => c.text), opts)
      let worstAbs = 0
      let worstCos = 1
      let ok = Array.isArray(got)
      if (ok) {
        for (let k = 0; k < cases.length; k++) {
          const g = golden.records[cases[k].idx]
          if (!g || !Array.isArray(got[k])) {
            ok = false
            continue
          }
          const gv = b64ToFloat32(g.vectorB64)
          let dot = 0
          let na = 0
          let nb = 0
          let maxAbs = 0
          for (let i = 0; i < gv.length; i++) {
            maxAbs = Math.max(maxAbs, Math.abs(gv[i] - got[k][i]))
            dot += gv[i] * got[k][i]
            na += gv[i] * gv[i]
            nb += got[k][i] * got[k][i]
          }
          worstAbs = Math.max(worstAbs, maxAbs)
          worstCos = Math.min(worstCos, dot / (Math.sqrt(na) * Math.sqrt(nb)))
        }
      }
      check('golden vectors reproduced: cosine ≥ 1 - 1e-5', ok && worstCos >= 1 - 1e-5, `cos=${worstCos}`)
      check('golden vectors reproduced: max |Δ| ≤ 1e-5', ok && worstAbs <= 1e-5, `max|Δ|=${worstAbs.toExponential(2)}`)
      console.log(`  golden: cos=${worstCos} max|Δ|=${worstAbs.toExponential(2)} (cases=${cases.length})`)
    } else {
      skip('golden equivalence', 'embed-golden.json is absent')
    }

    // Rebuild after dispose.
    disposeApprovalNodeEmbedder()
    check('dispose drops the parked session', nodeEmbedderAlive() === false)
    const rebuilt = await embedWithNodeRuntime(['hello world'], opts)
    check('a session is rebuilt after dispose', Array.isArray(rebuilt) && rebuilt[0].length === 768 && nodeEmbedderAlive() === true, `alive=${nodeEmbedderAlive()}`)
  }

  disposeApprovalNodeEmbedder()
} finally {
  disposeApprovalNodeEmbedder()
  rmSync(scratch, { recursive: true, force: true })
}

// ── Synthetic-tensor coverage for the mean-pool fallback ─────────────────────────────────────────
// The payload graph exposes `sentence_embedding`, so the mean-pool branch never runs against the
// shipped model and the golden vectors cannot reach it. Hand-computed expectations are what force
// the mask weight AND the L2 step to stay honest.
{
  const H = 2
  const L = 3
  const N = 2
  const data = new Float32Array([
    1, 0, 0, 3, 9, 9, // row 0: (1,0),(0,3) kept — (9,9) masked away
    1, 2, 5, 5, 7, 7, // row 1: (1,2) kept — the rest masked away
  ])
  const mask = BigInt64Array.from([1n, 1n, 0n, 1n, 0n, 0n])
  const got = poolAndNormalize(
    { last_hidden_state: { type: 'float32', data, dims: [N, L, H] } },
    ['last_hidden_state'],
    mask,
    [N, L],
  )
  // row 0 masked mean = (0.5, 1.5) -> unit (0.31622777, 0.94868330)
  // row 1 masked mean = (1, 2)     -> unit (0.44721360, 0.89442719)
  const want = [
    [0.31622776601683794, 0.9486832980505138],
    [0.4472135954999579, 0.8944271909999159],
  ]
  const close = (a, b) => Math.abs(a - b) <= 1e-5
  check(
    'fallback: mask-weighted mean + L2 (synthetic tensor)',
    got.length === N && got.every((row, i) => row.length === H && row.every((v, h) => close(v, want[i][h]))),
    `got=${JSON.stringify(got)}`,
  )
  // A dropped mask breaks the direction: unmasked row 0 would unit-normalize to (0.64018, 0.76822).
  check(
    'fallback: rows come out unit-length',
    got.every((row) => close(Math.hypot(...row), 1)),
    `norms=${got.map((r) => Math.hypot(...r).toFixed(5)).join(',')}`,
  )
  // The sentence_embedding branch ignores the mask — it is used verbatim.
  const withSentence = poolAndNormalize(
    { sentence_embedding: { type: 'float32', data: new Float32Array([3, 4]), dims: [1, H] } },
    ['last_hidden_state', 'sentence_embedding'],
    mask,
    [1, 1],
  )
  check(
    'sentence_embedding is used verbatim (mask ignored)',
    withSentence.length === 1 && close(withSentence[0][0], 0.6) && close(withSentence[0][1], 0.8),
    `got=${JSON.stringify(withSentence)}`,
  )
}

console.log(`\n${passed} passed, ${failed} failed${skipped ? `, ${skipped} skipped` : ''}`)
// `process.exitCode`, never `process.exit()`: this suite dlopens the ONNX native in-process, and on
// darwin an explicit exit while libc++ mutexes are still held aborts (SIGABRT / exit 134) — every
// assertion passes and the gate still reports red. Setting the code and letting node wind down is clean.
process.exitCode = failed ? 1 : 0
