#!/usr/bin/env node
/**
 * Host QA 1023 §4 — a RUNNING session row must expose BOTH a delete control and
 * a stop control, and the stop control must issue the composer's own stop.
 *
 * Run from the repo root:
 *   node apps/desktop/scripts/sidebarRunningRow.selfcheck.mjs
 *
 * Why this exists: `LeftSidebar.tsx` rendered `isRunning ? <spinner> : <Popconfirm
 * with delete>`, so a running row contained NO `<button>` at all — the real-app
 * probe `probe/h07-delete-running.mjs` recorded
 * `html:'<div class="ft-session-item active running">…'` with no button child.
 * A user browsing history therefore had to hunt for the composer to kill a
 * runaway run, and could not even delete the row (the delete guard itself was
 * never reached, which is why the refusal path stayed untested in the field).
 *
 * What is pinned here, all against the SHIPPED sources:
 *   A. shape      — the running control cluster mounts spinner AND stop AND
 *                   delete as three independent children (a ternary swap back to
 *                   either/or must turn this file red).
 *   B. wiring     — the stop handler calls the SAME IPC the composer's Stop
 *                   calls (`window.api.agentCancel` → `agent:cancel` →
 *                   `cancelAgentRun`), with the ROW's sessionId, and it stops the
 *                   click from bubbling into the row's select handler. No new
 *                   IPC name may appear.
 *   C. delete     — the running-refusal path (`nav.err.running` /
 *                   `E_SESSION_RUNNING`) is untouched: the fix makes delete
 *                   *reachable*, it does not make it succeed.
 *   D. render     — the real cluster JSX is rendered through the real antd
 *                   Button/Spin/Popconfirm: running ⇒ 2 buttons (stop + delete)
 *                   plus the spinner; idle ⇒ 1 button (delete), no stop. A
 *                   mutated block with the stop button deleted must lose it.
 *   E. behaviour  — the rendered stop button, clicked through a real DOM event,
 *                   calls `agentCancel({sessionId})` exactly once and does NOT
 *                   trigger the row's onClick (select session).
 */

import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { transformSync } from 'esbuild'

const here = dirname(fileURLToPath(import.meta.url))
const repoRoot = resolve(here, '..', '..', '..')
// FATIAO_SIDEBAR_SRC points the shape/render checks at a DIFFERENT copy of
// LeftSidebar.tsx. It exists so a red leg can be demonstrated without touching
// the shipped file (the pre-fix either/or cluster lives in /tmp). The wiring
// checks (bridge/preload/composer parity) always read the real tree.
const sidebarPath = process.env.FATIAO_SIDEBAR_SRC
  ? resolve(process.env.FATIAO_SIDEBAR_SRC)
  : join(repoRoot, 'apps/desktop/src/renderer/src/layout/LeftSidebar.tsx')
const bridgePath = join(repoRoot, 'apps/desktop/src/renderer/src/hooks/useAgentBridge.ts')
const preloadPath = join(repoRoot, 'apps/desktop/src/preload/index.ts')
const composerPath = join(repoRoot, 'apps/desktop/src/renderer/src/chat/ChatComposer.tsx')

const sidebar = readFileSync(sidebarPath, 'utf8')
const bridge = readFileSync(bridgePath, 'utf8')
const preload = readFileSync(preloadPath, 'utf8')
const composer = readFileSync(composerPath, 'utf8')

let passed = 0
let failed = 0
function check(name, fn) {
  try {
    fn()
    passed += 1
    console.log(`ok ${passed} - ${name}`)
  } catch (error) {
    failed += 1
    console.error(`FAIL - ${name}: ${error?.message ?? error}`)
  }
}
async function checkAsync(name, fn) {
  try {
    await fn()
    passed += 1
    console.log(`ok ${passed} - ${name}`)
  } catch (error) {
    failed += 1
    console.error(`FAIL - ${name}: ${error?.message ?? error}`)
  }
}

// ─────────────────────────────── extraction ────────────────────────────────

