/**
 * workspace/nodeProvision.ts — host-managed Node.js provisioning for the slides workspace.
 *
 * ARM Windows has no usable system node path from inside the sandbox (Low-IL token +
 * fsJail write roots limited to the session dir): `mkdir ~/.local` is denied, winget
 * fails silently / Access is denied, and skill-side `.mjs` installers cannot run without
 * node (chicken-and-egg). The agent proved a session-local node runs fine, but the host
 * probe could never see it (no FATIAO_NODE_PATH writer, session dir not searched).
 *
 * Fix: the host provisions its own node OUTSIDE the sandbox (user data dir), verifies it,
 * and exports FATIAO_NODE_PATH / FATIAO_NPM_PATH (+ PATH prepend) so both the probe and
 * the sandboxed worker see it. The workspace open path calls `ensureProvisionedNode()`
 * when the probe reports `node-missing` / `node-too-old` / `npm-missing` (the last one
 * heals installs whose node survived but whose `bin/npm` symlink was rewritten to a dead
 * absolute path by the old stage copy — 2026-10-09 darwin-arm64), then re-probes.
 *
 * Structure: pure core (importable by a plain-node selfcheck — no static electron import)
 * + thin async shell (`ensureProvisionedNode`) that resolves `userData` via dynamic
 * `import('electron')` with env fallbacks. Same discipline as `toolchain.ts`.
 */
