#!/usr/bin/env node
/**
 * r3PickerTopupSearch selfcheck — regression gate for the Lane 5 renderer fixes.
 *
 * why: six small UI/state-correctness bugs are easy to reintroduce and hard to see
 *      in a smoke test:
 *      (1) `useChatModelOptions.fetchOptions` serialised its 5 IPC calls with inline
 *          `await` and blocked forced reloads on the remote FatiaoAI catalogue;
 *      (2) `ModelPicker`'s roving `active` index could fall outside a shrunken
 *          `visibleOptions` list while open;
 *      (3) `FatiaoTopupModal` left a 5-minute order lockout after closing/failed
 *          finalize, double-click could start two orders, and initial load failure
 *          had no Retry;
 *      (4) FatiaoAI external-link arrows were hardcoded `→` (RTL mirrors via CSS);
 *      (5) `SearchPanel` kept stale hits after deletes and let IME composition keys
 *          hijack Arrow/Escape;
 *      (6) `LeftSidebar` silently ignored search hits whose session was no longer in
 *          the store instead of reconciling from the host index / giving feedback.
 *
 * run: node --import tsx apps/desktop/src/renderer/src/chat/r3PickerTopupSearch.selfcheck.mjs
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const read = (...parts) => readFileSync(join(HERE, ...parts), 'utf8')

let passed = 0
let failed = 0
function check(name, fn) {
  try {
    fn()
    passed += 1
    console.log(`  PASS ${name}`)
  } catch (err) {
    failed += 1
    console.log(`  FAIL ${name} — ${err instanceof Error ? err.message : String(err)}`)
  }
}

const hookSrc = read('..', 'hooks', 'useChatModelOptions.ts')
const pickerSrc = read('ModelPicker.tsx')
const topupSrc = read('..', 'layout', 'FatiaoTopupModal.tsx')
const providersSrc = read('..', 'layout', 'OAuthProvidersSection.tsx')
const modelsModalSrc = read('..', 'layout', 'OAuthModelsModal.tsx')
const searchSrc = read('..', 'search', 'SearchPanel.tsx')
const sidebarSrc = read('..', 'layout', 'LeftSidebar.tsx')

// ── 1. parallel IPC + non-blocking local catalogue reload ────────────────────
const fetchStart = hookSrc.indexOf('async function fetchOptions')
const fetchEnd = hookSrc.indexOf('let lastLiveRefreshAt', fetchStart)
const fetchBody = fetchStart >= 0 && fetchEnd > fetchStart ? hookSrc.slice(fetchStart, fetchEnd) : ''
check('fetchOptions exists', () => assert.ok(fetchBody.length > 0))
check('Promise.all batch has no inline await (calls dispatch in parallel)', () => {
  const batchAt = fetchBody.indexOf('Promise.all([')
  const batch = batchAt >= 0 ? fetchBody.slice(batchAt, fetchBody.indexOf('])', batchAt)) : ''
  assert.ok(batch.length > 0, 'Promise.all batch missing')
  assert.ok(!/\bawait\b/.test(batch), 'inline await serialises the Promise.all batch')
})
check('each IPC promise is settled via settleResult so one rejection cannot fail the batch', () => {
  assert.ok(hookSrc.includes('function settleResult<T>'))
  assert.ok(fetchBody.includes('settleResult<') && fetchBody.split('settleResult<').length - 1 >= 5)
})
check('fetchOptions reads the fast cached catalogue snapshot (refresh: false)', () => {
  assert.match(fetchBody, /modelAuthFatiaoAiPublicCatalog\?\.\(\{\s*refresh:\s*false\s*\}\)/)
})
check('forced fetchOptions kicks off the live remote refresh in the background', () => {
  assert.match(fetchBody, /if \(force && !liveRefreshDrivenReload\)\s*\{\s*void refreshFatiaoAiLive\(\{\s*force:\s*true\s*\}\)/)
})
check('fetchOptions defers the live remote refresh until after the cached snapshot resolves and notifies', () => {
  const notifyAt = fetchBody.indexOf('notifySnapshotListeners()')
  const cachedCatalogCallAt = fetchBody.search(/modelAuthFatiaoAiPublicCatalog\?\.\(\{\s*refresh:\s*false\s*\}\)/)
  const liveRefreshAt = fetchBody.search(/void refreshFatiaoAiLive\(\{\s*force:\s*true\s*\}\)/)
  assert.ok(notifyAt >= 0, 'notifySnapshotListeners() missing from fetchOptions')
  assert.ok(cachedCatalogCallAt >= 0, 'cached catalogue IPC call missing from fetchOptions')
  assert.ok(liveRefreshAt >= 0, 'live refresh call missing from fetchOptions')
  assert.ok(notifyAt < liveRefreshAt, 'notifySnapshotListeners must run before the live refresh starts')
  assert.ok(cachedCatalogCallAt < liveRefreshAt, 'local refresh:false catalogue call must precede the live refresh')
})

// ── 2. ModelPicker clamps active when visibleOptions shrinks ─────────────────
check('ModelPicker clamps the roving active index on visibleOptions shrink', () => {
  assert.ok(pickerSrc.includes('[open, visibleOptions.length]'), 'clamp effect must key on [open, visibleOptions.length]')
  assert.ok(pickerSrc.includes('if (visibleOptions.length === 0) return NONE'))
  assert.ok(pickerSrc.includes('if (current >= visibleOptions.length) return visibleOptions.length - 1'))
})

// ── 3. FatiaoTopupModal lockout / double-click / retry ───────────────────────
check('handleSelectPack has a synchronous selectInFlightRef guard released in finally', () => {
  assert.ok(topupSrc.includes('selectInFlightRef'))
  assert.ok(topupSrc.includes('if (selectInFlightRef.current) return'))
  assert.match(topupSrc, /selectInFlightRef\.current = true[\s\S]*finally\s*\{[\s\S]*selectInFlightRef\.current = false/)
})
check('handleFinalize keeps awaiting_overlay + error banner while the order is live', () => {
  assert.ok(topupSrc.includes('const failNonTerminal'))
  assert.ok(topupSrc.includes('if (activeOrderIdRef.current) {\n        setPhaseTracked(\'awaiting_overlay\')'))
  assert.match(topupSrc, /errorText && \(phase === 'error' \|\| phase === 'awaiting_overlay'\)/)
})
check('handleClose cancels any live non-terminal order', () => {
  const at = topupSrc.indexOf('const handleClose')
  const body = topupSrc.slice(at, at + 700)
  assert.ok(body.includes('activeOrderIdRef.current'))
  assert.match(body, /currentPhase !== 'succeeded' && currentPhase !== 'cancelled'/)
  assert.ok(body.includes('steamMicrotxnCancel'))
})
check('unmount cleanup cancels a live non-terminal order', () => {
  assert.match(topupSrc, /useEffect\(\(\) => \(\) => \{[\s\S]{0,400}activeOrderIdRef\.current[\s\S]{0,400}steamMicrotxnCancel/)
})
check('initial pack-load failure renders a Retry button with an existing i18n key', () => {
  assert.ok(topupSrc.includes("data-ft-topup-retry=\"1\""))
  assert.ok(topupSrc.includes("t(locale, 'output.workspace.retry')"))
  assert.ok(topupSrc.includes('phase === \'error\' && !catalog'))
})

// ── 4. RTL-mirrorable arrow spans on FatiaoAI links ──────────────────────────
check('FatiaoAI external-link arrows use the ft-dir-arrow span', () => {
  const arrow = '<span className="ft-dir-arrow" aria-hidden="true">→</span>'
  assert.ok(topupSrc.includes(arrow))
  assert.equal(topupSrc.split(arrow).length - 1, 2, 'pricing + billing arrows')
  assert.ok(providersSrc.includes(arrow))
  assert.ok(modelsModalSrc.includes(arrow))
  for (const [name, src] of [
    ['FatiaoTopupModal', topupSrc],
    ['OAuthProvidersSection', providersSrc],
    ['OAuthModelsModal', modelsModalSrc],
  ]) {
    assert.ok(!/\}\s+→/.test(src), `${name} still has a bare hardcoded arrow`)
  }
})

// ── 5. SearchPanel live invalidation + IME guard; LeftSidebar deleted hits ───
check('SearchPanel guards IME composition in onInputKeyDown', () => {
  assert.ok(searchSrc.includes('if (e.nativeEvent.isComposing || e.keyCode === 229) return'))
})
check('SearchPanel subscribes to session and artifact invalidations while querying', () => {
  assert.ok(searchSrc.includes("from '../state/artifactEvents'"))
  assert.ok(searchSrc.includes('subscribeArtifactChanged('))
  assert.ok(searchSrc.includes('window.api?.onSessionsChanged'))
  assert.ok(searchSrc.includes('onSessionsChanged(scheduleRefresh)'))
  assert.ok(searchSrc.includes('[query, refreshTick, searching]'))
  assert.ok(!searchSrc.includes('window.api.onArtifactChanged('), 'panel must use the shared artifactEvents bridge')
})
check('LeftSidebar reconciles missing search-hit sessions instead of a silent return', () => {
  assert.ok(!sidebarSrc.includes('if (!target) return'))
  assert.ok(sidebarSrc.includes('window.api.sessionListIndex()'))
  assert.ok(sidebarSrc.includes('adoptEntryToOpen(entry)'))
  assert.ok(sidebarSrc.includes("message.warning(t(locale, 'search.empty'))"))
  assert.ok(sidebarSrc.includes('void handleSearchSessionSelect(sessionId)'))
})

console.log(`\nr3PickerTopupSearch selfcheck: ${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)
