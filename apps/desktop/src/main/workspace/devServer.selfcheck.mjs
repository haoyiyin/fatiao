/**
 * devServer.selfcheck.mjs — Lane L2 gate.
 *
 * Run: node apps/desktop/src/main/workspace/devServer.selfcheck.mjs
 *
 * Plain `node` (Node >=22 typeless ESM + type stripping). Sibling `.ts` modules
 * are imported by their real `.ts` specifier; their extensionless relative
 * imports (`./protocol`) are resolved by the `registerHooks` shim below (the
 * same trick as agent/modelRequestPolicy.selfcheck.mjs — MUST exclude
 * node_modules so packages' internal relative requires keep resolving).
 *
 * Everything is DI-driven with a virtual clock + fake child processes, so the
 * 60s ready timeout / 5s stop grace / 0.5-1-2s backoff are exercised in
 * microseconds and no real npm/open-slide is launched.
 *
 * Negative controls: run `FATIAO_L2_NEGCTL=r<N> node ...devServer.selfcheck.mjs`
 * to make rule N's expectation deliberately wrong; the real assertion fires and
 * the process exits 1 (raw failing output for the report). The default run
 * (no env) is all-green.
 *
 * 11 rules:
 *   1  port probe (prefers 5173) + argv + no forbidden flags (+ win32 wrap)
 *   2  URL parsed from ANSI + `┃`/`|` stdout; stdout port wins
 *   3  no duplicate spawn (concurrent ensure/start dedupe)
 *   4  crash-restart backoff timers 500/1000/2000ms
 *   5  RESTART_EXHAUSTED after 3 restarts (4th crash) → status 'crashed'
 *   6  stop(): SIGTERM → 5s grace → SIGKILL
 *   7  stopAll() over the registry
 *   8  four terminal exit paths each kill at most once
 *   9  probe-fail → 'unavailable' + TOOLCHAIN_MISSING + ZERO spawns
 *   10 start timeout → SPAWN_FAILED + child killed
 * 11 explicit-stop exit does NOT restart
 *   12 slide-scan (F5): slide SET change → exactly one deliberate restart, no crash budget
 *   13 slide-scan merge: changes during start / mid-refresh collapse into ONE follow-up restart
 *   14 dispose() closes the slide watcher (registry drop)
 *   15 slow failing spawn still exhausts the budget (CONSECUTIVE counter, not a
 *      wall-clock window — the D2 defect)
 *   16 'ready' resets the consecutive counter (and the backoff with it)
 */
import { registerHooks } from 'node:module'
import { EventEmitter } from 'node:events'

registerHooks({
  resolve(specifier, context, nextResolve) {
    const fromNodeModules = (context.parentURL ?? '').includes('/node_modules/')
    if (
      !fromNodeModules &&
      (specifier.startsWith('./') || specifier.startsWith('../')) &&
      !/\.(ts|mjs|cjs|js|json)$/.test(specifier)
    ) {
      return nextResolve(specifier + '.ts', context)
    }
    return nextResolve(specifier, context)
  },
})

const {
  WorkspaceDevServer,
  defaultDevServerDeps,
  extractLocalUrl,
  stripAnsi,
  argvViolatesPolicy,
  planLaunchWithExists,
  portIsFreeDualStack,
  IPV6_ABSENT_CODES,
  DEFAULT_START_TIMEOUT_MS,
  DEFAULT_RESTART_BACKOFF_MS,
  RESTART_WINDOW_MS,
  MAX_RESTARTS_PER_WINDOW,
  STOP_GRACE_MS,
} = await import('./devServer.ts')
const { WorkspaceErrorCode, DEFAULT_DEV_PORT } = await import('./protocol.ts')
const { WorkspaceRegistry, registryKey, registerWorkspaceQuitCleanup } = await import('./registry.ts')

const NEG = process.env.FATIAO_L2_NEGCTL || ''

function assert(cond, label) {
  if (!cond) {
    console.error('FAIL:', label)
    process.exit(1)
  }
  console.log('PASS:', label)
}

/** Primitive equality. */
function eq(rule, actual, expected) {
  const ok = actual === expected
  assert(ok, `${rule}: ${JSON.stringify(actual)} === ${JSON.stringify(expected)}`)
}

function deepEq(rule, actual, expected) {
  const ok = sameStrings(actual, expected)
  assert(ok, `${rule}: ${JSON.stringify(actual)} deep === ${JSON.stringify(expected)}`)
}

function sameStrings(a, b) {
  return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((x, i) => x === b[i])
}

const tick = () => new Promise((r) => setImmediate(r))
async function flush(n = 4) {
  for (let i = 0; i < n; i++) await tick()
}

// ── Virtual clock + fake child + dep harness ────────────────────────────────
class Clock {
  constructor() {
    this.now = 0
    this.timers = []
    this.nextId = 1
    this.setTimer = (fn, ms) => {
      const t = { id: this.nextId++, fn, ms, at: this.now + ms, cleared: false }
      this.timers.push(t)
      return t
    }
    this.clearTimer = (t) => {
      if (t && typeof t === 'object') t.cleared = true
    }
  }
  pending() {
    return this.timers.filter((t) => !t.cleared).sort((a, b) => a.at - b.at)
  }
  advance(ms) {
    this.now += ms
    for (;;) {
      const due = this.pending().find((t) => t.at <= this.now)
      if (!due) break
      due.cleared = true
      due.fn()
    }
  }
}

class FakeChild extends EventEmitter {
  constructor(pid) {
    super()
    this.pid = pid
    this.stdout = new EventEmitter()
    this.stderr = new EventEmitter()
    this.stdout.setEncoding = () => {}
    this.stderr.setEncoding = () => {}
  }
  kill() {}
}

