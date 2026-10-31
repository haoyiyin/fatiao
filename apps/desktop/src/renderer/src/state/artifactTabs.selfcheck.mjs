#!/usr/bin/env node
/**
 * artifactTabs.selfcheck.mjs — issue #192 lane L3 gate: artifact tabs are GLOBAL.
 *
 * Run:
 *   node --import tsx apps/desktop/src/renderer/src/state/artifactTabs.selfcheck.mjs
 *   FATIAO_TABS_NEGCTL=1 node --import tsx ...   # must exit 1
 *
 * What is pinned (the lane's whole contract, driven through the REAL exported helpers and the
 * REAL reducer — no replica):
 *   1. `artifactEditable(format, hasOwnDoc)` is ONE pure rule (full truth table, including the
 *      `format === 'file' ⇒ false` half that keeps the shell's own `case 'file'` router as the
 *      only file routing table).
 *   2. `normalizeArtifactTabs` validates the persisted pair at the read seam: junk entries
 *      dropped, ids deduped (order kept), an active id naming no surviving tab ⇒ null.
 *   3. `openArtifactTab` / `closeArtifactTabId` / `neighborArtifactTabId`: opening never
 *      reorders, re-selecting an unchanged tab returns the SAME array (no re-render).
 *   4. `ui/selectArtifact` records the tab with its OWNER and does not switch sessions; the
 *      deprecated `Session.activeArtifactId` mirror is "the active id, on the owner row, and
 *      nowhere else" — checked as an invariant after every single step below.
 *   5. The strip SURVIVES `session/select`, `session/open` and `session/clearActive` (that is
 *      the feature), and `session/delete` prunes ONLY the deleted session's own tabs — with the
 *      global neighbour taking over when the active tab was one of them.
 *   6. Browser / workspace activation is still per-session: a browser or workspace tab taking
 *      over in session A must NOT deactivate an artifact tab the Library opened from session B,
 *      while the same dispatch in the owning session B must deactivate it.
 *   7. `ui/closeArtifact` without an `artifactId` (AppShell's collapse path) still only clears
 *      the selection, and only when that session owns the active tab.
 *   8. Idempotence: closing an id that is not in the strip is an EXACT state no-op (same
 *      reference), and `artifact/remove` for a foreign/absent row still closes the global tab.
 *   9. Round trip through the REAL persistence layer: `saveSessions` → `loadSessions` →
 *      `createInitialState` keeps the pair, and a pre-#192 payload (neither key) boots an
 *      empty strip rather than crashing.
 *
 * Negative control: `FATIAO_TABS_NEGCTL=1` flips check 5's expectation (the one that says the
 * strip survives a session switch) — the run must go RED and exit 1. That is the check that
 * would break first if somebody moved the tab state back onto `Session`.
 */
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { pathToFileURL, fileURLToPath } from 'node:url'
import { dirname, resolve, join } from 'node:path'
import { readFileSync } from 'node:fs'

const NEG = process.env.FATIAO_TABS_NEGCTL || ''
const here = dirname(fileURLToPath(import.meta.url))

// ── browser stubs (storage.ts touches localStorage / document / window) ────────────────────
class MemStorage {
  constructor() { this.m = new Map() }
  getItem(k) { return this.m.has(k) ? this.m.get(k) : null }
  setItem(k, v) { this.m.set(k, String(v)) }
  removeItem(k) { this.m.delete(k) }
  clear() { this.m.clear() }
}
globalThis.localStorage = new MemStorage()
if (!globalThis.window) globalThis.window = globalThis
if (!globalThis.document) {
  globalThis.document = {
    body: { appendChild() {} },
    createElement() { return { style: {}, remove() {}, textContent: '' } },
    documentElement: { dir: 'ltr', lang: '' },
  }
}

const WORKTREE_SHARED = resolve(here, '../../../../../../packages/shared/src/index.ts')
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === '@fatiao/shared') return nextResolve(pathToFileURL(WORKTREE_SHARED).href, context)
    return nextResolve(specifier, context)
  },
})

const types = await import('./../types/session.ts')
const ctx = await import('./SessionContext.tsx')
const storage = await import('./storage.ts')
const { MAIN_CHAT_ID } = await import('./mainChat.ts')

const {
  artifactEditable,
} = types
const {
  reducer,
  createInitialState,
  artifactTabsOf,
  normalizeArtifactTabs,
  openArtifactTab,
  closeArtifactTabId,
  neighborArtifactTabId,
} = ctx

