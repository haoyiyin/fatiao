#!/usr/bin/env node
/**
 * workspaceMirror.selfcheck.mjs — the renderer-side dev-server address invariant.
 *
 * Run:
 *   node apps/desktop/src/renderer/src/state/workspaceMirror.selfcheck.mjs
 *   FATIAO_WORKSPACEMIRROR_NEGCTL=1 node ...   # must exit 1
 *
 * Real-machine E2E (2026-10-07): the dev server reported port 5174 because 5173 was taken, but the
 * panel bar showed `127.0.0.1:5173` — the mirror kept the REQUESTED port and had no url. The fix is
 * that the reported value wins and a later partial push never wipes it; this file proves the merge
 * behind that, including the `starting`→`ready` port change.
 */
import assert from 'node:assert/strict'

const mod = await import('./workspaceMirror.ts')
const { mergeWorkspaceMirror } = mod

const NEG = process.env.FATIAO_WORKSPACEMIRROR_NEGCTL ?? ''
let failed = 0
let checks = 0
function check(label, cond) {
  checks++
  const ok = NEG === '1' ? !cond : cond
  if (ok) console.log('PASS:', label)
  else {
    failed++
    console.error('FAIL:', label)
  }
}

// ── requested port → reported port ─────────────────────────────────────────
{
  // The dev server wanted 5173, could not bind, and reported 5174.
  const starting = mergeWorkspaceMirror(undefined, { status: 'starting', port: 5173 })
  check('starting push carries the requested port', starting.port === 5173 && starting.status === 'starting')
  check('starting push has no url', starting.url === undefined)

  const ready = mergeWorkspaceMirror(starting, {
    status: 'ready',
    port: 5174,
    url: 'http://localhost:5174/',
  })
  check('REPORTED port (5174) replaces the requested one (5173)', ready.port === 5174)
  check('reported url is mirrored', ready.url === 'http://localhost:5174/')
  check('status advances to ready', ready.status === 'ready')
  check('mirror host:port reflects the report', ready.url.replace(/^https?:\/\//, '').replace(/\/$/, '') === 'localhost:5174')
}

// ── a later partial push must not drop url / port ───────────────────────────
{
  const ready = mergeWorkspaceMirror(
    { status: 'starting', port: 5173 },
    { status: 'ready', port: 5174, url: 'http://localhost:5174/' },
  )
  const touched = mergeWorkspaceMirror(ready, { status: 'ready' })
  check('undefined fields leave port untouched', touched.port === 5174)
  check('undefined fields leave url untouched', touched.url === 'http://localhost:5174/')
  const restarted = mergeWorkspaceMirror(touched, { status: 'starting' })
  check('a restart push keeps the last known port', restarted.port === 5174)
}

// ── default + tabId ─────────────────────────────────────────────────────────
{
  const bare = mergeWorkspaceMirror(undefined, {})
  check('no prior and no patch defaults to starting', bare.status === 'starting')
  const withTab = mergeWorkspaceMirror(undefined, { status: 'ready', tabId: 'tab-1' })
  check('tabId is carried', withTab.tabId === 'tab-1')
  const noTab = mergeWorkspaceMirror(withTab, { status: 'ready' })
  check('absent tabId does not clear the prior one', noTab.tabId === 'tab-1')
}

// ── negative control: the merge must not be a no-op passthrough ─────────────
{
  const merged = mergeWorkspaceMirror({ status: 'starting', port: 5173 }, { status: 'ready', port: 5174 })
  check('negative: merge is not the prior object unchanged', merged.port !== 5173)
  check('negative: reported port is not swallowed', merged.port === 5174)
}

console.log(`\nworkspaceMirror.selfcheck: ${checks - failed}/${checks} passed`)
if (failed > 0) {
  console.error(`workspaceMirror.selfcheck: ${failed} FAILED`)
  process.exit(1)
}
console.log('workspaceMirror.selfcheck: ALL PASSED')
