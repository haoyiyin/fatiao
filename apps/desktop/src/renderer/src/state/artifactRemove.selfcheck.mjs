#!/usr/bin/env node
/**
 * artifactRemove.selfcheck.mjs — issue #157: deleting an artifact must remove the card and close
 * its tab. The panel deliberately gains NO delete control (see check (f)).
 *
 * Measured defect (linux x64, real UI over CDP): `artifact:delete` succeeded
 * (`{deleted:true}`) and broadcast `artifact:changed`, but the payload carried NO `deleted`
 * flag. The renderer listener only had "id exists ⇒ artifact/update" and "id absent ⇒
 * artifact/append", so a delete looked like a meta refresh: the card survived — including
 * across `location.reload()`, because the renderer session store is persisted — and clicking it
 * opened a panel reading `Artifact not found`. Separately the editor shell had no delete
 * control, so `artifact:delete` was unreachable from the UI.
 *
 * This gate drives the SHIPPED code, not a replica:
 *   - the REAL `artifact:delete` IPC handler (electron stubbed, real store on a temp data root),
 *     so the emitted broadcast payload is what is asserted — removing `deleted: true` from
 *     ipc.ts turns (a) red;
 *   - the REAL pure decision helper `artifactEventAction` + the REAL reducer `artifact/remove`;
 *   - the REAL shell source, to pin the RULING that the panel has no delete control at all.
 *
 * Run from the repo root:
 *   node --import tsx apps/desktop/src/renderer/src/state/artifactRemove.selfcheck.mjs
 *
 * Mutation knobs (each must turn the named check RED; repo never touched):
 *   FATIAO_ARTMUT=no-ipc-flag   strip `deleted: true` from the delete broadcast ⇒ (a)
 *   FATIAO_ARTMUT=no-reducer    reduce `artifact/remove` to a no-op ⇒ (b)/(c)
 *   FATIAO_ARTMUT=add-button    inject a panel delete control ⇒ (f)
 */
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { pathToFileURL } from 'node:url'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const MUT = process.env.FATIAO_ARTMUT || ''
const here = dirname(fileURLToPath(import.meta.url))

let failures = 0
const pending = []
function check(name, fn) {
  const run = () => {
    try {
      const r = fn()
      if (r && typeof r.then === 'function') {
        pending.push(r.then(
          () => { console.log(`PASS ${name}`) },
          (err) => { failures += 1; console.error(`FAIL ${name}: ${err && err.message}`) },
        ))
        return
      }
      console.log(`PASS ${name}`)
    } catch (err) {
      failures += 1
      console.error(`FAIL ${name}: ${err && err.message}`)
    }
  }
  run()
}

// ── electron stub (ipc.ts imports electron at module load) ─────────────────────────────────
const stubDir = mkdtempSync(join(tmpdir(), 'fatiao-artremove-stub-'))
const STUB = join(stubDir, 'electronStub.mjs')
writeFileSync(STUB, `
export const app={getPath:()=>'/tmp',getAppPath:()=>'/tmp',getVersion:()=>'0',isPackaged:false,on:()=>{},once:()=>{},whenReady:()=>Promise.resolve(),quit:()=>{}};
export const ipcMain={handle:(ch,fn)=>{globalThis.__artifactHandlers=globalThis.__artifactHandlers||{};globalThis.__artifactHandlers[ch]=fn},on:()=>{},removeHandler:()=>{}};
export const ipcRenderer={on:()=>{},invoke:async()=>{}};
export const dialog={showOpenDialog:async()=>({canceled:true}),showSaveDialog:async()=>({canceled:true})};
export const shell={openExternal:async()=>{}};
export const BrowserWindow={getAllWindows:()=>[],fromWebContents:()=>null};
export const session={defaultSession:{}};
export default {app,ipcMain,dialog,shell,BrowserWindow,session};
`, 'utf8')

// `@fatiao/shared` must load THIS worktree (node_modules/@fatiao/shared symlinks elsewhere).
const WORKTREE_SHARED = join(here, '../../../../../../packages/shared/src/index.ts')
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'electron') return nextResolve(pathToFileURL(STUB).href, context)
    if (specifier === '@fatiao/shared') return nextResolve(pathToFileURL(WORKTREE_SHARED).href, context)
    return nextResolve(specifier, context)
  },
})

