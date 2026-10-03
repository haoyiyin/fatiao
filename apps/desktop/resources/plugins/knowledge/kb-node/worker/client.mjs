// kb-node/worker/client.mjs — parent-side handle for the KB runtime child.
//
// `openRemoteKnowledge({ packDir, dataRoot, config, onProgress, onLog })` returns
// an object shaped like `createKnowledge()` — every method returns a Promise — but
// the runtime itself lives in a child process (JSON Lines over stdin/stdout). That
// is what keeps a heavy ingest (ONNX Run, parseFile, splitText) off the parent's
// event loop: Electron's main thread stays responsive.
//
// Child launch: process.execPath + ELECTRON_RUN_AS_NODE=1, so the same code works
// under Electron (packaged) and plain node (selfchecks). If the process cannot be
// spawned at all we fall back to an in-process runtime and log once, so probes and
// exotic environments never hard-fail.
//
// See docs/analysis/kb-offthread-runtime-plan.md §D2/§D4/§L1.

import { spawn } from 'node:child_process'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  EVENTS,
  LineDecoder,
  WORKER_EXIT,
  encodeMessage,
  makeRpcError,
  parseMessage,
  stripEvent,
} from './protocol.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
/** The child entry, resolved from this module — never from process.cwd(). */
const MAIN = join(HERE, 'main.mjs')

/** One child per (pack, dataRoot); the backend factory already keys by dataRoot. */
const _clients = new Map()

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/** Env for the child: caller config + ELECTRON_RUN_AS_NODE (plain node ignores it). */
function buildEnv(config) {
  const env = { ...process.env, ELECTRON_RUN_AS_NODE: '1' }
  const c = config && typeof config === 'object' ? config : {}
  if (c.mode) env.FATIAO_KB_EMBED_MODE = String(c.mode)
  if (c.baseUrl) env.FATIAO_KB_EMBED_BASE_URL = String(c.baseUrl)
  if (c.apiKey) env.FATIAO_KB_EMBED_API_KEY = String(c.apiKey)
  if (c.model) env.FATIAO_KB_EMBED_MODEL = String(c.model)
  if (Number.isInteger(c.concurrency)) env.FATIAO_KB_EMBED_CONCURRENCY = String(c.concurrency)
  else delete env.FATIAO_KB_EMBED_CONCURRENCY
  return env
}

class RemoteKnowledge {
  constructor({ packDir, dataRoot, config, onProgress, onLog, key }) {
    this.packDir = packDir
    this.dataRoot = dataRoot
    this.config = config || {}
    this.onProgress = onProgress
    this.onLog = onLog
    this.key = key
    this.disposed = false
    this._child = null
    this._decoder = null
    this._pending = new Map()
    this._nextId = 1
    this._readyResolved = false
    this._readyError = null
    this._readyPromise = null
    this._resolveReady = null
    this._rejectReady = null
    this._stderr = ''
    this._autoRestartUsed = false
    this._spawnError = null
    this._local = null
    this._spawn()
  }

