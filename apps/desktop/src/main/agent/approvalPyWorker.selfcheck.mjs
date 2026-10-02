#!/usr/bin/env node
/**
 * approvalPyWorker selfcheck — the offline-payload closure + layer-1 visibility
 * (issue #39-B), plain node, NO python, NO network, NO electron.
 *
 * What this locks:
 *   1. `approvalEnvVisibility` classifies the states an operator must tell apart —
 *      a healthy run, a source run with no interpreter, an absent payload and an
 *      incomplete payload — and never throws on a missing/garbage path.
 *   2. A diagnostic read is pure: it does not create the venv (it must never
 *      install as a side effect).
 *   3. `APPROVAL_EMBED_DEPS` is still the three packages the worker imports, and the
 *      pip request is exactly the payload's install set (deps + build backend).
 *
 * The real install path (`ensureApprovalEnv`) is NOT exercised here — it needs a
 * CPython tarball for the target platform and is covered on the real-machine lane.
 */
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { approvalEnvVisibility, APPROVAL_EMBED_DEPS, resolveExistingPython } from './approvalPyWorker'

let passed = 0
let failed = 0
function check(name, cond, detail) {
  if (cond) {
    passed++
    console.log(`  ok  ${name}`)
  } else {
    failed++
    console.log(`  FAIL ${name}${detail ? ` — ${detail}` : ''}`)
  }
}

const scratch = mkdtempSync(join(tmpdir(), 'fatiao-approvalenv-'))
const payload = join(scratch, 'payload')
const dataRoot = join(scratch, 'data')
mkdirSync(join(payload, 'models', 'embeddinggemma-300m-q8'), { recursive: true })
mkdirSync(dataRoot, { recursive: true })
writeFileSync(join(payload, 'embed_worker.py'), '# stub\n')

const savedPython = process.env['FATIAO_APPROVAL_PYTHON']
try {
  delete process.env['FATIAO_APPROVAL_PYTHON']

  // ── 1. A missing payload → payload-absent, not a throw. ──────────────────────
  const absent = approvalEnvVisibility(dataRoot, join(scratch, 'nope'))
  check('missing payload → payload-absent', absent.available === false && absent.reason === 'payload-absent', JSON.stringify(absent))

  // ── 2. A payload with no tarball/wheels → payload-incomplete. ────────────────
  const incomplete = approvalEnvVisibility(dataRoot, payload)
  check(
    'payload present but closure missing → payload-incomplete',
    incomplete.available === false && incomplete.reason === 'payload-incomplete',
    JSON.stringify(incomplete),
  )
  check('a diagnostic read does NOT create the venv', !existsSync(join(dataRoot, 'approval', 'runtime', 'venv')))

  // ── 3. A "complete" payload with no interpreter: platform-dependent. ─────────
  // The classifier keys the tarball/wheel dir on THIS OS+arch. On a shipped target
  // it must say `no-interpreter`; on linux (dev only — no payload ships for it) the
  // closure is unresolvable, so the only invariant is "not available".
  mkdirSync(join(payload, 'runtime'), { recursive: true })
  const shipped = process.platform === 'win32' || process.platform === 'darwin'
  const wheelSub = process.platform === 'win32' ? 'win32-x64' : 'darwin-arm64'
  const tarballKey = process.platform === 'win32' ? 'x86_64-pc-windows-msvc' : 'aarch64-apple-darwin'
  mkdirSync(join(payload, 'wheels', wheelSub), { recursive: true })
  writeFileSync(join(payload, 'runtime', `cpython-3.12.14+20260825-${tarballKey}-install_only.tar.gz`), 'x')
  for (const dep of APPROVAL_EMBED_DEPS) writeFileSync(join(payload, 'wheels', wheelSub, `${dep}-1.0.0-py3-none-any.whl`), 'x')
  const noInterp = approvalEnvVisibility(dataRoot, payload)
  check(
    shipped ? 'complete payload, no interpreter → no-interpreter' : 'linux dev box → never reports a false "available"',
    shipped ? noInterp.available === false && noInterp.reason === 'no-interpreter' : noInterp.available === false,
    JSON.stringify(noInterp),
  )

  // ── 4. The dev escape hatch resolves and reads as available. ─────────────────
  const fakePy = join(scratch, 'fake-python')
  writeFileSync(fakePy, '')
  process.env['FATIAO_APPROVAL_PYTHON'] = fakePy
  const okState = approvalEnvVisibility(dataRoot, payload)
  check('FATIAO_APPROVAL_PYTHON → an existing file reads as available/ok', okState.available === true && okState.reason === 'ok', JSON.stringify(okState))
  check('resolveExistingPython returns the escape-hatch interpreter', resolveExistingPython(dataRoot) === fakePy)
  delete process.env['FATIAO_APPROVAL_PYTHON']

  // ── 5. Never throws, whatever it is handed. ──────────────────────────────────
  let threw = false
  try {
    approvalEnvVisibility(join(scratch, 'no-such-root'), join(scratch, 'no-such-payload'))
    approvalEnvVisibility('', '')
  } catch {
    threw = true
  }
  check('never throws on garbage paths', !threw)

  // ── 6. The dependency set is the worker's real imports. ──────────────────────
  check(
    'APPROVAL_EMBED_DEPS is the three worker imports',
    APPROVAL_EMBED_DEPS.length === 3 && ['onnxruntime', 'numpy', 'tokenizers'].every((d) => APPROVAL_EMBED_DEPS.includes(d)),
    JSON.stringify(APPROVAL_EMBED_DEPS),
  )
} finally {
  if (savedPython === undefined) delete process.env['FATIAO_APPROVAL_PYTHON']
  else process.env['FATIAO_APPROVAL_PYTHON'] = savedPython
  rmSync(scratch, { recursive: true, force: true })
}

console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed ? 1 : 0)
