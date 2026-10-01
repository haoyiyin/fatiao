/**
 * officeEngine.ts — P1-C2: where the staged LibreOffice engine lives, how the kit is made able to
 * find it, how a conversion is run, and how the kit's failures become OUR error codes.
 *
 * WHERE THE KIT COMES FROM (P1-C4 — why this is a path, not a bare specifier)
 * ---------------------------------------------------------------------------------------------
 * The engine payload (145–190 MB: a prebuilt LibreOffice + fonts + config, or the wasm build) is
 * staged by `scripts/stage-office-engine.mjs` into `resources/office/<platform>/node_modules/…` and
 * shipped as an electron-builder *extraResource*, i.e. OUTSIDE app.asar. The kit does not look for
 * it by path: `resolveEngine()` (`node_modules/@deepseek-ai/libreoffice-kit/lib/index.js:1479`) does
 *
 *     require.resolve(`@deepseek-ai/libreoffice-kit-<target>/package.json`)
 *
 * from a require anchored at the kit's own file, and the public API (createConverter /
 * createConverterFactory / discoverRuntime) has **no path or env override**.
 *
 * Since P1-C4 the kit BODY (and its whole runtime dependency closure) is staged into that same
 * tree, and this module loads it BY ABSOLUTE PATH from there. Why:
 *   - the kit's entry points are ESM, and Node's ESM resolver ignores NODE_PATH (that seam only
 *     feeds the CJS resolver) and cannot read app.asar. A kit loaded from `app.asar.unpacked` while
 *     its ESM dependencies sat in `app.asar` resolved neither — measured out-of-repo, the CLI died
 *     with `ERR_MODULE_NOT_FOUND: Cannot find package 'fflate'` while the identical artifact passed
 *     inside the repo because Node's walk escaped `dist-electron/` into the monorepo's
 *     node_modules (a false green — P0-B5/P1-C4);
 *   - from `<root>/node_modules/@deepseek-ai/libreoffice-kit/lib/index.js` every bare specifier the
 *     kit imports resolves inside the same tree, and the CJS `require.resolve(engine)` above walks
 *     up to `<root>/node_modules` and finds the payload. One tree, no environment.
 * `import(KIT_PACKAGE)` remains ONLY as a dev/repo fallback for a tree that was never staged (the
 * in-repo selfchecks build exactly that fixture). In the packaged product the app bundle no longer
 * contains the kit at all, so the fallback cannot mask a broken staged tree there.
 *
 * FAIL-CLOSED, in one sentence: if the staged root is not on disk (or the staged kit entry is
 * missing), we report `E_OFFICE_BINARY_MISSING` — we never silently fall back to "some engine that
 * happens to resolve".
 */
import { existsSync, mkdirSync, statSync, unlinkSync } from 'node:fs'
import { createRequire } from 'node:module'
import Module from 'node:module'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join, resolve as resolvePath } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import {
  FatiaoErrorCode,
  FONT_FALLBACK,
  missingFonts as sharedMissingFonts,
  type FontEntry,
  type FontInventory,
} from '@fatiao/shared'
import type { ConversionErrorCode, Converter, RenderResult } from '@deepseek-ai/libreoffice-kit'

// ── platform → staged directory / engine package ───────────────────────────────────────────────

export type EngineBackend = 'native' | 'wasm'

export type EngineTargetInfo = {
  /** Directory name the stager publishes under resources/office/ AND the platform id it is run with. */
  target: string
  /** The npm package that carries the payload — the name the kit resolves. */
  enginePackage: string
  backend: EngineBackend
}

const KIT_PACKAGE = '@deepseek-ai/libreoffice-kit'

/**
 * The five payloads C1 stages. NOTE the linux row: `resolveEngine()` builds its target from
 * `linux-<arch>-glibc` when the host reports glibc and only then falls back to the wasm package
 * (`lib/index.js:1472-1512`). We ship the wasm payload for Linux (the native glibc package is not
 * bundled), so the *staged directory* is `linux-x64` while the *package name* is `…-wasm`. Keep this
 * matrix in sync with `stage-office-engine.mjs` and the extraResources blocks in electron-builder.yml.
 */
const ENGINE_TARGETS: Record<string, EngineTargetInfo> = {
  'win32-x64': { target: 'win32-x64', enginePackage: `${KIT_PACKAGE}-win32-x64`, backend: 'native' },
  'win32-arm64': { target: 'win32-arm64', enginePackage: `${KIT_PACKAGE}-win32-arm64`, backend: 'native' },
  'darwin-arm64': { target: 'darwin-arm64', enginePackage: `${KIT_PACKAGE}-darwin-arm64`, backend: 'native' },
  'darwin-x64': { target: 'darwin-x64', enginePackage: `${KIT_PACKAGE}-darwin-x64`, backend: 'native' },
  'linux-x64': { target: 'linux-x64', enginePackage: `${KIT_PACKAGE}-wasm`, backend: 'wasm' },
}

