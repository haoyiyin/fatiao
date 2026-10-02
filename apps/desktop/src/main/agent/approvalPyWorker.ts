/**
 * approvalPyWorker — host-side launcher for the local approval embedding worker.
 *
 * WHAT IT'S FOR
 * `approvalLocalEngine.ts` needs one 768-d unit vector per rendered tool-call state, produced
 * offline, plus (optionally) the fitted head's probability for it. Both come from the
 * self-contained payload under `resources/approval-model/`:
 *
 *   approval-model/embed_worker.py                  the JSONL worker (tokenizer.json + ONNX)
 *   approval-model/head.json                        the fitted logistic head
 *   approval-model/models/embeddinggemma-300m-q8/   the EmbeddingGemma-300M q8 ONNX export
 *   approval-model/runtime/<pbs>.tar.gz             one CPython (python-build-standalone) per shipped target
 *   approval-model/wheels/<platform>/*.whl          onnxruntime + numpy + tokenizers for that target
 *
 * The engine hands this module the PAYLOAD ROOT (`approvalLocalEngine.findApprovalModelDir()` — the
 * directory that holds `head.json`); every path below is derived from it, so a packaged run
 * (`<resources>/approval-model`) and a repo dev run resolve identically.
 *
 * WHY THIS IS SELF-CONTAINED (and no longer borrows another pack)
 * The first version resolved its interpreter, wheels and model out of the knowledge pack's tree
 * (and scanned the bundled packs for a CPython tarball). That made an approval verdict depend on a
 * plugin the user can uninstall, and on a layout that changes for unrelated reasons. The payload now
 * lives beside the worker, is staged by `scripts/stage-approval-model.mjs`, and is gated by
 * `verify-bundled-payloads.mjs` — no other pack's files, venv or wheels are load-bearing here.
 *
 * HARD RULES
 *   * no new npm dependency (node builtins only);
 *   * no network: the interpreter tarball and the wheels are already inside the payload;
 *   * fail soft: every failure path returns null, the caller escalates to the human
 *     card (Layer 2); nothing here ever throws into the approval decision.
 */

import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

// ── Pins (the payload's own contents; stage-approval-model.mjs stages exactly these) ──

/** The wheel packages the approval embed worker needs; all ship in the payload. */
export const APPROVAL_EMBED_DEPS = ['onnxruntime', 'numpy', 'tokenizers'] as const

/**
 * The names pip is asked to install from the payload's `--find-links` directory.
 * `APPROVAL_EMBED_DEPS` are the ones the worker imports; `setuptools`/`wheel` are the
 * build backend a from-source install of a dependency can need. The payload ships the
 * FULL OFFLINE CLOSURE of all of these (issue #39-B), so pip resolves every transitive
 * dependency from disk and the `--no-index` install cannot fail on a missing package.
 */
const APPROVAL_PIP_REQUIREMENTS = [...APPROVAL_EMBED_DEPS, 'setuptools', 'wheel'] as const

/** Where the ONNX export sits inside the payload. */
export const APPROVAL_MODEL_SUBPATH = ['models', 'embeddinggemma-300m-q8'] as const

const WORKER_CALL_TIMEOUT_MS = 60_000
/** Our own venv for this payload: `<dataRoot>/approval/runtime/venv`. */
const APPROVAL_VENV_SUBPATH = ['approval', 'runtime', 'venv']

/**
 * Idle recycle budget: after this long with no request the worker process is
 * killed and its singleton dropped, so an idle app does not park a full CPython
 * + ONNX session in RAM forever. The next request lazily spawns a fresh worker
 * (cold start ~1.5 s — acceptable because the local engine runs while the human
 * card is already on screen).
 *
 * `FATIAO_APPROVAL_IDLE_MS` overrides it (a test seam / ops escape hatch):
 * a non-negative number of ms, `0` disables recycling (the old always-on
 * behaviour). An unset/invalid value uses the 5-minute default.
 */
const DEFAULT_IDLE_RECYCLE_MS = 5 * 60 * 1000

function idleRecycleMs(): number {
  const raw = process.env['FATIAO_APPROVAL_IDLE_MS']
  if (raw === undefined) return DEFAULT_IDLE_RECYCLE_MS
  const n = Number(raw)
  return Number.isFinite(n) && n >= 0 ? n : DEFAULT_IDLE_RECYCLE_MS
}

