/**
 * search/searchPanelWiring.selfcheck.mjs — static wiring gate for issue #233 §3/§4.
 *
 * Why: the search feature spans five renderer files plus preload. A unit test of
 * the model cannot prove the icon, the live query, the jump hand-off and the
 * Library body-search are actually connected. This reads the source and asserts
 * the exact connections, plus one real runtime check of the i18n key set.
 *
 * Negative controls (each line named so a mutation is obvious):
 *   · drop the `SearchPanel` render from LeftSidebar — "sidebar renders panel" reds
 *   · drop `requestMessageJump(sessionId, messageId)` — "message click sets jump" reds
 *   · make LibraryPage call `filterRows(rows, filter, query)` again — "body ids passed" reds
 *   · remove `data-message-id` from MessageBubble — "bubble exposes message id" reds
 *   · delete a `search.*` key from i18n.ts — the key-set assertion reds
 *
 * run: node --import tsx apps/desktop/src/renderer/src/search/searchPanelWiring.selfcheck.mjs
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { MESSAGE_KEYS } from '../i18n/i18n.ts'

const read = (rel) => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8')

const left = read('../layout/LeftSidebar.tsx')
const shell = read('../layout/AppShell.tsx')
const panel = read('./SearchPanel.tsx')
const lib = read('../library/LibraryPage.tsx')
const rows = read('../library/libraryRows.ts')
const list = read('../chat/MessageList.tsx')
const bubble = read('../chat/MessageBubble.tsx')
const css = read('../App.css')
const preload = read('../../../preload/index.ts')

let pass = 0
let fail = 0
function check(name, fn) {
  try {
    fn()
    pass += 1
  } catch (err) {
    fail += 1
    console.error('FAIL', name, '—', err && err.message)
  }
}
const has = (text, needle) => text.includes(needle)

// ── i18n keys (real runtime) ─────────────────────────────────────────────────
const SEARCH_KEYS = [
  'search.open',
  'search.placeholder',
  'search.close',
  'search.loading',
  'search.empty',
  'search.error',
  'search.truncated',
  'search.more',
  'search.group.sessions',
  'search.group.messages',
  'search.group.artifacts',
]
for (const k of SEARCH_KEYS) {
  check('i18n declares ' + k, () => assert.ok(MESSAGE_KEYS.has(k), 'missing ' + k))
}

// ── LeftSidebar: always-visible first-row input + panel + filtered rows + jump ─
check('sidebar imports SearchPanel', () => assert.ok(has(left, "from '../search/SearchPanel'")))
check('sidebar renders search as first session-area control', () => {
  const panel = left.indexOf('<SearchPanel')
  const sessionHeader = left.indexOf("t(locale, 'nav.sessions')")
  assert.ok(panel >= 0 && sessionHeader >= 0 && panel < sessionHeader, 'search must precede session header')
})
// issue #235: search sits INSIDE the nav cluster, on the row directly above Fatiao
// (main chat) — not above the separate 会话 list header.
check('sidebar puts search directly above the Fatiao main-chat row', () => {
  const navStart = left.indexOf('<div className="ft-sidebar-nav">')
  const navEnd = left.indexOf('<div className="ft-nav-items-scroll">', navStart)
  assert.ok(navStart >= 0 && navEnd > navStart, 'nav cluster anchors missing')
  const nav = left.slice(navStart, navEnd)
  const panel = nav.indexOf('<SearchPanel')
  const mainRow = nav.indexOf("className={`ft-nav-item${mainChatActive ? ' active' : ''}`}")
  assert.ok(panel >= 0, 'search must be inside the nav cluster')
  assert.ok(mainRow > panel, 'search must precede the main-chat row')
  // The main row's opening <div> is the slice boundary; the SearchPanel's own
  // nested results container is not a sibling row in this nav sequence.
  const between = nav.slice(panel, mainRow)
  assert.ok(!/\n\s*<div className=\{`ft-nav-item/.test(between), 'no nav row may sit between search and main chat')
  assert.equal(nav.split('<SearchPanel').length - 1, 1, 'exactly one panel inside the nav')
  // The row right after the field really is the main-chat row: its label follows
  // its own opening tag and no other nav label appears between field and row.
  const mainKey = nav.indexOf("t(locale, 'nav.mainChat')")
  assert.ok(mainKey > mainRow, 'main chat label must belong to that row')
  assert.ok(!/t\(locale, 'nav\.(?!mainChat)/.test(nav.slice(panel, mainKey)), 'no other nav label between field and main chat')
})
check('sidebar has no redundant search button', () => {
  assert.ok(!has(left, 'SearchOutlined'))
  assert.ok(!has(left, 'ft-sidebar-search-btn'))
})
check('sidebar passes required props to the panel', () => {
  for (const n of ['query={searchQuery}', 'onQueryChange={setSearchQuery}', 'onSelectSession=', 'onSelectMessage=', 'onSelectArtifact=', 'onClose={closeSearch}']) {
    assert.ok(has(left, n), 'missing ' + n)
  }
})
check('sidebar filters visible sessions using the title matcher', () =>
  assert.ok(has(left, 'sessionTitleMatches(s.title, searchQuery)')))
check('sidebar message click sets a jump', () =>
  assert.ok(has(left, 'requestMessageJump(sessionId, messageId)')))
check('sidebar uses the filtered list for rendering', () =>
  assert.ok(has(left, 'filteredSessions.map')))

// ── AppShell: library seeding ────────────────────────────────────────────────
check('shell seeds the library query on artifact hit', () => {
  assert.ok(has(shell, 'onOpenSearchArtifact'))
  assert.ok(has(shell, 'setLibrarySeed(q)'))
})
check('shell passes seedQuery to LibraryPage', () =>
  assert.ok(has(shell, 'seedQuery={librarySeed}')))

// ── SearchPanel: live query + a11y ──────────────────────────────────────────
check('panel queries the host index', () => assert.ok(has(panel, 'window.api')))
check('panel queries via searchQuery', () => assert.ok(has(panel, '.searchQuery(')))
check('panel asks for all three kinds', () => {
  assert.ok(has(panel, "['session', 'message', 'artifact']"))
})
// issue #235: the field is always rendered, so autofocus would steal focus on app
// mount and on every sidebar re-render. Focus comes from the user, not the mount.
check('panel input does NOT autofocus', () => {
  // Look at the JSX tag, not the prose: the header comment explains why it is gone.
  const at = panel.indexOf('<Input')
  assert.ok(at >= 0, 'panel input tag not found')
  const tag = panel.slice(at, panel.indexOf('/>', at))
  assert.ok(!has(tag, 'autoFocus'), 'the always-rendered field must not steal focus on mount')
})
// The clear × must be the antd allowClear suffix inside the input, with an
// accessible name; there is no second toggle/close button beside the field.
check('panel clear control is the in-input allowClear suffix', () => {
  assert.ok(has(panel, 'allowClear'))
  assert.ok(/allowClear=\{\{[\s\S]{0,200}?clearIcon:/.test(panel), 'expected a custom clearIcon')
  assert.ok(/clearIcon: <CloseOutlined aria-label=\{t\(locale, 'search\.close'\)\} \/>/.test(panel), 'clear icon needs its accessible name')
})
check('panel renders no external close button', () => {
  assert.ok(!has(panel, 'ft-search-input-row'), 'the button row wrapper is gone')
  const buttons = panel.split('<Button').length - 1
  assert.equal(buttons, 0, 'expected no antd Button in the panel, got ' + buttons)
})
check('panel styling matches the nav row box', () => {
  const css = read('../App.css')
  assert.ok(/\.ft-search-panel \.ant-input-affix-wrapper\s*\{[^}]*width:\s*100%/.test(css), 'search must fill the nav row width')
  assert.ok(/\.ft-search-panel \.ant-input-affix-wrapper\s*\{[^}]*height:\s*34px/.test(css), 'search must match the 34px nav row height')
  assert.ok(has(panel, 'data-row-height={SIDEBAR_ROW_HEIGHT_PX}'))
  assert.ok(has(panel, 'export const SIDEBAR_ROW_HEIGHT_PX = 34'))
})
check('panel debounces the query', () => assert.ok(has(panel, 'SEARCH_DEBOUNCE_MS')))
check('panel uses the pure model helpers', () => {
  for (const n of ['unwrapSearchResult', 'groupHits', 'clampSnippet', 'isSearchableQuery', 'nextResultIndex', 'hitKey']) {
    assert.ok(has(panel, n), 'missing ' + n)
  }
})
check('panel result rows are keyboard-focusable buttons', () => {
  assert.ok(has(panel, 'data-search-result'))
  assert.ok(has(panel, '<button'))
  assert.ok(has(panel, 'onKeyDown'))
})
check('panel exposes group/status semantics', () => {
  // Rows stay real <button>s (role="listitem" would strip button semantics).
  assert.ok(has(panel, 'role="group"'))
  assert.ok(has(panel, 'role="status"') || has(panel, 'role="alert"'))
  assert.ok(!has(panel, 'role="listitem"'))
  assert.ok(has(panel, 'role="listitem"') === false)
  assert.ok(!has(panel, 'role="list"'), 'role=list on a div of buttons misleads AT')
})
check('panel routes a message hit to onSelectMessage', () =>
  assert.ok(has(panel, "hit.kind === 'message'")))
check('panel exposes lazy older-scope loading', () => {
  assert.ok(has(panel, 'expand: true'))
  assert.ok(has(panel, 'onScroll={onResultsScroll}'))
  assert.ok(has(panel, 'Search older content') || has(panel, "search.more"))
})
check('panel reports more scope separately from result truncation', () =>
  assert.ok(has(panel, 'hasMore') && has(panel, 'setHasMore')))

check('panel hardcodes no literal copy', () => {
  assert.ok(!panel.includes('placeholder="Search'))
})

// ── LibraryPage + libraryRows: body search ──────────────────────────────────
check('library page has seedQuery prop', () => assert.ok(has(lib, 'seedQuery')))
check('library page runs a body-only query', () => assert.ok(has(lib, "kinds: ['artifact']")))
check('library page collects body-matched ids', () => assert.ok(has(lib, 'setBodyIds')))
check('library page passes body ids to filterRows', () =>
  assert.ok(has(lib, 'filterRows(rows, filter, query, bodyIds)')))
check('library page shows a body snippet', () => assert.ok(has(lib, 'ft-library-row-snippet')))
check('filterRows accepts and uses bodyIds', () => {
  assert.ok(has(rows, 'bodyIds?: ReadonlySet<string>'))
  assert.ok(has(rows, 'bodyIds.has(r.id)'))
})

// ── MessageList / MessageBubble: jump ──────────────────────────────────────
check('message list subscribes to jump requests', () => {
  assert.ok(has(list, 'subscribeMessageJump'))
  assert.ok(has(list, 'pendingMessageJump'))
  assert.ok(has(list, 'clearMessageJump'))
})
check('message list locates the row by data attribute', () =>
  assert.ok(has(list, 'messageDataSelector')))
check('message list highlights the revealed row', () => {
  assert.ok(has(list, 'ft-message-jump-hit'))
  assert.ok(has(list, 'MESSAGE_JUMP_HIGHLIGHT_MS'))
})
check('message list pages back when the target is older', () =>
  assert.ok(has(list, '__fatiaoLoadOlder')))
check('bubble exposes its message id', () => {
  const n = bubble.split('data-message-id={message.id}').length - 1
  assert.equal(n, 2, 'expected one per bubble root, got ' + n)
})
check('bubble exposes its durable entry id', () => {
  const n = bubble.split('data-entry-id').length - 1
  assert.equal(n, 2, 'expected one per bubble root, got ' + n)
})

// ── CSS + preload ───────────────────────────────────────────────────────────
check('css styles the search panel', () => assert.ok(has(css, '.ft-search-result')))
check('css styles the jump highlight exactly once', () => {
  const n = css.split('@keyframes ft-message-jump-hit').length - 1
  assert.equal(n, 1)
})
check('preload exposes searchQuery', () => assert.ok(has(preload, 'search:query')))
check('preload exposes searchStatus', () => assert.ok(has(preload, 'search:status')))
check('preload exposes lazy search expansion', () => assert.ok(has(preload, 'expand?: boolean')))

// ── main IPC handlers (source shape) ─────────────────────────────────────────
const ipc = read('../../../main/search/ipc.ts')
const mainIndex = read('../../../main/index.ts')
check('ipc registers both channels', () => {
  assert.ok(has(ipc, "ipcMain.handle('search:query'"))
  assert.ok(has(ipc, "ipcMain.handle('search:status'"))
})
check('ipc guards BOTH handlers with the sender check', () => {
  // Guard on only one channel is the classic slip; count CALL sites, not mentions.
  const n = ipc.split('if (!isTrustedSender(').length - 1
  assert.equal(n, 2, 'expected one guard per handler, got ' + n)
})
check('ipc validates params with zod', () => {
  assert.ok(has(ipc, 'z.object('))
  assert.ok(has(ipc, "z.literal('session')") || has(ipc, "'message'"))
  assert.ok(has(ipc, 'limit'))
})
check('main boots the index and CALLS registerSearchIpc', () => {
  assert.ok(has(mainIndex, 'openSearchIndex'))
  // import + call: a dangling import with no call site would still pass `has`.
  const n = mainIndex.split('registerSearchIpc').length - 1
  assert.equal(n, 2, 'expected import + call, got ' + n)
})
check('artifact lifecycle feeds the index', () => {
  // One import line + the hook body's call sites: import-only would be dead code.
  assert.ok(mainIndex.split('indexArtifactDocument').length - 1 >= 2)
  assert.ok(mainIndex.split('removeArtifactFromIndex').length - 1 >= 2)
  assert.ok(has(mainIndex, 'setArtifactIndexHook('))
})

console.log(`${pass} passed, ${fail} failed`)
process.exit(fail === 0 ? 0 : 1)