export const ENGINE_TARGET_IDS = Object.keys(ENGINE_TARGETS)

/** `'win32-x64'` → the staged directory + engine package, or undefined for an unsupported host. */
export function engineTargetFor(platform: string): EngineTargetInfo | undefined {
  return ENGINE_TARGETS[platform]
}

/** The target for the running process (undefined on a host we do not ship an engine for). */
export function currentEngineTarget(): EngineTargetInfo | undefined {
  return ENGINE_TARGETS[`${process.platform}-${process.arch}`]
}

// ── locating the staged root ───────────────────────────────────────────────────────────────────

export type EngineRootOptions = {
  /** `'linux-x64'` etc.; defaults to the host target. */
  platform?: string
  /** An explicit staged root. Wins over every discovered candidate (tests, callers, future layouts). */
  root?: string
  /** `process.resourcesPath` override; undefined in a plain node process. */
  resourcesPath?: string
  /** A `…/resources/office` directory to look in (dev). */
  devOfficeDir?: string
  /** cwd used for the upward discovery walk. */
  cwd?: string
}

export type EngineRootResolution = {
  target: string | null
  enginePackage: string | null
  backend: EngineBackend | null
  /** First candidate that exists on disk as a directory, or null (= engine not staged here). */
  root: string | null
  /** Every candidate considered, in order — diagnostics and tests. */
  candidates: string[]
  /** `<root>/node_modules/@deepseek-ai/<enginePackage>` exists (the payload is really there). */
  packageStaged: boolean
  /** The root came from the process-level override rather than discovery. */
  fromOverride: boolean
}

let rootOverride: EngineRootOptions | null = null

/**
 * Pin the engine root for this process (test seam, and an escape hatch for a layout change we cannot
 * express with discovery). `null` clears it. Never writes anything to disk.
 */
export function setEngineRootOverride(opts: EngineRootOptions | null): void {
  rootOverride = opts
}
export function getEngineRootOverride(): EngineRootOptions | null {
  return rootOverride
}

function thisModuleDirectory(): string {
  try {
    return dirname(fileURLToPath(import.meta.url))
  } catch {
    // The main bundle is CJS and import.meta may be unavailable there; cwd discovery still runs.
    return process.cwd()
  }
}

function dirExists(p: string): boolean {
  try {
    return statSync(p).isDirectory()
  } catch {
    return false
  }
}

function pushUnique(list: string[], value: string | undefined): void {
  if (!value) return
  const abs = resolvePath(value)
  if (!list.includes(abs)) list.push(abs)
}

/** `<base>/resources/office/<target>` and the repo-shaped `<base>/apps/desktop/resources/office/<target>`. */
function officeCandidatePaths(base: string, target: string): string[] {
  return [join(base, 'resources', 'office', target), join(base, 'apps', 'desktop', 'resources', 'office', target)]
}

function discoveryCandidates(opts: EngineRootOptions, target: string): string[] {
  const out: string[] = []
  const resourcesPath = opts.resourcesPath ?? (typeof process.resourcesPath === 'string' ? process.resourcesPath : undefined)
  if (resourcesPath) {
    // Packaged: the stager's own tree shape (…/resources/office/<platform>/node_modules/…) …
    pushUnique(out, join(resourcesPath, 'office', target))
    // … and the shape electron-builder currently produces for extraResources `from: resources/office/<platform>`
    // → `to: office`, which drops the platform directory. Both are accepted so a packaging-config change
    // cannot make the engine unreachable (see the report: those two are inconsistent today).
    pushUnique(out, join(resourcesPath, 'office'))
  }
  if (opts.devOfficeDir) pushUnique(out, join(opts.devOfficeDir, target))

  const bases: string[] = []
  pushUnique(bases, opts.cwd ?? process.cwd())
  pushUnique(bases, thisModuleDirectory())
  for (const base of bases) {
    let cur = resolvePath(base)
    for (let i = 0; i < 8; i++) {
      for (const c of officeCandidatePaths(cur, target)) pushUnique(out, c)
      const parent = resolvePath(cur, '..')
      if (parent === cur) break
      cur = parent
    }
  }
  return out
}

/**
 * Locate the staged engine root for a platform. Never throws: an unstaged engine is a normal result
 * (`root: null`), reported as `E_OFFICE_BINARY_MISSING` by the callers that need an engine.
 */