// ── path / platform helpers ───────────────────────────────────────────────────

function venvBinDir(): string[] {
  return process.platform === 'win32' ? ['Scripts'] : ['bin']
}

function venvPythonCandidates(venvDir: string): string[] {
  const bin = venvBinDir()
  return process.platform === 'win32'
    ? [join(venvDir, ...bin, 'python.exe')]
    : [join(venvDir, ...bin, 'python3'), join(venvDir, ...bin, 'python')]
}

function firstExisting(paths: string[]): string | null {
  for (const p of paths) if (existsSync(p)) return p
  return null
}

/** The python-build-standalone platform tag for this OS/arch, or null (linux is dev-only). */
function platformKey(): string | null {
  const p = process.platform
  const a = process.arch
  if (p === 'win32') return a === 'arm64' ? 'aarch64-pc-windows-msvc' : 'x86_64-pc-windows-msvc'
  if (p === 'darwin') return a === 'arm64' ? 'aarch64-apple-darwin' : 'x86_64-apple-darwin'
  return null
}

/** The wheel-set directory name this OS/arch uses — one directory per shipped target. */
function wheelPlatformKey(): string | null {
  const p = process.platform
  const a = process.arch
  if (p === 'win32') return a === 'arm64' ? 'win32-arm64' : 'win32-x64'
  if (p === 'darwin') return a === 'arm64' ? 'darwin-arm64' : 'darwin-x64'
  return null
}

/** dataRoot exactly as the host resolves it (kept local to avoid an electron import). */
export function resolveApprovalDataRoot(): string {
  const env = process.env['FATIAO_DATA_ROOT']
  if (env) return env
  if (process.platform === 'win32') {
    return join(process.env['APPDATA'] || join(homedir(), 'AppData', 'Roaming'), 'Fatiao')
  }
  return join(homedir(), '.fatiao')
}

/**
 * The payload's ONNX directory. `payloadRoot` is the directory holding `embed_worker.py`
 * (`<resources>/approval-model`); `FATIAO_APPROVAL_EMBED_DIR` overrides it so a calibration run can
 * point the worker at a different export.
 */
export function defaultEmbedDir(payloadRoot: string): string {
  const env = process.env['FATIAO_APPROVAL_EMBED_DIR']
  if (env) return env
  return join(payloadRoot, ...APPROVAL_MODEL_SUBPATH)
}

/** The payload's fitted head. The worker defaults to its own directory; a test may override it. */
export function defaultHeadPath(payloadRoot: string): string {
  const env = process.env['FATIAO_APPROVAL_HEAD_PATH']
  return env || join(payloadRoot, 'head.json')
}

/**
 * The interpreter to run the worker with. Production resolution is OUR OWN venv only — the one
 * built from this payload by `ensureApprovalEnv` — plus one explicit developer escape hatch:
 *
 *   1. `FATIAO_APPROVAL_PYTHON` (dev only: any interpreter, e.g. a venv on a Linux dev box, which
 *      the shipped payload has no build for; nothing defaults to it and nothing falls back to it),
 *   2. `<dataRoot>/approval/runtime/venv` — built from OUR bundled CPython tarball + OUR wheels.
 *
 * No other pack's venv, and no shared `pyruntime` interpreter, is ever consulted: an approval
 * verdict must not depend on a plugin the user can uninstall.
 */
export function resolveExistingPython(dataRoot: string): string | null {
  const env = process.env['FATIAO_APPROVAL_PYTHON']
  if (env && existsSync(env)) return env
  return firstExisting(venvPythonCandidates(join(dataRoot, ...APPROVAL_VENV_SUBPATH)))
}

/** Why layer 1 has no interpreter to run. Enough to tell an operator what to fix. */
export type ApprovalEnvReason = 'ok' | 'no-interpreter' | 'payload-absent' | 'payload-incomplete' | 'pip-failed'

/**
 * Best-effort reason the embed worker has no interpreter, for diagnostics + audit
 * (issue #39-B). A from-source run with no `FATIAO_APPROVAL_PYTHON` and no
 * `<dataRoot>/approval/runtime/venv` used to be INDISTINGUISHABLE from a healthy
 * run: cards still raised and nothing anywhere said layer 1 was inert. This never
 * installs and never throws — it only classifies the current state.
 */
