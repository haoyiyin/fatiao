#!/usr/bin/env node
/**
 * mainChatBoot.selfcheck.mjs — spec §3 Lane A 的开机面 / 主 chat 面。
 *
 * run: node --import tsx apps/desktop/src/renderer/src/state/mainChatBoot.selfcheck.mjs
 *
 * 打的是**真代码**（先例：`state/artifactRemove.selfcheck.mjs` 直接 import
 * `SessionContext.tsx`）：
 *   · `createInitialState()` — 真函数，真 `storage.loadSessions()`（localStorage 用内存桩）；
 *   · `reducer` — 真 reducer（`session/delete` 的主 chat 守卫、`session/clearActive`）；
 *   · `capSessions` — 真上限裁剪（主 chat 超上限仍保留）；
 *   · `saveSessions`/`loadSessions` — 真持久化（§3 A5 的 60 条消息实测就跑在这里）；
 *   · `assertSafeSessionId` — 主进程真函数（`src/main/session/paths.ts:52`），
 *     `MAIN_CHAT_ID` 必须过它，否则主 chat 进不了宿主会话面。
 *
 * 断言（spec §3 的 5 条 + 常量面/守卫/上限/持久化）：
 *   1. 空存储 ⇒ 有且只有一条 `main` 行、`activeSessionId === 'main'`。
 *   2. 有历史会话（含一条上次活跃）⇒ 仍 `activeSessionId === 'main'`，`main` 行在最前，
 *      历史行一条不丢（开机回到的不是上次那个 chat，而是主 chat）。
 *   3. `session/delete` 命中 `main` ⇒ 原样返回**同一个引用**。
 *   4. `session/clearActive` 仍可清空（别处仍在用）。
 *   5. 负向对照：`FATIAO_MAINBOOT_MUT=old-boot` 把开机换回旧行为（落 hero、只清选中）
 *      ⇒ 断言 1/2 必须变红。
 *
 *  Mutation knobs（只影响本文件，绝不写回仓库）：
 *   FATIAO_MAINBOOT_MUT=old-boot     开机用旧的 createInitialState 语义 ⇒ 1/2 红
 *   FATIAO_MAINBOOT_MUT=no-delete-guard  `session/delete` 不再守卫主 chat ⇒ 3 红
 *   FATIAO_MAINBOOT_MUT=no-cap-pin       裁剪不再永久保留主 chat ⇒ 5(上限) 红
 */
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { pathToFileURL, fileURLToPath } from 'node:url'
import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'

const MUT = process.env.FATIAO_MAINBOOT_MUT || ''
const here = dirname(fileURLToPath(import.meta.url))

// ── 浏览器桩：storage.ts 只用到 localStorage / document / window ─────────────────────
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

// `@fatiao/shared` 必须打到本 worktree（node_modules 里的软链指向别处），同 artifactRemove 先例。
// state → src → renderer → src → desktop → apps → 仓根，共 6 层。
const WORKTREE_SHARED = resolve(here, '../../../../../../packages/shared/src/index.ts')
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === '@fatiao/shared') return nextResolve(pathToFileURL(WORKTREE_SHARED).href, context)
    return nextResolve(specifier, context)
  },
})

const mainChatMod = await import('./mainChat.ts')
const { MAIN_CHAT_ID, MAIN_CHAT_TITLE, isMainChat, newSessionId } = mainChatMod
const ctx = await import('./SessionContext.tsx')
const { reducer, createInitialState } = ctx
const { capSessions, MAX_SESSIONS, isBackgroundSessionId } = await import('./sessionCap.ts')
const storage = await import('./storage.ts')
const { assertSafeSessionId } = await import('../../../main/session/paths.ts')

const KEY = 'fatiao.sessions.v1'
const raw = () => JSON.parse(globalThis.localStorage.getItem(KEY))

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

const mkRow = (id, updatedAt, extra = {}) => ({
  id,
  title: `t-${id}`,
  createdAt: updatedAt,
  updatedAt,
  // 磁盘身份：没有它 = 未发送草稿，存储层直接不落盘（storage.toPersistedStore）。
  sessionDir: `sessions/2026/${id}`,
  folderName: id,
  messages: [],
  artifacts: [],
  ...extra,
})