/** Fake slide watcher: records start/close, lets the test fire set changes. */
function makeFakeWatcher() {
  const listeners = []
  return {
    started: 0,
    closed: 0,
    start() {
      this.started++
    },
    close() {
      this.closed++
    },
    onChange(cb) {
      listeners.push(cb)
      return () => {}
    },
    emit(change) {
      for (const cb of listeners) cb(change)
    },
  }
}

function buildHarness(over = {}) {
  const clock = new Clock()
  const spawns = []
  const kills = []
  const portsWanted = []
  const warns = []
  let nextPid = 1000
  const deps = {
    spawn: (cmd, args, opts) => {
      const child = new FakeChild(nextPid++)
      spawns.push({ cmd, args: [...args], opts, child })
      return child
    },
    kill: (pid, signal) => kills.push({ pid, signal }),
    now: () => clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    existsSync: () => false,
    probe: async () => ({
      ok: true,
      node: { found: true },
      npm: { found: true },
      installHint: { steps: [], docsUrl: 'x', skillSlug: 'y' },
    }),
    findFreePort: async (pref) => {
      portsWanted.push(pref)
      return pref
    },
    platform: 'linux',
    env: {},
    warn: (m) => warns.push(m),
    taskkill: (pid) => kills.push({ pid, signal: 'taskkill' }),
    ...over,
  }
  return { deps, clock, spawns, kills, portsWanted, warns }
}

// `rule('rN')` before a `harness()` opts that rule into its negative control.
let CURRENT_RULE = ''
function rule(name) {
  CURRENT_RULE = name
}
function harness(over = {}) {
  const h = buildHarness(over)
  if (NEG === CURRENT_RULE) falsify(NEG, h)
  return h
}

/**
 * Negative control: when `FATIAO_L2_NEGCTL === rule`, mutate the INJECTED deps
 * (or the recorded observations) of that rule's harness so the system under
 * test provably violates the property — the real assertion must then fail.
 * This is a genuine mutation of the code path's inputs, not an assertion flip.
 */
function falsify(rule, h) {
  if (NEG !== rule) return
  switch (rule) {
    case 'r1': {
      // Inject a forbidden flag into the launch argv.
      const s = h.deps.spawn
      h.deps.spawn = (c, a, o) => s(c, [...a, '--host', '0.0.0.0'], o)
      break
    }
    case 'r2': {
      // Make the child report the REQUESTED port → stdout no longer wins.
      const s = h.deps.spawn
      h.deps.spawn = (c, a, o) => {
        const ch = s(c, a, o)
        const e = ch.stdout.emit.bind(ch.stdout)
        ch.stdout.emit = (ev, d) => (ev === 'data' ? e(ev, String(d).replace(/5174/g, '5173')) : e(ev, d))
        return ch
      }
      break
    }
    case 'r3': {
      // Simulate a duplicate spawn by recording a phantom second child.
      const s = h.deps.spawn
      let n = 0
      h.deps.spawn = (c, a, o) => {
        const ch = s(c, a, o)
        if (n++ === 0) h.spawns.push({ cmd: c, args: [...a], opts: o, child: new FakeChild(999999) })
        return ch
      }
      break
    }
    case 'r4': {
      const t = h.deps.setTimer
      h.deps.setTimer = (fn, ms) => t(fn, ms * 2) // 500/1000/2000 → 1000/2000/4000
      break
    }
    case 'r5': {
      h.deps.maxRestarts = 999 // never exhaust → status stays 'starting'
      break
    }
    case 'r6': {
      const k = h.deps.kill
      h.deps.kill = (pid, sig) => k(pid, sig === 'SIGTERM' ? 'SIGKILL' : sig) // no TERM stage
      break
    }
    case 'r7':
    case 'r8a':
    case 'r10': {
      h.deps.kill = () => {} // kills are not recorded → "kill once" assertions fail
      break
    }
    case 'r8': {
      h.deps.kill = () => {}
      break
    }
    case 'r9': {
      // probe now says OK, but port allocation throws → PORT_UNAVAILABLE, not TOOLCHAIN_MISSING.
      h.deps.probe = async () => ({
        ok: true,
        node: { found: true },
        npm: { found: true },
        installHint: { steps: [], docsUrl: 'x', skillSlug: 'y' },
      })
      h.deps.findFreePort = async () => {
        throw new Error('no port')
      }
      break
    }
    case 'r11': {
      // Simulate a spurious restart spawn after the explicit stop.
      const s = h.deps.spawn
      let n = 0
      h.deps.spawn = (c, a, o) => {
        const ch = s(c, a, o)
        if (n++ === 0) h.spawns.push({ cmd: c, args: [...a], opts: o, child: new FakeChild(888888) })
        return ch
      }
      break
    }
    case 'r15': {
      // Neuter the D2 fix by restoring the PRE-FIX gate verbatim (prune the window,
      // then compare ITS length with the cap — the exact bug). A slow failing spawn
      // then never exhausts, so r15's 'crashed' assertion goes red by name.
      WorkspaceDevServer.prototype.handleCrash = function () {
        const now = this.deps.now()
        this.restartTimes = this.restartTimes.filter((t) => now - t < RESTART_WINDOW_MS)
        const max = this.deps.maxRestarts ?? MAX_RESTARTS_PER_WINDOW
        if (this.restartTimes.length >= max) {
          this.fail(WorkspaceErrorCode.RESTART_EXHAUSTED, 'dev server kept crashing')
          return
        }
        const base = this.deps.restartBackoffMs ?? DEFAULT_RESTART_BACKOFF_MS
        const delay = base * 2 ** this.restartTimes.length
        this.restartTimes.push(now)
        this.restarts += 1
        this.setStatus('starting')
        this.restartTimer = this.deps.setTimer(() => {
          this.restartTimer = null
          void this.beginStart(this.root)
        }, delay)
      }
      break
    }
    case 'r12':
    case 'r13': {
      // The feature under test is "slide set change → restart the server". Mutating it away at
      // runtime (a no-op refreshIndex) is the negative control: r12/r13's spawn-count
      // assertions must then fail (see the `FATIAO_L2_NEGCTL=r12` red run in the report).
      WorkspaceDevServer.prototype.refreshIndex = async function () {
        return { ok: true, value: this.getState() }
      }
      break
    }
    case 'rr': {
      // Make the retry()'s probe fail (5th probe call), leaving the crash loop intact.
      const base = h.deps.probe
      let n = 0
      h.deps.probe = async () => {
        if (n++ < 4) return base()
        return { ok: false, node: { found: false }, npm: { found: false }, reason: 'node-missing', installHint: { steps: [], docsUrl: 'x', skillSlug: 'y' } }
      }
      break
    }
    default:
      break
  }
}