/** Locate the running-row control cluster: from the §4 comment to `</Popconfirm>`. */
function extractControlCluster(src) {
  const marker = '{/* Host QA 1023 §4:'
  const at = src.indexOf(marker)
  assert.ok(at >= 0, 'LeftSidebar.tsx must carry the §4 running-row control cluster (comment marker missing)')
  const endMarker = '</Popconfirm>'
  const end = src.indexOf(endMarker, at)
  assert.ok(end > at, 'the control cluster must still contain the delete Popconfirm')
  let stop = end + endMarker.length
  // Keep the slice BALANCED: if the Popconfirm is the branch of a ternary, the
  // closing `)}` belongs to the extracted expression too. Without it the slice
  // cannot compile, and a broken source would fail the render checks for the
  // wrong reason (a transform error instead of a missing control).
  const rest = src.slice(stop)
  const tail = rest.match(/^\s*\)\}/)
  if (tail) stop += tail[0].length
  return src.slice(at, stop)
}

/** The stop handler, sliced by balanced braces (so a body edit cannot silently escape). */
function extractHandler(src, name) {
  const at = src.indexOf(`const ${name} = `)
  assert.ok(at >= 0, `LeftSidebar.tsx must define ${name}`)
  const open = src.indexOf('{', src.indexOf('=>', at))
  assert.ok(open > at, `${name} must have a block body`)
  let depth = 0
  for (let i = open; i < src.length; i += 1) {
    if (src[i] === '{') depth += 1
    else if (src[i] === '}') {
      depth -= 1
      if (depth === 0) return src.slice(at, i + 1)
    }
  }
  assert.fail(`${name} must be a balanced block`)
}

// Extraction is soft on purpose: a missing cluster / handler must show up as a
// FAILED CHECK (one line per defect), not as an uncaught throw that hides every
// other assertion. `extractionErrors` is itself asserted below, so a red tree can
// never slip through with empty slices.
const extractionErrors = []
function softExtract(label, fn) {
  try {
    return fn()
  } catch (error) {
    extractionErrors.push(`${label}: ${error?.message ?? error}`)
    return ''
  }
}

const cluster = softExtract('running-row control cluster', () => extractControlCluster(sidebar))
const stopHandler = softExtract('handleStopSession', () => extractHandler(sidebar, 'handleStopSession'))
const deleteHandler = softExtract('handleDeleteSession', () => extractHandler(sidebar, 'handleDeleteSession'))

// ── A. shape: three independent children, no either/or swap ────────────────
check('A0 the shipped file still exposes the §4 cluster + both handlers (extraction did not fail)', () => {
  assert.deepEqual(extractionErrors, [], `source extraction failed: ${extractionErrors.join(' | ')}`)
})

check('A1 the running cluster still renders the spinner (the only "this row is live" signal)', () => {
  assert.match(cluster, /className="ft-session-spinner"/, 'spinner span missing from the running cluster')
  assert.match(cluster, /<Spin size="small" \/>/, 'the antd Spin itself must stay mounted')
  assert.match(cluster, /t\(locale, 'chat\.running'\)/, 'spinner keeps its localized status label')
})

check('A2 the running cluster renders a stop control, localized via chat.stop', () => {
  assert.match(cluster, /className="ft-session-stop"/, 'no stop control in the running cluster')
  const stopButton = cluster.slice(cluster.indexOf('ft-session-stop') - 200)
  assert.match(stopButton, /aria-label=\{t\(locale, 'chat\.stop'\)\}/, 'stop control needs a localized aria-label (chat.stop)')
  assert.match(stopButton, /title=\{t\(locale, 'chat\.stop'\)\}/, 'stop control needs a localized title (chat.stop)')
  assert.match(stopButton, /icon=\{<BorderOutlined \/>\}/, 'stop control must keep an icon (the composer Stop uses BorderOutlined)')
})

