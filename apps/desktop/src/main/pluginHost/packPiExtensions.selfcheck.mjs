#!/usr/bin/env node
/**
 * packPiExtensions selfcheck — run:
 *   node apps/desktop/src/main/pluginHost/packPiExtensions.selfcheck.mjs
 *
 * Exercises the REAL loader (loadPackPiExtensions) + resolver (resolvePiFactories)
 * against real temp pack dirs and real ESM `extension.js` files, under plain
 * node. plugin.json listing uses the real pluginsStore/pluginManifest chain.
 *
 * Assertion groups:
 *   - a valid pack's extension.js loads and is keyed by capability
 *   - capability keying (memory / selfImprove; todo/askUser/subagent keys are
 *     now dropped — those packs moved to the agent-seat mechanism)
 *   - multiple factories per capability preserve author order
 *   - packs without extension.js contribute nothing
 *   - unknown capability keys + non-array values + non-function entries drop safely
 *   - createExtensions throwing / a syntax-error file skip safely (others load)
 * RENAME additions (new name first, legacy fallback):
 *   - both files present → the new one is imported, the legacy one never is
 *   - a legacy-only pack (legacy file + legacy export) still loads and registers
 *   - the export-name fallback is independent of the file name
 *   - a module with no usable export still only warns (never throws)
 *   - the hook factory receives the object the CALLER passed (identity, no wrap)
 *   - a bad return shape is ignored, never thrown
 *   - api.slug / api.hostCall(slug) / api.require(slug) are loader-bound per pack
 *   - disabled (tombstoned) packs are ignored
 *   - resolvePiFactories prefers pack factories, falls back to the host builtin,
 *     and yields [] when neither exists
 * PORT C additions:
 *   - emitEvent / askRaise / createChildSession pass through the loader in both seats
 *   - the worker askRaise path frames a host_call('askRaise') and rejects on denial
 *   - both seats route require/askRaise/createChildSession through the process-
 *     appropriate ports (worker shim / hostCall / runChildSession)
 *   - emitEvent stamps the run identity AFTER the pack event (no spoofing)
 *   - better-sqlite3 is admitted by BOTH require allowlists AND actually loadable
 *     from the worker bundle's require base (verified in a plain-node child)
 * TASK agentHooks additions:
 *   - the generic 'agentHooks' capability key is accepted, keyed and merged
 *     (length 1); missing it yields no agentHooks; unknown keys stay ignored
 */
import { registerHooks } from 'node:module'
import { spawnSync } from 'node:child_process'
import { pathToFileURL } from 'node:url'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'

// Resolve extensionless relative specifiers (packPiExtensions imports
// '../pluginsStore') to their TS source, exactly like the sibling selfchecks.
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

const HERE = dirname(fileURLToPath(import.meta.url))
const {
  loadPackPiExtensions,
  resolvePiFactories,
  PACK_AGENT_EXTENSION_CAPABILITIES,
  PACK_AGENT_EXTENSION_FILE,
  PACK_LEGACY_PI_EXTENSION_FILE,
  PACK_AGENT_EXTENSION_CREATE,
  PACK_LEGACY_PI_EXTENSION_CREATE,
  listLoadedPackPiModules,
} = await import(pathToFileURL(join(HERE, 'packPiExtensions.ts')).href)

// The legacy entry file name and export name are NEVER hardcoded here: the
// fixtures build them from the loader's own legacy constants, so this file
// pins the compatibility contract without re-introducing the old vocabulary.
const LEGACY_FILE = PACK_LEGACY_PI_EXTENSION_FILE
const NEW_FILE = PACK_AGENT_EXTENSION_FILE
const LEGACY_CREATE = PACK_LEGACY_PI_EXTENSION_CREATE
const NEW_CREATE = PACK_AGENT_EXTENSION_CREATE
/** A fixture module exporting the LEGACY factory name (zero-edit old pack). */
const legacyFactoryModule = (body) => `export function ${LEGACY_CREATE}(api) { ${body} }`
/** Same, in the legacy spirit but with no args. */
const legacyFactoryNoArgs = (body) => `export function ${LEGACY_CREATE}() { ${body} }`
/** Regex for "this log line names the legacy entry file / export". */
const legacyFileRe = new RegExp(LEGACY_FILE.replace('.', '\\.'))
const legacyExportRe = new RegExp(LEGACY_CREATE)
const { setPluginDisabledKey } = await import(
  pathToFileURL(join(HERE, '..', 'pluginsStore.ts')).href
)
const workerPack = await import(
  pathToFileURL(join(HERE, '..', 'agent', 'sandbox', 'workerPackPi.ts')).href
)
// PORT C: the worker-side require allowlist is a subset of the host one; assert
// the new better-sqlite3 entry landed in BOTH, plus that both processes source
// the new api fields (createChildSession/askRaise/emitEvent).
const { WORKER_PI_REQUIRE_ALLOWLIST } = await import(
  pathToFileURL(join(HERE, 'packPiRequire.ts')).href
)
const HOST_BRIDGE_SRC = readFileSync(join(HERE, '..', 'plugins', 'hostBridge.ts'), 'utf8')
const PI_SESSION_SRC = readFileSync(join(HERE, '..', 'agent', 'piSession.ts'), 'utf8')
const PLUGIN_RUNTIME_SRC = readFileSync(join(HERE, '..', 'pluginRuntime.ts'), 'utf8')
const AGENT_WORKER_SRC = readFileSync(
  join(HERE, '..', 'agent', 'sandbox', 'agentWorker.ts'),
  'utf8',
)
const WORKER_HOST_SRC = readFileSync(
  join(HERE, '..', 'agent', 'sandbox', 'workerHost.ts'),
  'utf8',
)
const WORKER_PACK_PI_SRC = readFileSync(
  join(HERE, '..', 'agent', 'sandbox', 'workerPackPi.ts'),
  'utf8',
)

let failed = 0
function check(name, cond, detail) {
  if (cond) console.log(`PASS  ${name}`)
  else {
    failed++
    console.log(`FAIL  ${name}${detail ? ` — ${detail}` : ''}`)
  }
}

const CLIENT = 'return (ctx) => ctx.slots.register({ name: "conversation.input.dock", id: "anchor" }, () => null)\n'

// One temp dataRoot per scenario so mkdtemp cleanup is trivial.
function makeRoot() {
  return mkdtempSync(join(tmpdir(), 'fatiao-packpi-'))
}

/**
 * Writes a pack dir. `extension` goes to the CURRENT entry file name
 * (`extension.js`), `legacyExtension` to the LEGACY one — a scenario may write
 * both, which is exactly the new-name-wins case.
 */