export function approvalEnvVisibility(
  dataRoot: string,
  payloadRoot: string,
): { available: boolean; reason: ApprovalEnvReason } {
  if (resolveExistingPython(dataRoot)) return { available: true, reason: 'ok' }
  if (!existsSync(join(payloadRoot, 'embed_worker.py'))) {
    return { available: false, reason: 'payload-absent' }
  }
  const tarball = findBundledTarball(payloadRoot)
  const wheelDir = findBundledWheelDir(payloadRoot)
  if (!tarball || !wheelDir) return { available: false, reason: 'payload-incomplete' }
  return { available: false, reason: 'no-interpreter' }
}

/**
 * Record layer-1 unavailability in the host diagnostics ONCE per reason per process,
 * so an operator can tell "the local model really did not run" from "it silently did
 * nothing". Fire-and-forget and never fatal: an audit hiccup must not affect a verdict.
 */
const reportedApprovalEnv = new Set<ApprovalEnvReason>()
function reportApprovalEnvOnce(dataRoot: string, reason: ApprovalEnvReason): void {
  if (reason === 'ok' || reportedApprovalEnv.has(reason)) return
  reportedApprovalEnv.add(reason)
  void (async () => {
    try {
      const { appendDiag } = await import('./agentDiag')
      appendDiag(dataRoot, {
        phase: 'approval.localEngine',
        available: false,
        reason,
        hint:
          reason === 'no-interpreter'
            ? 'set FATIAO_APPROVAL_PYTHON, or run with FATIAO_APPROVAL_ALLOW_INSTALL=1 once to build the venv offline from the bundled payload'
            : 'the bundled approval-model payload is incomplete for this platform (rebuild it with stage-approval-model.mjs)',
        ms: 0,
      })
    } catch {
      /* diagnostics must never break a verdict */
    }
  })()
}


/** The payload's own CPython tarball for this platform, or null. */
function findBundledTarball(payloadRoot: string): string | null {
  const key = platformKey()
  if (!key) return null
  const dir = join(payloadRoot, 'runtime')
  if (!existsSync(dir)) return null
  try {
    const hit = readdirSync(dir).filter((f) => f.endsWith('.tar.gz') && f.includes(key))
    if (hit.length) return join(dir, hit[0])
  } catch {
    /* unreadable payload */
  }
  return null
}

/** The payload's own wheel set for this platform that contains our deps, or null. */
function findBundledWheelDir(payloadRoot: string): string | null {
  const key = wheelPlatformKey()
  if (!key) return null
  const dir = join(payloadRoot, 'wheels', key)
  if (!existsSync(dir)) return null
  try {
    const whls = readdirSync(dir)
    const has = (name: string): boolean => whls.some((f) => f.toLowerCase().startsWith(name) && f.endsWith('.whl'))
    return APPROVAL_EMBED_DEPS.every(has) ? dir : null
  } catch {
    return null
  }
}

// ── off-process helpers ───────────────────────────────────────────────────────

function run(cmd: string, args: string[]): Promise<{ code: number; out: string; err: string }> {
  return new Promise((resolvePromise) => {
    let out = ''
    let err = ''
    const child = spawn(cmd, args, {
      env: { ...process.env, PYTHONUNBUFFERED: '1', PYTHONIOENCODING: 'utf-8' },
      windowsHide: true,
    })
    child.stdout.on('data', (b: Buffer) => {
      out = (out + b.toString('utf-8')).slice(-4000)
    })
    child.stderr.on('data', (b: Buffer) => {
      err = (err + b.toString('utf-8')).slice(-4000)
    })
    child.on('error', (e) => resolvePromise({ code: -1, out, err: String(e?.message ?? e) }))
    child.on('close', (code) => resolvePromise({ code: code ?? -1, out, err }))
  })
}

// ── offline bootstrap (only when explicitly allowed) ──────────────────────────

/**
 * Build `<dataRoot>/approval/runtime/venv` from the payload already on disk: extract the bundled
 * CPython tarball, create a venv, then `pip install` the three wheels from OUR payload with
 * `--no-index --find-links` (fully offline). No other pack is consulted.
 *
 * Returns the venv python, or null when the payload for this platform is absent (e.g. linux, which
 * has no pinned PBS asset and no bundled wheel set). Callers must treat null as "unavailable". Runs
 * pip — the caller gates this behind an explicit opt-in so a decision never silently blocks on an
 * install.
 */