let failures = 0
function check(name, fn) {
  try {
    fn()
    console.log(`PASS ${name}`)
  } catch (err) {
    failures += 1
    console.error(`FAIL ${name}: ${err && err.message}`)
  }
}

// ── fixtures ───────────────────────────────────────────────────────────────────────────────
const art = (id, sessionId, format = 'document') => ({
  id,
  sessionId,
  createdAt: 1,
  kind: 'tool-result',
  title: id,
  summary: '',
  format,
})

const row = (id, artifacts = [], extra = {}) => ({
  id,
  title: `t-${id}`,
  createdAt: 1,
  updatedAt: 1,
  messages: [],
  artifacts,
  ...extra,
})

/**
 * The mirror the reducer would have written: the active id, on the OWNER row, nowhere else.
 * Fixtures run through it so every check starts from a state the shipped code could produce
 * (`assertMirror` below is then a real invariant, not an artefact of the fixture).
 */
const withMirror = (s) => {
  const active = s.activeArtifactTabId ?? null
  const owner = active ? (s.artifactTabs ?? []).find((t) => t.id === active)?.sessionId ?? null : null
  return { ...s, sessions: s.sessions.map((r) => ({ ...r, activeArtifactId: active && r.id === owner ? active : null })) }
}

/** A store in the shape the reducer actually produces (global pair + per-session rows). */
const store = (extra = {}) =>
  withMirror({
    version: 1,
    activeSessionId: 'A',
    artifactTabs: [],
    activeArtifactTabId: null,
    sessions: [row(MAIN_CHAT_ID), row('A', [art('a1', 'A'), art('a2', 'A')]), row('B', [art('b1', 'B')])],
    ...extra,
  })

const rowOf = (s, id) => s.sessions.find((x) => x.id === id)

/**
 * THE mirror invariant (checked after every mutating step below):
 * `Session.activeArtifactId` is a deprecated compat field that `layout/AppShell.tsx` still
 * reads. It must equal the global active id on the row that OWNS that tab — and be null/absent
 * on every other row. Two rows carrying it, or a row carrying an id the strip does not have,
 * means the mirror diverged from the store.
 */
function assertMirror(name, s, allowMissing = false) {
  const active = s.activeArtifactTabId ?? null
  const carriers = s.sessions.filter((r) => (r.activeArtifactId ?? null) !== null)
  if (active === null) {
    assert.deepEqual(carriers, [], `${name}: nothing is active ⇒ no row may carry the mirror`)
  } else if (carriers.length === 0) {
    assert.ok(allowMissing, `${name}: the active tab must be mirrored on its owner row`)
  } else {
    assert.equal(carriers.length, 1, `${name}: exactly one row carries the mirror (got ${carriers.length})`)
    assert.equal(carriers[0].activeArtifactId, active, `${name}: mirror must equal the global active id`)
    const owner = artifactTabsOf(s).find((t) => t.id === active)?.sessionId
    assert.equal(carriers[0].id, owner, `${name}: the mirror lives on the OWNER row`)
  }
  return s
}

// ── 1. artifactEditable: ONE pure rule, full truth table ───────────────────────────────────
check('1 artifactEditable truth table', () => {
  assert.equal(artifactEditable(undefined, true), false, 'no format ⇒ read-only')
  assert.equal(artifactEditable(null, true), false, 'null format ⇒ read-only')
  // The half that matters for routing: `file` is NEVER editable at the shell level, so the
  // shell's own `case 'file'` router stays the only table that decides .docx / .csv / .html.
  assert.equal(artifactEditable('file', true), false, 'file + own doc ⇒ still false (the router decides)')
  assert.equal(artifactEditable('file', false), false, 'file without a doc ⇒ false')
  // Without a document of its own nothing is editable — the Library passes `artifactDocExists`.
  for (const fmt of ['document', 'word', 'doc', 'spreadsheet', 'sheet', 'html', 'app', 'image', 'pdf', 'office', 'deck']) {
    assert.equal(artifactEditable(fmt, false), false, `${fmt} without a doc ⇒ false`)
    assert.equal(artifactEditable(fmt, true), true, `${fmt} with a doc ⇒ editable`)
  }
  // The chat card bridge passes hasOwnDoc = true (the tool just wrote the doc), so this is the
  // byte-identical shape of the old `fmt !== 'file'` expression it replaced.
  assert.equal(artifactEditable('document', true) !== ('document' !== 'file'), false)
  assert.equal(artifactEditable('file', true) !== ('file' !== 'file'), false)
})

