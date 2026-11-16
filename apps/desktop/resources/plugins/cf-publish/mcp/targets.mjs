// cf-publish/mcp/targets.mjs — pure, host-free helpers shared by the pack-private
// MCP server and the thin `backend.js` adapter.
//
// Nothing here touches a process, a socket or the host. Targets are normalized
// from what the user typed (`3000`, `192.168.1.5:8080`, `http://…`); the pack
// never scans local ports and never invents an address. Options come from the
// host-owned `<pluginDir>/config.json`; the remembered address list is pack-owned
// state and never written into that file.

import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync, chmodSync } from 'node:fs'
import { delimiter, join } from 'node:path'
import { fileURLToPath } from 'node:url'

/** `<pack>/` — one level up from `mcp/`. */
export const PACK_DIR = fileURLToPath(new URL('../', import.meta.url))
export const PACK_SLUG = 'cf-publish'

/** One cloudflared per published address; the cap is a product limit, not an accident. */
export const MAX_TUNNELS = 5

/** The URL shows up in 2-6s; connector registration is the real readiness gate. */
export const READY_TIMEOUT_MS = 30000
/** Quick tunnels die on SIGTERM; give cloudflared a moment before escalating. */
export const STOP_GRACE_MS = 4000

/** The three public tool names. tools.json is the single source; these are for wiring. */
export const TOOL_NAMES = ['publish-service', 'stop-publish', 'publish-status']

export const SERVER_NAME = 'cf-publish'
export const SERVER_VERSION = '0.2.0'

const PLATFORM_DIR = {
  'darwin-arm64': { dir: 'darwin-arm64', exe: 'cloudflared' },
  'darwin-x64': { dir: 'darwin-x64', exe: 'cloudflared' },
  'win32-x64': { dir: 'win32-x64', exe: 'cloudflared.exe' },
  'linux-x64': { dir: 'linux-x64', exe: 'cloudflared' },
}

/**
 * Overridable so an offline selfcheck does not have to wait 30s for the timeout path.
 * Read from an explicit env object, never from a global (the server forwards only
 * an allowlisted child environment).
 */
export function readyTimeoutMs(env = process.env) {
  const override = Number(env.FATIAO_CF_READY_TIMEOUT_MS)
  return Number.isFinite(override) && override > 0 ? override : READY_TIMEOUT_MS
}

// ── least-privilege child environment ──
//
// The MCP server (and the cloudflared it spawns) must never inherit the host's
// whole environment: that is where provider API keys, cloud tokens and
// unrelated secrets live. Only these keys are copied across a process boundary.
export const CHILD_ENV_ALLOW = [
  'PATH',
  'HOME',
  'USERPROFILE',
  'TMPDIR',
  'TEMP',
  'TMP',
  'SystemRoot',
  'SYSTEMROOT',
  'ComSpec',
  'PATHEXT',
  'LANG',
  'LC_ALL',
  'TZ',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'NO_PROXY',
  'ALL_PROXY',
  'http_proxy',
  'https_proxy',
  'no_proxy',
  // Pack-specific, explicitly opted in by this pack alone.
  'CLOUDFLARED_PATH',
  'FATIAO_DATA_ROOT',
  'FATIAO_CF_READY_TIMEOUT_MS',
]

/** Copy only the allowlisted keys out of `source` (plus explicit `extra`). */
export function childEnv(source = process.env, extra = {}) {
  const out = {}
  for (const key of CHILD_ENV_ALLOW) {
    const value = source[key]
    if (typeof value === 'string' && value !== '') out[key] = value
  }
  for (const [key, value] of Object.entries(extra)) {
    if (typeof value === 'string' && value !== '') out[key] = value
  }
  return out
}

// ── dirs: host-owned options vs pack-owned state ──

/** `FATIAO_DATA_ROOT` if it is set, else the value the adapter last supplied. */
export function resolveDataRoot(env = process.env, fallback = null) {
  const fromEnv = env.FATIAO_DATA_ROOT
  if (typeof fromEnv === 'string' && fromEnv.trim()) return fromEnv.trim()
  return fallback || null
}

/** `<root>/agent/plugins/<slug>` — where the host reads/writes the options config.json. */
export function packDir(root) {
  return root ? join(root, 'agent', 'plugins', PACK_SLUG) : null
}

/** Pack-owned scratch. Never the host's config.json: the host rewrites that on save. */
export function packDataDir(root) {
  const dir = packDir(root)
  return dir ? join(dir, 'data') : null
}

