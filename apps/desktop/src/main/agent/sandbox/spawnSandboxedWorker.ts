import { spawn, type ChildProcess } from 'child_process'
import { join } from 'path'
import { existsSync, mkdirSync } from 'fs'
import { tmpdir } from 'os'
import { app } from 'electron'
import { createKillOnCloseJob, assignPidToJob, closeJob, type JobHandle } from './winJob'
import { spawnRestrictedWorker, rewriteTempEnv, type RestrictedChild } from './winToken'
import { sandboxSupported, seatbeltAvailable, spawnSeatbeltWorker } from './darwin'
import { MODEL_IDLE_TIMEOUT_ENV, MODEL_REQUEST_TIMEOUT_ENV } from '../modelRequestPolicy'

// ── SandboxChild: normalized child process interface ─────────────────────

import { type SandboxStdin } from './sandboxStdin'

export type { SandboxStdin }

// ── SandboxChild: normalized child process interface ─────────────────────

export interface SandboxChild {
  pid: number
  stdin: SandboxStdin
  stdout: NodeJS.ReadableStream
  stderr: NodeJS.ReadableStream | null
  kill: () => void
  onError: (cb: (err: Error) => void) => void
  onExit: (cb: (code: number | null, signal: string | null) => void) => void
  offError: (cb: (err: Error) => void) => void
  offExit: (cb: (code: number | null, signal: string | null) => void) => void
  dispose: () => void
  /** Whether exit has been observed (for abort path). */
  exited: () => boolean
}

// ── POSIX process-group bookkeeping ──────────────────────────────────────
// Every POSIX worker is spawned `detached` (own group). A `process.on('exit')`
// sweep guarantees the trees are reaped even on a hard quit / SIGTERM / SIGINT
// (Node fires 'exit' for those), so a cancelled or quitting app never orphans
// bash → python/ffmpeg/soffice grandchildren. Idempotent and additive.
const livePosixGroups = new Set<number>()
let posixExitHookInstalled = false

function trackPosixGroup(pid: number): void {
  if (process.platform === 'win32' || !Number.isInteger(pid) || pid <= 0) return
  livePosixGroups.add(pid)
  if (posixExitHookInstalled) return
  posixExitHookInstalled = true
  process.on('exit', () => {
    for (const p of livePosixGroups) {
      try {
        process.kill(-p, 'SIGKILL')
      } catch {
        /* group already gone */
      }
    }
    livePosixGroups.clear()
  })
}

function untrackPosixGroup(pid: number): void {
  livePosixGroups.delete(pid)
}

function killProcessGroup(pid: number): boolean {
  // POSIX only. The child was spawned `detached` (its own process group), so a
  // negative pid targets the whole group — including bash's grandchildren
  // (python/ffmpeg/soffice) that a bare child.kill() would orphan.
  if (process.platform === 'win32' || !Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(-pid, 'SIGTERM')
  } catch {
    // ESRCH: group already gone. Nothing left to escalate.
    return false
  }
  // Escalate to SIGKILL if anything in the group ignores SIGTERM.
  const t = setTimeout(() => {
    try {
      process.kill(-pid, 'SIGKILL')
    } catch {
      /* group gone */
    }
  }, 1500)
  if (typeof t.unref === 'function') t.unref()
  return true
}

function adaptChildProcess(child: ChildProcess): SandboxChild {
  // EPIPE guard: prevent unhandled 'error' on stdin pipe from crashing main process
  child.stdin?.on('error', () => {})
  // POSIX only (adaptChildProcess is never used on the win32 restricted path).
  const pid = child.pid!
  trackPosixGroup(pid)
  child.on('exit', () => untrackPosixGroup(pid))
  return {
    pid,
    // The real stream (not a {write}-only wrapper): the backpressure path in
    // workerHost needs its 'drain'/'error' events.
    stdin: child.stdin!,
    stdout: child.stdout!,
    stderr: child.stderr ?? null,
    kill: () => {
      // POSIX: kill the process GROUP first (see killProcessGroup); the child
      // PID is the group leader because every POSIX spawn here is `detached`.
      killProcessGroup(pid)
      try {
        child.kill()
      } catch {
        /* already exited */
      }
    },
    onError: (cb) => child.on('error', cb),
    onExit: (cb) => child.on('exit', cb),
    offError: (cb) => child.off('error', cb),
    offExit: (cb) => child.off('exit', cb),
    dispose: () => {},
    exited: () => child.exitCode !== null || child.killed,
  }
}

