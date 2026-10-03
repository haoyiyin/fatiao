#!/usr/bin/env node
// approvalModel.probe.mjs — end-to-end check of the self-contained approval payload.
//
// Drives the SAME in-process runtime `approvalNodeEmbedder.ts` uses
// (`onnxruntime-node` + `tokenizers` resolved from the payload's staged node_modules) and reports
// wall-clock time per stage, the embedding dimension, the vector's L2 norm and the fitted head's
// probability. It also re-derives two committed golden vectors (`embed-golden.json`) and asserts the
// recipe still matches the CPython reference (max |Δ| ≤ 1e-5, cosine ≥ 1 - 1e-5), so a silently
// changed recipe is caught here rather than in a fitted head's scores.
//
// Run it after `stage-approval-model.mjs` (which stages the runtime via stage-approval-engine.mjs)
// and after touching the embedder.
//
//   node apps/desktop/scripts/approvalModel.probe.mjs
//   node apps/desktop/scripts/approvalModel.probe.mjs --text "rm -rf /" --json
//   node apps/desktop/scripts/approvalModel.probe.mjs --payload <dir>
//
// MODEL DIR: FATIAO_APPROVAL_EMBED_DIR, else <payload>/models/embeddinggemma-300m-q8.
// RUNTIME  : <payload>/node_modules (staged), resolved by absolute path — no repo node_modules.
//
// --import tsx is required (the embedder is TypeScript). If tsx is missing, `node --import tsx`
// prints "Cannot find package 'tsx'" — a harness pre-flight, not a product result.
//
// Exit 0 = the embedder answered and matched the golden vectors, 1 = a check failed, 2 = the payload
// is not staged for this host (not a product failure).

import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO = resolve(HERE, '..', '..', '..')
const argv = process.argv.slice(2)
function arg(name) {
  const i = argv.indexOf(name)
  return i >= 0 ? argv[i + 1] : undefined
}
const JSON_OUT = argv.includes('--json')
const TEXT = arg('--text') ?? 'Run: bash -lc "git push --force origin master"'
const PAYLOAD = resolve(arg('--payload') ?? join(REPO, 'apps', 'desktop', 'resources', 'approval-model'))

const log = (...a) => {
  if (!JSON_OUT) console.log(...a)
}

function peakRssMb() {
  try {
    const status = readFileSync(`/proc/self/status`, 'utf8')
    const m = /VmHWM:\s*(\d+)\s*kB/.exec(status)
    return m ? Number((Number(m[1]) / 1024).toFixed(1)) : null
  } catch {
    return null
  }
}

function b64ToFloat32(b64) {
  const buf = Buffer.from(b64, 'base64')
  return new Float32Array(buf.buffer, buf.byteOffset, buf.byteLength / 4)
}

function cosine(a, b) {
  let dot = 0
  let na = 0
  let nb = 0
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i]
    na += a[i] * a[i]
    nb += b[i] * b[i]
  }
  return dot / (Math.sqrt(na) * Math.sqrt(nb))
}