check('A3 the delete Popconfirm is mounted unconditionally — not replaced by the spinner', () => {
  // The regression shape was `isRunning ? (<span spinner>) : (<Popconfirm …>)`:
  // the delete control must never be the FALSE branch of an isRunning ternary.
  assert.doesNotMatch(
    cluster,
    /\)\s*:\s*\(\s*<Popconfirm/,
    'the spinner/delete either-or swap came back: a running row would have no delete control',
  )
  // And it must be a sibling EXPRESSION of its own, i.e. the previous child's
  // ternary is already closed (`… : null}`) where `<Popconfirm` opens.
  assert.match(
    cluster,
    /: null\}\s*<Popconfirm/,
    'the delete Popconfirm must be its own unconditional child, not a branch of a running check',
  )
  assert.match(cluster, /className="ft-session-delete"/, 'delete button missing from the running cluster')
  assert.match(cluster, /onConfirm=\{\(\) => void handleDeleteSession\(s\.id\)\}/, 'delete must still route through handleDeleteSession')
})

check('A4 the stop control is inside the running row and keyed to that row id', () => {
  assert.match(cluster, /onClick=\{\(e\) => handleStopSession\(e, s\.id\)\}/, 'stop must be wired to handleStopSession with the ROW id, not the active session')
  assert.match(
    cluster,
    /onMouseDown=\{\(e\) => \{\s*e\.stopPropagation\(\)\s*preventSidebarFocus\(e\)\s*\}\}/,
    'stop button must stop the mousedown and keep the composer-focus guard (same as the delete button)',
  )
})

// ── B. wiring: the same stop action the composer's Stop issues ─────────────
check('B1 the row stop calls window.api.agentCancel with THIS row — the composer\'s IPC', () => {
  assert.match(stopHandler, /e\.stopPropagation\(\)/, 'the row stop must not bubble into the row select handler')
  assert.match(
    stopHandler,
    /window\.api\s*\.agentCancel\(\{ sessionId \}\)/,
    'the row stop must call window.api.agentCancel({ sessionId }) — the same call useAgentBridge.onStop makes',
  )
  // The composer's Stop path, for parity: ChatComposer.handleStop → onStop →
  // useAgentBridge.onStop → window.api.agentCancel({sessionId: sid}).
  const onStopAt = bridge.indexOf('const onStop = useCallback(')
  assert.ok(onStopAt >= 0, 'useAgentBridge.onStop must still exist')
  const onStop = bridge.slice(onStopAt, bridge.indexOf('\n  }, [dispatch])', onStopAt))
  assert.match(onStop, /window\.api\.agentCancel\(\{ sessionId: sid \}\)/, 'the composer stop path must still use agentCancel')
  assert.match(composer, /onStop\?\.\(\)/, 'ChatComposer.handleStop must still call onStop')
  // agentCancel is ONE ipc channel, not a second stop implementation.
  assert.match(preload, /agentCancel: \(params: \{ sessionId: string \}\): Promise<unknown> =>\s*ipcRenderer\.invoke\('agent:cancel', params\)/, 'preload must still map agentCancel → agent:cancel')
})

