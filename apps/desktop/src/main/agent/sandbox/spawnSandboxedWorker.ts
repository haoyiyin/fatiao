import { spawn, type ChildProcess } from 'child_process'
import { join } from 'path'
import { existsSync, mkdirSync } from 'fs'
import { tmpdir } from 'os'
import { app } from 'electron'
import { createKillOnCloseJob, assignPidToJob, closeJob, type JobHandle } from './winJob'
import { spawnRestrictedWorker, rewriteTempEnv, type RestrictedChild, type SandboxTokenMode } from './winToken'

// ── Per-run token mode registry (P4.3) ──────────────────────────────────
// agentIpc sets the sandbox mode for the upcoming spawn; the worker reads it
// back via FATIAO_TOKEN_MODE to fail-closed its token self-test.
const runTokenModes = new Map<string, SandboxTokenMode>()

export function setRunTokenMode(runId: string, mode: SandboxTokenMode): void {
  runTokenModes.set(runId, mode)
}

export function clearRunTokenMode(runId: string): void {
  runTokenModes.delete(runId)
}

// ── SandboxChild: normalized child process interface ─────────────────────

export interface SandboxChild {
  pid: number
  stdin: { write: (data: string) => boolean }
  stdout: NodeJS.ReadableStream
  stderr: NodeJS.ReadableStream | null
  kill: () => void
  onError: (cb: (err: Error) => void) => void
  onExit: (cb: (code: number | null, signal: string | null) => void) => void
  dispose: () => void
  /** Whether exit has been observed (for abort path). */
  exited: () => boolean
}

function adaptChildProcess(child: ChildProcess): SandboxChild {
  // EPIPE guard: prevent unhandled 'error' on stdin pipe from crashing main process
  child.stdin?.on('error', () => {})
  return {
    pid: child.pid!,
    stdin: { write: (data: string) => child.stdin!.write(data) },
    stdout: child.stdout!,
    stderr: child.stderr ?? null,
    kill: () => child.kill(),
    onError: (cb) => child.on('error', cb),
    onExit: (cb) => child.on('exit', cb),
    dispose: () => {},
    exited: () => child.exitCode !== null || child.killed,
  }
}

function adaptRestrictedChild(rc: RestrictedChild): SandboxChild {
  let _exited = false
  return {
    pid: rc.pid,
    stdin: { write: (data: string) => { rc.writeStdin(data); return true } },
    stdout: rc.stdout,
    stderr: rc.stderr,
    kill: () => rc.kill(),
    onError: (_cb) => { /* spawnRestrictedWorker catches spawn failures */ },
    onExit: (cb) => rc.onExit((code, signal) => { _exited = true; cb(code, signal) }),
    dispose: () => rc.dispose(),
    exited: () => _exited,
  }
}

// ── Worker script path resolution ────────────────────────────────────────

/**
 * Resolve path to a worker script.
 *
 * Packaged: looks under app.asar.unpacked (never app.asar).
 * Dev: looks relative to __dirname (same dir and parent dir, for bundler chunk layouts).
 *
 * @param workerFileName e.g. 'agentWorker.js'
 */
export function resolveWorkerScriptPath(workerFileName: string): string {
  const candidates: string[] = []

  // Packaged: ONLY real filesystem under app.asar.unpacked — never app.asar paths
  try {
    if (app?.isPackaged) {
      const resources = process.resourcesPath
      candidates.push(
        join(resources, 'app.asar.unpacked', 'out', 'main', workerFileName),
        join(resources, 'app.asar.unpacked', workerFileName),
      )
    }
  } catch { /* ignore */ }

  // Dev / unpackaged: __dirname may be out/main or out/main/chunks
  candidates.push(
    join(__dirname, workerFileName),
    join(__dirname, '..', workerFileName),
  )

  for (const p of candidates) {
    // Skip any path that still contains '.asar' but NOT 'app.asar.unpacked'
    if (p.includes('.asar') && !p.includes('app.asar.unpacked')) continue
    if (existsSync(p)) return p
  }
  throw new Error(`${workerFileName} not found. Tried: ${candidates.join(', ')}`)
}

// ── Env allowlist: only pass safe vars to worker ─────────────────────────

/**
 * Build environment for sandboxed worker.
 * Only allowlisted vars from the host process are forwarded.
 */
