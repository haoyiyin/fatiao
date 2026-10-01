/**
 * officeCli.ts — P1-C3: make the bundled engine CLI discoverable to the skills.
 *
 * WHAT THE SKILLS NEED
 * The skill scripts are Python. They no longer hardcode `soffice`: the shared helper
 * (`resources/skills/fatiao-docs/scripts/office/soffice.py`) resolves a backend in the
 * order `FATIAO_OFFICE_CLI` > `<resources>/office/bin/dsoffice` > `dsoffice` on PATH >
 * `soffice` on PATH, and then runs it with that backend's own argument shape. Two of
 * those four steps are the host's job:
 *
 *   1. export `FATIAO_OFFICE_CLI` — the full command of the launcher this repo ships;
 *   2. PREPEND `<resources>/office/bin` to `process.env.PATH`, so a bare `dsoffice`
 *      also resolves for the agent's own shell and for anything that only consults PATH.
 *
 * WHY PREPEND, AND WHY BOTH
 * `soffice` must stay reachable (a machine with LibreOffice installed keeps working,
 * and that is the deliberate last-resort fallback). Prepending means the bundled engine
 * wins over an unrelated `dsoffice`/`soffice` earlier on PATH, without removing either.
 * Exporting the absolute path as well means a caller that never sees PATH (or runs with
 * a rewritten PATH inside the sandbox) still gets the bundled engine first.
 *
 * FAIL-CLOSED, BUT NOT LOUD
 * Nothing is exported when the launcher is not on disk (a dev checkout that never ran
 * `stage-office-engine.mjs`, or a build that dropped the payload): exporting a path to a
 * non-existent file would turn "engine not bundled" into "spawn failed ENOENT", which is
 * a worse diagnosis than one clear "no office engine and no LibreOffice" from Python.
 * The Python side is unchanged by that choice — it just falls through to PATH.
 *
 * NO ISOLATION PROMISE
 * This is environment plumbing only. It does not verify that the payload is complete,
 * does not spawn anything, and does not make the engine sandboxed; the engine child is
 * started by the worker under the same sandbox rules as any other child process.
 */
import { existsSync } from 'node:fs'
import { delimiter, join, resolve as resolvePath } from 'node:path'

/** Windows needs the batch shim; POSIX gets the shell launcher of the same name. */
export function officeLauncherName(platform: NodeJS.Platform = process.platform): string {
  return platform === 'win32' ? 'dsoffice.cmd' : 'dsoffice'
}

/** `<resources>/office/bin` — the directory prepended to PATH. */
export function officeBinDir(resourcesDir: string): string {
  return join(resourcesDir, 'office', 'bin')
}

/** The environment variable the Python helper reads first. */
export const OFFICE_CLI_ENV = 'FATIAO_OFFICE_CLI'

export type OfficeCliOptions = {
  /** `process.resourcesPath` override (packaged). */
  resourcesPath?: string
  /** `app.getAppPath()` override. */
  appPath?: string
  /** Extra `<resources>` candidates to try first (tests pass a temp tree). */
  extraResourcesDirs?: string[]
  /** cwd used for the upward discovery walk. */
  cwd?: string
  /** Platform override (tests). */
  platform?: NodeJS.Platform
  /** Existence probe override; defaults to fs.existsSync. */
  exists?: (path: string) => boolean
}

export type OfficeCliResolution = {
  /** The `<resources>` dir whose `office/bin/<launcher>` exists, or null. */
  resourcesDir: string | null
  binDir: string | null
  launcher: string
  /** Absolute launcher path (only when `resourcesDir` is non-null). */
  cliPath: string | null
  /** Every `<resources>` candidate considered, in order — diagnostics and tests. */
  candidates: string[]
}

function pushUnique(list: string[], value: string | undefined): void {
  if (!value) return
  const abs = resolvePath(value)
  if (!list.includes(abs)) list.push(abs)
}

/**
 * This module's own directory, when the runtime provides one.
 *
 * The packaged main process is bundled as CJS (`__dirname` exists) but the selfchecks and other
 * dev tooling load this file as real **ESM**, where a bare `__dirname` reference is a
 * `ReferenceError` — a hard crash, not a miss. `typeof` on an undeclared identifier is safe in both
 * worlds, so probe it instead of referencing it. (`import.meta.url` is deliberately not used: it
 * would have to survive a CJS bundle.)
 */
function moduleDir(): string | undefined {
  try {
    return typeof __dirname === 'string' && __dirname ? __dirname : undefined
  } catch {
    return undefined
  }
}

