#!/usr/bin/env node
/**
 * `shell.main.plugin` is a LIST seat — one full page per plugin.
 *
 * Run:
 *   node apps/desktop/src/renderer/src/slots/mainPluginSeat.selfcheck.mjs
 *
 * Why this exists: as a `single` seat the 2nd registration threw at load time
 * and every later pack's page became unreachable (each pack catches the
 * registration error, so it was silent). Three packs ship a page today
 * (channel packs + tavern), so this must keep working.
 *
 * Proves, with the REAL vendored SlotCore + the REAL SlotOutlet:
 *   1. slotMap.ts / SlotHost V1_CHILDREN / pluginSeats.ts agree the seat is `list`
 *      (and the whole seat-name/kind table agrees between the runtime children
 *      table and the main-process seat list).
 *   2. three fake pages (a/b/c) coexist — no throw, 3 entries.
 *   3. rendering with `opts.filterId === 'b'` renders only B.
 *   4. a `single`-declared slot would throw on the 2nd registration (control
 *      case — proves the guard exists and that our seat does not sit on it).
 *
 * Mutation check (kind flipped back to `single` in a /tmp copy of the three
 * sources) must make this file exit non-zero:
 *   SRC=/tmp/mut FATIAO_SLOT_SRC_ROOT=$SRC node apps/desktop/src/renderer/src/slots/mainPluginSeat.selfcheck.mjs
 * (`FATIAO_SLOT_SRC_ROOT` only redirects the three inspected sources; the
 * runtime always uses the vendored SlotCore / SlotOutlet from the repo.)
 */
import { registerHooks } from 'node:module'
import { readFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { join } from 'node:path'
import { transformSync } from 'esbuild'

const ROOT = process.cwd()
const SRC_ROOT = process.env.FATIAO_SLOT_SRC_ROOT || ROOT

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (
      (specifier.startsWith('./') || specifier.startsWith('../')) &&
      !/\.(ts|mjs|cjs|js|json|tsx)$/.test(specifier)
    ) {
      try {
        return nextResolve(specifier + '.ts', context)
      } catch {
        return nextResolve(specifier + '.tsx', context)
      }
    }
    return nextResolve(specifier, context)
  },
  load(url, context, nextLoad) {
    // createSlotRenderer.tsx is JSX — transform it so this plain-node check can
    // render through the real SlotOutlet (Node's type stripping does not do JSX).
    if (url.endsWith('.tsx') && url.startsWith('file:')) {
      const source = transformSync(readFileSync(new URL(url).pathname, 'utf8'), {
        loader: 'tsx',
        format: 'esm',
        target: 'es2022',
        jsx: 'automatic',
      }).code
      return { format: 'module', source, shortCircuit: true }
    }
    return nextLoad(url, context)
  },
})

const { SlotCore } = await import(
  pathToFileURL(join(ROOT, 'apps/desktop/src/renderer/src/slots/vendor/index.ts')).href
)
const { SlotOutlet } = await import(
  pathToFileURL(join(ROOT, 'apps/desktop/src/renderer/src/slots/createSlotRenderer.tsx')).href
)
const { PLUGIN_SEATS } = await import(
  pathToFileURL(join(SRC_ROOT, 'apps/desktop/src/main/pluginSeats.ts')).href
)
const { createElement } = await import('react')
const { renderToStaticMarkup } = await import('react-dom/server')

let passed = 0
let failed = 0
function check(name, fn) {
  try {
    fn()
    passed++
    console.log(`ok - ${name}`)
  } catch (e) {
    failed++
    console.error(`FAIL - ${name}: ${e && e.message ? e.message : e}`)
  }
}

const slotMapSrc = readFileSync(join(SRC_ROOT, 'apps/desktop/src/renderer/src/slots/slotMap.ts'), 'utf8')
const slotHostSrc = readFileSync(join(SRC_ROOT, 'apps/desktop/src/renderer/src/slots/SlotHost.tsx'), 'utf8')

function declaredKind(src) {
  const m = src.match(/'shell\.main\.plugin'\s*:\s*\{[^}]*?kind:\s*'(\w+)'/)
  return m ? m[1] : null
}

// ── 1. the three declaration sites agree ────────────────────────────────────

