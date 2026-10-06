#!/usr/bin/env node
/**
 * HTML -> PNG (poster) or -> numbered JPEG frames (video) over CDP.
 * Zero dependencies: node >= 21 (global WebSocket) + a Chromium-family browser.
 *
 *   node render.mjs --html poster.html --out poster.png --width 1920 --height 1080
 *   node render.mjs --html promo.html  --out frames --frames 90 --fps 30 --jpeg-quality 88
 *
 * Prints ONE json line: {ok,out,width,height,frames,ms} — or {ok:false,error}.
 * The viewport is set with Emulation.setDeviceMetricsOverride, NOT --window-size:
 * a headless window of 1920x1080 screenshots ~1920x993 and silently clips the bottom.
 */
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

function parseArgs(argv) {
  const out = {}
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (!a.startsWith('--')) continue
    const key = a.slice(2)
    const next = argv[i + 1]
    if (next === undefined || next.startsWith('--')) out[key] = true
    else { out[key] = next; i++ }
  }
  return out
}

const args = parseArgs(process.argv.slice(2))
const num = (v, d) => (v === undefined || v === true ? d : Number(v))
const die = (error) => { console.log(JSON.stringify({ ok: false, error })); process.exit(1) }

const htmlPath = args.html ? resolve(String(args.html)) : null
const outArg = args.out ? resolve(String(args.out)) : null
if (!htmlPath || !outArg) die('usage: render.mjs --html <file.html> --out <file.png|dir> [--width W --height H --frames N --fps N]')
if (!existsSync(htmlPath)) die(`html not found: ${htmlPath}`)

const width = num(args.width, 1920)
const height = num(args.height, 1080)
const frames = num(args.frames, 0)
const fps = num(args.fps, 30)
const jpegQuality = num(args['jpeg-quality'], 88)
const settleDoc = num(args.settle, 400)
const settleFrame = num(args['settle-frame'], 45)
const isVideo = frames > 0

// ── browser discovery ────────────────────────────────────────────────────────
function candidates() {
  if (args.browser) return [String(args.browser)]
  const app = (name) => `/Applications/${name}.app/Contents/MacOS/${name}`
  const winglob = (...p) => join(process.env.PROGRAMFILES ?? 'C:\\Program Files', ...p)
  const winx86 = (...p) => join(process.env['PROGRAMFILES(X86)'] ?? 'C:\\Program Files (x86)', ...p)
  const winlocal = (...p) => join(process.env.LOCALAPPDATA ?? '', ...p)
  if (process.platform === 'darwin') {
    return [app('Google Chrome'), app('Chromium'), app('Microsoft Edge'), app('Brave Browser'),
            '/opt/homebrew/bin/chromium', '/usr/local/bin/chromium']
  }
  if (process.platform === 'win32') {
    return [winglob('Google', 'Chrome', 'Application', 'chrome.exe'),
            winx86('Google', 'Chrome', 'Application', 'chrome.exe'),
            winx86('Microsoft', 'Edge', 'Application', 'msedge.exe'),
            winlocal('Chromium', 'Application', 'chrome.exe')]
  }
  return ['/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium',
          '/usr/bin/chromium-browser', '/usr/bin/microsoft-edge', '/snap/bin/chromium']
}

function onPath(bin) {
  if (bin.includes('/') || bin.includes('\\')) return existsSync(bin)
  const dirs = (process.env.PATH ?? '').split(delimiter)
  const exts = process.platform === 'win32' ? (process.env.PATHEXT ?? '.EXE').split(';') : ['']
  return dirs.some((d) => d && exts.some((e) => existsSync(join(d, bin + e))))
}

const browsers = candidates().filter(onPath)
if (!browsers.length) {
  die('no Chromium-family browser found (Chrome / Chromium / Edge / Brave). Report this instead of faking an image; pass --browser <path> if it lives elsewhere.')
}

// ── CDP plumbing ─────────────────────────────────────────────────────────────
const freePort = () => new Promise((res, rej) => {
  const srv = createServer()
  srv.on('error', rej)
  srv.listen(0, '127.0.0.1', () => { const p = srv.address().port; srv.close(() => res(p)) })
})

