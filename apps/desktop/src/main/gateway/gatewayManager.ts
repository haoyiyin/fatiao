import { app } from 'electron'
import { spawn, spawnSync, type ChildProcess } from 'child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync, renameSync } from 'fs'
import { createConnection } from 'net'
import { join } from 'path'
import { randomBytes } from 'crypto'

type GatewayState = 'idle' | 'booting' | 'ready' | 'failed'

export interface GatewayStatus {
  state: GatewayState
  running: boolean
  pid: number | null
  port: number
  message?: string
}

const GATEWAY_PORT = 18789
const RESTART_MAX = 3
const RESTART_WINDOW_MS = 60_000
const PROBE_TIMEOUT_MS = 1500
const MAX_LOG_LINES = 2000
const MAX_LOG_BYTES = 256 * 1024

let dataRoot = ''
let initialized = false
let state: GatewayState = 'idle'
let currentChild: ChildProcess | null = null
let currentPid: number | null = null
let wanted = false
let hasBeenReady = false
let bootPromise: Promise<GatewayStatus> | null = null
let lastMessage = ''
let restartTimes: number[] = []
let logLines: string[] = []
let logBytes = 0

export function initGatewayManager(opts: { dataRoot: string }): void {
  if (initialized) return
  initialized = true
  dataRoot = opts.dataRoot
  // LAZY: no spawn here. Only wire shutdown.
  app.on('will-quit', () => {
    void stop()
  })
}

export function status(): GatewayStatus {
  return {
    state,
    running: state === 'ready',
    pid: currentPid,
    port: GATEWAY_PORT,
    message: lastMessage || undefined
  }
}

// ── Gateway token (per-state-dir, persisted, 0600) ──
function tokenPath(): string {
  return join(dataRoot, 'agent', 'gateway', 'token')
}

function readTokenFile(): string | null {
  try {
    const p = tokenPath()
    if (!existsSync(p)) return null
    const t = readFileSync(p, 'utf8').trim()
    return t.length ? t : null
  } catch {
    return null
  }
}

// Pure token generator — 32 random bytes → 64-char hex.
export function generateGatewayToken(): string {
  return randomBytes(32).toString('hex')
}

function ensureTokenFile(): string {
  const existing = readTokenFile()
  if (existing) return existing
  const tok = generateGatewayToken()
  const p = tokenPath()
  mkdirSync(join(p, '..'), { recursive: true })
  try {
    writeFileSync(p, tok, { mode: 0o600 })
  } catch {
    // best-effort mode on win; content still written
  }
  return tok
}

// ── Config file (JSON5-compatible, written as JSON, OPENCLAW_CONFIG_PATH target) ──
function configPath(): string {
  return join(dataRoot, 'agent', 'gateway', 'config.yaml')
}

function readConfigFile(): string | null {
  try {
    const p = configPath()
    if (!existsSync(p)) return null
    return readFileSync(p, 'utf8')
  } catch {
    return null
  }
}

// Pure channel upsert — parse tolerant, set channels[channel]={enabled:true,...values}.
export function upsertChannelConfig(
  existing: string,
  channel: string,
  values: Record<string, string>
): string {
  let cfg: Record<string, unknown> = {}
  if (existing && existing.trim()) {
    try {
      cfg = JSON.parse(existing)
    } catch {
      cfg = {}
    }
  }
  if (typeof cfg !== 'object' || cfg === null || Array.isArray(cfg)) cfg = {}
  const channels = (typeof cfg.channels === 'object' && cfg.channels ? cfg.channels : {}) as Record<string, unknown>
  channels[channel] = { enabled: true, ...values }
  cfg.channels = channels
  return JSON.stringify(cfg, null, 2)
}

// Pure channel removal.
export function removeChannelConfig(existing: string, channel: string): string {
  let cfg: Record<string, unknown> = {}
  if (existing && existing.trim()) {
    try {
      cfg = JSON.parse(existing)
    } catch {
      cfg = {}
    }
  }
  if (typeof cfg !== 'object' || cfg === null || Array.isArray(cfg)) cfg = {}
  if (typeof cfg.channels === 'object' && cfg.channels) {
    delete (cfg.channels as Record<string, unknown>)[channel]
  }
  return JSON.stringify(cfg, null, 2)
}

function atomicWriteConfig(content: string): void {
  const p = configPath()
  mkdirSync(join(p, '..'), { recursive: true })
  const tmp = p + '.tmp'
  writeFileSync(tmp, content, 'utf8')
  renameSync(tmp, p)
}

export async function setChannelConfig(
  channel: string,
  values: Record<string, string>
): Promise<void> {
  const next = upsertChannelConfig(readConfigFile() ?? '', channel, values)
  atomicWriteConfig(next)
  await stop()
  await ensureRunning()
}

