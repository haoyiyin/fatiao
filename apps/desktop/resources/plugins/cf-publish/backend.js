// cf-publish/backend.js — publish a local service to the public internet through
// a Cloudflare Quick Tunnel (`cloudflared tunnel --url ...`).
//
// Pure pack: plain ESM, node builtins only, no npm deps. Loaded by the host
// (pluginRuntime → pathToFileURL import) as `register(bridge)`.
//
// Three faces, one state machine:
//   - agent tools  (`publish-service` / `stop-publish` / `publish-status` / `list-local-services`)
//   - UI services  (`cfPublishStatus` / `cfPublishStart` / `cfPublishStop` / `cfPublishDetect` / `cfPublishOptions`)
//   - host options (declared in options.json, stored by the host in <pluginDir>/config.json)
//
// The cloudflared binary is bundled per platform under <pack>/bin/<platform>-<arch>/;
// CLOUDFLARED_PATH overrides it, and a system install is used when the bundled one
// is missing, so the pack still works on platforms we do not ship (linux-arm64). No
// credential of any kind is involved: quick tunnels are anonymous and account-less
// by design.
//
// One tunnel at a time. The address is random and dies with the process.
//
// "running" means the connector actually registered with Cloudflare's edge. The
// random URL appears a few seconds earlier, and a request in that window hangs
// instead of failing — so the panel shows 接通中 until registration. That gap is
// the difference between "here is your link" and "your link works".

import { execFileSync, spawn } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { request } from 'node:http'
import { delimiter, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const PACK_DIR = fileURLToPath(new URL('.', import.meta.url))
const PACK_SLUG = 'cf-publish'

// Quick tunnels die on SIGTERM; give cloudflared a moment before escalating.
const STOP_GRACE_MS = 4000
// The URL shows up in 2-6s; connector registration is the real readiness gate.
// Overridable so the offline selfcheck does not have to wait 30s for the timeout path.
const READY_TIMEOUT_MS = 30000
function readyTimeoutMs() {
  const override = Number(process.env.FATIAO_CF_READY_TIMEOUT_MS)
  return Number.isFinite(override) && override > 0 ? override : READY_TIMEOUT_MS
}
const MAX_LOG_LINES = 80
const URL_RE = /https:\/\/[a-z0-9][a-z0-9-]*\.trycloudflare\.com/
const REGISTERED_RE = /Registered tunnel connection/
const PROBE_TIMEOUT_MS = 1500
const PROBE_MAX_BYTES = 64 * 1024
const PLATFORM_DIR = {
  'darwin-arm64': { dir: 'darwin-arm64', exe: 'cloudflared' },
  'darwin-x64': { dir: 'darwin-x64', exe: 'cloudflared' },
  'win32-x64': { dir: 'win32-x64', exe: 'cloudflared.exe' },
  'linux-x64': { dir: 'linux-x64', exe: 'cloudflared' },
}
// Worth flagging, not hiding: publishing these is usually a mistake.
const RISKY_PORTS = new Set([22, 23, 3389, 1433, 1521, 3306, 5432, 5672, 6379, 6380, 9200, 11211, 2375, 2379, 27017])
const DEFAULT_IGNORE_PORTS = '3306, 5432, 6379, 27017'

let _dataRoot = null
let bridgeRef = null
let child = null
// Bumped per start so a stale child's late events can never write into a newer tunnel.
let nextSeq = 1
// Pending `waitForReady` resolution: settled by the readiness line, by the child
// dying, or by the timeout. Never by a poll that a death could outrun.
let readiness = null
let state = freshState()

function freshState() {
  return {
    status: 'stopped', // stopped | starting | dialing | running | failed
    seq: 0,
    url: null,
    ready: false,
    warning: null,
    target: null,
    startedAt: null,
    readyAt: null,
    stoppedAt: null,
    error: null,
    binary: null,
    protocol: null,
    location: null,
    log: [],
  }
}

// ── dirs: host-owned options vs pack-owned state ──

function resolveDataRoot() {
  const env = process.env.FATIAO_DATA_ROOT
  if (typeof env === 'string' && env.trim()) return env.trim()
  return _dataRoot || null
}

/** `<root>/agent/plugins/<slug>` — where the host reads/writes the options config.json. */
function packDir() {
  const root = resolveDataRoot()
  return root ? join(root, 'agent', 'plugins', PACK_SLUG) : null
}

/** Pack-owned scratch. Never the host's config.json: the host rewrites that on save. */
function packDataDir() {
  const dir = packDir()
  return dir ? join(dir, 'data') : null
}

const OPTION_DEFAULTS = { defaultPort: '', autoDetect: true, ignorePorts: DEFAULT_IGNORE_PORTS, autoCopyLink: true }

/** Options the host stores for us (options.json → <pluginDir>/config.json). */
export function readOptions() {
  const dir = packDir()
  const file = dir ? join(dir, 'config.json') : null
  if (!file || !existsSync(file)) return { ...OPTION_DEFAULTS }
  try {
    const raw = JSON.parse(readFileSync(file, 'utf-8'))
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ...OPTION_DEFAULTS }
    return {
      defaultPort: raw.defaultPort === undefined || raw.defaultPort === null ? '' : String(raw.defaultPort),
      autoDetect: raw.autoDetect === undefined ? OPTION_DEFAULTS.autoDetect : !!raw.autoDetect,
      ignorePorts: typeof raw.ignorePorts === 'string' ? raw.ignorePorts : DEFAULT_IGNORE_PORTS,
      autoCopyLink: raw.autoCopyLink === undefined ? OPTION_DEFAULTS.autoCopyLink : !!raw.autoCopyLink,
    }
  } catch {
    return { ...OPTION_DEFAULTS }
  }
}