// ── 2. boot validation of the persisted pair ───────────────────────────────────────────────
check('2 normalizeArtifactTabs rejects junk, dedupes by id, keeps order', () => {
  const { tabs, activeArtifactTabId } = normalizeArtifactTabs(
    [
      { id: 'x', sessionId: 'A' },
      null,
      'nope',
      { id: '', sessionId: 'A' },
      { id: 42, sessionId: 'A' },
      { id: 'y' },
      { id: 'x', sessionId: 'B' },
    ],
    'x',
  )
  assert.deepEqual(tabs, [{ id: 'x', sessionId: 'A' }, { id: 'y', sessionId: '' }], 'first entry wins, order kept')
  assert.equal(activeArtifactTabId, 'x')
  const orphan = normalizeArtifactTabs([{ id: 'x', sessionId: 'A' }], 'zzz')
  assert.equal(orphan.activeArtifactTabId, null, 'an active id naming no tab ⇒ null')
  assert.deepEqual(normalizeArtifactTabs(undefined, undefined).tabs, [], 'pre-#192 payload ⇒ empty strip')
  assert.deepEqual(normalizeArtifactTabs('artifact tab', { x: 1 }).tabs, [], 'non-array ⇒ empty, never a throw')
})

// ── 3. pure tab-list helpers ───────────────────────────────────────────────────────────────
check('3 openArtifactTab appends once, never reorders, identity when unchanged', () => {
  const base = [{ id: 'a1', sessionId: 'A' }, { id: 'a2', sessionId: 'A' }]
  assert.equal(openArtifactTab(base, { id: 'a1', sessionId: 'A' }), base, 're-selecting the same tab costs no new array')
  const opened = openArtifactTab(base, { id: 'a3', sessionId: 'B' })
  assert.deepEqual(opened.map((t) => t.id), ['a1', 'a2', 'a3'], 'a new tab is APPENDED, never moved to the front')
  const reOwned = openArtifactTab(base, { id: 'a1', sessionId: 'B' })
  assert.deepEqual(reOwned.map((t) => t.id), ['a1', 'a2'], 'a different owner keeps the position')
  assert.equal(reOwned[0].sessionId, 'B')
  assert.deepEqual(closeArtifactTabId(base, 'a1').map((t) => t.id), ['a2'])
  assert.deepEqual(closeArtifactTabId(base, 'ghost'), base, 'closing an absent id changes nothing')
})

check('3b neighborArtifactTabId follows the strip order', () => {
  const tabs = [{ id: 'a1', sessionId: 'A' }, { id: 'a2', sessionId: 'A' }, { id: 'b1', sessionId: 'B' }]
  assert.equal(neighborArtifactTabId(tabs, 'a1'), 'a2', 'left edge ⇒ next tab')
  assert.equal(neighborArtifactTabId(tabs, 'a2'), 'a1', 'middle ⇒ left neighbour wins (same rule as the strip)')
  assert.equal(neighborArtifactTabId(tabs, 'b1'), 'a2')
  assert.equal(neighborArtifactTabId([], 'a1'), null, 'no tabs ⇒ nothing shows')
})

// ── 4. ui/selectArtifact: global, owner-tagged, does not switch sessions ───────────────────
check('4 ui/selectArtifact opens a GLOBAL tab owned by its session', () => {
  let s = store()
  s = reducer(s, { type: 'ui/selectArtifact', sessionId: 'B', artifactId: 'b1' })
  assert.equal(s.activeSessionId, 'A', 'opening a Library artifact must not move the user to another chat')
  assert.deepEqual(artifactTabsOf(s), [{ id: 'b1', sessionId: 'B' }])
  assert.equal(s.activeArtifactTabId, 'b1')
  assert.equal(rowOf(s, 'B').activeArtifactId, 'b1', 'mirror lands on the owner row')
  assert.equal(rowOf(s, 'A').activeArtifactId ?? null, null, 'no other row is touched')
  assertMirror('selectArtifact(B/b1)', s)

  // Second tab, second owner: the strip holds both, order = open order.
  s = reducer(s, { type: 'ui/selectArtifact', sessionId: 'A', artifactId: 'a1' })
  assert.deepEqual(artifactTabsOf(s).map((t) => t.id), ['b1', 'a1'], 'global strip keeps open order across owners')
  assert.equal(s.activeArtifactTabId, 'a1')
  assertMirror('selectArtifact(A/a1)', s)

  // Re-selecting the first tab keeps the position and only moves activation.
  s = reducer(s, { type: 'ui/selectArtifact', sessionId: 'B', artifactId: 'b1' })
  assert.deepEqual(artifactTabsOf(s).map((t) => t.id), ['b1', 'a1'], 're-select never reorders')
  assert.equal(s.activeArtifactTabId, 'b1')
  assertMirror('re-select b1', s)
})

