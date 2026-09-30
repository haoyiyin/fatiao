// cf-publish/backend.js — publish a local service to the public internet through
// a Cloudflare Quick Tunnel (`cloudflared tunnel --url ...`).
//
// Pure pack: plain ESM, node builtins only, no npm deps. Loaded by the host
// (pluginRuntime → pathToFileURL import) as `register(bridge)`.
//
// Three faces, one state machine:
//   - agent tools  (`publish-service` / `stop-publish` / `publish-status`)
//   - UI services  (`cfPublishStatus` / `cfPublishStart` / `cfPublishStop` / `cfPublishOptions`)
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
const PLATFORM_DIR = {
  'darwin-arm64': { dir: 'darwin-arm64', exe: 'cloudflared' },
  'darwin-x64': { dir: 'darwin-x64', exe: 'cloudflared' },
  'win32-x64': { dir: 'win32-x64', exe: 'cloudflared.exe' },
  'linux-x64': { dir: 'linux-x64', exe: 'cloudflared' },
}

// One cloudflared per published address, keyed by the normalized target label: the
// user publishes what they choose, and more than one thing at a time is normal (a web
// page and an API, this machine and the box next to it). Each record owns its child
// process and its own readiness promise, so a stale child can never write into
// another tunnel's row.
const MAX_TUNNELS = 5

let _dataRoot = null
let bridgeRef = null
let lastError = null

/** @type {Map<string, ReturnType<typeof freshTunnel>>} */
const tunnels = new Map()