/**
 * Candidate `<resources>` directories, in priority order.
 *
 * Packaged: `process.resourcesPath` (electron-builder puts `resources/office/bin`
 * next to `app.asar`, which is exactly where the launcher's own relative walk
 * expects it). Dev: the repo-shaped `apps/desktop/resources`, found from
 * app.getAppPath(), cwd, or this module's own directory — the same layered
 * discovery `skillsStore.findSeedSource()` uses for `resources/skills`.
 */
export function resourcesCandidates(opts: OfficeCliOptions = {}): string[] {
  const out: string[] = []
  for (const dir of opts.extraResourcesDirs ?? []) pushUnique(out, dir)

  const resourcesPath =
    opts.resourcesPath ?? (typeof process.resourcesPath === 'string' ? process.resourcesPath : undefined)
  pushUnique(out, resourcesPath)

  const bases: string[] = []
  pushUnique(bases, opts.appPath)
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { app } = require('electron') as typeof import('electron')
    if (typeof app?.getAppPath === 'function') pushUnique(bases, app.getAppPath())
  } catch {
    /* plain node / selfcheck */
  }
  pushUnique(bases, opts.cwd ?? (typeof process.cwd === 'function' ? process.cwd() : undefined))
  pushUnique(bases, moduleDir())

  for (const base of bases) {
    let dir = resolvePath(base)
    for (let i = 0; i < 12; i++) {
      pushUnique(out, join(dir, 'resources'))
      pushUnique(out, join(dir, 'apps', 'desktop', 'resources'))
      const parent = resolvePath(dir, '..')
      if (parent === dir) break
      dir = parent
    }
  }
  return out
}

/**
 * Locate the bundled launcher. Never throws: "not shipped here" is a normal result
 * (`resourcesDir: null`) that the caller turns into "export nothing".
 */
export function resolveOfficeCliLauncher(opts: OfficeCliOptions = {}): OfficeCliResolution {
  const launcher = officeLauncherName(opts.platform ?? process.platform)
  const exists = opts.exists ?? existsSync
  const candidates = resourcesCandidates(opts)
  for (const resourcesDir of candidates) {
    const binDir = officeBinDir(resourcesDir)
    const cliPath = join(binDir, launcher)
    try {
      if (exists(cliPath)) {
        return { resourcesDir, binDir, launcher, cliPath, candidates }
      }
    } catch {
      /* unreadable candidate: keep looking */
    }
  }
  return { resourcesDir: null, binDir: null, launcher, cliPath: null, candidates }
}

/**
 * Export FATIAO_OFFICE_CLI and prepend `<resources>/office/bin` to PATH, in place.
 *
 * Idempotent: running it twice does not duplicate the PATH entry, and the value is
 * always re-derived from disk so a stale exported path cannot survive a re-stage.
 * Returns whether anything changed (the boot path logs a one-liner when it did).
 */
export function applyOfficeCliEnv(env: NodeJS.ProcessEnv, opts: OfficeCliOptions = {}): boolean {
  const resolved = resolveOfficeCliLauncher(opts)
  if (!resolved.binDir || !resolved.cliPath) {
    // Launcher absent: leave PATH and FATIAO_OFFICE_CLI exactly as they were.
    return false
  }
  let changed = false

  // A path with a space must stay one token; the Python helper runs a quoted value
  // through shlex, so quotes are the contract rather than an escape of last resort.
  const exported = resolved.cliPath.includes(' ') ? `"${resolved.cliPath}"` : resolved.cliPath
  if (env[OFFICE_CLI_ENV] !== exported) {
    env[OFFICE_CLI_ENV] = exported
    changed = true
  }

  const current = env.PATH ?? env.Path ?? ''
  const entries = current.split(delimiter).filter(Boolean)
  if (!entries.includes(resolved.binDir)) {
    const next = [resolved.binDir, ...entries].join(delimiter)
    // Both spellings: Windows tools read `Path`, POSIX reads `PATH`, and the process
    // may already carry either (electron-builder installs inherit `Path`).
    if (env.PATH !== undefined || env.Path === undefined) env.PATH = next
    if (env.Path !== undefined) env.Path = next
    changed = true
  }
  return changed
}

/**
 * The env vars the sandboxed worker must inherit, as `buildWorkerEnv`'s allowlist
 * sees them. Only FATIAO_OFFICE_CLI: PATH is already forwarded by that allowlist
 * (and already augmented by `applyOfficeCliEnv` before any worker spawns), so a
 * second variable would be one more path leak across the sandbox boundary for no
 * behaviour. Returns `{}` when nothing was exported.
 */
export function officeCliWorkerEnv(env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const value = env[OFFICE_CLI_ENV]
  return value ? { [OFFICE_CLI_ENV]: value } : {}
}