  // ── child lifecycle ───────────────────────────────────────────────────────
  _spawn() {
    this._readyResolved = false
    this._readyError = null
    this._spawnError = null
    this._stderr = ''
    this._decoder = new LineDecoder()
    this._readyPromise = new Promise((resolve, reject) => {
      this._resolveReady = resolve
      this._rejectReady = reject
    })
    // Nobody may be awaiting ready yet; keep an early rejection from crashing.
    this._readyPromise.catch(() => {})

    let child
    try {
      child = spawn(process.execPath, [MAIN, '--pack-dir', this.packDir, '--data-root', this.dataRoot], {
        env: buildEnv(this.config),
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      })
    } catch (err) {
      this._spawnError = err
      this._rejectReady?.(makeRpcError({ message: `无法启动知识库子进程：${err.message}`, code: WORKER_EXIT }))
      return
    }
    this._child = child

    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk) => {
      for (const line of this._decoder.push(String(chunk))) this._onLine(line)
    })
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (chunk) => {
      // Keep the tail so an exit error can quote the child's own diagnostics.
      this._stderr = (this._stderr + String(chunk)).slice(-8192)
    })
    child.on('error', (err) => {
      this._spawnError = err
      if (!this._readyResolved) {
        this._rejectReady?.(makeRpcError({ message: `无法启动知识库子进程：${err.message}`, code: WORKER_EXIT }))
      }
    })
    child.on('exit', (code, signal) => this._onExit(child, code, signal))
  }

  _onExit(child, code, signal) {
    if (this._child !== child) return
    this._child = null
    const tail = this._stderr.trim()
    const detail = `知识库子进程已退出 (code=${code}${signal ? `, signal=${signal}` : ''})`
    const err = makeRpcError({ message: tail ? `${detail}；${tail}` : detail, code: WORKER_EXIT })
    if (!this._readyResolved) this._rejectReady?.(err)
    this._failPending(err)
  }

  _failPending(err) {
    for (const pending of this._pending.values()) pending.reject(err)
    this._pending.clear()
  }

  _onLine(line) {
    let msg
    try {
      msg = parseMessage(line)
    } catch {
      this.onLog?.('kb worker: child sent a malformed JSON line')
      return
    }
    if (msg.id !== undefined) {
      const pending = this._pending.get(msg.id)
      if (!pending) return
      this._pending.delete(msg.id)
      if (msg.ok) pending.resolve(msg.value)
      else pending.reject(makeRpcError(msg.error))
      return
    }
    switch (msg.event) {
      case EVENTS.READY:
        this._readyResolved = true
        this._autoRestartUsed = false
        this._resolveReady?.()
        break
      case EVENTS.PROGRESS:
        try {
          this.onProgress?.(stripEvent(msg))
        } catch {
          /* a progress listener must never break the RPC channel */
        }
        break
      case EVENTS.LOG:
        this.onLog?.(msg.message)
        break
      case EVENTS.FATAL:
        this._readyError = makeRpcError(msg.error)
        if (!this._readyResolved) this._rejectReady?.(this._readyError)
        this._failPending(this._readyError)
        break
      default:
        break
    }
  }

  /** Resolve once the child announced `ready` (or after an in-process fallback). */
  async ready() {
    if (this._local) return this
    try {
      await this._readyPromise
    } catch (err) {
      if (this._spawnError && !this._readyError) {
        await this._useLocalFallback(err)
        return this
      }
      throw err
    }
    return this
  }

  async _useLocalFallback(err) {
    if (this._local) return
    this.onLog?.(`kb worker spawn failed, using in-process runtime: ${err && err.message ? err.message : err}`)
    const useStub = process.env.FATIAO_KB_EMBED_STUB === '1'
    this._local = useStub
      ? await (await import('./stubRuntime.mjs')).createStubKnowledge({
          dataRoot: this.dataRoot,
          onProgress: this.onProgress,
          onLog: this.onLog,
        })
      : await (await import('../index.mjs')).createKnowledge({
          packDir: this.packDir,
          dataRoot: this.dataRoot,
          config: this.config,
          onProgress: this.onProgress,
          onLog: this.onLog,
        })
  }

  async _ensureReady() {
    if (this._child && this._readyResolved) return
    if (!this._child) {
      if (this._autoRestartUsed) {
        throw makeRpcError({ message: '知识库子进程已退出，且重启次数已达上限', code: WORKER_EXIT })
      }
      this._autoRestartUsed = true
      this._spawn()
    }
    await this._readyPromise
  }

  _request(method, params) {
    return new Promise((resolve, reject) => {
      const child = this._child
      if (!child) {
        reject(makeRpcError({ message: '知识库子进程未运行', code: WORKER_EXIT }))
        return
      }
      const id = this._nextId++
      this._pending.set(id, { resolve, reject })
      try {
        child.stdin.write(encodeMessage({ id, method, params }))
      } catch (err) {
        this._pending.delete(id)
        reject(makeRpcError({ message: err.message, code: WORKER_EXIT }))
      }
    })
  }

  _invoke(method, args, params) {
    if (this._local) return Promise.resolve(this._local[method](...args))
    if (this.disposed) {
      return Promise.reject(makeRpcError({ message: '知识库服务已关闭', code: WORKER_EXIT }))
    }
    return this._ensureReady().then(() => this._request(method, params))
  }

  // ── public surface (mirrors createKnowledge) ──────────────────────────────
  list() { return this._invoke('list', [], undefined) }
  get(id) { return this._invoke('get', [id], { id }) }
  create(name) { return this._invoke('create', [name], { name }) }
  rename(id, name) { return this._invoke('rename', [id, name], { id, name }) }
  remove(id) { return this._invoke('remove', [id], { id }) }
  addFile(kbId, meta) { return this._invoke('addFile', [kbId, meta], { kbId, meta }) }
  updateFile(kbId, fileId, patch) { return this._invoke('updateFile', [kbId, fileId, patch], { kbId, fileId, patch }) }
  removeFile(kbId, fileId) { return this._invoke('removeFile', [kbId, fileId], { kbId, fileId }) }
  files(kbId) { return this._invoke('files', [kbId], { kbId }) }
  isIngested(kbId) { return this._invoke('isIngested', [kbId], { kbId }) }
  nameMap(ids) { return this._invoke('nameMap', [ids], { ids }) }
  needsReimport() { return this._invoke('needsReimport', [], undefined) }
  ingest(args) { return this._invoke('ingest', [args], args) }
  cancelFile(kbId, fileName) { return this._invoke('cancelFile', [kbId, fileName], { kbId, fileName }) }
  cancelKb(kbId) { return this._invoke('cancelKb', [kbId], { kbId }) }
  getJob(jobId) { return this._invoke('getJob', [jobId], { jobId }) }
  counts() { return this._invoke('counts', [], undefined) }
  ask(args) { return this._invoke('ask', [args], args) }
  ensureReady() { return this._invoke('ensureReady', [], undefined) }
  status() { return this._invoke('status', [], undefined) }
  stats() { return this._invoke('stats', [], undefined) }
  migrate() { return this._invoke('migrate', [], undefined) }

  // ── test seams (worker.selfcheck) ─────────────────────────────────────────
  get __pid() { return this._child ? this._child.pid ?? null : null }
  get __pendingCount() { return this._pending.size }
  get __remote() { return !this._local }
  __kill() {
    const child = this._child
    if (child) {
      try { child.kill('SIGKILL') } catch { /* already gone */ }
    }
  }

  async dispose() {
    if (this.disposed) return
    this.disposed = true
    _clients.delete(this.key)
    const child = this._child
    this._child = null
    const err = makeRpcError({ message: '知识库服务已关闭', code: WORKER_EXIT })
    if (!this._readyResolved) this._rejectReady?.(err)
    this._failPending(err)
    if (this._local) {
      try { await this._local.dispose() } catch { /* best effort */ }
      this._local = null
      return
    }
    if (child) {
      try { child.stdin.write(encodeMessage({ id: 0, method: 'dispose' })) } catch { /* pipe may be gone */ }
      const exited = new Promise((resolve) => child.once('exit', resolve))
      await Promise.race([exited, delay(500)])
      try {
        // Grace period over: SIGKILL so a child stuck in a synchronous parse still
        // dies and cannot outlive the parent's shutdown.
        if (child.exitCode === null) child.kill('SIGKILL')
      } catch { /* best effort */ }
    }
  }
}

/**
 * Open (or reuse) the KB runtime child for a data root.
 * @param {{ packDir:string, dataRoot:string, config?:object, onProgress?:(e:object)=>void, onLog?:(m:string)=>void }} opts
 * @returns {Promise<RemoteKnowledge>}
 */
export async function openRemoteKnowledge(opts) {
  const key = `${opts.packDir}\u0000${opts.dataRoot}`
  const existing = _clients.get(key)
  if (existing && !existing.disposed) return existing
  const client = new RemoteKnowledge({ ...opts, key })
  _clients.set(key, client)
  try {
    await client.ready()
    return client
  } catch (err) {
    _clients.delete(key)
    try { await client.dispose() } catch { /* best effort */ }
    throw err
  }
}

/** Test seam: number of live child handles (worker.selfcheck). */
export function openClientCount() {
  return _clients.size
}
