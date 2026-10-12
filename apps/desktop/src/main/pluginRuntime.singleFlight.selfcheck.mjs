#!/usr/bin/env node
/**
 * W2-C (mac R2-B12) — the pack backend load is single-flight per slug.
 *
 *   run: node apps/desktop/src/main/pluginRuntime.singleFlight.selfcheck.mjs
 *
 * Drives the REAL `loadPackBackend` from ./pluginRuntime.ts in plain node (same
 * idiom as pluginRuntime.agentSeat.selfcheck.mjs: node's type stripper + a
 * resolve hook for the extensionless relative specifiers). pluginRuntime only
 * imports electron TRANSITIVELY AS TYPES, so the real module loads — no stub
 * needed, and no `plugins/singleFlight.ts` helper extraction was necessary
 * (this is the primary route the plan asked for; the helper fallback is unused).
 *
 * A temp pack dir under the qa10 scratch root ships a backend.js whose
 * register():
 *   - appends an `import` marker at module scope and a `register`/`tool:*`
 *     marker per call into ONE counter tempfile, so "how often did the module
 *     really get imported / registered" is observable across the cache-busted
 *     (`?v=N`) module instances the loader creates,
 *   - registers the same tool names a racing second load would register
 *     (`file.grep`, `file.search` — the mac error named `file.search`),
 *   - awaits an artificial 50ms delay BETWEEN the two registerTool calls, so
 *     concurrent loads are guaranteed to overlap inside register(): without the
 *     lock the `[hostBridge <slug>] duplicate tool: file.grep` throw is
 *     deterministic instead of a timing coin flip.
 *
 * Case 1 — N=5 concurrent loadPackBackend for one slug (the enable-transition
 *   vs family-sync race from mac R2-B12):
 *     1. no caller throws, and no rejection mentions 'duplicate tool',
 *     2. exactly ONE effective import + ONE register,
 *     3. activePackBackends.has(slug) true at the end (pack NOT half-dead) and
 *        its registered handler executes,
 *     4. disposer count sane (exactly what ONE register contributed),
 *     5. the post-lock steps still run for the owner: setDataRoot applied once
 *        and the app-ready replay executed exactly once across all 5 callers,
 *     6. the has(slug) fast path still short-circuits a later load.
 * Case 2 — sequential disposePackBackend + reload stays green: the lock must
 *   already be gone when the reload arrives, otherwise the reload would await a
 *   stale resolved promise, return, and leave the pack dead.
 * Case 3 — a FAILED load must not wedge the slug: register() throwing rejects
 *   every caller (fail-closed, pack-attributed error, never a duplicate-tool
 *   error) AND releases the lock, so the next load retries.
 *
 * Mutation proofs (run against a temporary revert of pluginRuntime.ts):
 *   A remove the single-flight (old code path)      → case 1 red, 14 failures,
 *     'duplicate tool: file.grep' verbatim.
 *   B keep the lock but drop the `finally` delete    → case 2/3 red (11 checks).
 *   C keep the lock but drop the has(slug) fast path → case 1 no-op check red.
 */
import { registerHooks } from 'node:module'
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (
      (specifier.startsWith('./') || specifier.startsWith('../')) &&
      !/\.(ts|mjs|cjs|js|json)$/.test(specifier)
    ) {
      return nextResolve(specifier + '.ts', context)
    }
    return nextResolve(specifier, context)
  },
})

const { loadPackBackend, activePackBackends, disposePackBackend } = await import(
  './pluginRuntime.ts'
)
const { emitHostLifecycle, hasHostReadyEmitted } = await import('./plugins/hostBridge.ts')

let failed = 0
function check(name, cond, detail) {
  if (cond) console.log(`PASS  ${name}`)
  else {
    failed++
    console.log(`FAIL  ${name}${detail ? ` — ${detail}` : ''}`)
  }
}

// ── scratch root: qa10 pi tmp when present, otherwise os.tmpdir() ───────────
// Lane rule: temp pack dirs live under /home/user/ff-e2e/qa10/pi/tmp/. The
// fallback keeps this selfcheck runnable on boxes where that path is absent.
const SCRATCH_HINT = '/home/user/ff-e2e/qa10/pi/tmp'
const scratchBase = existsSync(SCRATCH_HINT) ? SCRATCH_HINT : tmpdir()
const scratch = mkdtempSync(join(scratchBase, 'fatiao-w2c-singleflight-'))

const SLUG = 'sfpk'
const DELAY_MS = 50
const N = 5

