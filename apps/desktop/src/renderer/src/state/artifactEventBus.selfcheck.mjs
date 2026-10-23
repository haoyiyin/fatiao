/**
 * #162 — one `artifact:changed` listener per window, not per card.
 *
 * Run from the repo root:
 *   node --import tsx apps/desktop/src/renderer/src/state/artifactEventBus.selfcheck.mjs
 *
 * Defect: every mounted `ArtifactChatCard` (and `ArtifactView`, and
 * `useArtifactDraft`) called `window.api.onArtifactChanged(...)` itself. That is an
 * `ipcRenderer.on` EventEmitter add, so 84 cards ⇒
 * `MaxListenersExceededWarning: 11 artifact:changed listeners added` and 84 wakeups
 * per broadcast. `SessionContext.tsx` already had the right shape (one listener).
 *
 * This gate drives the REAL `state/artifactEvents.ts` against a stub
 * `window.api` that counts installs/removals, so the assertions below can only pass
 * when the fan-out actually exists:
 *   (a) N=84 subscribers ⇒ exactly ONE `onArtifactChanged` install;
 *   (b) one payload reaches all 84 subscribers;
 *   (c) after unsubscribing 83: still 1 install, the survivor still receives;
 *   (d) unsubscribing the last ⇒ the install is removed (`off` called, 0 live);
 *   (e) a throwing subscriber does not stop the others;
 *   (f) source scan: the three consumer files hold no direct
 *       `api.onArtifactChanged(` call, and `SessionContext.tsx` is deliberately
 *       excluded (per-window, not per-card — and another lane owns that file).
 *
 * Mutation replay (one line, printed below): revert one consumer file's
 * `subscribeArtifactChanged(` back to `window.api.onArtifactChanged(` ⇒ (f) goes RED
 * by name. The counter half (a)-(e) is mutated by making the bridge install per
 * subscriber — the gate re-imports a mutated COPY of the module in a temp dir.
 */
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync, mkdtempSync, rmSync, mkdirSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { tmpdir } from 'node:os'
import { createHash } from 'node:crypto'

const here = dirname(fileURLToPath(import.meta.url))
const moduleFile = join(here, 'artifactEvents.ts')
const CONSUMERS = [
  join(here, '..', 'chat', 'ArtifactChatCard.tsx'),
  join(here, '..', 'output', 'ArtifactView.tsx'),
  join(here, '..', 'output', 'editors', 'useArtifactDraft.ts'),
]

let n = 0
const ok = (cond, msg) => {
  n++
  if (!cond) {
    console.error(`FAIL: ${msg}`)
    process.exit(1)
  }
}

// ── stub window.api: a REAL EventEmitter with the default limit of 10, so the
// stub reproduces the shipped symptom exactly: the 11th `on` emits
// `MaxListenersExceededWarning: 11 artifact:changed listeners added`. We count
// installs/removals AND collect every process warning.
import { EventEmitter } from 'node:events'

let installs = 0
let offs = 0
const emitter = new EventEmitter() // default maxListeners = 10, on purpose
const warnings = []
process.on('warning', (w) => warnings.push(`${w.name}: ${w.message}`))
globalThis.window = {
  api: {
    onArtifactChanged(cb) {
      installs++
      emitter.on('artifact:changed', cb)
      return () => {
        offs++
        emitter.removeListener('artifact:changed', cb)
      }
    },
  },
}

const bus = await import('./artifactEvents.ts')

/** Live handlers on the stub emitter. */
const live = {
  get size() {
    return emitter.listenerCount('artifact:changed')
  },
}

function broadcast(payload) {
  emitter.emit('artifact:changed', payload)
}

/** Warnings are emitted on the next tick — let the queue drain. */
const tick = () => new Promise((r) => setImmediate(r))

// ── (a) 84 subscribers ⇒ exactly one install ───────────────────────────────
const N = 84
const received = new Array(N).fill(0)
const seen = new Array(N).fill(null)
const unsubs = []
for (let i = 0; i < N; i++) {
  unsubs.push(
    bus.subscribeArtifactChanged((p) => {
      received[i] += 1
      seen[i] = p
    }),
  )
}
ok(installs === 1, `(a) ${N} subscribers must install exactly ONE artifact:changed listener (got ${installs})`)
ok(live.size === 1, `(a) exactly one live window.api handler (got ${live.size})`)
ok(bus.artifactChangedBusState().subscribers === N, `(a) bus reports ${N} subscribers (got ${bus.artifactChangedBusState().subscribers})`)
// The shipped defect verbatim: 84 per-card listeners ⇒ this warning in the console.
await tick()
const maxWarn = warnings.filter((w) => w.includes('MaxListenersExceededWarning'))
ok(maxWarn.length === 0, `(a) no MaxListenersExceededWarning with ${N} cards (got: ${maxWarn.join(' | ')})`)

