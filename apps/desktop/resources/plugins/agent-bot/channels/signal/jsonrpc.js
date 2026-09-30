// jsonrpc.js — line-delimited JSON-RPC over a child process' stdio.
//
// signal-cli's `jsonRpc` command "accepts input on STDIN and responds on STDOUT"
// (man/signal-cli-jsonrpc.5.adoc). That is the whole transport: no socket, no
// listening port, so the channel never opens a network listener.
//
// Frames are one JSON object per line in both directions. Requests are matched
// to responses by `id`; anything without an `id` is a notification (`receive`).
//
// No module-level mutable state except the test spawn seam — the pack is loaded
// twice (backend + pi-extension) and both instances must stay independent.

import { spawn as nodeSpawn } from 'node:child_process'

/** @typedef {{write:(s:string)=>void,end:()=>void,on:(e:string,fn:Function)=>void,kill:(s?:string)=>void,pid?:number,stdout:any,stderr:any}} RpcChild */

const DEFAULT_TIMEOUT_MS = 15_000
const STDERR_KEEP = 40
/**
 * Default stdout frame cap: a hostile/corrupt stream must not grow unbounded.
 * A caller that legitimately expects a large single frame (the base64
 * `getAttachment` response of an inbound file) passes `maxFrameBytes` on that
 * request — the ceiling is raised only while such a request is in flight.
 */
const MAX_LINE_BYTES = 8 * 1024 * 1024

let spawnImpl = nodeSpawn

/** Installs a fake spawn (pass null/undefined to restore the real one). */
export function setSpawnForTest(fn) {
  spawnImpl = typeof fn === 'function' ? fn : nodeSpawn
}

function downError(message, cause) {
  const err = new Error(message)
  err.code = 'E_SIGNAL_DOWN'
  if (cause !== undefined) err.cause = cause
  return err
}

/** Wraps a JSON-RPC error object into a plain Error carrying the wire code. */
export function rpcError(errObj, method) {
  const code = Number(errObj?.code)
  const message = typeof errObj?.message === 'string' && errObj.message ? errObj.message : 'JSON-RPC error'
  const err = new Error(`${method}: ${message}`)
  err.rpcCode = Number.isFinite(code) ? code : 0
  err.rpcData = errObj?.data
  err.op = method
  return err
}

/**
 * Starts a JSON-RPC session on a child process.
 *
 * @param command  executable (the vendored `java`)
 * @param args     argv (see runtime.js `buildDaemonArgs`)
 * @param onNotification  called with `{method, params}` for id-less frames
 * @param onExit   called once with `{code, signal, stderr}` — never called for
 *                 a deliberate kill(), so a restart policy can tell a crash
 *                 from a shutdown
 */