/**
 * Writes <dataRoot>/agent/plugins/<SLUG>/{plugin.json,backend.js}.
 * variant:
 *   'race'   register file.grep → await 50ms → register file.search,
 *            then a setDataRoot service + an app-ready lifecycle handler, and
 *            return a disposer (the loader pushes it as an extra disposer).
 *   'broken' register file.grep, then throw (register() fails).
 *   'fixed'  register file.grep only (case 3's retry).
 */
function makePack(dataRoot, variant, counterPath) {
  const packDir = join(dataRoot, 'agent', 'plugins', SLUG)
  mkdirSync(packDir, { recursive: true })
  writeFileSync(
    join(packDir, 'plugin.json'),
    JSON.stringify({ id: SLUG, name: SLUG, version: '1.0.0', api: 2, bricks: [], capabilities: {} }),
  )
  const p = JSON.stringify(counterPath)
  const body =
    variant === 'broken'
      ? `  bridge.registerTool('file.grep', async () => 'grep')
  appendFileSync(C, 'tool:file.grep\\n')
  throw new Error('boom from register()')
`
      : variant === 'fixed'
        ? `  bridge.registerTool('file.grep', async () => 'grep')
  appendFileSync(C, 'tool:file.grep\\n')
`
        : `  bridge.registerTool('file.grep', async () => 'grep')
  appendFileSync(C, 'tool:file.grep\\n')
  await new Promise((r) => setTimeout(r, ${DELAY_MS}))
  bridge.registerTool('file.search', async () => 'search')
  appendFileSync(C, 'tool:file.search\\n')
`
  // The returned disposer is LAST so a racing load collides on the TOOL names
  // (the exact mac error) instead of on the service name.
  const tail =
    variant === 'broken'
      ? ''
      : `  return () => { appendFileSync(C, 'disposed\\n') }\n`
  writeFileSync(
    join(packDir, 'backend.js'),
    `import { appendFileSync } from 'node:fs'
const C = ${p}
appendFileSync(C, 'import\\n')

export async function register(bridge) {
  appendFileSync(C, 'register\\n')
${body}
  bridge.registerService('setDataRoot', async ({ root }) => {
    appendFileSync(C, 'setroot:' + root + '\\n')
    return { ok: true }
  })
  bridge.onLifecycle(async (ev) => {
    appendFileSync(C, 'lifecycle:' + ev.type + '\\n')
  })
${tail}}
`,
  )
  return packDir
}

function readCounter(counterPath) {
  if (!existsSync(counterPath)) return []
  return readFileSync(counterPath, 'utf8')
    .split('\n')
    .filter((l) => l.length > 0)
}

function counts(lines) {
  const c = {}
  for (const l of lines) c[l] = (c[l] || 0) + 1
  return c
}

/** loadPackBackend that REPORTS instead of throwing, so a mutation FAILs loudly
 *  instead of crashing the run. */
async function tryLoad(...args) {
  try {
    await loadPackBackend(...args)
    return { ok: true, err: '' }
  } catch (err) {
    return { ok: false, err: String((err && err.message) || err) }
  }
}

