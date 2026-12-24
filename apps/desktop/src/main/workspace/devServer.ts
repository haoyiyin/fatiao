/**
 * workspace/devServer.ts — Lane L2: dev-server lifecycle manager.
 *
 * One `WorkspaceDevServer` owns one `open-slide` dev child for one project root.
 * The whole process/timer/clock surface is injected (`DevServerDeps`) so a
 * plain-node selfcheck can drive fake children deterministically — no real
 * process, no real 60s wait, no real 5s grace.
 *
 * Launch contract (PLAN §2 / RULING R4, `protocol.ts` is the frozen seam):
 *  1. probe FIRST — probe not ok ⇒ status 'unavailable' + E_WORKSPACE_TOOLCHAIN_MISSING,
 *     and we never spawn (no orphan npm).
 *  2. allocate a port via `findFreePort` (prefers 5173), pass `--port`; the
 *     stdout URL WINS over the requested port (warn on mismatch) because
 *     open-slide is not `strictPort`.
 *  3. argv from `buildNpmDevArgs` / `buildOpenSlideDevArgs`; win32 wraps in
 *     `cmd.exe /d /s /c` with `windowsVerbatimArguments: true` (CVE-2024-27980
 *     / EINVAL). NEVER --host / --open /
 *     --no-skills-check / 0.0.0.0.
 *  4. status 'starting'; ready when stdout prints the Local URL (ANSI + `┃`/`|`
 *     tolerated per R3 §2 `printUrls`), else timeout → SPAWN_FAILED + kill.
 *  Crash-restart: exponential backoff 0.5/1/2s, cap 3 CONSECUTIVE crashes →
 *  'crashed' + E_WORKSPACE_RESTART_EXHAUSTED. The budget is a counter, not a
 *  wall-clock window: a cycle costs backoff + the spawn/ready cost, so on a slow
 *  failing spawn fewer than cap+1 stamps ever land inside `RESTART_WINDOW_MS` and
 *  a prune-then-compare gate can never fire (measured: 27 restarts in 10 virtual
 *  minutes, panel stuck in 'starting'). Timestamps are kept for the log only; the
 *  counter is reset by a successful `ready` and by `retry()`. An explicit stop's
 *  exit never restarts (flag-discriminated).
 *  `stop()`: SIGTERM → 5s grace → SIGKILL, whole process group/tree.
 *
 * Pure wrt Electron: imports only node builtins + the frozen protocol seam, so
 * `devServer.selfcheck.mjs` can import it under bare `node`.
 */

import { spawn as nodeSpawn } from 'node:child_process'
import { existsSync as nodeExistsSync } from 'node:fs'
import { createServer as nodeCreateServer } from 'node:net'
import { join as pathJoin } from 'node:path'
import {
  DEFAULT_DEV_PORT,
  WorkspaceErrorCode,
  buildDevEnv,
  buildNpmDevArgs,
  buildOpenSlideDevArgs,
  type ProbeResult,
  type Result,
  type WorkspaceState,
  type WorkspaceStatus,
} from './protocol'
import { probeToolchain } from './toolchain'
import { SlideIndexWatcher, defaultSlideWatchDeps, listSlideIdsFromFs, type SlideSetChange } from './slideWatch'

// ── Timing constants (overridable) ──────────────────────────────────────────
export const DEFAULT_START_TIMEOUT_MS = 60_000
export const DEFAULT_RESTART_BACKOFF_MS = 500
export const RESTART_WINDOW_MS = 60_000
export const MAX_RESTARTS_PER_WINDOW = 3
export const STOP_GRACE_MS = 5_000
const STDERR_TAIL_MAX = 2000

export const START_TIMEOUT_ENV = 'FATIAO_WORKSPACE_START_TIMEOUT_MS'
export const RESTART_BACKOFF_ENV = 'FATIAO_WORKSPACE_RESTART_BACKOFF_MS'

// Internal sentinels for the ready-race (never escape as public error codes).
const ERR_TIMEOUT = 'WorkspaceReadyTimeout'
const ERR_CRASH = 'WorkspaceCrashDuringStart'
const ERR_STOP = 'WorkspaceStoppedDuringStart'
const ERR_SPAWN = 'WorkspaceSpawnError'

function namedError(name: string, message: string): Error {
  const err = new Error(message)
  err.name = name
  return err
}

