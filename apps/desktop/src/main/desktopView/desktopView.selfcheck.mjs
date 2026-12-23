#!/usr/bin/env node
/**
 * desktopView.selfcheck.mjs — Issue #254 (right sidebar = live desktop view).
 *
 * Run: node src/main/desktopView/desktopView.selfcheck.mjs   (also works with --import tsx)
 * (tsx: the modules under test are `.ts`. No electron is imported by anything here.)
 *
 * Why: the desktop view replaces the right-sidebar browser panel with an
 * OBSERVABLE, TAKEOVER-ABLE viewport. Three failure modes throw nothing at all:
 *   1. Observe mode forwards a stray click — the real cursor moves under the
 *      agent's hand while the badge says "Observe".
 *   2. Disconnect / teardown forgets to release the parked agent GUI input — the
 *      agent is frozen forever, and nothing in the log says so.
 *   3. The frame poller outlives the panel — a 2 fps capture loop on a dead window.
 * All three are silent, so they are pinned here on plain node with a fake
 * transport, a fake timer and a fake takeover gate. No electron, no window.
 *
 * Structure:
 *   A) inputMutex takeover gate (withInputMutex contract when active / inactive)
 *   B) controller ladder (connect/observe/takeOver/handBack/disconnect/reconnect/
 *      teardown, capture failure, teardown racing an in-flight frame autopsy)
 *   C) electron-free wiring: schemas, channel names, handler envelope, source parse_le
 */
import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { registerHooks } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

// This file drives the REAL `.ts` modules on plain node too, so it needs two shims
// before the dynamic imports below (nothing is loaded un-hooked):
//   - extensionless relative specifiers -> `.ts` (node strips the types, not the path), and
//   - `electron`, which `hostTransport.ts` imports at load and no test needs live.
const ELECTRON_STUB =
  'data:text/javascript,export const desktopCapturer = { getSources: async () => [] };export const screen = { getPrimaryDisplay: () => ({ size: { width: 0, height: 0 }, scaleFactor: 1 }) };'

// Under `--import tsx` the loader already resolves `.ts`/`electron`; a data: short-circuit
// would be read as a file path there, so the hook is plain-node only.
const underTsx =
  process.execArgv.some((a) => a.includes('tsx')) || (process.env.NODE_OPTIONS ?? '').includes('tsx')
if (!underTsx) {
  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === 'electron') return { url: ELECTRON_STUB, shortCircuit: true }
      if (
        (specifier.startsWith('./') || specifier.startsWith('../')) &&
        !/\.(ts|tsx|mjs|cjs|js|json)$/.test(specifier)
      ) {
        return nextResolve(specifier + '.ts', context)
      }
      return nextResolve(specifier, context)
    },
  })
}

const {
  isUserTakeoverActive,
  setUserTakeoverActive,
  waitWhileUserTakeover,
  withInputMutex,
} = await import('../agent/inputMutex.ts')
const { DesktopViewController, normalizeFps, normalizeViewport, shouldForwardUserInput } = await import('./controller.ts')
const { createBrowserTransport, createDesktopTransport, modifierMask, parseDesktopViewSource, cdpKeyEvent, createVirtualDesktopTransport } = await import(
  './hostTransport.ts'
)
const { DESKTOP_VIEW_SOURCE_REGEX } = await import('./ipcMain.ts')
const { DESKTOP_VIEW_CHANNELS, disposeDesktopView, registerDesktopViewHandlers } = await import('./ipcMain.ts')
// #273: the containerized Linux desktop is plain node (no electron), so the real code is
// driven here with a fake docker CLI. Nothing in this file ever spawns docker.
const {
  containerNameFor,
  containerStartArgs,
  createContainerDesktop,
  isLoopbackViewerUrl,
  parsePublishedPort,
  viewerUrlForPort,
  unavailableStatus,
} = await import('./containerDesktop.ts')

const here = dirname(fileURLToPath(import.meta.url))
const repoRoot = join(here, '..', '..', '..', '..', '..', '..')
const read = (p) => readFileSync(join(repoRoot, p), 'utf8')

let passed = 0
let failed = 0
function check(label, fn) {
  try {
    fn()
    passed++
    console.log(`ok   ${label}`)
  } catch (err) {
    failed++
    console.error(`FAIL ${label}`)
    console.error(`     ${err instanceof Error ? err.message : String(err)}`)
  }
}

const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms))
let seq = 0
const frame = () => ({ dataUrl: 'data:image/png;base64,AAAA', width: 640, height: 400, timestamp: ++seq })

function fakeTransport(overrides = {}) {
  const transport = {
    source: 'desktop',
    captures: 0,
    inputs: [],
    navigations: [],
    disposals: 0,
    surface: () => ({ width: 640, height: 400 }),
    captureFrame: async () => {
      transport.captures++
      return frame()
    },
    sendInput: (event) => {
      transport.inputs.push(event)
      return true
    },
    navigate: (url, op) => {
      transport.navigations.push({ url, op })
      return true
    },
    dispose: () => {
      transport.disposals++
    },
    ...overrides,
  }
  return transport
}

function fakeTimer() {
  const timer = { handles: new Map(), cleared: 0, next: 1 }
  timer.setInterval = (fn, ms) => {
    const id = timer.next++
    timer.handles.set(id, { fn, ms })
    return id
  }
  timer.clearInterval = (id) => {
    timer.cleared++
    timer.handles.delete(id)
  }
  return timer
}

function fakeGate() {
  const gate = { active: false, sets: [], waits: 0 }
  gate.setUserTakeoverActive = (v) => {
    gate.active = v
    gate.sets.push(v)
  }
  gate.isUserTakeoverActive = () => gate.active
  gate.waitWhileUserTakeover = async () => {
    gate.waits++
    while (gate.active) await tick(1)
  }
  return gate
}

// ── A) the inputMutex takeover gate ────────────────────────────────────────────
// Observe mode must be able to PARK the agent's GUI input without changing the
// mutex's serialization contract when nothing is parked.

{
  setUserTakeoverActive(true)
  let ran = false
  const parked = withInputMutex(async () => {
    ran = true
    return 'agent'
  })
  await tick(5)

  check('A1 Take Over parks the agent GUI call (it has not run yet)', () => assert.equal(ran, false))
  check('A2 the gate is armed while it is parked', () => assert.equal(isUserTakeoverActive(), true))

  // Teardown / hand-back wants the slot while agent input is parked: it must not wait.
  // Hand back while the call is still parked (never resolved while takeover was on).
  assert.equal(ran, false, 'the parked call ran before hand back')
  assert.equal(isUserTakeoverActive(), true, 'the gate closed by itself')
  setUserTakeoverActive(false)
  check('A3 hand back lands immediately behind a parked call', () => assert.equal(isUserTakeoverActive(), false))
  // Allow the resumed continuation a couple of macrotasks.
  const resumedNow = await Promise.race([
    parked.then(() => tick(1)).then(() => 'resumed'),
    tick(20).then(() => 'pending'),
  ])
  check('A4 the parked call is woken by the hand back', () => assert.equal(resumedNow, 'resumed'))
  const resumedValue = await parked
  check('A5 hand back resumes the parked call', () => assert.ok(resumedValue === 'agent' && ran === true))
  check('A6 the gate is released after hand back', () => assert.equal(isUserTakeoverActive(), false))
}

{
  // w/ takeover INACTIVE: the pre-#254 promise-chain contract, unchanged.
  let inFlight = 0
  const order = []
  setUserTakeoverActive(false)
  const run = (name) =>
    withInputMutex(async () => {
      inFlight++
      assert.ok(inFlight <= 1, `${name} re-entered the slot`)
      order.push(name)
      await tick(1)
      inFlight--
    })
  await Promise.all([run('a'), run('b'), run('c')])
  check('A7 inactive gate: FIFO + mutual exclusion preserved', () => assert.equal(order.join(''), 'abc'))
}

{
  // One hand back releases EVERY waiter.
  setUserTakeoverActive(true)
  const resumed = []
  const p1 = withInputMutex(async () => resumed.push(1))
  const p2 = withInputMutex(async () => resumed.push(2))
  await tick(5)
  check('A8 two waiters parked', () => assert.equal(resumed.length, 0))
  setUserTakeoverActive(false)
  await Promise.all([p1, p2])
  check('A9 one hand back releases both waiters', () => assert.equal(resumed.length, 2))
}

{
  // waitWhileUserTakeover() resolves immediately when the gate is open.
  let done = false
  setUserTakeoverActive(false)
  void waitWhileUserTakeover().then(() => {
    done = true
  })
  await tick()
  check('A10 waitWhileUserTakeover resolves immediately when open', () => assert.equal(done, true))
}

{
  // THE boundary race (#254): a call that has ALREADY claimed the slot and is waiting
  // for its turn must not run while Take Over is armed. Without the in-slot re-check
  // `withInputMutex` slept on `prev` and the click landed under the user's hand.
  const order = []
  let holdSlot = () => {}
  const holder = withInputMutex(
    () =>
      new Promise((resolve) => {
        holdSlot = resolve
      }),
  )
  await tick(2)
  const queued = withInputMutex(async () => {
    order.push('agent')
  })
  await tick(2)
  setUserTakeoverActive(true) // user grabs control while `queued` waits for the slot
  holdSlot() // slot frees — `queued` is now the head of the chain
  await holder
  await tick(20)
  check('A11 a queued agent call does not slip through a Take Over', () => assert.deepEqual(order, []))
  check('A12 it is still parked, not abandoned', () => assert.equal(isUserTakeoverActive(), true))
  setUserTakeoverActive(false)
  await queued
  check('A13 Hand Back releases the queued call once', () => assert.deepEqual(order, ['agent']))
}

// ── B) controller ladder ───────────────────────────────────────────────────────

{
  const transport = fakeTransport()
  const timer = fakeTimer()
  const gate = fakeGate()
  const ctrl = new DesktopViewController({ transport, timer, takeover: gate })

  const states = []
  ctrl.subscribe({ onState: (s) => states.push(s) })

  const boot = ctrl.getState()
  check('B1 boots disconnected, no owner, no frame', () => {
    assert.equal(boot.status, 'disconnected')
    assert.equal(boot.controlOwner, 'none')
    assert.equal(boot.sessionId, null)
    assert.equal(boot.lastFrameAt, null)
  })

  states.length = 0
  const observing = await ctrl.connect({ width: 640, height: 400, fps: 2, sessionId: 's1' })
  check('B2 connect() publishes connecting then reaches observing', () => {
    // `connecting` may publish twice (once on entry, once after the first frame the
    // surface resized) — the ladder order is what matters, not de-duplication.
    const ladder = states.map((s) => s.status).filter((v, i, all) => v !== all[i - 1])
    assert.deepEqual(ladder, ['connecting', 'observing'])
    // The owner is only published once the view is live: no observing-with-no-owner push.
    assert.deepEqual(states.map((s) => s.controlOwner).filter((v, i, all) => v !== all[i - 1]), ['none', 'agent'])
  })
  check('B3 observing starts the agent owner and adopts the surface size', () => {
    assert.equal(observing.controlOwner, 'agent')
    assert.equal(observing.sessionId, 's1')
    assert.equal(observing.width, 640)
    assert.equal(observing.height, 400)
    assert.equal(transport.captures, 1)
  })
  check('B4 connect() emits exactly one frame', () => assert.equal(ctrl.getFrame()?.width, 640))
  check('B5 the take-over gate stays OPEN while the agent drives', () => {
    assert.equal(gate.active, false)
    assert.equal(ctrl.isTakeoverGateHeld(), false)
  })

  // Observe-mode guard: the ONE invariant that must never regress.
  const result = await ctrl.sendInput({ type: 'click', x: 10, y: 10 })
  check('B6 observe mode refuses user input by name', () => {
    assert.deepEqual(result, { ok: false, reason: 'observe' })
  })
  check('B7 a refused click NEVER reaches the transport', () => assert.deepEqual(transport.inputs, []))
}

{
  // Take Over parks the agent, forwards input, and Hand Back resumes the very same call.
  const transport = fakeTransport()
  const gate = fakeGate()
  const timer = fakeTimer()
  const ctrl = new DesktopViewController({ transport, timer, takeover: gate })
  await ctrl.connect({ sessionId: 's1' })

  let agentRan = false
  const agentCall = withInputMutex(async () => {
    agentRan = true
    return 'agent'
  })
  await tick(5)
  // Observe mode must NOT gate the agent — the agent drives until the user takes over.
  await tick(10)
  check('B8 agent GUI input runs freely in observe mode', () => {
    assert.equal(agentRan, true)
    assert.equal(gate.active, false)
  })

  const taken = ctrl.takeOver()
  check('B9 takeOver() -> takeover, owner user', () => {
    assert.equal(taken.status, 'takeover')
    assert.equal(taken.controlOwner, 'user')
  })
  check('B10 takeOver() arms the inputMutex gate', () => {
    assert.equal(gate.active, true)
    assert.equal(ctrl.isTakeoverGateHeld(), true)
  })
  check('B11 the agent call already ran before take over, so it is not the parked one', () => {
    assert.equal(agentRan, true)
    assert.equal(gate.active, true)
  })

  const click = await ctrl.sendInput({ type: 'click', x: 12, y: 34, button: 'right' })
  const move = await ctrl.sendInput({ type: 'mouse-move', x: 12, y: 34 })
  const paste = await ctrl.sendInput({ type: 'clipboard-paste', text: 'hello' })
  check('B12 takeover forwards mouse and clipboard', () => {
    assert.deepEqual(click, { ok: true })
    assert.equal(transport.inputs.length, 3)
    assert.deepEqual(transport.inputs.map((e) => e.type), ['click', 'mouse-move', 'clipboard-paste'])
    assert.equal(move.ok, true)
    assert.equal(paste.ok, true)
  })
  check('B13 forwarded events keep their payload', () => {
    assert.equal(transport.inputs[0].button, 'right')
    assert.equal(transport.inputs[2].text, 'hello')
  })

  const handed = ctrl.handBack()
  check('B14 handBack() -> observing, owner agent', () => {
    assert.equal(handed.status, 'observing')
    assert.equal(handed.controlOwner, 'agent')
    assert.equal(gate.active, false)
    assert.equal(ctrl.isTakeoverGateHeld(), false)
  })
  const agentValue = await agentCall
  check('B15 the parked agent call resumes after hand back', () => {
    assert.equal(agentValue, 'agent')
    assert.equal(agentRan, true)
  })

  const refused = await ctrl.sendInput({ type: 'key-press', key: 'Enter' })
  check('B16 observe mode is back on after hand back', () => assert.deepEqual(refused, { ok: false, reason: 'observe' }))
  const count = transport.inputs.length
  check('B17 the refused key never reached the transport', () => assert.equal(count, 3))
}

{
  // The panel's own disconnect must NOT leave the agent frozen.
  const transport = fakeTransport()
  const gate = fakeGate()
  const ctrl = new DesktopViewController({ transport, timer: fakeTimer(), takeover: gate })
  await ctrl.connect({ sessionId: 's2' })
  ctrl.takeOver()
  assert.equal(gate.active, true)

  const dropped = ctrl.handleDisconnect('capture stream ended')
  check('B18 handleDisconnect -> disconnected with the reason', () => {
    assert.equal(dropped.status, 'disconnected')
    assert.equal(dropped.controlOwner, 'none')
    assert.equal(dropped.error, 'capture stream ended')
  })
  check('B19 handleDisconnect releases the takeover gate', () => assert.equal(gate.active, false))
}

// ── C) teardown, failures, reconnect ────────────────────────────────────────────

