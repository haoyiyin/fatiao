// tavern/web.probe.mjs — browser smoke for the tavern page (optional, local).
//
// Boots the REAL pack backend from a temp copy, seeds a card/world/preset/chat
// through the HTTP API, then drives the page in headless Chrome over CDP:
//   boot → open chat → send (mock streaming endpoint) → settings/worlds/presets
//   dialogs → create a card → no uncaught exceptions.
//
// Chrome missing → prints SKIP and exits 2 (never a false failure).
// Run: node apps/desktop/resources/plugins/tavern/web.probe.mjs

import { spawn } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const PACK_DIR = dirname(fileURLToPath(import.meta.url))

function findChrome() {
  const candidates =
    process.platform === 'darwin'
      ? [
          '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
          '/Applications/Chromium.app/Contents/MacOS/Chromium',
          '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
        ]
      : process.platform === 'win32'
        ? [
            'C:/Program Files/Google/Chrome/Application/chrome.exe',
            'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
            'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
          ]
        : ['/usr/bin/google-chrome', '/usr/bin/chromium-browser', '/usr/bin/chromium']
  for (const p of candidates) {
    if (existsSync(p)) return p
  }
  return null
}

const chromePath = findChrome()
if (!chromePath) {
  console.log('SKIP tavern web probe: no Chrome/Chromium/Edge found')
  process.exit(2)
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const freePort = () =>
  new Promise((resolve) => {
    const srv = createServer()
    srv.listen(0, '127.0.0.1', () => {
      const port = srv.address().port
      srv.close(() => resolve(port))
    })
  })

const tmp = mkdtempSync(join(tmpdir(), 'tavern-web-probe-'))
const packCopy = join(tmp, 'pack')
const dataRoot = join(tmp, 'data')
mkdirSync(dataRoot, { recursive: true })
cpSync(PACK_DIR, packCopy, {
  recursive: true,
  filter: (src) => !src.endsWith('.selfcheck.mjs') && !src.endsWith('.probe.mjs') && !src.endsWith('config.json'),
})

const port = await freePort()
writeFileSync(join(packCopy, 'config.json'), JSON.stringify({ enabled: true, port }))
process.env.FATIAO_DATA_ROOT = dataRoot

const mockPort = await freePort()
const mock = createServer((req, res) => {
  req.resume()
  req.on('end', () => {
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: '哼' } }] })}\n\n`)
    res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: '～' } }] })}\n\n`)
    res.write('data: [DONE]\n\n')
    res.end()
  })
})
await new Promise((resolve) => mock.listen(mockPort, '127.0.0.1', resolve))

const services = new Map()
const bridge = {
  slug: 'tavern',
  dataRoot,
  registerService: (n, fn) => services.set(n, fn),
  onLifecycle: () => {},
  require: async () => {
    throw new Error('no electron in probe')
  },
  host: { call: async () => ({ ok: false, code: 'E_NOT_WIRED' }) },
}
const backend = await import(pathToFileURL(join(packCopy, 'backend.js')).href)
const dispose = backend.register(bridge)
await services.get('sync')()