process.env.FATIAO_DATA_ROOT = mkdtempSync(join(tmpdir(), 'fatiao-artremove-data-'))

const ipc = await import('../../../main/artifact/ipc.ts')
const storeMod = await import('../../../main/artifact/store.ts')
storeMod.setArtifactDataRoot(process.env.FATIAO_DATA_ROOT)

// ── the REAL broadcast, captured from a fake BrowserWindow ─────────────────────────────────
const sent = []
const fakeWin = { isDestroyed: () => false, webContents: { send: (channel, payload) => sent.push({ channel, payload }) } }
ipc.registerArtifactIpc(() => fakeWin)
const h = globalThis.__artifactHandlers
assert.ok(h && typeof h['artifact:delete'] === 'function', 'real artifact:delete handler registered')

const created = await h['artifact:create'](
  {},
  { sessionId: 'sess-157', format: 'document', title: 'qa1025-157', content: { format: 'document', markdown: '# x' } },
)
assert.equal(created.ok, true, `artifact:create failed: ${JSON.stringify(created)}`)
const createdMeta = created.value
assert.ok(createdMeta && createdMeta.id, 'created artifact has an id')

const createdBroadcast = sent.find((m) => m.channel === 'artifact:changed')?.payload
assert.ok(createdBroadcast, 'create broadcast reached the window')
const deleted = await h['artifact:delete']({}, { id: createdMeta.id })
assert.equal(deleted.ok, true, `artifact:delete failed: ${JSON.stringify(deleted)}`)
assert.deepEqual(deleted.value, { deleted: true }, 'delete handler still answers {deleted:true}')
const deleteBroadcast = sent.filter((m) => m.channel === 'artifact:changed').pop()?.payload
assert.ok(deleteBroadcast, 'delete broadcast reached the window')

// ── dependencies: the REAL decision helper + the REAL reducer ──────────────────────────────
const ctx = await import('./SessionContext.tsx')
const { artifactEventAction, reducer } = ctx

const artifact = (id, sessionId = 'sess-157') => ({
  id,
  sessionId,
  createdAt: 1,
  kind: 'tool-result',
  title: id,
  summary: '',
  format: 'document',
})

function storeWith({ ids = ['a1', 'a2'], active = 'a1', opened = ['a1', 'a2'] } = {}) {
  // #192 (lane L3): the artifact TABS are global store fields now (`artifactTabs` +
  // `activeArtifactTabId`), not session fields — `Session.openedArtifactIds` /
  // `Session.activeArtifactId` are a deprecated compat mirror that AppShell still reads and
  // that the reducer derives from the global pair. The fixture therefore builds the NEW shape
  // and the checks below assert both halves: the global pair (behaviour) and the mirror
  // (AppShell still sees the same value it used to). A pre-#192 persisted store had no tab
  // fields at all — nothing is seeded from the rows, because storage never persisted them
  // (`draftPersist` pins that), so this is not a migration case.
  return {
    version: 1,
    activeSessionId: 'sess-157',
    artifactTabs: opened.map((id) => ({ id, sessionId: 'sess-157' })),
    activeArtifactTabId: active,
    sessions: [
      {
        id: 'sess-157',
        title: 's',
        createdAt: 1,
        updatedAt: 1,
        messages: [],
        artifacts: ids.map((id) => artifact(id)),
        workspaceTabOrder: opened.map((id) => ({ kind: 'artifact', id })),
      },
    ],
  }
}

const getSession = (store) => store.sessions[0]

// ── (a) a deleted:true payload for an existing id ⇒ artifact/remove ────────────────────────
const emitted = MUT === 'no-ipc-flag'
  ? (({ deleted: _drop, ...rest }) => rest)(deleteBroadcast)
  : deleteBroadcast
await check('(a) delete broadcast carries deleted:true and maps to artifact/remove', () => {
  assert.equal(deleteBroadcast.artifactId ?? deleteBroadcast.id, createdMeta.id, 'delete broadcast names the artifact')
  assert.equal(deleteBroadcast.sessionId, 'sess-157', 'delete broadcast names the session')
  assert.equal(emitted.deleted, true, 'delete broadcast MUST carry deleted:true (#157) — without it the renderer sees a meta refresh')
  // The three create/update call sites must stay byte-identical: no `deleted` key at all.
  assert.equal(Object.prototype.hasOwnProperty.call(createdBroadcast, 'deleted'), false,
    'create broadcast must not grow a `deleted` key')
  const store = storeWith({ ids: [createdMeta.id, 'a2'], active: createdMeta.id, opened: [createdMeta.id, 'a2'] })
  const action = artifactEventAction(emitted, store.sessions)
  assert.ok(action, 'decision returned an action')
  assert.equal(action.type, 'artifact/remove', `expected artifact/remove, got ${action && action.type}`)
  assert.equal(action.artifactId, createdMeta.id)
  assert.equal(action.sessionId, 'sess-157')
})