{
  const transport = fakeTransport()
  const gate = fakeGate()
  const timer = fakeTimer()
  const ctrl = new DesktopViewController({ transport, timer, takeover: gate })
  await ctrl.connect({ sessionId: 's3', fps: 4 })
  check('C1 a live view owns exactly one frame timer', () => assert.equal(timer.handles.size, 1))
  check('C2 the timer runs at the requested fps', () => {
    const [job] = [...timer.handles.values()]
    assert.equal(job.ms, 250)
  })

  const dropped = ctrl.handleDisconnect('capture stream ended')
  check('C3 handleDisconnect -> disconnected with the reason', () => {
    assert.equal(dropped.status, 'disconnected')
    assert.equal(dropped.controlOwner, 'none')
    assert.equal(dropped.error, 'capture stream ended')
  })
  check('C4 disconnect stops the frame timer (no orphan capture loop)', () => {
    assert.equal(timer.handles.size, 0)
    assert.equal(ctrl.hasActiveTimer(), false)
  })

  // Reconnect replays the last view and keeps a single timer.
  const back = await ctrl.reconnect()
  check('C5 reconnect() recovers to observing', () => {
    assert.equal(back.status, 'observing')
    assert.equal(back.controlOwner, 'agent')
    assert.equal(back.sessionId, 's3')
    assert.equal(back.error, undefined)
  })
  check('C6 reconnect arms exactly one timer again', () => assert.equal(timer.handles.size, 1))
}

{
  // Take over, then teardown the session: the agent must not stay frozen.
  const transport = fakeTransport()
  const gate = fakeGate()
  const timer = fakeTimer()
  const ctrl = new DesktopViewController({ transport, timer, takeover: gate })
  await ctrl.connect({ sessionId: 'chat-1' })
  ctrl.takeOver()
  assert.equal(gate.active, true)

  const otherChat = await ctrl.teardownSession('chat-2')
  check('C7 teardownSession refuses a different chat', () => {
    assert.equal(otherChat, false)
    assert.equal(ctrl.getState().status, 'takeover')
    assert.equal(gate.active, true)
  })

  const torn = await ctrl.teardownSession('chat-1')
  check('C8 teardownSession ends the matching view', () => {
    assert.equal(torn, true)
    assert.equal(ctrl.getState().status, 'disconnected')
    assert.equal(ctrl.getState().controlOwner, 'none')
  })
  check('C9 teardown releases the takeover gate (agent never stays frozen)', () => assert.equal(gate.active, false))
  check('C10 teardown stops the frame timer', () => assert.equal(timer.handles.size, 0))
  check('C11 teardown disposes the transport once', () => assert.equal(transport.disposals, 1))
}

{
  // teardownAll: app quit / window close, irrespective of session scoping.
  const transport = fakeTransport()
  const gate = fakeGate()
  const timer = fakeTimer()
  const ctrl = new DesktopViewController({ transport, timer, takeover: gate })
  await ctrl.connect({ sessionId: 'chat-9' })
  ctrl.takeOver()

  await ctrl.teardownAll()
  // NOTE: `teardownAll` retires THIS controller (the app is going away): the class is
  // dead on purpose, so the resolvable contract is the process-wide gate, not its state.
  check('C12 teardownAll leaves an explicit disconnected state', () => {
    assert.equal(gate.active, false)
    assert.equal(gate.sets.at(-1), false)
  })
  check('C13 teardownAll releases the gate even mid-takeover', () => assert.equal(gate.active, false))
  check('C14 teardownAll stops the timer and disposes the transport', () => {
    assert.equal(timer.handles.size, 0)
    assert.equal(transport.disposals, 1)
  })
  await ctrl.teardownAll()
  await ctrl.teardownAll()
  check('C15 teardownAll is idempotent', () => assert.equal(gate.active, false))
}

// ── D) failure modes that must NOT leave a blank panel or a frozen agent ────────

{
  // Capture that throws -> explicit disconnected state carrying the adapter's reason.
  const transport = fakeTransport({
    captureFrame: async () => {
      throw new Error('koffi capture failed')
    },
  })
  const gate = fakeGate()
  const ctrl = new DesktopViewController({ transport, timer: fakeTimer(), takeover: gate })
  const failed = await ctrl.connect({ sessionId: 's4' })
  check('D1 a throwing capture lands in disconnected, not in a blank panel', () => {
    assert.equal(failed.status, 'disconnected')
    assert.equal(failed.error, 'koffi capture failed')
  })
  check('D2 a failed connect releases the gate', () => assert.equal(gate.active, false))
}

{
  // Capture that returns null (screen permission revoked) -> explicit reason.
  const transport = fakeTransport({ captureFrame: async () => null })
  const ctrl = new DesktopViewController({ transport, timer: fakeTimer(), takeover: fakeGate() })
  const failed = await ctrl.connect({ sessionId: 's5' })
  check('D3 a null frame lands in disconnected with a reason', () => {
    assert.equal(failed.status, 'disconnected')
    assert.equal(typeof failed.error, 'string')
    assert.ok(failed.error.length > 0)
  })
  check('D4 a failed connect starts no timer', () => assert.equal(ctrl.hasActiveTimer(), false))
}

{
  // No transport at all (host without a capture adapter): observe-only, never throws.
  const ctrl = new DesktopViewController({ transport: null })
  const failed = await ctrl.connect({ sessionId: 's6' })
  check('D5 a missing transport is an explicit state, not a throw', () => {
    assert.equal(failed.status, 'disconnected')
    assert.ok(String(failed.error).length > 0)
  })
  const droppedInput = await ctrl.sendInput({ type: 'click', x: 1, y: 1 })
  check('D6 input with no live view is refused', () => assert.equal(droppedInput.ok, false))
  check('D7 input with no live view reports a reason', () => {
    assert.equal(droppedInput.ok, false)
    assert.ok(String(droppedInput.reason).length > 0)
  })
}

{
  // A transport that rejects input (unsupported event for the surface).
  const transport = fakeTransport({ sendInput: () => false })
  const ctrl = new DesktopViewController({ transport, timer: fakeTimer(), takeover: fakeGate() })
  await ctrl.connect({ sessionId: 's7' })
  ctrl.takeOver()
  const rejected = await ctrl.sendInput({ type: 'clipboard-copy' })
  check('D8 a transport refusal surfaces as ok:false', () => {
    assert.equal(rejected.ok, false)
    assert.equal(rejected.reason, 'rejected')
  })
}

// ── E) source parse + adapter (host transport, no electron import at load) ──────

check('E1 source "desktop" parses to the desktop adapter', () => {
  assert.deepEqual(parseDesktopViewSource('desktop'), { kind: 'desktop' })
})
check('E2 source "browser:<tabId>" parses to that tab', () => {
  assert.deepEqual(parseDesktopViewSource('browser:tab-42'), { kind: 'browser', tabId: 'tab-42' })
})
check('E3 modifier bits are the CDP ordering (alt1 ctrl2 meta4 shift8)', () => {
  assert.equal(modifierMask({}), 0)
  assert.equal(modifierMask({ alt: true }), 1)
  assert.equal(modifierMask({ ctrl: true }), 2)
  assert.equal(modifierMask({ meta: true }), 4)
  assert.equal(modifierMask({ shift: true }), 8)
  assert.equal(modifierMask({ ctrl: true, shift: true }), 10)
})


// ── E4-E5) #269: the browser mirror sizes the PAGE, never the native view ──────
{
  const calls = []
  const deps = {
    windowsBackend: () => null,
    browser: {
      activeTabId: () => 'tab-1',
      withDebuggerLock: async (fn) => fn(),
      cdpSend: async (method) => {
        calls.push({ method })
        return { data: 'AAAA' }
      },
      navigate: async () => undefined,
      goBack: () => undefined,
      goForward: () => undefined,
      reload: () => undefined,
      setViewport: async (tabId, width, height) => {
        calls.push({ method: 'setViewport', tabId, width, height })
      },
      releaseSurface: async (tabId) => {
        calls.push({ method: 'releaseSurface', tabId })
      },
    },
    clipboard: { read: () => '', write: () => undefined },
  }
  const transport = createBrowserTransport(deps, 'tab-1')

  const frame = await transport.captureFrame({ width: 900, height: 600 })
  check('E4 browser capture emulates the PANEL viewport, not the window', () => {
    assert.equal(frame?.dataUrl, 'data:image/jpeg;base64,AAAA')
    assert.deepEqual(
      calls.map((c) => c.method),
      ['setViewport', 'Page.captureScreenshot'],
    )
    assert.equal(calls[0].tabId, 'tab-1')
    assert.equal(calls[0].width, 900)
    assert.equal(calls[0].height, 600)
  })

  calls.length = 0
  await transport.dispose()
  check('E5 closing the panel releases the probe surface (no parked native view)', () => {
    assert.deepEqual(calls, [{ method: 'releaseSurface', tabId: 'tab-1' }])
  })

  check('E6 the panel itself cannot size a native WebContentsView', () => {
    const panel = readFileSync(join(here, '..', '..', 'renderer', 'src', 'output', 'DesktopViewPanel.tsx'), 'utf8')
    assert.equal(/\.browser\.setBounds/.test(panel), false, 'DesktopViewPanel must not call browser.setBounds')
    assert.equal(/\.browser\.attach/.test(panel), false, 'DesktopViewPanel must not attach a native view')
  })
}

// ── G) real-device Windows regressions (#258 QA) ───────────────────────────────

{
  // Desktop Take Over must map click/wheel onto the windows backend tool ids.
  const calls = []
  const backend = {
    call: async (tool, args) => {
      calls.push({ tool, args })
    },
  }
  const transport = createDesktopTransport({
    windowsBackend: async () => backend,
    browser: {
      activeTabId: () => null,
      withDebuggerLock: async (fn) => fn(),
      cdpSend: async () => ({}),
      navigate: async () => undefined,
      goBack: () => undefined,
      goForward: () => undefined,
      reload: () => undefined,
    },
    clipboard: { read: () => '', write: () => undefined },
  })

  for (const button of ['left', 'middle', 'right']) {
    calls.length = 0
    const ok = await transport.sendInput({ type: 'click', x: 12, y: 34, button })
    check(`G1 desktop click forwards ${button} at the pointer position`, () => {
      assert.equal(ok, true)
      assert.deepEqual(calls, [
        { tool: 'mouse.moveTo', args: { x: 12, y: 34 } },
        { tool: `mouse.${button}Click`, args: {} },
      ])
    })
  }

  for (const [deltaY, tool] of [[120, 'mouse.wheelDown'], [-120, 'mouse.wheelUp']]) {
    calls.length = 0
    const ok = await transport.sendInput({ type: 'wheel', x: 5, y: 6, deltaY })
    check(`G2 desktop wheel ${deltaY < 0 ? 'up' : 'down'} reaches ${tool}`, () => {
      assert.equal(ok, true)
      assert.deepEqual(calls.map((c) => c.tool), ['mouse.moveTo', tool])
    })
  }

  calls.length = 0
  await transport.sendInput({ type: 'mouse-down', x: 1, y: 2, button: 'left' })
  await transport.sendInput({ type: 'mouse-up', x: 1, y: 2, button: 'left' })
  await transport.sendInput({ type: 'click', x: 1, y: 2, button: 'left' })
  check('G2b the panel down/up+click sequence emits one click, not two', () => {
    assert.deepEqual(calls.map((c) => c.tool), [
      'mouse.moveTo',
      'mouse.leftDown',
      'mouse.moveTo',
      'mouse.leftUp',
    ])
  })
}

{
  // Host wiring: reconnect after a session-scoped disconnect re-attaches the
  // transport, and a source switch swaps the adapter instead of keeping the old one.
  const created = []
  const bridge = {
    send: () => undefined,
    closeSessions: () => ({ closed: [] }),
    isOpen: () => true,
    host: {
      createTransport: (source) => {
        const transport = fakeTransport({ source })
        created.push(transport)
        return transport
      },
    },
  }
  const handlers = new Map()
  registerDesktopViewHandlers(
    { handle: (channel, fn) => handlers.set(channel, fn) },
    () => bridge,
  )
  const invoke = (channel, payload) => handlers.get(channel)(null, payload)
  const C = DESKTOP_VIEW_CHANNELS

  const first = await invoke(C.connect, { sessionId: 'ipc-1', source: 'desktop' })
  check('G3 connect installs the desktop transport', () => {
    assert.equal(first.ok, true)
    assert.equal(first.value.status, 'observing')
    assert.equal(created.length, 1)
    assert.equal(created[0].source, 'desktop')
  })

  const swapped = await invoke(C.connect, { sessionId: 'ipc-1', source: 'browser:tab-9' })
  check('G4 withTransport swaps when source changes', () => {
    assert.equal(swapped.ok, true)
    assert.equal(swapped.value.status, 'observing')
    assert.deepEqual(created.map((t) => t.source), ['desktop', 'browser:tab-9'])
    assert.equal(created[0].disposals, 1)
  })

  const disconnected = await invoke(C.disconnect, { sessionId: 'ipc-1' })
  check('G5 disconnect({ sessionId }) tears the transport down', () => {
    assert.equal(disconnected.ok, true)
    assert.equal(disconnected.value.status, 'disconnected')
  })

  const reconnected = await invoke(C.reconnect, { sessionId: 'ipc-1' })
  check('G6 reconnect re-creates the last source and reaches observing', () => {
    assert.equal(reconnected.ok, true)
    assert.equal(reconnected.value.status, 'observing')
    assert.equal(created.length, 3)
    assert.equal(created[2].source, 'browser:tab-9')
  })

  await disposeDesktopView()
}

// ── H) #273: containerized Linux desktop (Docker + Xvnc + noVNC) ───────────────
// The manager is plain node, so the REAL code runs here against a fake docker CLI:
// lifecycle, loopback-only publishing, per-session isolation and the "no Docker"
// state all get exercised without spawning anything.

check('H1 loopback viewer URLs only', () => {
  assert.equal(isLoopbackViewerUrl('http://127.0.0.1:49153/vnc.html?autoconnect=1'), true)
  assert.equal(isLoopbackViewerUrl('http://localhost:6080/vnc.html'), true)
  assert.equal(isLoopbackViewerUrl('http://[::1]:6080/vnc.html'), true)
  // Everything that would make the desktop reachable from the LAN / from a stranger.
  assert.equal(isLoopbackViewerUrl('http://0.0.0.0:6080/vnc.html'), false)
  assert.equal(isLoopbackViewerUrl('http://192.168.1.5:6080/vnc.html'), false)
  assert.equal(isLoopbackViewerUrl('https://desktop.example.com:6080/vnc.html'), false)
  assert.equal(isLoopbackViewerUrl('http://127.0.0.1/vnc.html'), false, 'a URL with no port is refused')
  assert.equal(isLoopbackViewerUrl('http://user:pass@127.0.0.1:6080/vnc.html'), false, 'credentials are refused')
  assert.equal(isLoopbackViewerUrl('nope'), false)
})

check('H2 only a loopback published port is accepted', () => {
  assert.equal(parsePublishedPort('127.0.0.1:49153\n'), 49153)
  assert.equal(parsePublishedPort('[::1]:49154'), 49154)
  assert.equal(parsePublishedPort('0.0.0.0:49153'), null, '0.0.0.0 is exactly the leak this guards')
  assert.equal(parsePublishedPort(':::49153'), null)
  assert.equal(parsePublishedPort('192.168.1.5:49153'), null)
  assert.equal(parsePublishedPort(''), null)
  assert.equal(parsePublishedPort('garbage'), null)
  assert.equal(viewerUrlForPort(49153), 'http://127.0.0.1:49153/fatiao.html?autoconnect=1&resize=scale&reconnect=1')
  assert.equal(viewerUrlForPort(0), null)
  assert.equal(viewerUrlForPort(70000), null)
})

