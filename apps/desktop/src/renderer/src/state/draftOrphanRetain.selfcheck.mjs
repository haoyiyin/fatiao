#!/usr/bin/env node
/**
 * draftOrphanRetain.selfcheck.mjs — QA-1027 L2b「`+` 占位草稿被静默丢弃」。
 *
 * 实测（Win x64 打包版）：主 chat 有 MAINDRAFT_S3，点 `+` 输入 ORPHAN_S3 ⇒ store 里
 * `_drafts['e05745e6-…'] = 'ORPHAN_S3'`、`_draftActive = 'e05745e6-…'`；**reload 后
 * 该 key 完全消失**。根因两条，都在这条门里被钉住：
 *   · boot 的 `bootDraft = mainChatDraft || orphanDraft` 让主 chat 抢占之后，另一份
 *     文本既不在 composer（只有一个 composer）也不在 `_drafts`（下一份载荷完全由行
 *     投影出来，没有行的 id 就被写没了）；
 *   · `toPersistedStore` 的 liveDraftId 只认 active 那一份，adopt 出来的指针不写回。
 *
 * 契约（本条门的 A–D）：
 *   A. boot 采纳 `_draftActive` 指向的那份 —— 屏幕上原本能看到的文本 reload 后仍可见；
 *   B. 一次 boot+save 之后 `_drafts` 里**两份都在**（被吞掉的那份不许被写没）；
 *   C. `_draftActive` 仍指向被采纳的那一份 ⇒ 下一次 reload 不会在两份之间来回翻；
 *   D. 表结构不进 reducer state（`_drafts`/`_draftActive` 不是会话数据）。
 *
 * 负向对照（已做，见 lane L2 报告）：注释掉 `SessionContext.tsx` 的
 * `carryDrafts(loaded._drafts, adoptedDraftId)` ⇒ B/C 变红；把 `bootDraft` 改回
 * `mainChatDraft || orphanDraft` ⇒ A 变红。
 *
 * Run (plain node — uses registerHooks + esbuild for the JSX file, same harness as
 * state/mainChatDraft.selfcheck.mjs):
 *   node apps/desktop/src/renderer/src/state/draftOrphanRetain.selfcheck.mjs
 */

import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { readFileSync } from 'node:fs'
import { pathToFileURL, fileURLToPath } from 'node:url'
import { dirname, join, resolve } from 'node:path'
import { transformSync } from 'esbuild'