function stateFile() {
  const dir = packDataDir()
  return dir ? join(dir, 'state.json') : null
}

function rememberedTarget() {
  const file = stateFile()
  if (!file || !existsSync(file)) return null
  try {
    const raw = JSON.parse(readFileSync(file, 'utf-8'))
    return raw && typeof raw.lastTarget === 'string' ? raw.lastTarget : null
  } catch {
    return null
  }
}

function rememberTarget(target) {
  const file = stateFile()
  if (!file) return
  try {
    mkdirSync(packDataDir(), { recursive: true })
    const tmp = `${file}.tmp`
    writeFileSync(tmp, JSON.stringify({ lastTarget: String(target), at: Date.now() }, null, 2), 'utf-8')
    writeFileSync(file, readFileSync(tmp))
    chmodSync(file, 0o600)
  } catch {
    // Remembering the last port is a convenience, never a hard failure.
  }
}

// ── logging ──

function pushLog(line) {
  const text = String(line).replace(/\u001b\[[0-9;]*m/g, '').trimEnd()
  if (!text) return
  state.log.push(text)
  if (state.log.length > MAX_LOG_LINES) state.log.splice(0, state.log.length - MAX_LOG_LINES)
}

function logTail(n = 12) {
  return state.log.slice(-n).join('\n')
}

// ── cloudflared binary ──

function ensureExecutable(path) {
  if (process.platform === 'win32') return
  try {
    if ((statSync(path).mode & 0o111) === 0) chmodSync(path, 0o755)
  } catch {
    // A read-only install still works if the bit is already set.
  }
}

function fromPath(name) {
  for (const dir of String(process.env.PATH || '').split(delimiter).filter(Boolean)) {
    const candidate = join(dir, name)
    if (existsSync(candidate)) return candidate
  }
  return null
}

/**
 * Explicit override → bundled binary for this platform → system install.
 * The override wins so a user (or the offline selfcheck) can force a specific
 * cloudflared; the bundled copy is the no-setup default.
 * Returns { path, source } or throws with something the user can act on.
 */
export function resolveBinary(platform = process.platform, arch = process.arch) {
  const override = process.env.CLOUDFLARED_PATH
  if (typeof override === 'string' && override.trim() && existsSync(override.trim())) {
    const p = override.trim()
    ensureExecutable(p)
    return { path: p, source: 'env' }
  }
  const key = `${platform}-${arch}`
  const entry = PLATFORM_DIR[key]
  if (entry) {
    const bundled = join(PACK_DIR, 'bin', entry.dir, entry.exe)
    if (existsSync(bundled)) {
      ensureExecutable(bundled)
      return { path: bundled, source: 'bundled' }
    }
  }
  const onPath = fromPath(platform === 'win32' ? 'cloudflared.exe' : 'cloudflared')
  if (onPath) {
    ensureExecutable(onPath)
    return { path: onPath, source: 'path' }
  }
  throw new Error(
    `这个平台（${key}）没有随包内置 cloudflared，系统里也没装。` +
      '（本插件的二进制不进 git，干净 clone 里需要先跑 scripts/fetch-cloudflared.mjs 把它抓回来。）' +
      '也可以安装 cloudflared（https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/downloads/），' +
      '或用 CLOUDFLARED_PATH 指定它的路径后重试。',
  )
}

// ── target normalization ──

/** Accepts a bare port or an http(s) URL; everything else is refused. */
export function normalizeTarget(input) {
  const raw = String(input ?? '').trim()
  if (!raw) throw new Error('需要本机端口或地址，例如 3000 或 http://127.0.0.1:8080')
  if (/^\d{1,5}$/.test(raw)) {
    const port = Number(raw)
    if (port < 1 || port > 65535) throw new Error(`端口不合法：${raw}`)
    return { url: `http://127.0.0.1:${port}`, label: `127.0.0.1:${port}` }
  }
  let parsed
  try {
    parsed = new URL(raw)
  } catch {
    throw new Error(`看不懂这个地址：${raw}（给端口如 3000，或完整 http/https 地址）`)
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`只支持 http/https，收到 ${parsed.protocol}`)
  }
  return { url: parsed.toString(), label: parsed.host + (parsed.pathname === '/' ? '' : parsed.pathname) }
}

