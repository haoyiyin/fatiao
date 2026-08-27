import { app } from 'electron'
import { execFile, spawn, type ChildProcess } from 'child_process'
import { randomUUID } from 'crypto'
import { closeSync, existsSync, mkdirSync, openSync } from 'fs'
import { createServer } from 'net'
import { join } from 'path'

type SidecarState = 'idle' | 'booting' | 'ready' | 'failed'

export interface EnsureReadyResult {
  ok: boolean
  message?: string
  fatiaoCode?: string
}

export interface SidecarFetchResult {
  ok: boolean
  status?: number
  data?: unknown
  fatiaoCode?: string
  message?: string
}

interface Python {
  exe: string
  launcherArgs: string[]
}

let dataRoot = ''
let state: SidecarState = 'idle'
let currentChild: ChildProcess | null = null
let currentPort = 0
let currentToken = ''
let hasBeenReady = false
let modelsReady = false
let bootPromise: Promise<EnsureReadyResult> | null = null
let discovered: Python | null = null
let pythonError: string | null = null
let lastMessage = ''
let lastCode: string | undefined

export function initSidecarManager(opts: { dataRoot: string }): void {
  dataRoot = opts.dataRoot
  // LAZY: no venv/spawn here. Only wire shutdown.
  app.on('will-quit', () => {
    stopSidecar()
  })
}

export function getState(): SidecarState {
  return state
}

export function getPythonError(): string | null {
  return pythonError
}

export function getModelsReady(): boolean {
  return modelsReady
}

export function getPort(): number {
  return currentPort
}

export function getToken(): string {
  return currentToken
}

function kbServiceDir(): string {
  // electron-vite dev layout: appPath = apps/desktop, kb-service sits next to it.
  return app.isPackaged
    ? join(process.resourcesPath, 'kb-service')
    : join(app.getAppPath(), 'kb-service')
}

function bundledModelDir(): string | null {
  // Installer-bundled q8 model (extraResources → resources/kb-models).
  if (!app.isPackaged) return null
  const dir = join(process.resourcesPath, 'kb-models')
  return existsSync(dir) ? dir : null
}

function bundledRuntimePython(): string | null {
  // Installer-bundled portable Python (extraResources → resources/kb-runtime/python).
  // When present, packaged builds run the sidecar fully offline (no system
  // Python discovery, no first-use pip install).
  // Layout differs per platform: win keeps python/python.exe, mac/linux uses the
  // python-build-standalone layout python/bin/python3.12.
  if (!app.isPackaged) return null
  const rel = process.platform === 'win32'
    ? ['kb-runtime', 'python', 'python.exe']
    : ['kb-runtime', 'python', 'bin', 'python3.12']
  const exe = join(process.resourcesPath, ...rel)
  return existsSync(exe) ? exe : null
}

function venvPythonPath(): string {
  const rel = process.platform === 'win32'
    ? ['knowledge', 'runtime', 'venv', 'Scripts', 'python.exe']
    : ['knowledge', 'runtime', 'venv', 'bin', 'python']
  return join(dataRoot, ...rel)
}

function resolveKbPython(): string {
  // Packaged + bundled runtime wins; otherwise the per-user venv built by
  // ensureVenv() (which may itself fall back to a system Python).
  return bundledRuntimePython() ?? venvPythonPath()
}

function runFile(cmd: string, args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(cmd, args, { windowsHide: true }, (err, stdout, stderr) => {
      if (err) {
        const code = typeof (err as { code?: unknown }).code === 'number' ? (err as { code: number }).code : 1
        resolve({ code, stdout, stderr: stderr || String(err) })
        return
      }
      resolve({ code: 0, stdout, stderr })
    })
  })
}

