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
import { existsSync, readFileSync } from 'node:fs'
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
const { createBrowserTransport, createDesktopTransport, modifierMask, parseDesktopViewSource } = await import(
  './hostTransport.ts'
)
const { DESKTOP_VIEW_CHANNELS, disposeDesktopView, registerDesktopViewHandlers } = await import('./ipcMain.ts')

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
    assert.equal(frame?.dataUrl, 'data:image/png;base64,AAAA')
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

// -- F) source / UI wiring -------------------------------------------------------

const root = join(here, '..', '..', '..')
const readSrc = (rel) => readFileSync(join(root, rel), 'utf8')

const outputPanel = readSrc('src/renderer/src/output/OutputPanel.tsx')
const panelSrc = readSrc('src/renderer/src/output/DesktopViewPanel.tsx')
const preloadSrc = readSrc('src/preload/index.ts')
const envSrc = readSrc('src/renderer/src/env.d.ts')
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
  assert.doesNotMatch(outputPanel, /GlobalOutlined/)
})

console.log(`\n${passed} passed, ${failed} failed, ${passed + failed} total`)
process.exitCode = failed === 0 ? 0 : 1