// ── (b) the artifact is gone from s.artifacts ──────────────────────────────────────────────
await check('(b) artifact/remove drops the card from s.artifacts', () => {
  let store = storeWith({ ids: [createdMeta.id, 'a2'], active: createdMeta.id, opened: [createdMeta.id, 'a2'] })
  const action = artifactEventAction(deleteBroadcast, store.sessions)
  assert.ok(action, 'decision returned an action')
  const run = (s, a) => (MUT === 'no-reducer' && a.type === 'artifact/remove' ? s : reducer(s, a))
  store = run(store, action)
  const ids = getSession(store).artifacts.map((x) => x.id)
  assert.deepEqual(ids, ['a2'], `artifact must be gone (got ${JSON.stringify(ids)})`)
})

// ── (c) active artifact moves to the neighbour; the tab leaves the global strip ─────────────
await check('(c) removing the ACTIVE artifact activates the neighbour and closes the tab', () => {
  /* a1 is active, order [a1, a2] ⇒ neighbour is a2 */
  const store = storeWith()
  const next = reducer(store, { type: 'artifact/remove', sessionId: 'sess-157', artifactId: 'a1', silent: true })
  const s = getSession(next)
  assert.equal(next.activeArtifactTabId, 'a2', `global active must move to the neighbour (got ${next.activeArtifactTabId})`)
  assert.deepEqual(next.artifactTabs, [{ id: 'a2', sessionId: 'sess-157' }], 'removed id must leave the global tab list')
  assert.equal(s.activeArtifactId, 'a2', 'the AppShell compat mirror must follow the global pair')
  assert.deepEqual(s.workspaceTabOrder, [{ kind: 'artifact', id: 'a2' }], 'tab order must drop the entry')
  assert.equal(s.updatedAt, 1, 'silent remove must not bump updatedAt')
})

await check('(c2) removing the LAST active artifact leaves nothing active', () => {
  const store = storeWith({ ids: ['a1'], active: 'a1', opened: ['a1'] })
  const next = reducer(store, { type: 'artifact/remove', sessionId: 'sess-157', artifactId: 'a1' })
  const s = getSession(next)
  assert.equal(next.activeArtifactTabId, null, 'no neighbour ⇒ the global active tab is null')
  assert.deepEqual(next.artifactTabs, [])
  assert.equal(s.activeArtifactId ?? null, null, 'mirror cleared with the global pair')
  assert.deepEqual(s.workspaceTabOrder, [])
  assert.equal(s.artifacts.length, 0)
})

await check('(c3) removing a NON-active artifact leaves activation alone', () => {
  const store = storeWith({ ids: ['a1', 'a2'], active: 'a1', opened: ['a1', 'a2'] })
  const next = reducer(store, { type: 'artifact/remove', sessionId: 'sess-157', artifactId: 'a2' })
  const s = getSession(next)
  assert.equal(next.activeArtifactTabId, 'a1', 'activation untouched')
  assert.deepEqual(next.artifactTabs, [{ id: 'a1', sessionId: 'sess-157' }], 'only the closed tab leaves the strip')
  assert.equal(s.activeArtifactId, 'a1', 'mirror untouched')
})