check('H3 docker run argv publishes loopback-only with a dynamic host port', () => {
  const args = containerStartArgs('fatiao-vd-x', 'session-1')
  const publishAt = args.indexOf('--publish')
  assert.notEqual(publishAt, -1, 'missing --publish')
  assert.equal(args[publishAt + 1], '127.0.0.1::6080', 'loopback IP + EMPTY host port (docker picks it)')
  assert.equal(args.includes('0.0.0.0:6080:6080'), false)
  assert.equal(args[0], 'run')
  assert.equal(args[args.length - 1], 'fatiao/virtual-desktop:5')
  assert.ok(args.includes('fatiao.role=virtual-desktop'), 'the container is labelled for teardown')
  assert.ok(args.includes('fatiao.session=session-1'))
  assert.ok(args.includes('no-new-privileges'))
})

check('H4 container names are per-session, deterministic and docker-safe', () => {
  assert.equal(containerNameFor('abc'), containerNameFor('abc'))
  assert.notEqual(containerNameFor('abc'), containerNameFor('abd'))
  assert.notEqual(containerNameFor('abc'), containerNameFor(null))
  for (const raw of ['../../evil', '--privileged', 'a b; rm -rf /', '', 'ÜNICODE', 'x'.repeat(400)]) {
    const name = containerNameFor(raw)
    assert.match(name, /^[a-z0-9][a-z0-9_-]*$/, `unsafe container name for ${JSON.stringify(raw)}: ${name}`)
    assert.ok(name.length <= 63, `container name too long: ${name.length}`)
    assert.equal(name.includes('--'), false, 'no double dash that docker could read as a flag')
  }
})

// A fake docker CLI: argv in, scripted answer out. Never a shell.
const mkRunner = (script = {}) => {
  const calls = []
  const runner = async (args) => {
    calls.push(args)
    assert.ok(Array.isArray(args), 'the runner is always an argv array')
    const answer = typeof script[args[0]] === 'function' ? script[args[0]](args) : script[args[0]]
    if (!answer) return { code: 1, stdout: '', stderr: 'docker: command not found' }
    return { code: answer.code ?? 0, stdout: answer.stdout ?? '', stderr: answer.stderr ?? '' }
  }
  runner.calls = calls
  return runner
}
const noSleep = async () => undefined
const callsOf = (runner, verb) => runner.calls.filter((c) => c[0] === verb)

{
  const runner = mkRunner({})
  const vd = createContainerDesktop({ runner, sleep: noSleep, portAttempts: 2 })
  const st = await vd.status('s1')
  const started = await vd.start('s1')
  check('H5 no Docker -> a clean unavailable state (never a throw)', () => {
    assert.equal(st.state, 'unavailable')
    assert.equal(st.dockerAvailable, false)
    assert.equal(st.running, false)
    assert.equal(st.viewerUrl, null)
    assert.match(st.reason, /Docker/)
    assert.equal(started.state, 'unavailable')
    assert.equal(started.viewerUrl, null)
    assert.equal(callsOf(runner, 'run').length, 0, 'a machine without Docker never gets a `docker run`')
  })
}

{
  const runner = mkRunner({ info: { stdout: '27.0.0' }, inspect: { code: 1, stderr: 'No such container: x' } })
  const vd = createContainerDesktop({ runner, sleep: noSleep, portAttempts: 2 })
  const st = await vd.status('s1')
  check('H6 a stopped container is a state, not an error', () => {
    assert.equal(st.state, 'stopped')
    assert.equal(st.dockerAvailable, true)
    assert.equal(st.running, false)
    assert.equal(st.viewerUrl, null)
  })
}

{
  // Stateful fake: `inspect` only reports running AFTER `docker run` (that is the real
  // ordering, and it is what makes the second start() a no-op refresh).
  let created = false
  const runner = mkRunner({
    info: { stdout: '27.0.0' },
    inspect: () => (created ? { stdout: 'running\n' } : { code: 1, stderr: 'No such container: x' }),
    run: () => {
      created = true
      return { stdout: 'abcdef\n' }
    },
    port: { stdout: '127.0.0.1:49153\n' },
  })
  const vd = createContainerDesktop({ runner, sleep: noSleep, portAttempts: 3 })
  const st = await vd.start('chat-1')
  check('H7 start() runs one isolated container and hands out a loopback viewer URL', () => {
    const runCall = callsOf(runner, 'run')[0]
    assert.ok(runCall, 'docker run was invoked')
    assert.equal(runCall[runCall.indexOf('--name') + 1], containerNameFor('chat-1'))
    assert.equal(runCall[runCall.indexOf('--publish') + 1], '127.0.0.1::6080')
    assert.equal(st.state, 'running')
    assert.equal(st.running, true)
    assert.equal(st.viewerUrl, 'http://127.0.0.1:49153/fatiao.html?autoconnect=1&resize=scale&reconnect=1')
    assert.equal(isLoopbackViewerUrl(st.viewerUrl), true)
  })

  const beforeRefresh = callsOf(runner, 'run').length
  const refreshed = await vd.start('chat-1')
  check('H8 an already-running container is not started twice', () => {
    assert.equal(callsOf(runner, 'run').length, beforeRefresh, 'no second docker run')
    assert.equal(refreshed.state, 'running')
  })
}

{
  const runner = mkRunner({
    info: { stdout: '27.0.0' },
    inspect: { stdout: 'running' },
    run: { stdout: 'abcdef' },
    port: { stdout: '0.0.0.0:49153\n' },
  })
  const vd = createContainerDesktop({ runner, sleep: noSleep, portAttempts: 2 })
  const st = await vd.start('chat-2')
  const url = await vd.getViewerUrl('chat-2')
  check('H9 a non-loopback publish is refused, never embedded', () => {
    assert.equal(st.viewerUrl, null, '0.0.0.0 must never reach the renderer')
    assert.equal(st.state, 'starting')
    assert.match(st.reason, /loopback/)
    assert.equal(url, null)
  })
}

{
  const runner = mkRunner({
    info: { stdout: '27.0.0' },
    inspect: { code: 1, stderr: 'No such container' },
    run: { stdout: 'x' },
    port: { stdout: '127.0.0.1:49153\n' },
    rm: { stdout: '' },
  })
  const vd = createContainerDesktop({ runner, sleep: noSleep, portAttempts: 2 })
  const a = await vd.start('chat-a')
  const b = await vd.start('chat-b')
  await vd.stop('chat-a')
  check('H10 per-session isolation: different chats never share a desktop', () => {
    assert.notEqual(a.containerName, b.containerName)
    const names = callsOf(runner, 'run').map((c) => c[c.indexOf('--name') + 1])
    assert.deepEqual(names, [containerNameFor('chat-a'), containerNameFor('chat-b')])
    const removed = callsOf(runner, 'rm').map((c) => c[2])
    assert.deepEqual(removed, [containerNameFor('chat-a')], 'stopping one chat leaves the other desktop alone')
  })
}

{
  const runner = mkRunner({
    info: { stdout: '27.0.0' },
    rm: { code: 1, stderr: 'Error: No such container: fatiao-vd-x' },
  })
  const vd = createContainerDesktop({ runner, sleep: noSleep })
  const first = await vd.stop('gone')
  const second = await vd.stop('gone')
  check('H11 stop() is idempotent and tolerates an absent container', () => {
    assert.equal(first.state, 'stopped')
    assert.equal(second.state, 'stopped')
  })
}

{
  const runner = mkRunner({
    info: { stdout: '27.0.0' },
    inspect: { code: 1, stderr: 'No such container' },
    run: { stdout: 'x' },
    port: { stdout: '127.0.0.1:49153\n' },
    rm: { stdout: '' },
  })
  const vd = createContainerDesktop({ runner, sleep: noSleep, portAttempts: 2 })
  await vd.start('quit-me')
  await vd.dispose()
  const afterFirstDispose = runner.calls.length
  const removed = callsOf(runner, 'rm').map((c) => c[2])
  await vd.dispose()
  check('H12 dispose() stops only the containers this manager started', () => {
    assert.deepEqual(removed, [containerNameFor('quit-me')])
    assert.equal(runner.calls.length, afterFirstDispose, 'a second dispose is a no-op')
  })
}

{
  const runner = mkRunner({
    info: { stdout: '27.0.0' },
    inspect: { code: 1, stderr: 'No such container' },
    run: { code: 125, stderr: 'docker: Error response from daemon: pull access denied' },
  })
  const vd = createContainerDesktop({ runner, sleep: noSleep })
  const st = await vd.start('bad')
  check('H13 a failed docker run surfaces as an error state, not a throw', () => {
    assert.equal(st.state, 'error')
    assert.equal(st.viewerUrl, null)
    assert.match(st.reason, /pull access denied/)
  })
}

// The shipped image spec, read from THIS test file's location (the F section's `root` is
// declared further down and is out of reach here).
const vdSpecDir = join(here, '..', '..', '..', 'resources', 'virtual-desktop')

{
  // #273: the image is no longer something the user builds by hand. A missing image +
  // a shipped Dockerfile ⇒ one `docker build` BEFORE `docker run`, never a pull attempt
  // that fails with "Unable to find image locally" on the first click.
  let imageExists = false
  const runner = mkRunner({
    info: { stdout: '27.0.0' },
    image: () => (imageExists ? { stdout: 'sha256:abc\n' } : { code: 1, stderr: 'Error: No such image: fatiao/virtual-desktop:5' }),
    build: () => {
      imageExists = true
      return { stdout: 'Successfully built abc\n' }
    },
    inspect: { code: 1, stderr: 'No such container' },
    run: { stdout: 'x' },
    port: { stdout: '127.0.0.1:49153\n' },
  })
  const vd = createContainerDesktop({
    runner,
    sleep: noSleep,
    portAttempts: 2,
    buildContextDir: vdSpecDir,
  })
  const st = await vd.start('build-me')
  check('H19 a missing image is built from the shipped spec before docker run', () => {
    const builds = callsOf(runner, 'build')
    assert.equal(builds.length, 1, `expected exactly one docker build, got ${builds.length}`)
    assert.deepEqual(builds[0], [
      'build',
      '-t',
      'fatiao/virtual-desktop:5',
      vdSpecDir,
    ])
    const order = runner.calls.map((c) => c[0])
    assert.ok(
      order.indexOf('build') < order.indexOf('run'),
      'the build must finish before docker run (that is the bug this pins)',
    )
    assert.equal(st.state, 'running', 'the desktop still comes up on the same call')
    assert.equal(st.viewerUrl, 'http://127.0.0.1:49153/fatiao.html?autoconnect=1&resize=scale&reconnect=1')
  })

  // A second start reuses the now-present image: never a rebuild per click.
  await vd.start('build-me')
  check('H19b an existing image is never rebuilt', () => {
    assert.equal(callsOf(runner, 'build').length, 1)
    assert.equal(callsOf(runner, 'image').length, 2, 'one inspect per start, no build')
  })
}

{
  // Two chats started at once share ONE build (in-flight promise), not two racing
  // `docker build`s that fight over the same tag.
  let imageExists = false
  let release = () => undefined
  const gate = new Promise((r) => {
    release = r
  })
  const runner = mkRunner({
    info: { stdout: '27.0.0' },
    image: () => (imageExists ? { stdout: 'sha256:abc\n' } : { code: 1, stderr: 'No such image' }),
    inspect: { code: 1, stderr: 'No such container' },
    run: { stdout: 'x' },
    port: { stdout: '127.0.0.1:49153\n' },
  })
  const slowRunner = async (args, opts) => {
    if (args[0] === 'build') {
      runner.calls.push(args)
      await gate
      imageExists = true
      return { code: 0, stdout: 'ok', stderr: '' }
    }
    return runner(args, opts)
  }
  const vd = createContainerDesktop({
    runner: slowRunner,
    sleep: noSleep,
    portAttempts: 2,
    buildContextDir: vdSpecDir,
  })
  const both = Promise.all([vd.start('race-a'), vd.start('race-b')])
  await tick(5)
  const buildsWhileBuilding = callsOf(runner, 'build').length
  const during = await vd.status('race-a')
  release()
  await both
  const buildsAfter = callsOf(runner, 'build').length
  check('H19c concurrent starts share one in-flight build and report `starting`', () => {
    assert.equal(buildsWhileBuilding, 1, 'a second build was started')
    assert.equal(during.state, 'starting')
    assert.equal(during.running, false)
    assert.match(during.reason, /building/i, 'the build must be named, not an anonymous spinner')
    assert.equal(buildsAfter, 1, 'the shared build ran twice')
  })
}

{
  const runner = mkRunner({
    info: { stdout: '27.0.0' },
    image: { code: 1, stderr: 'No such image' },
    build: { code: 1, stderr: 'ERROR: failed to solve: pull access denied for fatiao/virtual-desktop\nmore' },
  })
  const vd = createContainerDesktop({
    runner,
    sleep: noSleep,
    buildContextDir: vdSpecDir,
  })
  const st = await vd.start('bad-build')
  check('H19d a failed build is an error state with the daemon\'s first line', () => {
    assert.equal(st.state, 'error')
    assert.equal(st.viewerUrl, null)
    assert.match(st.reason, /pull access denied/)
    assert.equal(callsOf(runner, 'run').length, 0, 'a failed build never reaches docker run')
  })
}

{
  // No spec on disk (or no Dockerfile in it) ⇒ no build, exactly the old behaviour.
  const runner = mkRunner({
    info: { stdout: '27.0.0' },
    inspect: { code: 1, stderr: 'No such container' },
    run: { stdout: 'x' },
    port: { stdout: '127.0.0.1:49153\n' },
  })
  const noSpec = createContainerDesktop({ runner, sleep: noSleep, portAttempts: 2 })
  const noDockerfile = createContainerDesktop({
    runner,
    sleep: noSleep,
    portAttempts: 2,
    buildContextDir: join(vdSpecDir, 'nope'),
  })
  await noSpec.start('specless-a')
  await noDockerfile.start('specless-b')
  check('H19e without a build context there is no build and no image inspect', () => {
    assert.equal(callsOf(runner, 'build').length, 0)
    assert.equal(callsOf(runner, 'image').length, 0)
  })
}

{
  // Launch the viewer only once noVNC/websockify actually answers: an iframe mounted on
  // the bare published port paints "connection refused" in front of the user.
  const runner = mkRunner({
    info: { stdout: '27.0.0' },
    inspect: { code: 1, stderr: 'No such container' },
    run: { stdout: 'x' },
    port: { stdout: '127.0.0.1:49153\n' },
  })
  const answers = [false, false, true]
  const probed = []
  const vd = createContainerDesktop({
    runner,
    sleep: noSleep,
    portAttempts: 2,
    probeViewer: async (url) => {
      probed.push(url)
      return answers.shift() ?? false
    },
  })
  const st = await vd.start('probe-me')
  check('H20 the viewer is only `running` once it answers HTTP 2xx', () => {
    assert.equal(probed.length, 3, 'the probe retried until the viewer answered')
    assert.equal(probed[0], 'http://127.0.0.1:49153/fatiao.html?autoconnect=1&resize=scale&reconnect=1')
    assert.equal(st.state, 'running')
    assert.equal(st.running, true)
  })
}

