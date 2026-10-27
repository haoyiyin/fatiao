#!/usr/bin/env node
/**
 * draftShrinkKeepsActive.selfcheck.mjs — QA-1027 L2c「shrink-migration 写回丢
 * `_draftActive`」。
 *
 * 实测缺陷：`storage.ts` 的 slim 重写（旧载荷里还有 messages ⇒ 首次启动会立刻
 * 回收配额并把瘦身载荷写回）只带 `_drafts`，没有 `_draftActive`。于是「命中一次
 * shrink 迁移的启动」会把刚读出来的 `+` 草稿指针抹掉 —— 下一次 boot 就不再 adopt
 * 那份草稿，用户屏幕上原本能看到的文本消失。
 *
 * 契约：
 *   A. 命中 shrink 迁移的写回载荷里 `_drafts` 与 `_draftActive` 都在（且字节一致）；
 *   B. 同一个 helper 承载两处写点（普通保存 + slim 回收），slim 字面量里不再手抄
 *      字段表 —— 这正是「只改一处」那种漏字段的成因。
 *
 * 负向对照（已做，见 lane L2 报告）：把 helper 里的 `payload._draftActive = live`
 * 注释掉 ⇒ A 变红；把 slim 的 `withDraftTables(...)` 换回手写 `_drafts` ⇒ B 变红。
 *
 * Run: node --import tsx apps/desktop/src/renderer/src/state/draftShrinkKeepsActive.selfcheck.mjs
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
const ORPHAN_ID = 'e05745e6-1111-4222-8333-444455556666'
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

/** The pre-S1 dump shape: rows still carry a chat body, so the first load migrates
 *  and immediately rewrites the payload in slim form. */
function seedLegacyPayload() {
  globalThis.localStorage.clear()
  storage.__testOnly.resetDraftCarry()
  globalThis.localStorage.setItem(
    KEY,
    JSON.stringify({
      version: 1,
      activeSessionId: ORPHAN_ID,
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
      _drafts: { [ORPHAN_ID]: ORPHAN_DRAFT },
      _draftActive: ORPHAN_ID,
    }),
  )
}

check('A. the shrink-migration reclaim write keeps _drafts AND _draftActive', () => {
  seedLegacyPayload()
  const before = JSON.parse(globalThis.localStorage.getItem(KEY))
  assert.equal(before._shrink, undefined, 'fixture premise: the dump predates S1, so the load migrates and rewrites')

  const loaded = storage.loadSessions()
  assert.ok(loaded, 'the legacy dump still loads')
  const after = JSON.parse(globalThis.localStorage.getItem(KEY))
  assert.equal(after._shrink, storage.__testOnly.S1_SHRINK_VERSION, 'the payload was rewritten slim')
  assert.equal(after.sessions[0].messages.length, 0, 'and messages were reclaimed')
  assert.equal(after._drafts?.[ORPHAN_ID], ORPHAN_DRAFT, 'the reclaim write carries the draft table')
  assert.equal(after._draftActive, ORPHAN_ID, 'and the live pointer (slim used to drop this)')
  assert.equal(loaded._draftActive, ORPHAN_ID, 'the loaded store still reports the adopted draft')
})

check('B. both write sites converge on ONE helper (no hand-copied field list)', () => {
  const src = readFileSync(join(here, 'storage.ts'), 'utf8')
  assert.equal(
    (src.match(/withDraftTables\(/g) || []).length,
    2,
    'normal save + shrink reclaim both call withDraftTables(...)',
  )
  const slimStart = src.indexOf('const slim: PersistedStore = {')
  const slimSet = src.indexOf('localStorage.setItem(', slimStart)
  assert.ok(slimStart > 0 && slimSet > slimStart, 'the shrink reclaim write is discoverable')
  const slimLiteral = src.slice(slimStart, src.indexOf('}', src.indexOf('_shrink: S1_SHRINK_VERSION', slimStart)))
  assert.equal(/_drafts:/.test(slimLiteral), false, 'the slim literal no longer hand-lists the table')
  assert.equal(/_draftActive:/.test(slimLiteral), false, 'nor the pointer')
  assert.ok(
    /localStorage\.setItem\(\s*STORAGE_KEY_SESSIONS,\s*JSON\.stringify\(withDraftTables\(slim,/.test(src.slice(slimSet - 40, slimSet + 260)),
    'the slim payload goes through withDraftTables(...)',
  )
})

console.log(failures === 0 ? '\nall draft-shrink checks passed' : `\n${failures} failed`)
process.exit(failures === 0 ? 0 : 1)