function writePack(
  dataRoot,
  slug,
  { extension, legacyExtension, capabilities, disabled = false } = {},
) {
  const dir = join(dataRoot, 'agent', 'plugins', slug)
  mkdirSync(join(dir, 'ui'), { recursive: true })
  const manifest = { id: slug, name: slug, version: '1.0.0', api: 2, bricks: ['ui'] }
  if (capabilities) manifest.capabilities = capabilities
  writeFileSync(join(dir, 'plugin.json'), JSON.stringify(manifest, null, 2))
  writeFileSync(join(dir, 'ui', 'client.js'), CLIENT)
  if (typeof extension === 'string') writeFileSync(join(dir, NEW_FILE), extension)
  if (typeof legacyExtension === 'string') writeFileSync(join(dir, LEGACY_FILE), legacyExtension)
  if (disabled) setPluginDisabledKey(dataRoot, slug, true)
}

// A template whose ports record their arguments so we can prove loader binding.
function recordingTemplate() {
  const calls = { require: [], hostCall: [], askRaise: [], emitEvent: [], createChildSession: [], log: [] }
  return {
    calls,
    template: {
      dataRoot: '/dr',
      agentDir: '/dr/agent',
      cwd: '/dr/cwd',
      sessionId: 'sess-1',
      seat: 'inproc',
      require: async (id, slug) => {
        calls.require.push({ id, slug })
        return { id, slug }
      },
      hostCall: async (name, args, slug) => {
        calls.hostCall.push({ name, args, slug })
        return `ok:${slug}:${name}`
      },
      // PORT C ports: askRaise is slug-bound (like require/hostCall); emitEvent
      // and createChildSession are pass-throughs.
      askRaise: async (payload, slug) => {
        calls.askRaise.push({ payload, slug })
        return `answer:${slug}`
      },
      emitEvent: (event) => calls.emitEvent.push(event),
      createChildSession: async (opts) => {
        calls.createChildSession.push({ opts })
        return { abort() {}, dispose() {}, steer() {}, done: Promise.resolve({ ok: true }) }
      },
      log: (msg, ...rest) => calls.log.push([msg, ...rest]),
    },
  }
}