// ensureArtifactChangedBridge() is idempotent — a second call must not reinstall.
bus.ensureArtifactChangedBridge()
ok(installs === 1, `(a) ensureArtifactChangedBridge() is idempotent (installs=${installs})`)

// ── (b) one payload reaches all 84 ─────────────────────────────────────────
const payload = { artifactId: 'art_1', sessionId: 'sess_1', meta: { format: 'document', title: 'x' } }
broadcast(payload)
ok(received.every((c) => c === 1), `(b) every subscriber got the payload exactly once (got ${JSON.stringify(received.slice(0, 5))}…)`)
ok(seen[83] && seen[83].artifactId === 'art_1', '(b) the last subscriber saw the real payload')

// ── (c) unsubscribe 83 ⇒ still one install, survivor still receives ────────
for (let i = 0; i < N - 1; i++) unsubs[i]()
ok(installs === 1, `(c) dropping 83 subscribers must not re-install (installs=${installs})`)
ok(live.size === 1, `(c) the window.api handler stays installed (live=${live.size})`)
ok(offs === 0, `(c) no removal while a subscriber remains (offs=${offs})`)
ok(bus.artifactChangedBusState().subscribers === 1, `(c) one subscriber left (got ${bus.artifactChangedBusState().subscribers})`)
broadcast({ artifactId: 'art_2' })
ok(received[83] === 2, `(c) the surviving subscriber still gets payloads (got ${received[83]})`)

// ── (d) unsubscribe the last ⇒ the install is removed ──────────────────────
unsubs[N - 1]()
ok(offs === 1, `(d) last unsubscribe must call the window.api uninstaller (offs=${offs})`)
ok(live.size === 0, `(d) zero live window.api handlers (got ${live.size})`)
ok(bus.artifactChangedBusState().installed === false, '(d) bus reports the bridge as uninstalled')
ok(bus.artifactChangedBusState().subscribers === 0, '(d) bus reports 0 subscribers')

// A subscriber arriving after a full drain re-installs exactly once (lazy).
const lateHits = []
const lateOff = bus.subscribeArtifactChanged((p) => lateHits.push(p))
ok(installs === 2, `(d) a NEW subscriber after a full drain installs again (installs=${installs})`)
broadcast({ artifactId: 'art_3' })
ok(lateHits.length === 1, '(d) the re-installed bridge delivers')
lateOff()
ok(live.size === 0, '(d) draining again leaves 0 live handlers')

// ── (e) a throwing subscriber does not stop the others ─────────────────────
const order = []
const offThrow = bus.subscribeArtifactChanged(() => {
  order.push('throw')
  throw new Error('boom from a card')
})
const offAfter = bus.subscribeArtifactChanged(() => order.push('after'))
const origError = console.error
const errors = []
console.error = (...a) => errors.push(a.join(' '))
try {
  broadcast({ artifactId: 'art_4' })
} finally {
  console.error = origError
}
ok(order.join(',') === 'throw,after', `(e) a throwing subscriber must not stop later ones (order=${order.join(',')})`)
ok(errors.some((e) => e.includes('boom from a card')), '(e) the throw is surfaced through console.error (not swallowed silently)')
offThrow()
offAfter()
ok(bus.artifactChangedBusState().subscribers === 0 && live.size === 0, '(e) cleanup leaves the bus fully drained')

// ── (f) source scan: no consumer holds a direct IPC subscription ───────────
const DIRECT = /(?:\bapi\s*\.\s*onArtifactChanged|\bwindow\.api\.onArtifactChanged)\s*\(/

function sourceProblems(sources) {
  const fails = []
  for (const { label, src } of sources) {
    if (DIRECT.test(src)) fails.push(`${label} still calls api.onArtifactChanged( directly (per-card listener)`)
    if (!src.includes('subscribeArtifactChanged(')) fails.push(`${label} does not subscribe through the artifactEvents fan-out`)
  }
  return fails
}

const sources = CONSUMERS.map((f) => ({ label: relative(process.cwd(), f), src: readFileSync(f, 'utf8') }))
const srcFails = sourceProblems(sources)
ok(srcFails.length === 0, `(f) consumer sources: ${srcFails.join('; ')}`)

// SessionContext.tsx is EXCLUDED on purpose: its two subscriptions are one per WINDOW
// (the session store + the external-create relay), which is the correct shape the plan
// points at — and that file belongs to another lane this wave. Assert the exclusion is
// really only that file: every other renderer source that mentions onArtifactChanged
// must be a declaration (env.d.ts / preload / harness) or the fan-out module itself.
const { readdirSync } = await import('node:fs')
function walkSources(dir, out) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (e.name === 'node_modules' || e.name.startsWith('dist') || e.name === 'out') continue
    const p = join(dir, e.name)
    if (e.isDirectory()) walkSources(p, out)
    else if (e.isFile() && /\.(ts|tsx)$/.test(e.name)) out.push(p)
  }
}
const rendererRoot = join(here, '..')
const all = []
walkSources(rendererRoot, all)
const EXCLUDED = new Set([join(here, 'SessionContext.tsx'), join(here, 'artifactEvents.ts')])
const strays = []
for (const f of all) {
  if (EXCLUDED.has(f)) continue
  const src = readFileSync(f, 'utf8')
  if (DIRECT.test(src)) strays.push(relative(rendererRoot, f))
}
ok(strays.length === 0, `(f) no renderer source outside SessionContext/artifactEvents subscribes directly: ${strays.join(', ')}`)
const sessCtx = readFileSync(join(here, 'SessionContext.tsx'), 'utf8')
ok(sessCtx.includes('onArtifactChanged'), '(f) SessionContext keeps its own per-window subscriptions (documented exclusion)')