/**
 * `{...base, ...over}` 但**跳过 over 里的 undefined**。
 *
 * 为什么不能用裸展开：调用方经常把「可选的 root」一路透传下来（`convertWithEngine(opts)` → …），
 * 于是 `resolveEngineRoot({ root: undefined })` 这种形状随处可见；裸展开会让这个 undefined
 * 覆盖掉 `setEngineRootOverride()` 注入的 root —— 测试注入**静默失效**，而失败现场看起来
 * 像「引擎没 stage」（P1-D2 的旧格式自检就踩到了：显式坏根注入根本没生效）。
 */
function mergeDefined<T extends object>(base: T, over: Partial<T> | undefined): T {
  const out: T = { ...base }
  for (const [k, v] of Object.entries(over ?? {})) {
    if (v !== undefined) (out as Record<string, unknown>)[k] = v
  }
  return out
}

export function resolveEngineRoot(opts: EngineRootOptions = {}): EngineRootResolution {
  const merged: EngineRootOptions = mergeDefined(rootOverride ?? {}, opts)
  const platform = merged.platform ?? `${process.platform}-${process.arch}`
  const targetInfo = engineTargetFor(platform)
  const candidates: string[] = []
  pushUnique(candidates, merged.root)
  const fromOverride = !!merged.root
  if (!fromOverride && targetInfo) for (const c of discoveryCandidates(merged, targetInfo.target)) pushUnique(candidates, c)

  const root = candidates.find((c) => dirExists(c)) ?? null
  const packageStaged = !!(root && targetInfo && dirExists(join(root, 'node_modules', targetInfo.enginePackage)))
  return {
    target: targetInfo?.target ?? null,
    enginePackage: targetInfo?.enginePackage ?? null,
    backend: targetInfo?.backend ?? null,
    root,
    candidates,
    packageStaged,
    fromOverride,
  }
}

// ── making the engine resolvable (the NODE_PATH contract) ──────────────────────────────────────

export type EnsureEngineOptions = {
  /** Defaults to the package for the resolved target. */
  enginePackage?: string
  /**
   * Module path (or file URL) to anchor the probe at. Defaults to the kit's own entry, because that is
   * the module that will really do the resolution; falls back to this file. Tests pass a fixture path
   * so "can the kit see the engine?" can be asked from a tree that does not contain one.
   */
  probeFrom?: string
  env?: NodeJS.ProcessEnv
}

export type EnsureEngineResult = {
  ok: boolean
  /** This call appended the resolution entry to NODE_PATH (false when already resolvable/listed). */
  injected: boolean
  resolvedPath?: string
  /** Why it is not ok. */
  reason?: 'root-missing' | 'engine-unresolvable'
  /** The directory (or directories) this call put on NODE_PATH. */
  entries?: string[]
  /** NODE_PATH as it is after this call (for diagnostics / assertions). */
  nodePath?: string
}

/**
 * Which NODE_PATH entries make `enginePackage` resolvable from `root`.
 *
 * MEASURED (Node v22.22.0, see officeEngine.selfcheck.mjs): NODE_PATH entries are searched as
 * *node_modules-style directories themselves* — Node looks for `<entry>/<request>`, NOT for
 * `<entry>/node_modules/<request>` (`Module._resolveLookupPaths` + `Module._findPath` in Node's
 * loader; every entry ends up straight in `modulePaths`). So a staged root
 * `…/resources/office/<platform>/` needs the entry `…/resources/office/<platform>/node_modules/`.
 * That is one level below what `receipt.json`'s `layout.nodePathEntry` says ("the parent of
 * node_modules/ … set NODE_PATH to this") — following the receipt verbatim resolves nothing here.
 * We keep supporting an un-nested layout by falling back to the root itself when the package sits
 * directly underneath it.
 */
function resolutionEntries(root: string, enginePackage: string): string[] {
  const modulesDir = join(root, 'node_modules')
  if (dirExists(join(modulesDir, enginePackage))) return [modulesDir]
  return [root]
}

function kitProbeAnchor(): string {
  try {
    return createRequire(thisModuleDirectory() + '/').resolve(`${KIT_PACKAGE}/package.json`)
  } catch {
    return ''
  }
}

function probeFromPath(opts: EnsureEngineOptions): string {
  const anchor = opts.probeFrom ?? kitProbeAnchor()
  // createRequire wants a path (or URL); any file path works as an anchor even if that file is absent.
  return anchor || thisModuleDirectory() + '/officeEngine.js'
}

function tryResolveEngineFrom(enginePackage: string, probeFrom: string): string | undefined {
  try {
    return createRequire(probeFrom).resolve(`${enginePackage}/package.json`)
  } catch {
    return undefined
  }
}

function nodePathEntries(env: NodeJS.ProcessEnv): string[] {
  return (env.NODE_PATH ?? '')
    .split(delimiter)
    .map((s) => s.trim())
    .filter(Boolean)
    .map((p) => resolvePath(p))
}

