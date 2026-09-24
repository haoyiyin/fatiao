#!/usr/bin/env node
// voiceInputOffline.probe.mjs — proves the voice-input pack's bundled
// transformers.js + onnxruntime-web actually run WITHOUT any network fetch.
//
//   node apps/desktop/scripts/voiceInputOffline.probe.mjs
//
// Why: the macOS fresh-install audit (2026-09-24) found ui/client.js importing
// `@huggingface/transformers` from jsdelivr, so "offline speech-to-text" was
// false even though the whisper weights ship in the pack. The pack now vendors
// dist/transformers.min.js + the ort wasm pair and loads them from asset bytes
// through blob URLs. This probe drives REAL Chrome headless over CDP against a
// localhost-only server and asserts:
//   1. the bundle imports from a blob: URL,
//   2. ORT receives blob URLs for { mjs, wasm } (`env.backends.onnx.wasm.wasmPaths`)
//      and compiles the wasm (a real InferenceSession is created from the pack's
//      whisper encoder),
//   3. not a single request leaves 127.0.0.1.
// Exit 0 = offline path works, 1 = failed, 3 = skipped (no Chrome / no payload).
//
// Regenerating vendor/transformers (pinned in scripts/pluginPacks.selfcheck.mjs):
//   curl -sLO https://cdn.jsdelivr.net/npm/@huggingface/transformers@3.8.1/dist/transformers.min.js
//   curl -sLO https://cdn.jsdelivr.net/npm/@huggingface/transformers@3.8.1/dist/ort-wasm-simd-threaded.jsep.mjs
//   curl -sLO https://cdn.jsdelivr.net/npm/@huggingface/transformers@3.8.1/dist/ort-wasm-simd-threaded.jsep.wasm
// (bump the three sha256 pins in pluginPacks.selfcheck.mjs + verify-bundled-payloads
//  when the transformers version changes).

import { createServer } from 'node:http'
import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { tmpdir } from 'node:os'

const HERE = dirname(fileURLToPath(import.meta.url))
const PACK = join(HERE, '..', 'resources', 'plugins', 'voice-input')
const VENDOR = join(PACK, 'vendor', 'transformers')
const MODEL = join(PACK, 'models', 'base', 'onnx', 'encoder_model_quantized.onnx')

const CHROME_CANDIDATES =
  process.platform === 'darwin'
    ? ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome']
    : ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser', 'chrome']

function chromePath() {
  for (const p of CHROME_CANDIDATES) {
    if (p.startsWith('/') ? existsSync(p) : true) {
      if (!p.startsWith('/')) return p // PATH lookup happens at spawn time
      return p
    }
  }
  return null
}

function skip(msg) {
  console.log(`SKIP voiceInputOffline.probe: ${msg}`)
  process.exit(3)
}

const chrome = chromePath()
if (!chrome) skip('no Chrome/Chromium found')
for (const f of ['transformers.min.js', 'ort-wasm-simd-threaded.jsep.mjs', 'ort-wasm-simd-threaded.jsep.wasm']) {
  if (!existsSync(join(VENDOR, f))) skip(`vendor asset missing: vendor/transformers/${f}`)
}
if (!existsSync(MODEL)) skip('pack model missing (models/base/onnx/encoder_model_quantized.onnx)')

const files = {
  '/assets/transformers.min.js': join(VENDOR, 'transformers.min.js'),
  '/assets/ort-wasm-simd-threaded.jsep.mjs': join(VENDOR, 'ort-wasm-simd-threaded.jsep.mjs'),
  '/assets/ort-wasm-simd-threaded.jsep.wasm': join(VENDOR, 'ort-wasm-simd-threaded.jsep.wasm'),
}
const MODEL_DIR = join(PACK, 'models', 'base')

const requests = []
const server = createServer((req, res) => {
  requests.push({ url: req.url, remote: req.socket.remoteAddress })
  const rel = (req.url || '').split('?')[0]
  if (rel === '/') {
    res.writeHead(200, { 'content-type': 'text/html' })
    res.end('<!doctype html><meta charset="utf-8"><title>voice-input offline probe</title>')
    return
  }
  if (rel.startsWith('/pack/')) {
    const file = join(MODEL_DIR, decodeURIComponent(rel.slice('/pack/'.length)))
    if (!file.startsWith(MODEL_DIR) || !existsSync(file)) {
      res.writeHead(404)
      res.end('nope')
      return
    }
    const type = file.endsWith('.json') ? 'application/json' : 'application/octet-stream'
    res.writeHead(200, { 'content-type': type, 'content-length': statSync(file).size })
    res.end(readFileSync(file))
    return
  }
  const file = files[rel]
  if (!file) {
    res.writeHead(404)
    res.end('nope')
    return
  }
  res.writeHead(200, {
    'content-type': rel.endsWith('.wasm') ? 'application/wasm' : rel.endsWith('.js') ? 'text/javascript' : 'application/octet-stream',
    'content-length': statSync(file).size,
  })
  res.end(readFileSync(file))
})