/** Emit the R3 printUrls Local row (ANSI + ┃) and return the awaited start. */
function emitLocal(child, port) {
  const s = stripAnsi('  \x1b[2m┃\x1b[22m  \x1b[1mLocal   \x1b[22m \x1b[36mhttp://localhost:' + port + '/\x1b[39m\n')
  child.stdout.emit('data', s)
}

// ── Rule 1: port probe + argv + forbidden flags + win32 wrap ────────────────
  rule('r1')
{
  const h = harness()
  const srv = new WorkspaceDevServer({ deps: h.deps, sessionId: 's1' })
  const p = srv.start('/proj')
  await flush()
  eq('r1', h.portsWanted[0], DEFAULT_DEV_PORT)
  deepEq('r1', h.spawns[0].args, ['run', 'dev', '--', '--port', String(DEFAULT_DEV_PORT)])
  assert(!argvViolatesPolicy(h.spawns[0].args), 'r1: spawn argv has no --host/--open/--no-skills-check/0.0.0.0')
  assert(!h.spawns[0].args.includes('--host') && !h.spawns[0].args.includes('--open'), 'r1: no --host/--open')
  const win = planLaunchWithExists('/proj', 5173, 'win32', () => false)
  eq('r1', win.command, 'cmd.exe')
  assert(win.args.join(' ').includes('cd /d "/proj"'), 'r1: win32 argv wraps `cd /d "<root>"`')
  assert(win.args.includes('/d') && win.args.includes('/s') && win.args.includes('/c'), 'r1: win32 uses /d /s /c')
  assert(!argvViolatesPolicy(win.args), 'r1: win32 argv has no forbidden flags')
  emitLocal(h.spawns[0].child, DEFAULT_DEV_PORT)
  await p
}

// ── Rule 2: URL parse from ANSI/┃ stdout; stdout port wins ──────────────────
  rule('r2')
{
  const h = harness()
  const srv = new WorkspaceDevServer({ deps: h.deps, sessionId: 's2' })
  const p = srv.start('/proj')
  await flush()
  // plain-text parser unit checks (┃ and | glyphs, ANSI)
  eq('r2', extractLocalUrl('  ┃  Local    http://localhost:5173/').port, 5173)
  eq('r2', extractLocalUrl('  |  Network  http://localhost:5199/').port, 5199)
  // requested 5173, server reports 5174 → stdout wins
  emitLocal(h.spawns[0].child, 5174)
  const res = await p
  eq('r2', res.ok && res.value.port, 5174)
  // The host stays exactly as printed: rewriting it to 127.0.0.1 points the browser view at
  // an address vite is not listening on when `localhost` resolved to ::1 (real-machine E2E,
  // 2026-10-07: blank panel / chrome-error in the dev-server view).
  eq('r2', res.value.url, 'http://localhost:5174/')
  assert(
    extractLocalUrl('  ┃  Local    http://127.0.0.1:6000/').url === 'http://127.0.0.1:6000/',
    'r2: an IPv4-printed URL is preserved verbatim too',
  )
  assert(h.warns.length >= 1, 'r2: port mismatch produced a warning')
}

// ── Rule 3: no duplicate spawn ──────────────────────────────────────────────
  rule('r3')
{
  const h = harness()
  const srv = new WorkspaceDevServer({ deps: h.deps, sessionId: 's3' })
  const a = srv.ensure('/proj')
  const b = srv.ensure('/proj')
  await flush()
  eq('r3', h.spawns.length, 1)
  emitLocal(h.spawns[0].child, 5173)
  await a
  await b
  // a ready server's ensure() neither spawns nor restarts
  await srv.ensure('/proj')
  eq('r3', h.spawns.length, 1)
}

// ── Rule 4: backoff 500/1000/2000 ───────────────────────────────────────────
  rule('r4')
{
  const h = harness()
  const srv = new WorkspaceDevServer({ deps: h.deps, sessionId: 's4' })
  const p = srv.start('/proj')
  await flush()
  emitLocal(h.spawns[0].child, 5173)
  await p
  const delays = []
  for (let i = 0; i < 3; i++) {
    h.spawns[i].child.emit('exit', 1)
    const t = h.clock.pending()[0]
    delays.push(t.ms)
    h.clock.advance(t.ms)
    await flush()
  }
  deepEq('r4', delays, [500, 1000, 2000])
  eq('r4', DEFAULT_RESTART_BACKOFF_MS, 500)
}

// ── Rule 5: exhausted after 3 restarts ──────────────────────────────────────
  rule('r5')
{
  const h = harness()
  const srv = new WorkspaceDevServer({ deps: h.deps, sessionId: 's5' })
  const p = srv.start('/proj')
  await flush()
  emitLocal(h.spawns[0].child, 5173)
  await p
  // 4 crashes: 3 restart, the 4th exhausts
  for (let i = 0; i < 3; i++) {
    h.spawns[i].child.emit('exit', 1)
    h.clock.advance(h.clock.pending()[0].ms)
    await flush()
  }
  h.spawns[3].child.emit('exit', 1)
  await flush()
  const st = srv.getState()
  eq('r5', st.status, 'crashed')
  eq('r5', st.lastError.fatiaoCode, WorkspaceErrorCode.RESTART_EXHAUSTED)
  eq('r5', h.spawns.length, 4)
  eq('r5', h.clock.pending().length, 0)
}