/**
 * Refresh Node's module resolution after writing NODE_PATH. `_initPaths()` rebuilds `Module.globalPaths`
 * from the env; it is idempotent, but it is also not called again by Node on its own, so without this
 * the appended folder would only take effect in a *new* process. If a future Node drops the private
 * hook we push straight into the global folder list instead (same list, same semantics).
 */
function refreshModuleResolutionPaths(fallbackEntries: string[]): void {
  const internals = Module as unknown as { _initPaths?: () => void; globalPaths?: string[] }
  if (typeof internals._initPaths === 'function') {
    internals._initPaths()
    return
  }
  if (Array.isArray(internals.globalPaths)) {
    for (const p of fallbackEntries) if (!internals.globalPaths.includes(p)) internals.globalPaths.push(p)
  }
}

/**
 * Ensure `require.resolve('<enginePackage>/package.json')` works for the module anchored at `probeFrom`.
 *  - probes first, so an environment that already resolves the engine is left completely untouched
 *    (NODE_PATH is not appended "just in case" — that would leak a path into every child process);
 *  - appends `root` to NODE_PATH only once, refreshes the resolver, then re-probes;
 *  - never throws and never claims success on a root that is not on disk.
 */
export function ensureEngineResolvable(root: string, opts: EnsureEngineOptions = {}): EnsureEngineResult {
  const env = opts.env ?? process.env
  const enginePackage = opts.enginePackage ?? currentEngineTarget()?.enginePackage
  const probeFrom = probeFromPath(opts)
  if (!enginePackage) return { ok: false, injected: false, reason: 'engine-unresolvable', nodePath: env.NODE_PATH }

  const before = tryResolveEngineFrom(enginePackage, probeFrom)
  if (before) return { ok: true, injected: false, resolvedPath: before, nodePath: env.NODE_PATH }

  // Fail closed: a root that does not exist is "engine not staged", not "let someone else's copy win".
  if (!dirExists(root)) return { ok: false, injected: false, reason: 'root-missing', nodePath: env.NODE_PATH }

  const add = resolutionEntries(root, enginePackage)
  const entries = nodePathEntries(env)
  const missing = add.filter((e) => !entries.includes(resolvePath(e)))
  for (const e of missing) entries.push(resolvePath(e))
  if (missing.length) {
    env.NODE_PATH = entries.join(delimiter)
    refreshModuleResolutionPaths(missing.map((e) => resolvePath(e)))
  }

  const after = tryResolveEngineFrom(enginePackage, probeFrom)
  if (!after) {
    return { ok: false, injected: missing.length > 0, reason: 'engine-unresolvable', entries: add, nodePath: env.NODE_PATH }
  }
  return { ok: true, injected: missing.length > 0, resolvedPath: after, entries: add, nodePath: env.NODE_PATH }
}

// ── loading the kit: by absolute path from the staged tree (P1-C4) ──────────────────────────────

type KitModule = typeof import('@deepseek-ai/libreoffice-kit')

/** `<root>/node_modules/@deepseek-ai/libreoffice-kit/lib/index.js`, when it is really on disk. */
export function stagedKitEntry(root: string | null | undefined): string | null {
  if (!root) return null
  const entry = join(root, 'node_modules', KIT_PACKAGE, 'lib', 'index.js')
  return existsSync(entry) ? entry : null
}

/**
 * Load the kit module. The staged absolute path wins whenever it exists: that copy's imports all
 * resolve inside the staged tree, which is what makes a packaged build independent of the monorepo.
 * The bare specifier is a dev fallback only (an unstaged repo checkout, and the engine fixtures the
 * selfchecks build — those stage the engine package alone and keep loading the repo's kit).
 * Returns null instead of throwing so a broken tree becomes E_OFFICE_BINARY_MISSING, not a crash.
 */
async function loadKit(root: string | null | undefined): Promise<KitModule | null> {
  const entry = stagedKitEntry(root)
  if (entry) {
    try {
      return (await import(pathToFileURL(entry).href)) as KitModule
    } catch {
      /* fall through to the bare specifier: a half-written tree must still be diagnosable */
    }
  }
  try {
    return (await import(KIT_PACKAGE)) as KitModule
  } catch {
    return null
  }
}

// ── font configuration: shared fallback table + a cache directory outside the install tree ──────

/**
 * The shared layer's declared-family → substitutes table, reshaped for the kit: the kit's
 * `fontFallbacks` is an ordered list of *family groups* ("these are interchangeable, best first"),
 * so each table entry becomes `[declared, ...candidates]`. Empty groups are dropped, duplicates are
 * collapsed — and when the table is empty the caller must pass `undefined` (NOT `[]`), because an
 * empty array would replace the kit's own defaults with nothing.
 */
