/**
 * workspace/depsBootstrap.ts — make an imported slides project RUNNABLE.
 *
 * `probeToolchain()` only REPORTS an `installHint`; nothing in the app ever
 * performed those steps. A freshly imported `.pptx` session therefore has
 * `package.json` + `slides/…` and no `node_modules`, so `npm run dev` dies with
 * `'open-slide' is not recognized as an internal or external command`, and even
 * after a hand install the dev server refuses to start with
 * `Built-in skills are out of date … run open-slide sync:skills`
 * (measured 2026-10-22, session 20261021130045, both win-x64 and Linux).
 *
 * So, before the dev server is created:
 *   1. skip when `<root>/node_modules/.bin/open-slide{,.cmd}` exists (the
 *      measured 0-exit path — a built project pays nothing);
 *   2. `<npm> install --no-audit --no-fund` in `<root>`, the probe's node dir
 *      prepended to PATH (a provisioned node is not on the inherited PATH);
 *   3. `<npm> run sync:skills` — idempotent, a non-zero exit is NOT fatal.
 *
 * Budget: a COLD install is the expensive step. #149 measured
 * `added 390 packages in 13m` on a packaged win-x64 box, so the old 240 s
 * default reported a false failure on every first import (the install then kept
 * running and finished at 13 min). Default is now 1 800 000 ms (30 min, >2×
 * that measurement); `FATIAO_WORKSPACE_DEPS_TIMEOUT_MS` still overrides it and
 * `depsTimeoutMs()` stays junk-tolerant. Documented here because the number is
 * the fix: raising it in the selfcheck without touching this header repeats #149.
 *
 * Kill: a timeout kills the WHOLE process tree — win32 `taskkill /F /T /PID`
 * (spawnSync, 5 s cap, `windowsHide`), posix `kill(-pid, SIGKILL)` on a
 * `detached: true` child with the direct-kill fallback. Mirrors
 * `agent/bashGuard.ts:killTree` semantics but does NOT import it (that module
 * pulls electron-side deps); the injected `run` seam stays pure. The kill is
 * issued before the call settles, so when the caller gets a failure the install
 * really is dead: a Retry cannot race an orphan that is still writing
 * `node_modules`.
 *
 * Report: only the last 4 KiB of output is kept and — on any install failure,
 * timeout included — that tail ENDS the returned message, so the crashed panel
 * shows the real reason instead of "dev server exited during start". A
 * `timedOut` install is a hard failure: no `sync:skills` follows it.
 *
 * Pure module: node builtins + injected `run`/`exists`, never imports electron.
 * The project root only ever travels as `cwd` — it is never interpolated into a
 * shell string (the win32 line embeds the probe's already-verified npm path).
 */