// ── Rule 6: stop TERM → 5s → KILL ───────────────────────────────────────────
  rule('r6')
{
  const h = harness()
  const srv = new WorkspaceDevServer({ deps: h.deps, sessionId: 's6' })
  const p = srv.start('/proj')
  await flush()
  emitLocal(h.spawns[0].child, 5173)
  await p
  const stopP = srv.stop()
  await flush()
  eq('r6', h.kills[0].signal, 'SIGTERM')
  eq('r6', h.kills[0].pid, -h.spawns[0].child.pid) // process GROUP (posix detached)
  eq('r6', h.clock.pending()[0].ms, STOP_GRACE_MS)
  h.clock.advance(STOP_GRACE_MS)
  await stopP
  eq('r6', h.kills[1].signal, 'SIGKILL')
  eq('r6', srv.getState().status, 'stopped')
}

// ── Rule 7: stopAll over registry (RE-KEYED by root — #192) ──────────────────
  rule('r7')
{
  const h = harness()
  const reg = new WorkspaceRegistry(() => h.deps)
  // #192: the key is the ABSOLUTE ROOT alone. `sessA` and `sessB` both opening
  // `/a` now share ONE server (the second getOrCreate returns the first), and a
  // no-session open (`ownerSessionId` undefined) is legal.
  const s1 = reg.getOrCreate('/a', undefined, 'sessA')
  const s2 = reg.getOrCreate('/b', undefined, 'sessA')
  const s3 = reg.getOrCreate('/a') // same root, NO session → dedupes to s1
  eq('r7', reg.size, 2)
  eq('r7', s3 === s1, true)
  eq('r7', reg.get('/a') === s1, true)
  eq('r7', reg.get('/a', 'sessB') === s1, true) // legacy 2-arg form: session arg ignored
  eq('r7', new WorkspaceRegistry(() => h.deps).get('/a'), undefined)
  const p1 = s1.start('/a')
  const p2 = s2.start('/b')
  await flush()
  emitLocal(h.spawns[0].child, 5173)
  emitLocal(h.spawns[1].child, 5174)
  await Promise.all([p1, p2])
  const stopAllP = reg.stopAll()
  await flush()
  h.clock.advance(STOP_GRACE_MS) // each server escalates to SIGKILL → its stop() resolves
  await stopAllP
  eq('r7', reg.size, 0)
  eq('r7', reg.getAll().length, 0)
  eq('r7', h.kills.filter((k) => k.signal === 'SIGTERM').length, 2)
  eq('r7', reg.getAllRoots().length, 0)
  // key format: the root alone, NUL-padded so it can never collide with a path.
  eq('r7', registryKey('/a'), '\u0000/a')
}

// ── Rule 7b: stopForSession tears down ONLY the roots that session owns (#192) ──
  rule('r7b')
{
  const h = harness()
  const reg = new WorkspaceRegistry(() => h.deps)
  const sMine = reg.getOrCreate('/mine', undefined, 'sessA')
  const sOther = reg.getOrCreate('/other', undefined, 'sessB')
  const sDetached = reg.getOrCreate('/detached') // Library-opened, no session
  const p1 = sMine.start('/mine')
  const p2 = sOther.start('/other')
  const p3 = sDetached.start('/detached')
  await flush()
  emitLocal(h.spawns[0].child, 5173)
  emitLocal(h.spawns[1].child, 5174)
  emitLocal(h.spawns[2].child, 5175)
  await Promise.all([p1, p2, p3])
  const stopP = reg.stopForSession('sessA')
  await flush()
  h.clock.advance(STOP_GRACE_MS) // the dispose stop() needs its 5s grace on the virtual clock
  const stopped = await stopP
  eq('r7b', stopped.length, 1)
  eq('r7b', stopped[0], '/mine')
  eq('r7b', reg.get('/mine'), undefined)
  eq('r7b', reg.get('/other') === sOther, true)
  eq('r7b', reg.get('/detached') === sDetached, true)
  // keepRoot survives a delete-teardown (session renamed into a project).
  const p4 = reg.getOrCreate('/mine', undefined, 'sessA').start('/mine')
  await flush()
  emitLocal(h.spawns[3].child, 5176)
  await p4
  const stopP2 = reg.stopForSession('sessA', '/mine')
  await flush()
  h.clock.advance(STOP_GRACE_MS)
  const stopped2 = await stopP2
  eq('r7b', stopped2.length, 0)
  eq('r7b', reg.get('/mine') !== undefined, true)
}