const TEST_JS = `(async () => {
  const out = { ok: false }
  const blob = (buf, type) => URL.createObjectURL(new Blob([buf], { type }))
  const origFetch = window.fetch.bind(window)
  const fetches = []
  window.fetch = (...a) => { fetches.push(String(a[0])); return origFetch(...a) }
  try {
    const [jsBuf, mjsBuf, wasmBuf] = await Promise.all([
      origFetch('/assets/transformers.min.js').then(r => r.arrayBuffer()),
      origFetch('/assets/ort-wasm-simd-threaded.jsep.mjs').then(r => r.arrayBuffer()),
      origFetch('/assets/ort-wasm-simd-threaded.jsep.wasm').then(r => r.arrayBuffer()),
    ])
    const mod = await import(blob(jsBuf, 'text/javascript'))
    mod.env.allowLocalModels = true
    mod.env.allowRemoteModels = false
    mod.env.remoteHost = 'https://huggingface.co/'
    mod.env.useBrowserCache = false
    mod.env.useCustomCache = true
    // Same contract as the pack: the hub asks with the full remote URL, the cache
    // answers with a Response built from the shipped model bytes.
    mod.env.customCache = {
      async match(key) {
        const m = /\\/resolve\\/[^/]+\\/(.+)$/.exec(String(key))
        if (!m) return undefined
        const r = await origFetch('/pack/' + m[1])
        return r.ok ? r : undefined
      },
      async put() {},
    }
    mod.env.backends.onnx.wasm.wasmPaths = {
      mjs: blob(mjsBuf, 'text/javascript'),
      wasm: blob(wasmBuf, 'application/wasm'),
    }
    const t0 = performance.now()
    const pipe = await mod.pipeline('automatic-speech-recognition', 'Xenova/whisper-base', { dtype: 'q8' })
    out.loadMs = Math.round(performance.now() - t0)
    const t1 = performance.now()
    const result = await pipe(new Float32Array(16000)) // 1 s of silence
    out.runMs = Math.round(performance.now() - t1)
    out.text = result && result.text
    out.wasmPaths = {
      mjs: String(mod.env.backends.onnx.wasm.wasmPaths.mjs).slice(0, 5),
      wasm: String(mod.env.backends.onnx.wasm.wasmPaths.wasm).slice(0, 5),
    }
    out.postLoadFetches = fetches
    out.ok = true
  } catch (e) {
    out.error = String((e && (e.stack || e.message)) || e)
    out.postLoadFetches = fetches
  }
  return JSON.stringify(out)
})()`

function waitFor(url, ms) {
  const deadline = Date.now() + ms
  return (async () => {
    while (Date.now() < deadline) {
      try {
        const r = await fetch(url)
        if (r.ok) return await r.json()
      } catch {
        /* not up yet */
      }
      await new Promise((r) => setTimeout(r, 200))
    }
    throw new Error(`timeout waiting for ${url}`)
  })()
}

