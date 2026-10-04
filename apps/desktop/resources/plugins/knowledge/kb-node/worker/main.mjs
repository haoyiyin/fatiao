#!/usr/bin/env node
// kb-node/worker/main.mjs — KB runtime host process (JSON Lines over stdio).
//
// argv: --pack-dir <dir> --data-root <dir>
// env : FATIAO_KB_EMBED_{MODE,BASE_URL,API_KEY,MODEL,CONCURRENCY,STUB}
//
// Builds the knowledge runtime (createKnowledge — or the stub runtime when
// FATIAO_KB_EMBED_STUB=1), announces {event:'ready'}, then answers one request
// per stdin line. Progress/log callbacks become events. stdin EOF, a `dispose`
// request, a signal, or a fatal boot error all end the process.
//
// Plain node; also runs under Electron-as-node (the parent sets
// ELECTRON_RUN_AS_NODE=1). See docs/analysis/kb-offthread-runtime-plan.md §D2/§L1.

import { EVENTS, LineDecoder, encodeMessage, errorPayload, parseMessage } from './protocol.mjs'
import { createKnowledge } from '../index.mjs'
import { createStubKnowledge } from './stubRuntime.mjs'

function argValue(flag) {
  const i = process.argv.indexOf(flag)
  return i >= 0 ? process.argv[i + 1] : undefined
}

const packDir = argValue('--pack-dir')
const dataRoot = argValue('--data-root')
const useStub = process.env.FATIAO_KB_EMBED_STUB === '1'

/** Explicit env → config (createKnowledge also reads these as fallbacks). */
function configFromEnv() {
  const concurrency = Number(process.env.FATIAO_KB_EMBED_CONCURRENCY)
  return {
    mode: process.env.FATIAO_KB_EMBED_MODE,
    baseUrl: process.env.FATIAO_KB_EMBED_BASE_URL,
    apiKey: process.env.FATIAO_KB_EMBED_API_KEY,
    model: process.env.FATIAO_KB_EMBED_MODEL,
    concurrency: Number.isInteger(concurrency) ? concurrency : undefined,
  }
}

let rt = null
let exiting = false

function send(obj) {
  try {
    process.stdout.write(encodeMessage(obj))
  } catch {
    /* the parent is gone */
  }
}
function sendEvent(event, extra) {
  send({ event, ...(extra || {}) })
}
const onProgress = (e) => sendEvent(EVENTS.PROGRESS, e)
const onLog = (m) => sendEvent(EVENTS.LOG, { message: String(m) })

const handlers = {
  list: () => rt.list(),
  get: (p) => rt.get(p.id),
  create: (p) => rt.create(p.name),
  rename: (p) => rt.rename(p.id, p.name),
  remove: (p) => rt.remove(p.id),
  addFile: (p) => rt.addFile(p.kbId, p.meta),
  updateFile: (p) => rt.updateFile(p.kbId, p.fileId, p.patch),
  removeFile: (p) => rt.removeFile(p.kbId, p.fileId),
  files: (p) => rt.files(p.kbId),
  isIngested: (p) => rt.isIngested(p.kbId),
  nameMap: (p) => rt.nameMap(p.ids),
  needsReimport: () => rt.needsReimport(),
  ingest: (p) => rt.ingest(p),
  cancelFile: (p) => rt.cancelFile(p.kbId, p.fileName),
  cancelKb: (p) => rt.cancelKb(p.kbId),
  getJob: (p) => rt.getJob(p.jobId),
  counts: () => rt.counts(),
  ask: (p) => rt.ask(p),
  ensureReady: () => rt.ensureReady(),
  status: () => rt.status(),
  stats: () => rt.stats(),
  migrate: () => rt.migrate(),
}

async function shutdown(code) {
  if (exiting) return
  exiting = true
  try {
    if (rt) await rt.dispose()
  } catch {
    /* best effort */
  }
  // Exit NATURALLY — never process.exit().
  //
  // process.exit() runs C++ static destructors via __cxa_finalize_ranges BEFORE
  // Node tears the environment down, so onnxruntime-node's static `Ort::Env` is
  // destroyed after the static mutex it depends on → std::terminate → abort() →
  // SIGABRT on macOS quit. (microsoft/onnxruntime#24579, fixed in ORT 1.24.1.)
  // Setting exitCode and closing stdin lets the event loop drain on its own, so
  // the env finalizer registered by the binding runs first and the teardown is
  // clean. Do NOT reintroduce process.exit() here to "avoid a hang": a stuck
  // handle is a bug to log, not to SIGKILL from inside the process — the parent
  // client.mjs already owns the timeout SIGKILL escape hatch.
  process.exitCode = code
  process.stdin.destroy()
}

async function handle(msg) {
  const { id, method, params } = msg
  if (method === 'dispose') {
    send({ id, ok: true, value: true })
    setImmediate(() => void shutdown(0))
    return
  }
  const fn = Object.prototype.hasOwnProperty.call(handlers, method) ? handlers[method] : null
  if (!fn) {
    send({ id, ok: false, error: { message: `unknown method: ${String(method)}`, code: 'E_KB_WORKER_BAD_REQUEST' } })
    return
  }
  try {
    const value = await fn(params && typeof params === 'object' ? params : {})
    send({ id, ok: true, value })
  } catch (err) {
    send({ id, ok: false, error: errorPayload(err) })
  }
}

async function boot() {
  if (!dataRoot) throw new Error('kb worker: --data-root is required')
  rt = useStub
    ? await createStubKnowledge({ dataRoot, onProgress, onLog })
    : await createKnowledge({ packDir, dataRoot, config: configFromEnv(), onProgress, onLog })
  sendEvent(EVENTS.READY, { stub: useStub, pid: process.pid })
}

const decoder = new LineDecoder()
process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk) => {
  for (const line of decoder.push(String(chunk))) {
    let msg
    try {
      msg = parseMessage(line)
    } catch {
      sendEvent(EVENTS.LOG, { message: 'kb worker: dropped a malformed request line' })
      continue
    }
    if (msg && msg.id !== undefined) void handle(msg)
  }
})
process.stdin.on('end', () => void shutdown(0))
process.on('SIGTERM', () => void shutdown(0))
process.on('SIGINT', () => void shutdown(0))

boot().catch((err) => {
  sendEvent(EVENTS.FATAL, { error: errorPayload(err) })
  // Give stdout a tick to flush before the process ends.
  setImmediate(() => void shutdown(1))
})