check('4b selecting an artifact clears this session\'s own browser/workspace selection only', () => {
  const s0 = store({
    artifactTabs: [{ id: 'b1', sessionId: 'B' }],
    activeArtifactTabId: 'b1',
    sessions: [
      row(MAIN_CHAT_ID),
      row('A', [art('a1', 'A')], {
        openedBrowserTabs: [{ id: 'bt1', title: 'x', url: 'https://x' }],
        activeBrowserTabId: 'bt1',
        workspaces: { '/proj': { status: 'ready' } },
        activeWorkspaceRoot: '/proj',
        workspaceTabOrder: [
          { kind: 'browser', id: 'bt1' },
          { kind: 'workspace', id: '/proj' },
          { kind: 'artifact', id: 'a1' },
        ],
      }),
      row('B', [art('b1', 'B')]),
    ],
  })
  const s = reducer(s0, { type: 'ui/selectArtifact', sessionId: 'A', artifactId: 'a1' })
  assert.equal(rowOf(s, 'A').activeBrowserTabId, null, 'the owner session yields its browser tab')
  assert.equal(rowOf(s, 'A').activeWorkspaceRoot, null, '…and its workspace tab')
  assert.deepEqual(
    rowOf(s, 'A').workspaceTabOrder.map((e) => `${e.kind}:${e.id}`),
    ['browser:bt1', 'workspace:/proj', 'artifact:a1'],
    'workspaceTabOrder still orders all three kinds and did not reorder on re-select',
  )
  assert.equal(s.activeArtifactTabId, 'a1')
  assertMirror('select a1', s)
})

check('4c clicking a foreign Library row actually shows: the ON-SCREEN session yields its view', () => {
  // Chat A is on screen with a browser tab showing; the user clicks a Library row whose artifact
  // belongs to session B. The tab is B's, but the panel the user is looking at is A's — A must
  // give up its browser/workspace selection or the click would look dead.
  const base = withMirror({
    version: 1,
    activeSessionId: 'A',
    artifactTabs: [{ id: 'b1', sessionId: 'B' }],
    activeArtifactTabId: 'b1',
    sessions: [
      row(MAIN_CHAT_ID),
      row('A', [art('a1', 'A')], {
        openedBrowserTabs: [{ id: 'bt1', title: 'x', url: 'https://x' }],
        activeBrowserTabId: 'bt1',
        workspaces: { '/p': { status: 'ready' } },
        activeWorkspaceRoot: '/p',
        workspaceTabOrder: [{ kind: 'browser', id: 'bt1' }, { kind: 'workspace', id: '/p' }],
      }),
      row('B', [art('b1', 'B')]),
      // A third, BACKGROUND session keeps its own selection — it is not on screen.
      row('C', [art('c1', 'C')], {
        openedBrowserTabs: [{ id: 'bt9', title: 'z', url: 'https://z' }],
        activeBrowserTabId: 'bt9',
        workspaceTabOrder: [{ kind: 'browser', id: 'bt9' }],
      }),
    ],
  })
  const s = reducer(base, { type: 'ui/selectArtifact', sessionId: 'B', artifactId: 'b1' })
  assert.equal(rowOf(s, 'A').activeBrowserTabId, null, 'the on-screen session drops its browser selection')
  assert.equal(rowOf(s, 'A').activeWorkspaceRoot, null, '…and its workspace selection')
  assert.equal(rowOf(s, 'C').activeBrowserTabId, 'bt9', 'a background session is untouched')
  assert.deepEqual(
    rowOf(s, 'A').workspaceTabOrder.map((e) => `${e.kind}:${e.id}`),
    ['browser:bt1', 'workspace:/p'],
    'A keeps its own tabs (membership unchanged), it only stops SHOWING one',
  )
  assert.deepEqual(artifactTabsOf(s).map((t) => t.id), ['b1'], 'the strip itself is unchanged by a re-select')
  assertMirror('foreign re-select', s)
})