// ── local service discovery (loopback only, no egress) ──

/** /proc/net/tcp{,6}: `0: 0100007F:1F90 00000000:0000 0A ...` — state 0A is LISTEN. */
export function parseProcNetTcp(text) {
  const ports = new Set()
  for (const line of String(text || '').split('\n').slice(1)) {
    const cols = line.trim().split(/\s+/)
    if (cols.length < 4 || cols[3] !== '0A') continue
    const portHex = String(cols[1] || '').split(':')[1]
    if (!portHex) continue
    const port = parseInt(portHex, 16)
    if (Number.isInteger(port) && port > 0) ports.add(port)
  }
  return [...ports]
}

/**
 * `netstat -ano` (Windows: `TCP 127.0.0.1:5173 0.0.0.0:0 LISTENING 1234`) and
 * `netstat -an` (BSD: `tcp4 0 0 127.0.0.1.5000 *.* LISTEN`) — different column
 * counts and different host/port separators, so read both candidate fields.
 */
export function parseNetstat(text) {
  const ports = new Set()
  for (const line of String(text || '').split('\n')) {
    if (!/LISTENING|\(LISTEN\)|\bLISTEN\b/i.test(line)) continue
    const cols = line.trim().split(/\s+/)
    for (const candidate of [cols[1], cols[3]]) {
      if (!candidate) continue
      const m = candidate.match(/^(?:\[[^\]]*\]|[^\s]+?)[:.](\d{1,5})$/)
      if (!m) continue
      const port = Number(m[1])
      if (Number.isInteger(port) && port > 0 && port <= 65535) {
        ports.add(port)
        break
      }
    }
  }
  return [...ports]
}

/** `lsof -nP -iTCP -sTCP:LISTEN`: `node 42 me 21u IPv6 0x1 0t0 TCP *:5173 (LISTEN)`. */
export function parseLsof(text) {
  const ports = new Set()
  for (const line of String(text || '').split('\n')) {
    if (!/\(LISTEN\)/i.test(line)) continue
    const m = line.match(/[:.](\d{1,5})\s+\(LISTEN\)/i)
    if (!m) continue
    const port = Number(m[1])
    if (Number.isInteger(port) && port > 0) ports.add(port)
  }
  return [...ports]
}