// ── (d) deleted payload for an id the session does not have ⇒ no state change ──────────────
await check('(d) unknown id ⇒ no action, no throw, identical state', () => {
  const store = storeWith()
  const action = artifactEventAction({ sessionId: 'sess-157', artifactId: 'ghost', deleted: true }, store.sessions)
  assert.equal(action, null, 'unknown id must not produce an action')
  const next = reducer(store, { type: 'artifact/remove', sessionId: 'sess-157', artifactId: 'ghost' })
  assert.equal(next, store, 'reducer must be an exact no-op (same reference)')
  const unknownSession = reducer(store, { type: 'artifact/remove', sessionId: 'nope', artifactId: 'a1' })
  // #192 (lane L3): this WAS "exact no-op" — the old tab list lived on the session row, so a
  // payload naming a session the store does not have could not reach the tab. The strip is
  // GLOBAL now and the payload means "this document was deleted", so the tab closes by id
  // regardless of which session row the broadcast names (issue #192 §0.4: artifacts outlive
  // their session). The CARD drop is still a no-op: no row matched, so no row was rewritten.
  assert.notEqual(unknownSession, store, 'a delete whose session row is gone still closes the global tab')
  assert.deepEqual(unknownSession.artifactTabs, [{ id: 'a2', sessionId: 'sess-157' }], 'only a1 left the strip')
  assert.equal(unknownSession.activeArtifactTabId, 'a2', 'activation moved to the neighbour')
  assert.equal(getSession(unknownSession).artifacts.length, 2, 'no row matched ⇒ no card was dropped')
  assert.equal(artifactEventAction(null, store.sessions), null, 'null payload ⇒ null')
  assert.equal(artifactEventAction({ sessionId: 'sess-157' }, store.sessions), null, 'id-less payload ⇒ null')
})

// ── (e) the create/update payload shapes still map to append/update (regression) ───────────
await check('(e) create/update payload shapes still map to append/update', () => {
  const store = storeWith()
  const append = artifactEventAction(createdBroadcast, store.sessions)
  assert.ok(append, 'create payload produced an action')
  assert.equal(append.type, 'artifact/append', 'a create for an unknown id must append')
  const update = artifactEventAction(
    { id: 'a1', artifactId: 'a1', sessionId: 'sess-157', meta: { id: 'a1', sessionId: 'sess-157', format: 'document', title: 'renamed' } },
    store.sessions,
  )
  assert.ok(update)
  assert.equal(update.type, 'artifact/update', 'an update for a known id must update')
  assert.equal(update.title, 'renamed')
  assert.equal(artifactEventAction({ id: 'a1', artifactId: 'a1', sessionId: 'sess-157' }, store.sessions), null,
    'a payload without meta.format is still ignored (unchanged contract)')
})

// ── (f) the panel delete control is wired ─────────────────────────────────────────────────
await check('(f) the panel deliberately has NO per-artifact delete control (removal is session-level)', async () => {
  const shellPath = join(here, '../output/editors/ArtifactEditorShell.tsx')
  let src = readFileSync(shellPath, 'utf8')
  if (MUT === 'add-button') {
    src += "\n<Popconfirm onConfirm={() => { void window.api.artifactDelete({ id: artifactId }) }}><Button icon={<DeleteOutlined />} /></Popconfirm>\n"
  }
  // RULING (user, 2026-10-23): removing ONE artifact from the panel is NOT a product affordance.
  // The panel is a viewer/editor; deletion is session-level (LeftSidebar → session:deleteDir →
  // `deleteSessionAssets`). An earlier pass shipped a trash button here and the user reverted it:
  // the only path that produced a ghost card was `window.api.artifactDelete` called from a QA
  // script, so the fix is the consistency net (a)/(b)/(g)/(h) — never a new button.
  assert.doesNotMatch(src, /<Popconfirm/, 'no Popconfirm delete affordance in the panel')
  assert.doesNotMatch(src, /icon=\{<DeleteOutlined \/>\}/, 'no trash icon in the panel')
  assert.doesNotMatch(src, /DeleteOutlined/, 'DeleteOutlined is not even imported')
  assert.doesNotMatch(src, /window\.api\.artifactDelete/, 'the panel never calls artifact:delete')
  assert.doesNotMatch(src, /ft-artifact-editor-delete/, 'the (removed) delete-button class stays out of the tree')
  // The IPC bridge itself stays: internal paths still delete (session delete, staged-upload drop,
  // batch rollback), and the consistency net must work for whatever they emit.
  const preload = readFileSync(join(here, '../../../preload/index.ts'), 'utf8')
  assert.match(preload, /artifactDelete: \(params: \{ id: string \}\)/, 'the preload bridge is kept for internal callers')
  // The header actions row must still exist — this assertion is about NOT having a delete, not
  // about having stripped the toolbar.
  assert.match(src, /className="ft-artifact-editor-actions"/, 'the header actions row still exists')
})

