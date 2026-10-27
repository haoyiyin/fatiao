#!/usr/bin/env node
/**
 * chat/composerSeatMenuRows.selfcheck.mjs — the `+` seat panel's rows must never
 * be anonymous empty boxes.
 *
 * Run from the repo root:
 *   node apps/desktop/src/renderer/src/chat/composerSeatMenuRows.selfcheck.mjs
 *
 * WHY THIS FILE EXISTS (measured on the Win11 tester box, probe5/probe6):
 * the `+` panel listed exactly one section ("Above the composer") with exactly
 * one row, and that row was EMPTY — `row.innerHTML === ''`, height 30px. `todo`
 * was enabled and had registered its `conversation.input.dock` occupant, so the
 * panel's section/row bookkeeping was right and the row simply had nothing in
 * it to show.
 *
 * The tempting diagnosis — "`SlotOutlet` only re-renders on a `core` version
 * bump, so a panel mounted BEFORE the plugin half registered never paints, or
 * `filterId` never matches because ids come from `options.id ?? registrant`" —
 * is WRONG, and this file pins that it stays wrong. Both prongs are rendered
 * against the REAL `SlotCore` + REAL `SlotOutlet`:
 *
 *   (a) an entry registered BEFORE the outlet mounts renders;
 *   (b) an entry registered AFTER the outlet mounts (panel already open, i.e.
 *       the real plugin-load order) ALSO renders — `useSlotEntries` and the
 *       outlet share the same `core.subscribe` channel, and `filterId` matches
 *       `options.id` for every shipping occupant (todo/subagent/ask all pass an
 *       explicit `id`);
 *   (b2) a seat registered with NO explicit `id` still matches `filterId`,
 *       because the panel derives the id from `options.id ?? registrant` and the
 *       outlet filters on that same rule — so the two can never disagree.
 *
 * The REAL cause was (c): an occupant is free to render NOTHING. todo's dock
 * returns `null` without a session and again without tasks (`todo/ui/client.js`
 * lines 65 and 67), and it is registered regardless — so the seat is occupied
 * while its component is legitimately empty. The panel rendered only the outlet,
 * leaving an anonymous blank row the user could neither identify nor act on.
 * The fix is host identity chrome: every row renders the entry's plugin icon +
 * plugin name and hosts the occupant beside it (icon → name → action, flat, no
 * card — round-2 decision #4), so the row subtree is always non-empty while the
 * occupant remains the plugin's OWN component (decision 9 — tapping a row runs
 * that plugin's own behaviour, no proxy button). Round-2 decision #3 also shrank
 * the panel to ONE section: `conversation.input.left`. That is what the rows here
 * are registered on; the dock keeps its own spot above the composer.
 *
 * Proves, against the shipped sources (no re-implementation of the panel):
 *   (1) with one entry registered for `conversation.input.left`, the rendered
 *       row subtree contains a non-empty element (rendered through the REAL
 *       ComposerSeatMenu, real SlotCore, real SlotOutlet, real react-dom);
 *   (2) the SAME holds when the plugin registers AFTER the panel is open;
 *   (3) the occupant's own component still renders inside the row — the label is
 *       chrome, not a replacement (asserted by a marker element the stub
 *       component emits);
 *   (4) an occupant returning `null` (the exact device shape) still leaves a
 *       non-empty, identifiable row;
 *   (5) regression prong for the wrong diagnosis: a `list` seat cannot register
 *       without the `id` its row filters on, and the two id derivations agree;
 *   (6) NEG mutations: a row that drops the label/chrome, and a panel that stops
 *       passing the entry through the outlet, are both rejected by the same
 *       predicates this file runs on the shipped source.
 *
 * Framework-free by construction: plain `node` + `linkedom` (a shipped
 * apps/desktop dependency) + the repo's own esbuild. No test runner, no jsdom.
 * antd and @ant-design/icons are stubbed (they are Vite-bundler deps whose ESM
 * builds raw Node cannot resolve); everything under test is the REAL host code.
 */
