#!/usr/bin/env node
/**
 * desktopTools selfcheck — run:
 *   node apps/desktop/src/main/tools/desktopTools.selfcheck.mjs
 *
 * Tests:
 *  - isInputTool returns true for browser.* and desktop.* tools
 *  - takeover pause+resume works for both browser.click and desktop.use
 *  - abort-while-parked rejects cleanly without leaking waiters
 *  - desktop.use argv contract & bounds/jail checks
 *  - per-bot isolation follows active session's botId
 */
import { join as joinPath } from 'node:path'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { spawn, spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import http from 'node:http'
import crypto from 'node:crypto'
import { installTsHooks } from '../../../scripts/selfcheckHarness.mjs'

installTsHooks()

const fillRoot = mkdtempSync(joinPath(tmpdir(), 'fatiao-desktop-tools-'))
process.env.FATIAO_DATA_ROOT = fillRoot
const { setSecretBackendForTest } = await import('../agent/credentials/secretBox.ts')
setSecretBackendForTest({
  available: () => true,
  encrypt: (plain) => Buffer.from(`SEALED:${plain}`, 'utf8'),
  decrypt: (sealed) => {
    const text = sealed.toString('utf8')
    if (!text.startsWith('SEALED:')) throw new Error('bad ciphertext')
    return text.slice('SEALED:'.length)
  },
})
const { createBotCredential } = await import('../bots/credentials/store.ts')
const { withAgentSessionId } = await import('../agent/runContext.ts')

const { isInputTool, setUserTakeoverActive, withInputMutex, waitWhileUserTakeover } =
  await import('../agent/inputMutex.ts')

const { invokeTool } = await import('./registry.ts')

// Mock host for desktop.use
let mockHostCalls = []
let mockBotIdForTest = 'default'
let mockStdinHandler = async () => ({ code: 1, stdout: '', stderr: 'no stdin handler configured' })

const mockHost = {
  status: async (botId) => {
    mockHostCalls.push({ action: 'status', botId })
    return { running: true, state: 'running', containerName: 'test-bot', viewerUrl: 'http://localhost:8080' }
  },
  start: async (botId) => {
    mockHostCalls.push({ action: 'start', botId })
    return { running: true, state: 'running', containerName: 'test-bot', viewerUrl: 'http://localhost:8080' }
  },
  exec: async (botId, argv, opts) => {
    mockHostCalls.push({ action: 'exec', botId, argv, opts })
    return { code: 0, stdout: '', stderr: '' }
  },
  execWithStdin: async (botId, argv, stdinData, opts) => {
    mockHostCalls.push({ action: 'execWithStdin', botId, argv, stdinData, opts })
    return await mockStdinHandler(botId, argv, stdinData, opts)
  },
  copyFrom: async (botId, src, dest) => {
    mockHostCalls.push({ action: 'copyFrom', botId, src, dest })
    return { code: 0, stdout: '', stderr: '' }
  },
}

// Inject mock host into the module
const desktopToolsModule = await import('./desktopTools.ts')
desktopToolsModule.setDesktopToolsHost(mockHost)
desktopToolsModule.registerDesktopTools()

let failed = 0

function check(name, cond, detail) {
  if (cond) {
    console.log(`PASS  ${name}`)
  } else {
    failed++
    console.log(`FAIL  ${name}${detail === undefined ? '' : ` — ${detail}`}`)
  }
}

// ── Test 1: isInputTool for browser.* and desktop.* ────────────────────────
console.log('\n=== Test 1: isInputTool ===')
check('isInputTool(browser.open)', isInputTool('browser.open') === true)
check('isInputTool(browser.click)', isInputTool('browser.click') === true)
check('isInputTool(browser.type)', isInputTool('browser.type') === true)
check('isInputTool(browser.screenshot)', isInputTool('browser.screenshot') === true)
check('isInputTool(desktop.use)', isInputTool('desktop.use') === true)
check('isInputTool(mouse.moveTo)', isInputTool('mouse.moveTo') === true)
check('isInputTool(key.press)', isInputTool('key.press') === true)
check('isInputTool(web.fetch)', isInputTool('web.fetch') === false)
check('isInputTool(file.search)', isInputTool('file.search') === false)
check('isInputTool(skill.list)', isInputTool('skill.list') === false)

// ── Test 2: Takeover pause+resume for browser.click and desktop.use ─────────
console.log('\n=== Test 2: Takeover pause+resume ===')

async function testTakeoverPauseResume() {
  // Start with takeover OFF
  setUserTakeoverActive(false)
  
  // Verify we can proceed normally
  const beforeTakeover = await withInputMutex(async () => {
    return 'proceeded'
  })
  check('withInputMutex proceeds when takeover is off', beforeTakeover === 'proceeded')
  
  // Turn takeover ON
  setUserTakeoverActive(true)
  
  // Create a promise that will resolve when the waiter is called
  let waiterResolved = false
  let waiterValue = null
  
  // This should PAUSE (not throw, not proceed immediately)
  const pausedPromise = withInputMutex(async () => {
    waiterResolved = true
    return 'after-takeover'
  })
  
  // Give it a moment to park
  await new Promise((r) => setTimeout(r, 50))
  
  // Should still be parked
  check('call is parked while takeover is active', waiterResolved === false)
  
  // Now turn takeover OFF
  setUserTakeoverActive(false)
  
  // Wait for resolution
  const result = await pausedPromise
  
  check('call resumes after takeover is off', result === 'after-takeover')
  check('waiter was eventually resolved', waiterResolved === true)
}

await testTakeoverPauseResume()

// Verify real invokeTool("browser.click") and invokeTool("desktop.use") both park on takeover
{
  const { register, unregister } = await import("./registry.ts")
  const { z } = await import("zod")
  let browserClicked = false
  register({
    name: "browser.click",
    description: "test stub",
    schema: z.object({}),
    fn: async () => {
      browserClicked = true
      return { ok: true, value: { clicked: true } }
    },
  })
  try {
    setUserTakeoverActive(true)
    const pBrowser = invokeTool("browser.click", {})
    mockHostCalls = []
    const pDesktop = invokeTool("desktop.use", { action: "click", x: 10, y: 20 })
    await new Promise((r) => setTimeout(r, 40))
    check("invokeTool(browser.click) parks while takeover active", browserClicked === false)
    check("invokeTool(desktop.use) parks while takeover active", mockHostCalls.length === 0)
    // Abort a parked desktop.use call cleanly
    const ac = new AbortController()
    const pAbort = invokeTool("desktop.use", { action: "click", x: 15, y: 25 }, { signal: ac.signal })
    await new Promise((r) => setTimeout(r, 20))
    ac.abort()
    const abortObs = await pAbort
    check("invokeTool(desktop.use) returns {ok:false} when aborted while parked", abortObs.ok === false && abortObs.message.includes("Aborted"))
    // Hand back control -> both parked calls resume and succeed
    setUserTakeoverActive(false)
    const [bRes, dRes] = await Promise.all([pBrowser, pDesktop])
    check("invokeTool(browser.click) resumes and succeeds on handBack", bRes.ok === true && browserClicked === true)
    check("invokeTool(desktop.use) resumes and succeeds on handBack", dRes.ok === true && mockHostCalls.some((c) => c.action === "exec"))
  } finally {
    setUserTakeoverActive(false)
    unregister("browser.click")
  }
}

// ── Test 3: Abort while parked ─────────────────────────────────────────────
console.log('\n=== Test 3: Abort while parked ===')

async function testAbortWhileParked() {
  setUserTakeoverActive(true)
  
  const controller = new AbortController()
  let aborted = false
  let rejected = false
  
  const promise = withInputMutex(
    async () => {
      aborted = true
      return 'should-not-reach'
    },
    controller.signal
  ).catch((e) => {
    rejected = true
    return { error: e.message }
  })
  
  // Park briefly
  await new Promise((r) => setTimeout(r, 50))
  
  // Verify it's still parked
  check('call is parked before abort', aborted === false)
  
  // Abort
  controller.abort()
  
  // Wait for rejection
  const result = await promise
  
  check('call rejects cleanly on abort', rejected === true)
  check('abort message is correct', result.error === 'Aborted while waiting for user takeover')
  
  // No listener leak - verify by checking we can create another waiter
  setUserTakeoverActive(false)
  const secondPromise = withInputMutex(async () => 'second')
  const secondResult = await secondPromise
  check('no listener leak after abort', secondResult === 'second')
}

await testAbortWhileParked()

// ── Test 4: desktop.use basic actions ──────────────────────────────────────
console.log('\n=== Test 4: desktop.use basic actions ===')

mockHostCalls = []

// Status
const statusResult = await invokeTool('desktop.use', { action: 'status' })
check('desktop.use status returns ok:true', statusResult.ok === true)
check('desktop.use status includes botId', statusResult.value?.botId !== undefined)

// Start
const startResult = await invokeTool('desktop.use', { action: 'start' })
check('desktop.use start returns ok:true', startResult.ok === true)
check('host.exec called for status', mockHostCalls.some(c => c.action === 'status'))

// Move (with bounds validation)
const moveResult = await invokeTool('desktop.use', { action: 'move', x: 100, y: 100 })
check('desktop.use move returns ok:true', moveResult.ok === true)
check('xdotool called for move', mockHostCalls.some(c => c.action === 'exec' && c.argv?.includes('mousemove')))

// Click
const clickResult = await invokeTool('desktop.use', { action: 'click', x: 50, y: 50 })
check('desktop.use click returns ok:true', clickResult.ok === true)

// Double click
const doubleClickResult = await invokeTool('desktop.use', { action: 'double_click', x: 50, y: 50 })
check('desktop.use double_click returns ok:true', doubleClickResult.ok === true)

// Right click
const rightClickResult = await invokeTool('desktop.use', { action: 'right_click', x: 50, y: 50 })
check('desktop.use right_click returns ok:true', rightClickResult.ok === true)

// Drag
const dragResult = await invokeTool('desktop.use', { action: 'drag', x: 50, y: 50, dx: 10, dy: 10 })
check('desktop.use drag returns ok:true', dragResult.ok === true)

// Scroll
const scrollResult = await invokeTool('desktop.use', { action: 'scroll', amount: 5 })
check('desktop.use scroll returns ok:true', scrollResult.ok === true)

// Type
const typeResult = await invokeTool('desktop.use', { action: 'type', text: 'hello world' })
check('desktop.use type returns ok:true', typeResult.ok === true)

// Key
const keyResult = await invokeTool('desktop.use', { action: 'key', keys: 'ctrl+c' })
check('desktop.use key returns ok:true', keyResult.ok === true)

// Launch files
const launchFilesResult = await invokeTool('desktop.use', { action: 'launch', app: 'files' })
check('desktop.use launch files returns ok:true', launchFilesResult.ok === true)

// Launch terminal
const launchTerminalResult = await invokeTool('desktop.use', { action: 'launch', app: 'terminal' })
check('desktop.use launch terminal returns ok:true', launchTerminalResult.ok === true)

// Launch browser with valid URL
const launchBrowserResult = await invokeTool('desktop.use', { action: 'launch', app: 'browser', url: 'https://example.com' })
check('desktop.use launch browser with valid URL returns ok:true', launchBrowserResult.ok === true)

// Launch browser without URL
const launchBrowserNoUrlResult = await invokeTool('desktop.use', { action: 'launch', app: 'browser' })
check('desktop.use launch browser without URL returns ok:true', launchBrowserNoUrlResult.ok === true)

// Exec
const execResult = await invokeTool('desktop.use', { action: 'exec', command: 'echo hello' })
check('desktop.use exec returns ok:true', execResult.ok === true)
check('exec result includes exitCode', execResult.value?.exitCode === 0)

// Wait
const waitResult = await invokeTool('desktop.use', { action: 'wait', ms: 10 })
check('desktop.use wait returns ok:true', waitResult.ok === true)

// ── Test 5: Bounds validation ──────────────────────────────────────────────
console.log('\n=== Test 5: Bounds validation ===')

// Out of bounds X
const outOfBoundsX = await invokeTool('desktop.use', { action: 'click', x: 2000, y: 100 })
check('out of bounds X (2000) rejected', outOfBoundsX.ok === false)

// Out of bounds Y
const outOfBoundsY = await invokeTool('desktop.use', { action: 'click', x: 100, y: 2000 })
check('out of bounds Y (2000) rejected', outOfBoundsY.ok === false)

// Negative X
const negativeX = await invokeTool('desktop.use', { action: 'click', x: -1, y: 100 })
check('negative X (-1) rejected', negativeX.ok === false)

// Negative Y
const negativeY = await invokeTool('desktop.use', { action: 'click', x: 100, y: -1 })
check('negative Y (-1) rejected', negativeY.ok === false)

// Out of bounds drag target
const badDrag = await invokeTool('desktop.use', { action: 'drag', x: 100, y: 100, dx: 1500, dy: 0 })
check('out of bounds drag target rejected', badDrag.ok === false)

// ── Test 6: URL scheme validation ──────────────────────────────────────────
console.log('\n=== Test 6: URL scheme validation ===')

const badUrlResult = await invokeTool('desktop.use', { action: 'launch', app: 'browser', url: 'ftp://example.com' })
check('non-http(s) URL rejected', badUrlResult.ok === false)

const badUrlResult2 = await invokeTool('desktop.use', { action: 'launch', app: 'browser', url: 'javascript:alert(1)' })
check('javascript URL rejected', badUrlResult2.ok === false)

// ── Test 7: Per-bot isolation ──────────────────────────────────────────────
console.log('\n=== Test 7: Per-bot isolation ===')

// Reset mock calls
mockHostCalls = []

// The botId used should match the current session's botId (defaults to 'default')
await invokeTool('desktop.use', { action: 'status' })

const statusCall = mockHostCalls.find(c => c.action === 'status')
check('botId passed to host matches expected', statusCall?.botId === 'default')

// Multiple sequential calls all use same botId
await invokeTool('desktop.use', { action: 'click', x: 10, y: 10 })
await invokeTool('desktop.use', { action: 'move', x: 20, y: 20 })

const execCalls = mockHostCalls.filter(c => c.action === 'exec')
const allSameBotId = execCalls.every(c => c.botId === 'default')
check('all exec calls use same botId', allSameBotId)

// ── Test 8: Host unavailable ───────────────────────────────────────────────
console.log('\n=== Test 8: Host unavailable ===')

desktopToolsModule.setDesktopToolsHost(null)
const noHostResult = await invokeTool('desktop.use', { action: 'status' })
check('desktop.use fails gracefully when host unavailable', noHostResult.ok === false)
check('error message mentions host unavailable', noHostResult.message?.includes('unavailable'))

// Restore mock host
desktopToolsModule.setDesktopToolsHost(mockHost)

// ── Test 9: #120 browser launch loopback CDP + fill_credential ─────────────
console.log('\n=== Test 9: browser CDP + desktop.use fill_credential ===')

const SECRET_PW = 'Desk!top/S3cret+9'
const WRONG_KIND_SECRET = 'desk-api-secret'
const loginCred = createBotCredential(fillRoot, 'bot-a', {
  kind: 'login',
  label: 'Desktop Login',
  domains: ['login.example.com'],
  username: 'alice@example.com',
  password: SECRET_PW,
})
const apiCred = createBotCredential(fillRoot, 'bot-a', {
  kind: 'api_key',
  label: 'Desktop API',
  allowedDomains: ['api.example.com'],
  authScheme: 'bearer',
  apiKey: WRONG_KIND_SECRET,
})
createBotCredential(fillRoot, 'bot-b', {
  kind: 'login',
  label: 'Bot B Login',
  domains: ['login.example.com'],
  username: 'bob@example.com',
  password: 'other-bot-password',
})

// Browser launch always carries loopback-only CDP flags.
mockHostCalls = []
await invokeTool('desktop.use', { action: 'launch', app: 'browser', url: 'https://example.com' })
await invokeTool('desktop.use', { action: 'launch', app: 'browser' })
const browserLaunches = mockHostCalls.filter((c) => c.action === 'exec' && c.argv?.join(' ').includes('chromium'))
check('9.1 browser launch with URL includes loopback CDP flags', browserLaunches.length >= 2
  && browserLaunches[0].argv.join(' ').includes('--remote-debugging-port=9222')
  && browserLaunches[0].argv.join(' ').includes('--remote-debugging-address=127.0.0.1')
  && browserLaunches[0].argv.includes('https://example.com'))
check('9.2 browser launch without URL includes loopback CDP flags',
  browserLaunches[1].argv.join(' ').includes('--remote-debugging-port=9222')
  && browserLaunches[1].argv.join(' ').includes('--remote-debugging-address=127.0.0.1'))

// Minimal loopback CDP HTTP + WebSocket mock server (RFC6455).
let cdpPageUrl = 'https://login.example.com/signin'
const cdpMessages = []
function encodeWsText(text) {
  const payload = Buffer.from(text, 'utf8')
  let header
  if (payload.length < 126) {
    header = Buffer.from([0x81, payload.length])
  } else if (payload.length < 65536) {
    header = Buffer.alloc(4)
    header[0] = 0x81
    header[1] = 126
    header.writeUInt16BE(payload.length, 2)
  } else {
    header = Buffer.alloc(10)
    header[0] = 0x81
    header[1] = 127
    header.writeBigUInt64BE(BigInt(payload.length), 2)
  }
  return Buffer.concat([header, payload])
}
function decodeClientFrame(buffer) {
  if (buffer.length < 2) return null
  const opcode = buffer[0] & 0x0f
  const masked = (buffer[1] & 0x80) !== 0
  let length = buffer[1] & 0x7f
  let offset = 2
  if (length === 126) {
    if (buffer.length < 4) return null
    length = buffer.readUInt16BE(2)
    offset = 4
  } else if (length === 127) {
    if (buffer.length < 10) return null
    length = Number(buffer.readBigUInt64BE(2))
    offset = 10
  }
  const maskLen = masked ? 4 : 0
  if (buffer.length < offset + maskLen + length) return null
  const mask = masked ? buffer.subarray(offset, offset + 4) : null
  offset += maskLen
  const raw = Buffer.from(buffer.subarray(offset, offset + length))
  if (mask) for (let i = 0; i < raw.length; i++) raw[i] ^= mask[i % 4]
  return { opcode, payload: raw.toString('utf8'), rest: buffer.subarray(offset + length) }
}
const cdpServer = http.createServer((req, res) => {
  if (req.url === '/json') {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify([{
      type: 'page',
      url: cdpPageUrl,
      webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/1',
    }]))
    return
  }
  res.writeHead(404)
  res.end('not found')
})
const cdpSockets = new Set()
cdpServer.on('upgrade', (req, socket) => {
  cdpSockets.add(socket)
  socket.on('close', () => cdpSockets.delete(socket))
  const key = req.headers['sec-websocket-key']
  const accept = crypto.createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64')
  socket.write(
    'HTTP/1.1 101 Switching Protocols\r\n' +
    'Upgrade: websocket\r\n' +
    'Connection: Upgrade\r\n' +
    `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
  )
  let buf = Buffer.alloc(0)
  socket.on('data', (chunk) => {
    buf = Buffer.concat([buf, chunk])
    while (true) {
      const frame = decodeClientFrame(buf)
      if (!frame) break
      buf = frame.rest
      if (frame.opcode !== 0x1) continue
      const msg = JSON.parse(frame.payload)
      cdpMessages.push(msg)
      const reply = {
        id: msg.id,
        result: {
          result: {
            type: 'object',
            value: { filledUsername: true, filledPassword: true, submitted: true },
          },
        },
      }
      socket.write(encodeWsText(JSON.stringify(reply)))
    }
  })
})
await new Promise((resolve, reject) => {
  cdpServer.once('error', reject)
  cdpServer.listen(9222, '127.0.0.1', resolve)
})

const helperPath = fileURLToPath(new URL('../../../resources/virtual-desktop/fill_credential.py', import.meta.url))
mockStdinHandler = async (_botId, _argv, stdinData) => {
  return await new Promise((resolve) => {
    const child = spawn('python3', [helperPath], { stdio: ['pipe', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    const timer = setTimeout(() => {
      try { child.kill() } catch {}
      resolve({ code: 124, stdout, stderr: stderr || 'helper timed out' })
    }, 5000)
    child.stdout.on('data', (c) => { stdout += String(c) })
    child.stderr.on('data', (c) => { stderr += String(c) })
    child.on('error', (err) => {
      clearTimeout(timer)
      resolve({ code: 1, stdout, stderr: stderr || err.message })
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      resolve({ code: typeof code === 'number' ? code : 1, stdout, stderr })
    })
    child.stdin.end(stdinData)
  })
}

// Happy path end-to-end through the real stdin-only Python helper.
mockHostCalls = []
cdpMessages.length = 0
const fillOk = await withAgentSessionId('main_bot-a', () =>
  invokeTool('desktop.use', { action: 'fill_credential', credentialId: loginCred.id, submit: true }),
)
check('9.3 fill_credential happy path succeeds', fillOk.ok === true
  && fillOk.value.credentialId === loginCred.id
  && fillOk.value.label === 'Desktop Login'
  && fillOk.value.domain === 'login.example.com'
  && fillOk.value.filledUsername === true
  && fillOk.value.filledPassword === true
  && fillOk.value.submitted === true, JSON.stringify(fillOk))
check('9.4 zero secret bytes in fill result', !JSON.stringify(fillOk).includes(SECRET_PW))
const stdinCall = mockHostCalls.find((c) => c.action === 'execWithStdin')
check('9.5 helper invoked as python3 /usr/local/bin/fatiao-fill-credential.py', !!stdinCall
  && JSON.stringify(stdinCall.argv) === JSON.stringify(['python3', '/usr/local/bin/fatiao-fill-credential.py']))
check('9.6 secret is stdin-only (zero secret bytes in argv)', !!stdinCall
  && !JSON.stringify(stdinCall.argv).includes(SECRET_PW)
  && stdinCall.stdinData.includes(SECRET_PW)
  && JSON.parse(stdinCall.stdinData).username === 'alice@example.com'
  && JSON.parse(stdinCall.stdinData).domains.includes('login.example.com'))
check('9.7 fill_credential never falls back to xdotool', !mockHostCalls.some((c) => c.action === 'exec'))
check('9.8 Python helper sent CDP Runtime.evaluate', cdpMessages.length === 1
  && cdpMessages[0].method === 'Runtime.evaluate'
  && cdpMessages[0].params.expression.includes('HTMLInputElement.prototype')
  && cdpMessages[0].params.expression.includes('dispatchEvent'))

// Domain mismatch fails closed BEFORE CDP WebSocket connection/keystrokes.
const messagesBefore = cdpMessages.length
cdpPageUrl = 'https://evil-example.com/login'
const mismatch = await withAgentSessionId('main_bot-a', () =>
  invokeTool('desktop.use', { action: 'fill_credential', credentialId: loginCred.id }),
)
check('9.9 domain mismatch fails closed', mismatch.ok === false && /domain/i.test(mismatch.message), mismatch.message)
check('9.10 domain mismatch error has no secret', !JSON.stringify(mismatch).includes(SECRET_PW))
check('9.11 domain mismatch never sends CDP evaluate', cdpMessages.length === messagesBefore)

// CDP unreachable fails closed.
for (const socket of cdpSockets) socket.destroy()
cdpServer.closeAllConnections?.()
await new Promise((resolve) => cdpServer.close(resolve))
const unreachable = await withAgentSessionId('main_bot-a', () =>
  invokeTool('desktop.use', { action: 'fill_credential', credentialId: loginCred.id }),
)
check('9.12 unreachable CDP fails closed', unreachable.ok === false)
check('9.13 unreachable CDP error has no secret', !JSON.stringify(unreachable).includes(SECRET_PW))

// Wrong credential kind / cross-bot / missing credentialId.
mockHostCalls = []
const wrongKind = await withAgentSessionId('main_bot-a', () =>
  invokeTool('desktop.use', { action: 'fill_credential', credentialId: apiCred.id }),
)
check('9.14 api_key credential refused', wrongKind.ok === false
  && /login credential/i.test(wrongKind.message)
  && !JSON.stringify(wrongKind).includes(WRONG_KIND_SECRET)
  && mockHostCalls.length === 0)
const crossBot = await withAgentSessionId('main_bot-b', () =>
  invokeTool('desktop.use', { action: 'fill_credential', credentialId: loginCred.id }),
)
check('9.15 cross-bot credential id refused', crossBot.ok === false && mockHostCalls.length === 0)
const missingId = await invokeTool('desktop.use', { action: 'fill_credential' })
check('9.16 missing credentialId rejected', missingId.ok === false && /credentialId/i.test(missingId.message))

// Missing execWithStdin fails closed (never xdotool/clipboard).
{
  const calls = []
  const hostWithoutStdin = {
    status: mockHost.status,
    start: mockHost.start,
    exec: async (botId, argv) => {
      calls.push({ botId, argv })
      return { code: 0, stdout: '', stderr: '' }
    },
    copyFrom: mockHost.copyFrom,
  }
  desktopToolsModule.setDesktopToolsHost(hostWithoutStdin)
  const noStdin = await withAgentSessionId('main_bot-a', () =>
    invokeTool('desktop.use', { action: 'fill_credential', credentialId: loginCred.id }),
  )
  check('9.17 missing execWithStdin fails closed', noStdin.ok === false && /stdin-capable/i.test(noStdin.message))
  check('9.18 missing execWithStdin makes zero exec calls', calls.length === 0)
  desktopToolsModule.setDesktopToolsHost(mockHost)
}

// Helper error output containing secret is redacted by desktopTools.
mockStdinHandler = async () => ({
  code: 1,
  stdout: JSON.stringify({ ok: false, error: `helper failed with ${SECRET_PW}` }),
  stderr: `stderr echoes ${SECRET_PW}`,
})
const redacted = await withAgentSessionId('main_bot-a', () =>
  invokeTool('desktop.use', { action: 'fill_credential', credentialId: loginCred.id }),
)
check('9.19 helper error stdout is redacted', redacted.ok === false
  && !JSON.stringify(redacted).includes(SECRET_PW)
  && redacted.message.includes('[REDACTED]'), redacted.message)

// Direct Python unit checks: match_domain_url / select_page_target / build_fill_js.
const pyCheck = spawnSync('python3', ['-c', `
import importlib.util, sys
spec = importlib.util.spec_from_file_location("fc", ${JSON.stringify(helperPath)})
m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
assert m.match_domain_url("https://example.com/path", ["example.com"])["ok"] is True
assert m.match_domain_url("https://api.example.com/v1", ["*.example.com"])["ok"] is True
assert m.match_domain_url("https://example.com/", ["*.example.com"])["ok"] is False
assert m.match_domain_url("https://evil-example.com/", ["example.com"])["ok"] is False
assert m.match_domain_url("https://example.com@evil.com/", ["example.com", "evil.com"])["ok"] is False
assert m.match_domain_url("http://example.com/", ["example.com"])["ok"] is False
assert m.match_domain_url("http://127.0.0.1:8080/x", ["127.0.0.1"])["ok"] is True
assert m.match_domain_url("http://localhost:8080/", ["*.example.com"])["ok"] is False
assert m.match_domain_url("https://example.com/", [])["ok"] is False
assert m.match_domain_url("javascript:alert(1)", ["example.com"])["ok"] is False
assert m.select_page_target([{"type":"service_worker","url":"https://x"}]) is None
assert m.select_page_target([{"type":"page","url":"https://example.com","webSocketDebuggerUrl":"ws://127.0.0.1:9222/devtools/page/1"}])["url"] == "https://example.com"
js = m.build_fill_js({"username":"u","password":"p","domains":["example.com"],"submit":True})
assert "HTMLInputElement.prototype" in js and "dispatchEvent" in js
print("PYCHECK_OK")
`], { encoding: 'utf8', timeout: 5000 })
check('9.20 fill_credential.py pure functions verified via python3', pyCheck.status === 0 && pyCheck.stdout.includes('PYCHECK_OK'), pyCheck.stderr || pyCheck.stdout)

rmSync(fillRoot, { recursive: true, force: true })

// ── Summary ─────────────────────────────────────────────────────────────────
console.log('\n=== Summary ===')
if (failed === 0) {
  console.log('ALL TESTS PASSED')
  process.exit(0)
} else {
  console.log(`${failed} tests failed`)
  process.exit(1)
}