import { spawn, spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { dirname as win32Dirname } from 'node:path/win32'

export const DEPS_TIMEOUT_ENV = 'FATIAO_WORKSPACE_DEPS_TIMEOUT_MS'
/**
 * Cold `npm install` budget. #149 measured 13 min (390 packages) on a packaged
 * win-x64 box; 30 min leaves headroom for a slow registry without pretending a
 * stuck install is progress. Override: `FATIAO_WORKSPACE_DEPS_TIMEOUT_MS`.
 */
export const DEFAULT_DEPS_TIMEOUT_MS = 1_800_000
/** After a kill, wait at most this long for `close` before settling anyway. */
export const DEPS_KILL_SETTLE_MS = 2_000
/** Only the tail is kept — a full npm log is megabytes and nobody reads it. */
export const DEPS_TAIL_MAX_CHARS = 4096

const BIN_NAMES = ['open-slide', 'open-slide.cmd'] as const
const INSTALL_ARGS = ['install', '--no-audit', '--no-fund'] as const
const SYNC_ARGS = ['run', 'sync:skills'] as const

// ── Injected dependencies ───────────────────────────────────────────────────
export type DepsRunOpts = {
  cwd: string
  env: NodeJS.ProcessEnv
  timeoutMs: number
  /** Drives the kill FORM (taskkill vs process group); defaults to process.platform. */
  platform?: NodeJS.Platform
  /** win32: hand the pre-built cmd.exe line to the child verbatim (never re-quoted). */
  windowsVerbatimArguments?: boolean
}

export type DepsRunResult = {
  status: number | null
  output: string
  timedOut: boolean
  error?: string
}

export type DepsRun = (command: string, args: string[], opts: DepsRunOpts) => Promise<DepsRunResult>

// ── Injected kill seams (so the tree kill is provable without a real npm) ────
export type DepsKillIo = {
  kill: (pid: number, signal: NodeJS.Signals) => unknown
  spawnSync: (
    command: string,
    args: string[],
    opts: { stdio: 'ignore'; windowsHide: boolean; timeout: number },
  ) => unknown
}

export type DepsRunIo = {
  spawn: typeof spawn
  killTree: (pid: number | undefined, platform: NodeJS.Platform) => void
}

export const defaultKillIo: DepsKillIo = {
  kill: (pid, signal) => process.kill(pid, signal),
  spawnSync: (command, args, opts) => spawnSync(command, args, opts),
}

/**
 * Kill the whole process tree of an npm spawn (not just the direct child).
 *
 * win32: `taskkill /F /T /PID <pid>` — sync on purpose, it must complete before
 * we settle (a `cmd.exe /c npm.cmd` install is a GRANDCHILD, so `child.kill()`
 * would leave npm running to completion after we already reported failure — the
 * #149 `WS_OPEN ok:false` + `WS_FINAL ready` pair).
 * posix: the child is spawned `detached: true`, so `kill(-pid)` nukes the group;
 * the direct kill is the fallback when the group is already gone.
 */
export function killDepsTree(
  pid: number | undefined,
  platform: NodeJS.Platform,
  io: DepsKillIo = defaultKillIo,
): void {
  if (!pid) return
  try {
    if (platform === 'win32') {
      io.spawnSync('taskkill', ['/F', '/T', '/PID', String(pid)], {
        stdio: 'ignore',
        windowsHide: true,
        timeout: 5_000,
      })
      return
    }
    try {
      io.kill(-pid, 'SIGKILL')
    } catch {
      io.kill(pid, 'SIGKILL')
    }
  } catch {
    /* already dead */
  }
}

export type DepsBootstrapDeps = {
  exists: (absPath: string) => boolean
  run: DepsRun
  platform: NodeJS.Platform
  env: NodeJS.ProcessEnv
  timeoutMs: number
  /** Status push before EACH step, so the panel is never blank while npm works. */
  onStarting?: () => void
  warn?: (message: string) => void
}

export type DepsBootstrapResult =
  | { ok: true; skipped: boolean; syncTail?: string }
  | { ok: false; step: 'install'; message: string }

// ── Env tuning ──────────────────────────────────────────────────────────────
/** Positive-ms timeout from the env, else the default. Junk falls back quietly. */
export function depsTimeoutMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env[DEPS_TIMEOUT_ENV]
  if (raw === undefined || raw.trim() === '') return DEFAULT_DEPS_TIMEOUT_MS
  const n = Number(raw)
  return Number.isFinite(n) && n > 0 ? n : DEFAULT_DEPS_TIMEOUT_MS
}

/**
 * argv for one npm step. On win32 `npm` is a `.cmd` shim, so it runs through
 * `cmd.exe /d /s /c` with `windowsVerbatimArguments` (same form devServer.ts
 * uses): without verbatim a path with spaces is re-quoted into garbage. The
 * npm path is quoted because it may live in `C:\Program Files\nodejs`; the
 * project root is NOT in the string — it only travels as `cwd`.
 */
