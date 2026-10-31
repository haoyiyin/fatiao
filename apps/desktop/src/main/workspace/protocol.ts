/**
 * workspace/protocol.ts — FROZEN cross-lane contract for the slides workspace.
 *
 * Owner: the integration seam (single writer). Lanes L1..L4/L6 import from here
 * and MUST NOT edit this file; if a lane needs a change, it writes a BLOCKER.
 *
 * Sources of truth:
 *  - PLAN.md §2 (frozen interfaces) + §5.4 (install guidance shape)
 *  - RULING.md R4 (project criterion = open-slide.config.ts AND slides/)
 *
 * Pure module: no electron, no fs at import time, so plain-node selfchecks can
 * import it directly (same discipline as agent/shellLadder.ts).
 */

// ── Error codes (fatiaoCode, namespace workspace.) ──────────────────────────
// Copy goes through i18n (output.workspace.*); these are the machine codes.
export const WorkspaceErrorCode = {
  TOOLCHAIN_MISSING: 'E_WORKSPACE_TOOLCHAIN_MISSING',
  NOT_A_PROJECT: 'E_WORKSPACE_NOT_A_PROJECT',
  SPAWN_FAILED: 'E_WORKSPACE_SPAWN_FAILED',
  PORT_UNAVAILABLE: 'E_WORKSPACE_PORT_UNAVAILABLE',
  RESTART_EXHAUSTED: 'E_WORKSPACE_RESTART_EXHAUSTED',
  UNSUPPORTED_ARTIFACT: 'E_WORKSPACE_UNSUPPORTED_ARTIFACT',
} as const

export type WorkspaceErrorCode = (typeof WorkspaceErrorCode)[keyof typeof WorkspaceErrorCode]

// ── IPC channels ────────────────────────────────────────────────────────────
export const WORKSPACE_CHANNELS = {
  probe: 'workspace:probe',
  open: 'workspace:open',
  close: 'workspace:close',
  getState: 'workspace:getState',
  state: 'workspace:state', // push, main -> renderer
} as const

// ── Project criterion (RULING R4 — the ONLY criterion) ──────────────────────
export const PROJECT_CONFIG_FILE = 'open-slide.config.ts'
export const PROJECT_SLIDES_DIR = 'slides'
/** Ancestor walk cap (PLAN §2). Never climb past the session cwd (caller's jail). */
export const PROJECT_ANCHOR_MAX_DEPTH = 32

/** Minimal fs surface so the walk stays pure/testable (inject `existsSync`). */
export type ExistsFn = (absPath: string) => boolean

/**
 * Walk `startAbs` upward (inclusive) at most `maxDepth` levels looking for a
 * directory that contains BOTH `open-slide.config.ts` and `slides/`.
 * Returns the project root abs path, or null.
 *
 * `startAbs` may be a file or a directory; if it is a file (or an
 * `isDir(startAbs) === false`), the first candidate is its parent — but only
 * when its parent is still within the walk budget. The caller is responsible
 * for jailing `startAbs` inside the session cwd BEFORE calling this.
 *
 * Pure: join/dirname only; existence via the injected `exists`.
 */
export function findProjectRoot(
  startAbs: string,
  exists: ExistsFn,
  opts: { isDir?: (absPath: string) => boolean; maxDepth?: number } = {},
): string | null {
  const maxDepth = opts.maxDepth ?? PROJECT_ANCHOR_MAX_DEPTH
  const isDir = opts.isDir ?? (() => true)
  const sep = startAbs.includes('\\') ? '\\' : '/'
  const norm = (p: string): string => (p.length > 1 && p.endsWith(sep) ? p.slice(0, -1) : p)
  let cur = norm(startAbs)
  // A file start point begins the walk at its directory.
  if (!isDir(cur)) {
    const idx = cur.lastIndexOf(sep)
    if (idx <= 0) return null
    cur = cur.slice(0, idx)
  }
  for (let depth = 0; depth <= maxDepth; depth++) {
    const cfg = cur + sep + PROJECT_CONFIG_FILE
    const slides = cur + sep + PROJECT_SLIDES_DIR
    if (exists(cfg) && exists(slides)) return cur
    const idx = cur.lastIndexOf(sep)
    if (idx <= 0) return null // reached the root without a hit
    const parent = cur.slice(0, idx)
    if (parent === cur) return null
    cur = parent
  }
  return null
}

// ── Toolchain floor (copied verbatim from @open-slide/core|cli engines) ─────
// node: ^20.19.0 || >=22.12.0 — no upper bound pinned.
export const NODE_ENGINE_RANGE = '^20.19.0 || >=22.12.0'
export const NODE_MIN_20_19 = { major: 20, minor: 19, patch: 0 } as const
export const NODE_MIN_22_12 = { major: 22, minor: 12, patch: 0 } as const

/**
 * Does a parsed `vX.Y.Z` satisfy `^20.19.0 || >=22.12.0`?
 * Pure numeric compare, no semver dependency:
 *   20.19 <= v < 21  → true
 *   22.12 <= v       → true
 *   everything else  → false  (including 21.x, 22.0..22.11, 19.x, 23?? no — 23+ is >=22.12 → true)
 * Note `>=22.12.0` is unbounded above, so 23.x/24.x pass.
 */
