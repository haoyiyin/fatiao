/**
 * approvalPyWorker — host-side launcher for the local approval embedding worker.
 *
 * WHAT IT'S FOR
 * `approvalLocalEngine.ts` needs one 768-d unit vector per rendered tool-call
 * state, produced offline. The only local embedder in the repo is the knowledge
 * pack's embeddinggemma ONNX model (`resources/plugins/knowledge/…`), driven by
 * `resources/approval-model/embed_worker.py` over JSONL stdin/stdout.
 *
 * WHY A PORT, NOT A REUSE
 * There was NO host-side python bridge to reuse: `knowledge`, `decisions`,
 * `crawl4ai` and `ddgs` each bootstrap their own interpreter from inside the
 * pack (`resources/plugins/<slug>/pythonenv.mjs`), and nothing under `src/main`
 * spawns python. This is the minimal port of `decisions/pythonenv.mjs` for the
 * ONE shape this project needs: locate an interpreter, install the three wheels
 * from the knowledge pack (offline), spawn, JSONL request/answer, timeout +
 * restart, dispose.
 *
 * HARD RULES
 *   * no new npm dependency (node builtins only);
 *   * no network by default — the interpreter tarball and the wheels are
 *     already inside the repo under `resources/plugins/<slug>/{runtime,wheels}`;
 *   * fail soft: every failure path returns null, the caller escalates to the
 *     remote reviewer; nothing here ever throws to the approval decision.
 */

import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

// ── Pins (same release the knowledge / decisions packs use) ───────────────────

const PY_VER = '3.12.14'
const PBS_RELEASE = '20260825'

/** The three wheels the approval embed worker needs; all ship in the knowledge pack. */
export const APPROVAL_EMBED_DEPS = ['onnxruntime', 'numpy', 'tokenizers'] as const

/** Packs that carry a bundled CPython tarball + wheels under `resources/plugins/`. */
const PAYLOAD_PACKS = ['knowledge', 'decisions', 'crawl4ai', 'ddgs']

const EMBEDDING_ONNX_SUBPATH = ['plugins', 'knowledge', 'models', 'embeddinggemma-300m-onnx']
const KB_SERVICE_SUBPATH = ['plugins', 'knowledge', 'kb-service']

const WORKER_CALL_TIMEOUT_MS = 60_000
/** The host process should trust an interpreter only if it is ours or knowledge's. */
const APPROVAL_VENV_SUBPATH = ['approval', 'runtime', 'venv']
const KNOWLEDGE_VENV_SUBPATH = ['knowledge', 'runtime', 'venv']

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

/** The python-build-standalone platform tag for this OS/arch, or null (linux has none). */
function platformKey(): string | null {
  const p = process.platform
  const a = process.arch
  if (p === 'win32') return 'x86_64-pc-windows-msvc'
  if (p === 'darwin') return a === 'arm64' ? 'aarch64-apple-darwin' : 'x86_64-apple-darwin'
  return null
}

