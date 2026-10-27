#!/usr/bin/env node
/**
 * mainChatDraft.selfcheck.mjs — QA-1026 §9「首屏（主 chat）里没发出去的草稿，刷新即丢」。
 *
 * Run (plain node, no electron, no network):
 *   node apps/desktop/src/renderer/src/state/mainChatDraft.selfcheck.mjs
 *
 * 缺陷（A/B 已证）：HEAD 的 `createInitialState()` 把 activeSessionId 固定成
 * `MAIN_CHAT_ID='main'`，首屏走 ChatComposer → 草稿只写进 `Session.draftText`；
 * 而 `storage.toPersistedStore()` 的 `persistable` 过滤（§1 的空会话护栏，**不能动**）
 * 只保留有 `sessionDir || folderName` 的行。全新数据根里主 chat 行还没有目录，
 * 于是它的 `draftText` 在写 localStorage 时被整行丢掉 ⇒ 刷新即空。
 *
 * 修法（§9）：加一张与被丢弃行解耦的 `_drafts` 平行草稿表。本 selfcheck 打的是
 * **真代码**：
 *   · `saveSessions` / `loadSessions` —— 真持久化（localStorage 用内存桩）；
 *   · `toPersistedStore` —— `__testOnly` 直接导出的真函数；
 *   · `createInitialState()` —— 真开机路径（真的从 `_drafts[MAIN_CHAT_ID]` 灌主 chat 行）。
 *
 * 断言（§9 的门的 A–E）：
 *   A. 主 chat 行**没有** sessionDir/folderName、draftText='X' ⇒ 存盘后 `_drafts.main`
 *      仍是 'X'，且 `createInitialState()` 把 'X' 灌回主 chat 行（核心回归）。
 *   B. 空/纯空白草稿 ⇒ 序列化出来的 JSON 里根本没有 `_drafts` 键（不留残渣）。
 *   C. 有目录的会话行为不变：自己在 `sessions[]` 里的 draftText 原样，不被主 chat 那套碰。
 *   D. 老载荷（没有 `_drafts` 字段）照常加载、不抛、草稿为空（向后兼容）。
 *   E. `_drafts` 里有 id 但 sessions[] 没有该行 ⇒ 不凭空造行（删掉的会话不许复活）。
 *
 * 负向对照（只改仓库外的 /tmp 副本，绝不写回仓库；见 lane-F 报告）：
 *   把 `toPersistedStore()` 里的 `_drafts` 写入删掉 ⇒ A 必须变红。
 */

import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { readFileSync } from 'node:fs'
import { pathToFileURL, fileURLToPath } from 'node:url'
import { dirname, join, resolve } from 'node:path'
import { transformSync } from 'esbuild'

const here = dirname(fileURLToPath(import.meta.url))
// state → src → renderer → src → desktop → apps → 仓根，共 6 层（同 mainChatBoot 先例）。
const WORKTREE_SHARED = resolve(here, '../../../../../../packages/shared/src/index.ts')
// JSX 只有 SessionContext.tsx 一个（CJS/JSX 的 node 类型擦除不管 JSX），用仓库里的 esbuild 现转。
const JSX_FILES = new Set([join(here, 'SessionContext.tsx')])

// ── 浏览器桩：storage.ts / SessionContext.tsx 只用到 localStorage / document / window ──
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
    addEventListener() {},
    removeEventListener() {},
  }
}