export function engineFontFallbacks(table: Record<string, FontEntry> = FONT_FALLBACK): string[][] {
  const groups: string[][] = []
  const seen = new Set<string>()
  for (const [declared, entry] of Object.entries(table)) {
    const group: string[] = []
    for (const fam of [declared, ...(entry?.candidates ?? [])]) {
      const name = String(fam ?? '').trim()
      if (!name || group.some((g) => g.toLowerCase() === name.toLowerCase())) continue
      group.push(name)
    }
    if (!group.length) continue
    const key = group.map((g) => g.toLowerCase()).join('\u0000')
    if (seen.has(key)) continue
    seen.add(key)
    groups.push(group)
  }
  return groups
}

/**
 * Kit font-metadata cache: always under the app's user cache dir — never inside the install directory
 * (a Program Files / .app tree may be read-only, and writing there breaks the next signature check).
 * `false` tells the kit to skip disk reuse entirely (its documented value for "no cache"), which is
 * what we pass when the directory cannot be created.
 */
async function fontMetadataCacheDirectory(): Promise<string | false> {
  let base = ''
  try {
    const electron = await import('electron')
    const app = (electron as { app?: { getPath?: (n: string) => string } }).app
    if (app?.getPath) base = app.getPath('userData')
  } catch {
    /* plain node / selfcheck */
  }
  if (!base) base = join(tmpdir(), 'fatiao-office-engine')
  try {
    const dir = join(base, 'office-engine-font-cache')
    mkdirSync(dir, { recursive: true })
    return dir
  } catch {
    return false
  }
}

// ── error mapping (pure, engine-free) ───────────────────────────────────────────────────────────

/** The kit's published failure categories (`lib/types/errors.d.ts`, v0.1.4). */
export const CONVERSION_ERROR_CODES: readonly ConversionErrorCode[] = [
  'input-too-large',
  'output-too-large',
  'invalid-document',
  'unsupported-format',
  'invalid-output',
  'timeout',
  'unavailable',
  'failed',
]

/**
 * kit failure category → our closed-set code.
 *   unavailable        → E_OFFICE_BINARY_MISSING (no engine: not staged, incomplete, or a bad manifest)
 *   unsupported-format → E_OFFICE_UNSUPPORTED
 *   everything else    → E_OFFICE_ENGINE      (including an unknown/absent code: generic engine failure)
 */
export function mapEngineErrorCode(code?: string | undefined): FatiaoErrorCode {
  if (code === 'unavailable') return FatiaoErrorCode.OFFICE_BINARY_MISSING
  if (code === 'unsupported-format') return FatiaoErrorCode.OFFICE_UNSUPPORTED
  return FatiaoErrorCode.OFFICE_ENGINE
}

/**
 * A user-facing message per category. A timeout must be distinguishable from a generic failure — the
 * whole point of E_OFFICE_ENGINE-vs-E_OFFICE_BINARY_MISSING granularity is that the next person can
 * tell "the file was too big" from "the machine gave up waiting".
 */
export function engineFailureMessage(code: string | undefined, raw?: string): string {
  const tail = typeof raw === 'string' && raw.trim() ? `：${raw.trim().slice(0, 200)}` : ''
  switch (code) {
    case 'timeout':
      return 'Office 引擎转换超时（默认 120 秒，含字体处理与写出）。可换更小的文件或稍后重试。'
    case 'input-too-large':
      return '文件超过 Office 引擎的输入上限（默认 64 MiB）。'
    case 'output-too-large':
      return '转换结果超过 Office 引擎的输出上限（默认 128 MiB）。'
    case 'unsupported-format':
      return `Office 引擎不支持这种转换${tail}`
    case 'invalid-document':
      return `文件不是可解析的 Office 文档，或已损坏${tail}`
    case 'invalid-output':
      return `Office 引擎没有产出有效的 PDF${tail}`
    case 'unavailable':
      return 'Office 引擎不可用（未随包或安装不完整）。'
    default:
      return `Office 引擎执行失败${tail || '。'}`
  }
}

// ── conversion format gate (pure: runs even with no engine installed) ───────────────────────────

export type EngineOp = 'render' | 'convert' | 'recalculate'

/**
 * Mirrors the kit's `CONVERSION_FORMATS` (v0.1.4) so the unsupported-format gate is a pure function
 * that answers before the engine is even looked for. `engineFormatMatrix()` below is asserted against
 * the installed kit's own constant by the selfcheck, so this copy cannot silently drift.
 */