// ── 5. the strip survives session navigation ───────────────────────────────────────────────
check('5 the global strip survives session/select, session/open, session/clearActive', () => {
  let s = store()
  s = reducer(s, { type: 'ui/selectArtifact', sessionId: 'A', artifactId: 'a1' })
  s = reducer(s, { type: 'ui/selectArtifact', sessionId: 'B', artifactId: 'b1' })
  const tabs = artifactTabsOf(s).map((t) => t.id)
  const active = s.activeArtifactTabId

  const expectTabs = NEG === '1' ? [] : tabs // negative control: the strip must NOT shrink on a switch
  const afterSelect = reducer(s, { type: 'session/select', sessionId: 'B' })
  assert.equal(afterSelect.activeSessionId, 'B')
  assert.deepEqual(artifactTabsOf(afterSelect).map((t) => t.id), expectTabs, 'session/select keeps every tab')
  assert.equal(afterSelect.activeArtifactTabId, NEG === '1' ? null : active, '…and keeps which tab shows')
  assertMirror('session/select', afterSelect)

  const afterOpen = reducer(s, {
    type: 'session/open',
    sessionId: 'C',
    title: 'history',
    messages: [],
    artifacts: [art('c1', 'C')],
  })
  assert.deepEqual(artifactTabsOf(afterOpen).map((t) => t.id), tabs, 'opening another session keeps every tab')
  assert.equal(afterOpen.activeArtifactTabId, active, '…and keeps which tab shows')
  assertMirror('session/open', afterOpen)

  const afterClear = reducer(s, { type: 'session/clearActive' })
  assert.equal(afterClear.activeSessionId, null, 'clearActive still clears the selection')
  assert.deepEqual(artifactTabsOf(afterClear).map((t) => t.id), tabs, '…without touching the tab strip')
  assert.equal(afterClear.activeArtifactTabId, active, '…and without dropping which tab shows')
  assertMirror('session/clearActive', afterClear)
})

check('5b session/delete prunes ONLY the owner tabs; the artifacts and other tabs survive', () => {
  let s = store()
  s = reducer(s, { type: 'ui/selectArtifact', sessionId: 'A', artifactId: 'a1' })
  s = reducer(s, { type: 'ui/selectArtifact', sessionId: 'B', artifactId: 'b1' })
  s = reducer(s, { type: 'ui/selectArtifact', sessionId: 'A', artifactId: 'a2' })
  // [a1, b1, a2], active a2 (owned by A).
  const afterA = reducer(s, { type: 'session/delete', sessionId: 'A' })
  assert.deepEqual(artifactTabsOf(afterA).map((t) => t.id), ['b1'], 'only A\'s tabs left the strip')
  assert.equal(afterA.activeArtifactTabId, 'b1', 'the surviving tab of another session takes over')
  assert.equal(rowOf(afterA, 'A'), undefined, 'A is gone…')
  assert.ok(rowOf(afterA, 'B'), '…B is not')
  assertMirror('session/delete A', afterA)

  // Active tab owned by the DELETED session ⇒ global neighbour takes over.
  let s2 = store({
    artifactTabs: [
      { id: 'a1', sessionId: 'A' },
      { id: 'b1', sessionId: 'B' },
    ],
    activeArtifactTabId: 'a1',
  })
  s2 = reducer(s2, { type: 'session/delete', sessionId: 'A' })
  assert.deepEqual(artifactTabsOf(s2).map((t) => t.id), ['b1'])
  assert.equal(s2.activeArtifactTabId, 'b1', 'neighbour of the closed tab becomes active')
  assertMirror('delete owner of active tab', s2)

  // A tab whose owner row is already gone (capped/never loaded) still closes cleanly.
  let s3 = store({ artifactTabs: [{ id: 'z9', sessionId: 'gone' }], activeArtifactTabId: 'z9' })
  s3 = reducer(s3, { type: 'session/delete', sessionId: 'gone' })
  assert.deepEqual(artifactTabsOf(s3), [], 'no owner row ⇒ the tab is still pruned by owner')
  assert.equal(s3.activeArtifactTabId, null)

  // The main chat guard is untouched by this lane.
  const boot = store()
  assert.equal(reducer(boot, { type: 'session/delete', sessionId: MAIN_CHAT_ID }), boot, 'MAIN_CHAT still undeletable')
})

// ── 6. per-session activation isolation ────────────────────────────────────────────────────
check('6 a browser tab taking over in session A does not deactivate B\'s artifact tab', () => {
  const base = store({
    artifactTabs: [{ id: 'b1', sessionId: 'B' }],
    activeArtifactTabId: 'b1',
  })
  const s = reducer(base, {
    type: 'ui/openBrowserTab',
    sessionId: 'A',
    tab: { id: 'bt1', title: 'x', url: 'https://x' },
  })
  assert.equal(s.activeArtifactTabId, 'b1', 'a foreign session\'s artifact tab stays the global active tab')
  assert.equal(rowOf(s, 'A').activeBrowserTabId, 'bt1', '…while A shows its own browser tab')
  assertMirror('openBrowserTab in A', s)

  const same = reducer(base, {
    type: 'ui/openBrowserTab',
    sessionId: 'B',
    tab: { id: 'bt9', title: 'y', url: 'https://y' },
  })
  assert.equal(same.activeArtifactTabId, null, 'in the OWNING session the artifact tab is deactivated')
  assert.equal(rowOf(same, 'B').activeBrowserTabId, 'bt9')
  assert.deepEqual(artifactTabsOf(same).map((t) => t.id), ['b1'], 'the tab itself stays open')
  assertMirror('openBrowserTab in B', same)
})