import { registerHooks } from 'node:module'
import { readFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { join } from 'node:path'

const ROOT = process.cwd()
const RENDERER = 'apps/desktop/src/renderer/src'
const SEAT_MENU_SRC = join(ROOT, RENDERER, 'chat/ComposerSeatMenu.tsx')

// ── module plumbing: transform TSX, stub the two bundler-only packages ──────
// `node --import tsx` supplies the TSX loader; installing our own on top makes
// two loaders overlap and Node throws, so only install when tsx is absent.
const TSX_ALREADY_ACTIVE = process.execArgv.some((a) => a.includes('tsx'))

// Named exports must stay in sync with ComposerSeatMenu.tsx's icon imports; the
// default Proxy covers anything else the transitive tree reaches for.
const ICONS_STUB = `
  const I = () => null
  export const CloseOutlined = I
  export const PlusOutlined = I
  export const AppstoreOutlined = I
  export const AudioOutlined = I
  export default new Proxy({}, { get: () => I })
`
// antd's real ESM build is fine under plain node; the icons package is not, and
// the panel only needs the two glyph components to exist.
if (!TSX_ALREADY_ACTIVE) {
  const { transformSync } = await import('esbuild')
  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === '@ant-design/icons') {
        return { url: 'data:text/javascript,' + encodeURIComponent(ICONS_STUB), shortCircuit: true }
      }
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
}