export function buildDepsCommand(
  platform: NodeJS.Platform,
  npmPath: string,
  args: readonly string[],
): { command: string; args: string[]; windowsVerbatimArguments?: boolean } {
  if (platform === 'win32') {
    return {
      command: 'cmd.exe',
      args: ['/d', '/s', '/c', `"${npmPath}" ${args.join(' ')}`],
      windowsVerbatimArguments: true,
    }
  }
  return { command: npmPath, args: [...args] }
}

/**
 * Probed node's own dir first, then the inherited PATH.
 *
 * Windows env keys are case-INSENSITIVE but a spread `{...process.env}` makes
 * them plain own props: the real key may be `Path`, so writing `PATH` adds a
 * SECOND key with only the node dir — cmd.exe then disappears from the child's
 * PATH and `spawn('cmd.exe')` dies with ENOENT (measured on win-x64: the whole
 * `npm install` step failed while a hand-run npm worked). So: find whichever
 * spelling exists, and prepend to THAT one.
 */
export function withNodeOnPath(
  base: NodeJS.ProcessEnv,
  nodePath: string | undefined,
  platform: NodeJS.Platform,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base, NO_COLOR: '1', CI: '1' }
  if (!nodePath) return env
  // platform-aware so the win32 branch is exercisable from a posix CI host too.
  const dir = platform === 'win32' ? win32Dirname(nodePath) : dirname(nodePath)
  const delim = platform === 'win32' ? ';' : ':'
  const caseInsensitive = platform === 'win32'
  const key = caseInsensitive
    ? Object.keys(env).find((k) => k.toUpperCase() === 'PATH') ?? 'PATH'
    : 'PATH'
  const cur = env[key]
  if (typeof cur === 'string' && cur && !cur.split(delim).includes(dir)) {
    env[key] = `${dir}${delim}${cur}`
  } else if (!cur) {
    env[key] = dir
  }
  return env
}

// ── Real run (bounded, tail-capturing) ──────────────────────────────────────
export const defaultDepsRunIo: DepsRunIo = {
  spawn,
  killTree: (pid, platform) => killDepsTree(pid, platform),
}