class Cdp {
  constructor(ws) {
    this.ws = ws
    this.id = 0
    this.pending = new Map()
    ws.addEventListener('message', (ev) => {
      let msg
      try { msg = JSON.parse(typeof ev.data === 'string' ? ev.data : '') } catch { return }
      if (msg.id === undefined) return
      const entry = this.pending.get(msg.id)
      if (!entry) return
      this.pending.delete(msg.id)
      if (msg.error) entry.reject(new Error(`${entry.method}: ${msg.error.message}`))
      else entry.resolve(msg.result)
    })
  }
  send(method, params = {}, sessionId) {
    const id = ++this.id
    const payload = { id, method, params }
    if (sessionId) payload.sessionId = sessionId
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject, method })
      this.ws.send(JSON.stringify(payload))
    })
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const started = Date.now()

async function main() {
  const port = await freePort()
  const profile = join(tmpdir(), `promo-render-${process.pid}-${Date.now()}`)
  mkdirSync(profile, { recursive: true })
  const bin = browsers[0]
  const child = spawn(bin, [
    '--headless=new',
    '--no-sandbox',
    '--disable-gpu',
    '--hide-scrollbars',
    '--force-device-scale-factor=1',
    '--remote-allow-origins=*',
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${profile}`,
    'about:blank',
  ], { stdio: 'ignore' })

  const cleanup = () => {
    try { child.kill('SIGKILL') } catch {}
    try { rmSync(profile, { recursive: true, force: true }) } catch {}
  }

  try {
    // wait for the DevTools endpoint (the client update / cold start can take a few seconds)
    let version = null
    for (let i = 0; i < 100 && !version; i++) {
      try {
        const r = await fetch(`http://127.0.0.1:${port}/json/version`)
        if (r.ok) version = await r.json()
      } catch {}
      if (!version) await sleep(200)
    }
    if (!version) die(`browser did not expose a DevTools endpoint on ${port} (${bin})`)

    const ws = new WebSocket(version.webSocketDebuggerUrl)
    await new Promise((res, rej) => {
      ws.addEventListener('open', res, { once: true })
      ws.addEventListener('error', () => rej(new Error('DevTools websocket failed to open')), { once: true })
    })
    const cdp = new Cdp(ws)

    const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' })
    const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true })

    await cdp.send('Page.enable', {}, sessionId)
    await cdp.send('Emulation.setDeviceMetricsOverride',
      { width, height, deviceScaleFactor: 1, mobile: false, screenWidth: width, screenHeight: height }, sessionId)
    await cdp.send('Page.navigate', { url: pathToFileURL(htmlPath).href }, sessionId)

    for (let i = 0; i < 150; i++) {
      const st = await cdp.send('Runtime.evaluate',
        { expression: 'document.readyState', returnByValue: true }, sessionId).catch(() => null)
      if (st && st.result && st.result.value === 'complete') break
      await sleep(100)
    }
    await sleep(settleDoc) // webfonts / layout settle

    if (!isVideo) {
      const shot = await cdp.send('Page.captureScreenshot',
        { format: 'png', fromSurface: true, captureBeyondViewport: false }, sessionId)
      mkdirSync(dirname(outArg), { recursive: true })
      writeFileSync(outArg, Buffer.from(shot.data, 'base64'))
      console.log(JSON.stringify({ ok: true, out: outArg, width, height, frames: 0, ms: Date.now() - started }))
    } else {
      mkdirSync(outArg, { recursive: true })
      const probe = await cdp.send('Runtime.evaluate',
        { expression: 'typeof window.seek', returnByValue: true }, sessionId)
      if (probe.result.value !== 'function') {
        die('video mode needs a window.seek(t) function in the HTML — see templates/video.html')
      }
      for (let i = 0; i < frames; i++) {
        const t = (i / fps).toFixed(5)
        const r = await cdp.send('Runtime.evaluate',
          { expression: `window.seek(${t})`, awaitPromise: true, returnByValue: true }, sessionId)
        if (r.exceptionDetails) die(`window.seek(${t}) threw: ${r.exceptionDetails.text}`)
        await sleep(settleFrame)
        const shot = await cdp.send('Page.captureScreenshot',
          { format: 'jpeg', quality: jpegQuality, fromSurface: true, captureBeyondViewport: false }, sessionId)
        writeFileSync(join(outArg, `f${String(i).padStart(3, '0')}.jpg`), Buffer.from(shot.data, 'base64'))
      }
      console.log(JSON.stringify({ ok: true, out: outArg, width, height, frames, fps, ms: Date.now() - started }))
    }
    try { await cdp.send('Browser.close') } catch {}
    ws.close()
    cleanup()
  } catch (err) {
    cleanup()
    die(err instanceof Error ? err.message : String(err))
  }
}

main()