// ── Minimal DI child surface (structurally compatible with ChildProcess) ─────
export type ChildStream = {
  on(event: string, listener: (chunk: unknown) => void): unknown
  setEncoding?(encoding: string): unknown
}

export type ChildLike = {
  pid?: number
  stdout?: ChildStream | null
  stderr?: ChildStream | null
  on(event: string, listener: (...args: unknown[]) => void): unknown
  kill?(signal?: string): unknown
}

export type SpawnOpts = {
  cwd: string
  env: NodeJS.ProcessEnv
  stdio: ['ignore', 'pipe', 'pipe']
  detached: boolean
  windowsHide: boolean
  shell?: boolean
  windowsVerbatimArguments?: boolean
}

export type SpawnFn = (command: string, args: string[], opts: SpawnOpts) => ChildLike

export type DevServerDeps = {
  spawn: SpawnFn
  /** `kill(pid, signal)`; pass a NEGATIVE pid on POSIX to nuke the whole group. */
  kill: (pid: number, signal: NodeJS.Signals) => void
  now: () => number
  setTimer: (fn: () => void, ms: number) => unknown
  clearTimer: (handle: unknown) => void
  existsSync: (absPath: string) => boolean
  /** L1's toolchain probe. Required — defaults to `defaultProbe` (L1's
   *  `probeToolchain`) so `defaultDevServerDeps()` works out of the box. */
  probe: () => Promise<ProbeResult>
  /** Resolve a bindable port (prefer `preferred`); throw if none is bindable. */
  findFreePort: (preferred: number) => Promise<number>
  platform?: NodeJS.Platform
  env?: NodeJS.ProcessEnv
  /** Windows-only whole-tree kill; defaults to `taskkill /pid <pid> /T /F`. */
  taskkill?: (pid: number) => void
  /**
   * Build a watcher for a project's `slides/` set. When the set of slide ids
   * changes (a slide imported/deleted while the server runs) the manager
   * restarts the server so open-slide re-scans its index (bug F5). Optional so
   * the pure selfcheck runs without a real fs watcher.
   */
  createSlideWatcher?: (root: string) => SlideIndexWatcher
  /** List slide ids currently on disk under `<root>/slides/` (injected for tests). */
  listSlideIds?: (root: string) => string[]
  warn?: (message: string) => void
  startTimeoutMs?: number
  restartBackoffMs?: number
  maxRestarts?: number
}

export type WorkspaceDevServerOptions = {
  deps: DevServerDeps
  sessionId?: string
}

// ── Fallbacks for the real (non-injected) deps ──────────────────────────────
/**
 * Real probe: L1's `probeToolchain` (pure, sync, never throws). Kept behind the
 * `probe` dep so the selfcheck can inject failures without a fake toolchain.
 */
async function defaultProbe(): Promise<ProbeResult> {
  return probeToolchain()
}

/** Listen surface used by the dual-stack probe. Structurally a subset of `net.Server`. */
export type ListenServer = {
  once(event: 'error', listener: (err: NodeJS.ErrnoException) => void): unknown
  listen(port: number, host: string, cb: () => void): unknown
  close(cb?: () => void): unknown
  address?: () => { port: number } | string | null
}
export type CreateServerFn = () => ListenServer

/** Codes that mean this OS/process has no usable IPv6 loopback — skip `::1`, do not treat as occupied. */
export const IPV6_ABSENT_CODES = new Set(['EADDRNOTAVAIL', 'EAFNOSUPPORT', 'EINVAL', 'ENETUNREACH'])

export type BindAttempt = { ok: true } | { ok: false; code?: string }

/** Try one host. Any listen error other than "no IPv6" is occupied. */
export function tryListen(
  port: number,
  host: string,
  createServer: CreateServerFn = nodeCreateServer as CreateServerFn,
): Promise<BindAttempt> {
  return new Promise((resolve) => {
    const srv = createServer()
    srv.once('error', (err) => resolve({ ok: false, code: err?.code }))
    srv.listen(port, host, () => {
      srv.close(() => resolve({ ok: true }))
    })
  })
}

/**
 * Port is FREE only if bind succeeds on **both** `127.0.0.1` and `::1`.
 * Vite binds `localhost` → `[::1]` on dual-stack hosts; a v4-only probe thought
 * 5173 free while wangba-deck already owned `[::1]:5173` (Mac smoking gun).
 * Skip `::1` when the OS has no IPv6 (EADDRNOTAVAIL / EAFNOSUPPORT / …).
 */
