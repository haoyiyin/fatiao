#!/usr/bin/env node
// approvalModel.probe.mjs — end-to-end check of the self-contained approval payload.
//
// Spawns `resources/approval-model/embed_worker.py` EXACTLY the way
// `src/main/agent/approvalPyWorker.ts` does (one JSONL request per line on stdin, one JSON reply per
// line on stdout) and drives the two ops the host uses:
//
//   status → is the payload ready (deps import, model + tokenizer on disk, head parses)?
//   score  → ONE round trip: the embedding + the fitted head's logit/p/band
//
// It reports wall-clock time per op, the ONNX dimension, the vector's L2 norm and the worker's peak
// RSS, and exits non-zero on a malformed reply. Run it after `stage-approval-model.mjs` and after
// touching `embed_worker.py`.
//
//   node apps/desktop/scripts/approvalModel.probe.mjs
//   node apps/desktop/scripts/approvalModel.probe.mjs --text "rm -rf /" --json
//   node apps/desktop/scripts/approvalModel.probe.mjs --payload <dir>
//
// INTERPRETER RESOLUTION (mirrors approvalPyWorker.ts, in the same order):
//   1. FATIAO_APPROVAL_PYTHON — the DEVELOPER escape hatch. The shipped payload covers
//      darwin-arm64/win32-x64/win32-arm64 and has no Linux build, so on the Linux dev box this is
//      the only way to exercise the worker; it must point at an interpreter that has
//      numpy+onnxruntime+tokenizers (e.g. an existing app venv). Nothing sets it by default.
//   2. <dataRoot>/approval/runtime/venv — built from OUR bundled CPython + wheels by
//      ensureApprovalEnv (FATIAO_APPROVAL_ALLOW_INSTALL=1).
//
// MODEL DIR: FATIAO_APPROVAL_EMBED_DIR, else <payload>/models/embeddinggemma-300m-q8.
//
// Exit 0 = the worker answered status + score correctly, 1 = it did not, 2 = no interpreter/payload
// for this platform (not a failure of the payload).

import { spawn } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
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

function dataRoot() {
  if (process.env.FATIAO_DATA_ROOT) return process.env.FATIAO_DATA_ROOT
  if (process.platform === 'win32') return join(process.env.APPDATA || homedir(), 'Fatiao')
  if (process.platform === 'darwin') return join(homedir(), 'Library', 'Application Support', 'Fatiao')
  return join(homedir(), '.config', 'Fatiao')
}

function venvPython(dir) {
  return process.platform === 'win32'
    ? [join(dir, 'Scripts', 'python.exe')]
    : [join(dir, 'bin', 'python3'), join(dir, 'bin', 'python')]
}

function resolvePython() {
  const env = process.env.FATIAO_APPROVAL_PYTHON
  if (env && existsSync(env)) return { python: env, via: 'FATIAO_APPROVAL_PYTHON (dev escape hatch)' }
  for (const p of venvPython(join(dataRoot(), 'approval', 'runtime', 'venv'))) {
    if (existsSync(p)) return { python: p, via: 'approval/runtime/venv (built from this payload)' }
  }
  return null
}

const log = (...a) => {
  if (!JSON_OUT) console.log(...a)
}

function peakRssKb(pid) {
  try {
    const status = readFileSync(`/proc/${pid}/status`, 'utf8')
    const m = /VmHWM:\s*(\d+)\s*kB/.exec(status)
    return m ? Number(m[1]) : null
  } catch {
    return null // not Linux, or the process already exited
  }
}