export async function ensureApprovalEnv(dataRoot: string, payloadRoot: string): Promise<string | null> {
  try {
    const venvDir = join(dataRoot, ...APPROVAL_VENV_SUBPATH)
    const existingVenv = firstExisting(venvPythonCandidates(venvDir))
    if (existingVenv) return existingVenv

    const key = platformKey()
    if (!key) return null
    const tarball = findBundledTarball(payloadRoot)
    const wheelDir = findBundledWheelDir(payloadRoot)
    if (!tarball || !wheelDir) return null

    const extracted = join(dataRoot, 'approval', 'runtime', 'pbs', 'extracted')
    mkdirSync(extracted, { recursive: true })
    const baseCandidates = (): string[] =>
      process.platform === 'win32'
        ? [join(extracted, 'python', 'python.exe')]
        : [join(extracted, 'python', 'bin', 'python3'), join(extracted, 'python', 'bin', 'python3.12')]
    let base = firstExisting(baseCandidates())
    if (!base) {
      const tarBin = process.platform === 'win32' ? 'C:\\Windows\\System32\\tar.exe' : '/usr/bin/tar'
      const res = await run(tarBin, ['-xzf', tarball, '-C', extracted])
      if (res.code !== 0) return null
      base = firstExisting(baseCandidates())
    }
    if (!base) return null

    const created = await run(base, ['-m', 'venv', venvDir])
    if (created.code !== 0) return null
    const vpy = firstExisting(venvPythonCandidates(venvDir))
    if (!vpy) return null

    const pip = await run(vpy, [
      '-m',
      'pip',
      'install',
      '--disable-pip-version-check',
      '--no-input',
      '--no-warn-script-location',
      '--no-index',
      '--find-links',
      wheelDir,
      ...APPROVAL_PIP_REQUIREMENTS,
    ])
    if (pip.code !== 0) {
      // The bundled set could not satisfy the closure (issue #39-B): surface WHY
      // instead of returning a bare null, so a source run is not silently inert.
      reportApprovalEnvOnce(dataRoot, 'pip-failed')
      return null
    }
    try {
      writeFileSync(
        join(venvDir, '.fatiao-deps-ok'),
        JSON.stringify({ deps: [...APPROVAL_EMBED_DEPS], at: new Date().toISOString() }) + '\n',
      )
    } catch {
      /* marker is a convenience only */
    }
    return vpy
  } catch {
    return null
  }
}

// ── JSONL worker ──────────────────────────────────────────────────────────────

interface Pending {
  resolve: (v: unknown) => void
  reject: (e: Error) => void
  timer: ReturnType<typeof setTimeout>
}

/**
 * One JSONL request per line, one JSON reply per line. Serialized calls; a timeout kills the
 * process so the next call restarts clean. `alive` lets the caller reuse a warm worker.
 */
export class ApprovalPyWorker {
  private proc: ChildProcessWithoutNullStreams | null = null
  private pending = new Map<number, Pending>()
  private seq = 0
  private buf = ''
  private chain: Promise<unknown> = Promise.resolve()
  private inflight = 0

  constructor(
    private readonly python: string,
    private readonly script: string,
    private readonly cwd: string,
    private readonly env: Record<string, string>,
  ) {}

  get alive(): boolean {
    return !!this.proc && this.proc.exitCode === null
  }

  /** True while a request is on the wire or queued — the idle recycle waits. */
  get busy(): boolean {
    return this.inflight > 0 || this.pending.size > 0
  }

  private start(): void {
    if (this.alive) return
    const proc = spawn(this.python, [this.script], {
      cwd: this.cwd,
      env: { ...process.env, PYTHONUNBUFFERED: '1', PYTHONIOENCODING: 'utf-8', ...this.env },
      windowsHide: true,
    })
    this.proc = proc
    proc.stdout.setEncoding('utf-8')
    proc.stdout.on('data', (chunk: string) => this.onData(chunk))
    proc.stderr.on('data', () => {
      /* the worker logs diagnostics on stderr; never fatal */
    })
    proc.on('error', () => {
      /* surfaced through the pending request's timeout / the caller's null */
    })
    proc.on('close', () => {
      this.proc = null
      for (const [, p] of this.pending) {
        clearTimeout(p.timer)
        p.reject(new Error('approval embed worker exited'))
      }
      this.pending.clear()
    })
  }