export async function portIsFreeDualStack(
  port: number,
  createServer: CreateServerFn = nodeCreateServer as CreateServerFn,
): Promise<boolean> {
  const v4 = await tryListen(port, '127.0.0.1', createServer)
  if (!v4.ok) return false
  const v6 = await tryListen(port, '::1', createServer)
  if (v6.ok) return true
  if (v6.code && IPV6_ABSENT_CODES.has(v6.code)) return true
  // Occupied on ::1 (or any other v6 listen error) → not free. Mutation target for C1.
  if (!v6.ok) return false
  return true
}

/** Prefer 5173, then walk upward, then fall back to an ephemeral port. */
export async function defaultFindFreePort(
  preferred: number,
  createServer: CreateServerFn = nodeCreateServer as CreateServerFn,
): Promise<number> {
  if (await portIsFreeDualStack(preferred, createServer)) return preferred
  for (let p = preferred + 1; p <= preferred + 50; p++) {
    if (await portIsFreeDualStack(p, createServer)) return p
  }
  return await new Promise<number>((resolve, reject) => {
    const srv = createServer()
    srv.once('error', (err) => reject(err))
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address?.()
      const port = typeof addr === 'object' && addr ? addr.port : 0
      srv.close(() => (port ? resolve(port) : reject(new Error('no ephemeral port'))))
    })
  })
}

function readPositiveInt(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.trim() === '') return fallback
  const n = Number(raw)
  return Number.isFinite(n) && n >= 0 ? n : fallback
}

export function defaultDevServerDeps(over: Partial<DevServerDeps> = {}): DevServerDeps {
  const base: DevServerDeps = {
    spawn: ((command, args, opts) =>
      nodeSpawn(command, args, opts as never) as unknown as ChildLike) as SpawnFn,
    kill: (pid, signal) => {
      process.kill(pid, signal)
    },
    now: () => Date.now(),
    setTimer: (fn, ms) => setTimeout(fn, ms),
    clearTimer: (handle) => clearTimeout(handle as never),
    existsSync: (absPath) => nodeExistsSync(absPath),
    probe: () => defaultProbe(),
    findFreePort: (preferred) => defaultFindFreePort(preferred),
    platform: process.platform,
    env: process.env,
    taskkill: (pid) => {
      nodeSpawn('taskkill', ['/pid', String(pid), '/T', '/F'], {
        windowsHide: true,
        stdio: 'ignore',
      })
    },
    createSlideWatcher: (root) => new SlideIndexWatcher(root, defaultSlideWatchDeps()),
    listSlideIds: listSlideIdsFromFs,
    warn: (message) => console.warn(message),
  }
  return { ...base, ...over }
}

// ── stdout URL parsing (R3 §2 printUrls shape) ──────────────────────────────
const ANSI_RE = /\x1b\[[0-9;]*[A-Za-z]/g
// Local URL as printed by vite/open-slide: 127.0.0.1, localhost, or [::1]. Keep the printed host.
const URL_RE = /https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\]):(\d+)(?:\/[^\s]*)?/g

export function stripAnsi(text: string): string {
  return text.replace(ANSI_RE, '')
}

/**
 * Extract the LAST local URL from a stdout chunk. Tolerates ANSI escapes and
 * both `┃`(U+2503) / `|` row glyphs (they sit before the label, not the URL).
 * Returns null when the chunk carries no URL yet.
 */
export function extractLocalUrl(text: string): { url: string; port: number } | null {
  const clean = stripAnsi(text)
  let match: RegExpExecArray | null = null
  let last: RegExpExecArray | null = null
  URL_RE.lastIndex = 0
  while ((match = URL_RE.exec(clean)) !== null) last = match
  if (!last) return null
  const port = Number(last[1])
  if (!Number.isInteger(port) || port <= 0) return null
  // The URL the CLI printed is the one that actually works: vite binds `localhost` and on
  // modern Node/OS that resolves to ::1 first, so synthesising 127.0.0.1 here hands the
  // built-in browser view an address nothing is listening on (ERR_CONNECTION_REFUSED,
  // blank panel). Keep the printed host verbatim, only normalise the trailing slash.
  const printed = last[0]
  return { url: printed.endsWith('/') ? printed : `${printed}/`, port }
}