import { spawnSync } from 'node:child_process'
import { cpSync, existsSync as fsExistsSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { homedir, tmpdir } from 'node:os'
import { parseNodeVersion, satisfiesNodeRange } from './protocol'

// ── Constants ───────────────────────────────────────────────────────────────
/** Default node version (proven usable on ARM Windows). Overridable via FATIAO_NODE_VERSION. */
export const DEFAULT_NODE_VERSION = '22.23.3'
export const NODE_VERSION_ENV = 'FATIAO_NODE_VERSION'
export const PROVISION_DIR_ENV = 'FATIAO_NODE_PROVISION_DIR'
export const PROVISION_TIMEOUT_ENV = 'FATIAO_NODE_PROVISION_TIMEOUT_MS'
export const DEFAULT_PROVISION_TIMEOUT_MS = 180_000
/** Points at a staged `resources/toolchain/<platform>` dir; the `node/` child is copied. */
export const BUNDLED_DIR_ENV = 'FATIAO_NODE_BUNDLED_DIR'

const NODE_DIST_BASE = 'https://nodejs.org/dist'
const NODE_MIRROR_BASE = 'https://registry.npmmirror.com/-/binary/node'

export type ProvisionReason = 'download' | 'extract' | 'verify' | 'unsupported'
export type ProvisionResult =
  | { ok: true; nodePath: string; npmPath: string; provisionRoot: string; version: string; skipped: boolean }
  | { ok: false; reason: ProvisionReason; message: string; provisionRoot: string }

// ── Pure helpers ────────────────────────────────────────────────────────────
/**
 * Platform/arch → nodejs.org dist tag. Same mapping as the skill-side
 * `distTag()` mirrors the mapping the fatiao-slides skill documents for manual
 * installs (arm64/x64 → win-arm64/win-x64/…; unknown arch falls back to x64).
 */
export function distTag(platform: string, arch: string): string {
  const a = arch === 'arm64' ? 'arm64' : 'x64'
  if (platform === 'win32') return `win-${a}`
  if (platform === 'darwin') return `darwin-${a}`
  return `linux-${a}`
}

/** `true` when the host can provision node for this platform. */
export function provisionSupported(platform: string): boolean {
  return platform === 'win32' || platform === 'darwin' || platform === 'linux'
}

/**
 * Staged-payload directory id (`resources/toolchain/<id>`, staged by
 * scripts/stage-node.mjs). Same normalization as distTag: arm64 stays, any
 * other arch falls back to x64.
 */
export function bundledPlatformId(platform: string, arch: string): string {
  const a = arch === 'arm64' ? 'arm64' : 'x64'
  const p = platform === 'win32' ? 'win32' : platform === 'darwin' ? 'darwin' : 'linux'
  return `${p}-${a}`
}

/**
 * Tier [0] source: the payload staged INSIDE the installer by
 * scripts/stage-node.mjs (`resources/toolchain/<id>/node/…`, shipped via
 * electron-builder extraResources). Packaged: `<resourcesPath>/toolchain/<id>`;
 * dev (repo source run on a real machine): the same tree under
 * `apps/desktop/resources/`, found by an upward walk from `__dirname`/cwd.
 * `FATIAO_NODE_BUNDLED_DIR` (pointing at `<...>/toolchain/<id>`) wins over both.
 * Returns undefined when nothing is staged — the caller falls back to download.
 * Path probing uses HOST separators: unlike the probe's env math, this touches
 * the real filesystem of the machine we run on.
 */
export function resolveBundledToolchainDir(opts: {
  platform?: string
  arch?: string
  env?: NodeJS.ProcessEnv
  resourcesPath?: string
  cwd?: string
  moduleDir?: string
  existsSync?: (p: string) => boolean
} = {}): string | undefined {
  const env = opts.env ?? process.env
  const exists = opts.existsSync ?? fsExistsSync
  const platform = opts.platform ?? process.platform
  const arch = opts.arch ?? process.arch
  const id = bundledPlatformId(platform, arch)
  // A staged payload whose `node` runs but whose `npm` is unreachable (its link was
  // rewritten absolute into a deleted temp dir) is the 2026-10-09 darwin-arm64 failure:
  // it must be refused here so the caller falls through to download/repair — never
  // published as a working install.
  const usableStage = (dir: string): boolean => {
    const managed = managedNodePaths(dir, platform)
    if (!exists(managed.nodePath)) return false
    if (platform !== 'win32' && !exists(managed.npmPath)) return false
    return true
  }
  const stageView = (base: string | undefined): string | undefined => {
    if (!base) return undefined
    const dir = join(base, 'toolchain', id)
    return usableStage(dir) ? dir : undefined
  }

  const override = env[BUNDLED_DIR_ENV]?.trim()
  if (override) return usableStage(override) ? override : undefined

  const direct = stageView(
    opts.resourcesPath ?? (typeof process.resourcesPath === 'string' ? process.resourcesPath : undefined),
  )
  if (direct) return direct

  let moduleDir = opts.moduleDir
  if (moduleDir === undefined) {
    try {
      moduleDir = typeof __dirname === 'string' && __dirname ? __dirname : undefined
    } catch {
      moduleDir = undefined
    }
  }
  const starts = [moduleDir, opts.cwd ?? process.cwd()].filter((d): d is string => typeof d === 'string' && d.length > 0)
  for (const start of starts) {
    let dir = start
    for (let i = 0; i < 8; i++) {
      const hit = stageView(join(dir, 'resources')) ?? stageView(join(dir, 'apps', 'desktop', 'resources'))
      if (hit) return hit
      const parent = dirname(dir)
      if (parent === dir) break
      dir = parent
    }
  }
  return undefined
}

export function nodeFileName(platform: string, arch: string, version: string): string {
  const tag = distTag(platform, arch)
  const ext = platform === 'win32' ? 'zip' : platform === 'darwin' ? 'tar.gz' : 'tar.xz'
  return `node-v${version}-${tag}.${ext}`
}

/** Primary → mirror failover pair (both verified reachable; mirror returned HTTP 206 locally). */
export function nodeDownloadUrls(platform: string, arch: string, version: string): [string, string] {
  const file = nodeFileName(platform, arch, version)
  return [`${NODE_DIST_BASE}/v${version}/${file}`, `${NODE_MIRROR_BASE}/v${version}/${file}`]
}

export function defaultNodeVersion(env?: NodeJS.ProcessEnv): string {
  const raw = (env ?? process.env)[NODE_VERSION_ENV]?.trim()
  return raw ? raw : DEFAULT_NODE_VERSION
}

export function provisionTimeoutMs(env?: NodeJS.ProcessEnv): number {
  const raw = Number((env ?? process.env)[PROVISION_TIMEOUT_ENV])
  return Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : DEFAULT_PROVISION_TIMEOUT_MS
}

/**
 * Provision root: `<userData>/toolchain` on win32 AND darwin (Electron's appData is
 * ~/Library/Application Support there), `~/.config/Fatiao/toolchain` on other posix.
 * `FATIAO_NODE_PROVISION_DIR` wins over everything. Pure/sync: pass `userData`
 * (the async shell resolves it from electron); without it fall back to
 * APPDATA/HOME-derived defaults so the probe stays testable.
 */
function joinFor(platform: string, ...parts: string[]): string {
  // node:path.join uses the HOST separator, but the probe injects win32 env on any
  // host (selfcheck on linux). Join with the TARGET platform's separator.
  const sep = platform === 'win32' ? '\\' : '/'
  const strip = (s: string, left: boolean, right: boolean): string => {
    let out = s
    if (left) out = out.replace(/^[\\/]+/, '')
    if (right) out = out.replace(/[\\/]+$/, '')
    return out
  }
  return parts
    .map((p, i) => strip(p, i > 0, i < parts.length - 1))
    .filter((p, i) => i === 0 || p.length > 0)
    .join(sep)
}

export function resolveProvisionRoot(opts: {
  platform?: string
  env?: NodeJS.ProcessEnv
  userData?: string
} = {}): string {
  const env = opts.env ?? process.env
  const override = env[PROVISION_DIR_ENV]?.trim()
  if (override) return override
  const platform = opts.platform ?? process.platform
  if (opts.userData) return joinFor(platform, opts.userData, 'toolchain')
  if (platform === 'win32') {
    const appData = env.APPDATA?.trim()
    if (appData) return joinFor(platform, appData, 'Fatiao', 'toolchain')
    const local = env.LOCALAPPDATA?.trim()
    if (local) return joinFor(platform, local, 'Fatiao', 'toolchain')
    return joinFor(platform, homedir(), 'AppData', 'Roaming', 'Fatiao', 'toolchain')
  }
  const home = env.HOME?.trim() || homedir()
  // darwin: Electron's appData is ~/Library/Application Support (NOT ~/.config), and the
  // provision root is <userData>/toolchain there. A darwin fallback of ~/.config would point
  // at a tree the provisioner never writes, so a fresh process could not see a provisioned
  // node (2026-10-09 darwin-arm64 真机 — probe/keychain-free paths only get this fallback).
  if (platform === 'darwin') return joinFor(platform, home, 'Library', 'Application Support', 'Fatiao', 'toolchain')
  return joinFor(platform, home, '.config', 'Fatiao', 'toolchain')
}

/**
 * Final binary locations inside a provision root. Win32: `<root>/node/node.exe` +
 * `npm.cmd` (the zip's top-level `node-v<V>-win-<arch>` dir is renamed to `node/`).
 * Posix: `<root>/node/bin/node` + `bin/npm`.
 */
export function managedNodePaths(
  provisionRoot: string,
  platform?: string,
): { nodePath: string; npmPath: string; nodeDir: string } {
  const p = platform ?? process.platform
  if (p === 'win32') {
    const nodeDir = joinFor(p, provisionRoot, 'node')
    return { nodePath: joinFor(p, nodeDir, 'node.exe'), npmPath: joinFor(p, nodeDir, 'npm.cmd'), nodeDir }
  }
  const nodeDir = joinFor(p, provisionRoot, 'node', 'bin')
  return { nodePath: joinFor(p, nodeDir, 'node'), npmPath: joinFor(p, nodeDir, 'npm'), nodeDir }
}

/** Spawn `<nodePath> -v` and gate it on the frozen engine range. */
export function verifyNodeBinary(nodePath: string): { ok: boolean; version?: string } {
  try {
    const r = spawnSync(nodePath, ['-v'], { encoding: 'utf-8', timeout: 10_000, windowsHide: true })
    if (r.status !== 0 || typeof r.stdout !== 'string' || !r.stdout.trim()) return { ok: false }
    const parsed = parseNodeVersion(r.stdout)
    if (!parsed || !satisfiesNodeRange(parsed)) return { ok: false }
    return { ok: true, version: `v${parsed.major}.${parsed.minor}.${parsed.patch}` }
  } catch {
    return { ok: false }
  }
}

// ── Injectable core ─────────────────────────────────────────────────────────
export type ProvisionDeps = {
  platform?: string
  arch?: string
  env?: NodeJS.ProcessEnv
  userData?: string
  existsSync?: (p: string) => boolean
  download?: (url: string, dest: string, timeoutMs: number) => Promise<boolean>
  extract?: (tarball: string, parent: string, file: string) => boolean
  verify?: (nodePath: string) => { ok: boolean; version?: string }
  removePath?: (p: string) => void
  moveDir?: (src: string, dest: string) => void
  mkdir?: (p: string) => void
  /** Tier [0]: staged `<...>/toolchain/<platform>` dir (see resolveBundledToolchainDir). undefined = nothing bundled. */
  resolveBundledDir?: (platform: string, arch: string) => string | undefined
  /** Tier [0]: copy the staged `node/` tree into the provision root. Injected in tests. */
  copyTree?: (src: string, dest: string) => void
}

async function realDownload(url: string, dest: string, timeoutMs: number): Promise<boolean> {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) })
    if (!res.ok) return false
    const buf = Buffer.from(await res.arrayBuffer())
    if (buf.length === 0) return false
    writeFileSync(dest, buf)
    return true
  } catch {
    return false
  }
}