/**
 * 负向对照用的**旧**开机语义复刻（spec §3 A2 要替换掉的就是它）：
 * 空存储 → defaultState（active 为 null、列表为空）；
 * 有数据 → 只清选中（`activeSessionId: null`），不插主 chat。
 * `FATIAO_MAINBOOT_MUT=old-boot` 时下面的 boot() 走这里，断言 1/2 必须红。
 */
function oldCreateInitialState() {
  const loaded = storage.loadSessions()
  if (!loaded) return { version: 1, activeSessionId: null, sessions: [] }
  return { ...loaded, activeSessionId: null }
}

/** 真 boot 路径；knob 打开时换成旧语义（这就是「改回旧行为」的开关）。 */
function boot() {
  if (MUT === 'old-boot') return oldCreateInitialState()
  return createInitialState()
}

/** 真 delete 路径；knob 打开时去掉主 chat 守卫（旧行为：照删）。 */
function runDelete(state, sessionId) {
  if (MUT === 'no-delete-guard' && sessionId === MAIN_CHAT_ID) {
    const filtered = state.sessions.filter((s) => s.id !== sessionId)
    return { ...state, sessions: filtered, activeSessionId: state.activeSessionId === sessionId ? (filtered[0]?.id ?? null) : state.activeSessionId }
  }
  return reducer(state, { type: 'session/delete', sessionId })
}

/** 真裁剪路径；knob 打开时按旧语义裁（主 chat 参与 50 条上限，会被挤掉）。 */
function runCap(store) {
  if (MUT !== 'no-cap-pin') return capSessions(store)
  const normals = store.sessions.filter((s) => !isBackgroundSessionId(s.id))
  if (normals.length <= MAX_SESSIONS) return store
  const sorted = [...normals].sort((a, b) => b.updatedAt - a.updatedAt)
  const kept = sorted.slice(0, MAX_SESSIONS)
  return { ...store, sessions: [...kept, ...store.sessions.filter((s) => isBackgroundSessionId(s.id))] }
}

// ── 0. §2.1 常量面 + 主进程 id 安全 ─────────────────────────────────────────────────
check('0a MAIN_CHAT_ID / MAIN_CHAT_TITLE 逐字对齐 spec §2.1', () => {
  assert.equal(MAIN_CHAT_ID, 'main')
  assert.equal(MAIN_CHAT_TITLE, 'Fatiao')
})

check('0b MAIN_CHAT_ID 过主进程真 assertSafeSessionId（paths.ts:52）', () => {
  assert.equal(assertSafeSessionId(MAIN_CHAT_ID), MAIN_CHAT_ID, 'assertSafeSessionId 必须原样返回')
  // 负向对照：真函数确实在门后（带路径分隔符的 id 必须被拒）。
  assert.throws(() => assertSafeSessionId('a/b'), /Invalid session id/, 'the real guard really guards')
  assert.throws(() => assertSafeSessionId('..x'), /Invalid session id/, 'the real guard really guards')
})

check('0c isMainChat 只认主 chat（null/undefined/其它 id 一律 false）', () => {
  assert.equal(isMainChat(MAIN_CHAT_ID), true)
  assert.equal(isMainChat('main2'), false)
  assert.equal(isMainChat(null), false)
  assert.equal(isMainChat(undefined), false)
})

check('0d newSessionId 形状/唯一性，且 SessionContext 不再自带第二份 uuid', () => {
  const a = newSessionId()
  const b = newSessionId()
  assert.notEqual(a, b, '两次取值必须不同')
  assert.match(a, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$|^[0-9]+-[0-9.]+$/, `unexpected id shape: ${a}`)
  assert.equal(assertSafeSessionId(a), a, '新建会话 id 也要过主进程的安全检查')
  const src = readFileSync(join(here, 'SessionContext.tsx'), 'utf8')
  assert.ok(!/const uuid\s*=/.test(src), 'SessionContext.tsx 里不许再留第二份 uuid()')
  assert.ok(!/\buuid\(\)/.test(src), 'SessionContext.tsx 里不许再调用 uuid()')
  assert.match(src, /import \{[^}]*newSessionId[^}]*\} from '\.\/mainChat'/, "SessionContext 必须从 './mainChat' import newSessionId")
})