export async function clearChannelConfig(channel: string): Promise<void> {
  const next = removeChannelConfig(readConfigFile() ?? '', channel)
  atomicWriteConfig(next)
  await stop()
  await ensureRunning()
}

const KNOWN_CHANNELS = ['qqbot']

export function readConfigSummary(): {
  channels: { channel: string; hasConfig: boolean }[]
  hasSecrets: boolean
} {
  const raw = readConfigFile() ?? '{}'
  let cfg: Record<string, unknown> = {}
  try {
    cfg = JSON.parse(raw)
  } catch {
    cfg = {}
  }
  const channelsObj: Record<string, unknown> =
    typeof cfg.channels === 'object' && cfg.channels && !Array.isArray(cfg.channels)
      ? (cfg.channels as Record<string, unknown>)
      : {}
  const channels = KNOWN_CHANNELS.map((channel) => ({
    channel,
    hasConfig:
      !!channelsObj[channel] &&
      typeof channelsObj[channel] === 'object' &&
      Object.keys(channelsObj[channel] as object).length > 0
  }))
  const hasSecrets = KNOWN_CHANNELS.some((c) => {
    const sec = (channelsObj[c] as Record<string, unknown> | undefined)?.clientSecret
    return typeof sec === 'string' && sec.length > 0
  })
  return { channels, hasSecrets }
}

export function wsConnectInfo(): { port: number; token: string } | null {
  const token = readTokenFile()
  if (!token) return null
  return { port: GATEWAY_PORT, token }
}

function nodeSatisfies(major: number, minor: number, patch: number): boolean {
  // Documented floors: 22.22.3+, 24.15+, 25.9+, and any 26+.
  // Odd releases (23.x) are intentionally excluded — unsupported.
  if (major === 22) return minor > 22 || (minor === 22 && patch >= 3)
  if (major === 24) return minor > 15 || (minor === 15 && patch >= 0)
  if (major === 25) return minor > 9 || (minor === 9 && patch >= 0)
  if (major > 25) return true
  return false
}

function parseSemver(raw: string): { major: number; minor: number; patch: number } | null {
  const m = /v?(\d+)\.(\d+)\.(\d+)/.exec(raw)
  if (!m) return null
  return { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]) }
}

// Pure semver-floor check for a raw version string (tests/diagnostics).
export function nodeVersionSatisfies(v: string): boolean {
  const parsed = parseSemver(v)
  if (!parsed) return false
  return nodeSatisfies(parsed.major, parsed.minor, parsed.patch)
}

export function resolveNodeRuntime(): string | null {
  const env = process.env.FATIAO_GATEWAY_NODE
  if (env && existsSync(env)) return env

  try {
    const res = spawnSync('node', ['-v'], { windowsHide: true })
    if (res.status === 0 && res.stdout) {
      const v = parseSemver(res.stdout.toString().trim())
      if (v && nodeSatisfies(v.major, v.minor, v.patch)) {
        lastMessage = ''
        return 'node'
      }
    }
  } catch {
    // node not discoverable
  }
  lastMessage = '需要 Node ≥22.22.3（或设置环境变量 FATIAO_GATEWAY_NODE）'
  return null
}

export function resolveGatewayBundleDir(): string | null {
  // Packaged: extraResources → resources/gateway-bundle.
  // Dev (electron-vite): appPath = apps/desktop, bundle sits next to it.
  const dir = app.isPackaged
    ? join(process.resourcesPath, 'gateway-bundle')
    : join(app.getAppPath(), 'gateway-bundle')
  if (!existsSync(dir)) {
    lastMessage = '未找到 gateway-bundle'
    return null
  }
  lastMessage = ''
  return dir
}

function resolveOpenclawBin(bundle: string): string | null {
  const binName = process.platform === 'win32' ? 'openclaw.cmd' : 'openclaw'
  const binPath = join(bundle, 'node_modules', '.bin', binName)
  if (existsSync(binPath)) return binPath
  const entryPath = join(bundle, 'node_modules', 'openclaw', 'dist', 'entry.js')
  if (existsSync(entryPath)) return entryPath
  return null
}

function pushLog(chunk: Buffer | string): void {
  const s = typeof chunk === 'string' ? chunk : chunk.toString('utf8')
  for (const p of s.split('\n')) {
    while (logLines.length && logBytes + p.length + 1 > MAX_LOG_BYTES) {
      const removed = logLines.shift()!
      logBytes -= removed.length + 1
    }
    logLines.push(p)
    logBytes += p.length + 1
  }
  while (logLines.length > MAX_LOG_LINES) {
    const removed = logLines.shift()!
    logBytes -= removed.length + 1
  }
}

function clearLog(): void {
  logLines = []
  logBytes = 0
}

// Caller-supplied ring buffer drain (diagnostics, recent ~256KB / 2000 lines).
export function recentLog(): string[] {
  return logLines
}