export const CONVERSION_MATRIX: readonly { kind: 'writer' | 'calc' | 'impress'; inputs: readonly string[]; outputs: readonly string[] }[] = [
  { kind: 'writer', inputs: ['doc', 'docx', 'odt'], outputs: ['pdf', 'docx', 'odt', 'txt'] },
  { kind: 'calc', inputs: ['xls', 'xlsx', 'ods'], outputs: ['pdf', 'xlsx', 'ods', 'csv'] },
  { kind: 'impress', inputs: ['ppt', 'pptx', 'odp'], outputs: ['pdf', 'pptx', 'odp'] },
]

function extOf(p: string): string {
  const base = String(p ?? '').split(/[\\/]/).pop() ?? ''
  const i = base.lastIndexOf('.')
  return i <= 0 ? '' : base.slice(i + 1).toLowerCase()
}

export type ConversionClassification =
  | { ok: true; kind: 'writer' | 'calc' | 'impress' }
  | { ok: false; code: FatiaoErrorCode; message: string }

/** Is `inputPath` → `outputPath` an operation the bundled engine supports? (Pure, no I/O.) */
export function classifyConversion(inputPath: string, outputPath: string, op: EngineOp = 'render'): ConversionClassification {
  const input = extOf(inputPath)
  const output = extOf(outputPath)
  const unsupported = (why: string): ConversionClassification => ({
    ok: false,
    code: FatiaoErrorCode.OFFICE_UNSUPPORTED,
    message: `不支持的 Office 转换（${why}）：.${input || '?'} → .${output || '?'}`,
  })
  if (!input || !output) return unsupported('缺少扩展名')
  if (op === 'render' && output !== 'pdf') return unsupported('render 只产出 PDF')
  if (op === 'recalculate') {
    const calc = CONVERSION_MATRIX.find((m) => m.kind === 'calc')!
    if (!calc.inputs.includes(input) || !['xlsx', 'ods'].includes(output)) return unsupported('重算需要 xls/xlsx/ods 输入与 xlsx/ods 输出')
    return { ok: true, kind: 'calc' }
  }
  for (const m of CONVERSION_MATRIX) {
    if (m.inputs.includes(input)) {
      if (m.outputs.includes(output) && op === 'convert') return { ok: true, kind: m.kind }
      if (m.outputs.includes(output) && op === 'render' && output === 'pdf') return { ok: true, kind: m.kind }
      return unsupported(op === 'convert' ? '该输出格式不属于同一族' : 'render 只产出 PDF')
    }
  }
  return unsupported('引擎不认识这种输入格式')
}

/** The installed kit's own matrix, for the drift assertion (sortable + comparable shape). */
export async function engineFormatMatrix(root?: string): Promise<{ inputs: string[]; outputs: string[] }[]> {
  const kit = await loadKit(root)
  if (!kit) throw new Error('the libreoffice kit could not be loaded (not staged, and not resolvable by name)')
  return kit.CONVERSION_FORMATS.map((f) => ({ inputs: [...f.inputs], outputs: [...f.outputs] }))
}

// ── converter lifecycle ────────────────────────────────────────────────────────────────────────

/** Kit default is 120 s; kept explicit so a caller can tighten it without reading the kit. */
export const DEFAULT_CONVERSION_TIMEOUT_MS = 120_000

export type ConverterRequest = {
  /** Per-call overrides; also honoured by every other exported entry point. */
  engineRoot?: string
  platform?: string
  probeFrom?: string
  timeoutMs?: number
  /** `false` disables the shared fallback table; default uses it. */
  fontFallbacks?: string[][] | false
}

export type GetConverterResult =
  | { ok: true; converter: Converter; backend: EngineBackend | null; root: string; reused: boolean }
  | { ok: false; code: FatiaoErrorCode; message: string }

type CachedConverter = { converter: Converter; root: string; timeoutMs: number }

let cached: CachedConverter | null = null
let exitHookInstalled = false

/**
 * The single converter for this process. One converter serializes document operations and owns the
 * engine child/worker, so callers must NOT create their own: a second engine instance doubles the
 * RAM and fights over the same font-metadata cache. Fail-closed: an unstaged/unresolvable engine is
 * reported as `E_OFFICE_BINARY_MISSING`, never as an exception.
 */