const here = dirname(fileURLToPath(import.meta.url))
// state → src → renderer → src → desktop → apps → 仓根，共 6 层（同 mainChatDraft 先例）。
const WORKTREE_SHARED = resolve(here, '../../../../../../packages/shared/src/index.ts')
const JSX_FILES = new Set([join(here, 'SessionContext.tsx')])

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
    if (specifier === '@fatiao/shared') return nextResolve(pathToFileURL(WORKTREE_SHARED).href, context)
    if ((specifier.startsWith('./') || specifier.startsWith('../')) && !/\.(ts|tsx|mjs|cjs|js|json)$/.test(specifier)) {
      const parent = context.parentURL || ''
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

const KEY = 'fatiao.sessions.v1' // storage.ts keeps STORAGE_KEY_SESSIONS module-private
const ORPHAN_ID = 'e05745e6-1111-4222-8333-444455556666'
const MAIN_DRAFT = 'MAINDRAFT_S3'
const ORPHAN_DRAFT = 'ORPHAN_S3 中文草稿\nsecond line'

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
const rowOf = (store, id) => store.sessions.find((s) => s.id === id)

/** The exact payload the QA run left on disk: main chat owns a draft the composer
 *  is NOT showing, the `+` placeholder owns the one it IS showing. */
function seedPayload() {
  globalThis.localStorage.clear()
  storage.__testOnly.resetDraftCarry()
  globalThis.localStorage.setItem(
    KEY,
    JSON.stringify({
      version: 1,
      activeSessionId: MAIN_CHAT_ID,
      // 主 chat 行没有磁盘身份（全新数据根）⇒ §1 的 persistable 会把它整行丢掉，
      // 它的草稿只能靠 `_drafts` 走。
      sessions: [mkRow(MAIN_CHAT_ID, { title: 'Fatiao' })],
      _shrink: storage.__testOnly.S1_SHRINK_VERSION,
      _cacheVersion: storage.CACHE_VERSION,
      _drafts: { [MAIN_CHAT_ID]: MAIN_DRAFT, [ORPHAN_ID]: ORPHAN_DRAFT },
      _draftActive: ORPHAN_ID,
    }),
  )
}

// ── A. boot 采纳 `_draftActive` 指向的那份 ──
let boot
check('A. boot adopts the _draftActive draft (the text the user was looking at)', () => {
  seedPayload()
  boot = createInitialState()
  const main = rowOf(boot, MAIN_CHAT_ID)
  assert.ok(main, 'boot still has the main chat row (the only composer)')
  assert.equal(main.draftText, ORPHAN_DRAFT, 'the composer shows the draft _draftActive named, not the main chat own draft')
  assert.equal(boot.activeSessionId, MAIN_CHAT_ID, 'boot still lands on the main chat (design §7-14)')
})

// ── B. boot+save ⇒ `_drafts` 里两份都在 ──
check('B. the boot save keeps BOTH table entries (the loser is not written away)', () => {
  storage.saveSessions(boot)
  const raw = JSON.parse(globalThis.localStorage.getItem(KEY))
  assert.equal(raw._drafts?.[ORPHAN_ID], ORPHAN_DRAFT, 'the `+` placeholder draft survives the boot save')
  assert.equal(raw._drafts?.[MAIN_CHAT_ID], MAIN_DRAFT, 'and the main chat own draft is still there (it is not shown, but not destroyed)')
})

// ── C. `_draftActive` 写回 ⇒ 下一次 reload 采纳同一份 ──
check('C. _draftActive is written back, so the next reload adopts the same draft', () => {
  const raw = JSON.parse(globalThis.localStorage.getItem(KEY))
  assert.equal(raw._draftActive, ORPHAN_ID, 'the adopted id is persisted, not recomputed from the active session')
  // 第二次 reload：屏幕上看到的那份文本不许翻面。
  const boot2 = createInitialState()
  assert.equal(rowOf(boot2, MAIN_CHAT_ID).draftText, ORPHAN_DRAFT, 'reload #2 still shows the same on-screen text')
  storage.saveSessions(boot2)
  const raw2 = JSON.parse(globalThis.localStorage.getItem(KEY))
  assert.equal(raw2._drafts?.[MAIN_CHAT_ID], MAIN_DRAFT, 'both entries still present after the second write')
  assert.equal(raw2._drafts?.[ORPHAN_ID], ORPHAN_DRAFT, 'both entries still present after the second write (orphan)')
})

// ── D. 表不进 reducer state ──
check('D. the draft carrier never rides along in the reducer state', () => {
  seedPayload()
  const s = createInitialState()
  assert.equal('_drafts' in s, false, '_drafts is not session data')
  assert.equal('_draftActive' in s, false, '_draftActive is not session data')
})

// ── E. 发出去以后不许再复活（L2a 的存储侧那一半）──
check('E. sending the adopted draft retires both carried copies', () => {
  seedPayload()
  const s = createInitialState()
  const main = rowOf(s, MAIN_CHAT_ID)
  // 模拟 ChatComposer.send()：清空行 + 退役 carry（dropCarriedDraft + clearAdoptedDraft）。
  const cleared = {
    ...s,
    sessions: s.sessions.map((x) => (x.id === MAIN_CHAT_ID ? { ...x, draftText: '' } : x)),
  }
  storage.dropCarriedDraft(MAIN_CHAT_ID)
  storage.clearAdoptedDraft()
  assert.equal(main.draftText, ORPHAN_DRAFT, 'fixture premise: the composer held the adopted draft')
  storage.saveSessions(cleared)
  const raw = JSON.parse(globalThis.localStorage.getItem(KEY))
  assert.equal('_drafts' in raw, false, 'after the send the payload carries no draft at all (no resurrection)')
  assert.equal('_draftActive' in raw, false, 'and no stale pointer')
})

console.log(failures === 0 ? '\nall draft-orphan checks passed' : `\n${failures} failed`)
process.exit(failures === 0 ? 0 : 1)