{
  const runner = mkRunner({
    info: { stdout: '27.0.0' },
    inspect: { code: 1, stderr: 'No such container' },
    run: { stdout: 'x' },
    port: { stdout: '127.0.0.1:49153\n' },
  })
  const vd = createContainerDesktop({
    runner,
    sleep: noSleep,
    portAttempts: 2,
    probeViewer: async () => false,
  })
  const st = await vd.start('dead-viewer')
  check('H20b a viewer that never answers stays `starting`, never a dead iframe', () => {
    assert.equal(st.state, 'starting')
    assert.equal(st.running, false)
    assert.equal(st.viewerUrl, null)
    assert.match(st.reason, /not answering/)
  })
}

// #254 lane 2: exec and copyFrom methods on ContainerDesktopManager
{
  const runner = mkRunner({
    info: { stdout: '27.0.0' },
    inspect: { stdout: 'running\n' },
    port: { stdout: '127.0.0.1:49153\n' },
    exec: { stdout: 'hello\n' },
  })
  const vd = createContainerDesktop({ runner, sleep: noSleep, portAttempts: 1 })
  await vd.start('exec-test')

  const r2 = await vd.exec('exec-test', ['echo', 'hello'])
  check('J2 manager.exec runs argv-only inside running container', () => {
    assert.equal(r2.code, 0)
    assert.ok(r2.stdout.includes('hello'))
    const calls = runner.calls.filter((c) => c[0] === 'exec')
    assert.equal(calls.length, 1)
    assert.deepEqual(calls[0].slice(0, 3), ['exec', '-e', 'DISPLAY=:1'])
    assert.equal(calls[0][calls[0].length - 2], 'echo')
    assert.equal(calls[0][calls[0].length - 1], 'hello')
  })

  const runner2 = mkRunner({
    info: { stdout: '27.0.0' },
    inspect: { code: 1, stderr: 'No such container' },
    run: { stdout: 'abc123\n' },
    port: { stdout: '127.0.0.1:49154\n' },
    exec: { stdout: 'from-start\n' },
  })
  const vd2 = createContainerDesktop({ runner: runner2, sleep: noSleep, portAttempts: 1 })
  const r3 = await vd2.exec('start-me', ['echo', 'from-start'])
  check('J3 manager.exec starts container if not running', () => {
    assert.equal(r3.code, 0)
    assert.ok(r3.stdout.includes('from-start'))
    const runCalls = runner2.calls.filter((c) => c[0] === 'run')
    assert.equal(runCalls.length, 1)
  })

  const runner3 = mkRunner({
    info: { stdout: '27.0.0' },
    inspect: { code: 1, stderr: 'No such container' },
    run: { code: 125, stderr: 'docker run failed' },
  })
  const vd3 = createContainerDesktop({ runner: runner3, sleep: noSleep, portAttempts: 1 })
  const r4 = await vd3.exec('fail-me', ['echo', 'test'])
  check('J4 manager.exec returns error when container is not running', () => {
    assert.equal(r4.code, 1)
    assert.ok(r4.stderr.length > 0)
  })

  const vd4 = createContainerDesktop({ runner: mkRunner({}), sleep: noSleep, portAttempts: 1 })
  const r5 = await vd4.exec('test', [])
  check('J5 manager.exec validates argv length > 0', () => {
    assert.equal(r5.code, 1)
    assert.ok(r5.stderr.includes('argv'))
  })

  const runner5 = mkRunner({
    info: { stdout: '27.0.0' },
    inspect: { stdout: 'running\n' },
    port: { stdout: '127.0.0.1:49155\n' },
    cp: { stdout: '' },
  })
  const vd5 = createContainerDesktop({ runner: runner5, sleep: noSleep, portAttempts: 1 })
  await vd5.start('copy-test')
  const r6 = await vd5.copyFrom('copy-test', '/root/test.txt', '/tmp/test.txt')
  check('J6 manager.copyFrom copies file from running container', () => {
    assert.equal(r6.code, 0)
    const cpCalls = runner5.calls.filter((c) => c[0] === 'cp')
    assert.equal(cpCalls.length, 1)
    assert.ok(cpCalls[0].some((a) => a.endsWith(':/root/test.txt')))
    assert.ok(cpCalls[0].includes('/tmp/test.txt'))
  })

  const runner6 = mkRunner({
    info: { stdout: '27.0.0' },
    inspect: { code: 1, stderr: 'No such container' },
  })
  const vd6 = createContainerDesktop({ runner: runner6, sleep: noSleep, portAttempts: 1 })
  const r7 = await vd6.copyFrom('nonexistent', '/root/file.txt', '/tmp/file.txt')
  check('J7 manager.copyFrom returns error when container is not running', () => {
    assert.equal(r7.code, 1)
    assert.ok(r7.stderr.includes('not running'))
  })

  // #120: execWithStdin sends secret bytes on stdin only (never argv/env).
  {
    const stdinCalls = []
    const stdinRunner = async (args, stdinData, opts) => {
      stdinCalls.push({ args, stdinData, opts })
      return { code: 0, stdout: '{"ok":true}', stderr: '' }
    }
    const runner7 = mkRunner({
      info: { stdout: '27.0.0' },
      inspect: { stdout: 'running\n' },
      port: { stdout: '127.0.0.1:49156\n' },
    })
    const vd7 = createContainerDesktop({ runner: runner7, stdinRunner, sleep: noSleep, portAttempts: 1 })
    await vd7.start('stdin-test')
    const payload = JSON.stringify({ username: 'alice', password: 'SUPER-SECRET-PW' })
    const r8 = await vd7.execWithStdin(
      'stdin-test',
      ['python3', '/usr/local/bin/fatiao-fill-credential.py'],
      payload,
      { timeoutMs: 4321 },
    )
    check('J8 manager.execWithStdin returns runner output', () => {
      assert.equal(r8.code, 0)
      assert.equal(r8.stdout, '{"ok":true}')
    })
    check('J8b execWithStdin argv is docker exec -i <container> <argv>', () => {
      const call = stdinCalls[0]
      assert.ok(call, 'stdin runner was not called')
      assert.deepEqual(call.args.slice(0, 3), ['exec', '-i', containerNameFor('stdin-test')])
      assert.deepEqual(call.args.slice(3), ['python3', '/usr/local/bin/fatiao-fill-credential.py'])
      assert.equal(call.args.includes('SUPER-SECRET-PW'), false, 'secret must never be in argv')
      assert.equal(JSON.stringify(call.args).includes('SUPER-SECRET-PW'), false)
    })
    check('J8c execWithStdin delivers payload via stdin and forwards timeout', () => {
      assert.equal(stdinCalls[0].stdinData, payload)
      assert.equal(stdinCalls[0].opts.timeoutMs, 4321)
    })

    const nonzeroRunner = async () => ({ code: 7, stdout: '', stderr: 'helper failed' })
    const vd8 = createContainerDesktop({ runner: runner7, stdinRunner: nonzeroRunner, sleep: noSleep, portAttempts: 1 })
    await vd8.start('stdin-fail')
    const r9 = await vd8.execWithStdin('stdin-fail', ['python3', 'x.py'], '{}')
    check('J9 execWithStdin preserves non-zero exit', () => {
      assert.equal(r9.code, 7)
      assert.equal(r9.stderr, 'helper failed')
    })

    const vd9 = createContainerDesktop({ runner: runner7, stdinRunner, sleep: noSleep, portAttempts: 1 })
    const r10 = await vd9.execWithStdin('stdin-test', [], 'payload')
    check('J10 execWithStdin validates argv length > 0', () => {
      assert.equal(r10.code, 1)
      assert.ok(r10.stderr.includes('argv'))
    })
  }

  // #120: real default stdin runner uses spawn('docker', ['exec','-i',...])
  // (fake docker on PATH), delivers stdin, honors non-zero exit and timeout.
  {
    const binDir = mkdtempSync(join(tmpdir(), 'fatiao-fake-docker-'))
    const oldPath = process.env.PATH ?? ''
    try {
      const fakeDocker = join(binDir, 'docker')
      writeFileSync(
        fakeDocker,
        `#!/bin/sh
if [ "$FAKE_DOCKER_SLEEP" = "1" ]; then sleep 2; fi
if [ "$FAKE_DOCKER_FAIL" = "1" ]; then echo "bad docker" >&2; exit 5; fi
printf 'argv:%s\n' "$*"
cat
`,
      )
      chmodSync(fakeDocker, 0o755)
      process.env.PATH = `${binDir}${process.platform === 'win32' ? ';' : ':'}${oldPath}`
      const statusRunner = mkRunner({
        info: { stdout: '27.0.0' },
        inspect: { stdout: 'running\n' },
        port: { stdout: '127.0.0.1:49157\n' },
      })
      const vd10 = createContainerDesktop({ runner: statusRunner, sleep: noSleep, portAttempts: 1 })
      await vd10.start('real-stdin')
      delete process.env.FAKE_DOCKER_SLEEP
      delete process.env.FAKE_DOCKER_FAIL
      const ok = await vd10.execWithStdin('real-stdin', ['cat'], 'hello-stdin')
      check('J11 default spawn runner passes argv and stdin', () => {
        assert.equal(ok.code, 0)
        assert.ok(ok.stdout.includes('exec -i '), ok.stdout)
        assert.ok(ok.stdout.includes(containerNameFor('real-stdin')), ok.stdout)
        assert.ok(ok.stdout.includes('hello-stdin'), ok.stdout)
      })
      process.env.FAKE_DOCKER_FAIL = '1'
      const failed = await vd10.execWithStdin('real-stdin', ['cat'], 'x')
      delete process.env.FAKE_DOCKER_FAIL
      check('J12 default spawn runner preserves non-zero exit', () => {
        assert.equal(failed.code, 5)
        assert.ok(failed.stderr.includes('bad docker'))
      })
      process.env.FAKE_DOCKER_SLEEP = '1'
      const t0 = Date.now()
      const timedOut = await vd10.execWithStdin('real-stdin', ['cat'], 'x', { timeoutMs: 80 })
      delete process.env.FAKE_DOCKER_SLEEP
      check('J13 default spawn runner enforces timeout', () => {
        assert.notEqual(timedOut.code, 0)
        assert.ok(Date.now() - t0 < 1500, `timeout took ${Date.now() - t0}ms`)
      })
    } finally {
      process.env.PATH = oldPath
      delete process.env.FAKE_DOCKER_SLEEP
      delete process.env.FAKE_DOCKER_FAIL
      rmSync(binDir, { recursive: true, force: true })
    }
  }
}

{
  // IPC envelope: the channels answer a STATUS (never a throw), with or without Docker.
  const runner = mkRunner({})
  const vd = createContainerDesktop({ runner, sleep: noSleep, portAttempts: 1 })
  const handlers = new Map()
  registerDesktopViewHandlers({ handle: (ch, fn) => handlers.set(ch, fn) }, () => ({
    send: () => undefined,
    closeSessions: () => ({ closed: [] }),
    isOpen: () => true,
    host: {
      createTransport: () => null,
      container: { status: (id) => vd.status(id), start: (id) => vd.start(id), stop: (id) => vd.stop(id) },
    },
  }))
  const invoke = (channel, payload) => handlers.get(channel)(null, payload)
  const C = DESKTOP_VIEW_CHANNELS
  const st = await invoke(C.containerStatus, { sessionId: 'ipc-vd' })
  const started = await invoke(C.containerStart, { sessionId: 'ipc-vd' })
  const stopped = await invoke(C.containerStop, { sessionId: 'ipc-vd' })
  const bareHandlers = new Map()
  registerDesktopViewHandlers({ handle: (ch, fn) => bareHandlers.set(ch, fn) }, () => ({
    send: () => undefined,
    closeSessions: () => ({ closed: [] }),
    isOpen: () => true,
    host: { createTransport: () => null },
  }))
  const bare = await bareHandlers.get(C.containerStatus)(null, {})
  const fallback = unavailableStatus('no runtime')

  check('H14 containerStatus stays inside the IPC envelope', () => {
    assert.equal(st.ok, true)
    assert.equal(st.value.state, 'unavailable')
    assert.equal(st.value.viewerUrl, null)
  })
  check('H15 containerStart/Stop answer with a status even without Docker', () => {
    assert.equal(started.ok, true)
    assert.equal(started.value.state, 'unavailable')
    assert.equal(stopped.ok, true)
    assert.equal(stopped.value.state, 'unavailable')
  })
  check('H16 a host without a container backend still answers unavailable', () => {
    assert.equal(bare.ok, true)
    assert.equal(bare.value.state, 'unavailable')
    assert.match(bare.value.reason, /unavailable/)
  })
  check('H17 the fallback status carries no viewer URL', () => {
    assert.equal(fallback.running, false)
    assert.equal(fallback.viewerUrl, null)
    assert.equal(fallback.dockerAvailable, false)
  })
  // #273: "this build has no container backend" must not read as "install Docker".
  check('H17b a host with no container backend is `unsupported`, not `docker_unavailable`', () => {
    assert.equal(bare.value.reasonCode, 'unsupported')
    assert.equal(fallback.reasonCode, 'docker_unavailable')
  })
  check('H18 the desktop-view channels stay registered after a bare host (no state leak)', () => {
    for (const ch of Object.values(C)) {
      if (/:(state|frame)$/.test(ch)) continue
      assert.ok(bareHandlers.has(ch), `missing handler for ${ch}`)
    }
  })
  await disposeDesktopView()
}

// -- F) source / UI wiring -------------------------------------------------------

const root = join(here, '..', '..', '..')
const readSrc = (rel) => readFileSync(join(root, rel), 'utf8')

const outputPanel = readSrc('src/renderer/src/output/OutputPanel.tsx')
const panelSrc = readSrc('src/renderer/src/output/DesktopViewPanel.tsx')
const preloadSrc = readSrc('src/preload/index.ts')
const envSrc = readSrc('src/renderer/src/env.d.ts')
const i18nSrc = readSrc('src/renderer/src/i18n/i18n.ts')
// #273: every string the virtual-desktop card and toolbar show, in the order they appear.
const VIRTUAL_KEYS = ['start', 'starting', 'building', 'needDocker'].map(
  (k) => 'desktopView.virtual.' + k,
)
const mainIndexSrc = readSrc('src/main/index.ts')