export function startRpc({ command, args, env, cwd, onNotification, onExit, log }) {
  const write = typeof log === 'function' ? log : () => {}

  let child
  try {
    child = spawnImpl(command, args, {
      env: env && typeof env === 'object' ? env : process.env,
      cwd: cwd || undefined,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    })
  } catch (e) {
    // Missing binary / EACCES land here, not in an 'error' event.
    const err = downError(`signal-cli 启动失败: ${e instanceof Error ? e.message : String(e)}`, e)
    queueMicrotask(() => onExit?.(err))
    return deadSession(err)
  }

  const pending = new Map()
  const stderrLines = []
  let seq = 0
  let buf = ''
  let closed = false
  let stopping = false
  let exitInfo = null

  const stderrTail = () => stderrLines.join('\n')

  /** Effective stdout ceiling: the default, raised by in-flight large requests. */
  function lineCap() {
    let cap = MAX_LINE_BYTES
    for (const p of pending.values()) {
      if (Number.isFinite(p.maxFrameBytes) && p.maxFrameBytes > cap) cap = p.maxFrameBytes
    }
    return cap
  }

  function failAll(err) {
    for (const [, p] of pending) {
      clearTimeout(p.timer)
      p.reject(err)
    }
    pending.clear()
  }

  function handleFrame(frame) {
    let msg
    try {
      msg = JSON.parse(frame)
    } catch {
      write(`[signal] ignoring unparsable frame: ${frame.slice(0, 120)}`)
      return
    }
    if (!msg || typeof msg !== 'object') return
    if (msg.id !== undefined && msg.id !== null) {
      const key = String(msg.id)
      const p = pending.get(key)
      if (!p) return
      pending.delete(key)
      clearTimeout(p.timer)
      if (msg.error) {
        p.reject(rpcError(msg.error, p.method))
        return
      }
      p.resolve(msg.result)
      return
    }
    if (typeof msg.method === 'string') {
      try {
        onNotification?.({ method: msg.method, params: msg.params })
      } catch (e) {
        write(`[signal] notification handler failed: ${e instanceof Error ? e.message : String(e)}`)
      }
    }
  }

  function onStdout(chunk) {
    buf += chunk.toString('utf8')
    if (buf.length > lineCap()) {
      write('[signal] stdout frame exceeded the line cap; dropping the buffer')
      buf = ''
      return
    }
    let nl
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).trim()
      buf = buf.slice(nl + 1)
      if (line) handleFrame(line)
    }
  }

  function onStderr(chunk) {
    for (const line of chunk.toString('utf8').split('\n')) {
      const s = line.trimEnd()
      if (!s) continue
      stderrLines.push(s)
      if (stderrLines.length > STDERR_KEEP) stderrLines.shift()
    }
  }

  function terminate(err) {
    if (closed) return
    closed = true
    failAll(err || downError('signal-cli 已退出'))
  }

  child.stdout?.on('data', onStdout)
  child.stderr?.on('data', onStderr)
  child.stdout?.on('error', () => {})
  child.stderr?.on('error', () => {})
  child.on?.('error', (e) => {
    const err = downError(`signal-cli 进程错误: ${e?.message || e}`, e)
    exitInfo = { code: null, signal: null, stderr: stderrTail(), error: err }
    terminate(err)
    if (!stopping) onExit?.(exitInfo)
  })
  child.on?.('exit', (code, signal) => {
    exitInfo = { code, signal, stderr: stderrTail() }
    terminate(downError(`signal-cli 已退出 (code=${code} signal=${signal ?? 'none'})`))
    // A deliberate stop is not a crash: the restart policy must not fire.
    if (!stopping) onExit?.(exitInfo)
  })

  function request(method, params, opts = {}) {
    if (closed) return Promise.reject(downError('signal-cli 未在运行'))
    const timeoutMs = Number(opts.timeoutMs) > 0 ? Number(opts.timeoutMs) : DEFAULT_TIMEOUT_MS
    // Cap for THIS response when it is expected to be large (getAttachment):
    // the default ceiling would drop the frame and the request would wait for
    // its timeout with the bytes already thrown away.
    const maxFrameBytes = Number(opts.maxFrameBytes) > 0 ? Number(opts.maxFrameBytes) : 0
    const id = String(++seq)
    const payload = { jsonrpc: '2.0', id, method }
    if (params !== undefined) payload.params = params
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id)
        const err = downError(`signal-cli 请求超时: ${method} (${timeoutMs}ms)`)
        err.op = method
        reject(err)
      }, timeoutMs)
      // Deliberately NOT unref'd: a request with a deadline is work in flight, and
      // owning the timer is what keeps a plain-node caller alive until it settles.
      pending.set(id, { resolve, reject, timer, method, maxFrameBytes })
      try {
        child.stdin.write(`${JSON.stringify(payload)}\n`)
      } catch (e) {
        clearTimeout(timer)
        pending.delete(id)
        reject(downError(`signal-cli 写入失败: ${e instanceof Error ? e.message : String(e)}`, e))
      }
    })
  }

  /**
   * Stops the child: SIGTERM, then SIGKILL after 3s. On Windows child processes
   * are not killed by signals, so `taskkill /T /F` is used (same approach the
   * knowledge pack uses for its sidecar).
   */
  function kill({ graceMs = 3000 } = {}) {
    stopping = true
    terminate(downError('signal-cli 已停止'))
    const pid = child.pid
    if (!pid) return
    try {
      if (process.platform === 'win32') {
        nodeSpawn('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' })
      } else {
        child.kill('SIGTERM')
      }
    } catch {
      /* already gone */
    }
    const timer = setTimeout(() => {
      try {
        // Only reached when SIGTERM was ignored (JVM shutdown hooks hanging).
        if (process.platform !== 'win32') child.kill('SIGKILL')
      } catch {
        /* already gone */
      }
    }, graceMs)
    timer.unref?.()
  }

  return {
    request,
    kill,
    get pid() {
      return child.pid ?? null
    },
    get alive() {
      return !closed
    },
    stderrTail,
  }
}

/** A session for a child that never started — every request fails the same way. */
function deadSession(err) {
  return {
    request: () => Promise.reject(err),
    kill: () => {},
    pid: null,
    alive: false,
    stderrTail: () => '',
  }
}

export const RPC_LIMITS = { DEFAULT_TIMEOUT_MS, STDERR_KEEP, MAX_LINE_BYTES }