// ── Rule 8: four terminal exit paths each kill at most once ─────────────────
  rule('r8')
{
  // (a) explicit stop: exactly one SIGTERM, no SIGKILL if the child exits
  {
    const h = harness()
    const srv = new WorkspaceDevServer({ deps: h.deps, sessionId: 's8a' })
    const p = srv.start('/proj')
    await flush()
    emitLocal(h.spawns[0].child, 5173)
    await p
    const stopP = srv.stop()
    await flush()
    h.spawns[0].child.emit('exit', null) // child died on TERM
    await stopP
    eq('r8', h.kills.length, 1)
    eq('r8', h.kills[0].signal, 'SIGTERM')
  }
  // (b) stop escalation: exactly one SIGTERM then one SIGKILL
  {
    const h = harness()
    const srv = new WorkspaceDevServer({ deps: h.deps, sessionId: 's8b' })
    const p = srv.start('/proj')
    await flush()
    emitLocal(h.spawns[0].child, 5173)
    await p
    const stopP = srv.stop()
    await flush()
    h.clock.advance(STOP_GRACE_MS)
    await stopP
    deepEq('r8', h.kills.map((k) => k.signal), ['SIGTERM', 'SIGKILL'])
  }
  // (c) start timeout: exactly one SIGKILL
  {
    const h = harness()
    const srv = new WorkspaceDevServer({ deps: h.deps, sessionId: 's8c' })
    const p = srv.start('/proj')
    await flush()
    h.clock.advance(DEFAULT_START_TIMEOUT_MS)
    await p
    eq('r8', h.kills.length, 1)
    eq('r8', h.kills[0].signal, 'SIGKILL')
  }
  // (d) restart-exhausted: child already dead → no extra kill, no new spawn
  {
    const h = harness()
    const srv = new WorkspaceDevServer({ deps: h.deps, sessionId: 's8d' })
    const p = srv.start('/proj')
    await flush()
    emitLocal(h.spawns[0].child, 5173)
    await p
    for (let i = 0; i < 3; i++) {
      h.spawns[i].child.emit('exit', 1)
      h.clock.advance(h.clock.pending()[0].ms)
      await flush()
    }
    h.spawns[3].child.emit('exit', 1)
    await flush()
    eq('r8', h.kills.length, 0)
    eq('r8', h.spawns.length, 4)
  }
}

// ── Rule 9: probe-fail → unavailable + 0 spawns ─────────────────────────────
  rule('r9')
{
  const h = harness({
    probe: async () => ({
      ok: false,
      node: { found: true, version: 'v18.0.0', tooOld: true },
      npm: { found: true },
      reason: 'node-too-old',
      installHint: { steps: ['install node'], docsUrl: 'x', skillSlug: 'y' },
    }),
  })
  const srv = new WorkspaceDevServer({ deps: h.deps, sessionId: 's9' })
  const res = await srv.start('/proj')
  eq('r9', res.ok, false)
  eq('r9', res.fatiaoCode, WorkspaceErrorCode.TOOLCHAIN_MISSING)
  eq('r9', srv.getState().status, 'unavailable')
  eq('r9', h.spawns.length, 0)
  eq('r9', h.portsWanted.length, 0)
}

// ── Rule 10: start timeout → SPAWN_FAILED + kill ────────────────────────────
  rule('r10')
{
  const h = harness()
  const srv = new WorkspaceDevServer({ deps: h.deps, sessionId: 's10' })
  const p = srv.start('/proj')
  await flush()
  h.spawns[0].child.stderr.emit('data', 'boom: vite exploded\n')
  h.clock.advance(DEFAULT_START_TIMEOUT_MS)
  const res = await p
  eq('r10', res.ok, false)
  eq('r10', res.fatiaoCode, WorkspaceErrorCode.SPAWN_FAILED)
  assert(/boom: vite exploded/.test(res.message), 'r10: SPAWN_FAILED message carries the stderr tail')
  eq('r10', h.kills.length, 1)
  eq('r10', h.kills[0].signal, 'SIGKILL')
  eq('r10', srv.getState().status, 'crashed')
}

// ── Rule 11: explicit-stop exit does NOT restart ────────────────────────────
  rule('r11')
{
  const h = harness()
  const srv = new WorkspaceDevServer({ deps: h.deps, sessionId: 's11' })
  const p = srv.start('/proj')
  await flush()
  emitLocal(h.spawns[0].child, 5173)
  await p
  const stopP = srv.stop()
  await flush()
  h.spawns[0].child.emit('exit', 143, 'SIGTERM') // exit caused by our own stop
  await stopP
  eq('r11', h.spawns.length, 1) // no restart spawn
  eq('r11', h.clock.pending().length, 0) // no restart timer
  eq('r11', srv.getState().status, 'stopped')
  eq('r11', srv.getState().lastError, undefined)
}

// ── Bonus: retry() resets the backoff budget + quit hook wiring ─────────────
  rule('rr')
{
  const h = harness()
  const srv = new WorkspaceDevServer({ deps: h.deps, sessionId: 'sr' })
  const p = srv.start('/proj')
  await flush()
  emitLocal(h.spawns[0].child, 5173)
  await p
  for (let i = 0; i < 3; i++) {
    h.spawns[i].child.emit('exit', 1)
    h.clock.advance(h.clock.pending()[0].ms)
    await flush()
  }
  h.spawns[3].child.emit('exit', 1)
  await flush()
  const rp = srv.retry()
  await flush()
  eq('rr', srv.getState().restarts, 0)
  emitLocal(h.spawns[h.spawns.length - 1].child, 5173)
  const rr = await rp
  eq('rr', rr.ok, true)

  // before-quit → stopAll()
  const listeners = {}
  const fakeApp = {
    on: (evt, cb) => {
      listeners[evt] = cb
    },
    removeListener: () => {},
  }
  const reg2 = new WorkspaceRegistry(() => h.deps)
  reg2.getOrCreate('q', '/q')
  registerWorkspaceQuitCleanup(fakeApp, reg2)
  assert(typeof listeners['before-quit'] === 'function', 'rr: before-quit listener installed')
  listeners['before-quit']()
  eq('rr', reg2.size, 0)
}

