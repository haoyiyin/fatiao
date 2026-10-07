/**
 * Run: node --import tsx apps/desktop/src/main/workspace/presenterPopup.selfcheck.mjs
 *
 * C5 matcher + ipc wiring guards. Mutation: `if (false && PRESENTER_PATH.test(path))`
 * in presenterPopup.ts must RED the named presenter-allow case.
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isWorkspacePresenterUrl, workspaceWindowOpenAction } from './presenterPopup.ts'

const here = dirname(fileURLToPath(import.meta.url))

function ok(cond, label) {
  assert.ok(cond, label)
  console.log('PASS:', label)
}

ok(
  isWorkspacePresenterUrl('http://localhost:5173/s/coffee/presenter'),
  'c5: presenter path on localhost is allow-shaped',
)
ok(
  isWorkspacePresenterUrl('http://[::1]:5175/s/coffee/presenter'),
  'c5: presenter path on [::1] is allow-shaped',
)
ok(
  isWorkspacePresenterUrl('http://127.0.0.1:5173/s/abc-1/presenter/'),
  'c5: trailing slash still presenter',
)
ok(
  isWorkspacePresenterUrl('http://localhost:5173/s/coffee/presenter?notes=1'),
  'c5: query string still presenter',
)
ok(
  isWorkspacePresenterUrl('/s/coffee/presenter'),
  'c5: relative presenter path matches',
)
ok(
  workspaceWindowOpenAction('http://localhost:5173/s/coffee/presenter') === 'allow',
  'c5: presenter URL action is allow',
)

ok(
  !isWorkspacePresenterUrl('http://localhost:5173/s/coffee'),
  'c5: deck route is not presenter',
)
ok(
  !isWorkspacePresenterUrl('https://www.bing.com/search?q=presenter'),
  'c5: Bing search is not presenter',
)
ok(
  !isWorkspacePresenterUrl('http://localhost:5173/presenter'),
  'c5: /presenter without /s/<id> is not presenter',
)
ok(
  workspaceWindowOpenAction('https://www.bing.com/?mkt=en-US') === 'deny',
  'c5: Bing home action is deny',
)
ok(
  workspaceWindowOpenAction('http://localhost:5173/s/coffee') === 'deny',
  'c5: deck route action is deny',
)

const ipcSrc = readFileSync(join(here, 'ipc.ts'), 'utf8')
ok(
  ipcSrc.includes("from './presenterPopup'"),
  'c5: ipc.ts imports the presenter matcher',
)
ok(
  /setWindowOpenHandler\s*\(/.test(ipcSrc),
  'c5: ipc.ts replaces setWindowOpenHandler on the workspace tab',
)
ok(
  ipcSrc.includes("action: 'allow'") && ipcSrc.includes('isWorkspacePresenterUrl'),
  'c5: allow is gated on isWorkspacePresenterUrl',
)
ok(
  ipcSrc.includes("action: 'deny'") && ipcSrc.includes('navigateTab'),
  'c5: deny path still same-tab navigates',
)
ok(
  /installWorkspacePresenterHandler\s*\(\s*tabId/.test(ipcSrc),
  'c5: handler installed after the workspace tab exists',
)

ok(
  /sendState\(\s*failed\s*\)/.test(ipcSrc) && /if\s*\(\s*!ensured\.ok\s*\)/.test(ipcSrc),
  'c6: start failure still sendState(failed)',
)
ok(
  ipcSrc.includes("status: 'crashed'") && ipcSrc.includes('dev server reported no URL'),
  'c6: no-URL path sendState crashed (leaves starting)',
)

const poolSrc = readFileSync(join(here, '../browser/browserTabPool.ts'), 'utf8')
ok(
  poolSrc.includes("return { action: 'deny' as const }"),
  'c5: Bing/embedded-browser default still deny+same-tab',
)
ok(
  !poolSrc.includes('isWorkspacePresenterUrl'),
  'c5: browserTabPool does not import the workspace presenter matcher',
)

console.log('\npresenterPopup.selfcheck: all passed')