function realExtract(tarball: string, parent: string, file: string): boolean {
  try {
    // System32 bsdtar handles .zip too; never Expand-Archive (slow, sandbox-irrelevant).
    const flags = file.endsWith('.zip') ? '-xf' : file.endsWith('.tar.xz') ? '-xJf' : '-xzf'
    const r = spawnSync('tar', [flags, tarball, '-C', parent], {
      encoding: 'utf-8',
      timeout: 120_000,
      windowsHide: true,
    })
    return r.status === 0
  } catch {
    return false
  }
}

/**
 * Full state machine: skip-if-verified → download (failover) → extract →
 * rename-to-`node/` → verify. Failures clean up half-finished work. Never throws.
 */
export async function provisionNode(deps: ProvisionDeps = {}): Promise<ProvisionResult> {
  const platform = deps.platform ?? process.platform
  const arch = deps.arch ?? process.arch
  const env = deps.env ?? process.env
  const exists = deps.existsSync ?? fsExistsSync
  const download = deps.download ?? realDownload
  const extract = deps.extract ?? realExtract
  const verify = deps.verify ?? verifyNodeBinary
  const removePath =
    deps.removePath ??
    ((p: string) => {
      try {
        rmSync(p, { recursive: true, force: true })
      } catch {
        /* best-effort */
      }
    })
  const moveDir =
    deps.moveDir ??
    ((src: string, dest: string) => {
      removePath(dest)
      renameSync(src, dest)
    })
  const mkdir =
    deps.mkdir ??
    ((p: string) => {
      mkdirSync(p, { recursive: true })
    })

  if (!provisionSupported(platform)) {
    return { ok: false, reason: 'unsupported', message: `unsupported platform: ${platform}`, provisionRoot: '' }
  }
  const version = defaultNodeVersion(env)
  const provisionRoot = resolveProvisionRoot({ platform, env, userData: deps.userData })
  const { nodePath, npmPath, nodeDir } = managedNodePaths(provisionRoot, platform)
  const timeoutMs = provisionTimeoutMs(env)

  // Both binaries must be reachable: a `node` that runs while `npm` dangles (a rewritten
  // absolute symlink) is the exact broken state this gate must catch and repair, not skip.
  const usable = (): boolean => {
    try {
      return exists(nodePath) && exists(npmPath)
    } catch {
      return false
    }
  }

  const currentOk = (() => {
    try {
      return exists(nodePath) ? verify(nodePath) : { ok: false as const }
    } catch {
      return { ok: false as const }
    }
  })()
  if (currentOk.ok && usable()) {
    return {
      ok: true,
      nodePath,
      npmPath,
      provisionRoot,
      version: currentOk.version ?? version,
      skipped: true,
    }
  }

  // ── Tier [0]: the installer's own payload. No network, no tar, no privilege:
  // just copy `<resources>/toolchain/<id>/node` into the provision root and verify.
  // dstRoot is `<root>/node` on both platforms (the download path's `target`);
  // srcRoot is the same shape inside the staged dir. Posix keeps `<root>/node/bin/node`
  // reachable because the whole tree rides along. Any failure (nothing staged,
  // copy error, verify reject) falls through to the download tiers — [0] may
  // never make things worse. ──────────────────────────────────────────────────
  const resolveBundledDir =
    deps.resolveBundledDir ?? ((p: string, a: string) => resolveBundledToolchainDir({ platform: p, arch: a, env }))
  const copyTree =
    deps.copyTree ??
    ((src: string, dest: string) => {
      // verbatimSymlinks: the posix dist's bin/npm|npx|corepack are RELATIVE symlinks into the
      // same tree. cpSync's default rewrites them to absolute paths into the source (the app
      // bundle — or, for a tree staged by an older stage-node.mjs, a deleted temp dir), so the
      // copied npm dangles while node itself runs; the workspace then reports npm-missing on a
      // machine whose node is fine. Keep the link text verbatim (2026-10-09 darwin-arm64 真机).
      cpSync(src, dest, { recursive: true, force: true, verbatimSymlinks: true })
    })
  if (resolveBundledDir) {
    let bundledDir: string | undefined
    try {
      bundledDir = resolveBundledDir(platform, arch)
    } catch {
      bundledDir = undefined
    }
    if (bundledDir) {
      try {
        const stagedNodeDir = managedNodePaths(bundledDir, platform).nodeDir
        const srcRoot = platform === 'win32' ? stagedNodeDir : dirname(stagedNodeDir)
        const dstRoot = platform === 'win32' ? nodeDir : dirname(nodeDir)
        mkdir(dirname(dstRoot))
        removePath(dstRoot)
        copyTree(srcRoot, dstRoot)
        const bundledVerified = verify(nodePath)
        if (bundledVerified.ok && usable()) {
          return {
            ok: true,
            nodePath,
            npmPath,
            provisionRoot,
            version: bundledVerified.version ?? version,
            skipped: false,
          }
        }
        removePath(dstRoot)
      } catch {
        try {
          removePath(platform === 'win32' ? nodeDir : dirname(nodeDir))
        } catch {
          /* best-effort */
        }
      }
    }
  }

  const file = nodeFileName(platform, arch, version)
  const [primary, mirror] = nodeDownloadUrls(platform, arch, version)
  const tarball = join(tmpdir(), file)
  const parent = dirname(nodeDir) // `<root>` on win32, `<root>/node` on posix
  const extractedDir = join(parent, `node-v${version}-${distTag(platform, arch)}`)

  const cleanup = (): void => {
    removePath(tarball)
    removePath(extractedDir)
  }

  try {
    mkdir(parent)
  } catch {
    return { ok: false, reason: 'extract', message: `cannot create ${parent}`, provisionRoot }
  }

  let downloaded = await download(primary, tarball, timeoutMs)
  if (!downloaded) downloaded = await download(mirror, tarball, timeoutMs)
  if (!downloaded) {
    cleanup()
    return { ok: false, reason: 'download', message: `download failed: ${file}`, provisionRoot }
  }

  let extracted = false
  try {
    extracted = extract(tarball, parent, file)
  } catch {
    extracted = false
  }
  if (!extracted) {
    cleanup()
    return { ok: false, reason: 'extract', message: `extract failed: ${file}`, provisionRoot }
  }

  try {
    // The archive's top-level dir becomes `<root>/node[/bin's parent]`.
    const target = platform === 'win32' ? nodeDir : dirname(nodeDir)
    try {
      if (exists(extractedDir) && extractedDir !== target) moveDir(extractedDir, target)
    } catch {
      cleanup()
      return { ok: false, reason: 'extract', message: 'rename of extracted dir failed', provisionRoot }
    }
    removePath(tarball)
  } catch {
    cleanup()
    return { ok: false, reason: 'extract', message: 'finalize failed', provisionRoot }
  }

  let verified: { ok: boolean; version?: string }
  try {
    verified = verify(nodePath)
  } catch {
    verified = { ok: false }
  }
  if (!verified.ok) {
    // `<bad version>` lands here: downloaded + extracted fine, self-verify rejects.
    removePath(platform === 'win32' ? nodeDir : dirname(nodeDir))
    removePath(tarball)
    return { ok: false, reason: 'verify', message: `self-verify failed: ${nodePath}`, provisionRoot }
  }
  return { ok: true, nodePath, npmPath, provisionRoot, version: verified.version ?? version, skipped: false }
}