// ── Case 1: N concurrent loads for one slug (mac R2-B12 race) ──────────────
{
  const dataRoot = join(scratch, 'dr1')
  mkdirSync(dataRoot, { recursive: true })
  const counterPath = join(scratch, 'counters1.txt')
  writeFileSync(counterPath, '')
  const packDir = makePack(dataRoot, 'race', counterPath)

  // Make the post-lock app-ready replay path live (boot already happened), so
  // "only the owner replays" is observable.
  await emitHostLifecycle({ type: 'app-ready' })
  check('case1: app-ready emitted before the loads', hasHostReadyEmitted() === true)

  const settled = await Promise.allSettled(
    Array.from({ length: N }, () => loadPackBackend(packDir, SLUG, dataRoot)),
  )
  const rejected = settled.filter((s) => s.status === 'rejected')
  const reasons = rejected.map((s) => String((s.reason && s.reason.message) || s.reason))
  const lines = readCounter(counterPath)
  const c = counts(lines)
  const entry = activePackBackends.get(SLUG)

  check(`case1: no caller threw (N=${N} concurrent loads)`, rejected.length === 0, reasons.join(' | '))
  check(
    'case1: no duplicate-tool rejection anywhere',
    reasons.every((r) => !/duplicate tool/.test(r)),
    reasons.join(' | '),
  )
  check('case1: exactly ONE effective import', c['import'] === 1, `import x${c['import'] ?? 0}`)
  check('case1: exactly ONE register()', c['register'] === 1, `register x${c['register'] ?? 0}`)
  check('case1: activePackBackends.has(slug) at end', activePackBackends.has(SLUG))
  check(
    'case1: both tools registered exactly once',
    entry?.tools.has('file.grep') === true &&
      entry?.tools.has('file.search') === true &&
      entry?.tools.size === 2,
    `tools=${[...(entry?.tools?.keys() ?? [])].join(',')} size=${entry?.tools?.size ?? 0}`,
  )
  check(
    'case1: disposer count sane (2 registerTool + 1 service + 1 lifecycle + 1 returned = 5)',
    entry?.disposers?.length === 5,
    `disposers=${entry?.disposers?.length}`,
  )
  check('case1: setDataRoot applied exactly once (post-lock)', c[`setroot:${dataRoot}`] === 1, JSON.stringify(c))
  check(
    'case1: app-ready replay ran exactly once across the 5 callers',
    c['lifecycle:app-ready'] === 1,
    `lifecycle:app-ready x${c['lifecycle:app-ready'] ?? 0}`,
  )

  // the registered handler is callable → the pack is really alive, not half-dead
  const grep = entry?.tools.get('file.grep')
  const out = grep ? await grep.fn({}, { sessionId: null, runId: null, seat: 'main' }) : null
  check('case1: registered handler executes', out === 'grep', String(out))

  // the has(slug) fast path still short-circuits a later load: no re-import
  const fast = await tryLoad(packDir, SLUG, dataRoot)
  const c2 = counts(readCounter(counterPath))
  check(
    'case1: load after activation is a no-op (has(slug) fast path intact)',
    fast.ok && c2['import'] === 1 && c2['register'] === 1,
    fast.err || JSON.stringify(c2),
  )

  // leave the registry clean for the next case, and prove the register()-
  // returned disposer really runs on dispose
  await disposePackBackend(SLUG)
  const c3 = counts(readCounter(counterPath))
  check('case1: dispose ran the returned disposer', c3['disposed'] === 1, JSON.stringify(c3))
  check('case1: dispose removed the entry', !activePackBackends.has(SLUG))
}

// ── Case 2: sequential dispose + reload stays green ────────────────────────
{
  const dataRoot = join(scratch, 'dr2')
  mkdirSync(dataRoot, { recursive: true })
  const counterPath = join(scratch, 'counters2.txt')
  writeFileSync(counterPath, '')
  const packDir = makePack(dataRoot, 'race', counterPath)

  const first = await tryLoad(packDir, SLUG, dataRoot)
  let c = counts(readCounter(counterPath))
  check(
    'case2: first load registers once',
    first.ok && c['import'] === 1 && c['register'] === 1,
    first.err || JSON.stringify(c),
  )

  await disposePackBackend(SLUG)
  check('case2: dispose removes the entry', !activePackBackends.has(SLUG))
  if (activePackBackends.has(SLUG)) await disposePackBackend(SLUG) // keep the map clean

  // Reload: the lock from the previous load MUST already be released (finally).
  // If it were not, this call would await a stale resolved promise and return
  // with the pack dead — the "half-dead until the next load" symptom.
  const reload = await tryLoad(packDir, SLUG, dataRoot)
  c = counts(readCounter(counterPath))
  const entry = activePackBackends.get(SLUG)
  check('case2: reload did not throw', reload.ok, reload.err)
  check('case2: reload performed a fresh import', c['import'] === 2, `import x${c['import'] ?? 0}`)
  check('case2: reload performed a fresh register', c['register'] === 2, `register x${c['register'] ?? 0}`)
  check('case2: reload leaves the pack active', activePackBackends.has(SLUG))
  check(
    'case2: reload re-registered both tools',
    entry?.tools.size === 2 && entry?.tools.has('file.grep') && entry?.tools.has('file.search'),
    `tools size=${entry?.tools?.size}`,
  )
  check(
    'case2: reload disposer count sane (no accumulation from the disposed load)',
    entry?.disposers?.length === 5,
    `disposers=${entry?.disposers?.length}`,
  )
  check('case2: reload re-applied setDataRoot (2 loads total)', c[`setroot:${dataRoot}`] === 2, JSON.stringify(c))

  // concurrency still single-flights after a reload
  const before = counts(readCounter(counterPath))
  const settled = await Promise.allSettled(
    Array.from({ length: N }, () => loadPackBackend(packDir, SLUG, dataRoot)),
  )
  const after = counts(readCounter(counterPath))
  check(
    'case2: concurrent loads after a reload add no further import/register',
    settled.every((s) => s.status === 'fulfilled') &&
      (after['import'] ?? 0) === (before['import'] ?? 0) &&
      (after['register'] ?? 0) === (before['register'] ?? 0),
    `${before.import}→${after.import} / ${before.register}→${after.register}`,
  )

  await disposePackBackend(SLUG)
}

