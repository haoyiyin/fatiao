#!/usr/bin/env node
/**
 * draftCarryPrecedence.selfcheck.mjs — QA-1027 REWORK「L2b 的 carry 表压过更新的文本」
 * （数据丢失类回归）。
 *
 * 实测（父侧对着 `storage.ts` 的 `toPersistedStore` 的探针）：L2b 的
 * `mergedDraftTable` 先把 carry 表整个铺进结果、再只用行去「补空」，而
 * `carryDrafts(loaded._drafts, adoptedDraftId)` 把 boot 快照里的**每一个**条目都放进
 * carry（包括 main）。于是：boot `_drafts = { main: 'A' }` ⇒ carry `{ main: 'A' }` ⇒
 * 用户在同一会话里再打字成 `B` ⇒ 下一次保存写回 `_drafts.main = 'A'`，更新的文本被
 * 静默丢弃，reload 复原成 A。
 *
 * 契约（每条都是本门的 PASS/FAIL 行）：
 *   a. 被采纳的 id：boot 副本 A + 行草稿 B ⇒ 写入 B（**这条就是回归**）；
 *   b. 被采纳的 id：boot 副本 A + 行草稿 ''（composer 已清空）⇒ 不写该 key；
 *   c. 无行的 id：carried ORPHAN、没有行 ⇒ 原样保留，且 `_draftActive` 指着它；
 *   d. 两条同时存在：main 行 B + 无行 orphan ORPHAN ⇒ 两个 key 都对，`_draftActive`
 *      指 orphan；
 *   e. shrink 迁移的回收写回（`loadSessions` 的 slim 路径）走同一条优先级，且确实
 *      经由 `withDraftTables` 而不是自己再拼一遍表；
 *   f. boot 把被采纳的草稿粘进另一个行（主 chat）是**镜像**、不是更新的输入，被顶掉
 *      的那份必须留在表里（L2b 保留语义，mainChatDraft G2/G4b 的契约）；
 *   g. 那条豁免只针对镜像：boot 之后往非采纳行里真打字，仍然赢过 boot 副本。
 *
 * 负向对照（已做，见 L2b 报告）：把 `mergedDraftTable` 的两行循环换回
 * `if (!out[id]) out[id] = text`（carry 先赢）⇒ (a) 变红、(c) 仍绿。
 *
 * Run: node --import tsx apps/desktop/src/renderer/src/state/draftCarryPrecedence.selfcheck.mjs
 */

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))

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

const storage = await import('./storage.ts')

const KEY = 'fatiao.sessions.v1' // module-private in storage.ts
const MAIN = 'main'
const ORPHAN = 'e05745e6-aaaa-4bbb-8ccc-ddddeeeeffff'

const mkSession = (id, extra = {}) => ({
  id,
  title: `title-${id}`,
  createdAt: 1000,
  updatedAt: 2000,
  messages: [],
  artifacts: [],
  mounts: {},
  draftAttachments: [],
  sessionDir: `20260101/${id}`,
  folderName: id,
  draftText: '',
  ...extra,
})
const mkStore = (sessions, active = sessions[0]?.id ?? null) => ({ version: 1, activeSessionId: active, sessions })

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

check('a. newer row draft beats the boot copy for the adopted id', () => {
  globalThis.localStorage.clear()
  storage.__testOnly.resetDraftCarry()
  storage.carryDrafts({ [MAIN]: 'A' }, MAIN)
  const out = storage.__testOnly.toPersistedStore(mkStore([mkSession(MAIN, { draftText: 'B' })], MAIN))
  assert.equal(out._drafts?.[MAIN], 'B', 'a newer draft the user typed into the adopted session wins over the boot copy')
})

check('b. emptying the adopted composer retires the carried copy', () => {
  globalThis.localStorage.clear()
  storage.__testOnly.resetDraftCarry()
  storage.carryDrafts({ [MAIN]: 'A' }, MAIN)
  const out = storage.__testOnly.toPersistedStore(mkStore([mkSession(MAIN, { draftText: '' })], MAIN))
  assert.equal(out._drafts?.[MAIN], undefined, 'no key: the composer emptied it')
  assert.equal(out._draftActive, undefined, 'and no pointer to a non-existent entry')
})

check('c. a rowless carried draft is still carried through the write', () => {
  globalThis.localStorage.clear()
  storage.__testOnly.resetDraftCarry()
  storage.carryDrafts({ [ORPHAN]: 'ORPHAN' }, ORPHAN)
  const out = storage.__testOnly.toPersistedStore(mkStore([], ORPHAN))
  assert.equal(out._drafts?.[ORPHAN], 'ORPHAN', 'the `+` placeholder text survives (the case the carry exists for)')
  assert.equal(out._draftActive, ORPHAN, 'and the pointer names it')
})

