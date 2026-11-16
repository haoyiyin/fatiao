// cf-publish/mcp/engine.mjs — the Quick Tunnel state machine.
//
// This module owns the actual cloudflared children and the tunnel records. It
// lives inside the pack-private MCP server process (`server.mjs`), never in the
// adapter: the host's `backend.js` cannot spawn a tunnel by itself, it can only
// `tools/call` this server.
//
// One cloudflared per published address, keyed by the normalized target label:
// the user publishes what they choose and more than one thing at a time is
// normal (a web page and an API, this machine and the box next to it). Each
// record owns its child process, and `stop` / `dispose` / the server's shutdown
// hooks are the only owners that can reap it, so a leaked cloudflared that keeps
// a URL live is a bug with exactly one place to fix.
//
// "running" means the connector actually registered with Cloudflare's edge. The
// random URL appears a few seconds earlier, and a request in that window hangs
// instead of failing — so a URL is reported as `dialing` (+ warning) until
// registration. That gap is the difference between "here is your link" and
// "your link works".

import { spawn } from 'node:child_process'
import { statSync } from 'node:fs'

import {
  MAX_TUNNELS,
  STOP_GRACE_MS,
  normalizeTarget,
  readyTimeoutMs,
  rememberTarget,
  rememberedTargets,
  readOptions,
  resolveBinary,
  resolveDataRoot,
} from './targets.mjs'

const MAX_LOG_LINES = 80
const URL_RE = /https:\/\/[a-z0-9][a-z0-9-]*\.trycloudflare\.com/
const REGISTERED_RE = /Registered tunnel connection/

/**
 * @param {{ env?: Record<string, string>, dataRoot?: string|null, cwd?: string|null }} [opts]
 *   `env` is the already-allowlisted server environment (see targets.mjs
 *   childEnv). `cwd` is the calling session's working directory: it is reported
 *   in status() and inherited by cloudflared when it still exists (see
 *   spawnCwd). cloudflared resolves nothing relative to it — one URL argument,
 *   stdout pipes — so a caller cwd is context, never a precondition.
 */