check('B2 no new IPC is invented for the row stop', () => {
  assert.doesNotMatch(stopHandler, /ipcRenderer/, 'the renderer must not talk to ipcRenderer directly')
  assert.doesNotMatch(stopHandler, /agentRun\(|agentStop\(|sessionStop\(/, 'the row stop must not reach for a new stop channel')
  const flat = stopHandler.replace(/\s+/g, ' ')
  const invoked = [...flat.matchAll(/window\.api\s*\.\s*(\w+)/g)].map((m) => m[1])
  assert.deepEqual(invoked, ['agentCancel'], `the row stop may only use agentCancel, saw ${JSON.stringify(invoked)}`)
  assert.match(flat, /window\.api\s*\.\s*agentCancel\(\s*\{\s*sessionId\s*\}\s*\)/, 'the row stop must cancel THIS row (the id it was handed)')
  // Failures must not escape as an unhandled rejection (the row stays usable).
  assert.match(stopHandler, /\.catch\(/, 'a rejected agentCancel must be caught (no unhandled rejection from a row click)')
})

check('B3 the row stop does NOT forge the running flag (main owns the terminal event)', () => {
  // Clearing `running` here would also unmount the composer's Stop before main
  // had actually stopped, removing the user's retry, and it would race the
  // bridge's per-session syncSessionBusy. The cancelled terminal event is what
  // clears it — exactly as for the composer path.
  assert.doesNotMatch(stopHandler, /setRunning/, 'the row stop must not optimistically clear running')
  assert.doesNotMatch(stopHandler, /message\.success|message\.info/, 'no fake "stopped" toast: main decides')
  // And the bridge still clears per session on the terminal event.
  assert.match(bridge, /dispatch\(\{ type: 'agent\/setRunning', running: isBusy, sessionId: sid \}\)/, 'syncSessionBusy must still be the one writer of the running flag')
})

// ── C. delete: reachable, still refusing while running ────────────────────
check('C1 delete still refuses a running session with the localized nav.err.running', () => {
  assert.match(
    deleteHandler,
    /if \(target\?\.running\) \{\s*message\.error\(t\(locale, 'nav\.err\.running'\)\)\s*return/,
    'the local running refusal in handleDeleteSession was removed — delete must still refuse while running',
  )
  assert.match(
    deleteHandler,
    /code === 'E_SESSION_RUNNING' \? 'nav\.err\.running' : 'automation\.deleteFail'/,
    'the main-side E_SESSION_RUNNING refusal must still map to nav.err.running',
  )
})

// ── D/E. render the shipped cluster through the real antd components ──────
const tempDir = mkdtempSync(join(tmpdir(), 'fatiao-sidebar-running-'))

/**
 * Build a loadable module that renders the SHIPPED cluster JSX and exports the
 * SHIPPED stop handler verbatim — so a one-line edit to either (dropping
 * `stopPropagation`, dropping the row id, calling something other than
 * `agentCancel`) fails here instead of only in review.
 */
function buildClusterModule(blockSrc, fileName) {
  const source = `
import React from 'react'
import { Button, Popconfirm, Spin } from 'antd'
import { BorderOutlined, DeleteOutlined } from '@ant-design/icons'

${stopHandler}

export function RowControls(props) {
  const { isRunning, s, locale, t, deleteConfirmId, setDeleteConfirmId, nextDeleteConfirmId, handleDeleteSession, preventSidebarFocus } = props
  return (
    <>
${blockSrc}
    </>
  )
}

export function makeStopHandler(preventSidebarFocus) {
  void preventSidebarFocus
  return handleStopSession
}
`
  const js = transformSync(source, { loader: 'tsx', format: 'esm', target: 'es2022', jsx: 'automatic' }).code
  const file = join(tempDir, fileName)
  writeFileSync(file, js, 'utf8')
  return file
}

/**
 * Cut the shipped stop block out of the cluster: the whole
 * `{isRunning ? (<Button className="ft-session-stop" …/>) : null}` expression.
 * Delimited by the enclosing ternary keywords rather than by `/>`, because the
 * element itself contains `=>` in its handlers.
 */
function dropStopControl(src) {
  const at = src.indexOf('className="ft-session-stop"')
  assert.ok(at >= 0, 'the shipped cluster has no ft-session-stop to mutate')
  const open = src.lastIndexOf('{isRunning ? (', at)
  assert.ok(open >= 0 && open < at, 'cannot delimit the stop block opening')
  const close = src.indexOf(') : null}', at)
  assert.ok(close > at, 'cannot delimit the stop block closing')
  return src.slice(0, open) + src.slice(close + ') : null}'.length)
}

function installDom() {
  // The cluster renders real antd components; they need a DOM at module scope.
  return (async () => {
    const { parseHTML } = await import('linkedom')
    const { window, document } = parseHTML('<!DOCTYPE html><html><body><div id="root"></div></body></html>')
    window.location = { protocol: 'file:', href: 'file:///index.html', origin: 'null' }
    const g = globalThis
    g.window = window
    g.document = document
    g.location = window.location
    g.HTMLElement = window.HTMLElement
    g.Element = window.Element
    g.Node = window.Node
    g.Event = window.Event
    g.MouseEvent = window.MouseEvent ?? window.Event
    g.CustomEvent = window.CustomEvent
    g.MutationObserver = window.MutationObserver
    g.ShadowRoot = class ShadowRoot {}
    g.DocumentFragment = window.DocumentFragment
    g.SVGElement = window.SVGElement
    g.getComputedStyle = window.getComputedStyle?.bind(window) ?? (() => ({ getPropertyValue: () => '' }))
    g.requestAnimationFrame = (cb) => setTimeout(() => cb(Date.now()), 0)
    g.cancelAnimationFrame = (id) => clearTimeout(id)
    g.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} })
    g.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} }
    g.IntersectionObserver = class { observe() {} unobserve() {} disconnect() {} }
    Object.defineProperty(g, 'navigator', { value: window.navigator, configurable: true })
    return { window, document }
  })()
}