// ── Rule 15: SLOW failing spawn still exhausts the budget (D2 defect) ───────
// Measured on the box: a 20 s failing `npm run dev` produced 27 restarts in 10
// virtual minutes and stayed 'starting' forever. The old gate pruned
// restartTimes to the last RESTART_WINDOW_MS BEFORE comparing its length with
// MAX_RESTARTS_PER_WINDOW; once a cycle costs more than window/(cap+1) the
// earlier stamps slide out before the next crash is counted, so the gate can
// never fire and the exponential backoff never grows. This case injects a spawn
// that dies after a virtual delay strictly greater than window/cap.
  rule('r15')
{
  const SLOW_FAIL_MS = 25_000 // > RESTART_WINDOW_MS / MAX_RESTARTS_PER_WINDOW (20 000)
  assert(
    SLOW_FAIL_MS > RESTART_WINDOW_MS / MAX_RESTARTS_PER_WINDOW,
    'r15: precondition — a failing spawn slower than RESTART_WINDOW_MS/MAX_RESTARTS_PER_WINDOW',
  )
  const h = harness()
  // Every spawned child dies after a slow virtual delay (the real win-x64 cost).
  const baseSpawn = h.deps.spawn
  h.deps.spawn = (cmd, args, opts) => {
    const child = baseSpawn(cmd, args, opts)
    h.clock.setTimer(() => child.emit('exit', 1), SLOW_FAIL_MS)
    return child
  }
  // Record every timer the manager asks for so the backoff schedule is assertable.
  const timerMs = []
  const baseSetTimer = h.deps.setTimer
  h.deps.setTimer = (fn, ms) => {
    timerMs.push(ms)
    return baseSetTimer(fn, ms)
  }
  const srv = new WorkspaceDevServer({ deps: h.deps, sessionId: 's15' })
  const p = srv.start('/proj')
  await flush()
  // Drive the virtual clock until the budget trips (or the guard gives up → red).
  for (let i = 0; i < 40 && srv.getState().status !== 'crashed'; i++) {
    const due = h.clock.pending()[0]
    if (!due) break
    h.clock.advance(Math.max(1, due.at - h.clock.now))
    await flush(8)
  }
  void p.catch(() => {})
  const st = srv.getState()
  eq('r15', st.status, 'crashed')
  eq('r15', st.lastError && st.lastError.fatiaoCode, WorkspaceErrorCode.RESTART_EXHAUSTED)
  eq('r15', st.restarts, MAX_RESTARTS_PER_WINDOW)
  eq('r15', h.spawns.length, MAX_RESTARTS_PER_WINDOW + 1)
  eq('r15', h.clock.pending().length, 0)
  // Backoff is driven by the SAME consecutive counter → monotonic 500/1000/2000.
  const backoff = timerMs.filter((ms) => ms !== SLOW_FAIL_MS && ms !== DEFAULT_START_TIMEOUT_MS)
  deepEq('r15', backoff, [500, 1000, 2000])
  // "restarts stops climbing": 10 more virtual minutes change nothing.
  const spawnsAtCrash = h.spawns.length
  for (let i = 0; i < 10; i++) {
    h.clock.advance(60_000)
    await flush(8)
  }
  eq('r15', srv.getState().status, 'crashed')
  eq('r15', srv.getState().restarts, st.restarts)
  eq('r15', h.spawns.length, spawnsAtCrash)
  // A deliberate retry() clears the consecutive count (the counter's second reset).
  const rp = srv.retry()
  await flush()
  eq('r15', srv.getState().restarts, 0)
  eq('r15', srv.getState().status, 'starting')
  emitLocal(h.spawns[h.spawns.length - 1].child, 5173)
  const rr = await rp
  eq('r15', rr.ok, true)
  eq('r15', srv.getState().status, 'ready')
}

// ── Rule 16: 'ready' resets the consecutive counter (and the backoff) ──────
  rule('r16')
{
  const h = harness()
  const timerMs = []
  const baseSetTimer = h.deps.setTimer
  h.deps.setTimer = (fn, ms) => {
    timerMs.push(ms)
    return baseSetTimer(fn, ms)
  }
  const srv = new WorkspaceDevServer({ deps: h.deps, sessionId: 's16' })
  const p = srv.start('/proj')
  await flush()
  emitLocal(h.spawns[0].child, 5173)
  await p
  // crash → 500, then a SUCCESSFUL ready, then crash again → 500 again (not 1000).
  h.spawns[0].child.emit('exit', 1)
  h.clock.advance(h.clock.pending()[0].ms)
  await flush()
  emitLocal(h.spawns[1].child, 5173)
  await flush()
  eq('r16', srv.getState().status, 'ready')
  h.spawns[1].child.emit('exit', 1)
  h.clock.advance(h.clock.pending()[0].ms)
  await flush()
  // 500 → success reset → 500, 1000, 2000, then the 4th consecutive crash trips.
  for (let i = 0; i < 2; i++) {
    h.spawns[i + 2].child.emit('exit', 1)
    h.clock.advance(h.clock.pending()[0].ms)
    await flush()
  }
  h.spawns[4].child.emit('exit', 1)
  await flush()
  const backoff = timerMs.filter((ms) => ms !== DEFAULT_START_TIMEOUT_MS)
  deepEq('r16', backoff, [500, 500, 1000, 2000])
  const st = srv.getState()
  eq('r16', st.status, 'crashed')
  eq('r16', st.lastError && st.lastError.fatiaoCode, WorkspaceErrorCode.RESTART_EXHAUSTED)
  eq('r16', st.restarts, 4) // one before the success + three after it
  eq('r16', h.spawns.length, 5)
}

// ── defaultDevServerDeps shape ──────────────────────────────────────────────
{
  const d = defaultDevServerDeps()
  assert(typeof d.spawn === 'function', 'defaults: spawn')
  assert(typeof d.kill === 'function', 'defaults: kill')
  assert(typeof d.now === 'function', 'defaults: now')
  assert(typeof d.setTimer === 'function', 'defaults: setTimer')
  assert(typeof d.clearTimer === 'function', 'defaults: clearTimer')
  assert(typeof d.existsSync === 'function', 'defaults: existsSync')
  assert(typeof d.createSlideWatcher === 'function', 'defaults: createSlideWatcher (bug F5 slide rescan)')
  assert(typeof d.probe === 'function', 'defaults: probe')
  const probe = await d.probe()
  assert(probe && typeof probe.ok === 'boolean', 'defaults: probe() resolves a real ProbeResult (L1 probeToolchain)')
  assert(probe.installHint && probe.installHint.docsUrl, 'defaults: probe() has installHint.docsUrl')
  assert(probe.node && probe.npm && 'found' in probe.node && 'found' in probe.npm, 'defaults: probe() has node/npm entries')
}