const base = `http://127.0.0.1:${port}`
const post = async (path, body) => {
  const res = await fetch(base + path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
  if (!res.ok) throw new Error(`${path} -> ${res.status}`)
  return res.json()
}
const card = await post('/api/cards', {
  name: '测试角色',
  card: { name: '测试角色', description: '一位旅人', first_mes: '欢迎来到酒馆。' },
})
await post('/api/chats', { cardId: card.id, greetingIndex: 0 })
await post('/api/worlds', {
  name: '测试世界书',
  book: { name: '测试世界书', entries: [{ uid: 1, key: ['龙'], content: '龙很古老。' }] },
})
await post('/api/presets', { name: '测试预设', preset: { name: '测试预设' } })
await fetch(base + '/api/settings', {
  method: 'PUT',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({
    source: 'custom',
    baseUrl: `http://127.0.0.1:${mockPort}/v1`,
    apiKey: 'probe-key',
    model: 'mock',
    maxTokens: 64,
  }),
})

// ── headless Chrome over CDP ────────────────────────────────────────────────

const cdpPort = await freePort()
const chrome = spawn(
  chromePath,
  [
    '--headless=new',
    '--disable-gpu',
    '--no-first-run',
    '--no-default-browser-check',
    '--lang=zh-CN',
    `--remote-debugging-port=${cdpPort}`,
    `--user-data-dir=${join(tmp, 'chrome')}`,
    'about:blank',
  ],
  { stdio: 'ignore' },
)

let ws = null
let msgId = 0
const pending = new Map()
const exceptions = []

function send(method, params = {}) {
  return new Promise((resolve, reject) => {
    const id = ++msgId
    pending.set(id, { resolve, reject })
    ws.send(JSON.stringify({ id, method, params }))
  })
}

async function evaluate(expression) {
  const res = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })
  if (res.exceptionDetails) {
    const detail = res.exceptionDetails.exception ? res.exceptionDetails.exception.description : res.exceptionDetails.text
    throw new Error(`eval failed: ${detail} :: ${expression}`)
  }
  return res.result && res.result.value
}

async function waitFor(expression, label, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = await evaluate(expression)
    if (value) return value
    if (Date.now() > deadline) throw new Error(`timeout waiting for: ${label}`)
    await sleep(200)
  }
}

async function cleanup(code) {
  try {
    ws?.close()
  } catch {
    /* ignore */
  }
  // SIGKILL reaps the browser parent asynchronously: removing the temp dir before
  // Chrome has actually exited races its profile writes and strands the whole
  // workspace (pack copy + data + chrome profile) in TMPDIR. Wait for the process
  // to die first so the run leaves nothing behind.
  try {
    chrome.kill('SIGKILL')
  } catch {
    /* ignore */
  }
  if (chrome.exitCode === null && !chrome.signalCode) {
    await new Promise((resolve) => {
      const timer = setTimeout(resolve, 3000)
      chrome.once('exit', () => {
        clearTimeout(timer)
        resolve()
      })
    })
  }
  await new Promise((resolve) => mock.close(resolve))
  try {
    await dispose()
  } catch {
    /* ignore */
  }
  // Chrome may still be flushing its profile: a temp dir left behind must not
  // turn a passing run into a crash.
  try {
    rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  } catch {
    /* ignore */
  }
  process.exit(code)
}

const checks = []
const check = (label, pass) => {
  checks.push([label, pass])
  console.log(`${pass ? 'ok  ' : 'FAIL'} ${label}`)
}
const textOr = (zh, en) => new RegExp(`${zh}|${en}`)

