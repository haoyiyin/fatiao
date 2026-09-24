#!/usr/bin/env node
// kbFresh.probe.mjs — new-device offline probe for the knowledge pack.
//
// Temp dataRoot + the repo pack as the only payload → real kbEnsureVenv /
// sidecar / ingest / search. Exit 0 only when:
//   1. venv+sidecar come up with zero non-loopback node network
//   2. /health is 200 and models_ready
//   3. a Chinese doc ingests
//   4. search hits that doc
//
//   node apps/desktop/scripts/kbFresh.probe.mjs
//
// FATIAO_KB_FRESH_KEEP=1 leaves the temp root for inspection.

import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { spawnSync } from 'node:child_process'
import https from 'node:https'
import http from 'node:http'
import { tmpdir } from 'node:os'

const HERE = dirname(fileURLToPath(import.meta.url))
const SOURCE = join(HERE, '..', 'resources', 'plugins', 'knowledge')
const UNIQUE = '发条知识库离线探针独有句-梧桐雨巷'
const KEEP = process.env.FATIAO_KB_FRESH_KEEP === '1'

const netHits = []
function describeTarget(input) {
  if (typeof input === 'string') return input
  if (input instanceof URL) return input.href
  if (input && typeof input === 'object') {
    if (typeof input.href === 'string') return input.href
    const host = input.host || input.hostname
    if (host) return `${input.protocol || 'https:'}//${host}${input.path || input.pathname || ''}`
  }
  return String(input ?? '')
}
function isLoopback(raw) {
  const s = describeTarget(raw)
  return /127\.0\.0\.1|localhost|\[::1\]|^::1$/i.test(s)
}
function noteNet(kind, input) {
  const target = describeTarget(input)
  if (isLoopback(target)) return
  netHits.push(`${kind} ${target}`)
}
const origHttpsGet = https.get
https.get = function patchedHttpsGet(url, ...rest) {
  noteNet('https.get', url)
  return origHttpsGet.call(this, url, ...rest)
}
const origHttpsRequest = https.request
https.request = function patchedHttpsRequest(url, ...rest) {
  noteNet('https.request', url)
  return origHttpsRequest.call(this, url, ...rest)
}
const origHttpRequest = http.request
http.request = function patchedHttpRequest(url, ...rest) {
  noteNet('http.request', url)
  return origHttpRequest.call(this, url, ...rest)
}
const origFetch = globalThis.fetch
globalThis.fetch = function patchedFetch(url, ...rest) {
  noteNet('fetch', url)
  return origFetch.call(this, url, ...rest)
}

const root = mkdtempSync(join(tmpdir(), 'kb-fresh-'))
const pack = join(root, 'agent', 'plugins', 'knowledge')
mkdirSync(dirname(pack), { recursive: true })
try {
  cpSync(SOURCE, pack, { recursive: true, clone: true })
} catch {
  cpSync(SOURCE, pack, { recursive: true })
}
process.env.FATIAO_DATA_ROOT = root
process.env.HF_HUB_OFFLINE = '1'
process.env.TRANSFORMERS_OFFLINE = '1'
process.env.HF_HUB_DISABLE_TELEMETRY = '1'
delete process.env.FATIAO_KB_PYTHON
delete process.env.FATIAO_KB_PYTHON_SRC
delete process.env.FATIAO_KB_MODEL_SRC
delete process.env.FATIAO_KB_EMBED_RUNTIME

const t0 = Date.now()
let exitCode = 1
let dispose = null
const services = new Map()
const ipc = new Map()
const electronStub = {
  app: { on() {} },
  BrowserWindow: { getAllWindows: () => [] },
  dialog: {},
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms))
}
function elapsed() {
  return ((Date.now() - t0) / 1000).toFixed(1) + 's'
}
function fail(msg) {
  console.log(`error: ${msg}`)
  console.log(`network: ${netHits.length ? netHits.join(' | ') : '(none)'}`)
  console.log(`elapsed: ${elapsed()}`)
  console.log('RESULT: failed')
}