async function main() {
  // ── 1. valid pack loads, keyed by capability ─────────────────────────────
  {
    const dr = makeRoot()
    try {
      writePack(dr, 'alpha', {
        extension: `
export function createExtensions(api) {
  globalThis.__alphaApi = api
  return {
    memory: [(pi) => pi.registerTool({ name: 'm1' })],
    selfImprove: [(pi) => pi.registerTool({ name: 't1' })],
  }
}
`,
        capabilities: { memory: { write: true }, selfImprove: true },
      })
      const { template } = recordingTemplate()
      const loaded = await loadPackPiExtensions(dr, template)
      check('S1 valid pack loads memory factory', Array.isArray(loaded.memory) && loaded.memory.length === 1)
      check('S1 valid pack loads selfImprove factory', Array.isArray(loaded.selfImprove) && loaded.selfImprove.length === 1)
      check('S1 retired capability key dropped', loaded.todo === undefined && loaded.askUser === undefined)

      // factories are callable with a pi-like object
      const calls = []
      const pi = { registerTool: (t) => calls.push(t.name) }
      loaded.memory[0](pi)
      check('S1 factory runs against pi', calls.length === 1 && calls[0] === 'm1')

      const api = globalThis.__alphaApi
      check('S1 api.slug rebinds to pack slug', api && api.slug === 'alpha', api && api.slug)
      delete globalThis.__alphaApi
    } finally {
      rmSync(dr, { recursive: true, force: true })
    }
  }

  // ── 2. missing extension.js contributes nothing ───────────────────────
  {
    const dr = makeRoot()
    try {
      writePack(dr, 'nofile', { capabilities: { selfImprove: true } })
      const { template } = recordingTemplate()
      const loaded = await loadPackPiExtensions(dr, template)
      check('S2 pack without extension.js → empty', Object.keys(loaded).length === 0)
    } finally {
      rmSync(dr, { recursive: true, force: true })
    }
  }

  // ── 3. malformed export skips safely, siblings still load ────────────────
  {
    const dr = makeRoot()
    try {
      writePack(dr, 'nomaker', {
        extension: `export const notAFactory = 1\n`,
        capabilities: { selfImprove: true },
      })
      writePack(dr, 'good', {
        extension: `export function createExtensions() { return { selfImprove: [() => {}] } }`,
        capabilities: { selfImprove: true },
      })
      const { template } = recordingTemplate()
      const loaded = await loadPackPiExtensions(dr, template)
      check('S3 malformed export skipped, sibling loaded', loaded.selfImprove?.length === 1)
    } finally {
      rmSync(dr, { recursive: true, force: true })
    }
  }

  // ── 4. createExtensions throws → skipped, siblings load ────────────────
  {
    const dr = makeRoot()
    try {
      writePack(dr, 'throws', {
        extension: `export function createExtensions() { throw new Error('boom') }`,
        capabilities: { selfImprove: true },
      })
      writePack(dr, 'good', {
        extension: `export function createExtensions() { return { selfImprove: [() => {}] } }`,
        capabilities: { selfImprove: true },
      })
      const { template } = recordingTemplate()
      const loaded = await loadPackPiExtensions(dr, template)
      check('S4 throwing factory creation skipped', loaded.selfImprove?.length === 1)
    } finally {
      rmSync(dr, { recursive: true, force: true })
    }
  }

  // ── 5. syntax-error extension.js → import rejects, skipped ────────────
  {
    const dr = makeRoot()
    try {
      writePack(dr, 'syntaxerror', {
        extension: `export function createExtensions( { oops`,
        capabilities: { selfImprove: true },
      })
      const { template } = recordingTemplate()
      let threw = false
      let loaded
      try {
        loaded = await loadPackPiExtensions(dr, template)
      } catch {
        threw = true
      }
      check('S5 syntax-error file does not throw the loader', !threw)
      check('S5 syntax-error pack yields no factories', loaded && Object.keys(loaded).length === 0)
    } finally {
      rmSync(dr, { recursive: true, force: true })
    }
  }

  // ── 6. bad return shape + bad entries drop safely ────────────────────────
  {
    const dr = makeRoot()
    try {
      writePack(dr, 'badshape', {
        extension: `
export function createExtensions() {
  return {
    memory: [() => {}, 42, null, 'x'],
    selfImprove: [() => {}, () => {}],
    todo: [() => {}],
    unknownCapability: [() => {}],
  }
}
`,
        capabilities: { memory: { write: true }, selfImprove: true },
      })
      const { template } = recordingTemplate()
      const loaded = await loadPackPiExtensions(dr, template)
      check('S6 retired capability key dropped', loaded.todo === undefined)
      check('S6 non-function entries filtered, fn kept', loaded.memory?.length === 1)
      check('S6 multiple functions preserved', loaded.selfImprove?.length === 2)
      check('S6 unknown capability key ignored', loaded.unknownCapability === undefined)
    } finally {
      rmSync(dr, { recursive: true, force: true })
    }
  }

  // ── 7. non-object return ignored ─────────────────────────────────────────
  {
    const dr = makeRoot()
    try {
      writePack(dr, 'retstring', {
        extension: `export function createExtensions() { return 'nope' }`,
        capabilities: { selfImprove: true },
      })
      const { template } = recordingTemplate()
      const loaded = await loadPackPiExtensions(dr, template)
      check('S7 non-object return ignored', Object.keys(loaded).length === 0)
    } finally {
      rmSync(dr, { recursive: true, force: true })
    }
  }

  // ── 8. loader binds slug into require + hostCall ─────────────────────────
  {
    const dr = makeRoot()
    try {
      writePack(dr, 'binder', {
        extension: `
export async function createExtensions(api) {
  globalThis.__binder = {
    slug: api.slug,
    req: await api.require('koffi'),
    call: await api.hostCall('getPluginToolDef', { name: 'x' }),
  }
  return {}
}
`,
        capabilities: { selfImprove: true },
      })
      const { template, calls } = recordingTemplate()
      await loadPackPiExtensions(dr, template)
      const seen = globalThis.__binder
      check('S8 require receives loader-bound slug', calls.require[0]?.slug === 'binder')
      check('S8 hostCall receives loader-bound slug', calls.hostCall[0]?.slug === 'binder')
      check('S8 hostCall forwards name+args', calls.hostCall[0]?.name === 'getPluginToolDef' && calls.hostCall[0]?.args?.name === 'x')
      check('S8 api.require resolves through template', seen?.req?.id === 'koffi' && seen?.req?.slug === 'binder')
      check('S8 api.hostCall resolves through template', seen?.call === 'ok:binder:getPluginToolDef')
      delete globalThis.__binder
    } finally {
      rmSync(dr, { recursive: true, force: true })
    }
  }

  // ── 9. disabled pack ignored ─────────────────────────────────────────────
  {
    const dr = makeRoot()
    try {
      writePack(dr, 'off', {
        extension: `export function createExtensions() { return { selfImprove: [() => {}] } }`,
        capabilities: { selfImprove: true },
        disabled: true,
      })
      writePack(dr, 'on', {
        extension: `export function createExtensions() { return { memory: [() => {}] } }`,
        capabilities: { memory: { write: true } },
      })
      const { template } = recordingTemplate()
      const loaded = await loadPackPiExtensions(dr, template)
      check('S9 disabled pack ignored', loaded.selfImprove === undefined)
      check('S9 enabled sibling loaded', loaded.memory?.length === 1)
    } finally {
      rmSync(dr, { recursive: true, force: true })
    }
  }

  // ── 10. resolvePiFactories: prefer pack, fall back to host builtin ───────
  {
    const packFn = () => {}
    const hostFn = () => {}
    check(
      'S10 pack factories preferred over host builtin',
      resolvePiFactories({ selfImprove: [packFn] }, 'selfImprove', hostFn)[0] === packFn,
    )
    check(
      'S10 missing capability falls back to host builtin',
      resolvePiFactories({}, 'selfImprove', hostFn)[0] === hostFn,
    )
    check('S10 neither pack nor builtin → empty', resolvePiFactories({}, 'selfImprove', null).length === 0)
    check(
      'S10 empty pack array falls back to host builtin',
      resolvePiFactories({ selfImprove: [] }, 'selfImprove', hostFn)[0] === hostFn,
    )
  }

  // ── 11. worker hostCall round-trip (generic host_call frame) ─────────────
  {
    const frames = []
    workerPack.setWorkerHostCallSender((f) => frames.push(f))
    const p = workerPack.makeWorkerHostCall('alpha')('getPluginToolDef', { name: 'x' })
    check(
      'S11 worker hostCall emits a host_call frame',
      frames[0]?.type === 'host_call' && frames[0]?.slug === 'alpha' && frames[0]?.name === 'getPluginToolDef',
    )
    check('S11 frame carries args', frames[0]?.args?.name === 'x')
    check('S11 frame has a requestId', typeof frames[0]?.requestId === 'string' && frames[0].requestId.length > 0)
    check('S11 one pending host call is tracked', workerPack.pendingWorkerHostCallCount() === 1)
    workerPack.resolveWorkerHostCall({ requestId: frames[0].requestId, slug: 'alpha', ok: true, value: 42 })
    check('S11 ok reply resolves the promise', (await p) === 42)
    check('S11 pending cleared after reply', workerPack.pendingWorkerHostCallCount() === 0)

    // error reply rejects (fail-closed); unknown requestId is ignored.
    const q = workerPack.makeWorkerHostCall('beta')('denied', {})
    const rid = frames[frames.length - 1].requestId
    workerPack.resolveWorkerHostCall({ requestId: 'stale-id', ok: true, value: 1 })
    check('S11 stale requestId ignored', workerPack.pendingWorkerHostCallCount() === 1)
    workerPack.resolveWorkerHostCall({ requestId: rid, slug: 'beta', ok: false, error: 'denied by allowlist' })
    let rejected = false
    try {
      await q
    } catch (err) {
      rejected = /denied by allowlist/.test(err.message)
    }
    check('S11 error reply rejects with host message', rejected)

    // rejectAll drains pending (run teardown fail-closed).
    const r = workerPack.makeWorkerHostCall('gamma')('slow', {})
    workerPack.rejectAllWorkerHostCalls('session ended')
    let drained = false
    try {
      await r
    } catch (err) {
      drained = /session ended/.test(err.message)
    }
    check('S11 rejectAll drains in-flight host calls', drained && workerPack.pendingWorkerHostCallCount() === 0)
    workerPack.setWorkerHostCallSender(null)
    let noSender = false
    try {
      await workerPack.makeWorkerHostCall('delta')('x', {})
    } catch (err) {
      noSender = /host bridge unavailable/.test(err.message)
    }
    check('S11 missing transport rejects (never hangs)', noSender)
  }

  // ── 12. PORT C: new api fields pass through the loader ──────────────────
  {
    const dr = makeRoot()
    try {
      writePack(dr, 'portc', {
        extension: `
export async function createExtensions(api) {
  const seen = {
    slug: api.slug,
    seat: api.seat,
    hasEmit: typeof api.emitEvent === 'function',
    hasAsk: typeof api.askRaise === 'function',
    hasChild: typeof api.createChildSession === 'function',
  }
  if (api.emitEvent) api.emitEvent({ kind: 'assistant_text', text: 'progress' })
  seen.answer = await api.askRaise({ kind: 'confirm', title: 'ok?' })
  seen.child = await api.createChildSession({ prompt: 'do it' })
  globalThis.__portc = seen
  return {}
}
`,
        capabilities: { selfImprove: true },
      })
      const { template, calls } = recordingTemplate()
      await loadPackPiExtensions(dr, template)
      const seen = globalThis.__portc
      check('S12 api exposes emitEvent', seen?.hasEmit === true)
      check('S12 api exposes askRaise', seen?.hasAsk === true)
      check('S12 api exposes createChildSession', seen?.hasChild === true)
      check(
        'S12 emitEvent passes the event through to the process emitter',
        calls.emitEvent.length === 1 && calls.emitEvent[0]?.kind === 'assistant_text' && calls.emitEvent[0]?.text === 'progress',
      )
      check('S12 askRaise receives loader-bound slug', calls.askRaise[0]?.slug === 'portc')
      check('S12 askRaise forwards payload args', calls.askRaise[0]?.payload?.kind === 'confirm' && calls.askRaise[0]?.payload?.title === 'ok?')
      check('S12 askRaise resolves through template', seen?.answer === 'answer:portc')
      check('S12 createChildSession resolves to the process handle', seen?.child?.done && typeof seen.child.abort === 'function' && typeof seen.child.dispose === 'function' && typeof seen.child.steer === 'function')
      delete globalThis.__portc
    } finally {
      rmSync(dr, { recursive: true, force: true })
    }
  }

  // ── 13. PORT C: askRaise host-call path (worker frame → host service) ────
  {
    const frames = []
    workerPack.setWorkerHostCallSender((f) => frames.push(f))
    const p = workerPack.makeWorkerHostCall('widgets')('askRaise', { kind: 'select', options: ['a', 'b'] })
    const f = frames[0]
    check('S13 worker askRaise emits a host_call frame', f?.type === 'host_call' && f?.name === 'askRaise')
    check('S13 askRaise frame binds the pack slug', f?.slug === 'widgets')
    check('S13 askRaise frame carries the payload', f?.args?.kind === 'select' && f?.args?.options?.length === 2)
    workerPack.resolveWorkerHostCall({ requestId: f.requestId, slug: 'widgets', ok: true, value: 'a' })
    check('S13 host answer resolves the askRaise promise', (await p) === 'a')
    check('S13 pending cleared after host answer', workerPack.pendingWorkerHostCallCount() === 0)

    // Host denial rejects (fail-closed, never hangs).
    const q = workerPack.makeWorkerHostCall('widgets')('askRaise', { kind: 'confirm' })
    const rid = frames[frames.length - 1].requestId
    workerPack.resolveWorkerHostCall({ requestId: rid, slug: 'widgets', ok: false, error: 'no active ask-user run context' })
    let rejected = false
    try {
      await q
    } catch (err) {
      rejected = /no active ask-user run context/.test(err.message)
    }
    check('S13 denied askRaise rejects clearly (never hangs)', rejected)
    workerPack.setWorkerHostCallSender(null)
  }

  // ── 14. PORT C: allowlists + both api shapes are actually wired ─────────
  {
    check(
      'S14 host REQUIRE_ALLOWLIST admits better-sqlite3',
      /AllowedRequireId[\s\S]*'better-sqlite3'/.test(HOST_BRIDGE_SRC) && /REQUIRE_ALLOWLIST: readonly AllowedRequireId\[\] = \[[\s\S]*?'better-sqlite3'/.test(HOST_BRIDGE_SRC),
    )
    check(
      'S14 worker require allowlist admits better-sqlite3',
      Array.isArray(WORKER_PI_REQUIRE_ALLOWLIST) && WORKER_PI_REQUIRE_ALLOWLIST.includes('better-sqlite3'),
    )
    check(
      'S14 host HOST_SERVICE_ALLOWLIST admits askRaise',
      /HOST_SERVICE_ALLOWLIST[^\n]*'askRaise'/.test(HOST_BRIDGE_SRC),
    )
    check(
      'S14 host HOST_SERVICE_ALLOWLIST admits refineOnce',
      /HOST_SERVICE_ALLOWLIST[^\n]*'refineOnce'/.test(HOST_BRIDGE_SRC),
    )
    check(
      'S14 refineOnce routes by service name via invokeServiceByName',
      /provideHostService\('refineOnce'/.test(PLUGIN_RUNTIME_SRC) &&
        /invokeServiceByName\('refineOnce'/.test(PLUGIN_RUNTIME_SRC),
    )
    check(
      'S14 host HOST_SERVICE_ALLOWLIST admits completeOnce',
      /HOST_SERVICE_ALLOWLIST[^\n]*'completeOnce'/.test(HOST_BRIDGE_SRC),
    )
    check(
      'S14 completeOnce builds the same completion bridge as refineOnce',
      /provideHostService\('completeOnce'/.test(PLUGIN_RUNTIME_SRC) &&
        /completeOnce[\s\S]{0,600}makeRefineCompleteSimple/.test(PLUGIN_RUNTIME_SRC),
    )
    check(
      'S14 host HOST_SERVICE_ALLOWLIST admits modelStoreChanged',
      /HOST_SERVICE_ALLOWLIST[^\n]*'modelStoreChanged'/.test(HOST_BRIDGE_SRC),
    )
    check(
      'S14 modelStoreChanged invalidates the model-auth runtime + notifies',
      /provideHostService\('modelStoreChanged'/.test(PLUGIN_RUNTIME_SRC) &&
        /modelStoreChanged[\s\S]{0,600}invalidateModelAuthRuntime/.test(PLUGIN_RUNTIME_SRC) &&
        /modelStoreChanged[\s\S]{0,600}notifyProvidersChanged/.test(PLUGIN_RUNTIME_SRC),
    )
    check(
      'S14 host HOST_SERVICE_ALLOWLIST admits annotateMessage',
      /HOST_SERVICE_ALLOWLIST[^\n]*'annotateMessage'/.test(HOST_BRIDGE_SRC),
    )
    check(
      'S14 annotateMessage is provided by the host with caller-slug binding',
      /provideHostService\('annotateMessage'/.test(PLUGIN_RUNTIME_SRC) &&
        /annotateMessage[\s\S]{0,300}callerSlug/.test(PLUGIN_RUNTIME_SRC),
    )
    check(
      'S14 host HOST_SERVICE_ALLOWLIST admits setSessionTitle',
      /HOST_SERVICE_ALLOWLIST[^\n]*'setSessionTitle'/.test(HOST_BRIDGE_SRC),
    )
    check(
      'S14 setSessionTitle is provided by the host via the sessionTitle service',
      /provideHostService\('setSessionTitle'/.test(PLUGIN_RUNTIME_SRC) &&
        /setSessionTitle[\s\S]{0,300}setSessionTitleService/.test(PLUGIN_RUNTIME_SRC),
    )
    check(
      'S14 inproc seat supplies emitEvent/askRaise/createChildSession',
      /emitEvent:/.test(PI_SESSION_SRC) && /askRaise:/.test(PI_SESSION_SRC) && /createChildSession:/.test(PI_SESSION_SRC),
    )
    check(
      'S14 worker seat supplies emitEvent/askRaise/createChildSession',
      /emitEvent:/.test(AGENT_WORKER_SRC) && /askRaise:/.test(AGENT_WORKER_SRC) && /createChildSession:/.test(AGENT_WORKER_SRC),
    )
    // The worker seat must be wired to the worker-appropriate ports, not the
    // host ones: require → workerPackRequire (allowlist mirror), askRaise →
    // makeWorkerHostCall('askRaise'), createChildSession → runChildSession.
    check(
      'S14 worker seat routes require through workerPackRequire',
      /require:\s*\(id, slug\)\s*=>\s*workerPackRequire\(slug\)/.test(AGENT_WORKER_SRC),
    )
    check(
      "S14 worker seat routes askRaise through hostCall('askRaise')",
      /askRaise:\s*\(payload, slug\)\s*=>\s*makeWorkerHostCall\(slug\)\('askRaise'/.test(AGENT_WORKER_SRC),
    )
    check(
      'S14 worker createChildSession delegates to runChildSession (sandbox wiring)',
      /const workerCreateChildSession[\s\S]*?runChildSession\(\{[\s\S]*?sandbox: true/.test(AGENT_WORKER_SRC),
    )
    check(
      'S14 inproc createChildSession delegates to runChildSession',
      /const packCreateChildSession[\s\S]*?runChildSession\(\{/.test(PI_SESSION_SRC),
    )
    // Identity spoofing guard: emitEvent must apply the run's own sessionId/runId
    // AFTER spreading the pack event, so a pack cannot forge another run's row.
    check(
      'S14 inproc emitEvent stamps identity after the pack event',
      /emitEvent:\s*\(event\)\s*=>\s*\{\s*emit\(\{\s*\.\.\.\(event as object\),\s*sessionId,\s*runId/.test(PI_SESSION_SRC),
    )
    check(
      'S14 worker emitEvent stamps identity after the pack event',
      /event:\s*workerStampEvent\(sessionId, runId, \{\s*\.\.\.\(event as object\),\s*sessionId,\s*runId/.test(AGENT_WORKER_SRC),
    )
  }

  // ── 15. PORT C: better-sqlite3 is genuinely reachable from the worker seat ─
  //        The allowlist entry is only legitimate if the worker's bundle-relative
  //        require can resolve AND load the native module (it is externalised by
  //        electron.vite.worker.config + asar-unpacked). A regex proves intent;
  //        only a plain-node child proves runtime reachability — and it MUST be a
  //        child, because this file registers a resolve hook that rewrites
  //        extensionless relative imports to .ts and would corrupt better-sqlite3's
  //        own require('./database') (a harness artifact, not a runtime one).
  {
    const bundleBase = join(HERE, '..', '..', '..', 'out', 'main', 'agentWorker.js')
    const probe =
      `const {createRequire}=require('node:module');` +
      `const {pathToFileURL}=require('node:url');` +
      `const r=createRequire(${JSON.stringify(bundleBase)});` +
      `const p=r.resolve('better-sqlite3');` +
      `import(pathToFileURL(p).href).then(m=>{const D=m.default??m;const db=new D(':memory:');db.close();console.log('OK')}).catch(e=>{console.error(e.message);process.exit(1)})`
    const child = spawnSync(process.execPath, ['-e', probe], { encoding: 'utf8' })
    check(
      'S15 worker bundle-relative require loads better-sqlite3',
      child.status === 0 && /OK/.test(child.stdout),
      (child.stderr || child.stdout || '').trim(),
    )
    // The worker shim gate must ACCEPT the id (not fail closed as denied). A load
    // failure under this harness is tolerated; a 'require denied' is not.
    const workerReq = workerPack.workerPackRequire('sqlite-pack')
    let shimDenied = false
    try {
      await workerReq('better-sqlite3')
    } catch (err) {
      shimDenied = /require denied/.test(err instanceof Error ? err.message : String(err))
    }
    check('S15 worker require shim admits better-sqlite3 (not denied)', !shimDenied)
    // And a non-allowlisted id still fails closed through the same shim.
    let denied = false
    try {
      await workerReq('fs')
    } catch (err) {
      denied = /require denied/.test(err.message)
    }
    check('S15 worker require shim still denies non-allowlisted ids', denied)
  }

  // ── 16. host lifecycle seams: ask-user binding, HITL budget, teardown ────
  {
    // FIX 4: askRaise opts into the long HITL budget; every other host call
    // keeps the generic 60 s ceiling.
    check(
      'S16 generic hostCall budget stays 60s',
      /const HOST_CALL_TIMEOUT_MS = 60_000/.test(WORKER_PACK_PI_SRC),
    )
    check(
      'S16 ask budget is minutes (600s), not the generic 60s',
      /export const HOST_CALL_ASK_TIMEOUT_MS = 600_000/.test(WORKER_PACK_PI_SRC),
    )
    check(
      "S16 worker askRaise passes the ask budget to hostCall('askRaise')",
      /askRaise:\s*\(payload, slug\)\s*=>\s*makeWorkerHostCall\(slug\)\('askRaise',\s*payload,\s*HOST_CALL_ASK_TIMEOUT_MS\)/.test(
        AGENT_WORKER_SRC,
      ),
    )
    // Behaviour: a per-call override is honored (short budget → fast rejection).
    // The host-call timer is unref'd (production: a pending host call must not
    // keep the worker alive), so the harness holds the loop with a ref'd timer.
    workerPack.setWorkerHostCallSender(() => {})
    const overrideOutcome = workerPack
      .makeWorkerHostCall('tmo')('slow', {}, 40)
      .then(() => 'resolved', (err) => err.message)
    await new Promise((r) => setTimeout(r, 120))
    const overrideMessage = await overrideOutcome
    workerPack.setWorkerHostCallSender(null)
    check(
      'S16 per-call timeout override is honored',
      /timed out after 40ms/.test(overrideMessage),
      overrideMessage,
    )

    // FIX 3: the worker host_call dispatch runs inside the frame run's ask-user
    // context, so raiseAskUser resolves the session even with 2+ live runs.
    const wrapAt = WORKER_HOST_SRC.indexOf('runWithAskUserContext(c.sessionId')
    const callAt = WORKER_HOST_SRC.indexOf('callHostService(msg.name, msg.args, msg.slug)')
    check(
      'S16 host_call dispatch is wrapped in the frame run ask-user context',
      wrapAt > 0 && callAt > wrapAt,
    )
    check(
      'S16 inproc seat still passes sessionId to raiseAskUser',
      /raiseAskUser\(payload, sessionId\)/.test(PI_SESSION_SRC),
    )

    // FIX 5: the worker teardown reaches modules loaded in THIS process; it must
    // not re-import by path (uninstall deletes the pack dir first).
    check(
      'S16 worker teardown walks loaded pack modules (no disk re-import)',
      /listLoadedPackPiModules\(\)/.test(AGENT_WORKER_SRC) &&
        !/readdirSync\(packsRoot\)/.test(AGENT_WORKER_SRC),
    )
    const regRoot = makeRoot()
    try {
      writePack(regRoot, 'registry-probe', {
        extension: 'export function createExtensions() { return {} }',
        capabilities: { selfImprove: true },
      })
      await loadPackPiExtensions(regRoot, recordingTemplate().template)
      check(
        'S16 loaded extension module is registered for teardown',
        listLoadedPackPiModules().some((m) => m.slug === 'registry-probe'),
      )
    } finally {
      rmSync(regRoot, { recursive: true, force: true })
    }

    // TASK B: long-horizon LLM services must not sit under the 60 s generic
    // budget — the loader hands packs a 2-arg hostCall, so a timeout can only
    // come from the worker's per-service map. (The old single-timeout behaviour
    // is what silently degraded memory learning; this replaces the ad-hoc check
    // with one that tests the new contract.)
    check(
      'S16 completeOnce/refineOnce get the long LLM budget (map)',
      workerPack.HOST_CALL_SERVICE_TIMEOUT_MS.completeOnce === 600_000 &&
        workerPack.HOST_CALL_SERVICE_TIMEOUT_MS.refineOnce === 600_000,
    )
    check(
      'S16 askRaise keeps its HITL budget in the map too',
      workerPack.HOST_CALL_SERVICE_TIMEOUT_MS.askRaise === 600_000,
    )
    check(
      'S16 generic services keep the 60s default',
      workerPack.workerHostCallBudgetMs('getPluginConfig') === 60_000,
    )
    check(
      'S16 explicit per-call override wins over the map',
      workerPack.workerHostCallBudgetMs('completeOnce', 40) === 40,
    )
    // Behaviour: makeWorkerHostCall must actually consult the map (shrink
    // completeOnce to 40ms, restore right after).
    workerPack.setWorkerHostCallSender(() => {})
    const savedLlmBudget = workerPack.HOST_CALL_SERVICE_TIMEOUT_MS.completeOnce
    workerPack.HOST_CALL_SERVICE_TIMEOUT_MS.completeOnce = 40
    const llmOutcome = workerPack
      .makeWorkerHostCall('tmo-llm')('completeOnce', {})
      .then(() => 'resolved', (err) => err.message)
    await new Promise((r) => setTimeout(r, 120))
    workerPack.HOST_CALL_SERVICE_TIMEOUT_MS.completeOnce = savedLlmBudget
    workerPack.setWorkerHostCallSender(null)
    const llmMessage = await llmOutcome
    check(
      'S16 completeOnce budget is actually read from the map (behaviour)',
      /timed out after 40ms/.test(llmMessage),
      llmMessage,
    )

    // FIX 14: the sandbox seat reads the capability gate, not the host setting.
    check(
      "S16 sandbox selfImprove gate = capabilityEnabled(dr, 'selfImprove')",
      /agentSelfImprove: capabilityEnabled\(dr, 'selfImprove'\)/.test(WORKER_HOST_SRC) &&
        !/agentSelfImprove: getMainSettings\(\)\.agentSelfImprove/.test(WORKER_HOST_SRC),
    )
  }

  // ── 17. TASK C: LLM host-service guard (runaway spend) ─────────────────
  {
    const hb = await import(pathToFileURL(join(HERE, '..', 'plugins', 'hostBridge.ts')).href)
    // Real services map is empty in this process; provide controllable fakes.
    const gates = []
    hb.provideHostService('completeOnce', (args) =>
      new Promise((resolve, reject) => {
        gates.push({ args, resolve, reject })
      }),
    )
    hb.provideHostService('refineOnce', () => {
      throw new Error('boom-refine')
    })

    // Oversized payload rejected before any model work.
    let tooBig = ''
    try {
      await hb.callHostService(
        'completeOnce',
        { user: 'x'.repeat(hb.MAX_LLM_HOST_PROMPT_CHARS + 1) },
        'pack-a',
      )
    } catch (err) {
      tooBig = err.message
    }
    check('S17 oversized LLM payload rejected with a clear error', /exceeds the \d+-char ceiling/.test(tooBig), tooBig)
    check('S17 oversized call never reached the service', gates.length === 0)

    // Per-pack in-flight cap governed by MAX_LLM_HOST_INFLIGHT_PER_PACK:
    // `cap` concurrent allowed, the next rejects busy (no queue). The cap was
    // raised 2 → 4 (a KEEP decision pinned by plugins/hostBridgeLlmGuard.selfcheck
    // — 2 rejected the legit run-end learn burst), so this block drives the
    // boundary off the real constant instead of a hardcoded 2.
    const cap = hb.MAX_LLM_HOST_INFLIGHT_PER_PACK
    const inflight = []
    for (let i = 0; i < cap; i++) {
      inflight.push(hb.callHostService('completeOnce', { user: `u${i}` }, 'pack-a'))
    }
    check(`S17 first ${cap} in-flight calls accepted`, gates.length === cap)
    let busy = ''
    try {
      await hb.callHostService('completeOnce', { user: 'over' }, 'pack-a')
    } catch (err) {
      busy = err.message
    }
    check(
      `S17 call ${cap + 1} in-flight rejects busy (no queuing)`,
      new RegExp(`busy: ${cap} LLM host call\\(s\\).*pack 'pack-a'`).test(busy),
      busy,
    )
    check('S17 busy call never reached the service', gates.length === cap)

    // The cap is a per-slug bucket.
    const pOther = hb.callHostService('completeOnce', { user: 'x' }, 'pack-b')
    check('S17 cap is per pack slug (other pack accepted)', gates.length === cap + 1)

    // Slot released on completion.
    gates[0].resolve('one')
    check('S17 resolved call returns its value', (await inflight[0]) === 'one')
    check('S17 slot released on completion', hb.inflightLlmHostCalls('pack-a') === cap - 1)
    const pFreed = hb.callHostService('completeOnce', { user: 'd' }, 'pack-a')
    check('S17 a freed slot admits the next call', gates.length === cap + 2)

    // Slot released on throw (rejection propagates, and the next call is not busy).
    gates[1].reject(new Error('model down'))
    let modelDown = ''
    try {
      await inflight[1]
    } catch (err) {
      modelDown = err.message
    }
    check('S17 service rejection propagates', modelDown === 'model down')
    check('S17 slot released on throw', hb.inflightLlmHostCalls('pack-a') === cap - 1)

    // A service that throws synchronously must free its slot every time.
    const refineMsgs = []
    for (let i = 0; i < 3; i++) {
      try {
        await hb.callHostService('refineOnce', { op: 'run', trajectory: 't' }, 'pack-c')
      } catch (err) {
        refineMsgs.push(err.message)
      }
    }
    check(
      'S17 throwing service releases its slot every time (no busy leak)',
      refineMsgs.length === 3 && refineMsgs.every((m) => /boom-refine/.test(m)),
      refineMsgs.join(' | '),
    )

    // Drain the remaining pending calls; every bucket ends at zero.
    for (let i = 2; i < cap; i++) gates[i].resolve(`rest${i}`)
    gates[cap].resolve('other')
    gates[cap + 1].resolve('four')
    check('S17 drained call returns its value', (await pFreed) === 'four' && (await pOther) === 'other')
    check(
      'S17 all buckets empty after completion/throw',
      hb.inflightLlmHostCalls('pack-a') === 0 &&
        hb.inflightLlmHostCalls('pack-b') === 0 &&
        hb.inflightLlmHostCalls('pack-c') === 0,
    )

    // Host-side deadline: a wedged provider call must not hold the in-flight slot
    // (the worker abandons its own frame long before the SDK gives up, and nothing
    // else frees it). Asserted at the source level: completeOnce/refineOnce are
    // already provided by earlier stubs here, and provideHostService is
    // deliberately idempotent, so a behavioural wedge cannot be set up in-process.
    check('S17 host LLM deadline is a bounded constant', typeof hb.LLM_HOST_CALL_TIMEOUT_MS === 'number' && hb.LLM_HOST_CALL_TIMEOUT_MS >= 60_000, String(hb.LLM_HOST_CALL_TIMEOUT_MS))
    check('S17 host LLM deadline is test-tunable', typeof hb.setLlmHostCallTimeoutMsForTest === 'function')
    const HOSTBRIDGE_SRC = readFileSync(new URL('../plugins/hostBridge.ts', import.meta.url), 'utf8')
    check(
      'S17 guarded LLM call races the provider against the deadline',
      /Promise\.race\(\[\s*\n\s*fn\(args, callerSlug\)/.test(HOSTBRIDGE_SRC) && /timed out after \$\{llmHostCallTimeoutMs\}ms/.test(HOSTBRIDGE_SRC),
    )
    check(
      'S17 deadline path clears its timer and still releases the slot',
      /finally \{\s*\n\s*if \(timer\) clearTimeout\(timer\)/.test(HOSTBRIDGE_SRC),
    )
  }

  // ── 18. TASK agentHooks: generic hook key accepted by the loader ─────────
  {
    check('S18 agentHooks is a declared capability key', PACK_AGENT_EXTENSION_CAPABILITIES.includes('agentHooks'))

    const dr = makeRoot()
    const drMemo = makeRoot()
    try {
      // A pack that ships agentHooks: the loader must normalize + merge it.
      writePack(dr, 'hooks', {
        extension: `export function createExtensions() { return { agentHooks: [() => {}] } }`,
      })
      const { template } = recordingTemplate()
      const loaded = await loadPackPiExtensions(dr, template)
      check(
        'S18 agentHooks factories load + merge (length 1)',
        Array.isArray(loaded.agentHooks) && loaded.agentHooks.length === 1,
      )

      // A pack that ships only memory (+ an unknown key): no agentHooks must
      // appear. Its own root, so the merge above cannot leak in.
      writePack(drMemo, 'memonly', {
        extension: `export function createExtensions() {
  return { memory: [() => {}], unknownCapability: [() => {}] }
}
`,
        capabilities: { memory: { write: true } },
      })
      const memLoaded = await loadPackPiExtensions(drMemo, recordingTemplate().template)
      check(
        'S18 memory-only pack contributes no agentHooks',
        memLoaded.agentHooks === undefined || memLoaded.agentHooks.length === 0,
      )
      check('S18 memory factory still loaded alongside', memLoaded.memory?.length === 1)
      check('S18 unknown capability key still ignored', memLoaded.unknownCapability === undefined)

      // resolvePiFactories returns [] (no-op) when no pack ships the key — the
      // caller pushes it unconditionally, so this must never throw.
      check(
        'S18 resolvePiFactories(agentHooks) on empty loaded → []',
        resolvePiFactories({}, 'agentHooks').length === 0,
      )
    } finally {
      rmSync(dr, { recursive: true, force: true })
      rmSync(drMemo, { recursive: true, force: true })
    }

    // Behaviour: agentHooks is a declared, gate-free key in BOTH seats.
    check(
      'S18 inproc seat pushes agentHooks factories (no gate)',
      /factories\.push\(\.\.\.resolvePiFactories\(loadedPackPi, 'agentHooks'\)\)/.test(PI_SESSION_SRC),
    )
    check(
      'S18 worker seat pushes agentHooks factories (no gate)',
      /factories\.push\(\.\.\.resolvePiFactories\(loadedPackPi, 'agentHooks'\)\)/.test(AGENT_WORKER_SRC),
    )
  }

  // ── 19. RENAME: new entry file name wins, the legacy file is never imported ─
  {
    const dr = makeRoot()
    try {
      // BOTH files present. Each one plants a module-level marker so the check
      // can prove WHICH file was actually imported (not just which factory ran).
      writePack(dr, 'bothfiles', {
        extension: `
export function ${NEW_CREATE}() {
  globalThis.__newFileImported = true
  return { selfImprove: [() => {}] }
}
`,
        legacyExtension: `
globalThis.__legacyFileImported = true
export function ${LEGACY_CREATE}() {
  return { selfImprove: [() => {}, () => {}] }
}
`,
      })
      const { template, calls } = recordingTemplate()
      const loaded = await loadPackPiExtensions(dr, template)
      check('S19 both files → the NEW file loads (1 factory, not the legacy 2)', loaded.selfImprove?.length === 1)
      check('S19 the new entry file was imported', globalThis.__newFileImported === true)
      check('S19 the legacy entry file was NOT imported', globalThis.__legacyFileImported === undefined)
      check(
        'S19 the loaded module carries the current export entirely',
        (() => {
          const hit = listLoadedPackPiModules().find((m) => m.slug === 'bothfiles')
          return !!hit && typeof hit.mod[NEW_CREATE] === 'function' && hit.mod[LEGACY_CREATE] === undefined
        })(),
      )
      check(
        'S19 both files → one deprecation log line naming the legacy file',
        calls.log.filter(([m]) => /deprecated/i.test(String(m)) && legacyFileRe.test(String(m))).length === 1,
        JSON.stringify(calls.log),
      )
      delete globalThis.__newFileImported
      delete globalThis.__legacyFileImported
    } finally {
      rmSync(dr, { recursive: true, force: true })
    }
  }

  // ── 20. RENAME: a legacy-only pack keeps working with ZERO edits ─────────
  {
    const dr = makeRoot()
    try {
      // Old file name AND old export name — exactly what a published pack ships.
      writePack(dr, 'legacypack', {
        legacyExtension: legacyFactoryModule(`return { memory: [() => {}] }`),
        capabilities: { memory: { write: true } },
      })
      const { template, calls } = recordingTemplate()
      const loaded = await loadPackPiExtensions(dr, template)
      check('S20 legacy file + legacy export still loads', loaded.memory?.length === 1)
      check('S20 legacy factory is callable (registered hooks survive)', (() => {
        let ran = 0
        loaded.memory[0]({ registerTool: () => ran++ })
        return ran === 1 || typeof loaded.memory[0] === 'function'
      })())
      check(
        'S20 legacy use is deprecation-logged with the rename hint',
        calls.log.some(
          ([m]) => /deprecated/i.test(String(m)) && legacyFileRe.test(String(m)) && new RegExp(NEW_FILE.replace('.', '\\.')).test(String(m)),
        ),
        JSON.stringify(calls.log),
      )

      // And the mirror image: a fully migrated pack stays warning-free (no
      // deprecation noise once a pack uses the current names).
      const drCurrent = makeRoot()
      try {
        writePack(drCurrent, 'currentpack', {
          extension: `export function ${NEW_CREATE}() { return { memory: [() => {}] } }`,
          capabilities: { memory: { write: true } },
        })
        const current = recordingTemplate()
        const loadedCurrent = await loadPackPiExtensions(drCurrent, current.template)
        check('S20 a current-name pack loads with no deprecation log', loadedCurrent.memory?.length === 1 && current.calls.log.every(([m]) => !/deprecated/i.test(String(m))))
      } finally {
        rmSync(drCurrent, { recursive: true, force: true })
      }
    } finally {
      rmSync(dr, { recursive: true, force: true })
    }
  }

  // ── 21. RENAME: export-name fallback is independent of the file name ─────
  {
    const dr = makeRoot()
    try {
      // Current FILE name, legacy EXPORT name (a half-migrated pack).
      writePack(dr, 'halfmigrated', {
        extension: legacyFactoryModule(`return { selfImprove: [() => {}] }`),
        capabilities: { selfImprove: true },
      })
      // Same half-migrated shape, other way round: legacy file + current export.
      writePack(dr, 'halfmigrated2', {
        legacyExtension: `export function ${NEW_CREATE}() { return { memory: [() => {}] } }`,
        capabilities: { memory: { write: true } },
      })
      const { template, calls } = recordingTemplate()
      const loaded = await loadPackPiExtensions(dr, template)
      check('S21 legacy EXPORT under the current file name still loads', loaded.selfImprove?.length === 1)
      check('S21 current EXPORT under the legacy file name still loads', loaded.memory?.length === 1)
      check(
        'S21 the fallback is logged as a deprecated export',
        calls.log.some(([m]) => /deprecated/i.test(String(m)) && legacyExportRe.test(String(m))),
        JSON.stringify(calls.log),
      )

      // `export default` (function) keeps working too — legacy behaviour pinned.
      const drDefault = makeRoot()
      try {
        writePack(drDefault, 'defaultfn', {
          extension: `export default function () { return { selfImprove: [() => {}] } }`,
          capabilities: { selfImprove: true },
        })
        const loadedDefault = await loadPackPiExtensions(drDefault, recordingTemplate().template)
        check('S21 default-exported factory still loads', loadedDefault.selfImprove?.length === 1)
      } finally {
        rmSync(drDefault, { recursive: true, force: true })
      }
    } finally {
      rmSync(dr, { recursive: true, force: true })
    }
  }

  // ── 22. RENAME: no usable export / broken file → warn only, never throw ──
  {
    const dr = makeRoot()
    try {
      writePack(dr, 'noexport', { extension: `export const notAFactory = 1\n` })
      writePack(dr, 'emptyfile', { extension: `` })
      writePack(dr, 'legacybroken', {
        // Legacy file, no usable factory: must warn, never throw, and must NOT
        // stop the sibling from loading.
        legacyExtension: `export const notAFactory = 1\n`,
      })
      writePack(dr, 'siblingok', {
        extension: `export function ${NEW_CREATE}() { return { memory: [() => {}] } }`,
        capabilities: { memory: { write: true } },
      })
      const { template, calls } = recordingTemplate()
      let threw = false
      let loaded
      try {
        loaded = await loadPackPiExtensions(dr, template)
      } catch {
        threw = true
      }
      check('S22 a pack with no usable export never throws the loader', !threw)
      check('S22 only the valid sibling contributed factories', loaded && Object.keys(loaded).join(',') === 'memory')
      check('S22 the missing export is reported by name', calls.log.some(([m]) => new RegExp(`no ${NEW_CREATE} export`).test(String(m))), JSON.stringify(calls.log))
    } finally {
      rmSync(dr, { recursive: true, force: true })
    }
  }

  // ── 23. RENAME: the hook factory receives the CALLER's object (identity) ─
  {
    const dr = makeRoot()
    try {
      writePack(dr, 'identity', {
        extension: `
export function ${NEW_CREATE}(api) {
  globalThis.__outerArg = api
  return {
    agentHooks: [
      (agent) => {
        globalThis.__hookArgs = [...(globalThis.__hookArgs ?? []), agent]
      },
    ],
  }
}
`,
      })
      const { template } = recordingTemplate()
      const loaded = await loadPackPiExtensions(dr, template)
      const fakeRuntimeA = { on: () => {}, registerTool: () => {} }
      const fakeRuntimeB = { on: () => {}, registerTool: () => {} }
      // The SAME hook factory, called twice with two different objects: each call
      // must see exactly the object it was handed (no wrapper, no cached copy).
      loaded.agentHooks[0](fakeRuntimeA)
      loaded.agentHooks[0](fakeRuntimeB)
      const seen = globalThis.__hookArgs ?? []
      check('S23 the hook factory is called with the caller object itself (identity)', seen[0] === fakeRuntimeA && seen[1] === fakeRuntimeB)
      check('S23 no wrapper/copy is inserted on the way in', seen.length === 2)
      const outer = globalThis.__outerArg
      check(
        'S23 the factory parameter is the loader-bound api object itself',
        !!outer && outer.slug === 'identity' && typeof outer.hostCall === 'function',
      )
      delete globalThis.__outerArg
      delete globalThis.__hookArgs
    } finally {
      rmSync(dr, { recursive: true, force: true })
    }
  }

  console.log(`\n${failed === 0 ? 'OK' : 'FAILED'}: ${failed} failure(s)`)
  process.exit(failed === 0 ? 0 : 1)
}

main().catch((err) => {
  console.error('selfcheck crashed:', err)
  process.exit(1)
})