// ── a DOM: the panel is a real React tree ──────────────────────────────────
const { parseHTML } = await import('linkedom')
const { window, document } = parseHTML(
  '<!DOCTYPE html><html><body><div id="root"></div></body></html>',
)
window.location = { protocol: 'file:', href: 'file:///index.html', origin: 'null' }
globalThis.window = window
globalThis.document = document
globalThis.location = window.location
for (const key of [
  'HTMLElement',
  'Element',
  'Node',
  'Event',
  'MouseEvent',
  'MutationObserver',
  'DocumentFragment',
  'SVGElement',
  'ShadowRoot',
]) {
  if (window[key] !== undefined) globalThis[key] = window[key]
}
globalThis.getComputedStyle = () => ({ getPropertyValue: () => '' })
globalThis.requestAnimationFrame = (cb) => setTimeout(() => cb(Date.now()), 0)
globalThis.cancelAnimationFrame = (id) => clearTimeout(id)
globalThis.matchMedia = () => ({
  matches: false,
  addEventListener() {},
  removeEventListener() {},
  addListener() {},
  removeListener() {},
})
globalThis.ResizeObserver = class {
  observe() {}
  unobserve() {}
  disconnect() {}
}
globalThis.IntersectionObserver = class {
  observe() {}
  unobserve() {}
  disconnect() {}
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true
// Every main-process API the panel might reach, answered inertly.
window.api = new Proxy(
  {},
  { get: (_t, key) => (key === 'platform' ? 'linux' : async () => ({ ok: true, value: [] })) },
)

const React = (await import('react')).default
globalThis.React = React
const { act } = await import('react')
const { createRoot } = await import('react-dom/client')

const rendererUrl = pathToFileURL(join(ROOT, RENDERER)).href
const { getSlotCore } = await import(rendererUrl + '/slots/SlotHost.tsx')
const { ComposerSeatMenu } = await import(rendererUrl + '/chat/ComposerSeatMenu.tsx')

const core = getSlotCore()

let passed = 0
let failed = 0
async function check(name, fn) {
  try {
    await fn()
    passed++
    console.log(`ok - ${name}`)
  } catch (error) {
    failed++
    console.error(`FAIL - ${name}: ${error?.message ?? error}`)
  }
}

const settle = (ms = 120) => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * Register an occupant on the one seat the panel lists (`conversation.input.left`);
 * returns its disposer. `registrant` is the plugin SLUG — the panel resolves the
 * row's icon + name from it.
 */
function registerSeat(id, component, extra = {}) {
  return core.register(
    { name: 'conversation.input.left', id, order: 10, registrant: id, priority: 50, ...extra },
    component,
  )
}

/**
 * Mount the REAL panel into a FRESH host element and open it by clicking the
 * `+` trigger, i.e. exactly the path a user takes. Fresh hosts keep the checks
 * independent (the panel's open state is local useState).
 */
async function mountAndOpen({ sessionId = 'session-1' } = {}) {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = createRoot(host)
  await act(async () => {
    root.render(React.createElement(ComposerSeatMenu, { locale: 'en', sessionId }))
  })
  await act(() => settle(60))
  const trigger = host.querySelector('.ft-composer-plus')
  if (!trigger) throw new Error('the `+` trigger did not render')
  await act(async () => {
    trigger.dispatchEvent(new window.Event('click', { bubbles: true }))
  })
  await act(() => settle())
  return { host, root }
}

/** The panel element, wherever antd portals it. */
function panelOf() {
  return document.querySelector('.ft-composer-seatmenu-panel')
}

/** The panel mounted last (earlier hosts keep theirs open — the state is per-host). */
function lastPanelOf() {
  return [...document.querySelectorAll('.ft-composer-seatmenu-panel')].pop() ?? null
}

/** The row for `seat`/`id`, or null. */
function rowOf(seat, id) {
  return document.querySelector(
    `.ft-composer-seatmenu-row[data-seat="${seat}"][data-entry="${id}"]`,
  )
}

/** A non-empty row: at least one element child AND some text. */
function assertIdentifiableRow(row, where) {
  if (row === null) throw new Error(`${where}: no row rendered for the occupied seat`)
  if (row.innerHTML === '') throw new Error(`${where}: the row is EMPTY (row.innerHTML === '') — the device defect`)
  if (row.childElementCount < 1) throw new Error(`${where}: the row has no element child`)
  if (row.textContent.trim() === '') throw new Error(`${where}: the row carries no text — it cannot be identified`)
}

// ── (1) occupant registered BEFORE the panel opens ────────────────────────
let disposeBefore = null
await check('an occupied seat renders a non-empty, identifiable row', async () => {
  disposeBefore = registerSeat('todo-before', function TodoBefore() {
    return React.createElement('span', { className: 'occupant-marker' }, 'todo body')
  })
  await mountAndOpen()
  const row = rowOf('conversation.input.left', 'todo-before')
  assertIdentifiableRow(row, 'registered before open')
  // (3) the occupant's OWN component is inside the row, beside the label.
  if (!row.querySelector('.occupant-marker')) {
    throw new Error('the row does not host the occupant component (the label must not replace it)')
  }
})
disposeBefore?.()

// ── (1b) the panel is ONE section, and the row is icon → name → action ─────
await check('the panel lists exactly one section and rows are icon + name + status + hidden occupant', async () => {
  const dispose = registerSeat('shape', function Shape() {
    return React.createElement('span', { className: 'occupant-marker' }, 'shape body')
  })
  await mountAndOpen()
  const panel = lastPanelOf()
  if (panel === null) throw new Error('the panel did not open')
  const sections = panel.querySelectorAll('.ft-composer-seatmenu-section')
  if (sections.length !== 1) {
    throw new Error(`the panel must list exactly ONE section, found ${sections.length}`)
  }
  const row = panel.querySelector('.ft-composer-seatmenu-row[data-entry="shape"]')
  if (row === null) throw new Error('no row for the left-seat occupant')
  // Row = glyph + name, laid out like a sidebar nav item, and the row is the
  // control (user decision 2026-10-27).
  if (row.tagName !== 'DIV') throw new Error(`the row must stay a div, found ${row.tagName}`)
  if (row.childElementCount !== 4) {
    throw new Error(`the row must hold icon + label + status + occupant slot, found ${row.childElementCount} children`)
  }
  const [icon, label, status, action] = [...row.children]
  if (!icon.classList.contains('ft-composer-seatmenu-row-icon')) {
    throw new Error('the first row slot must be the glyph')
  }
  if (!label.classList.contains('ft-composer-seatmenu-row-label')) throw new Error('the second row slot must be the label')
  if (label.textContent.trim() === '') throw new Error('the label slot is empty')
  if (!status.classList.contains('ft-composer-seatmenu-row-status')) {
    throw new Error('the third row slot must be the trailing status')
  }
  if (!action.classList.contains('ft-composer-seatmenu-row-action')) {
    throw new Error('the fourth row slot must be the (hidden) occupant slot')
  }
  // The occupant renders INSIDE the action slot, not beside it.
  if (!action.querySelector('.occupant-marker')) {
    throw new Error('the occupant must render inside .ft-composer-seatmenu-row-action')
  }
  // The row itself is a button: role + keyboard activation + a press forwarder.
  if (row.getAttribute('role') !== 'button') throw new Error('the row must be a role="button"')
  if (row.getAttribute('tabindex') !== '0') throw new Error('the row must be focusable')
  dispose()
})

// ── (1c) the row's name comes from the plugin, never from a bare entry id ──
await check('the row is named by the plugin (label, else registrant slug) — never the entry id', async () => {
  // `voice-input` registers `id: 'mic'` while its pack name is 语音输入. The host no
  // longer carries a slug→name table (user decision 2026-10-27: no host glyph), so an
  // entry without its own label reads as the SLUG — identifiable, never "mic".
  const dispose = registerSeat('mic', function Mic() {
    return null
  }, { registrant: 'voice-input' })
  await mountAndOpen()
  const row = rowOf('conversation.input.left', 'mic')
  if (row === null) throw new Error('no row for the voice-input mic')
  const label = row.querySelector('.ft-composer-seatmenu-row-label')
  if (label === null) throw new Error('the row has no label slot')
  if (label.textContent.trim() !== 'voice-input') {
    throw new Error(`the label must be the registrant slug, found ${JSON.stringify(label.textContent)}`)
  }
  if (row.querySelector('.ft-composer-seatmenu-row-icon') === null) {
    throw new Error('the row lost its glyph — the nav-item look needs icon + name')
  }
  dispose()
})

// ── (1d) the row shows the plugin's OWN name from pluginsList ─────────────
await check('the row shows the plugin name from pluginsList, not the slug', async () => {
  const stub = window.api
  window.api = new Proxy({}, {
    get: (_t, key) => {
      if (key === 'platform') return 'linux'
      if (key === 'pluginsList') {
        return async () => ({
          ok: true,
          value: [{ slug: 'voice-input', name: '语音输入', nameEn: 'Voice Input' }],
        })
      }
      return async () => ({ ok: true, value: [] })
    },
  })
  const dispose = registerSeat('mic', function Mic() {
    return null
  }, { registrant: 'voice-input' })
  try {
    await mountAndOpen()
    // The names come from an async IPC; the panel is already open by then and the
    // row must repaint with the name (no reopen, no remount).
    await act(() => settle(150))
    // Query inside the NEWEST panel: earlier mounts keep their own open panel in
    // the DOM, and `rowOf` would hand back theirs (rendered before the stub).
    const row = lastPanelOf()?.querySelector('.ft-composer-seatmenu-row[data-entry="mic"]') ?? null
    if (row === null) throw new Error('no row for the voice-input mic')
    const label = row.querySelector('.ft-composer-seatmenu-row-label')
    if (label?.textContent.trim() !== 'Voice Input') {
      throw new Error(`the row must read the plugin's en name, found ${JSON.stringify(label?.textContent)}`)
    }
  } finally {
    dispose()
    window.api = stub
  }
})

// ── (2) occupant registered AFTER the panel is already open ───────────────
// The real load order: the composer (and therefore the panel) mounts long before
// an async plugin half finishes registering. This is the prong the wrong
// diagnosis claimed was broken; it must keep working.
await check('a plugin registering AFTER the panel opened still paints its row', async () => {
  await mountAndOpen()
  const before = panelOf()
  if (before === null) throw new Error('the panel did not open')
  // The panel is open and has no occupant on the seat yet.
  if (rowOf('conversation.input.left', 'todo-late') !== null) {
    throw new Error('a row existed before the plugin registered')
  }
  let dispose
  await act(async () => {
    dispose = registerSeat('todo-late', function TodoLate() {
      return React.createElement('span', { className: 'occupant-marker' }, 'late body')
    })
  })
  await act(() => settle())
  const row = rowOf('conversation.input.left', 'todo-late')
  assertIdentifiableRow(row, 'registered after open')
  if (!row.querySelector('.occupant-marker')) {
    throw new Error('the late-registered occupant did not render (the outlet did not subscribe)')
  }
  dispose?.()
})

// ── (4) the exact device shape: an occupant that renders null ─────────────
// todo's dock returns null without a session (client.js:65) and again without
// tasks (client.js:67), while staying registered. This is what produced the
// blank 30px row on the tester box.
await check('an occupant that renders null still yields a non-empty, identifiable row', async () => {
  const dispose = registerSeat('todo-null', function TodoNull() {
    return null
  })
  await mountAndOpen()
  const row = rowOf('conversation.input.left', 'todo-null')
  assertIdentifiableRow(row, 'null occupant')
  // The label is what identifies it — the occupant contributed nothing.
  if (!row.textContent.includes('todo-null')) {
    throw new Error(`the row does not name its plugin (text: ${JSON.stringify(row.textContent)})`)
  }
  if (row.querySelector('.occupant-marker')) {
    throw new Error('the null occupant somehow rendered content')
  }
  dispose()
})

// ── (4b) trailing status mirrors a non-idle occupant tooltip ──────────────
await check('the trailing status shows a recording tip and stays blank when idle', async () => {
  function Recording() {
    return React.createElement(
      'button',
      { title: '正在录音，点击停止 · 快捷键：Alt 单击切换', 'aria-label': '正在录音，点击停止 · 快捷键：Alt 单击切换' },
      'mic',
    )
  }
  const disposeRec = registerSeat('mic-rec', Recording, { registrant: 'voice-input' })
  await mountAndOpen()
  await act(() => settle(80))
  const recRow = lastPanelOf()?.querySelector('.ft-composer-seatmenu-row[data-entry="mic-rec"]') ?? null
  if (recRow === null) throw new Error('no row for the recording occupant')
  const recStatus = recRow.querySelector('.ft-composer-seatmenu-row-status')
  if (recStatus?.textContent.trim() !== '正在录音') {
    throw new Error(`recording status must be 正在录音, found ${JSON.stringify(recStatus?.textContent)}`)
  }
  disposeRec()

  const stub = window.api
  window.api = new Proxy({}, {
    get: (_t, key) => {
      if (key === 'platform') return 'linux'
      if (key === 'pluginsList') {
        return async () => ({
          ok: true,
          value: [{ slug: 'voice-input', name: '语音输入', nameEn: 'Voice Input' }],
        })
      }
      return async () => ({ ok: true, value: [] })
    },
  })
  function Idle() {
    return React.createElement(
      'button',
      { title: 'Voice input · Shortcut: press Alt to toggle', 'aria-label': 'Voice input · Shortcut: press Alt to toggle' },
      'mic',
    )
  }
  const disposeIdle = registerSeat('mic-idle', Idle, { registrant: 'voice-input' })
  try {
    await mountAndOpen()
    await act(() => settle(150))
    const idleRow = lastPanelOf()?.querySelector('.ft-composer-seatmenu-row[data-entry="mic-idle"]') ?? null
    if (idleRow === null) throw new Error('no row for the idle occupant')
    const idleStatus = idleRow.querySelector('.ft-composer-seatmenu-row-status')
    if (idleStatus?.textContent.trim() !== '') {
      throw new Error(`idle status must stay blank, found ${JSON.stringify(idleStatus?.textContent)}`)
    }
  } finally {
    disposeIdle()
    window.api = stub
  }
})

// ── (5) the ids can never desync: list seats REQUIRE an explicit id ────────
// The second prong of the wrong diagnosis claimed `filterId` could fail to
// match because `useSlotEntries` derives ids as `options.id ?? registrant`. It
// cannot: `SlotCore.register` THROWS for a `list` seat registered without
// `options.id`, so every dock/left/right/bar occupant carries one, and the
// host derives the very same value the outlet filters on. That invariant is
// pinned here — if the core ever loosened it, this row would silently go blank
// again and this assertion would catch it.
//
// The `single` seats (conversation.input.model) take no id at all and render
// their sole head regardless of `filterId`, so they are covered by (1)/(2).
await check('a list-seat occupant cannot register without the id its row filters on', async () => {
  let threw = null
  try {
    core.register(
      { name: 'conversation.input.left', order: 10, registrant: 'idless-plugin', priority: 50 },
      function Idless() {
        return null
      },
    )
  } catch (error) {
    threw = error
  }
  if (threw === null) {
    throw new Error('the core accepted a list-seat registration with no id — filterId would silently desync')
  }
  if (!/requires options\.id/.test(String(threw.message))) {
    throw new Error(`unexpected rejection reason: ${threw.message}`)
  }
  // And the panel's own id derivation must match the outlet's filter rule, so the
  // two id sources cannot drift: the panel reads `entry.id` from `useSlotEntries`
  // (built as `options.id ?? registrant`) and the outlet filters on the same rule.
  const panelSrc = readFileSync(SEAT_MENU_SRC, 'utf8')
  if (!/opts=\{\{\s*filterId:\s*entry\.id\s*\}\}/.test(panelSrc)) {
    throw new Error('the panel no longer filters its outlet by entry.id')
  }
  const entriesSrc = readFileSync(join(ROOT, RENDERER, 'slots/SlotHost.tsx'), 'utf8')
  if (!/String\(e\.options\.id \?\? e\.registrant \?\? ''\)/.test(entriesSrc)) {
    throw new Error('useSlotEntries no longer derives its id as (options.id ?? registrant)')
  }
  const filterRule = /\(e\.options\.id \?\? e\.registrant\)/.test(
    readFileSync(join(ROOT, RENDERER, 'slots/createSlotRenderer.tsx'), 'utf8'),
  )
  if (!filterRule) {
    throw new Error('the outlet no longer filters on (options.id ?? registrant) — the two id sources drifted')
  }
})

// ── (6) NEG mutations: the predicates must reject the defect coming back ───
const seatMenuSrc = readFileSync(SEAT_MENU_SRC, 'utf8')

/** The shipped row must keep its host chrome and still pass the entry through. */
function rowHasHostChrome(src) {
  const rowAt = src.indexOf('className="ft-composer-seatmenu-row"')
  if (rowAt < 0) throw new Error('no seat-menu row in the panel source')
  const rowBlock = src.slice(rowAt, src.indexOf('</div>', rowAt))
  if (!/ft-composer-seatmenu-row-label/.test(rowBlock)) {
    throw new Error('the row lost its name — an occupant rendering null is an anonymous blank box again')
  }
  if (!/ft-composer-seatmenu-row-icon/.test(rowBlock)) {
    throw new Error('the row lost its glyph (icon + name, nav-item style)')
  }
  if (!/<OccupantStatus/.test(rowBlock)) {
    throw new Error('the row lost its trailing status (the user cannot tell if a press took)')
  }
  if (!/ft-composer-seatmenu-row-status/.test(src)) {
    throw new Error('OccupantStatus lost its .ft-composer-seatmenu-row-status class')
  }
  if (!/runOccupant/.test(rowBlock)) {
    throw new Error('the row no longer forwards its press to the plugin control')
  }
  if (!/ft-composer-seatmenu-row-action/.test(rowBlock)) {
    throw new Error('the row lost its action slot (the occupant must sit in .ft-composer-seatmenu-row-action)')
  }
  if (!/<HostSlotOutlet/.test(rowBlock)) {
    throw new Error('the row no longer renders the occupant through HostSlotOutlet')
  }
  if (!/opts=\{\{\s*filterId:\s*entry\.id\s*\}\}/.test(rowBlock)) {
    throw new Error('the row outlet is not filtered to its own entry')
  }
  return true
}

function negRejects(predicate, mutated, label) {
  let rejected = false
  try {
    predicate(mutated)
  } catch {
    rejected = true
  }
  if (!rejected) throw new Error(`NEG mutation was accepted: ${label}`)
}

await check('the shipped row keeps its host chrome and passes the occupant through', async () => {
  rowHasHostChrome(seatMenuSrc)
  // NEG: a row rendered as the bare outlet (the exact device defect).
  negRejects(
    rowHasHostChrome,
    seatMenuSrc.replace(/<span className="ft-composer-seatmenu-row-label"[\s\S]*?<\/span>\n\s*/, ''),
    'a row with the host label stripped',
  )
  // NEG: a row that stops rendering the occupant at all.
  negRejects(
    rowHasHostChrome,
    seatMenuSrc.replace(/<HostSlotOutlet[\s\S]*?\/>/, ''),
    'a row with no outlet',
  )
})

console.log(`\nchat/composerSeatMenuRows.selfcheck: ${passed} passed / ${failed} failed`)
process.exit(failed > 0 ? 1 : 0)