// ── env overrides: start timeout + restart backoff base ─────────────────────
{
  // FATIAO_WORKSPACE_START_TIMEOUT_MS retimes the ready deadline.
  const h = harness({ env: { FATIAO_WORKSPACE_START_TIMEOUT_MS: '1234' } })
  const srv = new WorkspaceDevServer({ deps: h.deps, sessionId: 'env1' })
  const p = srv.start('/proj')
  await flush()
  eq('env', h.clock.pending()[0].ms, 1234)
  h.clock.advance(1234)
  const res = await p
  eq('env', res.fatiaoCode, WorkspaceErrorCode.SPAWN_FAILED)

  // FATIAO_WORKSPACE_RESTART_BACKOFF_MS rescales the exponential base.
  const h2 = harness({ env: { FATIAO_WORKSPACE_RESTART_BACKOFF_MS: '100' } })
  const srv2 = new WorkspaceDevServer({ deps: h2.deps, sessionId: 'env2' })
  const p2 = srv2.start('/proj')
  await flush()
  emitLocal(h2.spawns[0].child, 5173)
  await p2
  const d2 = []
  for (let i = 0; i < 2; i++) {
    h2.spawns[i].child.emit('exit', 1)
    const t = h2.clock.pending()[0]
    d2.push(t.ms)
    h2.clock.advance(t.ms)
    await flush()
  }
  deepEq('env', d2, [100, 200])

  // Invalid values fall back to the defaults.
  const h3 = harness({ env: { FATIAO_WORKSPACE_START_TIMEOUT_MS: 'nope' } })
  const srv3 = new WorkspaceDevServer({ deps: h3.deps, sessionId: 'env3' })
  const p3 = srv3.start('/proj')
  await flush()
  eq('env', h3.clock.pending()[0].ms, DEFAULT_START_TIMEOUT_MS)
  h3.clock.advance(DEFAULT_START_TIMEOUT_MS)
  await p3
}

// ── Rule 12: slide SET change → ONE deliberate restart (bug F5) ─────────────
  rule('r12')
{
  const watchers = []
  const h = harness({
    createSlideWatcher: () => {
      const w = makeFakeWatcher()
      watchers.push(w)
      return w
    },
  })
  const srv = new WorkspaceDevServer({ deps: h.deps, sessionId: 's12' })
  const p = srv.start('/proj')
  await flush()
  emitLocal(h.spawns[0].child, 5173)
  await p
  eq('r12', watchers.length, 1)
  eq('r12', watchers[0].started, 1)
  // A slide appeared: the watcher fires once; the manager must restart the child.
  watchers[0].emit({ added: ['x1-sample'], removed: [] })
  await flush(8)
  eq('r12', h.spawns.length, 1) // still stopping (grace not elapsed) — no premature spawn
  h.clock.advance(STOP_GRACE_MS)
  await flush(8)
  eq('r12', h.spawns.length, 2) // exactly one deliberate restart
  emitLocal(h.spawns[1].child, 5173)
  await flush(8)
  eq('r12', srv.getState().status, 'ready')
  eq('r12', h.kills.filter((k) => k.signal === 'SIGTERM').length, 1) // SIGTERM, not a crash
  // A deliberate refresh must NOT consume the crash-restart budget.
  eq('r12', srv.getState().restarts, 0)
}

// ── Rule 13: mid-start / mid-refresh changes merge into ONE follow-up ───────
  rule('r13')
{
  const watchers = []
  const h = harness({
    createSlideWatcher: () => {
      const w = makeFakeWatcher()
      watchers.push(w)
      return w
    },
  })
  const srv = new WorkspaceDevServer({ deps: h.deps, sessionId: 's13' })
  const p = srv.start('/proj')
  await flush()
  emitLocal(h.spawns[0].child, 5173)
  await p
  watchers[0].emit({ added: ['a'], removed: [] })
  await flush(8)
  h.clock.advance(STOP_GRACE_MS)
  await flush(8)
  eq('r13', h.spawns.length, 2) // refresh #1 is now STARTING
  watchers[0].emit({ added: ['b'], removed: [] }) // change DURING starting
  await flush(8)
  eq('r13', h.spawns.length, 2) // merged — no second concurrent spawn
  emitLocal(h.spawns[1].child, 5173) // refresh #1 finishes
  await flush(8)
  h.clock.advance(STOP_GRACE_MS)
  await flush(8)
  eq('r13', h.spawns.length, 3) // exactly one merged follow-up, not two
  emitLocal(h.spawns[2].child, 5173)
  await flush(8)
  eq('r13', srv.getState().status, 'ready')
  eq('r13', watchers.length, 1) // watcher reused across restarts, never recreated
}

// ── Rule 14: dispose() closes the watcher ───────────────────────────────────
  rule('r14')
{
  const watchers = []
  const h = harness({
    createSlideWatcher: () => {
      const w = makeFakeWatcher()
      watchers.push(w)
      return w
    },
  })
  const srv = new WorkspaceDevServer({ deps: h.deps, sessionId: 's14' })
  const p = srv.start('/proj')
  await flush()
  emitLocal(h.spawns[0].child, 5173)
  await p
  const dp = srv.dispose()
  await flush()
  h.clock.advance(STOP_GRACE_MS)
  await dp
  eq('r14', watchers[0].closed, 1)
  eq('r14', srv.getState().status, 'stopped')
  // A change after dispose must not spawn anything.
  watchers[0].emit({ added: ['late'], removed: [] })
  await flush(8)
  eq('r14', h.spawns.length, 1)
}