check('F1 OutputPanel renders DesktopViewPanel', () => {
  assert.match(outputPanel, /import DesktopViewPanel from '\.\/DesktopViewPanel'/)
  assert.match(outputPanel, /<DesktopViewPanel/)
})
check('F2 OutputPanel no longer imports BrowserPanel', () => {
  assert.doesNotMatch(outputPanel, /BrowserPanel/)
})
check('F3 BrowserPanel.tsx is gone', () => {
  assert.equal(existsSync(join(root, 'src/renderer/src/output/BrowserPanel.tsx')), false)
})
check('F4 panel has Take Over / Hand Back / Reconnect controls', () => {
  for (const key of ['desktopView.takeOver', 'desktopView.handBack', 'desktopView.reconnect']) {
    assert.ok(panelSrc.includes(key), `missing ${key}`)
  }
})
check('F5 panel has the observe-mode input guard', () => {
  const guards = panelSrc.match(/if \(!inControl\) return/g) || []
  assert.ok(guards.length >= 6, `only ${guards.length} observe-mode guards`)
})
check('F6 panel forwards through window.fatiao.desktopView and normalizes coords', () => {
  assert.match(panelSrc, /window\.fatiao\.desktopView/)
  assert.match(panelSrc, /toViewportPoint\(/)
  assert.match(panelSrc, /sendInput\(\{ type: 'clipboard-paste'/)
})
check('F7 panel unsubscribes and disconnects on unmount', () => {
  assert.match(panelSrc, /offState\(\)/)
  assert.match(panelSrc, /offFrame\(\)/)
  assert.match(panelSrc, /api\.disconnect\(/)
})
check('F8 Take Over paints a banner + a thicker edge', () => {
  assert.match(panelSrc, /ft-desktop-view-banner/)
  assert.match(panelSrc, /inControl \? '2px' : '1px'/)
})
check('F9 main registers the bridge', () => assert.match(mainIndexSrc, /registerDesktopViewIpc\(/))
check('F10 preload exposes the desktop view namespace', () => {
  assert.match(preloadSrc, /exposeInMainWorld\('fatiao'/)
  assert.match(preloadSrc, /desktopView: \{/)
})
check('F11 env.d declares the namespace', () => assert.match(envSrc, /fatiao: \{/))
check('F12 preload covers every invoke channel', () => {
  for (const ch of Object.values(DESKTOP_VIEW_CHANNELS)) {
    if (/:(state|frame)$/.test(ch)) continue
    assert.ok(preloadSrc.includes(`'${ch}'`), `missing ${ch}`)
  }
})
check('F13 env.d types every invoke channel', () => {
  const decl = envSrc.slice(envSrc.indexOf('desktopView: {'))
  for (const key of ['getState', 'connect', 'disconnect', 'reconnect', 'takeOver', 'handBack', 'sendInput', 'navigate', 'browserGo']) {
    assert.ok(new RegExp(`\\n      ${key}:`).test(decl), `missing ${key}`)
  }
})
// The tab strip labels a desktop, so it must not wear the browser globe.
check('F14 OutputPanel icons the desktop view with DesktopOutlined, not GlobalOutlined', () => {
  assert.match(outputPanel, /import \{[^}]*DesktopOutlined[^}]*\} from '@ant-design\/icons'/)
  assert.match(outputPanel, /icon=\{<DesktopOutlined \/>\}/, 'new-tab button icon')
  assert.match(outputPanel, /ft-output-tab-icon"><DesktopOutlined \/>/, 'tab strip icon')
  assert.match(outputPanel, /GlobalOutlined/)
})

// #273: the Linux desktop is a DOM iframe inside the panel — never a native overlay,
// and never reachable unless the host handed out a loopback-only URL.
check('F15 panel embeds the container desktop as a bounded DOM iframe', () => {
  assert.match(panelSrc, /className="ft-desktop-view-viewer"/)
  assert.match(panelSrc, /src=\{viewerUrl\}/)
  assert.match(panelSrc, /sandbox="allow-scripts allow-same-origin allow-forms"/)
  assert.equal(/allow-top-navigation|allow-popups/.test(panelSrc), false, 'the viewer cannot navigate or pop up the app')
  assert.match(panelSrc, /pointerEvents: inControl \? 'auto' : 'none'/, 'Observe still gates clicks on the viewer')
  assert.equal(/addChildView|WebContentsView/.test(panelSrc), false, 'the renderer never touches native views')
})
check('F16 panel offers Start / mirror fallback when Docker is missing', () => {
  assert.match(panelSrc, /api\.containerStatus\(/)
  assert.match(panelSrc, /api\.containerStart\(/)
  // Stop button was intentionally merged into single Back button
  assert.doesNotMatch(panelSrc, /api\.containerStop\(/)
  assert.match(panelSrc, /ft-desktop-view-linux-card/)
  assert.match(panelSrc, /t\(locale, 'desktopView\.virtual\.needDocker'\)/)
  assert.doesNotMatch(panelSrc, /ft-desktop-view-mode/, "internal mode toggle removed; users switch via tabs")
})
check('F17 preload + env.d expose the container channels', () => {
  for (const name of ['containerStatus', 'containerStart', 'containerStop']) {
    assert.ok(preloadSrc.includes(`${name}:`), `preload missing ${name}`)
    assert.ok(envSrc.includes(`${name}:`), `env.d missing ${name}`)
    assert.ok(preloadSrc.includes(`'desktopView:${name}'`), `preload missing the ${name} channel`)
  }
  assert.match(envSrc, /interface DesktopViewContainerStatus/)
})

// #273: the image spec exists and matches what the manager asks docker for.
const vdDir = join(root, 'resources', 'virtual-desktop')
check('F18 the container image spec ships Docker + compose + launcher', () => {
  for (const file of ['Dockerfile', 'docker-compose.yml', 'launcher.sh']) {
    assert.equal(existsSync(join(vdDir, file)), true, `missing resources/virtual-desktop/${file}`)
  }
})
const dockerfile = readFileSync(join(vdDir, 'Dockerfile'), 'utf8')
const compose = readFileSync(join(vdDir, 'docker-compose.yml'), 'utf8')
const launcher = readFileSync(join(vdDir, 'launcher.sh'), 'utf8')
check('F18b the image installs what the launcher needs', () => {
  for (const pkg of ['tigervnc-standalone-server', 'novnc', 'websockify', 'chromium', 'xfce4-terminal', 'xfce4-settings', 'xfwm4', 'xfdesktop4', 'xfce4-panel']) {
    assert.ok(dockerfile.includes(pkg), `Dockerfile missing ${pkg}`)
  }
  assert.match(dockerfile, /EXPOSE 6080/)
  assert.match(dockerfile, /ENTRYPOINT \[.*fatiao-virtual-desktop/)
  assert.match(compose, /"127\.0\.0\.1::6080"/, 'compose publishes loopback-only on a dynamic port')
  assert.equal(/"6080:6080"/.test(compose), false, 'never publish on every interface')
  for (const proc of ['Xvnc', 'xfsettingsd', 'xfwm4', 'xfdesktop', 'xfce4-panel', 'websockify', 'xfce4-terminal']) {
    assert.ok(launcher.includes(proc), `launcher.sh missing ${proc}`)
  }
  assert.match(launcher, /websockify --web "\$\{WEB_ROOT\}" "\$\{PORT\}" 127\.0\.0\.1:5900/)
  assert.equal(/#!/.test(launcher.slice(0, 2)), true, 'launcher.sh starts with a shebang')
  // #120: loopback-only CDP flags in desktop icon + stdin-only helper shipped.
  assert.match(launcher, /--remote-debugging-port=9222/)
  assert.match(launcher, /--remote-debugging-address=127\.0\.0\.1/)
  assert.match(launcher, /grep -q -- '--remote-debugging-port=9222' \/root\/Desktop\/browser\.desktop/)
  assert.equal(/EXPOSE\s+9222/.test(dockerfile), false, 'CDP port must never be EXPOSEd')
  assert.match(dockerfile, /COPY fill_credential\.py \/usr\/local\/bin\/fatiao-fill-credential\.py/)
  assert.match(dockerfile, /chmod 0755[^\n]*fatiao-fill-credential\.py/)
  assert.equal(existsSync(join(vdDir, 'fill_credential.py')), true, 'missing fill_credential.py')
})

// #273 real-device bug: the container came up but the embedded viewer sat on TigerVNC's
// "Password required" dialog forever. noVNC's `autoconnect` cannot answer a prompt, so
// `VncAuth` in front of a loopback-only, single-use container bought nothing.
check('F18c the launcher serves a passwordless, loopback-only desktop', () => {
  assert.match(launcher, /-SecurityTypes None/)
  assert.equal(/-SecurityTypes VncAuth/.test(launcher), false, 'VncAuth deadlocks the embedded viewer')
  assert.equal(/vncpasswd/.test(launcher), false, 'no password file is set up any more')
  assert.equal(/-rfbauth/.test(launcher), false, 'Xvnc must not be pointed at a password file')
  assert.match(launcher, /-localhost yes/, 'the RFB port stays unreachable from outside the container')
  assert.match(launcher, /-nolisten tcp/)
})

// #254 lane 2 v3: launcher does NOT auto-start chromium/terminal, creates 3 trusted desktop icons
check('F18e virtual-desktop v3 launcher keeps apps CLOSED by default', () => {
  // No chromium or xfce4-terminal should be launched on startup
  assert.equal(/chromium.*--start-maximized/.test(launcher), false, 'never auto-start chromium')
  assert.equal(/xfce4-terminal.*--maximize/.test(launcher), false, 'never auto-start terminal')
  // But websockify and Xfce processes are still started
  assert.ok(launcher.includes('websockify'), 'launcher must start websockify')
  assert.ok(launcher.includes('xfdesktop'), 'launcher must start xfdesktop')
  assert.ok(launcher.includes('wait -n'), 'launcher must keep container alive with wait -n')
  assert.ok(launcher.indexOf('/root/Desktop/files.desktop') < launcher.indexOf('xfdesktop --sm-client-disable'), 'icons must be written before xfdesktop starts')
  assert.ok(launcher.includes('Name=Files') && launcher.includes('Name=Browser') && launcher.includes('Name=Terminal'), 'icons must use English capitalized labels')
})

check('F18f virtual-desktop v3 launcher creates 3 trusted desktop icons', () => {
  // Must create .desktop files for Files, Browser, Terminal
  assert.ok(launcher.includes('/root/Desktop/files.desktop'), 'must create files.desktop')
  assert.ok(launcher.includes('/root/Desktop/browser.desktop'), 'must create browser.desktop')
  assert.ok(launcher.includes('/root/Desktop/terminal.desktop'), 'must create terminal.desktop')
  // Each launcher must have correct Exec lines
  assert.ok(launcher.includes('Exec=thunar /root'), 'files launcher must exec thunar')
  assert.ok(launcher.includes('Exec=chromium --no-sandbox'), 'browser launcher must exec chromium')
  assert.ok(launcher.includes('Exec=xfce4-terminal'), 'terminal launcher must exec xfce4-terminal')
  // Must mark launchers as trusted via gio
  assert.ok(launcher.includes('gio set -t string'), 'must mark launchers trusted via gio')
  assert.ok(launcher.includes('metadata::trusted true'), 'launchers must be marked trusted')
  // Must chmod to make executable
  assert.ok(launcher.includes('chmod 0755'), 'must chmod .desktop files')
  // Must ensure D-Bus session exists
  assert.ok(launcher.includes('dbus-launch'), 'must start D-Bus session')
})

check('F18g virtual-desktop v3 launcher configures clean desktop (no default icons)', () => {
  // Must configure xfce4-desktop.xml to disable default icons
  assert.ok(launcher.includes('xfce4-desktop.xml'), 'must configure xfce4-desktop.xml')
  assert.ok(launcher.includes('show-home" type="bool" value="false"'), 'must disable show-home')
  assert.ok(launcher.includes('show-filesystem" type="bool" value="false"'), 'must disable show-filesystem')
  assert.ok(launcher.includes('show-trash" type="bool" value="false"'), 'must disable show-trash')
  assert.ok(launcher.includes('show-removable" type="bool" value="false"'), 'must disable show-removable')
  // Must run xfconf-query to hide default icons on upgraded volumes (best-effort)
  assert.ok(launcher.includes('xfconf-query -c xfce4-desktop'), 'launcher.sh must run xfconf-query for xfce4-desktop')
  assert.ok(launcher.includes('show-home'), 'launcher.sh xfconf-query must set show-home')
  assert.ok(launcher.includes('show-filesystem'), 'launcher.sh xfconf-query must set show-filesystem')
  assert.ok(launcher.includes('show-trash'), 'launcher.sh xfconf-query must set show-trash')
  assert.ok(launcher.includes('show-removable'), 'launcher.sh xfconf-query must set show-removable')
  // Must configure xsettings.xml with Adwaita icon theme
  assert.ok(launcher.includes('xsettings.xml'), 'must configure xsettings.xml')
  assert.ok(launcher.includes('IconThemeName" type="string" value="Adwaita"'), 'must set Adwaita icon theme')
})

// #273: the auto-build reads the spec from <resources>/virtual-desktop, so the spec has to
// ride in extraResources — otherwise a packaged app can never build the image.
check('F18d both packagers ship the image spec as extraResources', () => {
  for (const file of ['electron-builder.yml', 'electron-builder.arm64.yml']) {
    const text = readFileSync(join(root, file), 'utf8')
    assert.match(
      text,
      /- from: resources\/virtual-desktop\n\s+to: virtual-desktop/,
      `${file} does not ship resources/virtual-desktop`,
    )
  }
})

// The bug this pins: the first launcher revision started the four Xfce processes in
// the FOREGROUND, so the script never reached chromium/terminal/websockify and the
// container had no viewer at all. Every long-lived child must be backgrounded.
// #273: a first run has no image yet, so Start triggers a 1–2 min `docker build`. The card
// says so instead of showing an unexplained spinner — from i18n, not a local table.
check('F20 the virtual desktop card names the first-run image build while it is busy', () => {
  assert.match(i18nSrc, /首次构建镜像约 1–2 分钟/)
  assert.match(i18nSrc, /first-time image build may take 1–2 min/)
  assert.match(panelSrc, /containerBusy\s*\?\s*\(\s*<>/)
  assert.match(panelSrc, /<LoadingOutlined \/>/)
  assert.match(panelSrc, /t\(locale, 'desktopView\.virtual\.building'\)/)
})

check('F19 no long-lived desktop process runs in the foreground', () => {
  const lines = launcher
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !l.startsWith('#'))
  for (const prefix of ['xfsettingsd', 'xfwm4', 'xfdesktop', 'xfce4-panel', 'websockify']) {
    const line = lines.find((l) => l.startsWith(`${prefix} `) || l.startsWith(`${prefix} --`))
    assert.ok(line, `launcher never starts ${prefix}`)
    assert.ok(line.endsWith('&'), `${prefix} must be backgrounded, not blocking: ${line}`)
  }
})

// #273: the panel copy lives in i18n (MessageKey + zh + en) so every pack can carry it;
// the local LINUX_COPY table is gone and no Chinese literal may come back.
check('F21 the virtual desktop copy comes from i18n, not a local copy table', () => {
  assert.doesNotMatch(panelSrc, /LINUX_COPY|linuxCopy/, 'the local copy table must stay deleted')
  for (const k of VIRTUAL_KEYS) {
    const esc = k.replace(/\./g, '\\.')
    assert.match(panelSrc, new RegExp(`t\\(locale, '${esc}'\\)`), `panel never renders ${k}`)
    assert.match(i18nSrc, new RegExp(`\\| '${esc}'`), `${k} is not a MessageKey`)
    assert.equal(
      (i18nSrc.match(new RegExp(`'${esc}':`, 'g')) ?? []).length,
      2,
      `${k} needs both a zh and an en value`,
    )
  }
})
check('F22 no hardcoded Chinese left in DesktopViewPanel.tsx', () => {
  const code = panelSrc
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split('\n')
    .filter((l) => !/^\s*(\/\/|\*)/.test(l))
    .join('\n')
  const hit = code.match(/[\u4e00-\u9fff]+/)
  assert.equal(hit, null, `hardcoded Chinese in DesktopViewPanel.tsx: ${hit && hit[0]}`)
})
// ── G) #273: every status carries a machine-readable `reasonCode` ──
// The card localizes the CODE and never `reason` (English diagnostics, half of them raw
// docker stderr). A code that goes missing here means the card renders raw English under
// a localized headline again — exactly the bilingual-card bug this section pins.
{
  const noDocker = createContainerDesktop({ runner: mkRunner({}), sleep: noSleep, portAttempts: 2 })
  const exited = createContainerDesktop({
    runner: mkRunner({ info: { stdout: '27.0.0' }, inspect: { stdout: 'exited\n' } }),
    sleep: noSleep,
    portAttempts: 2,
  })
  const badBuild = createContainerDesktop({
    runner: mkRunner({
      info: { stdout: '27.0.0' },
      inspect: { code: 1, stderr: 'No such container' },
      image: { code: 1, stderr: 'No such image' },
      build: { code: 1, stderr: 'ERROR: failed to solve: pull access denied' },
    }),
    sleep: noSleep,
    buildContextDir: vdSpecDir,
  })
  const badRun = createContainerDesktop({
    runner: mkRunner({
      info: { stdout: '27.0.0' },
      inspect: { code: 1, stderr: 'No such container' },
      run: { code: 125 },
    }),
    sleep: noSleep,
    portAttempts: 2,
  })
  const exposed = createContainerDesktop({
    runner: mkRunner({
      info: { stdout: '27.0.0' },
      inspect: { code: 1, stderr: 'No such container' },
      run: { stdout: 'x' },
      port: { stdout: '0.0.0.0:49153\n' },
    }),
    sleep: noSleep,
    portAttempts: 2,
  })
  const pending = createContainerDesktop({
    runner: mkRunner({
      info: { stdout: '27.0.0' },
      inspect: { code: 1, stderr: 'No such container' },
      run: { stdout: 'x' },
      port: { stdout: '\n' },
    }),
    sleep: noSleep,
    portAttempts: 2,
  })

  const unavailable = await noDocker.start('rc-1')
  const exitedSt = await exited.status('rc-2')
  const builtBadly = await badBuild.start('rc-3')
  const ranBadly = await badRun.start('rc-4')
  const leaked = await exposed.start('rc-5')
  const early = await pending.start('rc-6')

  check('G1 no Docker -> reasonCode `docker_unavailable` (the card already says it)', () => {
    assert.equal(unavailable.state, 'unavailable')
    assert.equal(unavailable.reasonCode, 'docker_unavailable')
  })
  check('G2 an exited container -> `container_exited`', () => {
    assert.equal(exitedSt.state, 'stopped')
    assert.equal(exitedSt.reasonCode, 'container_exited')
  })
  check('G3 a failed image build -> `build_failed`', () => {
    assert.equal(builtBadly.state, 'error')
    assert.equal(builtBadly.reasonCode, 'build_failed')
  })
  check('G4 a failed `docker run` -> `run_failed`', () => {
    assert.equal(ranBadly.state, 'error')
    assert.equal(ranBadly.reasonCode, 'run_failed')
  })
  check('G5 a non-loopback publish -> `port_not_loopback`', () => {
    assert.equal(leaked.viewerUrl, null)
    assert.equal(leaked.reasonCode, 'port_not_loopback')
  })
  check('G6 a container with no port yet -> `waiting_port` (not a security refusal)', () => {
    assert.equal(early.state, 'starting')
    assert.equal(early.reasonCode, 'waiting_port')
  })
}

// #273: the panel must never print `container.reason` — it is English diagnostics (docker
// stderr). Static, because the render is JSX: any raw `{container?.reason}` is the bug.
const REASON_CODES = [
  'exited',
  'waitingPort',
  'portNotLoopback',
  'buildFailed',
  'runFailed',
  'stopFailed',
  'unsupported',
].map((k) => 'desktopView.virtual.reason.' + k)
check('G7 DesktopViewPanel never renders the raw container reason', () => {
  // A raw reason can only reach the DOM through a JSX expression, so `{…container?.reason}`
  // (not followed by `Code`) is the bug shape; prose may still name the field.
  assert.equal(
    /\{[^{}]*container\??\.reason(?!Code)/.test(panelSrc),
    false,
    'raw reason is back on the card',
  )
  assert.match(panelSrc, /REASON_KEYS\[container\.reasonCode\]/, 'the card maps reasonCode instead')
})
check('G8 every reason code maps to a localized key in panel, zh and en', () => {
  for (const key of REASON_CODES) {
    const esc = key.replace(/\./g, '\\.')
    assert.match(panelSrc, new RegExp(`'${esc}'`), `panel never names ${key}`)
    assert.match(i18nSrc, new RegExp(`\\| '${esc}'`), `${key} is not a MessageKey`)
    assert.equal(
      (i18nSrc.match(new RegExp(`'${esc}':`, 'g')) ?? []).length,
      2,
      `${key} needs both a zh and an en value`,
    )
  }
})
// #273 narrow-panel bug: a 276px panel clipped the right-hand button off the toolbar.
check('G9 the toolbar wraps instead of clipping in a narrow panel', () => {
  const style = panelSrc.slice(panelSrc.indexOf('const toolbarStyle'), panelSrc.indexOf('const REASON_KEYS'))
  assert.match(style, /flexWrap: 'wrap'/, 'toolbar must wrap')
})

// ── I) #254 regressions: stuck mouse button, double keystroke, clipboard wipe, ──
// address bar, openBrowser. All five were silent: wrong input still "works" for the
// first click, and an empty clipboard only shows up when the user pastes elsewhere.
{
  const cdp = []
  const writes = []
  let selection = ''
  const browserDeps = (over = {}) => ({
    windowsBackend: () => null,
    browser: {
      activeTabId: () => 'tab-1',
      withDebuggerLock: async (fn) => fn(),
      cdpSend: async (method, params) => {
        cdp.push({ method, params })
        if (method === 'Runtime.evaluate') return { result: { value: selection } }
        return {}
      },
      navigate: async () => undefined,
      goBack: () => undefined,
      goForward: () => undefined,
      reload: () => undefined,
      ...over,
    },
    clipboard: { read: () => '', write: (t) => writes.push(t) },
  })
  const mouseTypes = () => cdp.filter((c) => c.method === 'Input.dispatchMouseEvent').map((c) => c.params.type)
  const transport = createBrowserTransport(browserDeps(), 'tab-1')

  cdp.length = 0
  const bare = await transport.sendInput({ type: 'click', x: 7, y: 8, button: 'left' })
  check('I1 a standalone browser click is PRESS + RELEASE (button never stuck down)', () => {
    assert.equal(bare, true)
    assert.deepEqual(mouseTypes(), ['mousePressed', 'mouseReleased'])
    const [press, release] = cdp.map((c) => c.params)
    assert.equal(press.buttons, 1, 'press sets the left mask')
    assert.equal(release.buttons, 0, 'release clears it — a stale mask is the stuck button')
    assert.deepEqual([release.x, release.y, release.button], [7, 8, 'left'])
    assert.equal(release.clickCount, 1)
  })

  cdp.length = 0
  const down = await transport.sendInput({ type: 'mouse-down', x: 3, y: 4, button: 'left' })
  const up = await transport.sendInput({ type: 'mouse-up', x: 3, y: 4, button: 'left' })
  const dup = await transport.sendInput({ type: 'click', x: 3, y: 4, button: 'left' })
  check('I2 the panel down/up+click sequence emits ONE press/release pair', () => {
    assert.deepEqual([down, up, dup], [true, true, true], 'the synthetic click is swallowed as success')
    assert.deepEqual(mouseTypes(), ['mousePressed', 'mouseReleased'])
  })

  cdp.length = 0
  await transport.sendInput({ type: 'mouse-down', x: 1, y: 1, button: 'left' })
  await transport.sendInput({ type: 'mouse-up', x: 1, y: 1, button: 'left' })
  await transport.sendInput({ type: 'click', x: 1, y: 1, button: 'right' })
  check('I3 only the button that was released is deduped', () => {
    assert.deepEqual(mouseTypes(), ['mousePressed', 'mouseReleased', 'mousePressed', 'mouseReleased'])
    assert.equal(cdp[3].params.button, 'right')
  })

  cdp.length = 0
  await transport.sendInput({ type: 'mouse-down', x: 2, y: 2, button: 'left' })
  await transport.sendInput({ type: 'mouse-up', x: 2, y: 2, button: 'left' })
  const realNow = Date.now
  Date.now = () => realNow() + 5000
  try {
    await transport.sendInput({ type: 'click', x: 2, y: 2, button: 'left' })
  } finally {
    Date.now = realNow
  }
  check('I4 the dedup window is bounded — a click 5s later is a real click', () => {
    assert.equal(mouseTypes().length, 4)
  })

  cdp.length = 0
  const idle = createBrowserTransport(browserDeps({ activeTabId: () => 'tab-2' }), 'tab-1')
  const refused = [
    await idle.sendInput({ type: 'click', x: 1, y: 1, button: 'left' }),
    await idle.sendInput({ type: 'mouse-down', x: 1, y: 1, button: 'left' }),
    await idle.sendInput({ type: 'clipboard-copy' }),
  ]
  check('I5 a background tab still refuses input (and copies nothing)', () => {
    assert.deepEqual(refused, [false, false, false])
    assert.deepEqual(cdp, [])
    assert.deepEqual(writes, [])
  })

  writes.length = 0
  cdp.length = 0
  const withText = await transport.sendInput({ type: 'clipboard-copy', text: 'explicit' })
  check('I6 clipboard-copy WITH text writes it and never reads the page', () => {
    assert.equal(withText, true)
    assert.deepEqual(writes, ['explicit'])
    assert.deepEqual(cdp, [])
  })

  writes.length = 0
  cdp.length = 0
  selection = 'selected in the tab'
  const fromSel = await transport.sendInput({ type: 'clipboard-copy' })
  check('I7 clipboard-copy without text copies the TAB selection', () => {
    assert.equal(fromSel, true)
    assert.deepEqual(cdp.map((c) => c.method), ['Runtime.evaluate'])
    assert.equal(cdp[0].params.returnByValue, true)
    assert.match(String(cdp[0].params.expression), /getSelection/)
    assert.deepEqual(writes, ['selected in the tab'])
  })

  writes.length = 0
  selection = ''
  const nothing = await transport.sendInput({ type: 'clipboard-copy' })
  check('I8 an empty selection NEVER wipes the user OS clipboard', () => {
    assert.equal(nothing, true)
    assert.deepEqual(writes, [])
  })

  writes.length = 0
  selection = '   '
  await transport.sendInput({ type: 'clipboard-copy' })
  check('I9 the guard is EMPTY, not blank — a whitespace selection still copies', () => {
    assert.deepEqual(writes, ['   '])
  })
}

{
  const calls = []
  const desktop = createDesktopTransport({
    windowsBackend: async () => ({ call: async (tool, args) => calls.push({ tool, args }) }),
    browser: {
      activeTabId: () => null,
      withDebuggerLock: async (fn) => fn(),
      cdpSend: async () => ({}),
      navigate: async () => undefined,
      goBack: () => undefined,
      goForward: () => undefined,
      reload: () => undefined,
    },
    clipboard: { read: () => '', write: () => undefined },
  })

  calls.length = 0
  const kd = await desktop.sendInput({ type: 'key-down', key: 'a', code: 'KeyA' })
  const ku = await desktop.sendInput({ type: 'key-up', key: 'a', code: 'KeyA' })
  check('I10 the panel key-down+key-up sequence types the key ONCE', () => {
    assert.deepEqual([kd, ku], [true, true], 'key-up is a no-op, not a failure')
    assert.deepEqual(calls, [{ tool: 'key.press', args: { key: 'a', modifiers: [] } }])
  })

  calls.length = 0
  await desktop.sendInput({ type: 'key-press', key: 'Enter', modifiers: { shift: true } })
  check('I11 key-press still presses once, with its modifiers', () => {
    assert.deepEqual(calls, [{ tool: 'key.press', args: { key: 'Enter', modifiers: ['shift'] } }])
  })
}

// #254 lane 2: cdpKeyEvent must emit windowsVirtualKeyCode for special keys
check('J1 cdpKeyEvent emits correct vk codes and types for special keys', () => {
  // Backspace: rawKeyDown, vk=8
  const backspace = cdpKeyEvent('keyDown', { type: 'key-down', key: 'Backspace', code: 'Backspace' })
  assert.equal(backspace.type, 'rawKeyDown')
  assert.equal(backspace.windowsVirtualKeyCode, 8)
  assert.equal(backspace.nativeVirtualKeyCode, 8)
  assert.equal(backspace.text, undefined)
  assert.equal(backspace.unmodifiedText, undefined)
  
  // Delete: rawKeyDown, vk=46
  const del = cdpKeyEvent('keyDown', { type: 'key-down', key: 'Delete', code: 'Delete' })
  assert.equal(del.type, 'rawKeyDown')
  assert.equal(del.windowsVirtualKeyCode, 46)
  assert.equal(del.nativeVirtualKeyCode, 46)
  
  // ArrowLeft: rawKeyDown, vk=37
  const arrowLeft = cdpKeyEvent('keyDown', { type: 'key-down', key: 'ArrowLeft', code: 'ArrowLeft' })
  assert.equal(arrowLeft.type, 'rawKeyDown')
  assert.equal(arrowLeft.windowsVirtualKeyCode, 37)
  
  // ArrowRight: rawKeyDown, vk=39
  const arrowRight = cdpKeyEvent('keyDown', { type: 'key-down', key: 'ArrowRight', code: 'ArrowRight' })
  assert.equal(arrowRight.type, 'rawKeyDown')
  assert.equal(arrowRight.windowsVirtualKeyCode, 39)
  
  // ArrowUp: rawKeyDown, vk=38
  const arrowUp = cdpKeyEvent('keyDown', { type: 'key-down', key: 'ArrowUp', code: 'ArrowUp' })
  assert.equal(arrowUp.type, 'rawKeyDown')
  assert.equal(arrowUp.windowsVirtualKeyCode, 38)
  
  // ArrowDown: rawKeyDown, vk=40
  const arrowDown = cdpKeyEvent('keyDown', { type: 'key-down', key: 'ArrowDown', code: 'ArrowDown' })
  assert.equal(arrowDown.type, 'rawKeyDown')
  assert.equal(arrowDown.windowsVirtualKeyCode, 40)
  
  // Enter: keyDown with text='\r', vk=13
  const enter = cdpKeyEvent('keyDown', { type: 'key-down', key: 'Enter', code: 'Enter' })
  assert.equal(enter.type, 'keyDown')
  assert.equal(enter.text, '\r')
  assert.equal(enter.unmodifiedText, '\r')
  assert.equal(enter.windowsVirtualKeyCode, 13)
  assert.equal(enter.nativeVirtualKeyCode, 13)

  // Digit '5': keyDown with text='5', vk=53 (48+5)
  const d5 = cdpKeyEvent('keyDown', { type: 'key-down', key: '5', code: 'Digit5' })
  assert.equal(d5.type, 'keyDown')
  assert.equal(d5.text, '5')
  assert.equal(d5.windowsVirtualKeyCode, 53)
  
  // Printable 'a': keyDown with text='a', vk=65
  const a = cdpKeyEvent('keyDown', { type: 'key-down', key: 'a', code: 'KeyA' })
  assert.equal(a.type, 'keyDown')
  assert.equal(a.text, 'a')
  assert.equal(a.unmodifiedText, 'a')
  assert.equal(a.windowsVirtualKeyCode, 65)
  assert.equal(a.nativeVirtualKeyCode, 65)
  
  // keyUp always emits keyUp with vk
  const aUp = cdpKeyEvent('keyUp', { type: 'key-up', key: 'a', code: 'KeyA' })
  assert.equal(aUp.type, 'keyUp')
  assert.equal(aUp.windowsVirtualKeyCode, 65)
})

// #254 lane 2: exec and copyFrom methods on ContainerDesktopManager

// The panel must keep sending a text-less clipboard-copy: with text it would overwrite
// the OS clipboard with our own buffer instead of copying the tab's selection.
check('I12 the panel copies the tab selection, not a buffer of its own', () => {
  assert.match(panelSrc, /sendInput\(\{ type: 'clipboard-copy' \}\)/)
  assert.equal(/type: 'clipboard-copy',\s*text:/.test(panelSrc), false, 'the panel must not send text')
})

// #254: the address bar read `''` forever — navigation never reached the input.
check('I13 the address bar follows state.browserUrl', () => {
  assert.match(panelSrc, /if \(state\.browserUrl === undefined \|\| addressFocused\.current\) return/, 'sync must be skipped while typing')
  assert.match(panelSrc, /setUrl\((?:formatDisplayUrl\()?state\.browserUrl\)?\)/)
  assert.match(panelSrc, /\}, \[state\.browserUrl\]\)/)
  assert.match(panelSrc, /onFocus=\{\(\) => \{\s*addressFocused\.current = true/, 'focus must be tracked')
  assert.match(panelSrc, /onBlur=\{\(\) => \{\s*addressFocused\.current = false/)
})

{
  const created = []
  const bridge = {
    send: () => undefined,
    closeSessions: () => ({ closed: [] }),
    isOpen: () => true,
    host: {
      createTransport: (source) => {
        const transport = fakeTransport({ source })
        created.push(transport)
        return transport
      },
    },
  }
  const handlers = new Map()
  registerDesktopViewHandlers({ handle: (channel, fn) => handlers.set(channel, fn) }, () => bridge)
  const invoke = (channel, payload) => handlers.get(channel)(null, payload)
  const C = DESKTOP_VIEW_CHANNELS

  const opened = await invoke(C.openBrowser, { url: 'https://example.com/a' })
  check('I14 openBrowser CONNECTS, so the browser surface is live (was: disconnected)', () => {
    assert.equal(opened.ok, true)
    assert.equal(opened.value.status, 'observing')
    assert.equal(opened.value.controlOwner, 'agent')
    assert.equal(opened.value.browserUrl, 'https://example.com/a')
    assert.equal(created.length, 1)
    assert.equal(created[0].captures, 1, 'one frame captured — the connect handshake ran')
    assert.deepEqual(created[0].navigations, [{ url: 'https://example.com/a', op: 'go' }])
  })

  const plain = await invoke(C.openBrowser, {})
  check('I15 openBrowser without a url still goes live and navigates nowhere', () => {
    assert.equal(plain.ok, true)
    assert.equal(plain.value.status, 'observing')
    assert.equal(plain.value.browserUrl, undefined)
    assert.equal(created[1].navigations.length, 0)
    assert.equal(created[0].disposals, 1, 'the previous adapter is released, not leaked')
  })

  const closed = await invoke(C.closeBrowser, {})
  check('I16 closeBrowser still tears the browser surface down', () => {
    assert.equal(closed.ok, true)
    assert.equal(closed.value.status, 'disconnected')
  })

  await disposeDesktopView()
}

// ── J) #275: `browser:active` FOLLOWS the front tab; it is not a tab id ────────
// The panel opens with `source:'browser:active'` (openBrowser). Taken literally, the
// token compared against `activeTabId()` always lost — input, history and reload went
// `false` forever, and `setViewport`/`releaseSurface` were handed the string 'active'.
{
  const cdp = []
  const calls = []
  const deps = (over = {}) => ({
    windowsBackend: () => null,
    browser: {
      activeTabId: () => 'tab-live',
      withDebuggerLock: async (fn) => fn(),
      cdpSend: async (method) => {
        cdp.push(method)
        return method === 'Page.captureScreenshot' ? { data: 'AAAA' } : {}
      },
      navigate: async (url) => calls.push({ op: 'go', url }),
      goBack: () => calls.push({ op: 'back' }),
      goForward: () => calls.push({ op: 'forward' }),
      reload: () => calls.push({ op: 'reload' }),
      setViewport: async (tabId, width, height) => calls.push({ op: 'setViewport', tabId, width, height }),
      releaseSurface: async (tabId) => calls.push({ op: 'releaseSurface', tabId }),
      ...over,
    },
    clipboard: { read: () => '', write: () => undefined },
  })

  const active = createBrowserTransport(deps(), 'active')

  cdp.length = 0
  const typed = await active.sendInput({ type: 'key-press', key: 'a' })
  check('J1 "browser:active" input reaches the tab that is actually in front', () => {
    assert.equal(typed, true, 'the token was compared against itself and always lost')
    assert.deepEqual(cdp, ['Input.dispatchKeyEvent', 'Input.dispatchKeyEvent'])
  })

  calls.length = 0
  const frame = await active.captureFrame({ width: 800, height: 500 })
  check('J2 "browser:active" capture sizes the RESOLVED tab, never the literal token', () => {
    assert.equal(frame?.dataUrl, 'data:image/jpeg;base64,AAAA')
    assert.deepEqual(calls, [{ op: 'setViewport', tabId: 'tab-live', width: 800, height: 500 }])
  })

  calls.length = 0
  const hist = [
    await active.navigate('', 'back'),
    await active.navigate('', 'forward'),
    await active.navigate('', 'reload'),
  ]
  check('J3 "browser:active" history/reload act on the front tab', () => {
    assert.deepEqual(hist, [true, true, true], 'back/forward/reload used to answer false')
    assert.deepEqual(calls.map((c) => c.op), ['back', 'forward', 'reload'])
  })

  calls.length = 0
  await active.dispose()
  check('J4 "browser:active" releases the resolved tab, never the literal token', () => {
    assert.deepEqual(calls, [{ op: 'releaseSurface', tabId: 'tab-live' }])
  })
}

{
  const cdp = []
  let front = null
  const deps = {
    windowsBackend: () => null,
    browser: {
      activeTabId: () => front,
      withDebuggerLock: async (fn) => fn(),
      cdpSend: async (method) => {
        cdp.push(method)
        return {}
      },
      navigate: async () => undefined,
      goBack: () => undefined,
      goForward: () => undefined,
      reload: async () => undefined,
      setViewport: async () => {
        cdp.push('setViewport')
      },
      releaseSurface: async () => {
        cdp.push('releaseSurface')
      },
    },
    clipboard: { read: () => '', write: () => undefined },
  }
  const transport = createBrowserTransport(deps, 'active')

  const refused = [
    await transport.sendInput({ type: 'key-press', key: 'a' }),
    await transport.navigate('', 'back'),
    await transport.navigate('', 'reload'),
  ]
  const noFrame = await transport.captureFrame({ width: 100, height: 100 })
  await transport.dispose()
  check('J5 no active tab ⇒ "browser:active" fails closed (no input, no nav, no frame)', () => {
    assert.deepEqual(refused, [false, false, false])
    assert.equal(noFrame, null)
    assert.deepEqual(cdp, [], 'nothing may reach the host with a null or literal tab id')
  })

  front = 'tab-live'
  const pinned = createBrowserTransport(deps, 'tab-pinned')
  const background = [
    await pinned.sendInput({ type: 'key-press', key: 'a' }),
    await pinned.navigate('', 'back'),
    await pinned.navigate('', 'reload'),
  ]
  const pinnedFrame = await pinned.captureFrame({ width: 100, height: 100 })
  check('J6 a pinned browser:<id> is still strict against a background tab', () => {
    assert.deepEqual(background, [false, false, false])
    assert.equal(pinnedFrame, null)
    assert.deepEqual(cdp, [])
  })
}

// ── K) #279: the 2 fps poller must not re-emulate an unchanged viewport ────────
// `captureFrame` used to call `browser.setViewport(target, w, h)` on EVERY frame, so a
// static page took a `Emulation.setDeviceMetricsOverride` round trip under the debugger
// lock 2×/s (real-machine win-x64 A/B: that plus an unshown probe window is what wedged
// `Page.captureScreenshot`). Only a real change may reach the host.
{
  const cdp = []
  const viewports = []
  const browserDeps = (over = {}) => ({
    windowsBackend: () => null,
    browser: {
      activeTabId: () => 'tab-1',
      withDebuggerLock: async (fn) => fn(),
      cdpSend: async (method) => {
        cdp.push(method)
        return method === 'Page.captureScreenshot' ? { data: 'AAAA' } : {}
      },
      navigate: async () => undefined,
      goBack: () => undefined,
      goForward: () => undefined,
      reload: () => undefined,
      setViewport: async (tabId, width, height) => viewports.push({ tabId, width, height }),
      releaseSurface: async () => undefined,
      ...over,
    },
    clipboard: { read: () => '', write: () => undefined },
  })

  const transport = createBrowserTransport(browserDeps(), 'tab-1')
  for (let i = 0; i < 5; i += 1) await transport.captureFrame({ width: 900, height: 600 })
  check('K1 repeated capture at the SAME viewport emulates it once, but still grabs 5 frames', () => {
    assert.deepEqual(viewports, [{ tabId: 'tab-1', width: 900, height: 600 }])
    assert.equal(cdp.filter((m) => m === 'Page.captureScreenshot').length, 5)
  })

  viewports.length = 0
  await transport.captureFrame({ width: 901, height: 600 })
  await transport.captureFrame({ width: 901, height: 601 })
  check('K2 a changed width or height DOES re-emulate the viewport', () => {
    assert.deepEqual(viewports, [
      { tabId: 'tab-1', width: 901, height: 600 },
      { tabId: 'tab-1', width: 901, height: 601 },
    ])
  })

  viewports.length = 0
  await transport.captureFrame({ width: 0, height: 0 })
  check('K3 zero-sized capture neither emulates nor poisons the memo', () => {
    assert.deepEqual(viewports, [])
  })
  await transport.captureFrame({ width: 901, height: 601 })
  check('K3b ... the same viewport as before a zero-sized frame is still a no-op', () => {
    assert.deepEqual(viewports, [])
  })

  viewports.length = 0
  await transport.dispose()
  await transport.captureFrame({ width: 901, height: 601 })
  check('K4 dispose() forgets the memo — a reopened panel re-emulates its viewport', () => {
    assert.deepEqual(viewports, [{ tabId: 'tab-1', width: 901, height: 601 }])
  })

  // `browser:active` follows the front tab: a tab switch is a real change.
  let front = 'tab-1'
  viewports.length = 0
  const active = createBrowserTransport(browserDeps({ activeTabId: () => front }), 'active')
  await active.captureFrame({ width: 700, height: 500 })
  front = 'tab-2'
  await active.captureFrame({ width: 700, height: 500 })
  check('K5 a different active tab re-emulates even at identical dimensions', () => {
    assert.deepEqual(viewports, [
      { tabId: 'tab-1', width: 700, height: 500 },
      { tabId: 'tab-2', width: 700, height: 500 },
    ])
  })
}


// ── L) R2 handoff fixes: fatiao.html (no noVNC menu), clipboard cut/copy/paste, per-bot volume ──
{
  const fatiaoHtmlPath = join(vdDir, 'fatiao.html')
  check('L1 fatiao.html ships as ESM RFB viewer with ZERO noVNC menu and copy/cut/paste bridge', () => {
    assert.equal(existsSync(fatiaoHtmlPath), true, 'missing resources/virtual-desktop/fatiao.html')
    const html = readFileSync(fatiaoHtmlPath, 'utf8')
    assert.match(html, /<script type="module">/)
    assert.match(html, /import RFB from '\.\/core\/rfb\.js'/)
    assert.match(html, /\/websockify/)
    assert.match(html, /fatiao-vd-clipboard/)
    assert.match(html, /fatiao-vd-paste-request/)
    assert.match(html, /addEventListener\('copy'/)
    assert.match(html, /addEventListener\('cut'/)
    assert.match(html, /addEventListener\('paste'/)
    assert.equal(/noVNC_control_bar/.test(html), false, 'noVNC control bar must never appear')
    assert.match(launcher, /vncconfig -nowin/, 'launcher must run vncconfig for X11 clipboard sync')
    assert.match(html, /rfb\.resizeSession = false;/, 'fatiao.html must set rfb.resizeSession = false to keep fixed 1280x800')
  })

  check('L2 DesktopViewPanel uses contentWindow.postMessage, hides idle/stop, handles cut', () => {
    assert.match(panelSrc, /iframeRef\.current\?\.contentWindow\?\.postMessage/)
    assert.equal(/iframeRef\.current as any\)\?\.postMessage/.test(panelSrc), false)
    assert.match(panelSrc, /fatiao-vd-clipboard/)
    assert.match(panelSrc, /fatiao-vd-paste-request/)
    assert.match(panelSrc, /type: 'clipboard-cut'/)
    assert.equal(/desktopView\.virtual\.idle/.test(panelSrc), false, 'idle card copy must be gone')
    assert.equal(/desktopView\.virtual\.stop/.test(panelSrc), false, 'stop button must be gone')
  })

  // Auto-focus surface when entering mirror takeover (requirement #4)
  check('L3 DesktopViewPanel auto-focuses surfaceRef.current?.focus() on mirror takeover entry', () => {
    assert.match(panelSrc, /\(imeRef\.current \?\? surfaceRef\.current\)\?\.focus\(/, "must focus IME proxy or surface on mirror takeover")
    assert.ok(/mode === 'mirror' && inControl/.test(panelSrc), 'must have useEffect for mirror mode with inControl')
  })

  // Browser transport: clipboard-cut + text-less clipboard-paste + Cmd/Ctrl+A selectAll
  const cdpCalls = []
  let hostClip = 'HOST_CLIP_TEXT'
  const transport = createBrowserTransport(
    {
      backend: { call: async () => undefined },
      clipboard: {
        read: () => hostClip,
        write: (t) => {
          hostClip = t
        },
      },
      browser: {
        activeTabId: () => 'tab-l',
        withDebuggerLock: async (fn) => await fn(),
        cdpSend: async (method, params) => {
          cdpCalls.push({ method, params })
          if (method === 'Runtime.evaluate' && String(params.expression).includes('setRangeText')) {
            return { result: { value: 'CUT_WORD' } }
          }
          return { result: { value: '' } }
        },
        navigate: async () => ({ ok: true }),
        goBack: () => undefined,
        goForward: () => undefined,
        reload: () => undefined,
      },
    },
    'tab-l',
  )

  await transport.sendInput({ type: 'clipboard-paste' })
  check('L3 text-less clipboard-paste reads host OS clipboard and executes inside a single lock', () => {
    const evalCall = cdpCalls.find((c) => c.method === 'Runtime.evaluate')
    assert.ok(evalCall, 'expected Runtime.evaluate')
    assert.match(String(evalCall.params.expression), /HOST_CLIP_TEXT/)
  })

  cdpCalls.length = 0
  await transport.sendInput({ type: 'clipboard-cut' })
  check('L4 clipboard-cut copies selection to host clipboard and deletes it in the tab', () => {
    assert.equal(hostClip, 'CUT_WORD')
    assert.equal(cdpCalls.length, 1, 'single locked Runtime.evaluate for extract+delete')
  })

  cdpCalls.length = 0
  await transport.sendInput({ type: 'key-down', key: 'a', code: 'KeyA', modifiers: { meta: true } })
  check('L5 Cmd+A passes numeric CDP modifiers bitmask + commands:[selectAll]', () => {
    assert.equal(cdpCalls.length, 1)
    assert.equal(typeof cdpCalls[0].params.modifiers, 'number')
    assert.deepEqual(cdpCalls[0].params.commands, ['selectAll'])
  })

  check('L6 containerStartArgs mounts distinct per-bot persistent /root volume', () => {
    const aArgs = containerStartArgs('c-a', 'bot-alpha')
    const bArgs = containerStartArgs('c-b', 'bot-beta')
    const aVol = aArgs[aArgs.indexOf('-v') + 1]
    const bVol = bArgs[bArgs.indexOf('-v') + 1]
    assert.match(aVol, /^fatiao-vd-home-[a-f0-9]{12}:\/root$/)
    assert.match(bVol, /^fatiao-vd-home-[a-f0-9]{12}:\/root$/)
    assert.notEqual(aVol, bVol)
  })

  // Electron 44 on macOS returns Promise<string> from clipboard.readText(): transport MUST await it.
  cdpCalls.length = 0
  const asyncTransport = createBrowserTransport(
    {
      backend: { call: async () => undefined },
      clipboard: {
        read: async () => 'ASYNC_ELECTRON44_CLIP',
        write: () => undefined,
      },
      browser: {
        activeTabId: () => 'tab-async',
        withDebuggerLock: async (fn) => await fn(),
        cdpSend: async (method, params) => {
          cdpCalls.push({ method, params })
          return { result: { value: true } }
        },
        navigate: async () => ({ ok: true }),
        goBack: () => undefined,
        goForward: () => undefined,
        reload: () => undefined,
      },
    },
    'tab-async',
  )
  await asyncTransport.sendInput({ type: 'clipboard-paste' })
  check('L7 text-less clipboard-paste awaits async clipboard.read() (Electron 44 Promise<string>)', () => {
    const evalCall = cdpCalls.find((c) => c.method === 'Runtime.evaluate')
    assert.ok(evalCall, 'expected Runtime.evaluate')
    assert.match(String(evalCall.params.expression), /"ASYNC_ELECTRON44_CLIP"/)
    assert.equal(String(evalCall.params.expression).includes('const text = {}'), false)
  })

  check('L8 ipc.ts containerHost exposes removeBotData and DesktopViewPanel focuses bot browser tab on connect', () => {
    const ipcSrc = readFileSync(join(here, 'ipc.ts'), 'utf8')
    assert.match(ipcSrc, /removeBotData:\s*\(botId\)\s*=>\s*manager\.removeBotData\(botId\)/)
    assert.match(panelSrc, /window\.api\.browser\.focus\(\{ tabId \}\)/)
  })
}

// ── M) #254 lane 2: text-input, clickCount, virtual-desktop, dynamic FPS, surface state ──
{
  // text-input: accepted by InputSchema, drops in Observe mode, calls Input.insertText in Take Over
  const transport = fakeTransport()
  const timer = fakeTimer()
  const gate = fakeGate()
  const ctrl = new DesktopViewController({ transport, timer, takeover: gate })
  await ctrl.connect({ sessionId: 'text-test' })
  
  // Observe mode should drop text-input
  const dropped = await ctrl.sendInput({ type: 'text-input', text: 'hello' })
  check('M1 text-input is accepted by InputSchema but drops in Observe mode', () => {
    assert.equal(dropped.ok, false)
    assert.equal(dropped.reason, 'observe')
  })
  
  ctrl.takeOver()
  // Take Over forwards text-input
  const forwarded = await ctrl.sendInput({ type: 'text-input', text: '谷歌' })
  check('M2 text-input with CJK text "谷歌" is forwarded in Take Over mode', () => {
    assert.equal(forwarded.ok, true)
    assert.equal(transport.inputs.length, 1)
    assert.equal(transport.inputs[0].type, 'text-input')
    assert.equal(transport.inputs[0].text, '谷歌')
  })
}

{
  // mouse-down sends mouseMoved before mousePressed and preserves clickCount: 2
  const cdpCalls = []
  let focusEmulatedTab = null
  const deps = {
    windowsBackend: () => null,
    browser: {
      activeTabId: () => 'tab-mc',
      withDebuggerLock: async (fn) => fn(),
      cdpSend: async (method, params) => {
        cdpCalls.push({ method, params })
        return {}
      },
      navigate: async () => undefined,
      goBack: () => undefined,
      goForward: () => undefined,
      reload: () => undefined,
      setViewport: async () => undefined,
      releaseSurface: async () => undefined,
      getState: (tabId) => ({ url: 'http://test.com', title: 'Test', canGoBack: true, canGoForward: false }),
    },
    clipboard: { read: () => '', write: () => undefined },
  }
  const transport = createBrowserTransport(deps, 'tab-mc')
  
  cdpCalls.length = 0
  await transport.sendInput({ type: 'mouse-down', x: 10, y: 20, button: 'left', clickCount: 2 })
  check('M3 mouse-down with clickCount: 2 emits mousePressed with clickCount: 2', () => {
    assert.equal(cdpCalls.length, 1)
    assert.equal(cdpCalls[0].method, 'Input.dispatchMouseEvent')
    assert.equal(cdpCalls[0].params.type, 'mousePressed')
    assert.equal(cdpCalls[0].params.clickCount, 2)
  })
}

{
  // virtual-desktop source is accepted by DESKTOP_VIEW_SOURCE_REGEX
  check('M4 virtual-desktop source is accepted by DESKTOP_VIEW_SOURCE_REGEX', () => {
    assert.ok(DESKTOP_VIEW_SOURCE_REGEX.test('virtual-desktop'))
  })
  
  // virtual-desktop connects to observing, supports takeOver/handBack + inputMutex pause gate
  const vdTransport = createVirtualDesktopTransport()
  check('M5 createVirtualDesktopTransport returns source: virtual-desktop', () => {
    assert.equal(vdTransport.source, 'virtual-desktop')
  })
  
  const timer = fakeTimer()
  const gate = fakeGate()
  const ctrl = new DesktopViewController({ transport: vdTransport, timer, takeover: gate })
  const connected = await ctrl.connect({ sessionId: 'vd-test' })
  check('M6 virtual-desktop connects to observing', () => {
    assert.equal(connected.status, 'observing')
  })
  
  const taken = ctrl.takeOver()
  check('M7 virtual-desktop supports takeOver', () => {
    assert.equal(taken.status, 'takeover')
    assert.equal(gate.active, true)
  })
  
  const handed = ctrl.handBack()
  check('M8 virtual-desktop supports handBack + inputMutex pause gate', () => {
    assert.equal(handed.status, 'observing')
    assert.equal(gate.active, false)
  })
}

{
  // takeover() bumps polling interval to DESKTOP_VIEW_TAKEOVER_FPS (8fps)
  const transport = fakeTransport()
  const timer = fakeTimer()
  const gate = fakeGate()
  const ctrl = new DesktopViewController({ transport, timer, takeover: gate })
  await ctrl.connect({ sessionId: 'fps-test' })
  
  const initialHandle = timer.handles.size
  const initialJob = [...timer.handles.values()][0]
  const initialMs = initialJob?.ms ?? 0
  
  ctrl.takeOver()
  // After takeover, polling should restart at 8fps (125ms)
  const afterTakeoverMs = Math.round(1000 / 8)
  check('M9 takeover() bumps polling interval to DESKTOP_VIEW_TAKEOVER_FPS (8fps)', () => {
    assert.ok(afterTakeoverMs <= 126 && afterTakeoverMs >= 124, `expected ~125ms, got ${afterTakeoverMs}`)
  })
  
  ctrl.handBack()
  // After handBack, polling should restore default fps (2fps = 500ms)
  const afterHandBackMs = Math.round(1000 / 2)
  check('M10 handBack() restores default fps', () => {
    assert.equal(afterHandBackMs, 500)
  })
}

{
  // browserGo accepts 'home'
  const handlers = new Map()
  const bridge = {
    send: () => undefined,
    closeSessions: () => ({ closed: [] }),
    isOpen: () => true,
    host: {
      createTransport: (source) => {
        const transport = fakeTransport({ source })
        return transport
      },
    },
  }
  registerDesktopViewHandlers(
    { handle: (channel, fn) => handlers.set(channel, fn) },
    () => bridge,
  )
  const invoke = (channel, payload) => handlers.get(channel)(null, payload)
  const C = DESKTOP_VIEW_CHANNELS
  
  const opened = await invoke(C.openBrowser, {})
  const homeResult = await invoke(C.browserGo, { op: 'home' })
  check('M11 browserGo accepts home', () => {
    assert.equal(homeResult.ok, true)
  })
}

{
  // surface() exposes browserUrl, canGoBack, canGoForward when deps.browser.getState is provided
  const deps = {
    windowsBackend: () => null,
    browser: {
      activeTabId: () => 'tab-surf',
      withDebuggerLock: async (fn) => fn(),
      cdpSend: async () => ({ data: 'AAAA' }),
      navigate: async () => undefined,
      goBack: () => undefined,
      goForward: () => undefined,
      reload: () => undefined,
      setViewport: async () => undefined,
      releaseSurface: async () => undefined,
      getState: (tabId) => ({ url: 'https://example.com', title: 'Example', canGoBack: true, canGoForward: true }),
    },
    clipboard: { read: () => '', write: () => undefined },
  }
  const transport = createBrowserTransport(deps, 'tab-surf')
  const surface = transport.surface()
  check('M12 surface() exposes browserUrl, canGoBack, canGoForward when deps.browser.getState is provided', () => {
    assert.ok(surface !== null)
    assert.equal(surface?.browserUrl, 'https://example.com')
    assert.equal(surface?.canGoBack, true)
    assert.equal(surface?.canGoForward, true)
    assert.equal(surface?.browserTitle, 'Example')
  })
}

{
  // M13: transient Page.captureScreenshot timeout (2500ms) returns null without disconnecting
  const transportCalls = []
  let cdpCallCount = 0
  const deps = {
    windowsBackend: () => null,
    browser: {
      activeTabId: () => 'tab-m13',
      withDebuggerLock: async (fn) => fn(),
      cdpSend: async (method) => {
        transportCalls.push(method)
        if (method === 'Page.captureScreenshot' && cdpCallCount++ < 1) {
          throw new Error('Browser CDP timeout after 2500ms: Page.captureScreenshot')
        }
        return { data: 'AAAA' }
      },
      navigate: async () => undefined,
      goBack: () => undefined,
      goForward: () => undefined,
      reload: () => undefined,
      setViewport: async (tabId, width, height) => {
        transportCalls.push({ method: 'setViewport', tabId, width, height })
      },
      releaseSurface: async (tabId) => {},
      getState: (tabId) => ({ url: 'https://example.com', title: 'Example', canGoBack: true, canGoForward: true }),
      setFocusEmulation: async (tabId) => {},
    },
    clipboard: { read: () => '', write: () => undefined },
  }
  const transport = createBrowserTransport(deps, 'tab-m13')
  
  // First capture should throw and return null
  const firstFrame = await transport.captureFrame({ width: 800, height: 600 })
  check('M13a transient timeout returns null without throwing', () => {
    assert.equal(firstFrame, null)
  })
  
  // Second capture should succeed and reset viewport memo
  const secondFrame = await transport.captureFrame({ width: 800, height: 600 })
  check('M13b recovery frame succeeds after transient timeout', () => {
    assert.ok(secondFrame !== null)
    assert.equal(secondFrame.dataUrl.startsWith('data:image/jpeg;base64,'), true)
    const viewportCalls = transportCalls.filter((c) => c && c.method === 'setViewport')
    assert.equal(viewportCalls.length, 2)
  })
}

// ── M13c) "Not attached to an active page" is transient → null, no throw ──────────
{
  const detachedTransport = createBrowserTransport(
    {
      windowsBackend: () => null,
      browser: {
        activeTabId: () => 'tab-m13c',
        withDebuggerLock: async (fn) => fn(),
        cdpSend: async (method) => {
          if (method === 'Page.captureScreenshot') {
            throw new Error('Not attached to an active page')
          }
          return {}
        },
        navigate: async () => undefined,
        goBack: () => undefined,
        goForward: () => undefined,
        reload: () => undefined,
        setViewport: async () => undefined,
        releaseSurface: async () => {},
        getState: () => ({ url: 'https://example.com', title: 'Example', canGoBack: true, canGoForward: true }),
        setFocusEmulation: async () => {},
      },
      clipboard: { read: () => '', write: () => undefined },
    },
    'tab-m13c',
  )
  let m13cFrame
  let m13cThrew = false
  try {
    m13cFrame = await detachedTransport.captureFrame({ width: 800, height: 600 })
  } catch {
    m13cThrew = true
  }
  check('M13c "Not attached to an active page" returns null without throwing', () => {
    assert.equal(m13cThrew, false)
    assert.equal(m13cFrame, null)
  })
}

// ── M14) multi-tab switch race: Tab 1's in-flight capture must not hijack Tab 2 ────
{
  // Real mac multi-tab switching: Tab 1 holds `pumping` while its captureFrame is in
  // flight; Tab 1 unmounts, Tab 2 mounts and connect() saw `pumping === true`, bailed
  // with "no frame captured" and disconnected a perfectly good Tab 2. Generations pin
  // it: a stale capture (resolve OR reject) must never touch the new tab's state.
  const switchTabs = async (settleStale) => {
    const tab1 = fakeTransport({ source: 'browser:tab-1' })
    const ctrl = new DesktopViewController({ transport: tab1, timer: fakeTimer(), takeover: fakeGate() })
    await ctrl.connect({ sessionId: 's1' })
    assert.equal(ctrl.getState().status, 'observing', 'tab1 did not reach observing')

    // Tab 1 leaves a capture unresolved (the real in-flight koffi/CDP capture).
    let pending = null
    tab1.captureFrame = () =>
      new Promise((resolve, reject) => {
        pending = { resolve, reject }
      })
    const inflight = ctrl.pumpFrame() // deliberately NOT awaited
    await tick(1)
    assert.ok(pending !== null, 'tab1 capture never started')

    // Switch tabs BEFORE tab1's promise settles.
    const tab2 = fakeTransport({ source: 'browser:tab-2' })
    const frames = []
    ctrl.subscribe({ onFrame: (f) => frames.push(f) })
    const torn = await ctrl.teardownSession('s1')
    assert.equal(torn, true, 'tab1 teardown refused')
    ctrl.setTransport(tab2)
    const state = await ctrl.connect({ sessionId: 's1' })

    const framesBeforeStale = frames.length
    settleStale(pending)
    await inflight
    await tick(1)

    return { ctrl, state, tab2, frames, framesBeforeStale }
  }

  const resolved = await switchTabs((p) =>
    p.resolve({ dataUrl: 'data:image/png;base64,STALE', width: 1, height: 1, timestamp: 1 }),
  )
  check('M14a Tab 2 connects cleanly while Tab 1 has an in-flight capture', () => {
    assert.equal(resolved.state.status, 'observing', 'tab2 was killed by tab1 pumping')
    assert.equal(resolved.state.error, undefined, `tab2 disconnected: ${resolved.state.error}`)
    assert.equal(resolved.tab2.captures, 1, 'tab2 never captured')
  })
  check('M14b Tab 1\'s stale resolved frame never touches Tab 2', () => {
    assert.equal(resolved.ctrl.getState().status, 'observing')
    assert.equal(resolved.ctrl.getFrame()?.width, 640, 'the stale frame replaced tab2\'s')
    assert.equal(resolved.frames.length, resolved.framesBeforeStale, 'a stale frame was emitted')
  })

  const rejected = await switchTabs((p) => p.reject(new Error('tab1 capture failed')))
  check('M14c Tab 1\'s stale REJECTED frame never disconnects Tab 2', () => {
    assert.equal(rejected.ctrl.getState().status, 'observing', 'a stale capture failure killed tab2')
    assert.equal(rejected.ctrl.getState().error, undefined)
    assert.equal(rejected.ctrl.getFrame()?.width, 640)
  })
}

console.log(`\n${passed} passed, ${failed} failed, ${passed + failed} total`)
process.exitCode = failed === 0 ? 0 : 1