/** The wheel-set directory name used by the packs for this OS/arch. */
function wheelPlatformKey(): string {
  if (process.platform === 'win32') return 'win32-x64'
  if (process.platform === 'darwin') return 'darwin-arm64'
  return 'linux'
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

/** Default embed model dir: the knowledge pack's embeddinggemma ONNX export. */
export function defaultEmbedDir(resourcesRoot: string): string {
  return join(resourcesRoot, ...EMBEDDING_ONNX_SUBPATH)
}

function knowledgeServiceDir(resourcesRoot: string): string {
  return join(resourcesRoot, ...KB_SERVICE_SUBPATH)
}

/**
 * The first interpreter we can use WITHOUT installing anything:
 *   1. `FATIAO_APPROVAL_PYTHON` (explicit),
 *   2. our own approval venv,
 *   3. the knowledge pack's venv (it already has numpy/onnxruntime/tokenizers),
 *   4. the shared extracted python-build-standalone interpreter (no deps yet).
 */
export function resolveExistingPython(dataRoot: string): string | null {
  const env = process.env['FATIAO_APPROVAL_PYTHON']
  if (env && existsSync(env)) return env
  const fromVenv = firstExisting([
    ...venvPythonCandidates(join(dataRoot, ...APPROVAL_VENV_SUBPATH)),
    ...venvPythonCandidates(join(dataRoot, ...KNOWLEDGE_VENV_SUBPATH)),
  ])
  if (fromVenv) return fromVenv
  const pbsRoot = join(dataRoot, 'pyruntime', 'pbs', 'extracted')
  return firstExisting(
    process.platform === 'win32'
      ? [join(pbsRoot, 'python', 'python.exe')]
      : [join(pbsRoot, 'python', 'bin', 'python3'), join(pbsRoot, 'python', 'bin', 'python3.12')],
  )
}

/** A bundled CPython tarball for this platform, or null. */
function findBundledTarball(resourcesRoot: string): string | null {
  const key = platformKey()
  if (!key) return null
  for (const slug of PAYLOAD_PACKS) {
    const dir = join(resourcesRoot, 'plugins', slug, 'runtime')
    if (!existsSync(dir)) continue
    try {
      const hit = readdirSync(dir).filter((f) => f.endsWith('.tar.gz') && f.includes(key))
      if (hit.length) return join(dir, hit[0])
    } catch {
      /* keep looking */
    }
  }
  return null
}

/** A bundled wheel set for this platform that contains our deps, or null. */
function findKnowledgeWheelDir(resourcesRoot: string): string | null {
  const dir = join(resourcesRoot, 'plugins', 'knowledge', 'wheels', wheelPlatformKey())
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
 * Build `<dataRoot>/approval/runtime/venv` from the payload already in the repo:
 * extract a bundled CPython tarball, create a venv, then `pip install` the three
 * wheels from the knowledge pack with `--no-index --find-links` (fully offline).
 *
 * Returns the venv python, or null when the payload for this platform is absent
 * (e.g. linux, which has no pinned PBS asset and no bundled wheels). Callers must
 * treat null as "unavailable". Runs pip — the caller gates this behind an
 * explicit opt-in so a decision never silently blocks on an install.
 */
export async function ensureApprovalEnv(dataRoot: string, resourcesRoot: string): Promise<string | null> {
  try {
    const venvDir = join(dataRoot, ...APPROVAL_VENV_SUBPATH)
    const existingVenv = firstExisting(venvPythonCandidates(venvDir))
    if (existingVenv) return existingVenv

    const key = platformKey()
    if (!key) return null
    const tarball = findBundledTarball(resourcesRoot)
    const wheelDir = findKnowledgeWheelDir(resourcesRoot)
    if (!tarball || !wheelDir) return null

    const extracted = join(dataRoot, 'approval', 'runtime', 'pbs', 'extracted')
    mkdirSync(extracted, { recursive: true })
    let base = firstExisting(
      process.platform === 'win32'
        ? [join(extracted, 'python', 'python.exe')]
        : [join(extracted, 'python', 'bin', 'python3'), join(extracted, 'python', 'bin', 'python3.12')],
    )
    if (!base) {
      const tarBin = process.platform === 'win32' ? 'C:\\Windows\\System32\\tar.exe' : '/usr/bin/tar'
      const res = await run(tarBin, ['-xzf', tarball, '-C', extracted])
      if (res.code !== 0) return null
      base = firstExisting(
        process.platform === 'win32'
          ? [join(extracted, 'python', 'python.exe')]
          : [join(extracted, 'python', 'bin', 'python3'), join(extracted, 'python', 'bin', 'python3.12')],
      )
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
      'setuptools',
      'wheel',
      ...APPROVAL_EMBED_DEPS,
    ])
    if (pip.code !== 0) return null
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
 * One JSONL request per line, one JSON reply per line (same protocol as
 * `pythonenv.mjs` PyWorker). Serialized calls; a timeout kills the process so
 * the next call restarts clean. `alive` lets the caller reuse a warm worker.
 */
export class ApprovalPyWorker {
  private proc: ChildProcessWithoutNullStreams | null = null
  private pending = new Map<number, Pending>()
  private seq = 0
  private buf = ''
  private chain: Promise<unknown> = Promise.resolve()

  constructor(
    private readonly python: string,
    private readonly script: string,
    private readonly cwd: string,
    private readonly env: Record<string, string>,
  ) {}

  get alive(): boolean {
    return !!this.proc && this.proc.exitCode === null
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
    const next = this.chain.then(runOne, runOne)
    this.chain = next.catch(() => undefined)
    return next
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

// ── The one entry point the engine uses ───────────────────────────────────────

let singleton: { key: string; worker: ApprovalPyWorker } | null = null

/**
 * Embed `texts` with the local approval worker, or return null when it is
 * unavailable (no interpreter, no deps, no model, spawn/timeout/parse error).
 * Never throws.
 */
export async function embedWithLocalWorker(
  texts: string[],
  opts: { modelDir: string },
): Promise<number[][] | null> {
  if (!Array.isArray(texts) || texts.length === 0) return []
  try {
    const dataRoot = resolveApprovalDataRoot()
    const resourcesRoot = dirname(opts.modelDir)
    const script = join(opts.modelDir, 'embed_worker.py')
    if (!existsSync(script)) return null

    let python = resolveExistingPython(dataRoot)
    if (!python && process.env['FATIAO_APPROVAL_ALLOW_INSTALL'] === '1') {
      // Explicit opt-in only: never block a decision on a silent pip install.
      python = await ensureApprovalEnv(dataRoot, resourcesRoot)
    }
    if (!python) return null

    const env: Record<string, string> = {
      FATIAO_APPROVAL_EMBED_DIR: process.env['FATIAO_APPROVAL_EMBED_DIR'] || defaultEmbedDir(resourcesRoot),
      FATIAO_APPROVAL_KB_SERVICE_DIR: process.env['FATIAO_APPROVAL_KB_SERVICE_DIR'] || knowledgeServiceDir(resourcesRoot),
    }
    const key = `${python}|${script}`
    if (!singleton || singleton.key !== key || !singleton.worker.alive) {
      singleton?.worker.dispose()
      singleton = { key, worker: new ApprovalPyWorker(python, script, opts.modelDir, env) }
    }

    const value = await singleton.worker.call('embed', { texts })
    const vectors = value && typeof value === 'object' ? (value as { vectors?: unknown }).vectors : null
    if (!Array.isArray(vectors)) return null
    return vectors as number[][]
  } catch {
    try {
      singleton?.worker.dispose()
    } catch {
      /* ignore */
    }
    singleton = null
    return null
  }
}

/** Drop the singleton worker (tests / shutdown). */
export function disposeApprovalEmbedWorker(): void {
  try {
    singleton?.worker.dispose()
  } catch {
    /* ignore */
  }
  singleton = null
}