check('0e mainChat.ts 保持纯（不 import React/antd/i18n/storage）', () => {
  const src = readFileSync(join(here, 'mainChat.ts'), 'utf8')
  assert.ok(!/from 'react'/.test(src), 'mainChat.ts 不许依赖 React')
  assert.ok(!/from 'antd'/.test(src), 'mainChat.ts 不许依赖 antd')
  assert.ok(!/i18n/.test(src), '主 chat 标题不走 locale（产品决定 §0.1），所以不许依赖 i18n')
})

// ── 1. 空存储 ⇒ 唯一一条 main 行 + active=main ───────────────────────────────────────
check('1 empty storage ⇒ exactly one `main` row and activeSessionId === MAIN_CHAT_ID', () => {
  globalThis.localStorage.clear()
  const s = boot()
  assert.equal(s.sessions.length, 1, `列表必须只有主 chat 一条（got ${s.sessions.length}）`)
  assert.equal(s.sessions[0].id, MAIN_CHAT_ID)
  assert.equal(s.sessions.filter((x) => x.id === MAIN_CHAT_ID).length, 1, '有且只有一条 main')
  assert.equal(s.activeSessionId, MAIN_CHAT_ID, `开机必须落在主 chat（got ${JSON.stringify(s.activeSessionId)}）`)
  // makeMainChatRow 的形状（spec A2）：固定标题、auto 权限、空正文/空成果。
  const row = s.sessions[0]
  assert.equal(row.title, MAIN_CHAT_TITLE)
  assert.deepEqual(row.permissionMode, { approvals: 'auto' })
  assert.deepEqual(row.messages, [])
  assert.deepEqual(row.artifacts, [])
  assert.equal(typeof row.createdAt, 'number')
  assert.equal(typeof row.updatedAt, 'number')
})

// ── 1b. 真机回归（R03）：未落盘的 main 行开机必须继承 lastPermissionMode ─────────────
// main chat 在首次发送前没有磁盘会话目录 ⇒ `saveSessions()` 不会把它写进
// `fatiao.sessions.v1`。用户显式选了 skip 后重启，settings 里的 lastPermissionMode
// 还在，makeMainChatRow 必须继承它（覆盖新的 auto 默认），不能把用户悄悄改回 auto。
check('1b saved lastPermissionMode=skip with no persisted main row seeds main chat as skip', () => {
  globalThis.localStorage.clear()
  globalThis.localStorage.setItem(
    'fatiao.settings.v1',
    JSON.stringify({ version: 1, lastPermissionMode: { approvals: 'skip' } }),
  )
  const sessionsRaw = globalThis.localStorage.getItem(KEY)
  assert.equal(sessionsRaw, null, 'precondition: no sessions payload / no main row persisted yet')
  const s = boot()
  assert.equal(s.sessions.length, 1)
  assert.equal(s.sessions[0].id, MAIN_CHAT_ID)
  assert.deepEqual(s.sessions[0].permissionMode, { approvals: 'skip' })
  assert.equal(s.activeSessionId, MAIN_CHAT_ID)
})

// ── 2. 有历史会话 ⇒ 仍落主 chat，main 插到最前，历史不丢 ─────────────────────────────
check('2 loaded history ⇒ main row inserted at FRONT and activeSessionId === MAIN_CHAT_ID', () => {
  globalThis.localStorage.clear()
  // 用真 save 路径种一份「上次打开的是 s-old」的缓存。
  storage.saveSessions({
    version: 1,
    activeSessionId: 's-old',
    sessions: [mkRow('s-a', 300), mkRow('s-old', 200), mkRow('s-b', 100)],
  })
  assert.ok(globalThis.localStorage.getItem(KEY), 'seed must hit the storage layer')
  const s = boot()
  assert.equal(s.activeSessionId, MAIN_CHAT_ID, '开机不恢复上次打开的会话，而是回到主 chat')
  assert.equal(s.sessions[0].id, MAIN_CHAT_ID, 'main 行必须在最前')
  assert.equal(s.sessions.filter((x) => x.id === MAIN_CHAT_ID).length, 1, 'main 行不许重复')
  for (const id of ['s-a', 's-old', 's-b']) {
    assert.ok(s.sessions.some((x) => x.id === id), `历史会话 ${id} 必须一条不丢`)
  }
  // 主 chat 之外的那条上次活跃会话仍在列表里，只是不再是「活跃」的那一条。
  assert.equal(s.sessions.find((x) => x.id === 's-old')?.title, 't-s-old')
})