export async function getConverter(req: ConverterRequest = {}): Promise<GetConverterResult> {
  const resolved = resolveEngineRoot({ root: req.engineRoot, platform: req.platform })
  if (!resolved.root) {
    return {
      ok: false,
      code: FatiaoErrorCode.OFFICE_BINARY_MISSING,
      message: 'Office 引擎未随包或未 stage（缺少 resources/office/<platform>）。',
    }
  }
  const ensured = stagedKitEntry(resolved.root)
    ? null
    : ensureEngineResolvable(resolved.root, { enginePackage: resolved.enginePackage ?? undefined, probeFrom: req.probeFrom })
  if (ensured && !ensured.ok) {
    return {
      ok: false,
      code: FatiaoErrorCode.OFFICE_BINARY_MISSING,
      message:
        ensured.reason === 'root-missing'
          ? `Office 引擎目录不存在：${resolved.root}`
          : `Office 引擎包 ${resolved.enginePackage ?? '?'} 无法解析（安装不完整或未 stage 完成）。`,
    }
  }

  const timeoutMs = req.timeoutMs ?? DEFAULT_CONVERSION_TIMEOUT_MS
  if (cached && cached.root === resolved.root && cached.timeoutMs === timeoutMs) {
    return { ok: true, converter: cached.converter, backend: resolved.backend, root: resolved.root, reused: true }
  }
  if (cached) await disposeConverter()

  const fallbacks = req.fontFallbacks === undefined ? engineFontFallbacks() : req.fontFallbacks
  const options: Record<string, unknown> = { timeoutMs, fontMetadataCacheDirectory: await fontMetadataCacheDirectory() }
  // An EMPTY list would replace the kit's own defaults with nothing, so it must be OMITTED, never passed.
  if (Array.isArray(fallbacks) && fallbacks.length) options.fontFallbacks = fallbacks

  const kit = await loadKit(resolved.root)
  if (!kit) {
    return {
      ok: false,
      code: FatiaoErrorCode.OFFICE_BINARY_MISSING,
      message: `Office 引擎的 kit 本体无法加载（staged 树不完整：${join(resolved.root, 'node_modules', KIT_PACKAGE)}）。`,
    }
  }
  const converter = await kit.createConverter(options)
  cached = { converter, root: resolved.root, timeoutMs }
  installExitHook()
  return { ok: true, converter, backend: resolved.backend, root: resolved.root, reused: false }
}

function installExitHook(): void {
  if (exitHookInstalled) return
  exitHookInstalled = true
  // 'exit' cannot await: the engine child dies with us, so fire dispose and never block the exit path.
  process.once('exit', () => {
    void disposeConverter().catch(() => undefined)
  })
}

/** Abort the cached converter and await engine exit. Safe to call repeatedly. */
export async function disposeConverter(): Promise<void> {
  const current = cached
  cached = null
  if (!current) return
  try {
    await current.converter.dispose()
  } catch {
    /* disposing a converter that already exited must not become a new failure mode */
  }
}

// ── the conversion itself ──────────────────────────────────────────────────────────────────────

export type EngineConvertRequest = ConverterRequest & {
  inputPath: string
  outputPath: string
  op?: EngineOp
  /** CSV only, and required by the engine when the workbook has more than one sheet. */
  sheet?: string
  signal?: AbortSignal
}

export type EngineFailure = { ok: false; code: FatiaoErrorCode; message: string; engineCode?: ConversionErrorCode }
export type EngineSuccess = { ok: true; backend: 'native' | 'wasm'; missingFonts: string[]; outputPath: string }
export type EngineOutcome = EngineSuccess | EngineFailure

/** The kit's published code for an error, without trusting an unpublished `code` property blindly. */
function engineErrorCode(err: unknown): ConversionErrorCode | undefined {
  const code = (err as { code?: unknown } | null | undefined)?.code
  return typeof code === 'string' && (CONVERSION_ERROR_CODES as readonly string[]).includes(code)
    ? (code as ConversionErrorCode)
    : undefined
}

/** Remove an output we created ourselves; a failure must not leave a half-written artifact behind. */
function removeHalfWrittenOutput(outputPath: string, existedBefore: boolean): void {
  if (existedBefore) return
  try {
    if (existsSync(outputPath)) unlinkSync(outputPath)
  } catch {
    /* best effort: the engine removes its own output too */
  }
}

/**
 * Run one engine conversion. `.docx/.pptx/.xlsx → PDF` is `op: 'render'` (the default).
 *
 * Contract notes taken straight from the converter's own docs, and honoured here:
 *  - it REJECTS an existing output path, so a stale file is a clear failure, not an overwrite —
 *    we say so instead of deleting a file we did not create;
 *  - it removes a newly created output on failure OR cancellation, and we re-check + remove as well
 *    (belt and braces: the caller must never be handed a truncated artifact).
 *
 * Aborts are the one thing that still throws (like every other artifact path here): the caller's
 * `AbortError` is not an engine failure and must reach the abort machinery unchanged.
 */