const ROW = { id: 'sess-running-1', title: 'a runaway session' }
const t = (locale, key) =>
  ({
    'chat.running': locale === 'zh' ? '运行中' : 'Running',
    'chat.stop': locale === 'zh' ? '停止' : 'Stop',
    'common.delete': locale === 'zh' ? '删除' : 'Delete',
    'common.deleteConfirm': locale === 'zh' ? '删除后不可恢复' : 'Cannot be recovered after deletion',
    'common.cancel': locale === 'zh' ? '取消' : 'Cancel',
  })[key] ?? key
const noop = () => {}
const baseProps = {
  s: ROW,
  t,
  setDeleteConfirmId: noop,
  nextDeleteConfirmId: () => null,
  handleDeleteSession: noop,
  preventSidebarFocus: noop,
}

try {
  symlinkSync(join(repoRoot, 'node_modules'), join(tempDir, 'node_modules'), 'dir')
} catch {
  // already linked
}
const { window, document } = await installDom()
const React = (await import('react')).default
const { renderToStaticMarkup } = await import('react-dom/server')

async function renderMarkup(file, props) {
  const mod = await import(pathToFileURL(file).href + `?v=${Date.now()}${Math.random()}`)
  return renderToStaticMarkup(React.createElement(mod.RowControls, props))
}

// Compile + render the shipped cluster. Prepared ONCE, defensively: a source whose
// cluster no longer compiles (a broken edit, a half-deleted ternary) must surface as
// FAILED CHECKS, not as an uncaught throw that hides every assertion after it.
let shippedModule = null
let runningHtml = ''
let idleHtml = ''
let zhHtml = ''
let renderPrepError = null
try {
  shippedModule = buildClusterModule(cluster, 'Shipped.mjs')
  runningHtml = await renderMarkup(shippedModule, { ...baseProps, isRunning: true, deleteConfirmId: null, handleStopSession: noop, locale: 'en' })
  idleHtml = await renderMarkup(shippedModule, { ...baseProps, isRunning: false, deleteConfirmId: null, handleStopSession: noop, locale: 'en' })
  zhHtml = await renderMarkup(shippedModule, { ...baseProps, isRunning: true, deleteConfirmId: null, handleStopSession: noop, locale: 'zh' })
} catch (error) {
  renderPrepError = error
  console.error(`NOTE - the shipped cluster did not compile/render: ${String(error?.message ?? error).split('\n')[0]}`)
}
// The mutant is prepared SEPARATELY: only D5 needs it, and a source that has no
// stop control to cut must still let D1-D4 render the shipped cluster and report
// the real defect (one button) instead of a mutation-housekeeping error.
let mutantModule = null
let mutantError = null
try {
  // A mutant with the stop control cut out: the render checks must lose it.
  mutantModule = buildClusterModule(dropStopControl(cluster), 'Mutant.mjs')
} catch (error) {
  mutantError = error
}

function requireRender() {
  if (renderPrepError) throw new Error(`running-row cluster did not render: ${String(renderPrepError?.message ?? renderPrepError).split('\n')[0]}`)
}