check('2b loaded history that ALREADY has a main row ⇒ 不重复插入，仍 active=main', () => {
  globalThis.localStorage.clear()
  storage.saveSessions({
    version: 1,
    activeSessionId: MAIN_CHAT_ID,
    sessions: [mkRow(MAIN_CHAT_ID, 500, { title: MAIN_CHAT_TITLE }), mkRow('s-a', 400)],
  })
  const s = boot()
  assert.equal(s.sessions.filter((x) => x.id === MAIN_CHAT_ID).length, 1, '主 chat 行不许被插两次')
  assert.equal(s.activeSessionId, MAIN_CHAT_ID)
  assert.equal(s.sessions.length, 2)
})

// ── 3. session/delete 命中主 chat ⇒ 同一引用 ─────────────────────────────────────────
check('3 session/delete on MAIN_CHAT_ID returns the SAME state reference (main chat is undeletable)', () => {
  globalThis.localStorage.clear()
  const state = boot()
  const next = runDelete(state, MAIN_CHAT_ID)
  assert.strictEqual(next, state, 'reducer 必须原样返回同一个引用（连数组都不能新建）')
  assert.ok(next.sessions.some((s) => s.id === MAIN_CHAT_ID), '主 chat 仍在列表里')
  assert.equal(next.activeSessionId, MAIN_CHAT_ID, '活跃会话没被换掉')
  // 守卫不能过头：普通会话照旧可删。
  const withChat = { ...state, sessions: [state.sessions[0], mkRow('s-x', 1)] }
  const after = reducer(withChat, { type: 'session/delete', sessionId: 's-x' })
  assert.equal(after.sessions.some((s) => s.id === 's-x'), false, '普通会话必须还能删掉')
})

// ── 4. session/clearActive 保留 ──────────────────────────────────────────────────────
check('4 session/clearActive still clears the selection (other call sites depend on it)', () => {
  globalThis.localStorage.clear()
  const state = boot()
  assert.equal(state.activeSessionId, MAIN_CHAT_ID)
  const next = reducer(state, { type: 'session/clearActive' })
  assert.equal(next.activeSessionId, null, 'clearActive 必须还能清空')
  assert.notStrictEqual(next, state, '清空是一次真实变更')
  assert.equal(next.sessions.length, state.sessions.length, '只清选中，列表不动')
})

// ── 5. capSessions 永久保留主 chat（spec A4） ─────────────────────────────────────────
check('5 capSessions keeps MAIN_CHAT_ID past MAX_SESSIONS (pinned first, no user slot spent)', () => {
  const normals = Array.from({ length: MAX_SESSIONS + 10 }, (_, i) => mkRow(`s${i}`, 1000 + i))
  const store = { version: 1, activeSessionId: MAIN_CHAT_ID, sessions: [mkRow(MAIN_CHAT_ID, 1), ...normals] }
  const out = runCap(store)
  assert.ok(out.sessions.some((s) => s.id === MAIN_CHAT_ID), '主 chat 绝不许被列表裁剪掉')
  assert.equal(out.sessions[0].id, MAIN_CHAT_ID, '主 chat 放在 kept 首位（与 active pinning 同手法）')
  assert.equal(out.activeSessionId, MAIN_CHAT_ID, '主 chat 是 active 时不许被 fallback 换掉')
  // 用户会话仍按上限裁：主 chat 不占名额，所以是 MAX_SESSIONS + 1 条。
  assert.equal(out.sessions.filter((s) => !isBackgroundSessionId(s.id)).length, MAX_SESSIONS + 1)
  assert.equal(out.sessions.filter((s) => s.id !== MAIN_CHAT_ID && !isBackgroundSessionId(s.id)).length, MAX_SESSIONS)
})

check('5b capSessions ≤cap with a main row still returns the store by identity', () => {
  const normals = Array.from({ length: MAX_SESSIONS }, (_, i) => mkRow(`s${i}`, 1000 + i))
  const store = { version: 1, activeSessionId: MAIN_CHAT_ID, sessions: [mkRow(MAIN_CHAT_ID, 1), ...normals] }
  assert.strictEqual(runCap(store), store, '没东西可裁时必须返回同一个引用')
})