async function main() {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const pagePort = server.address().port
  const home = mkdtempSync(join(tmpdir(), 'fatiao-voice-offline-'))
  const debugPort = 9000 + (process.pid % 900)
  const child = spawn(
    chrome,
    [
      '--headless=new',
      '--disable-gpu',
      '--no-first-run',
      '--no-default-browser-check',
      '--mute-audio',
      `--user-data-dir=${join(home, 'profile')}`,
      `--remote-debugging-port=${debugPort}`,
      'about:blank',
    ],
    { stdio: ['ignore', 'pipe', 'pipe'] },
  )
  let stderr = ''
  child.stderr.on('data', (d) => {
    stderr += String(d)
  })

  try {
    await waitFor(`http://127.0.0.1:${debugPort}/json/version`, 20_000)
    const targets = await waitFor(`http://127.0.0.1:${debugPort}/json/list`, 10_000)
    const page = targets.find((t) => t.type === 'page')
    if (!page?.webSocketDebuggerUrl) throw new Error('no CDP page target')

    const ws = new WebSocket(page.webSocketDebuggerUrl)
    await new Promise((resolve, reject) => {
      ws.onopen = resolve
      ws.onerror = (e) => reject(new Error(`ws error: ${e?.message || 'unknown'}`))
    })
    let seq = 0
    const pending = new Map()
    ws.onmessage = (ev) => {
      const msg = JSON.parse(ev.data)
      if (msg.id && pending.has(msg.id)) {
        const { resolve, reject } = pending.get(msg.id)
        pending.delete(msg.id)
        if (msg.error) reject(new Error(msg.error.message))
        else resolve(msg.result)
      }
    }
    const send = (method, params = {}) =>
      new Promise((resolve, reject) => {
        const id = ++seq
        pending.set(id, { resolve, reject })
        ws.send(JSON.stringify({ id, method, params }))
      })

    await send('Page.enable')
    await send('Runtime.enable')
    await send('Page.navigate', { url: `http://127.0.0.1:${pagePort}/` })
    await new Promise((r) => setTimeout(r, 800))

    const res = await send('Runtime.evaluate', {
      expression: TEST_JS,
      awaitPromise: true,
      returnByValue: true,
    })
    if (res.exceptionDetails) throw new Error(String(res.exceptionDetails.text))
    ws.close()

    const out = JSON.parse(res.result.value)
    console.log(`pipeline: ${out.ok ? `ok (load ${out.loadMs}ms, run ${out.runMs}ms)` : 'FAILED'}`)
    if (out.ok) {
      console.log(`transcript: ${JSON.stringify(out.text).slice(0, 80)}`)
      console.log(`wasmPaths: ${JSON.stringify(out.wasmPaths)}`)
    } else {
      console.log(`error: ${out.error}`)
      if (out.debug) console.log(`debug: ${JSON.stringify(out.debug)}`)
    }
    if (out.postLoadFetches) {
      const remote = out.postLoadFetches.filter((u) => /^https?:/.test(u))
      console.log(`in-page fetches: ${out.postLoadFetches.length} (remote: ${remote.length})`)
      if (remote.length) console.log(`remote fetches: ${JSON.stringify(remote.slice(0, 5))}`)
    }
    const pageRemote = (out.postLoadFetches || []).filter((u) => /^https?:/i.test(String(u)))
    const blobFetch = (out.postLoadFetches || []).some((u) => String(u).startsWith('blob:'))
    const external = requests.filter((r) => !String(r.remote || '').includes('127.0.0.1'))
    console.log(`requests: ${requests.length} (all localhost: ${external.length === 0})`)
    if (external.length) console.log(`external contacts: ${JSON.stringify(external)}`)
    console.log(`page fetches: ${(out.postLoadFetches || []).length} (remote ${pageRemote.length}, from-blob ${blobFetch})`)
    if (pageRemote.length) console.log(`remote fetches: ${JSON.stringify(pageRemote.slice(0, 4))}`)

    // The gate. `external` alone is structurally always empty (the server binds
    // 127.0.0.1), so the load-bearing signals are page-side: onnxruntime-web must
    // fetch its wasm from a blob: URL, and nothing may leave for an http(s) URL.
    // Regression to the CDN import (the pre-fix behaviour) shows up as a remote
    // fetch for ort-wasm-simd-threaded.jsep.wasm and as a non-blob wasm path —
    // verified by re-running a CDN-swapped copy of this file (it must exit 1).
    const wasmFromBlob = out.wasmPaths?.mjs === 'blob:' && out.wasmPaths?.wasm === 'blob:'
    const problems = []
    if (!out.ok) problems.push('pipeline failed')
    if (pageRemote.length) problems.push(`${pageRemote.length} remote in-page fetch(es)`)
    if (!blobFetch) problems.push('wasm was never fetched from a blob: URL')
    if (!wasmFromBlob) problems.push(`wasmPaths not blob-backed (${JSON.stringify(out.wasmPaths || null)})`)
    if (external.length) problems.push(`${external.length} non-localhost socket(s)`)

    if (problems.length) {
      console.log(`RESULT: failed — ${problems.join('; ')}`)
      process.exitCode = 1
    } else {
      console.log('RESULT: ok — bundled transformers + ort wasm run with zero external requests')
    }
  } catch (e) {
    console.log(`error: ${String(e?.stack || e)}`)
    if (stderr.trim()) console.log(`chrome stderr: ${stderr.split('\n').slice(-4).join(' | ')}`)
    console.log('RESULT: failed — probe exception')
    process.exitCode = 1
  } finally {
    try {
      child.kill('SIGKILL')
    } catch {
      /* already gone */
    }
    server.close()
    try {
      rmSync(home, { recursive: true, force: true })
    } catch {
      /* browser may still hold the profile dir; temp hygiene only */
    }
  }
}

await main()