try {
  console.log(`pack : ${SOURCE}`)
  console.log(`root : ${root}`)
  console.log('bundled:', JSON.stringify({
    runtime: existsSync(join(pack, 'runtime')) ? readdirSync(join(pack, 'runtime')).filter((n) => n !== 'tesseract') : [],
    wheels: existsSync(join(pack, 'wheels')) ? readdirSync(join(pack, 'wheels')) : [],
    onnx: existsSync(join(pack, 'models', 'embeddinggemma-300m-onnx', 'model_quantized.onnx')),
    gguf: existsSync(join(pack, 'models', 'embeddinggemma-300m')),
  }))
  if (!existsSync(join(pack, 'models', 'embeddinggemma-300m-onnx', 'model_quantized.onnx'))) {
    throw new Error('bundled ONNX model missing')
  }

  const backend = await import(pathToFileURL(join(pack, 'backend.js')).href)
  dispose = await backend.register({
    registerTool: () => {},
    registerIpcChannel: (name, fn) => ipc.set(name, fn),
    registerService: (name, fn) => services.set(name, fn),
    registerRetrieval: () => {},
    require: async (id) => {
      if (id === 'electron') return electronStub
      throw new Error('no host modules: ' + id)
    },
    host: { call: async () => ({}) },
    onLifecycle: () => {},
  })
  const callIpc = (name, params) => {
    const fn = ipc.get(name)
    if (!fn) throw new Error('missing ipc ' + name)
    return fn({}, params)
  }

  services.get('initStore')({ dataRoot: root })
  await services.get('initSidecarManager')({ dataRoot: root })
  const ready = await services.get('ensureReady')()
  if (!ready || !ready.ok) throw new Error('ensureReady failed: ' + (ready?.message || JSON.stringify(ready)))
  if (netHits.length) throw new Error('network during venv/sidecar: ' + netHits.join(' | '))

  const status = await callIpc('knowledge:status')
  if (!status?.ok || status.value?.state !== 'ready') {
    throw new Error('status not ready: ' + JSON.stringify(status))
  }
  if (status.value?.error) throw new Error('stale pythonError on ready: ' + status.value.error)

  let health = null
  for (let i = 0; i < 240; i++) {
    const h = await services.get('sidecarFetch')({ path: '/health' })
    if (h?.ok && h.data?.ok && h.data.models_ready) { health = h.data; break }
    if (h?.ok && h.status && h.status !== 200 && i === 0) throw new Error('health not 200: ' + JSON.stringify(h))
    await sleep(500)
  }
  if (!health) throw new Error('models_ready never became true')
  console.log('health: 200 models_ready=true')

  // Audio deps (faster-whisper / ctranslate2 / av) must install from the bundled
  // wheel set too: the first audio ingest used to run a PyPI `pip install`, so
  // an offline machine could not transcribe anything (macOS fresh-install audit,
  // 2026-09-24). Mirrors kbEnsureAudioDeps' bundled-first command.
  const venvPython = join(
    root,
    'knowledge',
    'runtime',
    'venv',
    process.platform === 'win32' ? 'Scripts' : 'bin',
    process.platform === 'win32' ? 'python.exe' : 'python',
  )
  const runtimeWheels = join(root, 'knowledge', 'runtime', 'wheels')
  if (!existsSync(venvPython)) throw new Error('venv python missing after bootstrap')
  if (!existsSync(runtimeWheels)) throw new Error('bundled wheel dir missing after bootstrap')
  const audio = spawnSync(
    venvPython,
    ['-m', 'pip', 'install', '--disable-pip-version-check', '--no-input', '--no-index', '--find-links', runtimeWheels, '-r', join(pack, 'kb-service', 'requirements-audio.txt')],
    { encoding: 'utf8' },
  )
  if (audio.status !== 0) {
    throw new Error(
      'offline audio deps install failed: ' + String(audio.stdout || '').slice(-300) + String(audio.stderr || '').slice(-300),
    )
  }
  const audioImport = spawnSync(venvPython, ['-c', 'import faster_whisper'], { encoding: 'utf8' })
  if (audioImport.status !== 0) {
    throw new Error('faster_whisper import failed offline: ' + String(audioImport.stderr || '').slice(-300))
  }
  console.log('audio deps: faster-whisper imports offline from bundled wheels')

  const created = await callIpc('knowledge:create', { name: 'probe' })
  if (!created?.ok) throw new Error('create failed: ' + JSON.stringify(created))
  const kbId = created.value.id
  const doc = join(root, 'probe.md')
  writeFileSync(doc, `# 探针\n\n${UNIQUE}\n知识库必须离线命中这一句。\n`)
  const picked = await callIpc('knowledge:pickFiles', { kbId, __testPaths: [doc] })
  const pickId = picked?.value?.files?.[0]?.pickId
  if (!pickId) throw new Error('pickFiles failed: ' + JSON.stringify(picked))
  const committed = await callIpc('knowledge:commitFiles', { kbId, addPickIds: [pickId] })
  if (!committed?.ok) throw new Error('commitFiles failed: ' + JSON.stringify(committed))

  let file = null
  for (let i = 0; i < 240; i++) {
    const list = await callIpc('knowledge:list')
    file = list?.value?.[0]?.files?.[0] || null
    if (file?.status === 'done') break
    if (file?.status === 'error') throw new Error('ingest error: ' + (file.error || file.errorCode))
    await sleep(500)
  }
  if (file?.status !== 'done') throw new Error('ingest did not finish: ' + JSON.stringify(file))

  const search = await services.get('sidecarFetch')({
    path: '/search',
    body: { kb_ids: [kbId], query: UNIQUE, limit: 3 },
  })
  const chunks = search?.data?.chunks || []
  const hit = chunks.some((c) => String(c.chunk || '').includes(UNIQUE))
  if (!search?.ok || search.data?.ok === false || !hit) {
    throw new Error('search miss: ' + JSON.stringify(search))
  }

  if (netHits.length) throw new Error('network after ingest: ' + netHits.join(' | '))
  console.log(`ingest: done chunks=${file.chunks ?? '?'}`)
  console.log(`search: hit ${chunks.length} chunk(s)`)
  console.log(`network: 0 non-loopback`)
  console.log(`elapsed: ${elapsed()}`)
  console.log('RESULT: ready — offline venv, health, ingest, search')
  exitCode = 0
} catch (error) {
  fail(error?.stack || error)
} finally {
  try { await dispose?.() } catch { /* probe cleanup */ }
  try { services.get('stopSidecar')?.() } catch { /* probe cleanup */ }
  // sidecar may hold files briefly on win32
  await sleep(400)
  if (!KEEP) {
    try { rmSync(root, { recursive: true, force: true }) } catch { /* probe cleanup */ }
  } else {
    console.log('kept: ' + root)
  }
}

process.exit(exitCode)