export function buildWorkerEnv(extra: Record<string, string>): NodeJS.ProcessEnv {
  const pass = [
    'PATH', 'Path', 'SYSTEMROOT', 'SystemRoot', 'WINDIR', 'windir',
    'TEMP', 'TMP', 'TEMPDIR',
    'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH', 'HOME',
    'APPDATA', 'LOCALAPPDATA',
    // Git Bash resolve (pi getShellConfig + shellDetect) needs these on win32
    'ProgramFiles', 'ProgramFiles(x86)', 'ProgramW6432',
    'COMPUTERNAME', 'USERNAME', 'USERDOMAIN',
    'NUMBER_OF_PROCESSORS', 'PROCESSOR_ARCHITECTURE',
    'OS', 'ComSpec', 'PATHEXT',
    'FATIAO_SANDBOX_DEBUG',
  ]
  const env: NodeJS.ProcessEnv = {}
  for (const k of pass) {
    if (process.env[k] !== undefined) env[k] = process.env[k]
  }
  Object.assign(env, extra)
  return env
}

// ── Main spawn ───────────────────────────────────────────────────────────

export type SpawnSandboxedWorkerResult =
  | { ok: true; child: SandboxChild; job: JobHandle; cleanup: () => void }
  | { ok: false; phase: 'sandbox.spawn' | 'sandbox.job'; failRank: number; message: string }

/**
 * Spawn a sandboxed Electron-as-Node worker.
 *
 * Win32: restricted-token spawn + Job Object with KILL_ON_JOB_CLOSE.
 * Non-win32: normal child_process.spawn.
 *
 * No silent fallback to in-process on spawn fail.
 * KEEP pipe rules: win32 uses ReadFile/WriteFile (not _open_osfhandle + createReadStream).
 */
export function spawnSandboxedWorker(opts: {
  workerPath: string
  envExtra: Record<string, string>
  runId: string
}): SpawnSandboxedWorkerResult {
  const { workerPath, envExtra, runId } = opts

  // Private per-run temp dir (same formula hostRunner uses for its jail roots).
  const privateTmp = join(tmpdir(), `fatiao-sandbox-${runId}`)
  mkdirSync(privateTmp, { recursive: true })

  // 1. Build env (TMP/TEMP/TMPDIR → private per-run dir; FATIAO_TOKEN_MODE for worker self-test)
  const tokenMode = runTokenModes.get(runId) ?? 'workspace-write'
  const childEnv = rewriteTempEnv(
    buildWorkerEnv({ ...envExtra, FATIAO_TOKEN_MODE: tokenMode }),
    privateTmp,
  )

  // 2. Spawn: win32 restricted-token path, or normal spawn
  let child: SandboxChild

  if (process.platform === 'win32') {
    const spawned = spawnRestrictedWorker({
      execPath: process.execPath,
      workerPath,
      env: childEnv,
      cwd: process.cwd(),
    })
    if (!spawned.ok) {
      return { ok: false, phase: 'sandbox.spawn', failRank: 2, message: spawned.message }
    }
    child = adaptRestrictedChild(spawned.child)
  } else {
    const cp = spawn(process.execPath, [workerPath], {
      env: childEnv,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    })
    child = adaptChildProcess(cp)
  }

  // 3. Defensive: pid check (restricted child always has pid, normal spawn should too)
  if (child.pid === undefined) {
    child.kill()
    child.dispose()
    return { ok: false, phase: 'sandbox.spawn', failRank: 3, message: 'Worker spawn produced no pid' }
  }

  // 4. Windows sandbox: Job Object with KILL_ON_JOB_CLOSE
  let job: JobHandle = { kind: 'noop' }
  if (process.platform === 'win32') {
    try {
      job = createKillOnCloseJob(`fatiao-agent-${runId}`)
    } catch (err) {
      child.kill()
      child.dispose()
      return {
        ok: false,
        phase: 'sandbox.job',
        failRank: 4,
        message: `Job object creation failed: ${err instanceof Error ? err.message : String(err)}`,
      }
    }

    const assigned = assignPidToJob(job, child.pid)
    if (!assigned.ok) {
      child.kill()
      child.dispose()
      closeJob(job)
      return { ok: false, phase: 'sandbox.job', failRank: 5, message: assigned.message }
    }
  }

  const cleanup = (): void => {
    try { child.kill() } catch { /* ignore */ }
    try { child.dispose() } catch { /* ignore */ }
    try { closeJob(job) } catch { /* ignore */ }
  }

  // ── Diagnostic: observe what the parent actually receives on the pipes ──
  if (process.env.FATIAO_SANDBOX_DEBUG) {
    child.stdout.on('data', (c: Buffer) => {
      process.stderr.write(`[parent-stdout] ${JSON.stringify(c.toString('utf8'))}\n`)
    })
    child.stderr?.on('data', (c: Buffer) => {
      process.stderr.write(`[parent-stderr] ${JSON.stringify(c.toString('utf8'))}\n`)
    })
  }

  return { ok: true, child, job, cleanup }
}
