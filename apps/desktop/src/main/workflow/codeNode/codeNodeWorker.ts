/**
 * codeNodeWorker — child-process code execution host.
 *
 * Reads a single NDJSON message from stdin:
 *   { type: 'exec', runId: string, code: string, params?: unknown }
 *
 * Writes user code to a temp .mjs file under dataRoot/code/<runId>.mjs,
 * dynamic-imports it, calls the default export (params, ctx) => any,
 * and writes a code_result NDJSON message to stdout:
 *   { type: 'code_result', runId, ok: boolean, value?, message? }
 *
 * v1 = pure compute: no fs / network / koffi / registry access from user code.
 * Built-in 30 s hard timeout. Temp file cleaned up in finally + beforeExit hook.
 */

import * as readline from 'readline'
import { mkdirSync, readdirSync, statSync, unlinkSync, writeFileSync } from 'fs'
import { join } from 'path'
import { homedir } from 'os'
import { pathToFileURL } from 'url'
import { createRequire } from 'module'
import { installNetworkLock } from '../../agent/sandbox/networkLock'
import { installFsJail } from '../../agent/sandbox/fsJail'

// ── resolve dataRoot ────────────────────────────────────────────────────

function resolveDataRoot(): string {
  const env = process.env['FATIAO_DATA_ROOT']
  if (env) return env
  if (process.platform === 'win32') {
    return join(process.env['APPDATA'] || join(homedir(), 'AppData', 'Roaming'), 'Fatiao')
  }
  return join(homedir(), '.fatiao')
}

// ── Sensitive-path secret-read block ────────────────────────────────────
// Must be installed BEFORE user code runs. Applies to on-disk read family.

const PI_ROOT = join(resolveDataRoot(), 'pi')

function isInsidePiRoot(target: string): boolean {
  const normalized = normalizePath(target)
  if (process.platform === 'win32') {
    if (normalized.toLowerCase() === PI_ROOT.toLowerCase()) return true
    return normalized.toLowerCase().startsWith(PI_ROOT.toLowerCase() + '\\')
  }
  return normalized === PI_ROOT || normalized.startsWith(PI_ROOT + '/')
}

function normalizePath(p: string): string {
  // path.resolve on win32 normalises slashes and resolves relative segments
  const { resolve } = require('path') as typeof import('path')
  return resolve(p)
}

function checkReadNotSensitive(filePath: string): void {
  try {
    const resolved = normalizePath(filePath)
    if (isInsidePiRoot(resolved)) {
      throw new Error('E_ACCESS_DENIED: 沙箱禁止读取敏感文件')
    }
  } catch (err) {
    // If the check itself throws E_ACCESS_DENIED, rethrow; else ignore
    if (err instanceof Error && err.message.startsWith('E_ACCESS_DENIED')) throw err
  }
}

// Guard for fs read-family: all path-taking calls that can expose secrets
function guardReadPath(pathArg: unknown): void {
  if (typeof pathArg === 'string') {
    checkReadNotSensitive(pathArg)
  } else if (Buffer.isBuffer(pathArg) || pathArg instanceof Uint8Array) {
    checkReadNotSensitive((pathArg as Buffer).toString('utf-8'))
  } else if (pathArg instanceof URL) {
    const { fileURLToPath } = require('url') as typeof import('url')
    checkReadNotSensitive(fileURLToPath(pathArg))
  }
}

// ── Module.require block: deny child_process / network modules ──────────

const BLOCKED_MODULES = new Set([
  'child_process',
  'dgram',
  'net',
  'http',
  'https',
  'tls',
  'dns',
])

function installModuleBlock(): void {
  const Module = require('module') as typeof import('module')
  const origRequire = Module.prototype.require
  Module.prototype.require = function patchedRequire(
    this: NodeModule,
    id: string,
  ): unknown {
    if (BLOCKED_MODULES.has(id)) {
      throw new Error('E_ACCESS_DENIED: 沙箱禁止网络/子进程模块')
    }
    return origRequire.call(this, id)
  } as typeof Module.prototype.require
}