export function listeningPorts() {
  const ports = new Set()
  if (process.platform === 'linux') {
    for (const f of ['/proc/net/tcp', '/proc/net/tcp6']) {
      try {
        if (existsSync(f)) for (const p of parseProcNetTcp(readFileSync(f, 'utf-8'))) ports.add(p)
      } catch {
        // fall through to the netstat path
      }
    }
  }
  if (ports.size === 0) {
    const attempts =
      process.platform === 'darwin'
        ? [
            ['lsof', ['-nP', '-iTCP', '-sTCP:LISTEN']],
            ['netstat', ['-an', '-p', 'tcp']],
          ]
        : [['netstat', ['-ano']]]
    for (const [cmd, args] of attempts) {
      try {
        const out = execFileSync(cmd, args, { encoding: 'utf-8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] })
        const found = cmd === 'lsof' ? parseLsof(out) : parseNetstat(out)
        for (const p of found) ports.add(p)
        if (ports.size > 0) break
      } catch {
        // try the next probe
      }
    }
  }
  return [...ports].sort((a, b) => a - b)
}

/** GET / on loopback and read the <title>. A non-HTTP port still gets listed. */
export function probeHttp(port, timeoutMs = PROBE_TIMEOUT_MS) {
  return new Promise((resolve) => {
    let done = false
    const finish = (value) => {
      if (done) return
      done = true
      resolve(value)
    }
    const req = request(
      {
        host: '127.0.0.1',
        port,
        path: '/',
        method: 'GET',
        timeout: timeoutMs,
        headers: { 'user-agent': 'cf-publish-detect' },
      },
      (res) => {
        let body = ''
        res.setEncoding('utf-8')
        res.on('data', (chunk) => {
          if (body.length < PROBE_MAX_BYTES) body += chunk
        })
        res.on('end', () => {
          const title = (body.match(/<title[^>]*>([\s\S]{0,120}?)<\/title>/i) || [])[1]
          finish({ http: true, status: res.statusCode || 0, title: title ? title.trim().replace(/\s+/g, ' ') : null })
        })
        res.on('error', () => finish({ http: true, status: res.statusCode || 0, title: null }))
      },
    )
    req.on('timeout', () => {
      req.destroy()
      finish({ http: false, status: 0, title: null, reason: 'timeout' })
    })
    req.on('error', (err) => finish({ http: false, status: 0, title: null, reason: err?.code || 'error' }))
    req.end()
  })
}

export function ignoreSet(options = readOptions()) {
  return new Set(
    String(options.ignorePorts || '')
      .split(/[,\s]+/)
      .map((s) => Number(s.trim()))
      .filter((n) => Number.isInteger(n) && n > 0),
  )
}

/**
 * What could we publish right now? Loopback-only probing, no egress, no account.
 * Risky ports (databases, remote management) stay visible but flagged — hiding
 * them silently would just move the footgun somewhere the user cannot see it.
 */
export async function detectServices(options = readOptions()) {
  const ignored = ignoreSet(options)
  const ports = listeningPorts().filter((p) => !ignored.has(p))
  const probed = await Promise.all(
    ports.map(async (port) => {
      const info = await probeHttp(port)
      const speaksHttp = info.http && info.status > 0
      return {
        port,
        url: `http://127.0.0.1:${port}`,
        http: speaksHttp,
        status: info.status,
        title: info.title,
        risky: RISKY_PORTS.has(port),
        suggestedName: info.title || (speaksHttp ? `本地服务（:${port}）` : `端口 ${port}（不是 HTTP，多半发出去也打不开）`),
      }
    }),
  )
  const services = probed.filter((x) => x.http).concat(probed.filter((x) => !x.http))
  return {
    services,
    scannedPorts: ports.length,
    ignoredPorts: [...ignored],
    note: '只探测 127.0.0.1，不外发。带标题的是能打开的网页服务；标⚠️的是数据库/远程管理类端口，别公开发布。',
  }
}

// ── tunnel lifecycle ──

function settleReady() {
  if (!readiness) return
  const pending = readiness
  readiness = null
  clearTimeout(pending.timer)
  pending.resolve(snapshot())
}

function settleFailed(err) {
  if (!readiness) return
  const pending = readiness
  readiness = null
  clearTimeout(pending.timer)
  pending.reject(err)
}

function snapshot(extra = {}) {
  return {
    status: state.status,
    url: state.url,
    ready: state.ready,
    warning: state.warning,
    target: state.target,
    startedAt: state.startedAt,
    readyAt: state.readyAt,
    stoppedAt: state.stoppedAt,
    error: state.error,
    binary: state.binary,
    protocol: state.protocol,
    location: state.location,
    log: state.log.slice(-24),
    platform: `${process.platform}-${process.arch}`,
    lastTarget: rememberedTarget() || readOptions().defaultPort || null,
    options: readOptions(),
    ...extra,
  }
}

function killChild() {
  if (!child) return false
  const proc = child
  try {
    proc.kill('SIGTERM')
  } catch {
    // already gone
  }
  const t = setTimeout(() => {
    if (child === proc) {
      try {
        proc.kill('SIGKILL')
      } catch {
        // nothing left to do
      }
    }
  }, STOP_GRACE_MS)
  if (typeof t.unref === 'function') t.unref()
  return true
}

/**
 * Start one quick tunnel. Resolves once the connector registered (the URL is
 * reachable from that moment). On a slow or filtered network it resolves at
 * 'dialing' with the URL plus a warning instead of pretending to be ready, and
 * only rejects when cloudflared died or never produced a URL at all.
 */
export async function startTunnel(args) {
  if (child) {
    throw new Error(`已经在发布了（${state.url || '正在启动中'}）。要先停止再换一个地址。`)
  }
  const { url, label } = normalizeTarget(args?.target ?? args?.port ?? args?.url)
  const { path: bin, source } = resolveBinary()

  state = freshState()
  state.seq = nextSeq++
  const seq = state.seq
  state.status = 'starting'
  state.target = label
  state.binary = source
  state.startedAt = Date.now()
  pushLog(`[cf-publish] cloudflared (${source}): ${bin}`)
  pushLog(`[cf-publish] tunnel --url ${url}`)

  const proc = spawn(bin, ['tunnel', '--url', url, '--no-autoupdate'], {
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  })
  child = proc

  const onData = (chunk) => {
    // A killed child can flush one last line after the next start: never let it
    // report into a tunnel that is not its own.
    if (state.seq !== seq) return
    for (const line of String(chunk).split(/\r?\n/)) {
      if (!line.trim()) continue
      pushLog(line)
      if (!state.url) {
        const m = line.match(URL_RE)
        if (m) {
          state.url = m[0]
          state.status = 'dialing'
        }
      }
      // Parse the transport details before the readiness check: the registration
      // line carries them on the same line, and readiness resolves a snapshot.
      const proto = line.match(/protocol=(\w+)/)
      if (proto) state.protocol = proto[1]
      const loc = line.match(/location=(\w+)/)
      if (loc) state.location = loc[1]
      if (!state.ready && REGISTERED_RE.test(line)) {
        state.ready = true
        state.readyAt = Date.now()
        state.status = 'running'
        state.warning = null
        settleReady()
      }
    }
  }
  proc.stdout?.on('data', onData)
  proc.stderr?.on('data', onData)

  proc.on('error', (err) => {
    if (state.seq !== seq) return // stale event from a previous tunnel
    if (child === proc) child = null
    state.status = 'failed'
    state.error = err?.message || String(err)
    pushLog(`[cf-publish] spawn error: ${state.error}`)
    settleFailed(new Error(`${state.error}\n${logTail(8)}`))
  })

  proc.on('exit', (code, signal) => {
    if (state.seq !== seq) return // stale event from a previous tunnel
    if (child === proc) child = null
    state.stoppedAt = Date.now()
    if (state.status === 'stopped') {
      // Deliberate stop: the exit is the expected consequence, not a failure.
      pushLog(`[cf-publish] tunnel stopped (code=${code ?? 'null'})`)
      return
    }
    if (!state.ready) {
      state.status = 'failed'
      state.error = state.error || `cloudflared 退出（code=${code ?? 'null'} signal=${signal ?? 'none'}）`
      pushLog(`[cf-publish] exited early: ${state.error}`)
      settleFailed(new Error(`${state.error}\n${logTail(8)}`))
      return
    }
    state.status = 'stopped'
    state.url = null
    state.ready = false
    pushLog(`[cf-publish] tunnel closed (code=${code ?? 'null'})`)
  })

  const result = await waitForReady(readyTimeoutMs())
  rememberTarget(String(args?.target ?? args?.port ?? args?.url ?? ''))
  return result
}

function waitForReady(timeoutMs) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      readiness = null
      if (state.url) {
        // URL in hand, connector never registered: hand it back with a warning
        // that sticks, so a later status()/refresh tells the same story.
        state.warning = '地址已分配，但还没接通到 Cloudflare（网络慢或被拦）。先别发这个链接。'
        resolve(snapshot())
        return
      }
      reject(
        new Error(
          `等 ${Math.round(timeoutMs / 1000)}s 还没拿到公网地址，多半是网络到不了 Cloudflare。\n最新日志：\n${logTail(8)}`,
        ),
      )
    }, timeoutMs)
    if (typeof timer.unref === 'function') timer.unref()
    readiness = { resolve, reject, timer }
    // The child may already have registered or died before we got here.
    if (state.ready) settleReady()
    else if (state.status === 'failed') settleFailed(new Error(`${state.error || 'cloudflared 启动失败'}\n${logTail(8)}`))
  })
}