check('6b a workspace tab behaves the same (dedupe path is owner-scoped)', () => {
  const base = store({
    artifactTabs: [{ id: 'b1', sessionId: 'B' }],
    activeArtifactTabId: 'b1',
  })
  const foreign = reducer(base, { type: 'ui/openWorkspaceTab', sessionId: 'A', root: '/projA', status: 'ready' })
  assert.equal(foreign.activeArtifactTabId, 'b1', 'A\'s workspace tab does not steal B\'s activation')
  assert.equal(rowOf(foreign, 'A').activeWorkspaceRoot, '/projA')
  const owned = reducer(base, { type: 'ui/openWorkspaceTab', sessionId: 'B', root: '/projB', status: 'ready' })
  assert.equal(owned.activeArtifactTabId, null, 'B\'s own workspace tab deactivates B\'s artifact tab')
  assertMirror('openWorkspaceTab', owned)

  // …and closing it hands the view back to the artifact neighbour (the qa7-8 order rule).
  const withArt = reducer(
    store({
      sessions: [
        row(MAIN_CHAT_ID),
        row('A', [art('a1', 'A')], {
          workspaces: { '/proj': { status: 'ready' } },
          activeWorkspaceRoot: '/proj',
          workspaceTabOrder: [
            { kind: 'artifact', id: 'a1' },
            { kind: 'workspace', id: '/proj' },
          ],
        }),
        row('B', [art('b1', 'B')]),
      ],
      artifactTabs: [
        { id: 'a1', sessionId: 'A' },
        { id: 'b1', sessionId: 'B' },
      ],
      activeArtifactTabId: null,
    }),
    { type: 'ui/closeWorkspaceTab', sessionId: 'A', root: '/proj' },
  )
  assert.equal(withArt.activeArtifactTabId, 'a1', 'the artifact neighbour re-activates when the workspace tab closes')
  assertMirror('closeWorkspaceTab', withArt)
})

// ── 7. closeArtifact: with and without an id ───────────────────────────────────────────────
check('7 ui/closeArtifact without an artifactId only clears the selection (collapse), tab stays open', () => {
  const base = store({ artifactTabs: [{ id: 'b1', sessionId: 'B' }], activeArtifactTabId: 'b1' })
  // AppShell's collapse path: "hide the panel". It is an explicit user action, so it must clear
  // the selection even when the tab showing belongs to another chat (a Library-opened tab).
  const other = reducer(base, { type: 'ui/closeArtifact', sessionId: 'A' })
  assert.equal(other.activeArtifactTabId, null, 'collapse clears the global selection from any session')
  assert.deepEqual(artifactTabsOf(other).map((t) => t.id), ['b1'], 'the tab itself stays open')
  assertMirror('closeArtifact (no id) from A', other)
  // Idempotent: nothing active ⇒ exact no-op, never a new state object.
  assert.equal(reducer(other, { type: 'ui/closeArtifact', sessionId: 'A' }), other)
  // The owner session sees the same result.
  const owner = reducer(base, { type: 'ui/closeArtifact', sessionId: 'B' })
  assert.equal(owner.activeArtifactTabId, null, 'the owner session collapses its own view')
  assert.deepEqual(artifactTabsOf(owner).map((t) => t.id), ['b1'], 'the tab itself stays open')
  assertMirror('closeArtifact (no id)', owner)
})

check('7b ui/closeArtifact with an id closes the GLOBAL tab, neighbour takes over', () => {
  let s = store({
    artifactTabs: [
      { id: 'a1', sessionId: 'A' },
      { id: 'b1', sessionId: 'B' },
    ],
    activeArtifactTabId: 'a1',
  })
  s = reducer(s, { type: 'ui/closeArtifact', sessionId: 'A', artifactId: 'a1' })
  assert.deepEqual(artifactTabsOf(s).map((t) => t.id), ['b1'])
  assert.equal(s.activeArtifactTabId, 'b1', 'activation follows into the surviving global tab')
  assertMirror('closeArtifact a1', s)

  // An id that is not in the strip ⇒ EXACT no-op (same reference), never a throw.
  assert.equal(reducer(s, { type: 'ui/closeArtifact', sessionId: 'A', artifactId: 'ghost' }), s)
  // A tab whose owner row is gone is still closable (the Library case after a session delete).
  const orphan = store({ artifactTabs: [{ id: 'z9', sessionId: 'gone' }], activeArtifactTabId: 'z9' })
  const closed = reducer(orphan, { type: 'ui/closeArtifact', sessionId: 'gone', artifactId: 'z9' })
  assert.deepEqual(artifactTabsOf(closed), [])
  assert.equal(closed.activeArtifactTabId, null)
})