// ── Install blocks ──────────────────────────────────────────────────────
// Order matters: module block + fs read guard BEFORE fsJail writes.
// installFsJail patches the same `fs` module object; we install our
// read guard on fs *after* fsJail so both layers compose.

installModuleBlock()

// ── Network lock: code nodes are fully denied egress (rollback: 'open') ───
if (process.env['FATIAO_SANDBOX_NETWORK'] !== 'open') {
  installNetworkLock({ allowlist: [], proxyPort: 0, allowLoopback: false })
}

// ── FS jail: code nodes only write inside dataRoot (default hardened) ──
// resolveDataRoot is a function declaration (hoisted), safe to call here.
if (process.env['FATIAO_SANDBOX_HARDENING'] !== '0') {
  installFsJail([resolveDataRoot()])
}

// ── FS read-path secret guard ───────────────────────────────────────────
// Install AFTER fsJail so the `fs` module object is the mutable CJS one.
{
  const nodeRequire = createRequire(import.meta.url)
  const fs = nodeRequire('fs') as typeof import('fs')

  // Patch readFile / readFileSync / promises.readFile
  for (const name of ['readFile', 'readFileSync'] as const) {
    const orig = fs[name] as (...args: any[]) => unknown
    ;(fs as any)[name] = function (this: any, ...args: any[]): unknown {
      guardReadPath(args[0])
      return (orig as Function).apply(this, args)
    }
  }

  // fs.promises.readFile
  const fsp = fs.promises as any
  const origPromisesReadFile = fsp.readFile
  fsp.readFile = function (this: any, ...args: any[]): Promise<unknown> {
    guardReadPath(args[0])
    return origPromisesReadFile.apply(this, args)
  }

  // existsSync(path)
  const origExistsSync = fs.existsSync as (path: unknown) => boolean
  ;(fs as any).existsSync = function (this: any, p: unknown): boolean {
    guardReadPath(p)
    return origExistsSync.call(this, p as any)
  }

  // access / accessSync / promises.access
  for (const name of ['access', 'accessSync'] as const) {
    const orig = fs[name] as (...args: any[]) => unknown
    ;(fs as any)[name] = function (this: any, ...args: any[]): unknown {
      guardReadPath(args[0])
      return (orig as Function).apply(this, args)
    }
  }
  const origPromisesAccess = fsp.access
  fsp.access = function (this: any, ...args: any[]): Promise<unknown> {
    guardReadPath(args[0])
    return origPromisesAccess.apply(this, args)
  }

  // stat / statSync / promises.stat — cheap side-channel for existence
  for (const name of ['stat', 'statSync'] as const) {
    const orig = fs[name] as (...args: any[]) => unknown
    ;(fs as any)[name] = function (this: any, ...args: any[]): unknown {
      guardReadPath(args[0])
      return (orig as Function).apply(this, args)
    }
  }
  const origPromisesStat = fsp.stat
  fsp.stat = function (this: any, ...args: any[]): Promise<unknown> {
    guardReadPath(args[0])
    return origPromisesStat.apply(this, args)
  }

  // realpath / realpathSync — resolves symlinks; also reveals existence
  for (const name of ['realpath', 'realpathSync'] as const) {
    const orig = fs[name] as (...args: any[]) => unknown
    ;(fs as any)[name] = function (this: any, ...args: any[]): unknown {
      guardReadPath(args[0])
      return (orig as Function).apply(this, args)
    }
  }
  const origPromisesRealpath = fsp.realpath
  fsp.realpath = function (this: any, ...args: any[]): Promise<unknown> {
    guardReadPath(args[0])
    return origPromisesRealpath.apply(this, args)
  }

  // ── open / openSync / promises.open ──────────────────────────────────
  // Block any path inside PI_ROOT regardless of flag — fd-based reads
  // are impossible to intercept afterwards.
  for (const name of ['open', 'openSync'] as const) {
    const orig = fs[name] as (...args: any[]) => unknown
    ;(fs as any)[name] = function (this: any, ...args: any[]): unknown {
      guardReadPath(args[0])
      return (orig as Function).apply(this, args)
    }
  }
  const origPromisesOpen = fsp.open
  fsp.open = function (this: any, ...args: any[]): Promise<unknown> {
    guardReadPath(args[0])
    return origPromisesOpen.apply(this, args)
  }

  // ── createReadStream ─────────────────────────────────────────────────
  const origCreateReadStream = fs.createReadStream as (...args: any[]) => any
  ;(fs as any).createReadStream = function (this: any, ...args: any[]): any {
    guardReadPath(args[0])
    return origCreateReadStream.apply(this, args)
  }

  // ── readdir / readdirSync / promises.readdir ─────────────────────────
  for (const name of ['readdir', 'readdirSync'] as const) {
    const orig = fs[name] as (...args: any[]) => unknown
    ;(fs as any)[name] = function (this: any, ...args: any[]): unknown {
      guardReadPath(args[0])
      return (orig as Function).apply(this, args)
    }
  }
  const origPromisesReaddir = fsp.readdir
  fsp.readdir = function (this: any, ...args: any[]): Promise<unknown> {
    guardReadPath(args[0])
    return origPromisesReaddir.apply(this, args)
  }

  // ── opendir / opendirSync / promises.opendir ─────────────────────────
  for (const name of ['opendir', 'opendirSync'] as const) {
    const orig = fs[name] as (...args: any[]) => unknown
    ;(fs as any)[name] = function (this: any, ...args: any[]): unknown {
      guardReadPath(args[0])
      return (orig as Function).apply(this, args)
    }
  }
  const origPromisesOpendir = fsp.opendir
  fsp.opendir = function (this: any, ...args: any[]): Promise<unknown> {
    guardReadPath(args[0])
    return origPromisesOpendir.apply(this, args)
  }

  // ── lstat / lstatSync / promises.lstat — no symlink-follow, still reveals
  for (const name of ['lstat', 'lstatSync'] as const) {
    const orig = fs[name] as (...args: any[]) => unknown
    ;(fs as any)[name] = function (this: any, ...args: any[]): unknown {
      guardReadPath(args[0])
      return (orig as Function).apply(this, args)
    }
  }
  const origPromisesLstat = fsp.lstat
  fsp.lstat = function (this: any, ...args: any[]): Promise<unknown> {
    guardReadPath(args[0])
    return origPromisesLstat.apply(this, args)
  }
}

