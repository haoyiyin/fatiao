/**
 * workspace/toolchain.ts — Probe Node.js/npm BEFORE we ever start the dev
 * server. "Windows without Node installed" is a NORMAL state on the target
 * boxes, so this path is a designed state — it never silently fails and never
 * throws. A probe failure returns a COMPLETE `ProbeResult` (ok:false) plus a
 * raw diagnostic via `onDiagnostic`.
 *
 * Pure module: imports only `node:fs` / `node:child_process` (via the injected
 * defaults) and sibling pure modules (`./protocol`, `../agent/shellLadder`).
 * It NEVER imports electron, so a plain-node selfcheck can prove it directly.
 *
 * Owner: lane L1-toolchain. Contract (`ProbeResult`, guidance anchors) lives in
 * the frozen `./protocol.ts` — this file does NOT edit it.
 *
 * Design notes (see docs/plans/lane-reports/L1-toolchain.md §3):
 *  - `spawnCount` counts child processes spawned BY THIS MODULE (the version
 *    read in `defaultProbeDeps().runVersion`). The `where/which` lookup is
 *    delegated to the injected `whereFirst` and is not counted — the counter's
 *    job is to prove the FAILURE path spawns nothing at all.
 *  - The copy shown to the user is rendered by the renderer i18n
 *    (`output.workspace.*`, lane L3). `installHint.steps` therefore carries
 *    LANGUAGE-NEUTRAL tokens only — never Chinese prose (that would break
 *    hostLocaleParity, which compares placeholder sets against the zh dict).
 *  - A node whose `-v` we cannot read is neither "missing" nor "too old" (we
 *    cannot know): `node.found` stays true, `node.version` is omitted,
 *    `ok:false`, `reason` stays unset, and the raw diagnostic goes to
 *    `onDiagnostic`. `ProbeResult` is frozen, so no extra field is added.
 */
import { existsSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { whereFirst as shellWhereFirst } from '../agent/shellLadder'
import { managedNodePaths, resolveProvisionRoot } from './nodeProvision'
import {
  NODE_ENGINE_RANGE,
  SLIDES_SKILL_SLUG,
  WORKSPACE_DOCS_URL,
  parseNodeVersion,
  satisfiesNodeRange,
} from './protocol'
import type { InstallHint, ProbeReason, ProbeResult, ToolchainProbeEntry } from './protocol'

// ── Injected dependencies ───────────────────────────────────────────────────
export type ProbeVersionResult = {
  status: number | null
  stdout: string
  stderr: string
  error?: string
}

export type ProbeDeps = {
  platform?: NodeJS.Platform // default process.platform
  env?: NodeJS.ProcessEnv // default process.env
  existsSync: (p: string) => boolean // injected
  isExecutable?: (p: string) => boolean // optional; default true
  whereFirst: (exe: string) => string | null // injected (real impl reuses agent/shellLadder.ts)
  runVersion: (exePath: string) => ProbeVersionResult // injected; real = spawnSync(exePath,['-v'],…)
  spawnCount: { value: number } // injected; ++ ONLY on a real child-process spawn
  /** Optional raw-diagnostic sink (frozen `ProbeResult` has no room for it). */
  onDiagnostic?: (msg: string) => void
}

// ── Frozen test seam (env) ──────────────────────────────────────────────────
export const PROBE_MODE_ENV = 'FATIAO_TOOLCHAIN_PROBE'
export const NODE_PATH_ENV = 'FATIAO_NODE_PATH'
export const NPM_PATH_ENV = 'FATIAO_NPM_PATH'

/** Language-neutral install tokens; the renderer maps these to localized copy.
 *  Brand-free: the Agent (guided by the slides skill) scaffolds the project itself,
 *  so no third-party CLI name is embedded here. */
const INSTALL_STEPS: string[] = ['install-node', 'node>=20.19', 'project-scaffold', 'npm install']

function buildInstallHint(): InstallHint {
  return { steps: [...INSTALL_STEPS], docsUrl: WORKSPACE_DOCS_URL, skillSlug: SLIDES_SKILL_SLUG }
}

function joinDir(dir: string, leaf: string): string {
  const sep = dir.includes('\\') ? '\\' : '/'
  return dir.endsWith(sep) ? dir + leaf : dir + sep + leaf
}

// ── Windows common install locations (win32 only, in order, first hit wins) ──
// Exact rules implemented (report §3):
//   %ProgramFiles%\nodejs\{node.exe,npm.cmd}
//   %ProgramFiles(x86)%\nodejs\{node.exe,npm.cmd}
//   %LOCALAPPDATA%\Programs\nodejs\{node.exe,npm.cmd}
//   %APPDATA%\nvm\{node.exe,npm.cmd}          <- simplest testable form of
//                                                PLAN's "…\nvm\" (no v* glob)
//   %ProgramFiles%\nodejs\nodejs\{node.exe,npm.cmd}
function windowsInstallDirs(env: NodeJS.ProcessEnv): string[] {
  const pf = env.ProgramFiles
  const pf86 = env['ProgramFiles(x86)']
  const local = env.LOCALAPPDATA
  const appdata = env.APPDATA
  const dirs: string[] = []
  if (pf) dirs.push(joinDir(pf, 'nodejs'))
  if (pf86) dirs.push(joinDir(pf86, 'nodejs'))
  if (local) dirs.push(joinDir(joinDir(local, 'Programs'), 'nodejs'))
  if (appdata) dirs.push(joinDir(appdata, 'nvm'))
  if (pf) dirs.push(joinDir(joinDir(pf, 'nodejs'), 'nodejs'))
  return dirs
}

const WIN_EXE: Record<'node' | 'npm', string> = { node: 'node.exe', npm: 'npm.cmd' }

// ── Probe ───────────────────────────────────────────────────────────────────
export function probeToolchain(
  deps?: ProbeDeps,
  onDiagnostic?: (msg: string) => void,
): ProbeResult {
  const d = deps ?? defaultProbeDeps()
  const diag = onDiagnostic ?? d.onDiagnostic ?? (() => {})
  const platform = d.platform ?? process.platform
  const env = d.env ?? process.env
  const exists = typeof d.existsSync === 'function' ? d.existsSync : () => false
  const isExec = d.isExecutable

  const fail = (reason: ProbeReason, node: ToolchainProbeEntry, npm: ToolchainProbeEntry): ProbeResult => ({
    ok: false,
    node,
    npm,
    reason,
    installHint: buildInstallHint(),
  })

  // Test seam: FATIAO_TOOLCHAIN_PROBE=missing forces "both missing" (reproduce
  // the no-Node state on a box that HAS node). Zero spawn, and `=present` /
  // anything else does NOT override the real probe (the probe stays the truth).
  if (env[PROBE_MODE_ENV] === 'missing') {
    diag(`${PROBE_MODE_ENV}=missing → forcing node+npm missing (test seam)`)
    return fail('node-missing', { found: false }, { found: false })
  }

  const accept = (candidate: string | null | undefined): string | null => {
    if (!candidate) return null
    try {
      if (!exists(candidate)) return null
      if (isExec && !isExec(candidate)) return null
    } catch (e) {
      diag(`existsSync/isExecutable threw for ${candidate}: ${errMsg(e)}`)
      return null
    }
    return candidate
  }

  const override = (kind: 'node' | 'npm'): string | null => {
    const raw = kind === 'node' ? env[NODE_PATH_ENV] : env[NPM_PATH_ENV]
    if (!raw) return null
    const hit = accept(raw)
    if (!hit) diag(`${kind === 'node' ? NODE_PATH_ENV : NPM_PATH_ENV} points at an unusable path: ${raw}`)
    return hit
  }

  const resolve = (kind: 'node' | 'npm'): string | null => {
    // 1) env override (highest priority), 2) where/which, 3) win32 install dirs.
    const viaOverride = override(kind)
    if (viaOverride) return viaOverride
    try {
      const viaWhere = accept(d.whereFirst(kind))
      if (viaWhere) return viaWhere
    } catch (e) {
      diag(`whereFirst('${kind}') threw: ${errMsg(e)}`)
    }
    if (platform === 'win32') {
      for (const dir of windowsInstallDirs(env)) {
        const hit = accept(joinDir(dir, WIN_EXE[kind]))
        if (hit) return hit
      }
    }
    // Host-managed provision (nodeProvision.ts): win32 `%APPDATA%\Fatiao\toolchain\node`,
    // darwin `<home>/Library/Application Support/Fatiao/toolchain/node/bin` (the app's
    // real userData; `~/.config` is NOT where mac writes), linux `~/.config/...`. Last
    // resort before giving up — the host publishes FATIAO_NODE_PATH anyway, but the probe
    // must also find a provisioned node from a fresh process that never saw the export.
    try {
      const root = resolveProvisionRoot({ platform, env })
      const managed = managedNodePaths(root, platform)
      const hit = accept(kind === 'node' ? managed.nodePath : managed.npmPath)
      if (hit) return hit
    } catch (e) {
      diag(`managed provision lookup threw: ${errMsg(e)}`)
    }
    return null
  }

  const nodePath = resolve('node')
  const npmPath = resolve('npm')

  // ── Node version (only if a node binary was found) ──
  let nodeVersion: string | undefined
  let nodeVersionOk = false
  let nodeTooOld = false
  if (nodePath) {
    let r: ProbeVersionResult | null = null
    try {
      r = d.runVersion(nodePath)
    } catch (e) {
      diag(`runVersion(${nodePath}) threw: ${errMsg(e)}`)
      r = null
    }
    const ok = !!r && r.status === 0 && typeof r.stdout === 'string' && r.stdout.trim().length > 0
    if (ok && r) {
      const parsed = parseNodeVersion(r.stdout)
      if (!parsed) {
        diag(`unparseable node -v output from ${nodePath}: ${JSON.stringify(r.stdout)}`)
      } else {
        nodeVersion = `v${parsed.major}.${parsed.minor}.${parsed.patch}`
        if (satisfiesNodeRange(parsed)) nodeVersionOk = true
        else nodeTooOld = true
      }
    } else {
      diag(
        `node -v failed for ${nodePath}: status=${r ? String(r.status) : 'null'}` +
          (r && r.error ? ` error=${r.error}` : '') +
          (r && r.stderr ? ` stderr=${tail(r.stderr)}` : ''),
      )
    }
  }

  const node: ToolchainProbeEntry = {
    found: !!nodePath && !nodeTooOld,
    ...(nodePath ? { path: nodePath } : {}),
    ...(nodeVersion ? { version: nodeVersion } : {}),
    ...(nodeTooOld ? { tooOld: true, min: NODE_ENGINE_RANGE } : {}),
  }
  const npm: ToolchainProbeEntry = {
    found: !!npmPath,
    ...(npmPath ? { path: npmPath } : {}),
  }

  // ── Reason precedence: node-related first, then npm. ──
  if (!nodePath) return fail('node-missing', node, npm)
  if (nodeTooOld) return fail('node-too-old', node, npm)
  if (!npmPath) return fail('npm-missing', node, npm)
  if (!nodeVersionOk) {
    // Node present, npm present, but the version was unreadable → still unusable,
    // no contract reason fits (not missing, cannot claim too-old). ok:false.
    return { ok: false, node, npm, installHint: buildInstallHint() }
  }
  return { ok: true, node, npm, installHint: buildInstallHint() }
}

// ── Real dependencies (node:child_process + shellLadder + node:fs) ──────────
export function defaultProbeDeps(): ProbeDeps {
  const spawnCount = { value: 0 }
  return {
    platform: process.platform,
    env: process.env,
    existsSync: (p: string) => {
      try {
        return existsSync(p)
      } catch {
        return false
      }
    },
    // isExecutable omitted on purpose → treated as "default true" (existence is
    // the gate; Windows `.cmd` shims are not POSIX-executable).
    whereFirst: (exe: string) => {
      try {
        return shellWhereFirst(exe)
      } catch {
        return null
      }
    },
    runVersion: (exePath: string): ProbeVersionResult => {
      spawnCount.value++
      try {
        const r = spawnSync(exePath, ['-v'], { encoding: 'utf-8', timeout: 5000, windowsHide: true })
        return {
          status: r.status ?? null,
          stdout: typeof r.stdout === 'string' ? r.stdout : '',
          stderr: typeof r.stderr === 'string' ? r.stderr : '',
          error: r.error ? String((r.error as Error).message) : undefined,
        }
      } catch (e) {
        return { status: null, stdout: '', stderr: '', error: errMsg(e) }
      }
    },
    spawnCount,
    onDiagnostic: (msg: string) => console.error('[workspace.toolchain]', msg),
  }
}

function errMsg(e: unknown): string {
  if (e instanceof Error) return e.message
  return String(e)
}

function tail(s: string): string {
  const line = s.trim().split(/\r?\n/).filter(Boolean).pop() ?? ''
  return line.length > 300 ? line.slice(-300) : line
}