// ── 8. artifact/remove (main deleted the doc) reaches the global strip ─────────────────────
check('8 artifact/remove closes the global tab even when the payload session row is gone', () => {
  const s = store({
    artifactTabs: [
      { id: 'a1', sessionId: 'A' },
      { id: 'b1', sessionId: 'B' },
    ],
    activeArtifactTabId: 'a1',
  })
  const next = reducer(s, { type: 'artifact/remove', sessionId: 'nope', artifactId: 'a1', silent: true })
  assert.deepEqual(artifactTabsOf(next).map((t) => t.id), ['b1'], 'the tab of a deleted document cannot survive')
  assert.equal(next.activeArtifactTabId, 'b1')
  assert.equal(rowOf(next, 'A').artifacts.length, 2, 'no matching row ⇒ no card drop')
  assertMirror('artifact/remove (foreign row)', next)
  // Deleting B's artifact closes B's tab too, and A keeps its own.
  const keepA = reducer(s, { type: 'artifact/remove', sessionId: 'B', artifactId: 'b1', silent: true })
  assert.deepEqual(artifactTabsOf(keepA).map((t) => t.id), ['a1'])
  assert.equal(keepA.activeArtifactTabId, 'a1', 'active tab was not the removed one ⇒ untouched')
  assert.equal(rowOf(keepA, 'B').artifacts.length, 0, 'the card is gone from its own row')
  assertMirror('artifact/remove b1', keepA)
})

// ── 9. persistence round trip ──────────────────────────────────────────────────────────────
check('9 the global pair survives save → load → boot', () => {
  const KEY = 'fatiao.sessions.v1'
  globalThis.localStorage.clear()
  let s = store()
  s = reducer(s, { type: 'ui/selectArtifact', sessionId: 'A', artifactId: 'a1' })
  s = reducer(s, { type: 'ui/selectArtifact', sessionId: 'B', artifactId: 'b1' })
  // Rows need a disk identity or storage drops them (unchanged rule, not this lane's).
  s = {
    ...s,
    sessions: s.sessions.map((r) => ({ ...r, sessionDir: `sessions/2026/${r.id}`, folderName: r.id })),
  }
  storage.saveSessions(s)
  const persisted = JSON.parse(globalThis.localStorage.getItem(KEY))
  assert.deepEqual(persisted.artifactTabs, [{ id: 'a1', sessionId: 'A' }, { id: 'b1', sessionId: 'B' }], 'tabs persisted')
  assert.equal(persisted.activeArtifactTabId, 'b1', 'the active tab persisted')
  assert.equal(persisted.sessions.find((r) => r.id === 'B').activeArtifactId, undefined, 'the mirror is NOT persisted (still ephemeral)')

  const booted = createInitialState()
  assert.deepEqual(artifactTabsOf(booted).map((t) => `${t.sessionId}/${t.id}`), ['A/a1', 'B/b1'], 'boot restores the strip')
  assert.equal(booted.activeArtifactTabId, 'b1', '…and the selection')
  assert.equal(booted.activeSessionId, MAIN_CHAT_ID, 'boot still lands on the main chat (unchanged §3 A2)')
  // The rows come back from storage without the ephemeral mirror; boot re-derives it from the
  // restored pair, which is what AppShell's `store.activeArtifactTabId ?? row.activeArtifactId`
  // read needs to stay true on a bundle that has not picked up the global field yet.
  assert.equal(booted.sessions.find((r) => r.id === 'B')?.activeArtifactId, 'b1', 'boot re-derives the mirror')
  assertMirror('boot', booted)

  // A pre-#192 payload: neither key ⇒ empty strip, no crash.
  globalThis.localStorage.clear()
  storage.saveSessions({ version: 1, activeSessionId: 'A', sessions: [{ ...row('A', [], { sessionDir: 'sessions/2026/A', folderName: 'A' }) }] })
  delete JSON.parse(globalThis.localStorage.getItem(KEY)).artifactTabs
  const legacy = createInitialState()
  assert.deepEqual(artifactTabsOf(legacy), [], 'legacy payload ⇒ no tabs, never a throw')
  assert.equal(legacy.activeArtifactTabId, null)

  // A hand-edited payload cannot inject a tab.
  globalThis.localStorage.clear()
  globalThis.localStorage.setItem(
    KEY,
    JSON.stringify({
      version: 1,
      activeSessionId: 'A',
      sessions: [{ id: 'A', title: 't', createdAt: 1, updatedAt: 1, messages: [], artifacts: [], sessionDir: 'sessions/2026/A', folderName: 'A' }],
      artifactTabs: [{ id: { evil: true } }, 'string', { id: 'ok', sessionId: 'A' }, { id: 'ok', sessionId: 'B' }],
      activeArtifactTabId: { also: 'evil' },
    }),
  )
  const poisoned = createInitialState()
  assert.deepEqual(artifactTabsOf(poisoned), [{ id: 'ok', sessionId: 'A' }], 'junk entries dropped, duplicate id deduped')
  assert.equal(poisoned.activeArtifactTabId, null, 'a non-string active id is dropped')
})