// Tail of the ring buffer with a hard cap (diagnostics / gateway:logs IPC).
export function getRecentLogs(lines: number): string[] {
  const n = Math.max(0, Math.min(Math.floor(lines) || 0, 1000))
  if (n === 0) return []
  return logLines.slice(-n)
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms))
}

export function probeReady(port = GATEWAY_PORT, timeoutMs = PROBE_TIMEOUT_MS): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = createConnection({ host: '127.0.0.1', port })
    const timer = setTimeout(() => {
      socket.destroy()
      resolve(false)
    }, timeoutMs)
    socket.once('connect', () => {
      clearTimeout(timer)
      socket.destroy()
      resolve(true)
    })
    socket.once('error', () => {
      clearTimeout(timer)
      resolve(false)
    })
  })
}

async function waitReady(port: number, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await probeReady(port)) return true
    await sleep(1000)
  }
  return false
}

function onExit(): void {
  currentChild = null
  currentPid = null
  clearLog()
  if (!wanted) {
    state = 'idle'
    return
  }
  // Unexpected exit while wanted → bounded restart.
  const now = Date.now()
  restartTimes = restartTimes.filter((t) => now - t < RESTART_WINDOW_MS)
  if (restartTimes.length >= RESTART_MAX) {
    wanted = false
    state = 'failed'
    lastMessage = 'gateway 重启次数过多'
    return
  }
  restartTimes.push(now)
  // ponytail: secondary CLI probe `openclaw channels status --probe --json`
  // is unverified against the real bundle; TCP connect is the v1 source of truth.
  void restart()
}

function start(nodeRt: string, bundle: string): Promise<GatewayStatus> {
  const stateDir = join(dataRoot, 'agent', 'gateway')
  // ponytail: OPENCLAW_CONFIG_PATH points at a file inside the state dir; the
  // bundle treats the presence of the dir as "allow unconfigured" state root.
  mkdirSync(stateDir, { recursive: true })
  const entry = resolveOpenclawBin(bundle)
  if (!entry) {
    state = 'failed'
    lastMessage = 'gateway-bundle 缺少 openclaw 入口'
    return Promise.resolve(status())
  }
  const child = spawn(
    nodeRt,
    [entry, 'gateway', '--allow-unconfigured', '--port', String(GATEWAY_PORT), '--token', ensureTokenFile()],
    {
      cwd: bundle,
      env: {
        ...process.env,
        OPENCLAW_STATE_DIR: stateDir,
        OPENCLAW_CONFIG_PATH: configPath()
      },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true
    }
  )
  currentChild = child
  currentPid = child.pid ?? null
  wanted = true
  child.stdout?.on('data', pushLog)
  child.stderr?.on('data', pushLog)
  child.once('exit', onExit)

  return waitReady(GATEWAY_PORT, hasBeenReady ? 10_000 : 60_000).then((ready) => {
    if (ready) {
      state = 'ready'
      hasBeenReady = true
      lastMessage = ''
      return status()
    }
    // ponytail: port conflict (18789 already bound) surfaces as failed with a
    // message; no --force flag is attempted in v1.
    try {
      child.kill()
    } catch {
      // already dead
    }
    currentChild = null
    currentPid = null
    wanted = false
    state = 'failed'
    lastMessage = 'gateway 启动超时或端口被占用'
    return status()
  })
}

function resolveRuntime(): { ok: true; nodeRt: string; bundle: string } | { ok: false } {
  const nodeRt = resolveNodeRuntime()
  if (!nodeRt) return { ok: false }
  const bundle = resolveGatewayBundleDir()
  if (!bundle) return { ok: false }
  return { ok: true, nodeRt, bundle }
}

function restart(): Promise<GatewayStatus> {
  const r = resolveRuntime()
  if (!r.ok) {
    wanted = false
    state = 'failed'
    return Promise.resolve(status())
  }
  state = 'booting'
  return start(r.nodeRt, r.bundle)
}

export function ensureRunning(): Promise<GatewayStatus> {
  // Dedup concurrent callers; 'ready'/'booting' short-circuit without re-spawn.
  if (state === 'ready' || state === 'booting') return Promise.resolve(status())
  if (bootPromise) return bootPromise

  bootPromise = (async () => {
    state = 'booting'
    const r = resolveRuntime()
    if (!r.ok) {
      state = 'failed'
      return status()
    }
    return start(r.nodeRt, r.bundle)
  })().finally(() => {
    bootPromise = null
  })
  return bootPromise
}

export async function stop(): Promise<void> {
  wanted = false
  const child = currentChild
  currentChild = null
  currentPid = null
  clearLog()
  if (child?.pid) {
    child.kill()
    await new Promise<void>((resolve) => {
      const t = setTimeout(() => {
        try {
          child.kill('SIGKILL')
        } catch {
          // already gone
        }
        resolve()
      }, 5000)
      child.once('exit', () => {
        clearTimeout(t)
        resolve()
      })
    })
  }
  state = 'idle'
}