// ── Thin shell: single-flight + env export ──────────────────────────────────
let inFlight: Promise<ProvisionResult> | null = null
let didPrependPath = false

async function resolveUserData(): Promise<string | undefined> {
  try {
    const electron = await import('electron')
    const p = electron.app?.getPath?.('userData')
    return typeof p === 'string' && p ? p : undefined
  } catch {
    return undefined
  }
}

function publishToEnv(nodePath: string, npmPath: string, platform: string): void {
  process.env['FATIAO_NODE_PATH'] = nodePath
  process.env['FATIAO_NPM_PATH'] = npmPath
  if (didPrependPath) return
  const dir = dirname(nodePath)
  const delim = platform === 'win32' ? ';' : ':'
  for (const key of ['PATH', 'Path']) {
    const cur = process.env[key]
    if (typeof cur === 'string' && cur) {
      if (!cur.split(delim).includes(dir)) process.env[key] = `${dir}${delim}${cur}`
    }
  }
  didPrependPath = true
}

/**
 * Process-wide single-flight provision. On success, exports FATIAO_NODE_PATH /
 * FATIAO_NPM_PATH and prepends the node dir to PATH once. Never throws.
 */
export function ensureProvisionedNode(overrides: ProvisionDeps = {}): Promise<ProvisionResult> {
  if (inFlight) return inFlight
  inFlight = (async (): Promise<ProvisionResult> => {
    try {
      const platform = overrides.platform ?? process.platform
      const userData = overrides.userData ?? (await resolveUserData())
      const result = await provisionNode({ ...overrides, platform, userData })
      if (result.ok) publishToEnv(result.nodePath, result.npmPath, platform)
      return result
    } catch (err) {
      return {
        ok: false,
        reason: 'download',
        message: err instanceof Error ? err.message : String(err),
        provisionRoot: '',
      }
    }
  })()
  // Clear the slot on failure so a later retry can run again; keep success cached.
  void inFlight.then((r) => {
    if (!r.ok) inFlight = null
  })
  return inFlight
}

/** Test seam: reset single-flight + PATH-prepend state. */
export function __resetProvisionForTest(): void {
  inFlight = null
  didPrependPath = false
}