  private onData(chunk: string): void {
    this.buf += chunk
    let idx: number
    while ((idx = this.buf.indexOf('\n')) >= 0) {
      const line = this.buf.slice(0, idx).trim()
      this.buf = this.buf.slice(idx + 1)
      if (!line) continue
      let msg: { id?: unknown; ok?: unknown; value?: unknown; error?: unknown }
      try {
        msg = JSON.parse(line)
      } catch {
        continue
      }
      const id = typeof msg.id === 'number' ? msg.id : -1
      const p = this.pending.get(id)
      if (!p) continue
      clearTimeout(p.timer)
      this.pending.delete(id)
      if (msg.ok) p.resolve(msg.value)
      else p.reject(new Error(typeof msg.error === 'string' ? msg.error : 'approval embed worker error'))
    }
  }

  call(op: string, args: unknown, timeoutMs = WORKER_CALL_TIMEOUT_MS): Promise<unknown> {
    const runOne = (): Promise<unknown> => this.callInner(op, args, timeoutMs)
    this.inflight++
    const next = this.chain.then(runOne, runOne)
    this.chain = next.catch(() => undefined)
    return next.finally(() => {
      this.inflight--
    })
  }

  private callInner(op: string, args: unknown, timeoutMs: number): Promise<unknown> {
    this.start()
    const proc = this.proc
    if (!proc) return Promise.reject(new Error('approval embed worker failed to start'))
    const id = ++this.seq
    return new Promise<unknown>((resolvePromise, rejectPromise) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        this.dispose()
        rejectPromise(new Error(`approval embed worker timed out after ${Math.round(timeoutMs / 1000)}s (${op})`))
      }, timeoutMs)
      timer.unref?.()
      this.pending.set(id, { resolve: resolvePromise, reject: rejectPromise, timer })
      try {
        proc.stdin.write(JSON.stringify({ id, op, args }) + '\n')
      } catch (e) {
        clearTimeout(timer)
        this.pending.delete(id)
        rejectPromise(e instanceof Error ? e : new Error(String(e)))
      }
    })
  }

  dispose(): void {
    if (this.proc) {
      try {
        this.proc.kill()
      } catch {
        /* ignore */
      }
      this.proc = null
    }
  }
}

// ── The entry points the engine uses ──────────────────────────────────────────

/** `modelDir` is the approval-model PAYLOAD directory (it holds `embed_worker.py` + `head.json`). */
export interface ApprovalWorkerOpts {
  modelDir: string
}

let singleton: { key: string; worker: ApprovalPyWorker } | null = null

// ── idle recycle ────────────────────────────────────────────────────────────
//
// The worker is started LAZILY: importing this module spawns nothing, and the
// process only appears on the first `call` (see `ApprovalPyWorker.start`). This
// timer reaps it after `idleRecycleMs()` with no traffic so an idle app keeps
// no CPython/ONNX session resident; the next call spawns a fresh worker again.
// It is `unref`'d, so it never keeps the host process alive.

let idleTimer: ReturnType<typeof setTimeout> | null = null

function clearApprovalIdleTimer(): void {
  if (idleTimer) {
    clearTimeout(idleTimer)
    idleTimer = null
  }
}

/**
 * (Re)arm the idle recycle for the current singleton. When it fires with no
 * call on the wire or queued, the process is killed and the singleton dropped;
 * a busy worker is left alone and the timer re-arms for another full window.
 */
function armApprovalIdleTimer(): void {
  clearApprovalIdleTimer()
  const ms = idleRecycleMs()
  if (ms <= 0 || !singleton) return
  idleTimer = setTimeout(() => {
    idleTimer = null
    const s = singleton
    if (!s) return
    if (s.worker.busy) {
      armApprovalIdleTimer()
      return
    }
    try {
      s.worker.dispose()
    } catch {
      /* ignore */
    }
    if (singleton === s) singleton = null
  }, ms)
  idleTimer.unref?.()
}

/**
 * Start (or reuse) the worker for a payload, or null when it is unavailable (no interpreter, no
 * script, spawn error). Never throws.
 *
 * Construction is cheap and spawns nothing: the process starts on the first `call`. A recycled
 * (idle-disposed) worker is simply rebuilt here on the next request.
 *
 * When `FATIAO_APPROVAL_ALLOW_INSTALL=1` and no interpreter exists yet, the payload's own CPython
 * tarball is extracted and the wheels installed into our venv (offline) — a calibration/dev path;
 * a normal verdict must never block on an install, so it stays opt-in.
 */