await checkAsync('D1 running row renders TWO controls: stop + delete (the h07 "no <button> child" regression)', async () => {
  requireRender()
  const buttons = [...runningHtml.matchAll(/<button[^>]*>/g)]
  assert.equal(buttons.length, 2, `expected stop+delete, found ${buttons.length} button(s) in: ${runningHtml.slice(0, 400)}`)
  assert.match(runningHtml, /ant-btn-icon/, 'both controls must be icon buttons')
})

await checkAsync('D2 running row still shows the spinner alongside both controls', async () => {
  requireRender()
  assert.match(runningHtml, /ft-session-spinner/, 'spinner disappeared — it is the only live signal on the row')
  assert.match(runningHtml, /ant-spin/, 'the antd Spin must still be mounted on a running row')
  assert.match(runningHtml, /role="status"/, 'the spinner must keep its status role')
})

await checkAsync('D3 the stop control is reachable and labelled (aria-label + title, localized)', async () => {
  requireRender()
  assert.match(runningHtml, /class="[^"]*ft-session-stop/, 'no ft-session-stop element rendered while running')
  assert.match(runningHtml, /aria-label="Stop"/, 'en: stop control must expose aria-label "Stop"')
  assert.match(runningHtml, /title="Stop"/, 'en: stop control must expose title "Stop"')
  assert.match(zhHtml, /aria-label="停止"/, 'zh: stop control must expose the localized aria-label 停止')
  assert.match(zhHtml, /运行中/, 'zh: the spinner keeps its 运行中 label')
  assert.ok(!runningHtml.includes('chat.stop'), 'the raw i18n key must never reach the DOM')
  assert.ok(!zhHtml.includes('chat.stop'), 'the raw i18n key must never reach the DOM (zh)')
})

await checkAsync('D4 idle row keeps exactly ONE control (delete) and no stop', async () => {
  requireRender()
  const buttons = [...idleHtml.matchAll(/<button[^>]*>/g)]
  assert.equal(buttons.length, 1, `idle row must render only the delete button, found ${buttons.length}`)
  assert.doesNotMatch(idleHtml, /ft-session-stop/, 'a non-running row must not offer Stop')
  assert.doesNotMatch(idleHtml, /ft-session-spinner/, 'a non-running row must not show a spinner')
  assert.match(idleHtml, /ft-session-delete/, 'a non-running row must still render its delete control')
})

await checkAsync('D5 mutation guard: deleting the stop control from the shipped JSX turns D1 red', async () => {
  requireRender()
  if (mutantError) throw new Error(`the stop control could not be mutated away (there is nothing to mutate — so no render check pins it): ${String(mutantError?.message ?? mutantError).split('\n')[0]}`)
  const mutantHtml = await renderMarkup(mutantModule, { ...baseProps, isRunning: true, deleteConfirmId: null, handleStopSession: noop, locale: 'en' })
  const buttons = [...mutantHtml.matchAll(/<button[^>]*>/g)]
  assert.equal(buttons.length, 1, 'the mutant must render one button (the check is not rigged)')
  assert.doesNotMatch(mutantHtml, /ft-session-stop/, 'the mutant must lose the stop control — otherwise D1/D3 do not pin it')
})