// ── MUTATION 1 (behaviour): the bridge installs one listener per subscriber ──
// A temp copy of the module with `if (uninstall) return` removed — i.e. the exact
// "per-card listener" bug, expressed one line deep. (a) must go RED.
function sha256Of(p) {
  return createHash('sha256').update(readFileSync(p)).digest('hex')
}

async function mutatedBusRun(label, from, to, probe) {
  const dir = mkdtempSync(join(tmpdir(), 'fatiao-162-'))
  try {
    const copy = join(dir, 'artifactEvents.ts')
    const orig = readFileSync(moduleFile, 'utf8')
    ok(orig.includes(from), `${label}: mutation anchor present in the shipped module`)
    writeFileSync(copy, orig.replace(from, to))
    // Fresh stub counters for the mutated module run in an isolated child.
    const script = join(dir, 'probe.mjs')
    writeFileSync(
      script,
      `import { EventEmitter } from 'node:events'
import { setImmediate as tick } from 'node:timers/promises'
let installs = 0
const emitter = new EventEmitter()
const warnings = []
process.on('warning', (w) => warnings.push(w.name + ': ' + w.message))
globalThis.window = { api: { onArtifactChanged(cb) { installs++; emitter.on('artifact:changed', cb); return () => emitter.removeListener('artifact:changed', cb) } } }
const bus = await import(${JSON.stringify(pathToFileURL(copy).href)})
const unsubs = []
for (let i = 0; i < 84; i++) unsubs.push(bus.subscribeArtifactChanged(() => {}))
await tick()
const maxWarn = warnings.filter((w) => w.includes('MaxListenersExceededWarning'))
const fails = []
if (maxWarn.length) fails.push('(a) no MaxListenersExceededWarning with 84 cards (got: ' + maxWarn.join(' | ') + ')')
${probe}
console.log(JSON.stringify({ fails, installs, live: emitter.listenerCount('artifact:changed') }))
`,
    )
    const { spawnSync } = await import('node:child_process')
    const r = spawnSync(process.execPath, ['--import', 'tsx', script], {
      cwd: process.cwd(),
      encoding: 'utf8',
      env: process.env,
    })
    ok(r.status === 0, `${label}: mutated probe ran (status=${r.status}, ${(r.stderr || '').slice(0, 400)})`)
    const out = JSON.parse((r.stdout || '{}').trim().split('\n').pop() || '{}')
    return out
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

const mut1 = await mutatedBusRun(
  'M1',
  'if (uninstall) return',
  '/* mutation: no single-install guard */',
  `if (installs !== 1) fails.push('(a) 84 subscribers must install exactly ONE listener (got ' + installs + ')')
if (emitter.listenerCount('artifact:changed') !== 1) fails.push('(a) exactly one live handler (got ' + emitter.listenerCount('artifact:changed') + ')')`,
)
ok(mut1.fails.length > 0, 'MUTATION M1 (per-subscriber install) must be RED for (a)')
console.log(`MUTATION M1 RED: ${mut1.fails.join('; ')} [installs=${mut1.installs}, live=${mut1.live}]`)

// ── MUTATION 2 (source): one card reverts to a direct IPC subscription ──────
// In-memory: same (f) checker over a card source with the fan-out line swapped.
const cardPath = CONSUMERS[0]
const cardOrig = readFileSync(cardPath, 'utf8')
const cardMutated = cardOrig.replace(
  'const unsub = subscribeArtifactChanged((payload) => {',
  'const unsub = window.api.onArtifactChanged((payload: unknown) => {',
)
ok(cardMutated !== cardOrig, 'MUTATION M2: anchor present in ArtifactChatCard.tsx')
const mut2Fails = sourceProblems([{ label: 'ArtifactChatCard.tsx (mutated)', src: cardMutated }])
ok(mut2Fails.length > 0, 'MUTATION M2 (one card back to a direct listener) must be RED for (f)')
console.log(`MUTATION M2 RED: ${mut2Fails.join('; ')}`)

// File hashes, before/after the mutation replays: the shipped tree is untouched.
console.log(`sha256 ${relative(process.cwd(), cardPath)} = ${sha256Of(cardPath)}`)
console.log(`sha256 state/artifactEvents.ts = ${sha256Of(moduleFile)}`)

console.log(`PASSED ${n} assertions`)
