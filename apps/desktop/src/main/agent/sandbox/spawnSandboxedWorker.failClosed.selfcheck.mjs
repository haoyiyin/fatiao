#!/usr/bin/env node
/**
 * spawnSandboxedWorker Seatbelt fail-closed selfcheck — run:
 *   node apps/desktop/src/main/agent/sandbox/spawnSandboxedWorker.failClosed.selfcheck.mjs
 *
 * Why: A3 removes the old fail-open fallback that spawned a plain (unsandboxed)
 * worker when Seatbelt was probed available but profile/spawn failed. Also pins
 * the narrowed writable roots (no whole-dataRoot subpath).
 */
import { strict as assert } from 'node:assert'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { registerHooks } from 'node:module'

const stubDir = mkdtempSync(join(tmpdir(), 'fatiao-spawn-failclosed-'))
function stub(name, source) {
  const p = join(stubDir, name)
  writeFileSync(p, source)
  return pathToFileURL(p).href
}
const STUBS = {
  electron: stub('electron.mjs', 'export const app = { getPath: () => "/tmp" };\n'),
  './darwin': stub(
    'darwin.mjs',
    'export const sandboxSupported = () => true;\n' +
      'export const seatbeltAvailable = () => true;\n' +
      'export const spawnSeatbeltWorker = (opts) => {\n' +
      '  globalThis.__SEATBELT_OPTS__ = opts;\n' +
      '  globalThis.__SEATBELT_CALLS__ = (globalThis.__SEATBELT_CALLS__ || 0) + 1;\n' +
      '  return { ok: false, phase: "sandbox.spawn", message: "seatbelt profile boom" };\n' +
      '};\n',
  ),
  './winToken': stub(
    'winToken.mjs',
    'export const spawnRestrictedWorker = () => ({ ok: false, message: "not win32" });\n' +
      'export const rewriteTempEnv = (env) => env;\n',
  ),
  './winJob': stub(
    'winJob.mjs',
    'export const createKillOnCloseJob = () => ({ kind: "noop" });\n' +
      'export const assignPidToJob = () => ({ ok: true });\n' +
      'export const closeJob = () => {};\n',
  ),
}
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (Object.prototype.hasOwnProperty.call(STUBS, specifier)) {
      return { url: STUBS[specifier], shortCircuit: true }
    }
    if (
      (specifier.startsWith('./') || specifier.startsWith('../')) &&
      !/\.(ts|mjs|cjs|js|json)$/.test(specifier)
    ) {
      return nextResolve(specifier + '.ts', context)
    }
    return nextResolve(specifier, context)
  },
})

const { spawnSandboxedWorker } = await import('./spawnSandboxedWorker.ts')

const originalPlatform = process.platform
Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true })
let passed = 0
function ok(label, cond) {
  if (cond) {
    passed++
    console.log('PASS:', label)
  } else {
    console.error('FAIL:', label)
    process.exitCode = 1
  }
}

const runId = `failclosed-${process.pid}-${Date.now()}`
const privateTmp = join(tmpdir(), `fatiao-sandbox-${runId}`)
try {
  globalThis.__SEATBELT_CALLS__ = 0
  globalThis.__SEATBELT_OPTS__ = null
  const result = spawnSandboxedWorker({
    workerPath: '/app/agentWorker.js',
    envExtra: { FATIAO_DATA_ROOT: '/data/root' },
    runId,
    cwd: '/work/session',
  })
  ok('Seatbelt failure returns ok:false', result.ok === false)
  ok('failure phase is sandbox.spawn', !result.ok && result.phase === 'sandbox.spawn')
  ok('failure is failRank 2', !result.ok && result.failRank === 2)
  ok('failure message is preserved', !result.ok && result.message === 'seatbelt profile boom')
  ok('spawnSeatbeltWorker was attempted exactly once', globalThis.__SEATBELT_CALLS__ === 1)
  const roots = globalThis.__SEATBELT_OPTS__?.writableRoots ?? []
  ok('writable roots include session cwd', roots.includes('/work/session'))
  ok('writable roots include private tmp', roots.includes(privateTmp))
  ok('writable roots include dataRoot/sessions', roots.includes('/data/root/sessions'))
  ok('writable roots include dataRoot/agent', roots.includes('/data/root/agent'))
  ok('writable roots include dataRoot/bots', roots.includes('/data/root/bots'))
  ok('writable roots do NOT include the whole dataRoot', !roots.includes('/data/root'))
} finally {
  Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true })
  rmSync(privateTmp, { recursive: true, force: true })
  rmSync(stubDir, { recursive: true, force: true })
}

if (process.exitCode) {
  console.error('spawnSandboxedWorker.failClosed.selfcheck FAILED')
  process.exit(1)
}
console.log(`spawnSandboxedWorker.failClosed.selfcheck PASSED (${passed} assertions)`)
