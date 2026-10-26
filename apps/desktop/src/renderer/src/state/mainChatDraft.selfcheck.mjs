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
  assert.ok(pick.includes('_drafts: drafts'), 'toPersistedStore writes the table')
  assert.match(pick, /for \(const s of capped\.sessions\)/, 'the table is collected from ALL rows, not just persistable ones')
  assert.match(pick, /const persistable = capped\.sessions\.filter\(\(s\) => Boolean\(s\.sessionDir \|\| s\.folderName\)\)/, 'the §1 persistable guard is untouched')
  assert.match(src, /const drafts = normalizeDrafts\(parsed\._drafts\)/, 'loadSessions reads the table back')
  assert.match(src, /if \(drafts\) out\._drafts = drafts/, 'and hands it back on the loaded store')
})

if (failures) {
  console.error(`\nmainChatDraft.selfcheck: ${failures} FAILED`)
  process.exit(1)
}
console.log('\nmainChatDraft.selfcheck: ALL PASSED')