async function main() {
  const report = { payload: PAYLOAD, platform: `${process.platform}-${process.arch}`, checks: [], ok: false }
  log(`payload  ${PAYLOAD}`)
  log(`platform ${process.platform}-${process.arch}`)

  if (!existsSync(PAYLOAD)) {
    console.error(`[probe] payload directory not staged: ${PAYLOAD}\n        run: node apps/desktop/scripts/stage-approval-model.mjs`)
    process.exit(1)
  }
  const script = join(PAYLOAD, 'embed_worker.py')
  const modelDir = process.env.FATIAO_APPROVAL_EMBED_DIR || join(PAYLOAD, 'models', 'embeddinggemma-300m-q8')
  const head = join(PAYLOAD, 'head.json')
  for (const [what, p] of [['embed_worker.py', script], ['model dir', modelDir], ['head.json', head]]) {
    report.checks.push({ check: `${what} exists`, ok: existsSync(p), detail: p })
    log(`  ${existsSync(p) ? 'ok  ' : 'FAIL'} ${what}: ${p}`)
  }

  const py = resolvePython()
  if (!py) {
    console.error(
      `[probe] no interpreter: this platform (${process.platform}-${process.arch}) has no bundled payload\n` +
        '        build, and no approval venv exists yet. On a dev box set\n' +
        '        FATIAO_APPROVAL_PYTHON=<an interpreter with numpy+onnxruntime+tokenizers>.',
    )
    process.exit(2)
  }
  log(`python   ${py.python}\n         (${py.via})`)

  const env = {
    ...process.env,
    PYTHONUNBUFFERED: '1',
    PYTHONIOENCODING: 'utf-8',
  }
  log(`embed dir ${modelDir}${process.env.FATIAO_APPROVAL_EMBED_DIR ? ' (from FATIAO_APPROVAL_EMBED_DIR)' : ' (worker default: <payload>/models/…)'}`)
  const t0 = Date.now()
  const child = spawn(py.python, [script], { cwd: PAYLOAD, env, windowsHide: true })
  let buf = ''
  const waiters = new Map()
  let seq = 0
  let stderr = ''
  child.stdout.setEncoding('utf-8')
  child.stdout.on('data', (chunk) => {
    buf += chunk
    let i
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim()
      buf = buf.slice(i + 1)
      if (!line) continue
      let msg
      try {
        msg = JSON.parse(line)
      } catch {
        continue
      }
      const w = waiters.get(msg.id)
      if (!w) continue
      waiters.delete(msg.id)
      if (msg.ok) w.resolve(msg.value)
      else w.reject(new Error(String(msg.error)))
    }
  })
  child.stderr.on('data', (b) => {
    stderr += String(b).slice(-2000)
  })
  const call = (op, args) =>
    new Promise((res, rej) => {
      const id = ++seq
      const timer = setTimeout(() => {
        waiters.delete(id)
        rej(new Error(`${op} timed out`))
      }, 120_000)
      waiters.set(id, { resolve: (v) => (clearTimeout(timer), res(v)), reject: (e) => (clearTimeout(timer), rej(e)) })
      child.stdin.write(JSON.stringify({ id, op, args }) + '\n')
    })

  const timed = async (op, args) => {
    const t = Date.now()
    const value = await call(op, args)
    return { value, ms: Date.now() - t }
  }

  try {
    const status = await timed('status')
    report.checks.push({ check: 'status.ready', ok: status.value.ready === true, detail: JSON.stringify(status.value) })
    log(`  ${status.value.ready ? 'ok  ' : 'FAIL'} status (${status.ms} ms): ${JSON.stringify(status.value)}`)
    // The payload must resolve its model from ITS OWN directory (no repo / plugin path involved).
    report.checks.push({
      check: 'the worker resolves the model from its own directory',
      ok: resolve(status.value.modelDir) === resolve(modelDir),
      detail: status.value.modelDir,
    })
    if (!status.value.ready) {
      report.checks.push({ check: 'status.error', ok: false, detail: status.value.error || status.value.headError || 'unknown' })
    }

    const ping = await timed('ping')
    report.checks.push({ check: 'ping', ok: ping.value?.pong === true })
    log(`  ${ping.value?.pong ? 'ok  ' : 'FAIL'} ping (${ping.ms} ms)`)

    const scored = await timed('score', { texts: [TEXT] })
    const v = scored.value
    const vec = Array.isArray(v?.vectors) ? v.vectors[0] : null
    const norm = vec ? Math.sqrt(vec.reduce((s, x) => s + x * x, 0)) : 0
    const score = Array.isArray(v?.scores) ? v.scores[0] : null
    report.scores = { coldMs: scored.ms, dim: v?.dim, head: v?.head, score }
    report.checks.push({ check: 'score returns a vector of the head/ONNX dimension', ok: !!vec && vec.length === 768, detail: `len=${vec?.length}` })
    report.checks.push({ check: 'the vector is L2-normalized', ok: Math.abs(norm - 1) < 1e-3, detail: `|v|=${norm.toFixed(6)}` })
    report.checks.push({ check: 'score reports the head state', ok: v?.head !== undefined && v?.head !== null })
    log(`  ${vec && vec.length === 768 ? 'ok  ' : 'FAIL'} score cold (${scored.ms} ms): dim=${v?.dim} |v|=${norm.toFixed(6)}`)
    log(`         head: loaded=${v?.head?.loaded} embedDim=${v?.head?.embedDim} error=${v?.head?.error ?? 'none'}`)
    log(`         p=${score ? score.p.toFixed(4) : '(head invalid → null)'} band=${score ? score.band : '(none)'}`)

    // The host's local budget is LOCAL_EMBED_TIMEOUT_MS = 4 s, and it runs BEFORE the remote
    // reviewer — so the WARM number is the one that decides whether the local engine is usable.
    const warm = await timed('score', { texts: [TEXT] })
    report.scores.warmMs = warm.ms
    report.checks.push({ check: 'a warm score stays inside the host 4 s local budget', ok: warm.ms < 4000, detail: `${warm.ms} ms` })
    log(`  ${warm.ms < 4000 ? 'ok  ' : 'FAIL'} score warm (${warm.ms} ms)`)
  } catch (e) {
    report.checks.push({ check: 'worker call', ok: false, detail: String(e.message) })
    log(`  FAIL ${e.message}`)
    if (stderr) log(`       stderr: ${stderr.slice(-400)}`)
  }

  const rss = peakRssKb(child.pid)
  report.worker = { pid: child.pid, peakRssMb: rss ? Number((rss / 1024).toFixed(1)) : null, totalMs: Date.now() - t0 }
  log(`  worker: pid=${child.pid} peak RSS=${rss ? (rss / 1024).toFixed(1) + ' MiB' : 'n/a'} total=${Date.now() - t0} ms`)

  child.kill()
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