export function stopTunnel() {
  const had = !!child
  killChild()
  settleFailed(new Error('发布已被停止。'))
  state.status = 'stopped'
  state.url = null
  state.ready = false
  state.stoppedAt = Date.now()
  pushLog(had ? '[cf-publish] stop requested' : '[cf-publish] nothing running')
  return snapshot({ stopped: had })
}

export function status() {
  const uptimeMs = state.status === 'running' && state.startedAt ? Date.now() - state.startedAt : 0
  return snapshot({ uptimeMs })
}

// ── agent tool text ──

async function toolPublish(args) {
  try {
    const s = await startTunnel(args)
    if (!s.ready) {
      return [
        `已分配地址但还没接通：${s.url}`,
        `本机地址：${s.target}`,
        s.warning || '',
        '先别发这个链接，接通后用 publish-status 确认。',
      ]
        .filter(Boolean)
        .join('\n')
    }
    return [
      `已发布：${s.url}`,
      `本机地址：${s.target}`,
      `接入点：${s.location || '未知'}（协议 ${s.protocol || '未知'}）`,
      '',
      '提醒用户：这是临时地址，随机词、重启就变；关掉发布（stop-publish）立即失效；并发太高会返回 429、不支持 SSE。',
      '要固定地址 + 自定义域名，需要先用 Cloudflare 账号建命名隧道。',
    ].join('\n')
  } catch (err) {
    return `发布失败：${err?.message || String(err)}`
  }
}