async function discoverPython(): Promise<Python | null> {
  if (discovered) return discovered

  const envPy = process.env.FATIAO_KB_PYTHON
  if (envPy && existsSync(envPy)) {
    discovered = { exe: envPy, launcherArgs: [] }
    pythonError = null
    return discovered
  }

  if (process.platform !== 'win32') {
    // mac/linux (dev mode only; packaged uses the bundled python-build-standalone
    // runtime). PATH probe for python3 — the venv is created from it on first use.
    try {
      const probe = await runFile('python3', ['-c', 'import sys'])
      if (probe.code === 0) {
        discovered = { exe: 'python3', launcherArgs: [] }
        pythonError = null
        return discovered
      }
      pythonError = probe.stderr || 'python3 probe failed'
    } catch {
      pythonError = 'python3 unavailable'
    }
    pythonError = '未找到 python3 (dev 模式需安装 Python 3.12+)'
    return null
  }

  // py launcher pinned to 3.12 x64 (chromadb has no win-arm64 wheels).
  try {
    const probe = await runFile('py', ['-3.12-64', '-c', 'import sys'])
    if (probe.code === 0) {
      discovered = { exe: 'py', launcherArgs: ['-3.12-64'] }
      pythonError = null
      return discovered
    }
    pythonError = probe.stderr || 'py -3.12-64 probe failed'
  } catch {
    pythonError = 'py launcher unavailable'
  }

  const local = process.env.LOCALAPPDATA || ''
  const x64 = join(local, 'Programs', 'Python', 'Python312', 'python.exe')
  if (existsSync(x64)) {
    discovered = { exe: x64, launcherArgs: [] }
    pythonError = null
    return discovered
  }

  const arm64 = join(local, 'Programs', 'Python', 'Python312-arm64', 'python.exe')
  if (existsSync(arm64)) {
    discovered = { exe: arm64, launcherArgs: [] }
    pythonError = null
    return discovered
  }

  pythonError = '未找到 Python 3.12 x64 (chromadb 无 win-arm64 wheel)'
  return null
}

async function ensureVenv(): Promise<EnsureReadyResult> {
  // Packaged + bundled runtime: no venv, no pip, fully offline.
  if (bundledRuntimePython()) return { ok: true }

  const venvDir = join(dataRoot, 'knowledge', 'runtime', 'venv')
  const venvPython = venvPythonPath()
  if (existsSync(venvPython)) return { ok: true }

  const py = await discoverPython()
  if (!py) {
    state = 'failed'
    lastMessage = pythonError || 'Python not found'
    lastCode = 'E_KB_PYTHON_NOT_FOUND'
    return { ok: false, message: lastMessage, fatiaoCode: lastCode }
  }

  const create = await runFile(py.exe, [...py.launcherArgs, '-m', 'venv', venvDir])
  if (create.code !== 0) {
    state = 'failed'
    lastMessage = create.stderr || '创建 Python 虚拟环境失败'
    lastCode = 'E_KB_BOOTSTRAP_FAILED'
    return { ok: false, message: lastMessage, fatiaoCode: lastCode }
  }

  const logDir = join(dataRoot, 'logs')
  mkdirSync(logDir, { recursive: true })
  const pipLogFd = openSync(join(logDir, 'kb-pip.log'), 'a')
  const pip = spawn(venvPython, ['-m', 'pip', 'install', '-r', join(kbServiceDir(), 'requirements.txt')], {
    stdio: ['ignore', pipLogFd, pipLogFd],
    windowsHide: true
  })
  const pipCode = await new Promise<number>((resolve) => {
    pip.once('exit', (c) => resolve(c ?? 0))
    pip.once('error', () => resolve(1))
  })
  closeSync(pipLogFd)
  if (pipCode !== 0) {
    state = 'failed'
    lastMessage = '安装知识库依赖失败'
    lastCode = 'E_KB_BOOTSTRAP_FAILED'
    return { ok: false, message: lastMessage, fatiaoCode: lastCode }
  }

  return { ok: true }
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer()
    srv.once('error', reject)
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address()
      const port = typeof addr === 'object' && addr ? addr.port : 0
      srv.close(() => resolve(port))
    })
  })
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms))
}