check('d. both at once: row wins for main, carry survives for the rowless orphan', () => {
  globalThis.localStorage.clear()
  storage.__testOnly.resetDraftCarry()
  storage.carryDrafts({ [MAIN]: 'A', [ORPHAN]: 'ORPHAN' }, ORPHAN)
  const out = storage.__testOnly.toPersistedStore(mkStore([mkSession(MAIN, { draftText: 'B' })], ORPHAN))
  assert.equal(out._drafts?.[MAIN], 'B', 'row text wins for the id that has a row')
  assert.equal(out._drafts?.[ORPHAN], 'ORPHAN', 'rowless carry kept')
  assert.equal(out._draftActive, ORPHAN, 'the pointer names the orphan, not the row')
})

check('f. the boot adoption paste into another row is NOT newer typing (displaced entry survives)', () => {
  // Boot lands on the main chat and pastes the adopted orphan text into main's
  // composer row. That row's draft is a MIRROR of another id's draft, so it must
  // not overwrite main's own carried entry — otherwise adopting an orphan writes
  // the main draft away (the L2b retention this table exists for).
  globalThis.localStorage.clear()
  storage.__testOnly.resetDraftCarry()
  storage.carryDrafts({ [MAIN]: 'MAIN_TEXT', [ORPHAN]: 'ORPHAN_TEXT' }, ORPHAN)
  const out = storage.__testOnly.toPersistedStore(
    mkStore([mkSession(MAIN, { draftText: 'ORPHAN_TEXT' }), mkSession(ORPHAN, { draftText: 'ORPHAN_TEXT', sessionDir: null, folderName: null })], MAIN),
  )
  assert.equal(out._drafts?.[MAIN], 'MAIN_TEXT', 'the displaced main draft is not overwritten by the adoption paste')
  assert.equal(out._drafts?.[ORPHAN], 'ORPHAN_TEXT', 'and the adopted one is still in the table')
})

check('g. typing into a NON-adopted row after boot still beats its boot copy', () => {
  globalThis.localStorage.clear()
  storage.__testOnly.resetDraftCarry()
  storage.carryDrafts({ [MAIN]: 'MAIN_TEXT', [ORPHAN]: 'ORPHAN_TEXT' }, ORPHAN)
  const out = storage.__testOnly.toPersistedStore(
    mkStore([mkSession(MAIN, { draftText: 'TYPED-LATER' }), mkSession(ORPHAN, { draftText: 'ORPHAN_TEXT' })], MAIN),
  )
  assert.equal(out._drafts?.[MAIN], 'TYPED-LATER', 'the exemption is only for the mirror, not for a blanket carry win')
})

check('e. the shrink-migration reclaim write obeys the same precedence via withDraftTables', () => {
  globalThis.localStorage.clear()
  storage.__testOnly.resetDraftCarry()
  // Pre-S1 dump: rows still carry a chat body, so this load migrates and rewrites slim.
  globalThis.localStorage.setItem(
    KEY,
    JSON.stringify({
      version: 1,
      activeSessionId: 's1',
      sessions: [
        {
          id: 's1',
          title: 'old',
          createdAt: 1,
          updatedAt: 2,
          sessionDir: 'sessions/old',
          folderName: 's1',
          messages: [{ id: 'm1', role: 'user', content: 'hello', createdAt: 1 }],
          artifacts: [],
          mounts: {},
          draftAttachments: [],
          draftText: '',
        },
      ],
      _cacheVersion: storage.CACHE_VERSION,
      _drafts: { s1: 'ROWTEXT' },
      _draftActive: 's1',
    }),
  )
  storage.carryDrafts({ s1: 'STALE-CARRY', [ORPHAN]: 'ORPHAN' }, undefined)
  assert.ok(storage.loadSessions(), 'the legacy dump still loads')
  const after = JSON.parse(globalThis.localStorage.getItem(KEY))
  assert.equal(after._shrink, storage.__testOnly.S1_SHRINK_VERSION, 'fixture premise: the reclaim write happened')
  assert.equal(after._drafts?.s1, 'ROWTEXT', 'row text wins over the stale carry on the slim path too')
  assert.equal(after._drafts?.[ORPHAN], 'ORPHAN', 'and the rowless carry still survives it')
  assert.equal(after._draftActive, 's1', 'the pointer still names a live entry')

  const src = readFileSync(join(here, 'storage.ts'), 'utf8')
  const slimStart = src.indexOf('const slim: PersistedStore = {')
  const slimSet = src.indexOf('localStorage.setItem(', slimStart)
  assert.ok(slimStart > 0 && slimSet > slimStart, 'the shrink reclaim write is discoverable')
  assert.ok(
    /localStorage\.setItem\(\s*STORAGE_KEY_SESSIONS,\s*JSON\.stringify\(withDraftTables\(slim,/.test(src.slice(slimSet - 40, slimSet + 260)),
    'the slim payload goes through withDraftTables(...) instead of re-implementing the table',
  )
})

console.log(failures === 0 ? '\nall draft-carry-precedence checks passed' : `\n${failures} failed`)
process.exit(failures === 0 ? 0 : 1)