function freshTunnel(id, target) {
  return {
    id,
    target,
    status: 'starting', // starting | dialing | running | failed
    url: null,
    ready: false,
    warning: null,
    error: null,
    binary: null,
    protocol: null,
    location: null,
    startedAt: Date.now(),
    readyAt: null,
    stoppedAt: null,
    log: [],
    child: null,
    readiness: null,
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

const OPTION_DEFAULTS = { defaultPort: '', autoCopyLink: true }

/**
 * Options the host stores for us (options.json → <pluginDir>/config.json).
 *
 * The scan knobs (`autoDetect` / `ignorePorts`) are gone: the address to publish is
 * typed by the user, so an old config.json still carrying them is simply ignored.
 */
export function readOptions() {
  const dir = packDir()
  const file = dir ? join(dir, 'config.json') : null
  if (!file || !existsSync(file)) return { ...OPTION_DEFAULTS }
  try {
    const raw = JSON.parse(readFileSync(file, 'utf-8'))
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ...OPTION_DEFAULTS }
    return {
      defaultPort: raw.defaultPort === undefined || raw.defaultPort === null ? '' : String(raw.defaultPort),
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

function rememberedTargets() {
  const file = stateFile()
  if (!file || !existsSync(file)) return []
  try {
    const raw = JSON.parse(readFileSync(file, 'utf-8'))
    if (Array.isArray(raw?.lastTargets)) return raw.lastTargets.filter((x) => typeof x === 'string')
    // Older pack versions stored one target; keep it as the only entry.
    return typeof raw?.lastTarget === 'string' ? [raw.lastTarget] : []
  } catch {
    return []
  }
}

function rememberTarget(target) {
  const file = stateFile()
  if (!file || !target) return
  try {
    const next = [target, ...rememberedTargets().filter((x) => x !== target)].slice(0, 8)
    mkdirSync(join(file, '..'), { recursive: true })
    writeFileSync(file, JSON.stringify({ lastTargets: next }, null, 1))
  } catch {
    // Staying silent is right: remembering the last address is a convenience.
  }
}

// ── logging ──

function pushLog(tunnel, line) {
  tunnel.log.push(String(line))
  if (tunnel.log.length > MAX_LOG_LINES) tunnel.log.splice(0, tunnel.log.length - MAX_LOG_LINES)
}

function logTail(tunnel, n = 12) {
  if (!tunnel) return ''
  return tunnel.log.slice(-n).join('\n')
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
  if (!raw) throw new Error('请给要发布的地址，例如 3000、127.0.0.1:3000 或 http://192.168.1.5:8080')
  // A bare port is the common case for "it is running on my machine".
  if (/^\d{1,5}$/.test(raw)) {
    const port = Number(raw)
    if (port < 1 || port > 65535) throw new Error(`端口不合法：${raw}`)
    return { url: `http://127.0.0.1:${port}`, label: `127.0.0.1:${port}` }
  }
  // `host:port` / `192.168.1.5:8080` is what a user types when they mean an address:
  // without a scheme `new URL()` reads the part before the colon as a protocol (and a
  // dotted host is not a legal one), so it used to be refused with "看不懂这个地址".
  // A port, or a dotted name/IP, is required for the scheme-less form: `nope` and a
  // bare `localhost` are typos far more often than they are port-80 services, and a
  // typo here means a 30s tunnel timeout instead of a readable refusal.
  const hostPort = /^([A-Za-z0-9][A-Za-z0-9._-]*|\[[0-9A-Fa-f:]+\])(?::(\d{1,5}))?$/.exec(raw)
  if (hostPort && (hostPort[2] || hostPort[1].includes('.'))) {
    const port = hostPort[2] ? Number(hostPort[2]) : 80
    if (port < 1 || port > 65535) throw new Error(`端口不合法：${raw}`)
    const host = hostPort[1]
    return { url: `http://${host}:${port}`, label: `${host}:${port}` }
  }
  let parsed
  try {
    parsed = new URL(raw)
  } catch {
    throw new Error(`看不懂这个地址：${raw}（给端口如 3000，或 IP:端口 如 192.168.1.5:8080）`)
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`只支持 http/https，收到 ${parsed.protocol}`)
  }
  return { url: parsed.toString(), label: parsed.host + (parsed.pathname === '/' ? '' : parsed.pathname) }
}

// ── tunnel lifecycle (one cloudflared per address) ──

function tunnelSnapshot(t) {
  return {
    id: t.id,
    target: t.target,
    url: t.url,
    status: t.status,
    ready: t.ready,
    warning: t.warning,
    error: t.error,
    binary: t.binary,
    protocol: t.protocol,
    location: t.location,
    startedAt: t.startedAt,
    readyAt: t.readyAt,
    stoppedAt: t.stoppedAt,
    log: t.log.slice(-24),
    uptimeMs: t.status === 'running' && t.startedAt ? Date.now() - t.startedAt : 0,
  }
}

/** Everything the panel and the agent tools read: the live tunnels plus the context. */
function snapshot(extra = {}) {
  const list = [...tunnels.values()].map(tunnelSnapshot)
  return {
    tunnels: list,
    count: list.length,
    maxTunnels: MAX_TUNNELS,
    lastError: lastError ? { ...lastError, log: (lastError.log || []).slice(-8) } : null,
    platform: `${process.platform}-${process.arch}`,
    lastTargets: rememberedTargets(),
    options: readOptions(),
    ...extra,
  }
}

function settleReady(tunnel) {
  const pending = tunnel.readiness
  if (!pending) return
  tunnel.readiness = null
  clearTimeout(pending.timer)
  pending.resolve(tunnelSnapshot(tunnel))
}

function settleFailed(tunnel, err) {
  const pending = tunnel.readiness
  if (!pending) return
  tunnel.readiness = null
  clearTimeout(pending.timer)
  pending.reject(err)
}

function killTunnel(tunnel) {
  const proc = tunnel.child
  if (!proc) return false
  try {
    proc.kill('SIGTERM')
  } catch {
    // already gone
  }
  const t = setTimeout(() => {
    try {
      proc.kill('SIGKILL')
    } catch {
      // nothing left to do
    }
  }, STOP_GRACE_MS)
  if (typeof t.unref === 'function') t.unref()
  return true
}

/** Drop a tunnel from the live map (its process is killed by the caller). */
function forgetTunnel(tunnel, reason) {
  tunnels.delete(tunnel.id)
  if (reason) {
    lastError = { id: tunnel.id, target: tunnel.target, error: reason, log: tunnel.log.slice(-12) }
    pushLog(tunnel, `[cf-publish] ${reason}`)
  }
}

function waitForReady(tunnel, timeoutMs) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      tunnel.readiness = null
      if (tunnel.url) {
        // URL in hand, connector never registered: hand it back with a warning that
        // sticks, so a later status()/refresh tells the same story.
        tunnel.warning = '地址已分配，但还没接通到 Cloudflare（网络慢或被拦）。先别发这个链接。'
        resolve(tunnelSnapshot(tunnel))
        return
      }
      const err = new Error(
        `等 ${Math.round(timeoutMs / 1000)}s 还没拿到公网地址，多半是网络到不了 Cloudflare。\n最新日志：\n${logTail(tunnel, 8)}`,
      )
      forgetTunnel(tunnel, err.message.split('\n')[0])
      reject(err)
    }, timeoutMs)
    if (typeof timer.unref === 'function') timer.unref()
    tunnel.readiness = { resolve, reject, timer }
    // The child may already have registered or died before we got here.
    if (tunnel.ready) settleReady(tunnel)
    else if (tunnel.status === 'failed') settleFailed(tunnel, new Error(`${tunnel.error || 'cloudflared 启动失败'}\n${logTail(tunnel, 8)}`))
  })
}