async function getWorker(opts: ApprovalWorkerOpts): Promise<ApprovalPyWorker | null> {
  const payloadRoot = opts.modelDir
  const script = join(payloadRoot, 'embed_worker.py')
  if (!existsSync(script)) return null
  const dataRoot = resolveApprovalDataRoot()
  let python = resolveExistingPython(dataRoot)
  if (!python && process.env['FATIAO_APPROVAL_ALLOW_INSTALL'] === '1') {
    python = await ensureApprovalEnv(dataRoot, payloadRoot)
  }
  if (!python) {
    // No interpreter: layer 1 is inert for this run. Say so ONCE (issue #39-B) so an
    // operator can attribute "no local probability in the audit" to a real cause.
    reportApprovalEnvOnce(dataRoot, approvalEnvVisibility(dataRoot, payloadRoot).reason)
    return null
  }

  const env: Record<string, string> = {
    FATIAO_APPROVAL_EMBED_DIR: defaultEmbedDir(payloadRoot),
    FATIAO_APPROVAL_HEAD_PATH: defaultHeadPath(payloadRoot),
  }
  const key = `${python}|${script}`
  if (!singleton || singleton.key !== key || !singleton.worker.alive) {
    singleton?.worker.dispose()
    singleton = { key, worker: new ApprovalPyWorker(python, script, payloadRoot, env) }
  }
  return singleton.worker
}

/** The result of one `score` round trip: the embedding plus the head's verdict inputs. */
export interface ApprovalScore {
  vectors: number[][]
  dim: number
  head: {
    loaded: boolean
    error: string | null
    embedDim: number | null
    temperature: number | null
    thresholds: { allow: number; deny: number } | null
    fileSha256: string
    headSha256: string
  } | null
  scores: Array<{ logit: number; p: number; band: 'allow' | 'deny' | 'escalate' } | null>
}

/**
 * Embed + score `texts` in ONE worker round trip (`op: "score"`), or return null when the worker is
 * unavailable (no interpreter, no deps, no model, spawn/timeout/parse error). Never throws.
 */
export async function scoreWithLocalWorker(
  texts: string[],
  opts: ApprovalWorkerOpts,
): Promise<ApprovalScore | null> {
  if (!Array.isArray(texts) || texts.length === 0) return { vectors: [], dim: 0, head: null, scores: [] }
  // A request is starting: hold the idle recycle off until it settles.
  clearApprovalIdleTimer()
  try {
    const worker = await getWorker(opts)
    if (!worker) return null
    const value = await worker.call('score', { texts })
    if (!value || typeof value !== 'object') return null
    const v = value as Partial<ApprovalScore>
    if (!Array.isArray(v.vectors)) return null
    return {
      vectors: v.vectors as number[][],
      dim: typeof v.dim === 'number' ? v.dim : 0,
      head: (v.head as ApprovalScore['head']) ?? null,
      scores: Array.isArray(v.scores) ? (v.scores as ApprovalScore['scores']) : [],
    }
  } catch {
    try {
      singleton?.worker.dispose()
    } catch {
      /* ignore */
    }
    singleton = null
    return null
  } finally {
    // Re-arm the idle recycle after the request settles (a no-op once the
    // singleton is gone). Never throws, never blocks the caller.
    armApprovalIdleTimer()
  }
}

/**
 * Embed `texts` with the local approval worker, or return null when it is unavailable (no
 * interpreter, no deps, no model, spawn/timeout/parse error). Never throws.
 */
export async function embedWithLocalWorker(texts: string[], opts: ApprovalWorkerOpts): Promise<number[][] | null> {
  if (!Array.isArray(texts) || texts.length === 0) return []
  const scored = await scoreWithLocalWorker(texts, opts)
  return scored ? scored.vectors : null
}

/** Drop the singleton worker (tests / shutdown). */
export function disposeApprovalEmbedWorker(): void {
  clearApprovalIdleTimer()
  try {
    singleton?.worker.dispose()
  } catch {
    /* ignore */
  }
  singleton = null
}

/** Test/shutdown seam: is a worker currently running? */
export function approvalWorkerAlive(): boolean {
  return !!singleton?.worker.alive
}