// ── 10. the source contract itself ─────────────────────────────────────────────────────────
check('10 source contract: globals live on the store, Session keeps only the deprecated mirror', () => {
  const src = readFileSync(join(here, '..', 'types', 'session.ts'), 'utf8')
  assert.match(src, /artifactTabs\?:\s*ArtifactTab\[\]/, 'SessionsStore declares artifactTabs')
  assert.match(src, /activeArtifactTabId\?:\s*string\s*\|\s*null/, 'SessionsStore declares activeArtifactTabId')
  assert.match(src, /export interface ArtifactTab \{[\s\S]*?id: string[\s\S]*?sessionId: string/, 'ArtifactTab = { id, sessionId }')
  assert.match(src, /export function artifactEditable\(\s*format:[\s\S]*?hasOwnDoc: boolean\s*,?\s*\)/, 'one exported editable rule')
  // The tab fields must be OPTIONAL on the store: a pre-#192 payload has neither key.
  assert.match(src, /openedArtifactIds\?:\s*string\[\]/, 'the legacy per-session list is still optional (compat)')

  const ctxSrc = readFileSync(join(here, 'SessionContext.tsx'), 'utf8')
  // No code path may write the deprecated per-session tab list any more.
  assert.ok(!/openedArtifactIds:/.test(ctxSrc), 'SessionContext must never write openedArtifactIds')
  assert.match(ctxSrc, /case 'session\/select':[\s\S]{0,400}?return \{ \.\.\.state, activeSessionId: action\.sessionId \}/, 'session/select touches only the selection')
  assert.match(ctxSrc, /case 'session\/clearActive':[\s\S]{0,600}?return \{ \.\.\.state, activeSessionId: null \}/, 'clearActive touches only the selection')
})

check('11 OutputPanel reads the strip from the store, not from the session row', () => {
  const src = readFileSync(join(here, '../output/OutputPanel.tsx'), 'utf8')
  assert.match(src, /artifactTabsOf\(store\)/, 'the panel renders the GLOBAL tab list')
  assert.match(src, /store\.activeArtifactTabId/, '…and the global active id')
  assert.ok(!/session\?\.activeArtifactId/.test(src), 'the panel no longer reads a per-session active artifact')
  assert.match(src, /sessionId=\{ownerOf\(activeArtifactTabId\)\}/, 'the editor gets the tab OWNER, not the active session')
  assert.match(src, /title=\{ownerRow \?/, 'the owner session is a tooltip, not a separate group')
})

check('12 ArtifactEditorShell threads the owner session and skips chat-only dispatches without it', () => {
  const src = readFileSync(join(here, '../output/editors/ArtifactEditorShell.tsx'), 'utf8')
  assert.match(src, /sessionId\?:\s*string/, 'the shell takes an OPTIONAL sessionId')
  assert.match(src, /if \(sessionId && shouldDedupeArtifactTab\(sourcePath, root\)/, 'the twin chat dispatch needs a session')
  assert.match(src, /type: 'ui\/closeArtifact', sessionId, artifactId/, 'the chat path still closes its own artifact tab')
  assert.ok(!/const sessionId = store\.activeSessionId/.test(src), 'the panel never borrows the active session as a fallback')
})

console.log(`\nartifactTabs.selfcheck: ${failures === 0 ? 'ALL PASSED' : `${failures} FAILED`}`)
if (failures > 0) process.exit(1)