export const OPTION_DEFAULTS = { defaultPort: '', autoCopyLink: true }

/**
 * Options the host stores for us (options.json → <pluginDir>/config.json).
 *
 * The scan knobs (`autoDetect` / `ignorePorts`) are gone: the address to publish
 * is typed by the user, so an old config.json still carrying them is ignored.
 */
export function readOptions(root) {
  const dir = packDir(root)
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

function stateFile(root) {
  const dir = packDataDir(root)
  return dir ? join(dir, 'state.json') : null
}

export function rememberedTargets(root) {
  const file = stateFile(root)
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

export function rememberTarget(root, target) {
  const file = stateFile(root)
  if (!file || !target) return
  try {
    const next = [target, ...rememberedTargets(root).filter((x) => x !== target)].slice(0, 8)
    mkdirSync(join(file, '..'), { recursive: true })
    writeFileSync(file, JSON.stringify({ lastTargets: next }, null, 1))
  } catch {
    // Staying silent is right: remembering the last address is a convenience.
  }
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

function fromPath(env, name) {
  for (const dir of String(env.PATH || '').split(delimiter).filter(Boolean)) {
    const candidate = join(dir, name)
    if (existsSync(candidate)) return candidate
  }
  return null
}

/** A regular file (symlinks followed). Missing, unreadable and directory all → false. */
function isFile(path) {
  try {
    return statSync(path).isFile()
  } catch {
    return false
  }
}

/**
 * Explicit override → bundled binary for this platform → system install.
 * The override wins so a user (or the offline selfcheck) can force a specific
 * cloudflared; the bundled copy is the no-setup default.
 *
 * "Wins" is meant literally: once `CLOUDFLARED_PATH` is set it names THE binary,
 * so a path that is missing (or not a file) is a refusal, never a hint to go
 * looking for a different cloudflared. Falling through instead would silently
 * ignore explicit configuration (a typo, a stale path, an unmounted volume) and
 * make the same tree run a different binary depending on whether the gitignored
 * `bin/` payload happens to be staged — the difference between a prompt "your
 * cloudflared is not there" and a tunnel attempt with someone else's binary.
 * Returns { path, source } or throws with something the user can act on.
 */
export function resolveBinary(env = process.env, platform = process.platform, arch = process.arch) {
  const key = `${platform}-${arch}`
  const override = env.CLOUDFLARED_PATH
  if (typeof override === 'string' && override.trim()) {
    const p = override.trim()
    if (!isFile(p)) {
      throw new Error(
        `CLOUDFLARED_PATH 指向的不是一个可执行文件：${p}（不存在，或者不是普通文件）。` +
          '要么把它改成真正的 cloudflared，要么删掉这个环境变量，改用随包内置 / PATH 上的 cloudflared 再试。',
      )
    }
    ensureExecutable(p)
    return { path: p, source: 'env' }
  }
  const entry = PLATFORM_DIR[key]
  if (entry) {
    const bundled = join(PACK_DIR, 'bin', entry.dir, entry.exe)
    if (existsSync(bundled)) {
      ensureExecutable(bundled)
      return { path: bundled, source: 'bundled' }
    }
  }
  const onPath = fromPath(env, platform === 'win32' ? 'cloudflared.exe' : 'cloudflared')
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

// ── tool text (what the model reads) ──

export function describeTunnel(s) {
  const uptime = s.uptimeMs ? `，已运行 ${Math.round(s.uptimeMs / 1000)}s` : ''
  const state =
    s.status === 'running' ? '已接通' : s.status === 'dialing' ? '地址已分配，正在接通' : '启动中'
  return `- ${s.url || '（还没拿到地址）'} ← ${s.target}（${state}${uptime}）`
}

export function publishText(s) {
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
}

export function stopText(result, args) {
  if (!result.count) {
    const s = result.snapshot || { tunnels: [], count: 0 }
    if (!s.count) return '当前没有在发布的隧道。'
    return `没有在发布 ${args?.target || '那个地址'}。正在发布的：\n${s.tunnels.map(describeTunnel).join('\n')}`
  }
  const rest = result.tunnels.length ? `\n还在发布：\n${result.tunnels.map(describeTunnel).join('\n')}` : ''
  return `已停止 ${result.count} 个发布，对应地址立即失效：${result.stopped.join('、')}${rest}`
}

export function statusText(s) {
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