function spawnTunnel(tunnel, url, bin, source) {
  pushLog(tunnel, `[cf-publish] cloudflared (${source}): ${bin}`)
  pushLog(tunnel, `[cf-publish] tunnel --url ${url}`)
  const proc = spawn(bin, ['tunnel', '--url', url, '--no-autoupdate'], {
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  })
  tunnel.child = proc

  const onData = (chunk) => {
    // Every listener closes over its own tunnel record, so a late line from a
    // replaced process can only ever touch the record it belongs to.
    for (const line of String(chunk).split(/\r?\n/)) {
      if (!line.trim()) continue
      pushLog(tunnel, line)
      if (!tunnel.url) {
        const m = line.match(URL_RE)
        if (m) {
          tunnel.url = m[0]
          tunnel.status = 'dialing'
        }
      }
      const proto = line.match(/protocol=(\w+)/)
      if (proto) tunnel.protocol = proto[1]
      const loc = line.match(/location=(\w+)/)
      if (loc) tunnel.location = loc[1]
      if (!tunnel.ready && REGISTERED_RE.test(line)) {
        tunnel.ready = true
        tunnel.readyAt = Date.now()
        tunnel.status = 'running'
        tunnel.warning = null
        settleReady(tunnel)
      }
    }
  }
  proc.stdout?.on('data', onData)
  proc.stderr?.on('data', onData)

  proc.on('error', (err) => {
    tunnel.status = 'failed'
    tunnel.error = err?.message || String(err)
    pushLog(tunnel, `[cf-publish] spawn error: ${tunnel.error}`)
    forgetTunnel(tunnel, tunnel.error)
    settleFailed(tunnel, new Error(`${tunnel.error}\n${logTail(tunnel, 8)}`))
  })

  proc.on('exit', (code, signal) => {
    if (tunnel.status === 'stopped') {
      // Deliberate stop: the exit is the expected consequence, not a failure.
      pushLog(tunnel, `[cf-publish] tunnel stopped (code=${code ?? 'null'})`)
      return
    }
    tunnel.stoppedAt = Date.now()
    if (!tunnel.ready) {
      tunnel.status = 'failed'
      tunnel.error = tunnel.error || `cloudflared 退出（code=${code ?? 'null'} signal=${signal ?? 'none'}）`
      pushLog(tunnel, `[cf-publish] exited early: ${tunnel.error}`)
      forgetTunnel(tunnel, tunnel.error)
      settleFailed(tunnel, new Error(`${tunnel.error}\n${logTail(tunnel, 8)}`))
      return
    }
    // It was serving and died on its own: drop the row, remember why.
    tunnel.status = 'stopped'
    tunnel.url = null
    tunnel.ready = false
    forgetTunnel(tunnel, '隧道已断开（cloudflared 退出），该地址失效。')
  })
  return proc
}

/**
 * Start one quick tunnel for `target`. Idempotent per address: asking again while it
 * is live returns the same tunnel (`already: true`) instead of a second process.
 * Resolves once the connector registered (the URL is reachable from that moment); on a
 * slow or filtered network it resolves at 'dialing' with the URL plus a warning instead
 * of pretending to be ready, and only rejects when cloudflared died or never produced a
 * URL at all.
 */
export async function startTunnel(args) {
  const { url, label } = normalizeTarget(args?.target ?? args?.port ?? args?.url)
  const id = label
  const existing = tunnels.get(id)
  if (existing && existing.status !== 'failed') {
    return { ...tunnelSnapshot(existing), already: true }
  }
  if (tunnels.size >= MAX_TUNNELS) {
    throw new Error(
      `最多同时发布 ${MAX_TUNNELS} 个地址（现在 ${tunnels.size} 个）。先停掉一个再发新的。`,
    )
  }
  const { path: bin, source } = resolveBinary()
  const tunnel = freshTunnel(id, label)
  tunnel.binary = source
  lastError = null
  tunnels.set(id, tunnel)
  spawnTunnel(tunnel, url, bin, source)
  try {
    const result = await waitForReady(tunnel, readyTimeoutMs())
    rememberTarget(label)
    return { ...result, already: false }
  } catch (err) {
    throw err
  }
}

/**
 * Stop one address, or every address when no target is given.
 * Returns the stopped ids plus the tunnels that keep running.
 */