/** The forbidden flags that must never reach the child (loopback-only policy). */
export const FORBIDDEN_DEV_FLAGS = ['--host', '--open', '--no-skills-check', '0.0.0.0'] as const

export function argvViolatesPolicy(argv: readonly string[]): boolean {
  return argv.some((a) => FORBIDDEN_DEV_FLAGS.some((f) => a === f || a.includes(f)))
}

// ── Launch argv resolution ──────────────────────────────────────────────────
export type LaunchPlan = {
  command: string
  args: string[]
  /** Human label for diagnostics. */
  via: 'open-slide-bin' | 'npm'
  windowsHide: boolean
  /** win32 only: forward argv to cmd.exe byte-for-byte (see planLaunchWithExists). */
  windowsVerbatimArguments?: boolean
}

/**
 * Prefer `<root>/node_modules/.bin/open-slide{,.cmd}`, else `npm run dev`.
 *
 * Win32 wraps the launch in `cmd.exe /d /s /c …` and MUST pass
 * `windowsVerbatimArguments: true`. Without it Node re-quotes every argv
 * element, so cmd.exe receives a quoted `.cmd` path as the literal command
 * NAME and prints `'"D:\…\node_modules\.bin\open-slide.cmd"' is not
 * recognized as an internal or external command` (measured on x64-win,
 * 2026-10-08: spawn-exit `E_WORKSPACE_SPAWN_FAILED`, while the same command
 * ran fine by hand). The verbatim flag is the documented CVE-2024-27980-safe
 * form for a hand-built cmd line — args reach cmd.exe unchanged and the
 * quoting stays ours, so a project root with spaces still works. Never
 * unquote the bin path. `exists` is injected so the plan is assertable
 * without fs.
 */
export function planLaunchWithExists(
  root: string,
  port: number,
  platform: NodeJS.Platform,
  exists: (absPath: string) => boolean,
): LaunchPlan {
  const binName = platform === 'win32' ? 'open-slide.cmd' : 'open-slide'
  const binPath = pathJoin(root, 'node_modules', '.bin', binName)
  if (exists(binPath)) {
    if (platform === 'win32') {
      return {
        command: 'cmd.exe',
        args: ['/d', '/s', '/c', `cd /d "${root}" && "${binPath}" dev --port ${port}`],
        via: 'open-slide-bin',
        windowsHide: true,
        windowsVerbatimArguments: true,
      }
    }
    return { command: binPath, args: buildOpenSlideDevArgs(port), via: 'open-slide-bin', windowsHide: true }
  }
  if (platform === 'win32') {
    return {
      command: 'cmd.exe',
      args: ['/d', '/s', '/c', `cd /d "${root}" && npm run dev -- --port ${port}`],
      via: 'npm',
      windowsHide: true,
      windowsVerbatimArguments: true,
    }
  }
  return { command: 'npm', args: buildNpmDevArgs(port), via: 'npm', windowsHide: true }
}