check('5c 主 chat 超上限时也被持久化（capSessions 在 save 路径上，不丢行）', () => {
  globalThis.localStorage.clear()
  const normals = Array.from({ length: MAX_SESSIONS + 10 }, (_, i) => mkRow(`s${i}`, 1000 + i))
  storage.saveSessions({ version: 1, activeSessionId: MAIN_CHAT_ID, sessions: [mkRow(MAIN_CHAT_ID, 1), ...normals] })
  const persisted = raw()
  assert.ok(persisted.sessions.some((s) => s.id === MAIN_CHAT_ID), '持久化列表里必须有主 chat')
  assert.equal(persisted.activeSessionId, MAIN_CHAT_ID)
})

// ── 6. spec §3 A5 实测：60 条消息的主 chat 只落末页 50 条 + hasMore ───────────────────
check('6 A5 measurement: a 60-message main chat persists _lastPages["main"] with 50 messages + hasMore', () => {
  globalThis.localStorage.clear()
  const messages = Array.from({ length: 60 }, (_, i) => ({
    id: `m${i}`,
    role: i % 2 === 0 ? 'user' : 'assistant',
    content: `turn ${i}`,
    createdAt: 1000 + i,
  }))
  storage.saveSessions({
    version: 1,
    activeSessionId: MAIN_CHAT_ID,
    sessions: [mkRow(MAIN_CHAT_ID, 2000, { title: MAIN_CHAT_TITLE, messages, artifacts: [] })],
  })
  const persisted = raw()
  const page = persisted._lastPages?.[MAIN_CHAT_ID]
  assert.ok(page, '主 chat 必须有一页末页缓存（没有就说明它被持久化层整行丢了）')
  console.log(`  [A5 实测] sessions.length=60 → _lastPages['main'].messages.length=${page.messages.length} hasMore=${page.hasMore} nextBeforeOffset=${page.nextBeforeOffset}`)
  assert.equal(page.messages.length, 50, 'A5: 末页缓存必须正好 50 条（LAST_PAGE_CAP）')
  assert.equal(page.hasMore, true, 'A5: 超过 50 条必须 hasMore=true')
  assert.deepEqual(persisted.sessions.find((s) => s.id === MAIN_CHAT_ID)?.messages, [], 'A5: sessions[].messages 恒为 []（S1）')
  // 读回侧同样按 50 条封顶，主 chat 与普通会话同一条路径。
  const back = storage.loadSessions()
  const row = back?.sessions.find((s) => s.id === MAIN_CHAT_ID)
  assert.equal(row?.messages.length, 50, 'loadSessions 回来也是 50 条')
})

// ── 7. 旧注释/旧行为必须整体换掉（spec A2「替换注释与行为」）────────────────────────
check('7 SessionContext boot no longer clears the selection to null / no longer promises the hero', () => {
  const src = readFileSync(join(here, 'SessionContext.tsx'), 'utf8')
  assert.ok(!/Boot always lands on the "new task" hero/.test(src), '旧的「开机落 hero」注释必须整体替换')
  assert.ok(!/only the selection is cleared/.test(src), '旧的「只清选中」注释必须整体替换')
  assert.match(src, /export function createInitialState\(\): SessionsStore/, 'boot 路径必须导出给本自检')
  // #249：主 chat 不再是一个常量 —— 它是「当前 bot 的主 chat」(`main_<botId>`)，
  // 所以这里钉的是「选中 = bootMainId，且 bootMainId 由 mainChatId(bootBotId) 派生」。
  assert.match(src, /const bootMainId = mainChatId\(bootBotId\)/, 'boot 必须按 bot 派生主 chat id')
  assert.match(src, /activeSessionId: bootMainId/, 'boot 必须把活跃会话定在该 bot 的主 chat')
})

// ── 8. boot 的异步对账不改选中（真机回归：重启后落到了上次那个 chat）───────────────
// `adoptMissingIndexEntries()` 里「本地已有该会话」那条对账 dispatch 原来没带
// `activate: false` ⇒ 每个已知会话都把 activeSessionId 抢一次，最后一个赢，开机
// 于是落在一个随机旧会话上。这里直接打两处 `session/open` 的源码面 + reducer 语义：
// `activate: false` 的 open 不得改选中，缺了就必须红。
check('8 every boot-time session/open carries activate:false (reconcile must not steal the boot selection)', () => {
  const src = readFileSync(join(here, 'SessionContext.tsx'), 'utf8')
  // 先剥注释：注释里出现过 `activate: false` 字样，直接 grep 会被自己的注释骗过。
  const code = src.replace(/^\s*\/\/.*$/gm, '')
  const opens = code.split("type: 'session/open',").slice(1)
  assert.ok(opens.length >= 3, `期望至少 3 处 session/open（reconcile/adopt/transcript），实测 ${opens.length}`)
  const offenders = opens
    .map((chunk, i) => (chunk.replace(/^\s*\/\/.*$/gm, '').slice(0, 400).match(/activate:\s*false/) ? 0 : i + 1))
    .filter(Boolean)
  assert.deepEqual(offenders, [], `这些 session/open 没带 activate:false（会抢开机选中）：#${offenders.join(', #')}`)
})