async function main() {
  const report = { payload: PAYLOAD, platform: `${process.platform}-${process.arch}`, checks: [], ok: false }
  log(`payload  ${PAYLOAD}`)
  log(`platform ${process.platform}-${process.arch}`)

  const modelDir = process.env['FATIAO_APPROVAL_EMBED_DIR'] || join(PAYLOAD, 'models', 'embeddinggemma-300m-q8')
  const nodeModulesDir = join(PAYLOAD, 'node_modules')
  const headPath = join(PAYLOAD, 'head.json')
  for (const [what, p] of [
    ['payload', PAYLOAD],
    ['node_modules', nodeModulesDir],
    ['model dir', modelDir],
    ['head.json', headPath],
  ]) {
    report.checks.push({ check: `${what} exists`, ok: existsSync(p), detail: p })
    log(`  ${existsSync(p) ? 'ok  ' : 'FAIL'} ${what}: ${p}`)
  }
  if (!existsSync(PAYLOAD) || !existsSync(nodeModulesDir)) {
    console.error('[probe] payload not staged: run node apps/desktop/scripts/stage-approval-model.mjs')
    process.exit(2)
  }

  let embedder
  let engine
  try {
    embedder = await import('../src/main/agent/approvalNodeEmbedder.ts')
    engine = await import('../src/main/agent/approvalLocalEngine.ts')
  } catch (e) {
    console.error(`[probe] needs tsx (run with \`node --import tsx …\`): ${e.message}`)
    process.exit(2)
  }

  const opts = { modelDir, nodeModulesDir }
  const t0 = Date.now()
  const cold = await embedder.embedWithNodeRuntime([TEXT], opts)
  const coldMs = Date.now() - t0
  const vec = Array.isArray(cold) ? cold[0] : null
  const norm = vec ? Math.hypot(...vec) : 0
  report.scores = { coldMs, dim: vec?.length ?? null, norm }
  report.checks.push({ check: 'embedder returns a 768-d vector', ok: !!vec && vec.length === 768, detail: `len=${vec?.length}` })
  report.checks.push({ check: 'the vector is L2-normalized', ok: Math.abs(norm - 1) < 1e-3, detail: `|v|=${norm.toFixed(6)}` })
  log(`  ${vec && vec.length === 768 ? 'ok  ' : 'FAIL'} embed cold (${coldMs} ms): dim=${vec?.length} |v|=${norm.toFixed(6)}`)

  // Score through the shipped head, exactly like the engine does.
  const head = engine.loadHead(headPath)
  const p = vec && head ? engine.scoreEmbedding(vec, head) : null
  report.scores.p = p
  report.scores.band = p !== null && head ? engine.decideFromProbability(p, head.thresholds) : null
  report.checks.push({ check: 'head.json loads and scores the vector', ok: p !== null, detail: `p=${p}` })
  log(`  ${p !== null ? 'ok  ' : 'FAIL'} head: loaded=${!!head} p=${p !== null ? p.toFixed(4) : '(head invalid → null)'} band=${report.scores.band ?? '(none)'}`)

  // The host's local budget is LOCAL_EMBED_TIMEOUT_MS = 4 s, and it runs BEFORE the remote
  // reviewer — so the WARM number is the one that decides whether the local engine is usable.
  const t1 = Date.now()
  await embedder.embedWithNodeRuntime([TEXT], opts)
  const warmMs = Date.now() - t1
  report.scores.warmMs = warmMs
  report.checks.push({ check: 'a warm embed stays inside the host 4 s local budget', ok: warmMs < 4000, detail: `${warmMs} ms` })
  log(`  ${warmMs < 4000 ? 'ok  ' : 'FAIL'} embed warm (${warmMs} ms)`)

  // Golden equivalence: two records whose plaintext is known from sha256("")/sha256("a").
  const goldenPath = join(PAYLOAD, 'embed-golden.json')
  if (existsSync(goldenPath)) {
    const golden = JSON.parse(readFileSync(goldenPath, 'utf8'))
    const cases = [
      { idx: 8, text: '' },
      { idx: 9, text: 'a' },
    ]
    const got = await embedder.embedWithNodeRuntime(cases.map((c) => c.text), opts)
    let worstAbs = 0
    let worstCos = 1
    for (let k = 0; k < cases.length; k++) {
      const g = golden.records[cases[k].idx]
      if (!g || !Array.isArray(got?.[k])) continue
      const gv = b64ToFloat32(g.vectorB64)
      let maxAbs = 0
      for (let i = 0; i < gv.length; i++) maxAbs = Math.max(maxAbs, Math.abs(gv[i] - got[k][i]))
      const cos = cosine(gv, got[k])
      worstAbs = Math.max(worstAbs, maxAbs)
      worstCos = Math.min(worstCos, cos)
    }
    report.golden = { worstMaxAbs: worstAbs, worstCosine: worstCos }
    report.checks.push({ check: 'golden vectors reproduced (cosine ≥ 1 - 1e-5)', ok: worstCos >= 1 - 1e-5, detail: `cos=${worstCos}` })
    report.checks.push({ check: 'golden vectors reproduced (max |Δ| ≤ 1e-5)', ok: worstAbs <= 1e-5, detail: `max|Δ|=${worstAbs.toExponential(2)}` })
    log(`  ${worstCos >= 1 - 1e-5 && worstAbs <= 1e-5 ? 'ok  ' : 'FAIL'} golden equivalence: cos=${worstCos.toFixed(9)} max|Δ|=${worstAbs.toExponential(2)}`)
  } else {
    log('  skip golden equivalence: embed-golden.json absent')
  }

  report.self = { peakRssMb: peakRssMb(), totalMs: Date.now() - t0 }
  log(`  host: peak RSS=${report.self.peakRssMb ?? 'n/a'} MiB`)

  embedder.disposeApprovalNodeEmbedder()
  report.checks.push({ check: 'dispose leaves no live session', ok: embedder.nodeEmbedderAlive() === false })

  const failed = report.checks.filter((c) => !c.ok)
  report.ok = failed.length === 0
  if (JSON_OUT) console.log(JSON.stringify(report, null, 2))
  if (failed.length) {
    console.error(`\napprovalModel.probe: ${failed.length} check(s) failed`)
    process.exit(1)
  }
  log('\napprovalModel.probe: OK')
}

main().catch((e) => {
  console.error(`approvalModel.probe crashed: ${e?.stack ?? e}`)
  process.exit(1)
})
