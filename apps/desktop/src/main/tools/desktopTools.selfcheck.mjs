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

import { registerHooks } from 'node:module'
import { pathToFileURL } from 'node:url'
import { join as joinPath } from 'node:path'

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === '@fatiao/shared') {
      return nextResolve(
        pathToFileURL(joinPath(process.cwd(), 'packages/shared/src/index.ts')).href,
        context,
      )
    }
    if (
      (specifier.startsWith('./') || specifier.startsWith('../')) &&
      !/\.(ts|mjs|cjs|js|json)$/.test(specifier)
    ) {
      return nextResolve(specifier + '.ts', context)
    }
    return nextResolve(specifier, context)
  },
})

const { isInputTool, setUserTakeoverActive, withInputMutex, waitWhileUserTakeover } =
  await import('../agent/inputMutex.ts')

const { invokeTool } = await import('./registry.ts')

// Mock host for desktop.use
let mockHostCalls = []
let mockBotIdForTest = 'default'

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

// ── Summary ─────────────────────────────────────────────────────────────────
console.log('\n=== Summary ===')
if (failed === 0) {
  console.log('ALL TESTS PASSED')
  process.exit(0)
} else {
  console.log(`${failed} tests failed`)
  process.exit(1)
}