function toolStop() {
  const s = stopTunnel()
  return s.stopped ? '已停止发布，临时地址已失效。' : '当前没有在发布的隧道。'
}

function toolStatus() {
  const s = status()
  if (s.status === 'running') {
    return `发布中：${s.url}\n本机地址：${s.target}\n已运行：${Math.round(s.uptimeMs / 1000)}s\n注意：临时地址，进程一停即失效。`
  }
  if (s.status === 'dialing') return `已分配地址但还没接通：${s.url}（本机 ${s.target}），稍等再看一次。`
  if (s.status === 'starting') return `正在启动隧道…（发布 ${s.target}）`
  if (s.status === 'failed') return `上次发布失败：${s.error || '未知原因'}\n${(s.log || []).slice(-6).join('\n')}`
  return '当前没有在发布。'
}

async function toolDetect() {
  try {
    const result = await detectServices()
    if (!result.services.length) {
      return '没扫到在监听的本机端口。先把服务在本地跑起来，或检查选项里的「忽略端口」是不是把它排除了。'
    }
    return [
      `扫到 ${result.services.length} 个本机监听端口：`,
      ...result.services.map(
        (s) => `- ${s.suggestedName}（:${s.port}${s.risky ? ' ⚠️ 数据库/远程管理类端口，别公开发布' : ''}）`,
      ),
      '',
      '让用户挑一个，然后用 publish-service（target 传端口号）发布。',
    ].join('\n')
  } catch (err) {
    return `扫描失败：${err?.message || String(err)}`
  }
}

// ── registration ──

export function register(bridge) {
  bridgeRef = bridge
  _dataRoot = _dataRoot || bridge?.dataRoot || null

  bridge.registerService('setDataRoot', (args) => {
    _dataRoot = args?.root || _dataRoot
  })
  bridge.registerService('cfPublishStatus', () => status())
  bridge.registerService('cfPublishStart', (args) => startTunnel(args))
  bridge.registerService('cfPublishStop', () => stopTunnel())
  bridge.registerService('cfPublishDetect', () => detectServices())
  bridge.registerService('cfPublishOptions', () => readOptions())

  bridge.registerTool('publish-service', (args) => toolPublish(args))
  bridge.registerTool('stop-publish', () => toolStop())
  bridge.registerTool('publish-status', () => toolStatus())
  bridge.registerTool('list-local-services', () => toolDetect())

  bridge.onLifecycle?.((event) => {
    if (event?.type === 'before-quit' || event?.type === 'plugin-disabled') dispose()
  })
}

/** Kill the child on disable/uninstall/quit — a leaked cloudflared keeps the URL live. */
export function dispose() {
  settleFailed(new Error('发布已被停止。'))
  killChild()
  child = null
  state.status = state.status === 'running' || state.status === 'dialing' ? 'stopped' : state.status
  bridgeRef = null
}

// Exposed for backend.selfcheck.mjs: the pieces that need no host and no network.
export const __test = { freshState, resolveDataRoot, packDir, packDataDir, snapshot, logTail }
export { PACK_DIR, PACK_SLUG, READY_TIMEOUT_MS, RISKY_PORTS, DEFAULT_IGNORE_PORTS }
