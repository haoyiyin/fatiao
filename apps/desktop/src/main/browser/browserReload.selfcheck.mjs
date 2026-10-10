// QA9 Lane 1 (R1) selfcheck: browser.reload must not brick the page.
// Plain-node, source-level assertions. NO electron import — reads the .ts files
// as text and pins the healed path + the fail-loud guard.
// Run from apps/desktop: node src/main/browser/browserReload.selfcheck.mjs

import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const poolSrc = readFileSync(fileURLToPath(new URL('./browserTabPool.ts', import.meta.url)), 'utf8')
const hostSrc = readFileSync(fileURLToPath(new URL('./browserViewHost.ts', import.meta.url)), 'utf8')
const toolsSrc = readFileSync(
  fileURLToPath(new URL('../tools/browserTools.ts', import.meta.url)),
  'utf8',
)
const ipcSrc = readFileSync(fileURLToPath(new URL('./ipc.ts', import.meta.url)), 'utf8')

let failures = 0
function check(label, cond) {
  if (cond) {
    console.log(`PASS  ${label}`)
  } else {
    failures++
    console.log(`FAIL  ${label}`)
  }
}

// ── Heal: reload re-asserts attach + visibility after the page lands ──
check('pool records last non-zero bounds per tab', poolSrc.includes('lastBounds'))
check(
  'pool stores lastBounds on show',
  /entry\.lastBounds\s*=\s*\{\s*\.\.\.rect\s*\}/.test(poolSrc),
)
check('pool exports reassertTabVisibility', /export function reassertTabVisibility\(/.test(poolSrc))
check(
  'reassert re-adds child view + restores bounds',
  /addChildView\(entry\.view\)[\s\S]*?entry\.view\.setBounds\(entry\.lastBounds\)/.test(poolSrc),
)
check(
  'reloadTab wires one-shot did-finish-load re-assert',
  /export function reloadTab[\s\S]*?once\('did-finish-load'[\s\S]*?reassertTabVisibility\(tabId\)/.test(poolSrc),
)
check('reloadTab keeps same tab (no view recreate)', !/export function reloadTab[\s\S]*?new WebContentsView/.test(poolSrc))
check('viewHost re-exports reassertTabVisibility', hostSrc.includes('reassertTabVisibility'))

// ── Fail loud: click/type refuse when the page is known-hidden ──
check('viewHost exposes pageVisibility probe', /async function pageVisibility\(/.test(hostSrc))
check(
  'visibility probe reads document.visibilityState via same CDP session',
  /function pageVisibility[\s\S]*?cdpEval\(`document\.visibilityState`\)/.test(hostSrc),
)
check(
  'click path checks visibility before acting',
  /async function click[\s\S]*?ensurePageVisible\(\)[\s\S]*?assertRefUnchanged/.test(toolsSrc),
)
check(
  'type path checks visibility before acting',
  /async function typeText[\s\S]*?ensurePageVisible\(\)[\s\S]*?cdpType/.test(toolsSrc),
)
check(
  'fail-loud uses stable fatiaoCode E_BROWSER_PAGE_NOT_VISIBLE',
  toolsSrc.includes(`fatiaoCode: 'E_BROWSER_PAGE_NOT_VISIBLE'`),
)
check(
  'hidden page returns ok:false (never silent ok:true)',
  /ensurePageVisible[\s\S]*?ok: false[\s\S]*?E_BROWSER_PAGE_NOT_VISIBLE/.test(toolsSrc),
)
check(
  'heal retried once before failing loud',
  /ensurePageVisible[\s\S]*?reassertTabVisibility[\s\S]*?pageVisibility/.test(toolsSrc),
)

// ── Panel refresh button path goes through the healed reload ──
check('ipc browser:reload routes via browserViewHost.reloadTab', ipcSrc.includes('browserViewHost.reloadTab('))

console.log(failures === 0 ? '\nALL PASS' : `\n${failures} FAILED`)
if (failures) process.exit(1)