export async function convertWithEngine(req: EngineConvertRequest): Promise<EngineOutcome> {
  const op: EngineOp = req.op ?? 'render'
  const classified = classifyConversion(req.inputPath, req.outputPath, op)
  if (!classified.ok) return { ok: false, code: classified.code, message: classified.message }

  const resolved = resolveEngineRoot({ root: req.engineRoot, platform: req.platform })
  if (!resolved.root) {
    return {
      ok: false,
      code: FatiaoErrorCode.OFFICE_BINARY_MISSING,
      message: 'Office 引擎未随包或未 stage（缺少 resources/office/<platform>）。',
    }
  }

  const existedBefore = existsSync(req.outputPath)
  if (existedBefore) {
    return {
      ok: false,
      code: FatiaoErrorCode.OFFICE_ENGINE,
      message: `输出路径已存在，引擎拒绝覆盖：${req.outputPath}（调用方需先给出一个尚未存在的路径）。`,
    }
  }

  const got = await getConverter({ ...req, engineRoot: resolved.root })
  if (!got.ok) return { ok: false, code: got.code, message: got.message }

  try {
    // Deliberately called per op: the converter validates the request itself, so a wrong pairing is
    // the engine's answer (and an invalid-document/invalid-output distinction), not ours.
    const result: RenderResult =
      op === 'render'
        ? await got.converter.render({ inputPath: req.inputPath, outputPath: req.outputPath }, req.signal)
        : op === 'convert'
          ? await got.converter.convert(
              { inputPath: req.inputPath, outputPath: req.outputPath, ...(req.sheet ? { sheet: req.sheet } : {}) },
              req.signal,
            )
          : await got.converter.recalculate({ inputPath: req.inputPath, outputPath: req.outputPath }, req.signal)
    const missingFonts = Array.isArray(result?.missingFonts) ? result.missingFonts.filter((f) => typeof f === 'string') : []
    recordEngineFontObservation(missingFonts)
    return { ok: true, backend: result.backend, missingFonts, outputPath: req.outputPath }
  } catch (err) {
    removeHalfWrittenOutput(req.outputPath, existedBefore)
    if (req.signal?.aborted || (err as { name?: string })?.name === 'AbortError') throw err
    const engineCode = engineErrorCode(err)
    return {
      ok: false,
      code: mapEngineErrorCode(engineCode),
      message: engineFailureMessage(engineCode, err instanceof Error ? err.message : String(err)),
      ...(engineCode ? { engineCode } : {}),
    }
  }
}

// ── missingFonts → the shared FontInventory seam ───────────────────────────────────────────────

/**
 * What the engine told us about this machine's fonts, learned from renders: the kit reports the
 * declared OOXML families *no installed font provides* (`RenderResult.missingFonts`), which is exactly
 * the "declared here, absent on this machine" question `fontFallback.ts` models.
 *
 * `has()` is deliberately conservative — false ONLY for a family the engine positively reported as
 * absent; an unobserved family answers true. The other way round (`unknown → absent`) would let this
 * seam invent absences, which is the same class of lie as returning an empty inventory when the
 * engine is unavailable.
 */
const observedMissingFamilies = new Set<string>()
const observedPresentFamilies = new Set<string>()

function normFamily(f: string): string {
  return String(f ?? '').trim().toLowerCase().replace(/\s+/g, ' ')
}

/** Internal seam (also used by the selfcheck): feed one render's report into the inventory. */
export function recordEngineFontObservation(missing: readonly string[] | undefined, declared?: readonly string[] | undefined): void {
  for (const f of missing ?? []) {
    const k = normFamily(f)
    if (!k) continue
    observedMissingFamilies.add(k)
    observedPresentFamilies.delete(k)
  }
  for (const f of declared ?? []) {
    const k = normFamily(f)
    if (!k || observedMissingFamilies.has(k)) continue
    observedPresentFamilies.add(k)
  }
}
/** Internal seam: forget everything observed (selfcheck isolation). */
export function resetEngineFontObservations(): void {
  observedMissingFamilies.clear()
  observedPresentFamilies.clear()
}

/**
 * The engine's font inventory, or `undefined` when the engine is not available — an undefined here is
 * a fact ("we have no engine, so no answer"), an empty set would be a fabrication.
 */
export function engineFontInventory(): FontInventory | undefined {
  const resolved = resolveEngineRoot()
  if (!resolved.root) return undefined
  const ensured = ensureEngineResolvable(resolved.root, { enginePackage: resolved.enginePackage ?? undefined })
  if (!ensured.ok) return undefined
  return {
    has: (family: string) => !observedMissingFamilies.has(normFamily(family)),
    families: () => [...observedPresentFamilies],
  }
}

/**
 * The shared layer's "declared here, absent on this machine" answer, sourced from the engine's own
 * report. `undefined` when the engine is unavailable (the caller then keeps its previous answer).
 */
export function engineMissingFonts(declared: Iterable<string>): string[] | undefined {
  const inventory = engineFontInventory()
  if (!inventory) return undefined
  return sharedMissingFonts(declared, inventory)
}