// ── E. behaviour: clicking the rendered stop actually issues the stop ──────
await checkAsync('E1 clicking the row stop calls agentCancel(row.id) once and does not select the row', async () => {
  requireRender()
  const calls = []
  let rowClicks = 0
  globalThis.window.api = {
    agentCancel: (params) => {
      calls.push(params)
      return Promise.resolve({ ok: true })
    },
  }
  const { createRoot } = await import('react-dom/client')
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  const mod = await import(pathToFileURL(shippedModule).href + `?v=beh`)
  // The SHIPPED handler, compiled from source — clicking runs the real body.
  const handleStopSession = mod.makeStopHandler(noop)
  const Row = (props) =>
    React.createElement(
      'div',
      { className: 'ft-session-item running', onClick: () => { rowClicks += 1 } },
      React.createElement(props.RowControls, {
        ...baseProps,
        isRunning: true,
        deleteConfirmId: null,
        locale: 'en',
        handleStopSession,
      }),
    )
  root.render(React.createElement(Row, { RowControls: mod.RowControls }))
  await new Promise((r) => setTimeout(r, 150))

  const stopEl =
    container.querySelector('.ft-session-stop') ??
    container.querySelector('button[aria-label="Stop"]')
  assert.ok(stopEl, `no stop control mounted (container: ${container.innerHTML.slice(0, 400)})`)
  stopEl.dispatchEvent(new window.Event('click', { bubbles: true }))
  await new Promise((r) => setTimeout(r, 60))

  assert.equal(calls.length, 1, `stop must issue exactly one agentCancel, saw ${calls.length}`)
  assert.deepEqual(calls[0], { sessionId: ROW.id }, `agentCancel must carry the ROW id, saw ${JSON.stringify(calls[0])}`)
  assert.equal(rowClicks, 0, 'the stop click bubbled into the row onClick (session would switch while stopping)')

  // The delete control must still be present next to it, not replaced by it.
  assert.ok(container.querySelector('.ft-session-delete'), 'delete control must stay mounted while running')
  assert.ok(container.querySelector('.ft-session-spinner'), 'spinner must stay mounted while running')

  // A rejecting cancel must be swallowed, never an unhandled rejection.
  let rejections = 0
  const onRejection = () => { rejections += 1 }
  process.on('unhandledRejection', onRejection)
  globalThis.window.api.agentCancel = () => Promise.reject(new Error('ipc down'))
  stopEl.dispatchEvent(new window.Event('click', { bubbles: true }))
  await new Promise((r) => setTimeout(r, 120))
  process.off('unhandledRejection', onRejection)
  assert.equal(rejections, 0, 'a failed agentCancel produced an unhandled rejection')

  root.unmount()
  container.remove()
})

// ── E2: the running row must not change height (sidebar jump) ──────────────────
// Measured on a real run before this leg existed: idle row 57px, running row 75px. The cause
// was the TEXT column, not button height: adding the stop control gave the row four trailing
// children, the flex:1 text div lost width, and the title + timestamp each wrapped to two
// lines (95px wide, 20px + 35px = 57px of text inside a 59px content box). The geometry is
// therefore asserted at source level on the two rules that actually keep it stable, plus the
// one that keeps the stop control compact and visible.
{
  const cssSrc = readFileSync(join(here, '../src/renderer/src/App.css'), 'utf8')
  const legs = [
    [
      'the text column can shrink (min-width: 0) instead of squeezing the title into wrapping',
      /\.ft-session-item > div\[style\]\s*\{[^}]*min-width:\s*0/,
    ],
    [
      'title and timestamp are single-line (nowrap + ellipsis), so row height ignores control count',
      /\.ft-session-item \.ft-session-title,\s*\.ft-session-item \.ft-session-meta\s*\{[^}]*white-space:\s*nowrap/,
    ],
    [
      'the stop control is compact and visible without hovering',
      /\.ft-session-item \.ft-session-stop\s*\{[^}]*(flex-shrink:\s*0)[^}]*(height:\s*\d+px)/,
    ],
  ]
  for (const [label, re] of legs) {
    if (re.test(cssSrc)) {
      passed++
      console.log(`  ok  E2 ${label}`)
    } else {
      failed++
      console.log(`  FAIL E2 missing: ${label} — the running row would outgrow the idle row (measured 75px vs 57px)`)
    }
  }
  if (/\.ft-session-item \.ft-session-stop\s*\{[^}]*(opacity:\s*0(?!\.)|pointer-events:\s*none)/.test(cssSrc)) {
    failed++
    console.log('  FAIL E2 .ft-session-stop is hidden until hover; a running row must expose stop directly')
  } else {
    passed++
    console.log('  ok  E2 stop stays visible while running (discoverable without hover)')
  }
}

console.log(
  `sidebarRunningRow.selfcheck: ${passed} passed, ${failed} failed, ${passed + failed} checks`,
)
if (failed > 0) process.exitCode = 1
rmSync(tempDir, { recursive: true, force: true })