// ── (g) load-time reconciliation: a persisted card whose artifact does not resolve is dropped ──
await check('(g) load-time reconciliation removes only stored ids the disk list does not have', () => {
  const { artifactListIds, staleArtifactIds } = ctx
  assert.ok(typeof artifactListIds === 'function' && typeof staleArtifactIds === 'function',
    'both reconciliation helpers are exported from the shipped module')
  // The IPC Result shape (main wraps everything in { ok, value })
  assert.deepEqual(artifactListIds({ ok: true, value: [{ id: 'a1' }, { id: 'a2' }] }), ['a1', 'a2'],
    'a successful Result yields the listed ids')
  assert.deepEqual(artifactListIds([{ id: 'a1' }]), ['a1'], 'a bare array is accepted too')
  assert.deepEqual(artifactListIds({ ok: true, value: undefined }), [], 'an empty success is an empty list, not "unknown"')
  // FAIL-OPEN: an unreadable list must remove NOTHING (never prune a live artifact on a bad read).
  assert.equal(artifactListIds({ ok: false }), null, 'a failed Result is "unknown" (null)')
  assert.equal(artifactListIds(null), null, 'a null Result is "unknown" (null)')
  assert.equal(artifactListIds({ ok: true, value: 42 }), null, 'a malformed value is "unknown" (null)')
  // The diff: the persisted store had a1+a2+ghost, the disk only has a1 ⇒ only ghost goes.
  assert.deepEqual(staleArtifactIds([{ id: 'a1' }, { id: 'a2' }, { id: 'ghost' }], ['a1', 'a2']), ['ghost'],
    'only the ids the disk list lacks are stale')
  assert.deepEqual(staleArtifactIds([], ['a1']), [], 'nothing stored ⇒ nothing to remove')
  assert.deepEqual(staleArtifactIds([{ id: 'a1' }], []), ['a1'], 'an empty disk list retires every stored card')
  // Source shape: ONE list call per session inside the card group effect, dispatching artifact/remove.
  const ml = readFileSync(join(here, '../chat/MessageList.tsx'), 'utf8')
  const calls = ml.match(/window\.api\.artifactList\(/g) ?? []
  assert.equal(calls.length, 1, `exactly ONE artifact:list call site in MessageList (per session), got ${calls.length}`)
  assert.match(ml, /dispatch\(\{ type: 'artifact\/remove', sessionId: sid, artifactId: id, silent: true \}\)/,
    'reconciliation dispatches the shipped artifact/remove action')
  assert.ok(!/artifacts\.map\([\s\S]{0,200}artifactList\(/.test(ml), 'no per-card IPC round trip')
})

// ── (h) the panel/draft reload path stops on a deleted payload ─────────────────────────────
await check('(h) ArtifactView + useArtifactDraft stop reloading a deleted id (shared flag)', () => {
  const { isArtifactGone } = ctx
  assert.ok(typeof isArtifactGone === 'function', 'isArtifactGone is exported')
  assert.equal(isArtifactGone({ artifactId: 'a1', deleted: true }, 'a1'), true, 'deleted for the open id ⇒ gone')
  assert.equal(isArtifactGone({ id: 'a1', deleted: true }, 'a1'), true, 'the `id` spelling is accepted too')
  assert.equal(isArtifactGone({ artifactId: 'a1' }, 'a1'), false, 'a plain update is NOT gone')
  assert.equal(isArtifactGone({ artifactId: 'a2', deleted: true }, 'a1'), false, 'another artifact is not ours')
  assert.equal(isArtifactGone(null, 'a1'), false, 'a null payload is not a delete')
  const view = readFileSync(join(here, '../output/ArtifactView.tsx'), 'utf8')
  const draft = readFileSync(join(here, '../output/editors/useArtifactDraft.ts'), 'utf8')
  assert.match(view, /if \(isArtifactGone\(payload, artifactId\)\)[\s\S]{0,200}return/, 'ArtifactView routes the delete through the shared flag')
  assert.match(draft, /if \(isArtifactGone\(payload, artifactId\)\) return/, 'useArtifactDraft routes the delete through the shared flag')
})

console.log(`\nartifactRemove.selfcheck: waiting on async checks…`)
await Promise.all(pending)
console.log(`artifactRemove.selfcheck: ${failures === 0 ? 'ALL PASSED' : `${failures} FAILED`}`)
if (failures > 0) process.exit(1)