export function createEngine(opts = {}) {
  const env = opts.env || process.env
  /** @type {Map<string, ReturnType<typeof freshTunnel>>} */
  const tunnels = new Map()
  let lastError = null
  let dataRoot = opts.dataRoot || null
  let cwd = opts.cwd || null
  let lastCaller = null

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

  function root() {
    return resolveDataRoot(env, dataRoot)
  }

  function setDataRoot(next) {
    if (typeof next === 'string' && next.trim()) dataRoot = next.trim()
    return root()
  }

  function setCwd(next) {
    if (typeof next === 'string' && next.trim()) cwd = next.trim()
    return cwd
  }

  /**
   * Identity of the host-side caller (sessionId/runId/seat/cwd), validated by the
   * server before it reaches here. It changes nothing about what may be published
   * — the host's approval gate already decided that — it only makes "which
   * conversation asked for this tunnel" answerable from status().
   */
  function setCaller(caller) {
    lastCaller = caller || null
    if (lastCaller?.cwd) cwd = lastCaller.cwd
    return lastCaller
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

  // ── snapshots ──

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
      caller: t.caller || null,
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
      cwd,
      caller: lastCaller,
      lastTargets: rememberedTargets(root()),
      options: readOptions(root()),
      ...extra,
    }
  }

  // ── readiness plumbing ──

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
      else if (tunnel.status === 'failed')
        settleFailed(
          tunnel,
          new Error(`${tunnel.error || 'cloudflared 启动失败'}\n${logTail(tunnel, 8)}`),
        )
    })
  }

  /**
   * cloudflared's own working directory.
   *
   * The session cwd is honoured when it is a real directory, so "where was this
   * published from" is also where the process runs. It is deliberately optional:
   * a session can sit in a temp/renamed/deleted project dir, and `spawn({cwd})`
   * into a missing directory fails with ENOENT. Inheriting the server's cwd is
   * always correct here (the tunnel is a URL, not a path), so a stale caller cwd
   * must degrade to "inherit", never turn a good publish into an error.
   */
  function spawnCwd() {
    if (!cwd || !cwd.trim()) return undefined
    try {
      return statSync(cwd).isDirectory() ? cwd : undefined
    } catch {
      return undefined
    }
  }

  function spawnTunnel(tunnel, url, bin, source, { signal } = {}) {
    const workdir = spawnCwd()
    if (workdir !== (cwd || undefined)) pushLog(tunnel, '[cf-publish] caller cwd is gone; inheriting the server cwd')
    pushLog(tunnel, `[cf-publish] cloudflared (${source}): ${bin}`)
    pushLog(tunnel, `[cf-publish] tunnel --url ${url}`)
    const proc = spawn(bin, ['tunnel', '--url', url, '--no-autoupdate'], {
      // Least privilege: only the allowlisted env crosses into cloudflared, and
      // stdin is closed so nothing can be injected through it.
      env,
      cwd: workdir,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    })
    tunnel.child = proc

    // A cancelled tools/call must not leave its cloudflared running: the MCP
    // server's `notifications/cancelled` path aborts this signal.
    if (signal) {
      if (signal.aborted) killTunnel(tunnel)
      else signal.addEventListener('abort', () => killTunnel(tunnel), { once: true })
    }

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

    proc.on('exit', (code, signalCode) => {
      if (tunnel.status === 'stopped') {
        // Deliberate stop: the exit is the expected consequence, not a failure.
        pushLog(tunnel, `[cf-publish] tunnel stopped (code=${code ?? 'null'})`)
        return
      }
      tunnel.stoppedAt = Date.now()
      if (!tunnel.ready) {
        tunnel.status = 'failed'
        tunnel.error = tunnel.error || `cloudflared 退出（code=${code ?? 'null'} signal=${signalCode ?? 'none'}）`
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
  async function startTunnel(args = {}, { signal, caller } = {}) {
    // The target must be what the user said. There is no default, no scan, no guess:
    // a missing target is a refusal, not a licence to publish something else.
    const { url, label } = normalizeTarget(args?.target ?? args?.port ?? args?.url)
    const id = label
    const existing = tunnels.get(id)
    if (existing && existing.status !== 'failed') {
      return { ...tunnelSnapshot(existing), already: true }
    }
    if (tunnels.size >= MAX_TUNNELS) {
      throw new Error(`最多同时发布 ${MAX_TUNNELS} 个地址（现在 ${tunnels.size} 个）。先停掉一个再发新的。`)
    }
    const { path: bin, source } = resolveBinary(env)
    const tunnel = freshTunnel(id, label)
    tunnel.binary = source
    if (caller) tunnel.caller = caller
    lastError = null
    tunnels.set(id, tunnel)
    spawnTunnel(tunnel, url, bin, source, { signal })
    const result = await waitForReady(tunnel, readyTimeoutMs(env))
    rememberTarget(root(), label)
    return { ...result, already: false }
  }

  /**
   * Stop one address, or every address when no target is given.
   * Returns the stopped ids plus the tunnels that keep running.
   */
  function stopTunnel(args = {}) {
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
      const hit = tunnels.get(id) || [...tunnels.values()].find((t) => t.url === wanted || t.id === wanted)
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

  function status() {
    return snapshot()
  }

  /** Kill every child on server shutdown — a leaked cloudflared keeps its URL live. */
  function dispose() {
    for (const tunnel of [...tunnels.values()]) {
      settleFailed(tunnel, new Error('发布已被停止。'))
      tunnel.status = 'stopped'
      killTunnel(tunnel)
    }
    tunnels.clear()
  }

  return {
    startTunnel,
    stopTunnel,
    status,
    dispose,
    setDataRoot,
    setCwd,
    setCaller,
    // exposed for the selfchecks
    _tunnels: tunnels,
    get liveCount() {
      return tunnels.size
    },
  }
}