// ── validate runId ─────────────────────────────────────────────────────

function isValidRunId(s: unknown): s is string {
  return typeof s === 'string' && /^[A-Za-z0-9_-]+$/.test(s) && s.length <= 128
}

// ── NDJSON helpers ──────────────────────────────────────────────────────

function send(msg: Record<string, unknown>): void {
  process.stdout.write(JSON.stringify(msg) + '\n')
}

function log(...args: unknown[]): void {
  process.stderr.write(args.map(String).join(' ') + '\n')
}

// ── single exec handler ─────────────────────────────────────────────────

const HARD_TIMEOUT_MS = 30_000

async function executeOne(
  runId: string,
  code: string,
  params: unknown,
): Promise<void> {
  const dataRoot = resolveDataRoot()
  const codeDir = join(dataRoot, 'code')
  let filePath = ''

  try {
    mkdirSync(codeDir, { recursive: true })
    filePath = join(codeDir, `${runId}.mjs`)

    // Write user code — it must be a valid ES module with a default export
    writeFileSync(filePath, code, 'utf8')

    // Dynamic import with cache-busting query param
    const mod = await import(pathToFileURL(filePath).href + `?t=${Date.now()}`)
    const fn = mod.default

    if (typeof fn !== 'function') {
      send({
        type: 'code_result',
        runId,
        ok: false,
        message: 'Module must export a default function, e.g. export default async (params, ctx) => { ... }',
      })
      return
    }

    // Hard timeout via AbortSignal
    const timeoutController = new AbortController()
    const timeout = setTimeout(() => timeoutController.abort(), HARD_TIMEOUT_MS)

    // Race the user function against the hard timeout
    try {
      const result = await Promise.race([
        fn(params, { signal: timeoutController.signal }),
        new Promise<never>((_, reject) => {
          const onAbort = (): void => reject(new DOMException('Aborted', 'AbortError'))
          timeoutController.signal.addEventListener('abort', onAbort, { once: true })
        }),
      ])
      clearTimeout(timeout)
      send({ type: 'code_result', runId, ok: true, value: result })
    } catch (err) {
      clearTimeout(timeout)
      if (timeoutController.signal.aborted) {
        send({ type: 'code_result', runId, ok: false, message: 'Code execution timed out (30 s)' })
        return
      }
      throw err // re-throw to outer catch
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    send({ type: 'code_result', runId, ok: false, message })
  } finally {
    // Clean up temp file
    if (filePath) {
      try {
        unlinkSync(filePath)
      } catch {
        /* file may already be gone */
      }
    }
  }
}

// ── cleanup on unexpected exit ──────────────────────────────────────────

const STALE_AGE_MS = 3_600_000 // 1 hour

function cleanupCodeDir(): void {
  const dataRoot = resolveDataRoot()
  const codeDir = join(dataRoot, 'code')
  try {
    mkdirSync(codeDir, { recursive: true })
  } catch {
    return // can't even create dir, nothing to clean
  }
  try {
    const files = readdirSync(codeDir)
    const now = Date.now()
    for (const name of files) {
      if (!name.endsWith('.mjs')) continue
      const full = join(codeDir, name)
      try {
        const st = statSync(full)
        if (now - st.mtimeMs > STALE_AGE_MS) {
          unlinkSync(full)
        }
      } catch {
        /* file may already be gone or unreadable */
      }
    }
  } catch {
    /* readdir failed — ignore */
  }
}

// ── main ────────────────────────────────────────────────────────────────

function main(): void {
  send({ type: 'ready' })

  const rl = readline.createInterface({
    input: process.stdin,
    crlfDelay: Infinity,
  })

  let handled = false

  rl.on('line', (line: string) => {
    if (handled) return // single-exec model
    const trimmed = line.trim()
    if (!trimmed) return

    let msg: { type?: string; runId?: string; code?: string; params?: unknown }
    try {
      msg = JSON.parse(trimmed)
    } catch {
      log('codeNodeWorker: invalid JSON on stdin')
      process.exit(1)
    }

    if (!msg || typeof msg !== 'object' || msg.type !== 'exec') {
      log('codeNodeWorker: expected { type: "exec", ... }')
      process.exit(1)
    }

    if (typeof msg.runId !== 'string' || !isValidRunId(msg.runId) || typeof msg.code !== 'string') {
      send({
        type: 'code_result',
        runId: typeof msg.runId === 'string' ? msg.runId : '',
        ok: false,
        message: 'Invalid exec message: runId (alphanumeric + _- only, max 128 chars) and code are required',
      })
      process.exit(1)
    }

    handled = true

    executeOne(msg.runId, msg.code, msg.params ?? {})
      .then(() => {
        // Give stdout time to flush, then exit
        setTimeout(() => process.exit(0), 50)
      })
      .catch((err) => {
        log('codeNodeWorker: unexpected fatal error:', err instanceof Error ? err.message : String(err))
        process.exit(1)
      })
  })

  rl.on('close', () => {
    cleanupCodeDir()
    if (!handled) {
      process.exit(0)
    }
  })

  // Ensure cleanup on unexpected exit
  process.on('beforeExit', () => {
    cleanupCodeDir()
  })
}

main()