// ── Deferred helper ─────────────────────────────────────────────────────────
function deferred<T>(): { promise: Promise<T>; resolve: (v: T) => void; reject: (e: unknown) => void } {
  let resolve!: (v: T) => void
  let reject!: (e: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

// ── The manager ─────────────────────────────────────────────────────────────
export class WorkspaceDevServer {
  private readonly deps: DevServerDeps
  private readonly sessionId: string

  private child: ChildLike | null = null
  private root = ''
  private status: WorkspaceStatus = 'stopped'
  private port: number | undefined
  private url: string | undefined
  private lastError: WorkspaceState['lastError']
  private restarts = 0
  /** Consecutive crashes since the last successful `ready`; the only gate input. */
  private consecutiveCrashes = 0
  /** Crash timestamps — LOG ONLY, never the budget gate (see header). */
  private restartTimes: number[] = []

  private pendingStart: Promise<Result<WorkspaceState>> | null = null
  private pendingReady: { resolve: (v: { url: string; port: number }) => void; reject: (e: unknown) => void; seq: number } | null =
    null
  private startSeq = 0
  private readyTimer: unknown = null
  private graceTimer: unknown = null
  private restartTimer: unknown = null
  private stopping = false
  private timedOut = false
  private sentSignals: string[] = []
  private stderrTail = ''

  private slideWatcher: SlideIndexWatcher | null = null
  /** Slide ids captured on disk when the current child was spawned (startup index). */
  private indexedSlideIds: Set<string> = new Set()
  private refreshing: Promise<Result<WorkspaceState>> | null = null
  private pendingRefresh = false
  private disposed = false

  private readonly listeners = new Set<(s: WorkspaceState) => void>()

  constructor(opts: WorkspaceDevServerOptions) {
    this.deps = opts.deps
    this.sessionId = opts.sessionId ?? ''
  }

  // ── Public surface ────────────────────────────────────────────────────────
  getState(): WorkspaceState {
    return {
      sessionId: this.sessionId,
      root: this.root,
      status: this.status,
      port: this.port,
      url: this.url,
      lastError: this.lastError,
      restarts: this.restarts,
    }
  }

  onState(cb: (state: WorkspaceState) => void): () => void {
    this.listeners.add(cb)
    return () => {
      this.listeners.delete(cb)
    }
  }

  /** Start only if not already ready for this root; dedupes concurrent starts. */
  async ensure(root: string): Promise<Result<WorkspaceState>> {
    if (this.pendingStart) return this.pendingStart
    if (this.child && this.root === root && this.status === 'ready') {
      return { ok: true, value: this.getState() }
    }
    return this.start(root)
  }

  async start(root: string): Promise<Result<WorkspaceState>> {
    // Dedupe: a second start for the same root must NOT spawn a second child.
    // Never return starting/probing as a successful ensure — await the in-flight start,
    // or fail. A child that exists but is not ready is not a success (Mac: stuck 正在启动中).
    if (this.pendingStart) return this.pendingStart
    if (this.child && this.root === root && this.status === 'ready') {
      return { ok: true, value: this.getState() }
    }
    return this.beginStart(root)
  }

  /**
   * Initiate a start. Unlike `start()`, this does NOT consult `pendingStart`,
   * so crash-restarts (which fire while an earlier start's promise may still be
   * settling) always proceed.
   */
  private beginStart(root: string): Promise<Result<WorkspaceState>> {
    const run = this.doStart(root).finally(() => {
      if (this.pendingStart === run) this.pendingStart = null
      if (this.pendingRefresh && !this.refreshing && !this.disposed) {
        this.pendingRefresh = false
        void this.refreshIndex()
      }
    })
    this.pendingStart = run
    return run
  }

  /** UI retry: forget the crash history, then start the last root again. */
  async retry(): Promise<Result<WorkspaceState>> {
    this.restartTimes = []
    this.consecutiveCrashes = 0
    this.restarts = 0
    const root = this.root || this.lastRootHint
    if (!root) return this.fail(WorkspaceErrorCode.SPAWN_FAILED, 'no root to retry')
    return this.start(root)
  }

  /**
   * Slide set changed on disk (a slide was imported/deleted while the server
   * runs) — restart the child so open-slide rebuilds its startup-built index.
   * Deliberate, so it never counts toward the crash-restart budget, and it is
   * merged: a request while a refresh is in flight (or while the server is
   * still starting) queues exactly one follow-up restart, never a storm.
   */
  refreshIndex(): Promise<Result<WorkspaceState>> {
    if (this.disposed || !this.root) return Promise.resolve({ ok: true, value: this.getState() })
    if (this.refreshing) {
      this.pendingRefresh = true
      return this.refreshing
    }
    const run = (async (): Promise<Result<WorkspaceState>> => {
      const inFlight = this.pendingStart
      if (inFlight) {
        try {
          await inFlight
        } catch {
          // The original start already reported its own failure; refresh may still recover it.
        }
      }
      let last: Result<WorkspaceState> = { ok: true, value: this.getState() }
      do {
        this.pendingRefresh = false
        if (this.disposed || !this.root || !this.child) break
        await this.stop()
        if (this.disposed || !this.root) break
        last = await this.beginStart(this.root)
      } while (this.pendingRefresh)
      return last
    })()
    this.refreshing = run.finally(() => {
      this.refreshing = null
    })
    return this.refreshing
  }

  /** Slide ids open-slide will have indexed at its last startup. */
  getIndexedSlideIds(): string[] {
    return [...this.indexedSlideIds].sort()
  }

  private listSlideIdsOnDisk(): string[] {
    try {
      const list = this.deps.listSlideIds ?? listSlideIdsFromFs
      return list(this.root)
    } catch {
      return []
    }
  }

  /**
   * Before navigating an already-ready server to `/s/<slideId>`, make sure its
   * startup-built `virtual:open-slide/slides` index actually contains that
   * slide. A slide folder imported while the dev server runs is on disk but not
   * in the index, so `/s/<id>` would render "Slide not found": restart once so
   * open-slide rescans before the tab navigates. Already-indexed / absent
   * slides are a no-op (no restart storm).
   */
  async ensureSlideIndexed(slideId?: string): Promise<Result<WorkspaceState>> {
    const id = typeof slideId === 'string' ? slideId.trim() : ''
    if (!id || this.disposed || !this.root) return { ok: true, value: this.getState() }
    if (this.status !== 'ready') return { ok: true, value: this.getState() }
    if (this.indexedSlideIds.has(id)) return { ok: true, value: this.getState() }
    if (!this.listSlideIdsOnDisk().includes(id)) return { ok: true, value: this.getState() }
    const res = await this.refreshIndex()
    if (!res.ok) return res
    return { ok: true, value: this.getState() }
  }

  /** Stop the server AND release the slide watcher (registry drop / quit). */
  async dispose(): Promise<void> {
    this.disposed = true
    await this.stop()
    this.slideWatcher?.close()
    this.slideWatcher = null
  }

  private ensureSlideWatcher(): void {
    if (this.slideWatcher || this.disposed || !this.root || !this.deps.createSlideWatcher) return
    const watcher = this.deps.createSlideWatcher(this.root)
    watcher.onChange((change) => this.onSlideSetChanged(change))
    watcher.start()
    this.slideWatcher = watcher
  }

  private onSlideSetChanged(_change: SlideSetChange): void {
    if (this.disposed) return
    if (this.status === 'ready') {
      void this.refreshIndex()
      return
    }
    if (this.status === 'starting' || this.status === 'probing') {
      // Merge: no second start mid-flight; `beginStart` re-checks this flag once
      // the in-flight start settles (and `refreshIndex` re-checks it per loop).
      this.pendingRefresh = true
    }
  }

  async stop(): Promise<Result<WorkspaceState>> {
    this.clearAllTimers()
    const child = this.child
    if (!child) {
      this.stopping = false
      this.setStatus('stopped')
      return { ok: true, value: this.getState() }
    }
    this.stopping = true
    const pid = child.pid
    const settled = deferred<void>()
    let finished = false
    const done = (): void => {
      if (finished) return
      finished = true
      this.clearGraceTimer()
      this.clearReadyTimer()
      this.child = null
      this.stopping = false
      this.setStatus('stopped')
      settled.resolve()
    }
    child.on('exit', () => done())
    this.killTree(pid, 'SIGTERM')
    this.graceTimer = this.deps.setTimer(() => {
      this.graceTimer = null
      this.killTree(pid, 'SIGKILL')
      done()
    }, STOP_GRACE_MS)
    await settled.promise
    return { ok: true, value: this.getState() }
  }

  // ── Internals ─────────────────────────────────────────────────────────────
  private lastRootHint = ''

  private async doStart(root: string): Promise<Result<WorkspaceState>> {
    this.root = root
    this.lastRootHint = root
    this.stopping = false
    this.timedOut = false
    this.sentSignals = []
    this.stderrTail = ''
    this.url = undefined
    this.lastError = undefined
    this.ensureSlideWatcher()

    // (1) probe first — never spawn on a missing toolchain.
    this.setStatus('probing')
    let probe: ProbeResult
    try {
      probe = await this.deps.probe()
    } catch (err) {
      return this.fail(WorkspaceErrorCode.TOOLCHAIN_MISSING, `probe failed: ${String(err)}`)
    }
    if (!probe.ok) {
      return this.fail(
        WorkspaceErrorCode.TOOLCHAIN_MISSING,
        probe.reason ? `toolchain missing (${probe.reason})` : 'toolchain missing',
      )
    }

    // (2) port allocation.
    let requestedPort: number
    try {
      requestedPort = await this.deps.findFreePort(DEFAULT_DEV_PORT)
    } catch (err) {
      return this.fail(WorkspaceErrorCode.PORT_UNAVAILABLE, `no free port: ${String(err)}`)
    }

    // (3) argv / launch.
    const platform = this.deps.platform ?? process.platform
    const plan = planLaunchWithExists(root, requestedPort, platform, this.deps.existsSync)
    if (argvViolatesPolicy(plan.args) || argvViolatesPolicy([plan.command])) {
      return this.fail(WorkspaceErrorCode.SPAWN_FAILED, 'launch argv violates loopback-only policy')
    }
    const env = buildDevEnv(this.deps.env ?? process.env)

    let child: ChildLike
    try {
      child = this.deps.spawn(plan.command, plan.args, {
        cwd: root,
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: platform !== 'win32',
        windowsHide: plan.windowsHide,
        windowsVerbatimArguments: plan.windowsVerbatimArguments,
      })
    } catch (err) {
      return this.fail(WorkspaceErrorCode.SPAWN_FAILED, `spawn threw: ${String(err)}`)
    }
    if (!child || typeof child.on !== 'function') {
      return this.fail(WorkspaceErrorCode.SPAWN_FAILED, 'spawn returned no child handle')
    }

    this.child = child
    this.port = requestedPort
    // Snapshot the slide set this child indexes at startup (F5 / hot-added slides).
    this.indexedSlideIds = new Set(this.listSlideIdsOnDisk())
    // (4) starting.
    this.setStatus('starting')

    const ready = deferred<{ url: string; port: number }>()
    const seq = ++this.startSeq
    this.pendingReady = { resolve: ready.resolve, reject: ready.reject, seq }

    child.on('error', (err) => {
      void err
      this.child = null
      this.rejectPendingReady(seq, ERR_SPAWN)
    })

    child.stderr?.on('data', (chunk) => {
      this.stderrTail = (this.stderrTail + String(chunk)).slice(-STDERR_TAIL_MAX)
    })

    child.stdout?.on('data', (chunk) => {
      const found = extractLocalUrl(String(chunk))
      if (!found) return
      if (found.port !== requestedPort) {
        this.deps.warn?.(
          `[workspace] dev server reported port ${found.port}, requested ${requestedPort}; using reported`,
        )
      }
      this.url = found.url
      this.port = found.port // stdout WINS (open-slide is not strictPort)
      this.clearReadyTimer()
      if (this.pendingReady?.seq === seq) this.pendingReady = null
      // A successful start ends the crash streak (only 'ready' and retry() reset it).
      this.consecutiveCrashes = 0
      this.setStatus('ready')
      ready.resolve(found)
    })

    child.on('exit', (code, signal) => this.onExit(child, code, signal))

    // (5) readiness / timeout.
    const timeoutMs =
      this.deps.startTimeoutMs ?? readPositiveInt((this.deps.env ?? process.env)[START_TIMEOUT_ENV], DEFAULT_START_TIMEOUT_MS)
    const timeoutReached = deferred<never>()
    this.readyTimer = this.deps.setTimer(() => {
      this.readyTimer = null
      timeoutReached.reject(namedError(ERR_TIMEOUT, 'ready-timeout'))
    }, timeoutMs)

    try {
      const found = await Promise.race([ready.promise, timeoutReached.promise])
      return { ok: true, value: { ...this.getState(), port: found.port, url: found.url } }
    } catch (err) {
      this.clearReadyTimer()
      if (this.pendingReady?.seq === seq) this.pendingReady = null
      const name = err instanceof Error ? err.name : ''
      if (name === ERR_CRASH || name === ERR_STOP) {
        // Exit was already classified by onExit (status/timers owned there).
        return {
          ok: false,
          message: `dev server ${name === ERR_STOP ? 'stopped' : 'exited'} during start`,
          fatiaoCode: WorkspaceErrorCode.SPAWN_FAILED,
        }
      }
      if (name === ERR_SPAWN) {
        return this.fail(WorkspaceErrorCode.SPAWN_FAILED, this.spawnFailureMessage('spawn error'))
      }
      // Ready timeout (or unexpected): kill the child, report SPAWN_FAILED.
      this.timedOut = true
      this.killTree(this.child?.pid, 'SIGKILL')
      return this.fail(WorkspaceErrorCode.SPAWN_FAILED, this.spawnFailureMessage(String(err)))
    }
  }

  private rejectPendingReady(seq: number, name: string): void {
    const pr = this.pendingReady
    if (!pr || pr.seq !== seq) return
    this.pendingReady = null
    pr.reject(namedError(name, name))
  }

  private spawnFailureMessage(reason: string): string {
    const tail = this.stderrTail.trim()
    return tail ? `dev server failed (${reason}): ${tail}` : `dev server failed (${reason})`
  }

  private onExit(child: ChildLike, code: unknown, signal: unknown): void {
    void code
    void signal
    if (this.child !== child) return
    this.clearReadyTimer()
    this.child = null
    const seq = this.pendingReady?.seq
    if (this.timedOut) {
      // Timeout path already reported SPAWN_FAILED; swallow the kill echo.
      if (seq !== undefined) this.rejectPendingReady(seq, ERR_CRASH)
      return
    }
    if (this.stopping) {
      // Explicitly stopped: never restart (flag-discriminated).
      this.stopping = false
      if (seq !== undefined) this.rejectPendingReady(seq, ERR_STOP)
      this.setStatus('stopped')
      return
    }
    if (seq !== undefined) this.rejectPendingReady(seq, ERR_CRASH)
    this.handleCrash()
  }

  private handleCrash(): void {
    const now = this.deps.now()
    // Timestamps are the log only. Gating on a pruned window was the D2 defect:
    // each cycle costs backoff + spawn/ready, so a failing spawn slower than
    // RESTART_WINDOW_MS/(max+1) meant the earlier stamps slid out before the 4th
    // crash was counted — the gate could never fire and the backoff never grew.
    this.restartTimes.push(now)
    this.restartTimes = this.restartTimes.filter((t) => now - t < RESTART_WINDOW_MS)
    const max = this.deps.maxRestarts ?? MAX_RESTARTS_PER_WINDOW
    if (this.consecutiveCrashes >= max) {
      this.fail(WorkspaceErrorCode.RESTART_EXHAUSTED, 'dev server kept crashing')
      return
    }
    const base =
      this.deps.restartBackoffMs ??
      readPositiveInt((this.deps.env ?? process.env)[RESTART_BACKOFF_ENV], DEFAULT_RESTART_BACKOFF_MS)
    const delay = base * 2 ** this.consecutiveCrashes
    this.consecutiveCrashes += 1
    this.restarts += 1
    this.setStatus('starting')
    this.restartTimer = this.deps.setTimer(() => {
      this.restartTimer = null
      void this.beginStart(this.root)
    }, delay)
  }

  private killTree(pid: number | undefined, signal: NodeJS.Signals): void {
    if (pid === undefined) return
    if (this.sentSignals.includes(signal)) return // kill once per signal
    this.sentSignals.push(signal)
    const platform = this.deps.platform ?? process.platform
    if (platform === 'win32') {
      if (this.deps.taskkill) {
        this.deps.taskkill(pid)
        return
      }
      this.deps.kill(pid, signal)
      return
    }
    // POSIX: negative pid nukes the whole process group (detached spawn).
    try {
      this.deps.kill(-pid, signal)
    } catch {
      this.deps.kill(pid, signal)
    }
  }

  private fail(code: string, message: string): Result<WorkspaceState> {
    this.clearAllTimers()
    this.lastError = { message, fatiaoCode: code }
    if (code === WorkspaceErrorCode.TOOLCHAIN_MISSING || code === WorkspaceErrorCode.PORT_UNAVAILABLE) {
      this.setStatus('unavailable')
    } else {
      this.setStatus('crashed')
    }
    return { ok: false, message, fatiaoCode: code }
  }

  private setStatus(status: WorkspaceStatus): void {
    this.status = status
    this.emit()
  }

  private emit(): void {
    const snapshot = this.getState()
    for (const cb of this.listeners) cb(snapshot)
  }

  private clearReadyTimer(): void {
    if (this.readyTimer !== null) {
      this.deps.clearTimer(this.readyTimer)
      this.readyTimer = null
    }
  }

  private clearGraceTimer(): void {
    if (this.graceTimer !== null) {
      this.deps.clearTimer(this.graceTimer)
      this.graceTimer = null
    }
  }

  private clearAllTimers(): void {
    this.clearReadyTimer()
    this.clearGraceTimer()
    if (this.restartTimer !== null) {
      this.deps.clearTimer(this.restartTimer)
      this.restartTimer = null
    }
  }
}