check('8b reducer honors activate:false (open of a known session keeps the main chat selected)', () => {
  const state = {
    version: 1,
    activeSessionId: MAIN_CHAT_ID,
    sessions: [mkRow(MAIN_CHAT_ID, 3000, { title: MAIN_CHAT_TITLE }), mkRow('old-chat', 2000)],
  }
  const next = reducer(state, {
    type: 'session/open',
    sessionId: 'old-chat',
    messages: [],
    artifacts: [],
    activate: false,
  })
  assert.equal(next.activeSessionId, MAIN_CHAT_ID, 'activate:false 的 open 不许改选中')
  const stolen = reducer(state, { type: 'session/open', sessionId: 'old-chat', messages: [], artifacts: [] })
  assert.equal(stolen.activeSessionId, 'old-chat', '不带 activate:false 的 open 会抢选中（负向对照的语义前提）')
})

// 主 chat 不挂项目文件夹（用户决定 2026-10-24）：选择器整块不渲染，send 时也回
// null，reducer 命中主 chat 直接返回同一 state 引用——三处齐备才算数，漏一处
// 就会出现「选择器没了但历史 projectPath 还在绑」或者「灰掉的框还能被插件改写」。
check('9 reducer drops session/setProjectPath for the main chat (identity, not a copy)', () => {
  const state = {
    version: 1,
    activeSessionId: MAIN_CHAT_ID,
    sessions: [mkRow(MAIN_CHAT_ID, 3000, { title: MAIN_CHAT_TITLE }), mkRow('old-chat', 2000)],
  }
  const next = reducer(state, { type: 'session/setProjectPath', sessionId: MAIN_CHAT_ID, projectPath: '/tmp/proj' })
  assert.equal(next, state, '主 chat 的 setProjectPath 必须原样返回同一个引用')
  const normal = reducer(state, { type: 'session/setProjectPath', sessionId: 'old-chat', projectPath: '/tmp/proj' })
  assert.equal(normal.sessions.find((s) => s.id === 'old-chat').projectPath, '/tmp/proj', '普通会话仍可绑项目（负向对照）')
  assert.equal(normal.sessions.find((s) => s.id === MAIN_CHAT_ID).projectPath, undefined, '顺手不许污染主 chat 行')
})

check('9b ChatComposer hides ProjectSelect for the main chat and sends projectPath null', () => {
  const src = readFileSync(join(here, '../chat/ChatComposer.tsx'), 'utf8')
  const code = src.replace(/^\s*\/\/.*$/gm, '').replace(/<\!--[\s\S]*?-->/g, '')
  assert.match(code, /import \{[^}]*isMainChat[^}]*\} from '\.\.\/state\/mainChat'/, '必须从 state/mainChat import isMainChat')
  // 选择器必须被 `!isMainChat(...)` 条件包住，不能只是 disabled。
  assert.match(code, /!isMainChat\(store\.activeSessionId\)\s*&&\s*\(?\s*<ProjectSelect/, '主 chat 不许渲染 ProjectSelect（disabled 不够）')
  // send 时也必须是 null，否则历史残留能继续绑。
  assert.match(code, /projectPath:\s*isMainChat\(store\.activeSessionId\)\s*\?\s*null\s*:/, '主 chat send 的 projectPath 必须强制 null')
})

console.log(MUT ? `\nmainChatBoot.selfcheck: knob FATIAO_MAINBOOT_MUT=${MUT}` : '\nmainChatBoot.selfcheck: no knob (green run)')
if (failures > 0) {
  console.error(`${failures} assertion(s) failed`)
  process.exit(1)
}
console.log('mainChatBoot.selfcheck: ALL PASSED')