check('slotMap.ts declares shell.main.plugin as list', () => {
  if (declaredKind(slotMapSrc) !== 'list') throw new Error(`slotMap.ts kind = ${declaredKind(slotMapSrc)}`)
})
check('SlotHost V1_CHILDREN declares shell.main.plugin as list', () => {
  if (declaredKind(slotHostSrc) !== 'list') throw new Error(`SlotHost.tsx kind = ${declaredKind(slotHostSrc)}`)
})
check('pluginSeats.ts declares shell.main.plugin as list', () => {
  const seat = PLUGIN_SEATS.find((s) => s.name === 'shell.main.plugin')
  if (!seat) throw new Error('seat missing')
  if (seat.kind !== 'list') throw new Error(`pluginSeats.ts kind = ${seat.kind}`)
})

// Whole-table drift guard: every V1_CHILDREN key has a pluginSeats entry and
// every pluginSeats entry is mounted by V1_CHILDREN with the same kind.
check('SlotHost children table and pluginSeats table agree on names + kinds', () => {
  const childrenBlock = slotHostSrc.slice(
    slotHostSrc.indexOf('const V1_CHILDREN = {'),
    slotHostSrc.indexOf('registerHost('),
  )
  const pairs = [...childrenBlock.matchAll(/'([a-z][a-z0-9.-]*)':\s*\{\s*kind:\s*'(\w+)'/g)].map((m) => [m[1], m[2]])
  if (pairs.length !== PLUGIN_SEATS.length) {
    throw new Error(`V1_CHILDREN has ${pairs.length} seats, pluginSeats has ${PLUGIN_SEATS.length}`)
  }
  for (const [name, kind] of pairs) {
    const seat = PLUGIN_SEATS.find((s) => s.name === name)
    if (!seat) throw new Error(`V1_CHILDREN declares ${name} but pluginSeats does not`)
    if (seat.kind !== kind) throw new Error(`${name}: V1_CHILDREN=${kind} pluginSeats=${seat.kind}`)
  }
})

// ── 2/3. runtime behaviour through the real SlotCore + SlotOutlet ───────────

const kind = declaredKind(slotHostSrc)
const noop = () => null

function makeCore(declKind) {
  const core = new SlotCore()
  core.register(
    { name: 'root', registrant: 'selfcheck', children: { 'shell.main.plugin': { kind: declKind, scope: 'root' } } },
    noop,
  )
  return core
}

function registerFakePages(core) {
  const registered = []
  for (const [id, tag] of [
    ['a', 'PAGE-A'],
    ['b', 'PAGE-B'],
    ['c', 'PAGE-C'],
  ]) {
    registered.push(core.register({ name: 'shell.main.plugin', id }, () => createElement('i', null, tag)))
  }
  return registered
}

check('three pages register on the real seat without throwing (kind from SlotHost)', () => {
  const core = makeCore(kind) // kind comes from the real V1_CHILDREN text
  registerFakePages(core)
  const n = core.entriesOfSlot('shell.main.plugin').length
  if (n !== 3) throw new Error(`expected 3 coexisting entries, got ${n}`)
})

check('filterId="b" renders only B (real SlotOutlet)', () => {
  const core = makeCore(kind)
  registerFakePages(core)
  const onlyB = renderToStaticMarkup(
    createElement(SlotOutlet, { core, name: 'shell.main.plugin', opts: { filterId: 'b' } }),
  )
  if (!onlyB.includes('PAGE-B')) throw new Error(`B missing: ${onlyB}`)
  if (onlyB.includes('PAGE-A') || onlyB.includes('PAGE-C')) throw new Error(`wrong page rendered: ${onlyB}`)
  const all = renderToStaticMarkup(createElement(SlotOutlet, { core, name: 'shell.main.plugin' }))
  for (const tag of ['PAGE-A', 'PAGE-B', 'PAGE-C']) {
    if (!all.includes(tag)) throw new Error(`${tag} missing from unfiltered render: ${all}`)
  }
  const stale = renderToStaticMarkup(
    createElement(SlotOutlet, { core, name: 'shell.main.plugin', opts: { filterId: 'gone' } }),
  )
  if (stale.includes('PAGE-')) throw new Error(`stale filterId must render nothing: ${stale}`)
})

check('a single seat WOULD throw on the 2nd registration (control: the guard exists)', () => {
  const core = makeCore('single')
  core.register({ name: 'shell.main.plugin', id: 'a' }, noop)
  let threw = ''
  try {
    core.register({ name: 'shell.main.plugin', id: 'b' }, noop)
  } catch (e) {
    threw = String(e && e.message)
  }
  if (!threw.includes('already has a registration')) throw new Error(`single seat did not throw: ${threw}`)
})

console.log(`\nmainPluginSeat.selfcheck: ${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)