try {
  let version = null
  for (let i = 0; i < 60 && !version; i += 1) {
    try {
      version = await (await fetch(`http://127.0.0.1:${cdpPort}/json/version`)).json()
    } catch {
      await sleep(250)
    }
  }
  if (!version) throw new Error('chrome devtools endpoint never came up')
  const targets = await (await fetch(`http://127.0.0.1:${cdpPort}/json/list`)).json()
  const page = targets.find((t2) => t2.type === 'page')
  if (!page) throw new Error('no page target')

  ws = new WebSocket(page.webSocketDebuggerUrl)
  await new Promise((resolve, reject) => {
    ws.onopen = resolve
    ws.onerror = reject
  })
  ws.onmessage = (event) => {
    const msg = JSON.parse(String(event.data))
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id)
      pending.delete(msg.id)
      if (msg.error) reject(new Error(msg.error.message))
      else resolve(msg.result)
      return
    }
    if (msg.method === 'Runtime.exceptionThrown') {
      exceptions.push(msg.params.exceptionDetails.text || 'exception')
    }
  }

  await send('Runtime.enable')
  await send('Page.enable')

  // The zh shell is exercised through the page's own `?lang=zh` override (the
  // default run below then proves the English fallback under an en-US browser).
  await send('Page.navigate', { url: base + '/?lang=zh' })
  await waitFor("document.querySelectorAll('#card-list .row').length === 1", 'zh card list')
  const zhLabel = await evaluate("document.getElementById('hero-import').textContent")
  check(`?lang=zh renders the Chinese shell (${JSON.stringify(zhLabel)})`, /导入角色卡/.test(zhLabel))

  await send('Page.navigate', { url: base + '/' })
  await waitFor("document.querySelectorAll('#card-list .row').length === 1", 'card list rendered')
  const enLabel = await evaluate("document.getElementById('hero-import').textContent")
  check(`non-zh browser renders the English shell (${JSON.stringify(enLabel)})`, /Import character card/.test(enLabel))

  await evaluate("document.querySelector('#card-list .row').click()")
  await waitFor("document.querySelectorAll('#messages .msg').length === 1", 'greeting rendered')
  const headerHidden = await evaluate("document.getElementById('main-header').classList.contains('hidden')")
  check('clicking a card opens the chat (greeting shown)', headerHidden === false)

  await evaluate(`(() => {
    const ta = document.getElementById('input')
    ta.value = '你好'
    document.getElementById('composer').dispatchEvent(new Event('submit', { cancelable: true }))
    return true
  })()`)
  await waitFor(
    "document.querySelectorAll('#messages .msg').length === 3 && !document.getElementById('streaming-msg')",
    'assistant reply finished',
  )
  const reply = await evaluate("document.querySelectorAll('#messages .msg .bubble')[2].textContent")
  check(`assistant reply streamed into the page (${JSON.stringify(reply)})`, /哼/.test(reply))

  await evaluate("document.getElementById('btn-settings').click()")
  await waitFor("document.getElementById('dlg-settings').open === true", 'settings dialog')
  const settingsText = await evaluate("document.getElementById('dlg-settings').textContent")
  check('settings dialog opens with the model source field', textOr('对话模型来源', 'Model source').test(settingsText))
  await evaluate("document.getElementById('dlg-settings').close()")

  await evaluate("document.getElementById('btn-worlds').click()")
  await waitFor("document.getElementById('dlg-worlds').open === true", 'worlds dialog')
  const worldsText = await evaluate("document.getElementById('dlg-worlds').textContent")
  check('world book manager lists the seeded book', worldsText.includes('测试世界书'))
  await evaluate(`(() => {
    const btn = Array.from(document.querySelectorAll('#dlg-worlds button')).find((b) => /编辑|Edit/.test(b.textContent))
    btn.click()
    return true
  })()`)
  await waitFor("document.querySelector('#dlg-worlds .entry-card') !== null", 'world entry editor')
  check('world editor opens an entry editor', true)
  await evaluate("document.getElementById('dlg-worlds').close()")

  await evaluate("document.getElementById('btn-presets').click()")
  await waitFor("document.getElementById('dlg-presets').open === true", 'presets dialog')
  const presetsText = await evaluate("document.getElementById('dlg-presets').textContent")
  check('preset manager lists the seeded preset', presetsText.includes('测试预设'))
  await evaluate("document.getElementById('dlg-presets').close()")

  await evaluate("document.getElementById('btn-new-card').click()")
  await waitFor("document.getElementById('dlg-card').open === true", 'card editor')
  await evaluate(`(() => {
    const input = document.querySelector('#dlg-card input')
    input.value = '新角色甲'
    input.dispatchEvent(new Event('input', { bubbles: true }))
    Array.from(document.querySelectorAll('#dlg-card button')).find((b) => /保存|Save/.test(b.textContent)).click()
    return true
  })()`)
  await waitFor("document.querySelectorAll('#card-list .row').length === 2", 'new card row')
  check('creating a card through the page works', true)

  await evaluate("document.getElementById('btn-chat-settings').click()")
  await waitFor("document.getElementById('dlg-chatsettings').open === true", 'chat settings dialog')
  const chatSettingsText = await evaluate("document.getElementById('dlg-chatsettings').textContent")
  check(
    'chat settings exposes title + world books + preset',
    textOr('会话标题', 'Chat title').test(chatSettingsText) &&
      textOr('世界书', 'World books').test(chatSettingsText) &&
      textOr('预设', 'Preset').test(chatSettingsText),
  )
  await evaluate("document.getElementById('dlg-chatsettings').close()")

  // A second conversation for the same character needs an entry point (chat M3).
  await evaluate("document.getElementById('btn-new-chat').click()")
  await waitFor("document.getElementById('dlg-newchat').open === true", 'new chat dialog')
  check('sidebar "new chat" opens the greeting dialog', true)
  await evaluate("document.getElementById('dlg-newchat').close()")

  // Clearing a stored API key must be possible from the page (model M1).
  await evaluate("document.getElementById('btn-settings').click()")
  await waitFor("document.getElementById('dlg-settings').open === true", 'settings dialog (key clear)')
  const hasClear = await evaluate(
    "[...document.querySelectorAll('#dlg-settings button')].some((b) => /清除密钥|Clear key/.test(b.textContent))",
  )
  check('settings dialog offers clearing a saved API key', hasClear)
  await evaluate(
    "(() => { const b = [...document.querySelectorAll('#dlg-settings button')].find((x) => /清除密钥|Clear key/.test(x.textContent)); if (b) b.click(); return true })()",
  )
  await sleep(600)
  const cleared = await (await fetch(base + '/api/settings')).json()
  check('clearing the key persists (hasKey=false)', cleared.hasKey === false)
  await evaluate("document.getElementById('dlg-settings').close()")

  check(`no uncaught page exceptions (${exceptions.length})`, exceptions.length === 0)

  // A file that is not a card must surface the page copy, not the parser's raw
  // English (cards L3).
  const bogusPng = join(tmp, 'not-a-card.png')
  writeFileSync(
    bogusPng,
    Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC',
      'base64',
    ),
  )
  // Dropping the file is an async round-trip (read file → parse → fail → toast).
  // The PREVIOUS step's "Key cleared" toast is still visible (toast() keeps it up
  // for 3.6s and the steps run back-to-back with no dwell), so a bare "is the
  // toast visible?" wait returns instantly on that STALE toast and reads ITS text
  // instead of this import's. Reset the toast to a known hidden/empty state so the
  // next visibility flip can only come from this import, then wait for the
  // localized copy itself before asserting it.
  await evaluate(
    "(() => { const el = document.getElementById('toast'); el.textContent = ''; el.classList.add('hidden'); return true })()",
  )
  const importCopy = /这不是有效的角色卡 PNG|Not a valid character-card PNG/
  await send('DOM.enable')
  const doc = await send('DOM.getDocument', { depth: -1 })
  const inputNode = await send('DOM.querySelector', { nodeId: doc.root.nodeId, selector: '#file-card' })
  await send('DOM.setFileInputFiles', { files: [bogusPng], nodeId: inputNode.nodeId })
  try {
    await waitFor(
      `(() => { const el = document.getElementById('toast'); return !el.classList.contains('hidden') && ${importCopy}.test(el.textContent) })()`,
      'localized import-error toast',
      8000,
    )
  } catch {
    // A wrong or absent toast must not crash the probe: fall through so the check
    // below reports the text that actually appeared (bad copy is a real failure).
  }
  const importToast = await evaluate("document.getElementById('toast').textContent")
  check(
    `bogus card import shows the localized message (${JSON.stringify(importToast)})`,
    importCopy.test(importToast),
  )
  if (exceptions.length) console.log(exceptions)
} catch (err) {
  console.log('probe error:', err instanceof Error ? err.message : String(err))
  await cleanup(1)
}

const failed = checks.filter(([, p]) => !p).length
console.log(`tavern web probe: ${checks.length - failed} ok, ${failed} failed`)
await cleanup(failed ? 1 : 0)