// ── Case 3: a failed load releases the lock (slug not wedged) ──────────────
{
  const dataRoot = join(scratch, 'dr3')
  mkdirSync(dataRoot, { recursive: true })
  const counterPath = join(scratch, 'counters3.txt')
  writeFileSync(counterPath, '')
  const packDir = makePack(dataRoot, 'broken', counterPath)

  const settled = await Promise.allSettled(
    Array.from({ length: N }, () => loadPackBackend(packDir, SLUG, dataRoot)),
  )
  const reasons = settled.map((s) =>
    s.status === 'rejected' ? String((s.reason && s.reason.message) || s.reason) : '',
  )
  check(
    'case3: a throwing register() surfaces to every caller (fail-closed, no silent success)',
    settled.every((s) => s.status === 'rejected') &&
      reasons.every((r) => /register\(\) failed for pack 'sfpk'/.test(r)),
    reasons.join(' | '),
  )
  check(
    'case3: the failure is the pack error, never a duplicate-tool error',
    reasons.every((r) => !/duplicate tool/.test(r)),
    reasons.join(' | '),
  )
  const c = counts(readCounter(counterPath))
  check(
    'case3: one import/register despite 5 concurrent callers',
    c['import'] === 1 && c['register'] === 1,
    JSON.stringify(c),
  )
  check('case3: failed load left the slug inactive (rolled back)', !activePackBackends.has(SLUG))

  // retry with a fixed backend: the lock must have been released
  makePack(dataRoot, 'fixed', counterPath)
  const retry = await tryLoad(packDir, SLUG, dataRoot)
  const c2 = counts(readCounter(counterPath))
  const entry = activePackBackends.get(SLUG)
  check(
    'case3: retry after a failed load succeeds (lock released in finally)',
    retry.ok && activePackBackends.has(SLUG) && entry?.tools.has('file.grep') === true,
    retry.err || `tools=${entry ? entry.tools.size : 'no entry'}`,
  )
  check('case3: retry did a fresh import (2 total)', c2['import'] === 2, `import x${c2['import'] ?? 0}`)

  await disposePackBackend(SLUG)
}

// ── Case 4: a joiner WITH a dataRoot repairs an un-rooted owner (W2-C addendum) ──
// The family-tools sync path calls loadPackBackend(dir, slug) WITHOUT a root. If
// it wins the race, the joiner (enable transition / workshop reload) must still
// land its dataRoot — otherwise the pack is left un-rooted forever.
{
  const dataRoot = join(scratch, 'dr4')
  mkdirSync(dataRoot, { recursive: true })
  const counterPath = join(scratch, 'counters4.txt')
  writeFileSync(counterPath, '')
  const packDir = makePack(dataRoot, 'race', counterPath)

  const settled = await Promise.allSettled([
    loadPackBackend(packDir, SLUG), // owner: the rootless family-sync shape
    (async () => {
      await Promise.resolve() // let the owner take the lock first
      return loadPackBackend(packDir, SLUG, dataRoot) // joiner: holds the root
    })(),
  ])
  check(
    'case4: neither caller threw',
    settled.every((s) => s.status === 'fulfilled'),
    settled.map((s) => String((s.reason && s.reason.message) || s.reason || '')).join(' | '),
  )
  const c = counts(readCounter(counterPath))
  check(
    'case4: still exactly ONE import/register (single-flight intact)',
    c['import'] === 1 && c['register'] === 1,
    JSON.stringify(c),
  )
  check(
    'case4: joiner applied the dataRoot the rootless owner missed',
    c[`setroot:${dataRoot}`] === 1,
    JSON.stringify(c),
  )

  await disposePackBackend(SLUG)
}

// ── cleanup ────────────────────────────────────────────────────────────────
try {
  rmSync(scratch, { recursive: true, force: true })
} catch {}

console.log(failed === 0 ? '\nALL PASS' : `\n${failed} CHECK(S) FAILED`)
process.exit(failed === 0 ? 0 : 1)
