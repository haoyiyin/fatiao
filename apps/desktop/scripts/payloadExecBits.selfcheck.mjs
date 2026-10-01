#!/usr/bin/env node
// payloadExecBits.selfcheck.mjs — the POSIX executable bit on a staged engine payload (P1-C5).
//
// run: node apps/desktop/scripts/payloadExecBits.selfcheck.mjs
//
// WHY: Fatiao ships macOS arm64 + Windows x64/arm64 only, and the macOS payload carries a Mach-O
// helper that is spawned by path. A lost exec bit is INVISIBLE on the build machine (its own copy
// keeps the bit, `fs.cp` preserves modes) and per-user fatal on macOS (EACCES in posix_spawn →
// `E_OFFICE_ENGINE` on every conversion). So staging enforces it and the packaging gate asserts it
// from the file on disk. This harness proves both halves, including the negative control
// (a stripped bit must be reported, not waved through) — fixtures under mkdtemp('fatiao-…'), removed
// in a finally.

import { chmodSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  HELPER_MODE,
  checkEngineHelper,
  enforcePosixExecBit,
  findEngineHelperRel,
  isExecutable,
  needsPosixExecBit,
} from './lib/payloadExecBits.mjs'

let passed = 0
const failures = []
function ok(cond, label) {
  if (cond) {
    passed++
    console.log('PASS', label)
  } else {
    failures.push(label)
    console.log('FAIL', label)
  }
}

const tmp = []
function fixture(platform, { mode = 0o755, exe = platform.startsWith('win32'), helper = true } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'fatiao-execbits-'))
  tmp.push(root)
  const engineDir = join(root, 'node_modules', `@deepseek-ai/libreoffice-kit-${platform}`)
  mkdirSync(join(engineDir, 'bin'), { recursive: true })
  // `helper: false` = a payload that carries no native helper at all (the wasm payload's shape, and
  // the "somebody shipped the package without its bin/" shape the darwin check must reject).
  const rel = exe ? 'bin/libreoffice-kit.exe' : 'bin/libreoffice-kit'
  if (helper) {
    writeFileSync(join(engineDir, rel), 'not a real binary\n')
    chmodSync(join(engineDir, rel), mode)
  }
  return { engineDir, rel, platform }
}

try {
  // ── which targets need the bit ───────────────────────────────────────────────────────
  ok(needsPosixExecBit('darwin-arm64') && needsPosixExecBit('darwin-x64'),
    'the two macOS targets need the POSIX exec bit (shipped on Steam)')
  ok(!needsPosixExecBit('win32-x64') && !needsPosixExecBit('win32-arm64'),
    'Windows needs no bit — the .exe extension is what makes it runnable')
  ok(!needsPosixExecBit('linux-x64'),
    'linux-x64 (wasm payload, dev box only) needs no bit — it carries no native helper')

  // ── the helper is found by its real path on both shapes ──────────────────────────────
  const mac = fixture('darwin-arm64')
  ok(findEngineHelperRel(mac.engineDir) === 'bin/libreoffice-kit',
    `a darwin payload exposes bin/libreoffice-kit (${findEngineHelperRel(mac.engineDir) ?? '—'})`)
  const win = fixture('win32-arm64')
  ok(findEngineHelperRel(win.engineDir) === 'bin/libreoffice-kit.exe',
    `a win32 payload exposes bin/libreoffice-kit.exe (${findEngineHelperRel(win.engineDir) ?? '—'})`)
  ok(findEngineHelperRel(fixture('linux-x64', { helper: false }).engineDir) === null
     && findEngineHelperRel(join(mac.engineDir, 'nope')) === null,
    'a payload without a helper reports null instead of guessing a path')

  // ── the gate: the negative control is the whole point ────────────────────────────────
  const good = checkEngineHelper('darwin-arm64', mac.engineDir, [mac.rel])
  ok(good.problems.length === 0 && good.facts.some((f) => /executable \(mode 755\)/.test(f)),
    `a 0755 darwin helper passes and reports its mode (${good.facts.join('; ') || 'no facts'})`)

  const stripped = fixture('darwin-arm64', { mode: 0o644 })
  const bad = checkEngineHelper('darwin-arm64', stripped.engineDir, [stripped.rel])
  ok(bad.problems.length === 1 && /not executable \(mode 644\)/.test(bad.problems[0]),
    `a 0644 darwin helper is a FAILURE, not a note (${bad.problems[0] ?? 'no problem reported'})`)
  ok(/E_OFFICE_ENGINE/.test(bad.problems[0] ?? ''),
    'the failure names the user-visible symptom (E_OFFICE_ENGINE), so the cause is actionable')

  const noHelper = checkEngineHelper('darwin-arm64', fixture('darwin-arm64', { helper: false }).engineDir, [])
  ok(noHelper.problems.length === 1 && /missing bin\/libreoffice-kit/.test(noHelper.problems[0]),
    `a darwin payload with no helper at all fails (${noHelper.problems[0] ?? 'no problem reported'})`)

  const winCheck = checkEngineHelper('win32-arm64', win.engineDir, [win.rel])
  ok(winCheck.problems.length === 0 && winCheck.facts.some((f) => /no POSIX exec bit/.test(f)),
    `Windows is not asked for a bit it does not have (${winCheck.facts.join('; ') || 'no facts'})`)

  const wasm = checkEngineHelper('linux-x64', fixture('linux-x64', { helper: false }).engineDir, [])
  ok(wasm.problems.length === 0 && wasm.facts.some((f) => /wasm payload/.test(f)),
    `linux-x64 skips the check as a fact, not as silence (${wasm.facts.join('; ') || 'no facts'})`)

  // ── the staging half: enforcement repairs, and says so ──────────────────────────────
  const repair = fixture('darwin-arm64', { mode: 0o600 })
  const fixed = await enforcePosixExecBit(join(repair.engineDir, repair.rel))
  ok(fixed.changed === true && fixed.mode === HELPER_MODE,
    `staging repairs a payload that lost the bit (0600 → ${fixed.mode?.toString(8) ?? '—'})`)
  ok(isExecutable(statSync(join(repair.engineDir, repair.rel)).mode),
    'the repaired file really is executable on disk (not just in the returned struct)')
  const again = await enforcePosixExecBit(join(repair.engineDir, repair.rel))
  ok(again.changed === false,
    're-staging an already-correct payload reports no change (idempotent, no log noise)')
} catch (err) {
  failures.push(`harness error: ${err?.stack ?? err}`)
  console.log('FAIL', `harness error: ${err?.message ?? err}`)
} finally {
  for (const dir of tmp) {
    try { rmSync(dir, { recursive: true, force: true }) } catch { /* best effort */ }
  }
}

console.log(`\npayloadExecBits.selfcheck: ${passed}/${passed + failures.length} assertions passed` +
  (failures.length ? `, ${failures.length} failed` : ''))
process.exit(failures.length ? 1 : 0)