export function defaultDepsRun(io: DepsRunIo = defaultDepsRunIo): DepsRun {
  return (command, args, opts) =>
    new Promise<DepsRunResult>((settle) => {
      const platform = opts.platform ?? process.platform
      let output = ''
      let timedOut = false
      let done = false
      let timer: ReturnType<typeof setTimeout> | undefined
      let settleTimer: ReturnType<typeof setTimeout> | undefined
      const finish = (r: Omit<DepsRunResult, 'output'>): void => {
        if (done) return
        done = true
        if (timer) clearTimeout(timer)
        if (settleTimer) clearTimeout(settleTimer)
        settle({ ...r, output })
      }
      const collect = (chunk: unknown): void => {
        output = (output + String(chunk)).slice(-DEPS_TAIL_MAX_CHARS)
      }
      let child: ReturnType<typeof spawn>
      try {
        child = io.spawn(command, args, {
          cwd: opts.cwd,
          env: opts.env,
          stdio: ['ignore', 'pipe', 'pipe'],
          windowsHide: true,
          // Own process group on posix so `kill(-pid)` reaches npm's tree.
          detached: platform !== 'win32',
          ...(opts.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
        })
      } catch (err) {
        settle({ status: null, output: '', timedOut: false, error: errText(err) })
        return
      }
      timer = setTimeout(() => {
        timedOut = true
        // Whole tree, not the direct child: on win32 the install is a grandchild
        // of cmd.exe, on posix it sits in the child's own group. Errors are the
        // kill seam's problem (it swallows "already dead").
        io.killTree(child.pid, platform)
        // A foreign process may still hold the pipes; never hang the caller.
        settleTimer = setTimeout(() => finish({ status: null, timedOut }), DEPS_KILL_SETTLE_MS)
      }, opts.timeoutMs)
      child.stdout?.on('data', collect)
      child.stderr?.on('data', collect)
      child.on('error', (err) => finish({ status: null, timedOut, error: errText(err) }))
      child.on('close', (code) => finish({ status: typeof code === 'number' ? code : null, timedOut }))
    })
}

export function defaultBootstrapDeps(over: Partial<DepsBootstrapDeps> = {}): DepsBootstrapDeps {
  const env = over.env ?? process.env
  const base: DepsBootstrapDeps = {
    exists: (absPath) => {
      try {
        return existsSync(absPath)
      } catch {
        return false
      }
    },
    run: defaultDepsRun(),
    platform: process.platform,
    env,
    timeoutMs: depsTimeoutMs(env),
    warn: (message) => console.warn(message),
  }
  return { ...base, ...over }
}

// ── The bootstrap ───────────────────────────────────────────────────────────
/** True when the project already has the vendored CLI (nothing to do). */
export function hasBuiltBin(root: string, exists: (absPath: string) => boolean): boolean {
  for (const name of BIN_NAMES) {
    if (exists(join(root, 'node_modules', '.bin', name))) return true
  }
  return false
}

export async function bootstrapWorkspaceDeps(
  root: string,
  toolchain: { npmPath?: string; nodePath?: string },
  overrides: Partial<DepsBootstrapDeps> = {},
): Promise<DepsBootstrapResult> {
  const deps = defaultBootstrapDeps(overrides)
  const timeoutMs = deps.timeoutMs > 0 ? deps.timeoutMs : DEFAULT_DEPS_TIMEOUT_MS

  if (hasBuiltBin(root, deps.exists)) return { ok: true, skipped: true }

  const npmPath = toolchain.npmPath ?? ''
  if (!npmPath) {
    return {
      ok: false,
      step: 'install',
      message: 'toolchain probe returned no npm path; cannot install the slides project dependencies',
    }
  }

  const env = withNodeOnPath(deps.env, toolchain.nodePath, deps.platform)
  const runStep = (args: readonly string[]): Promise<DepsRunResult> => {
    const plan = buildDepsCommand(deps.platform, npmPath, args)
    return deps.run(plan.command, plan.args, {
      cwd: root,
      env,
      timeoutMs,
      platform: deps.platform,
      ...(plan.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
    })
  }

  // (1) install — fatal. Nothing below can work without `node_modules`.
  deps.onStarting?.()
  const install = await runStep(INSTALL_ARGS)
  if (install.timedOut || install.error || install.status !== 0) {
    // Truthful on timeout: the tree was killed, so say it was stopped and how
    // long it ran — never let this read like npm exited by itself.
    const why = install.timedOut
      ? `timed out after ${timeoutMs}ms; install was stopped and its process tree was killed`
      : install.error
        ? install.error
        : `exit ${install.status === null ? 'null' : install.status}`
    // The tail is LAST: the crashed panel prints this verbatim, and the real
    // npm reason ("E404", "ENOTFOUND registry", …) is in there.
    return { ok: false, step: 'install', message: `npm install failed (${why})${tailSuffix(install.output)}` }
  }

  // (2) sync:skills — idempotent, deliberately non-fatal (the install already
  // succeeded; a stale-skills complaint is the dev server's call to make).
  deps.onStarting?.()
  const sync = await runStep(SYNC_ARGS)
  const syncTail = sync.output.trim()
  if (sync.timedOut || sync.error || sync.status !== 0) {
    const why = sync.timedOut
      ? `timed out after ${timeoutMs}ms`
      : sync.error
        ? sync.error
        : `exit ${sync.status === null ? 'null' : sync.status}`
    deps.warn?.(`[workspace] npm run sync:skills did not succeed (${why})${tailSuffix(sync.output)}`)
  }
  return { ok: true, skipped: false, ...(syncTail ? { syncTail } : {}) }
}

function tailSuffix(output: string): string {
  const tail = output.trim()
  return tail ? `: ${tail}` : ''
}

function errText(err: unknown): string {
  if (err instanceof Error) return err.message
  return String(err)
}