export function stopTunnel(args) {
  const wanted = args?.target ?? args?.id ?? args?.url
  const stopped = []
  const victims = []
  if (wanted !== undefined && wanted !== null && String(wanted).trim()) {
    let id = String(wanted).trim()
    try {
      id = normalizeTarget(wanted).label
    } catch {
      // Not a valid target: fall through and try it as an id or a url below.
    }
    const hit =
      tunnels.get(id) || [...tunnels.values()].find((t) => t.url === wanted || t.id === wanted)
    if (hit) victims.push(hit)
  } else {
    victims.push(...tunnels.values())
  }
  for (const tunnel of victims) {
    killTunnel(tunnel)
    settleFailed(tunnel, new Error('发布已被停止。'))
    tunnel.status = 'stopped'
    tunnel.url = null
    tunnel.ready = false
    tunnel.stoppedAt = Date.now()
    pushLog(tunnel, '[cf-publish] stop requested')
    stopped.push(tunnel.id)
    tunnels.delete(tunnel.id)
  }
  return { stopped, count: stopped.length, tunnels: snapshot().tunnels }
}

export function status() {
  return snapshot()
}

// ── agent tool text ──

function describeTunnel(s) {
  const uptime = s.uptimeMs ? `，已运行 ${Math.round(s.uptimeMs / 1000)}s` : ''
  const state =
    s.status === 'running' ? '已接通' : s.status === 'dialing' ? '地址已分配，正在接通' : '启动中'
  return `- ${s.url || '（还没拿到地址）'} ← ${s.target}（${state}${uptime}）`
}

async function toolPublish(args) {
  try {
    const s = await startTunnel(args)
    if (s.already) {
      return `这个地址已经在发布了：${s.url}\n来自：${s.target}\n（要换地址先 stop-publish，再发新的。）`
    }
    if (!s.ready) {
      return [
        `已分配地址但还没接通：${s.url}`,
        `来自：${s.target}`,
        s.warning || '',
        '先别发这个链接，接通后用 publish-status 确认。',
      ]
        .filter(Boolean)
        .join('\n')
    }
    return [
      `已发布：${s.url}`,
      `来自：${s.target}`,
      `接入点：${s.location || '未知'}（协议 ${s.protocol || '未知'}）`,
      '',
      '提醒用户：这是临时地址，随机词、重启就变；stop-publish 关掉立即失效；并发太高会返回 429、不支持 SSE。',
      `可以同时发布多个地址（最多 ${MAX_TUNNELS} 个），每个各有自己的临时地址。`,
      '要固定地址 + 自定义域名，需要先用 Cloudflare 账号建命名隧道。',
    ].join('\n')
  } catch (err) {
    return `发布失败：${err?.message || String(err)}`
  }
}

function toolStop(args) {
  const result = stopTunnel(args)
  if (!result.count) {
    const s = status()
    if (!s.count) return '当前没有在发布的隧道。'
    return `没有在发布 ${args?.target || '那个地址'}。正在发布的：\n${s.tunnels.map(describeTunnel).join('\n')}`
  }
  const rest = result.tunnels.length ? `\n还在发布：\n${result.tunnels.map(describeTunnel).join('\n')}` : ''
  return `已停止 ${result.count} 个发布，对应地址立即失效：${result.stopped.join('、')}${rest}`
}

function toolStatus() {
  const s = status()
  const lines = []
  if (!s.count) {
    lines.push('当前没有在发布。')
  } else {
    lines.push(`正在发布 ${s.count} 个地址（最多 ${s.maxTunnels} 个）：`)
    for (const t of s.tunnels) lines.push(describeTunnel(t))
    lines.push('注意：都是临时地址，进程一停即失效。')
  }
  if (s.lastError) {
    lines.push(`上次失败：${s.lastError.target} — ${s.lastError.error}`)
    for (const l of s.lastError.log || []) lines.push(`  ${l}`)
  }
  return lines.join('\n')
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
  bridge.registerService('cfPublishStop', (args) => stopTunnel(args))
  bridge.registerService('cfPublishOptions', () => readOptions())

  bridge.registerTool('publish-service', (args) => toolPublish(args))
  bridge.registerTool('stop-publish', (args) => toolStop(args))
  bridge.registerTool('publish-status', () => toolStatus())

  bridge.onLifecycle?.((event) => {
    if (event?.type === 'before-quit' || event?.type === 'plugin-disabled') dispose()
  })
}

/** Kill every child on disable/uninstall/quit — a leaked cloudflared keeps its URL live. */
export function dispose() {
  for (const tunnel of [...tunnels.values()]) {
    settleFailed(tunnel, new Error('发布已被停止。'))
    tunnel.status = 'stopped'
    killTunnel(tunnel)
  }
  tunnels.clear()
  bridgeRef = null
}

// Exposed for backend.selfcheck.mjs: the pieces that need no host and no network.
export const __test = { freshTunnel, resolveDataRoot, packDir, packDataDir, snapshot, tunnelSnapshot, logTail, rememberedTargets, MAX_TUNNELS }
export { PACK_DIR, PACK_SLUG, READY_TIMEOUT_MS }