export function satisfiesNodeRange(v: { major: number; minor: number; patch: number }): boolean {
  const n = v.major * 1_000_000 + v.minor * 1_000 + v.patch
  const m20 = NODE_MIN_20_19.major * 1_000_000 + NODE_MIN_20_19.minor * 1_000 + NODE_MIN_20_19.patch
  const m21 = 21 * 1_000_000
  const m22 = NODE_MIN_22_12.major * 1_000_000 + NODE_MIN_22_12.minor * 1_000 + NODE_MIN_22_12.patch
  if (v.major === 20) return n >= m20
  if (v.major === 21) return false
  return n >= m22
}

/** Parse `v20.19.0` / `20.19.0` / `v22.12.0-rc.1` → numeric triple, or null. */
export function parseNodeVersion(raw: string): { major: number; minor: number; patch: number } | null {
  const m = String(raw).trim().match(/^v?(\d+)\.(\d+)\.(\d+)/)
  if (!m) return null
  return { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]) }
}

// ── ProbeResult (frozen shape, PLAN §2) ─────────────────────────────────────
export type ToolchainProbeEntry = {
  found: boolean
  path?: string
  version?: string
  tooOld?: boolean
  min?: string
}
export type ProbeReason = 'node-missing' | 'npm-missing' | 'node-too-old'
export type InstallHint = { steps: string[]; docsUrl: string; skillSlug: string }
export type ProbeResult = {
  ok: boolean
  node: ToolchainProbeEntry
  npm: ToolchainProbeEntry
  reason?: ProbeReason
  installHint: InstallHint
}

// Guidance constants (PLAN §5.4 / RULING R4). The COPY lives in i18n
// (output.workspace.*); these are the non-localized anchors.
export const WORKSPACE_DOCS_URL = 'https://open-slide.dev/docs'
export const NODE_DOWNLOAD_URL = 'https://nodejs.org/'
/** Must match the skill worktree (RULING R3: resources/skills/fatiao-slides). */
export const SLIDES_SKILL_SLUG = 'fatiao-slides'

// ── WorkspaceState (frozen shape, PLAN §2) ──────────────────────────────────
export type WorkspaceStatus =
  | 'probing'
  | 'starting'
  | 'ready'
  | 'crashed'
  | 'stopped'
  | 'unavailable'
export type WorkspaceState = {
  /** #192: the first-opener session hint; `''` when opened with no session (Library path). */
  sessionId: string
  root: string
  status: WorkspaceStatus
  port?: number
  url?: string
  tabId?: string
  lastError?: { message: string; fatiaoCode?: string }
  restarts: number
}

/** Renderer-side mirror stored on `session.workspaces[absRoot]`. */
export type WorkspaceTabState = {
  tabId?: string
  status: WorkspaceStatus
  port?: number
  url?: string
}

// ── Dev server launch contract (PLAN §2 "dev server 启动契约") ───────────────
export const DEFAULT_DEV_PORT = 5173

/**
 * argv AFTER the program name, for `npm`:
 *   npm run dev -- --port <p>
 * NEVER `--host` (loopback only), NEVER `--open` (we open the view ourselves),
 * NEVER `--no-skills-check` (keep the drift check), NEVER `0.0.0.0`.
 */
export function buildNpmDevArgs(port: number): string[] {
  return ['run', 'dev', '--', '--port', String(port)]
}

/**
 * argv for the local `node_modules/.bin/open-slide` fallback:
 *   open-slide dev --port <p>
 */
export function buildOpenSlideDevArgs(port: number): string[] {
  return ['dev', '--port', String(port)]
}

/** Env overrides that must be injected into every dev-server child. */
export function buildDevEnv(base: NodeJS.ProcessEnv, augmentedPath?: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base, NO_COLOR: '1', CI: '1' }
  if (augmentedPath) env.PATH = augmentedPath
  return env
}

// ── Result envelope (mirrors browser/*.ipc.ts Ok/Err) ───────────────────────
export type Ok<T> = { ok: true; value: T }
export type Err = { ok: false; message: string; fatiaoCode?: string }
export type Result<T> = Ok<T> | Err

// ── i18n key prefix (PLAN §2 / §6.5) ────────────────────────────────────────
export const I18N_WORKSPACE_PREFIX = 'output.workspace.'
export const I18N_WORKSPACE_KEYS = {
  title: 'output.workspace.title',
  missingToolchain: 'output.workspace.missingToolchain',
  missingToolchainBody: 'output.workspace.missingToolchainBody',
  docsLink: 'output.workspace.docsLink',
  copyInstallCmd: 'output.workspace.copyInstallCmd',
  statusStarting: 'output.workspace.statusStarting',
  statusReady: 'output.workspace.statusReady',
  statusCrashed: 'output.workspace.statusCrashed',
  statusUnavailable: 'output.workspace.statusUnavailable',
  restart: 'output.workspace.restart',
  openInBrowser: 'output.workspace.openInBrowser',
  notAProject: 'output.workspace.notAProject',
  unsupportedArtifact: 'output.workspace.unsupportedArtifact',
} as const