registerHooks({
  resolve(specifier, context, nextResolve) {
    // `@fatiao/shared` 必须打到本 worktree（node_modules 里的软链指向别处），同 artifactRemove 先例。
    if (specifier === '@fatiao/shared') return nextResolve(pathToFileURL(WORKTREE_SHARED).href, context)
    // state/ 里的源码互相 import 时不带扩展名（'./mainChat' / '../i18n/i18n'）。
    if ((specifier.startsWith('./') || specifier.startsWith('../')) && !/\.(ts|tsx|mjs|cjs|js|json)$/.test(specifier)) {
      const parent = context.parentURL || ''
      // 只对本 worktree 的源码生效（renderer + packages/shared），node_modules 照常。
      if ((/\/apps\/desktop\/src\//.test(parent) || /\/packages\/shared\/src\//.test(parent)) && !/\/node_modules\//.test(parent)) {
        try { return nextResolve(specifier + '.ts', context) } catch { return nextResolve(specifier + '.tsx', context) }
      }
    }
    return nextResolve(specifier, context)
  },
  load(url, context, nextLoad) {
    if (url.startsWith('file:') && JSX_FILES.has(fileURLToPath(url))) {
      const code = transformSync(readFileSync(fileURLToPath(url), 'utf8'), {
        loader: 'tsx',
        format: 'esm',
        target: 'es2022',
        jsx: 'automatic',
      }).code
      return { format: 'module', source: code, shortCircuit: true }
    }
    return nextLoad(url, context)
  },
})

const storage = await import('./storage.ts')
const { createInitialState } = await import('./SessionContext.tsx')
const { MAIN_CHAT_ID } = await import('./mainChat.ts')

const KEY = storage.STORAGE_KEY_SESSIONS ?? 'fatiao.sessions.v1'
const rawJson = () => JSON.parse(globalThis.localStorage.getItem(KEY))

let failures = 0
function check(name, fn) {
  try {
    // QA-1027 L2a/L2b: the draft carry is module state for one SPA load, so each
    // case has to start from an empty one or an earlier case leaks into its payload.
    storage.__testOnly.resetDraftCarry()
    fn()
    console.log(`PASS ${name}`)
  } catch (err) {
    failures += 1
    console.error(`FAIL ${name}: ${err && err.message}`)
  }
}

const mkRow = (id, extra = {}) => ({
  id,
  title: `t-${id}`,
  createdAt: 1000,
  updatedAt: 2000,
  messages: [],
  artifacts: [],
  mounts: {},
  draftAttachments: [],
  draftText: '',
  ...extra,
})
const mkStore = (sessions, activeSessionId = null) => ({ version: 1, activeSessionId, sessions })
const rowOf = (store, id) => store.sessions.find((s) => s.id === id)

// ── A. §9 核心：没有磁盘身份的主 chat 行，草稿也要 round-trip ──
const DRAFT = 'BOOTDRAFT_X 中文草稿\nsecond line'
check('A. main row without sessionDir/folderName round-trips its draftText through save+load', () => {
  globalThis.localStorage.clear()
  // 全新数据根的形状：主 chat 行存在，但 ensureSessionDir 还没跑（没有目录/文件夹名）。
  const mainRow = mkRow(MAIN_CHAT_ID, { title: 'Fatiao', draftText: DRAFT })
  assert.ok(!mainRow.sessionDir && !mainRow.folderName, 'fixture premise: the main row has NO disk identity')
  storage.saveSessions(mkStore([mainRow], MAIN_CHAT_ID))

  // (1) 那一行按 §1 仍然不进 sessions[]（护栏没被放松）……
  const raw = rawJson()
  assert.equal(raw.sessions.find((s) => s.id === MAIN_CHAT_ID), undefined, '§1 guard intact: the folderless row is still not a history row')
  // ……(2) 但草稿进了平行表，且字节一致。
  assert.equal(raw._drafts?.[MAIN_CHAT_ID], DRAFT, 'the draft side table carries the unsent text')

  // (3) 读回来还是那份文本，并且开机把主 chat 行灌上它。
  const loaded = storage.loadSessions()
  assert.equal(loaded._drafts?.[MAIN_CHAT_ID], DRAFT, 'loadSessions hands the draft table back')
  const boot = createInitialState()
  const bootMain = rowOf(boot, MAIN_CHAT_ID)
  assert.ok(bootMain, 'boot still has the main chat row')
  assert.equal(bootMain.draftText, DRAFT, 'createInitialState seeds the main row draftText from _drafts[MAIN_CHAT_ID]')
  // 开机状态本身不能把内部表带进 reducer state（它不是会话数据）。
  assert.equal('_drafts' in boot, false, 'the draft table must not ride along in the reducer state')
})

// ── B. 空/纯空白草稿：不留任何键 ──
check('B. an empty or whitespace-only draft adds NO _drafts key at all', () => {
  globalThis.localStorage.clear()
  storage.saveSessions(mkStore([mkRow(MAIN_CHAT_ID, { draftText: '' })], MAIN_CHAT_ID))
  assert.equal(globalThis.localStorage.getItem(KEY).includes('_drafts'), false, 'empty draft ⇒ the serialized JSON has no _drafts field')

  globalThis.localStorage.clear()
  storage.saveSessions(mkStore([mkRow(MAIN_CHAT_ID, { draftText: '   \n\t ' })], MAIN_CHAT_ID))
  const raw = rawJson()
  assert.equal('_drafts' in raw, false, 'whitespace-only draft ⇒ no _drafts table')
  const loaded = storage.loadSessions()
  assert.equal(loaded?._drafts, undefined, 'and nothing to read back')
  assert.equal(rowOf(createInitialState(), MAIN_CHAT_ID).draftText, '', 'boot composer starts empty')
})

// ── C. 有目录的会话行为不变 ──
check('C. a session WITH a folder keeps its own draftText (no behaviour change)', () => {
  globalThis.localStorage.clear()
  const folderRow = mkRow('s1', { sessionDir: 'sessions/20260101', folderName: 's1', draftText: 'own draft' })
  const mainRow = mkRow(MAIN_CHAT_ID, { draftText: 'main draft' })
  storage.saveSessions(mkStore([mainRow, folderRow], 's1'))
  const raw = rawJson()
  assert.equal(raw.sessions.length, 1, 'only the folder row is a history row')
  assert.equal(raw.sessions[0].draftText, 'own draft', 'the folder row still persists its own draftText in sessions[]')
  const loaded = storage.loadSessions()
  assert.equal(rowOf(loaded, 's1').draftText, 'own draft', 'its own draft survives load')
  assert.equal(rowOf(loaded, 's1').sessionDir, 'sessions/20260101', 'folder identity untouched')
  // 别的 id 不该被主 chat 那套 seeding 碰到（这里 s1 本来就在，值必须原样）。
  const boot = createInitialState()
  assert.equal(rowOf(boot, 's1').draftText, 'own draft', 'boot leaves every non-main row alone')
  assert.equal(rowOf(boot, 's1').sessionDir, 'sessions/20260101', 'and does not touch its folder identity')
})

// ── D. 老载荷（没有 _drafts）向后兼容 ──
check('D. an old payload without _drafts loads unchanged (no throw, empty drafts)', () => {
  globalThis.localStorage.clear()
  const legacy = {
    version: 1,
    activeSessionId: 's1',
    sessions: [
      { id: 's1', title: 'old', createdAt: 1, updatedAt: 2, messages: [], artifacts: [], mounts: {}, draftAttachments: [], draftText: 'kept', sessionDir: 'sessions/old', folderName: 's1' },
    ],
    _shrink: 1,
    _cacheVersion: storage.CACHE_VERSION,
  }
  globalThis.localStorage.setItem(KEY, JSON.stringify(legacy))
  let loaded
  assert.doesNotThrow(() => { loaded = storage.loadSessions() }, 'an older dump must still load')
  assert.ok(loaded, 'not null')
  assert.equal(loaded._drafts, undefined, 'no draft table in, none out')
  assert.equal(rowOf(loaded, 's1').draftText, 'kept', 'the row keeps its own draft')
  const boot = createInitialState()
  assert.equal(rowOf(boot, 's1').draftText, 'kept', 'boot unchanged for the legacy payload')
  assert.equal(rowOf(boot, MAIN_CHAT_ID).draftText, '', 'the injected main chat row starts with an empty draft')
})

// ── E. 草稿表不许复活已删除的行 ──
check('E. a _drafts entry for a missing row does NOT resurrect that row', () => {
  globalThis.localStorage.clear()
  const payload = {
    version: 1,
    activeSessionId: null,
    sessions: [],
    _shrink: 1,
    _cacheVersion: storage.CACHE_VERSION,
    _drafts: { 'deleted-session': 'text of a session the user deleted' },
  }
  globalThis.localStorage.setItem(KEY, JSON.stringify(payload))
  const loaded = storage.loadSessions()
  assert.equal(rowOf(loaded, 'deleted-session'), undefined, 'loadSessions creates no row from a draft id')
  assert.deepEqual(loaded.sessions, [], 'the row list stays empty')
  const boot = createInitialState()
  assert.equal(rowOf(boot, 'deleted-session'), undefined, 'and neither does boot')
  assert.deepEqual(boot.sessions.map((s) => s.id), [MAIN_CHAT_ID], 'boot only guarantees the main chat row')
  // 表本身可以留着（id 不在就是死数据，读侧不碰），但不能变成行。
  assert.equal(loaded._drafts['deleted-session'], 'text of a session the user deleted', 'the side table itself is not session state')
})

// ── 形状守卫：两处写点都带上 _drafts（防止未来有人只改一处） ──
check('F. shape guard: both write sites carry the draft table and load normalises it', () => {
  const src = readFileSync(join(here, 'storage.ts'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/[^\n]*/gm, '$1')
  assert.match(src, /_drafts\?: Record<string, string>/, '_drafts is declared on the persisted shape')
  const pick = src.slice(src.indexOf('function toPersistedStore'), src.indexOf('function capMessagesAndArtifacts'))
  // QA-1027 L2c: the table is no longer written as an inline literal here — both
  // writers go through the ONE helper, so a field cannot be forgotten on one path.
  assert.ok(pick.includes('withDraftTables('), 'toPersistedStore writes the table through the single helper')
  assert.equal((src.match(/withDraftTables\(/g) || []).length, 2, 'the two write sites (normal save + shrink reclaim) both call the helper')
  assert.match(pick, /for \(const s of capped\.sessions\)/, 'the table is collected from ALL rows, not just persistable ones')
  assert.match(pick, /const persistable = capped\.sessions\.filter\(\(s\) => Boolean\(s\.sessionDir \|\| s\.folderName\)\)/, 'the §1 persistable guard is untouched')
  assert.match(src, /const drafts = normalizeDrafts\(parsed\._drafts\)/, 'loadSessions reads the table back')
  assert.match(src, /if \(drafts\) out\._drafts = drafts/, 'and hands it back on the loaded store')
})

// ══════════════════════════════════════════════════════════════════════════════
// QA-1026 lane G — a `+` placeholder's draft was written but never read back.
//
// Defect (measured on a genuine packaged asar, `Page.reload`):
//   click `+` → type "WINPKG_DRAFT3" → 1.8 s (past the 400 ms debounce) → reload
//   ⇒ `DRAFT_AFTER_RELOAD ""`.
// The composer at that point belongs to a never-sent placeholder, so the draft
// has no row to ride in (§1 keeps such rows out of `sessions[]`); it lands in the
// §9 side table as `_drafts[<uuid>]`. Boot only ever read `_drafts[MAIN_CHAT_ID]`,
// so every non-main entry was written and then silently dropped. Nothing here
// ever branched on `app.isPackaged`/asar — the same loss reproduced from `out/`
// over plain `file://` — so the fix is in the shared boot path.
// ══════════════════════════════════════════════════════════════════════════════
const NEW_SID = '0f0e7c1a-4b3d-4e55-9a10-6de4f0b1c2aa'

/** Persist `store` then run the REAL boot path over the written bytes. */
function bootFrom(store) {
  globalThis.localStorage.clear()
  storage.saveSessions(store)
  const raw = rawJson()
  const loaded = storage.loadSessions()
  const boot = createInitialState()
  return { raw, loaded, boot }
}

check('G1. a `+` placeholder draft (never-sent row, no disk identity) survives a reload', () => {
  // Exactly what the packaged probe left on disk: activeSessionId is the fresh
  // placeholder id, and only the §9 side table carries its unsent text.
  const placeholder = mkRow(NEW_SID, { title: 'New chat', draftText: 'WINPKG_DRAFT3' })
  const mainRow = mkRow(MAIN_CHAT_ID, { title: 'Fatiao', draftText: '' })
  const { raw, loaded, boot } = bootFrom(mkStore([placeholder, mainRow], NEW_SID))

  // The write side already carried the text; assert it so a regression there is local.
  assert.equal(raw._drafts[NEW_SID], 'WINPKG_DRAFT3', 'side table carries the placeholder draft')
  assert.equal(raw._draftActive, NEW_SID, 'and records WHICH rowless draft is live')
  // §1 is untouched: a never-sent placeholder is still NOT a history row.
  assert.equal(raw.sessions.some((s) => s.id === NEW_SID), false, '§1 guard intact: no placeholder row persisted')
  assert.equal(loaded._draftActive, NEW_SID, 'loadSessions hands the live marker back')

  // Boot lands on the main chat (§3 A2) — the view a reload actually shows — so
  // that is where the orphan draft must be adopted, or the reload looks empty.
  assert.equal(boot.activeSessionId, MAIN_CHAT_ID, 'boot still lands on the main chat')
  assert.equal(rowOf(boot, MAIN_CHAT_ID).draftText, 'WINPKG_DRAFT3', 'the `+` draft is restored into the booted composer')
  // …without inventing a row for the placeholder id (a deleted session must not return).
  assert.equal(rowOf(boot, NEW_SID), undefined, 'the placeholder id never becomes a row')
  assert.equal(boot.sessions.filter((s) => s.id === NEW_SID).length, 0, 'and appears nowhere in the list')
})

check('G2. boot adopts the _draftActive draft, and BOTH table entries survive the write', () => {
  // Both drafts exist: main was typed earlier, then the user hit `+` and typed
  // again. Boot shows ONE composer, so the precedence is `_draftActive` — the id
  // the user was actually sitting in when the payload was written. The other copy
  // is not destroyed: it stays in the side table (QA-1027 L2b).
  const placeholder = mkRow(NEW_SID, { title: 'New chat', draftText: 'ORPHAN_TEXT' })
  const mainRow = mkRow(MAIN_CHAT_ID, { title: 'Fatiao', draftText: 'MAIN_TEXT' })
  const { raw, boot } = bootFrom(mkStore([placeholder, mainRow], NEW_SID))
  assert.equal(raw._drafts[MAIN_CHAT_ID], 'MAIN_TEXT', 'both drafts are in the table')
  assert.equal(raw._drafts[NEW_SID], 'ORPHAN_TEXT', 'both drafts are in the table')
  assert.equal(rowOf(boot, MAIN_CHAT_ID).draftText, 'ORPHAN_TEXT', 'the draft _draftActive named is the one restored')
  // …and the boot save keeps both entries instead of writing the loser away.
  storage.saveSessions(boot)
  const after = rawJson()
  assert.equal(after._drafts[MAIN_CHAT_ID], 'MAIN_TEXT', 'the main chat own draft is still in the table after the boot save')
  assert.equal(after._drafts[NEW_SID], 'ORPHAN_TEXT', 'the adopted draft is still in the table after the boot save')
  assert.equal(after._draftActive, NEW_SID, 'and the marker keeps naming the adopted one (no flip-flop on the next reload)')
})

check('G3. a persistable active row names itself as _draftActive, and boot still does NOT duplicate it', () => {
  // A persisted row carries its own draftText in `sessions[]`, but the pointer is
  // about the COMPOSER the user is typing in (QA-1027 REWORK 3): a row active with
  // a draft is what is on screen now, so it must name itself. Boot's orphan adoption
  // only fires for ids with NO row, so this cannot duplicate one draft across two
  // sessions — that was this case's original concern, asserted at the bottom.
  const folderRow = mkRow('s1', { sessionDir: 'sessions/20260101', folderName: 's1', draftText: 'own draft' })
  const mainRow = mkRow(MAIN_CHAT_ID, { title: 'Fatiao', draftText: '' })
  const { raw, loaded, boot } = bootFrom(mkStore([folderRow, mainRow], 's1'))
  assert.equal(raw._draftActive, 's1', 'the persistable row the user is typing in is the live composer')
  assert.equal(loaded._draftActive, 's1', 'and the pointer reads back')
  assert.equal(rowOf(boot, 's1').draftText, 'own draft', 'the folder row keeps its own draft')
  assert.equal(rowOf(boot, MAIN_CHAT_ID).draftText, '', 'and the main chat composer stays empty (no duplication)')
})

check('G4. deleting the `+` placeholder clears its draft — a reload cannot resurrect it', () => {
  // Real sequence: type in the `+` placeholder, delete it, reload. `Page.reload`
  // fires `beforeunload`, which SessionContext flushes with `saveSessions(storeRef)`
  // (the post-delete state), so the table AND the marker are gone before boot runs.
  // Modelled here by saving after the reducer's delete, which is what that flush does.
  const placeholder = mkRow(NEW_SID, { title: 'New chat', draftText: 'text of a deleted session' })
  const mainRow = mkRow(MAIN_CHAT_ID, { title: 'Fatiao', draftText: '' })
  const drafted = mkStore([placeholder, mainRow], NEW_SID)
  globalThis.localStorage.clear()
  storage.saveSessions(drafted)
  assert.equal(rawJson()._draftActive, NEW_SID, 'fixture premise: the live marker was written while drafting')

  // `session/delete` drops the row and re-selects a neighbour (SessionContext.tsx).
  const deleted = { version: 1, activeSessionId: MAIN_CHAT_ID, sessions: [mainRow] }
  storage.saveSessions(deleted)
  const raw = rawJson()
  assert.equal(raw._drafts, undefined, 'the deleted session\'s draft leaves the table')
  assert.equal(raw._draftActive, undefined, 'and so does the live marker')

  const boot = createInitialState()
  assert.equal(rowOf(boot, NEW_SID), undefined, 'no row is resurrected')
  assert.equal(boot.sessions.map((s) => s.id).join(','), MAIN_CHAT_ID, 'only the main chat row exists')
  assert.equal(rowOf(boot, MAIN_CHAT_ID).draftText, '', 'the deleted draft does not reappear in the main composer')
})

check('G4b. a stale marker for a rowless id is adopted, but the displaced entry is retained', () => {
  // Defence in depth for a hand-edited / partially-written payload: the marker
  // only ever names an id that has a non-blank entry in the table (loadSessions
  // validates it), so it is adopted like any other `+` draft (QA-1027 L2b) — and
  // the copy it displaces is not written away.
  globalThis.localStorage.clear()
  globalThis.localStorage.setItem(KEY, JSON.stringify({
    version: 1,
    activeSessionId: MAIN_CHAT_ID,
    sessions: [mkRow(MAIN_CHAT_ID, { title: 'Fatiao', draftText: 'MAIN_TEXT' })],
    _shrink: 1,
    _cacheVersion: storage.CACHE_VERSION,
    _drafts: { 'deleted-session': 'stale text', [MAIN_CHAT_ID]: 'MAIN_TEXT' },
    _draftActive: 'deleted-session',
  }))
  const boot = createInitialState()
  assert.equal(rowOf(boot, 'deleted-session'), undefined, 'still no row')
  assert.equal(rowOf(boot, MAIN_CHAT_ID).draftText, 'stale text', 'the marker id is what boot shows')
  storage.saveSessions(boot)
  const after = rawJson()
  assert.equal(after._drafts['deleted-session'], 'stale text', 'and its entry is retained')
  assert.equal(after._drafts[MAIN_CHAT_ID], 'MAIN_TEXT', 'the displaced main chat draft is still there')
})

check('G5. a `_draftActive` naming a missing/blank table entry is ignored', () => {
  globalThis.localStorage.clear()
  globalThis.localStorage.setItem(KEY, JSON.stringify({
    version: 1,
    activeSessionId: MAIN_CHAT_ID,
    sessions: [mkRow(MAIN_CHAT_ID, { title: 'Fatiao', draftText: '' })],
    _shrink: 1,
    _cacheVersion: storage.CACHE_VERSION,
    _drafts: { [NEW_SID]: '   \n\t ' },
    _draftActive: NEW_SID,
  }))
  const loaded = storage.loadSessions()
  assert.equal(loaded._drafts, undefined, 'a whitespace-only entry is not a draft')
  assert.equal(loaded._draftActive, undefined, 'so the marker that pointed at it is dropped too')
  assert.equal(rowOf(createInitialState(), MAIN_CHAT_ID).draftText, '', 'boot composer starts empty')
})

check('G6. no asar/packaged condition exists anywhere on the draft path', () => {
  // The reported defect was attributed to `app.asar`, but nothing in the draft
  // path may branch on packaging: the same loss reproduced from `out/` over plain
  // `file://`. Pin that, so a future "fix" cannot paper over an asar-only theory
  // by special-casing the packaged build.
  const files = {
    'state/storage.ts': readFileSync(join(here, 'storage.ts'), 'utf8'),
    'state/SessionContext.tsx': readFileSync(join(here, 'SessionContext.tsx'), 'utf8'),
    'chat/NewTaskPage.tsx': readFileSync(join(here, '..', 'chat', 'NewTaskPage.tsx'), 'utf8'),
    'chat/ChatComposer.tsx': readFileSync(join(here, '..', 'chat', 'ChatComposer.tsx'), 'utf8'),
  }
  const banned = [
    /process\.defaultApp/, /app\.isPackaged/, /getAppPath\s*\(/, /asar/i,
    /location\.protocol/, /startsWith\(\s*['"]file:/, /import\.meta\.url[^\n]*asar/,
  ]
  for (const [name, src] of Object.entries(files)) {
    const code = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/[^\n]*/gm, '$1')
    for (const re of banned) {
      assert.equal(re.test(code), false, `${name} must not branch on ${re} (the draft path is origin-independent)`)
    }
  }
})

if (failures) {
  console.error(`\nmainChatDraft.selfcheck: ${failures} FAILED`)
  process.exit(1)
}
console.log('\nmainChatDraft.selfcheck: ALL PASSED')