function adaptRestrictedChild(rc: RestrictedChild): SandboxChild {
  let _exited = false
  const exitWrappers = new Map<
    (code: number | null, signal: string | null) => void,
    (code: number | null, signal: string | null) => void
  >()
  return {
    pid: rc.pid,
    stdin: { write: (data: string) => { rc.writeStdin(data); return true } },
    stdout: rc.stdout,
    stderr: rc.stderr,
    kill: () => rc.kill(),
    onError: () => { /* spawnRestrictedWorker catches spawn failures; never registered */ },
    onExit: (cb) => {
      if (exitWrappers.has(cb)) return
      const wrapper = (code: number | null, signal: string | null): void => {
        _exited = true
        cb(code, signal)
      }
      exitWrappers.set(cb, wrapper)
      rc.onExit(wrapper)
    },
    offError: () => { /* spawnRestrictedWorker catches spawn failures; onError never registers */ },
    offExit: (cb) => {
      const wrapper = exitWrappers.get(cb)
      if (wrapper) {
        rc.offExit(wrapper)
        exitWrappers.delete(cb)
      }
    },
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
    // A/B lever for the restricted token: the worker self-test asserts
    // "Administrators deny-only" only when this is set, so the flag must reach
    // the worker under the same name the parent used (see winToken.ts
    // denyAdminEnabled + evaluateTokenHardening opts.denyAdmin).
    'FATIAO_TOKEN_DENY_ADMIN',
    // Office engine CLI (P1-C3): the host exports the bundled launcher's absolute
    // path at boot (index.ts bootstrap). PATH is already forwarded above and already
    // carries the prepended <resources>/office/bin, so this single variable is the
    // only addition needed for the skills' Python to resolve the engine — no other
    // host state crosses into the worker for it.
    'FATIAO_OFFICE_CLI',
    // Model-request timeout budgets (modelRequestPolicy.ts): the worker seat must
    // see the SAME override the host used, or the documented env escape hatch
    // (`FATIAO_MODEL_IDLE_TIMEOUT_MS=0` etc.) would silently apply to the inproc
    // seat only and never to the default sandboxed-worker seat.
    MODEL_IDLE_TIMEOUT_ENV,
    MODEL_REQUEST_TIMEOUT_ENV,
    // Host-provisioned node (workspace/nodeProvision.ts): the skill-side installer
    // cannot run without node, so the host provisions it and forwards the paths.
    'FATIAO_NODE_PATH',
    'FATIAO_NPM_PATH',
    // UI locale for shell-floor / switch / fail-stop text (W3-A). Worker cannot
    // import tray.ts (electron); bashGuard reads this plus <dataRoot>/ui-locale.
    'FATIAO_UI_LOCALE',
    // Azure OpenAI endpoint (settings.json `azureEndpoint` → AZURE_OPENAI_*).
    // pi's azure api reads these from the CHILD's process.env at REQUEST time —
    // a host-only env var never reaches the seat that runs the request, so they
    // have to be on this pass list AND written into envExtra in workerHost.ts.
    'AZURE_OPENAI_BASE_URL',
    'AZURE_OPENAI_DEPLOYMENT_NAME_MAP',
    'AZURE_OPENAI_API_VERSION',
    // Idle-compaction knobs (issue #202, `idleCompaction.ts`). Same reasoning as
    // the model-timeout pair above: the worker seat is the DEFAULT one, so an
    // override that never reaches it would look like "the lever does nothing" —
    // and a lane could not exercise the real pass in sandbox mode at all.
    'FATIAO_IDLE_COMPACT_MS',
    'FATIAO_IDLE_COMPACT_THRESHOLD',
    'NODE_COMPILE_CACHE',
    // Kill switch for the worker's V8 bytecode cache (agentWorker.ts). It must
    // reach the worker, or FATIAO_DISABLE_COMPILE_CACHE=1 would silently keep
    // the cache on in the DEFAULT (sandboxed) seat and only work in-process.
    'FATIAO_DISABLE_COMPILE_CACHE',
    // Proxy + custom CA passthrough: corporate proxies and private CA bundles must
    // reach the DEFAULT sandboxed-worker seat, or model requests fail only there.
    'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY',
    'http_proxy', 'https_proxy', 'all_proxy', 'no_proxy',
    'NODE_EXTRA_CA_CERTS', 'SSL_CERT_FILE', 'SSL_CERT_DIR',
  ]
  const env: NodeJS.ProcessEnv = {}
  for (const k of pass) {
    if (process.env[k] !== undefined) env[k] = process.env[k]
  }
  Object.assign(env, extra)
  // When the host provisioned node, its dir leads PATH/Path (deduped) so the
  // worker's shell resolves the same node/npm without absolute paths.
  const provisionedNode = env['FATIAO_NODE_PATH']
  if (typeof provisionedNode === 'string' && provisionedNode) {
    const dir = provisionedNode.replace(/[/\\][^/\\]+$/, '')
    if (dir && dir !== provisionedNode) {
      for (const key of ['PATH', 'Path']) {
        const cur = env[key]
        if (typeof cur === 'string' && cur) {
          // Delimiter follows the NODE path's own platform (a win32 provision on
          // any host uses ';'; splitting a win32 PATH on ':' would shred `C:\`).
          const delim = dir.includes('\\') || /^[A-Za-z]:/.test(dir) ? ';' : ':'
          if (!cur.split(delim).includes(dir)) env[key] = `${dir}${delim}${cur}`
        }
      }
    }
  }
  // NODE_COMPILE_CACHE: set to dataRoot/cache/v8-compile-cache when FATIAO_DATA_ROOT is set
  // and FATIAO_DISABLE_COMPILE_CACHE is not '1'
  if (
    !env['NODE_COMPILE_CACHE'] &&
    typeof env['FATIAO_DATA_ROOT'] === 'string' &&
    env['FATIAO_DATA_ROOT'].trim() !== '' &&
    process.env['FATIAO_DISABLE_COMPILE_CACHE'] !== '1'
  ) {
    env['NODE_COMPILE_CACHE'] = join(env['FATIAO_DATA_ROOT'], 'cache', 'v8-compile-cache')
  }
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
  args?: string[]
  cwd?: string
}): SpawnSandboxedWorkerResult {
  const { workerPath, envExtra, runId, args = [], cwd = process.cwd() } = opts

  // Private per-run temp dir (same formula hostRunner uses for its jail roots).
  const privateTmp = join(tmpdir(), `fatiao-sandbox-${runId}`)
  mkdirSync(privateTmp, { recursive: true })

  // 1. Build env (TMP/TEMP/TMPDIR → private per-run dir; FATIAO_TOKEN_MODE is
  // constant full-access — the sandbox token no longer varies by run mode).
  const childEnv = rewriteTempEnv(
    buildWorkerEnv({ ...envExtra, FATIAO_TOKEN_MODE: 'danger-full-access' }),
    privateTmp,
  )

  // 2. Spawn: win32 restricted-token path, or normal spawn
  let child: SandboxChild

  // POSIX children are spawned `detached` so each owns its process group; the
  // group is what cleanup kills (see killProcessGroup). win32 unchanged — the
  // Job Object owns the tree there.
  const posixDetached = process.platform !== 'win32'

  if (process.platform === 'win32') {
    const spawned = spawnRestrictedWorker({
      execPath: process.execPath,
      workerPath,
      env: childEnv,
      cwd,
      args,
    })
    if (!spawned.ok) {
      return { ok: false, phase: 'sandbox.spawn', failRank: 2, message: spawned.message }
    }
    child = adaptRestrictedChild(spawned.child)
  } else if (process.platform === 'darwin' && seatbeltAvailable()) {
    // macOS: wrap the worker in a kernel-enforced Seatbelt profile. Narrow the
    // writable roots to what the worker actually writes — never the whole data
    // root (settings.json, credentials, plugin code live there too). Protected
    // host paths are additionally deny-listed by the profile itself.
    const dataRoot = childEnv['FATIAO_DATA_ROOT']
    // Belt-and-braces for direct callers: the sandboxed worker's memory store
    // lives under <dataRoot>/agent/plugins/memory/data. Seatbelt permits writes
    // inside that path but denies creating <dataRoot>/agent/plugins itself, so
    // the host must materialise the leaf before the sandboxed process boots.
    if (dataRoot) {
      try {
        mkdirSync(join(dataRoot, 'agent', 'plugins', 'memory', 'data'), { recursive: true })
      } catch {
        /* best-effort: the worker still fails closed if the path cannot exist */
      }
    }
    const writableRoots = [
      cwd,
      privateTmp,
      ...(dataRoot
        ? [
            join(dataRoot, 'sessions'),
            join(dataRoot, 'agent'),
            join(dataRoot, 'bots'),
          ]
        : []),
    ]
    const sb = spawnSeatbeltWorker({
      execPath: process.execPath,
      workerPath,
      args,
      env: childEnv,
      cwd,
      writableRoots,
    })
    if (!sb.ok) {
      // FAIL CLOSED (#security-lane1): if Seatbelt was probed available but the
      // sandboxed spawn/profile failed, never fall back to a plain unsandboxed
      // spawn. The in-process fsJail is defence-in-depth, not a replacement for
      // OS-level isolation.
      return {
        ok: false,
        phase: 'sandbox.spawn',
        failRank: 2,
        message: sb.message,
      }
    }
    child = adaptChildProcess(sb.child)
  } else {
    const cp = spawn(process.execPath, [workerPath, ...args], {
      env: childEnv,
      cwd,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      // POSIX: own process group so cleanup can kill the whole tree.
      detached: posixDetached,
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
