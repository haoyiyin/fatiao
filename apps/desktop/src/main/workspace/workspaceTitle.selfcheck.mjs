#!/usr/bin/env node
/**
 * workspaceTitle.selfcheck.mjs — R1 debrand gate for the workspace tab title.
 *
 * Run: node apps/desktop/src/main/workspace/workspaceTitle.selfcheck.mjs
 *
 * The fix lives in `workspace/ipc.ts` (electron-bound, not importable here), so
 * this gate is two-pronged:
 *   A) the PURE script builder: valid JS, sets document.title, escapes quotes,
 *      and carries no third-party brand;
 *   B) a SOURCE guard on `ipc.ts`: the title pin is wired (listener + call) and
 *      `closeWorkspace` releases the per-tab bookkeeping.
 *
 * Negative control: `FATIAO_TITLE_NEGCTL=1` makes the brand expectation
 * deliberately wrong; the real assert fires and the process exits 1.
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const { WORKSPACE_DOCUMENT_TITLE, buildWorkspaceTitleScript } = await import('./workspaceTitle.ts')

const NEG = process.env.FATIAO_TITLE_NEGCTL || ''

let failed = 0
function check(label, cond) {
  if (cond) console.log('PASS:', label)
  else {
    failed++
    console.error('FAIL:', label)
  }
}

// ── A) the pure script builder ──────────────────────────────────────────────
{
  const script = buildWorkspaceTitleScript()
  check('default title is the product name (non-empty)', WORKSPACE_DOCUMENT_TITLE.length > 0)
  check('script sets document.title', script.includes('document.title ='))
  // eslint-disable-next-line no-new-func
  const run = new Function('document', script)
  const stub = { title: 'open-slide' }
  run(stub)
  check('script pins document.title to the product name', stub.title === WORKSPACE_DOCUMENT_TITLE)
  check('title carries no open-slide brand', !/open-slide/i.test(WORKSPACE_DOCUMENT_TITLE))

  const brandExpectation = NEG === '1' ? true : false
  check(`title brand-free (${!brandExpectation})`, /open-slide/i.test(WORKSPACE_DOCUMENT_TITLE) === brandExpectation)

  // Escaping: a quote / backslash / newline must round-trip through JSON.stringify.
  const tricky = 'he said "hi" \\ done\nline2'
  const stub2 = { title: '' }
  // eslint-disable-next-line no-new-func
  new Function('document', buildWorkspaceTitleScript(tricky))(stub2)
  check('script escapes quotes / backslashes / newlines', stub2.title === tricky)
}

// ── B) source guard: ipc.ts wires the pin and releases it ───────────────────
{
  const ipc = readFileSync(join(here, 'ipc.ts'), 'utf8')
  check('ipc.ts imports the title module', ipc.includes("from './workspaceTitle'"))
  check('ipc.ts defines pinWorkspaceTabTitle', ipc.includes('function pinWorkspaceTabTitle('))
  check('ipc.ts rewrites document.title via executeJavaScript', ipc.includes('executeJavaScript(buildWorkspaceTitleScript('))
  check('ipc.ts re-pins on did-finish-load', ipc.includes("wc.on('did-finish-load'"))
  check('ipc.ts re-pins on in-page route change', ipc.includes("wc.on('did-navigate-in-page'"))
  // #192: the registry key is the root alone, so the pin call no longer passes a sessionId.
  check(
    'ipc.ts calls pinWorkspaceTabTitle after binding the tab',
    /if \(tabId !== existingTabId\) tabByKey\.set\(key, tabId\)\s*\n\s*pinWorkspaceTabTitle\(tabId, root\)/.test(ipc),
  )
  check('ipc.ts releases the pinned-tab bookkeeping on close', /titlePinnedTabs\.delete\(tabId\)/.test(ipc))
  assert.ok(ipc.length > 0)
}

console.log(`\nworkspaceTitle.selfcheck: ${failed === 0 ? 'ALL PASSED' : failed + ' FAILED'}`)
if (failed) process.exit(1)