async function waitHealthy(port: number, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/health`)
      if (res.ok) {
        const body = (await res.json().catch(() => undefined)) as
          | { models_ready?: boolean }
          | undefined
        modelsReady = body?.models_ready === true
        return true
      }
    } catch {
      // not up yet
    }
    await sleep(1000)
  }
  return false
}

function onceExit(child: ChildProcess): Promise<number | null> {
  return new Promise((resolve) => child.once('exit', (code) => resolve(code)))
}

async function start(): Promise<EnsureReadyResult> {
  modelsReady = false
  const venvPython = resolveKbPython()
  const timeoutMs = hasBeenReady ? 10_000 : 120_000
  const backoff = [2000, 4000, 8000]

  for (let attempt = 0; attempt <= 3; attempt++) {
    const port = await freePort()
    const token = randomUUID()
    currentPort = port
    currentToken = token

    const logDir = join(dataRoot, 'logs')
    mkdirSync(logDir, { recursive: true })
    const sidecarLogFd = openSync(join(logDir, 'kb-sidecar.log'), 'a')

    const child = spawn(
      venvPython,
      ['-m', 'uvicorn', 'main:app', '--host', '127.0.0.1', '--port', String(port)],
      {
        cwd: kbServiceDir(),
        env: {
          ...process.env,
          FATIAO_KB_DATA_ROOT: dataRoot,
          FATIAO_KB_TOKEN: token,
          FATIAO_KB_PORT: String(port),
          ...(bundledModelDir() ? { FATIAO_KB_MODEL_DIR: bundledModelDir()! } : {}),
        },
        stdio: ['ignore', sidecarLogFd, sidecarLogFd],
        windowsHide: true
      }
    )
    currentChild = child
    child.once('exit', () => closeSync(sidecarLogFd))

    const exited = onceExit(child)
    const errored = new Promise<null>((resolve) => child.once('error', () => resolve(null)))
    const healthy = waitHealthy(port, timeoutMs)
    const winner = await Promise.race([
      healthy.then((h) => ({ kind: 'healthy' as const, healthy: h })),
      exited.then(() => ({ kind: 'exit' as const })),
      errored.then(() => ({ kind: 'error' as const }))
    ])

    if (winner.kind === 'healthy' && winner.healthy) {
      state = 'ready'
      hasBeenReady = true
      return { ok: true }
    }

    if (winner.kind === 'healthy') {
      // health poll timed out
      try {
        child.kill()
      } catch {
        // already dead
      }
      lastMessage = '知识库服务启动超时'
    } else if (winner.kind === 'error') {
      lastMessage = '知识库服务启动失败'
    } else {
      lastMessage = '知识库服务进程异常退出'
    }
    currentChild = null

    if (attempt === 3) {
      state = 'failed'
      lastCode = 'E_KB_SIDECAR_UNREACHABLE'
      return { ok: false, message: lastMessage, fatiaoCode: lastCode }
    }
    await sleep(backoff[attempt])
  }

  state = 'failed'
  lastCode = 'E_KB_SIDECAR_UNREACHABLE'
  return { ok: false, message: lastMessage, fatiaoCode: lastCode }
}

export function ensureReady(): Promise<EnsureReadyResult> {
  if (state === 'ready') return Promise.resolve({ ok: true })
  if (state === 'failed') {
    if (bootPromise) return bootPromise
    // Transient failures (python missing / pip fail) get one retry per call;
    // crash backoff for the sidecar process itself stays inside start().
    state = 'idle'
  }
  if (bootPromise) return bootPromise

  bootPromise = (async () => {
    state = 'booting'
    const venv = await ensureVenv()
    if (!venv.ok) return venv
    return start()
  })().finally(() => {
    bootPromise = null
  })
  return bootPromise
}

export async function sidecarFetch(
  path: string,
  init?: RequestInit,
  opts?: { timeoutMs?: number }
): Promise<SidecarFetchResult> {
  if (state !== 'ready') {
    return { ok: false, fatiaoCode: 'E_KB_SIDECAR_UNREACHABLE', message: '知识库服务不可用' }
  }
  const headers = init?.headers ? new Headers(init.headers) : new Headers()
  headers.set('X-Fatiao-Token', currentToken)
  // Default 30s so a wedged sidecar can't leave the Promise unsettled forever.
  // Caller-provided signal (if any) wins; otherwise attach an abort timeout.
  const timeoutMs = opts?.timeoutMs ?? 30_000
  const signal = init?.signal ?? AbortSignal.timeout(timeoutMs)
  try {
    const res = await fetch(`http://127.0.0.1:${currentPort}${path}`, { ...init, headers, signal })
    const body = await res.json().catch(() => undefined)
    return { ok: res.ok, status: res.status, data: body }
  } catch (err) {
    const name = (err as { name?: string } | null)?.name
    // AbortSignal.timeout throws TimeoutError in Node 18+; Electron may surface
    // a DOMException with the same name. Either way the request timed out — do
    // NOT stop the sidecar because the ingest task may still be running inside it.
    if (name === 'TimeoutError' || (err instanceof DOMException && err.name === 'TimeoutError')) {
      return { ok: false, fatiaoCode: 'E_KB_TIMEOUT', message: '知识库服务响应超时' }
    }
    // Fetch only runs while state === 'ready'; if the sidecar died mid-request,
    // tear the stale child down (Windows: tree-kill) before clearing state so a
    // later ensureReady() can respawn without leaving an orphan behind.
    if (state === 'ready') {
      stopSidecar()
    }
    return { ok: false, fatiaoCode: 'E_KB_SIDECAR_UNREACHABLE', message: '知识库服务不可用' }
  }
}

export function stopSidecar(): void {
  modelsReady = false
  const child = currentChild
  currentChild = null
  if (child && child.pid) {
    if (process.platform === 'win32') {
      execFile('taskkill', ['/pid', String(child.pid), '/T', '/F'])
    } else {
      child.kill()
    }
  }
  state = 'idle'
}