// ── C1: dual-stack port probe (Mac smoking gun: ::1 occupied ≠ free) ─────────
function fakeCreateServer(table) {
  return () => {
    let errListener
    return {
      once(event, listener) {
        if (event === 'error') errListener = listener
      },
      listen(_port, host, cb) {
        const r = table[host] ?? { ok: true }
        if (r.ok) cb()
        else errListener?.({ code: r.code })
      },
      close(cb) {
        cb?.()
      },
    }
  }
}

{
  const takenV6 = await portIsFreeDualStack(
    5173,
    fakeCreateServer({
      '127.0.0.1': { ok: true },
      '::1': { ok: false, code: 'EADDRINUSE' },
    }),
  )
  assert(!takenV6, 'c1: port taken on ::1 is NOT returned as free')

  const absentV6 = await portIsFreeDualStack(
    5173,
    fakeCreateServer({
      '127.0.0.1': { ok: true },
      '::1': { ok: false, code: 'EADDRNOTAVAIL' },
    }),
  )
  assert(absentV6, 'c1: IPv6-absent codes skip ::1 and still treat v4-free as free')
  assert(IPV6_ABSENT_CODES.has('EADDRNOTAVAIL'), 'c1: EADDRNOTAVAIL is an IPv6-absent code')
  assert(IPV6_ABSENT_CODES.has('EAFNOSUPPORT'), 'c1: EAFNOSUPPORT is an IPv6-absent code')

  const bothFree = await portIsFreeDualStack(
    5173,
    fakeCreateServer({
      '127.0.0.1': { ok: true },
      '::1': { ok: true },
    }),
  )
  assert(bothFree, 'c1: free on both stacks is free')

  const takenV4 = await portIsFreeDualStack(
    5173,
    fakeCreateServer({
      '127.0.0.1': { ok: false, code: 'EADDRINUSE' },
      '::1': { ok: true },
    }),
  )
  assert(!takenV4, 'c1: port taken on 127.0.0.1 is not free')

  const { readFileSync } = await import('node:fs')
  const { fileURLToPath } = await import('node:url')
  const { dirname, join } = await import('node:path')
  const src = readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'devServer.ts'), 'utf8')
  assert(/if \(!v6\.ok\) return false/.test(src), 'c1: occupied-on-v6 branch is `if (!v6.ok) return false`')
}

// ── C2: extractLocalUrl keeps [::1] verbatim ────────────────────────────────
{
  const got = extractLocalUrl('  Local  http://[::1]:5175/')
  eq('c2', got && got.port, 5175)
  eq('c2', got && got.url, 'http://[::1]:5175/')
  assert(got && got.url !== 'http://127.0.0.1:5175/', 'c2: [::1] is not rewritten to 127.0.0.1')
}

// ── C3: start()/ensure() with in-flight pendingStart awaits it ───────────────
  rule('c3')
{
  const h = harness()
  const srv = new WorkspaceDevServer({ deps: h.deps, sessionId: 'c3' })
  const first = srv.start('/proj')
  await flush()
  eq('c3', srv.getState().status, 'starting')
  const second = srv.start('/proj')
  const third = srv.ensure('/proj')
  eq('c3', h.spawns.length, 1)
  emitLocal(h.spawns[0].child, 5173)
  const [a, b, c] = await Promise.all([first, second, third])
  eq('c3', a.ok && a.value.status, 'ready')
  eq('c3', b.ok && b.value.status, 'ready')
  eq('c3', c.ok && c.value.status, 'ready')
  eq('c3', a.value.url, b.value.url)
  assert(a.ok && a.value.status !== 'starting', 'c3: awaited start is not starting')
}

// ── E: win32 spawn uses windowsVerbatimArguments (quoted .cmd is not a command name) ──
{
  const bin = planLaunchWithExists('/proj', 5173, 'win32', () => true)
  eq('e1', bin.windowsVerbatimArguments, true)
  eq('e1', bin.command, 'cmd.exe')
  assert(bin.args.includes('/d') && bin.args.includes('/s') && bin.args.includes('/c'), 'e1: win32 bin uses /d /s /c')
  const binText = bin.args.join(' ')
  assert(binText.includes('cd /d "/proj"'), 'e1: win32 bin cmd text includes cd /d "/proj"')
  assert(
    /"[^"]*open-slide\.cmd" dev --port 5173/.test(binText),
    'e1: win32 bin cmd text includes quoted open-slide.cmd + port',
  )

  const posix = planLaunchWithExists('/proj', 5173, 'linux', () => true)
  assert(posix.command.includes('open-slide') && posix.command !== 'cmd.exe', 'e2: posix command is the bin path')
  assert(!posix.windowsVerbatimArguments, 'e2: posix windowsVerbatimArguments is falsy')

  const npm = planLaunchWithExists('/proj', 5173, 'win32', () => false)
  eq('e4', npm.windowsVerbatimArguments, true)
  eq('e4', npm.command, 'cmd.exe')
  assert(npm.args.join(' ').includes('cd /d "/proj"'), 'e4: npm fallback quotes the root')

  {
    const h = harness({ platform: 'win32', existsSync: () => true })
    const srv = new WorkspaceDevServer({ deps: h.deps, sessionId: 'e3w' })
    const p = srv.start('/proj')
    await flush()
    eq('e3', h.spawns[0].opts.windowsVerbatimArguments, true)
    emitLocal(h.spawns[0].child, 5173)
    await p
  }
  {
    const h = harness({ platform: 'linux', existsSync: () => true })
    const srv = new WorkspaceDevServer({ deps: h.deps, sessionId: 'e3p' })
    const p = srv.start('/proj')
    await flush()
    assert(!h.spawns[0].opts.windowsVerbatimArguments, 'e3: posix spawn opts.windowsVerbatimArguments is falsy')
    emitLocal(h.spawns[0].child, 5173)
    await p
  }
}

console.log('\ndevServer.selfcheck: all passed')
