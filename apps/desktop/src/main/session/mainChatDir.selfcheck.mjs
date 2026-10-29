#!/usr/bin/env node
/**
 * session/mainChatDir selfcheck — 主 chat 固定目录 sessions/main
 * Run: node --import tsx apps/desktop/src/main/session/mainChatDir.selfcheck.mjs
 *
 * 断言（编号与 docs/analysis/main-chat-fixed-dir-plan.md §1 B 一一对应）：
 *  1. ensureSessionDir('main', <首句>) ⇒ relativeDir/folderName 都是 'main'，目录真的
 *     建在 <root>/sessions/main，index.json 行 title = 首句（真读盘）。
 *  2. 第二次调用 ⇒ 同一个 absolutePath，index 只有一条 main 行（不重复 append），
 *     title 仍是第一句（write-once）。
 *  3. 新根上 ensureSessionDir('main')（无 firstMessage）⇒ 目录建好、行 draft:true、
 *     listIndexEntries() 里没有它（草稿不是历史）。
 *  4. 单一 source of truth：MAIN_CHAT_SESSION_ID === renderer 的 MAIN_CHAT_ID，
 *     且 MAIN_CHAT_FOLDER_NAME === MAIN_CHAT_SESSION_ID。
 *  5. 旧时间戳行就地改指向 sessions/main：relativeDir='main'、title/firstMessageAt
 *     清空、draft:true；旧目录与里面的文件原地保留（证明没有迁移/删除）。
 *  6. 改指向后再带 firstMessage 调用 ⇒ title = 新句子，draft 标记消失。
 *  7. 三处清理豁免：(a) pruneEmptySessions (b) sweepDraftSessions
 *     (c) pruneOrphanSessionDirs —— 主会话目录与行都留下。
 *  8. 回归对照：普通会话仍是 14 位时间戳目录，且它的空壳仍会被
 *     pruneOrphanSessionDirs 清掉（豁免没有把整个清理逻辑关掉）。
 *
 * 变异开关（照本仓先例）：`FATIAO_MAINCHAT_DIR_MUT=no-exempt` ⇒ store.ts 跳过三处
 * 豁免（等价旧行为）。预期红：断言 7 的 (a) (b) (c) 三条（普通会话与主 chat 目录
 * 分配那几条仍应绿）。命令：
 *   FATIAO_MAINCHAT_DIR_MUT=no-exempt node --import tsx \
 *     apps/desktop/src/main/session/mainChatDir.selfcheck.mjs
 */
import { registerHooks } from 'node:module'
import { mkdtempSync, rmSync, existsSync, mkdirSync, readFileSync, writeFileSync, utimesSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

const SHARED_INDEX = new URL('../../../../../packages/shared/src/index.ts', import.meta.url).href
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === '@fatiao/shared') return { url: SHARED_INDEX, shortCircuit: true }
    const parent = context.parentURL || ''
    const fromSource = /\.ts$/.test(parent) && !/node_modules/.test(parent)
    if (fromSource && (specifier.startsWith('./') || specifier.startsWith('../')) && !/\.(ts|mjs|cjs|js|json)$/.test(specifier)) {
      return nextResolve(specifier + '.ts', context)
    }
    return nextResolve(specifier, context)
  },
})

const store = await import('./store.ts')
const {
  MAIN_CHAT_SESSION_ID,
  MAIN_CHAT_FOLDER_NAME,
  setSessionsDataRoot,
  ensureSessionDir,
  getSessionEntry,
  listIndexEntries,
  pruneEmptySessions,
  sweepDraftSessions,
  pruneOrphanSessionDirs,
} = store
const rendererState = await import('../../renderer/src/state/mainChat.ts')

let passed = 0
let failed = 0
function check(name, cond) {
  if (cond) {
    passed++
    console.log(`PASS  ${name}`)
  } else {
    failed++
    console.log(`FAIL  ${name}`)
  }
}

function newRoot(tag) {
  return mkdtempSync(join(tmpdir(), `fatiao-mainchat-dir-${tag}-`))
}

function sessionsPath(root, ...rest) {
  return join(root, 'sessions', ...rest)
}

function readIndexRaw(root) {
  return JSON.parse(readFileSync(sessionsPath(root, 'index.json'), 'utf8'))
}

function writeIndexRaw(root, items) {
  mkdirSync(sessionsPath(root), { recursive: true })
  writeFileSync(sessionsPath(root, 'index.json'), JSON.stringify({ version: 1, items, deleted: [] }, null, 2), 'utf8')
}

/** mtime older than PRUNE_MIN_AGE_MS (10 min) — keeps the age gates honest. */
function ageOneHour(abs) {
  const old = new Date(Date.now() - 60 * 60 * 1000)
  utimesSync(abs, old, old)
}

// ────────────────────────────────────────────────────────────────────────────
// 1 + 2. 固定目录 + write-once 标题
// ────────────────────────────────────────────────────────────────────────────
{
  const root = newRoot('fixed')
  try {
    setSessionsDataRoot(root)
    const first = ensureSessionDir(MAIN_CHAT_SESSION_ID, '第一句话')
    const row1 = readIndexRaw(root).items.find((it) => it.sessionId === MAIN_CHAT_SESSION_ID)
    check('1 relativeDir === main', first.relativeDir === 'main')
    check('1 folderName === main', first.folderName === 'main')
    check('1 目录 sessions/main 真实存在', existsSync(sessionsPath(root, 'main')))
    check('1 absolutePath === <root>/sessions/main', first.absolutePath === sessionsPath(root, 'main'))
    check('1 index.json 行 title = 第一句话', row1 && row1.title === '第一句话')
    check('1 行 relativeDir === main', row1 && row1.relativeDir === 'main')

    const second = ensureSessionDir(MAIN_CHAT_SESSION_ID, '第二句话')
    const mainRows = readIndexRaw(root).items.filter((it) => it.sessionId === MAIN_CHAT_SESSION_ID)
    check('2 同一个 absolutePath', second.absolutePath === first.absolutePath)
    check('2 index 只有一条 main 行（不重复 append）', mainRows.length === 1)
    check('2 title 仍是第一句（write-once）', mainRows[0] && mainRows[0].title === '第一句话')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

// ────────────────────────────────────────────────────────────────────────────
// 3. 无 firstMessage ⇒ draft:true 且不是历史
// ────────────────────────────────────────────────────────────────────────────
{
  const root = newRoot('draft')
  try {
    setSessionsDataRoot(root)
    const r = ensureSessionDir(MAIN_CHAT_SESSION_ID)
    const row = readIndexRaw(root).items.find((it) => it.sessionId === MAIN_CHAT_SESSION_ID)
    check('3 目录建好', existsSync(sessionsPath(root, 'main')) && r.relativeDir === 'main')
    check('3 行是 draft:true', row && row.draft === true)
    check('3 行没有 title', row && row.title === undefined)
    check('3 listIndexEntries() 里没有它（不是历史）', !listIndexEntries().some((it) => it.sessionId === MAIN_CHAT_SESSION_ID))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

// ────────────────────────────────────────────────────────────────────────────
// 4. 单一 source of truth（renderer MAIN_CHAT_ID）
// ────────────────────────────────────────────────────────────────────────────
{
  check('4 MAIN_CHAT_SESSION_ID === renderer MAIN_CHAT_ID', MAIN_CHAT_SESSION_ID === rendererState.MAIN_CHAT_ID)
  check('4 MAIN_CHAT_FOLDER_NAME === MAIN_CHAT_SESSION_ID', MAIN_CHAT_FOLDER_NAME === MAIN_CHAT_SESSION_ID)
}

// ────────────────────────────────────────────────────────────────────────────
// 5 + 6. 旧时间戳行就地改指向（不迁移、不删除旧目录）
// ────────────────────────────────────────────────────────────────────────────
{
  const root = newRoot('legacy')
  const legacyRel = '20260101/120000'
  try {
    const legacyAbs = sessionsPath(root, '20260101', '120000')
    mkdirSync(legacyAbs, { recursive: true })
    const legacyFile = join(legacyAbs, 'keep-me.txt')
    writeFileSync(legacyFile, '旧数据不迁移', 'utf8')
    writeIndexRaw(root, [
      {
        sessionId: MAIN_CHAT_SESSION_ID,
        relativeDir: legacyRel,
        createdDate: '20260101',
        folderName: '120000',
        createdAt: Date.UTC(2026, 0, 1, 12, 0, 0),
        title: '旧标题',
        firstMessageAt: 1700000000000,
        draft: false,
      },
    ])

    setSessionsDataRoot(root)
    const before = getSessionEntry(MAIN_CHAT_SESSION_ID)
    check('5 setup: 旧行仍指向时间戳目录', before && before.relativeDir === legacyRel)

    const r = ensureSessionDir(MAIN_CHAT_SESSION_ID)
    const row = getSessionEntry(MAIN_CHAT_SESSION_ID)
    check('5 relativeDir 改成 main', row && row.relativeDir === 'main')
    check('5 title 清空（当全新）', row && row.title === undefined)
    check('5 firstMessageAt 清空', row && row.firstMessageAt === undefined)
    check('5 draft === true', row && row.draft === true)
    check('5 返回 relativeDir/folderName = main', r.relativeDir === 'main' && r.folderName === 'main')
    check('5 旧时间戳目录仍在（不迁移）', existsSync(legacyAbs))
    check('5 旧目录里的文件仍在（不删除）', existsSync(legacyFile))
    check('5 旧目录内容未被改写', readFileSync(legacyFile, 'utf8') === '旧数据不迁移')

    const r2 = ensureSessionDir(MAIN_CHAT_SESSION_ID, '新会话第一句')
    const row2 = getSessionEntry(MAIN_CHAT_SESSION_ID)
    check('6 title 变成新句子', row2 && row2.title === '新会话第一句')
    check('6 draft 字段消失（历史行）', row2 && row2.draft === undefined)
    check('6 仍是 sessions/main', r2.absolutePath === sessionsPath(root, 'main'))
    check('6 index 只有一条 main 行', readIndexRaw(root).items.filter((it) => it.sessionId === MAIN_CHAT_SESSION_ID).length === 1)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

// ────────────────────────────────────────────────────────────────────────────
// 7a. pruneEmptySessions 豁免（无 title / 无 transcript / 11 分钟前）
// ────────────────────────────────────────────────────────────────────────────
{
  const root = newRoot('exempt-empty')
  try {
    setSessionsDataRoot(root)
    mkdirSync(sessionsPath(root, 'main'), { recursive: true })
    writeIndexRaw(root, [
      {
        sessionId: MAIN_CHAT_SESSION_ID,
        relativeDir: 'main',
        createdDate: '20260101',
        folderName: 'main',
        createdAt: Date.now() - 11 * 60 * 1000,
      },
    ])
    const res = pruneEmptySessions()
    check('7a pruneEmptySessions 豁免 main（行还在）', getSessionEntry(MAIN_CHAT_SESSION_ID) !== null)
    check('7a pruneEmptySessions 豁免 main（目录还在）', existsSync(sessionsPath(root, 'main')))
    check('7a main 没有被当成被清对象', !res.pruned.includes(MAIN_CHAT_SESSION_ID))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

// ────────────────────────────────────────────────────────────────────────────
// 7b. sweepDraftSessions 豁免（draft:true）—— 对照组：普通 draft 会被清
// ────────────────────────────────────────────────────────────────────────────
{
  const root = newRoot('exempt-sweep')
  try {
    setSessionsDataRoot(root)
    mkdirSync(sessionsPath(root, 'main'), { recursive: true })
    const plainAbs = sessionsPath(root, '20260101010101')
    mkdirSync(plainAbs, { recursive: true })
    writeIndexRaw(root, [
      {
        sessionId: MAIN_CHAT_SESSION_ID,
        relativeDir: 'main',
        createdDate: '20260101',
        folderName: 'main',
        createdAt: Date.now() - 11 * 60 * 1000,
        draft: true,
      },
      {
        sessionId: 'sess-plain-draft',
        relativeDir: '20260101010101',
        createdDate: '20260101',
        folderName: '20260101010101',
        createdAt: Date.now() - 11 * 60 * 1000,
        draft: true,
      },
    ])
    const res = sweepDraftSessions()
    check('7b sweepDraftSessions 豁免 main（行还在）', getSessionEntry(MAIN_CHAT_SESSION_ID) !== null)
    check('7b sweepDraftSessions 豁免 main（目录还在）', existsSync(sessionsPath(root, 'main')))
    check('7b 对照：普通 draft 仍被清（行消失）', getSessionEntry('sess-plain-draft') === null)
    check('7b 对照：普通 draft 目录仍被删', !existsSync(plainAbs))
    check('7b main 不在被清列表', !res.pruned.includes(MAIN_CHAT_SESSION_ID))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

// ────────────────────────────────────────────────────────────────────────────
// 7c. pruneOrphanSessionDirs 豁免（index 行丢了也不当孤儿）
// ────────────────────────────────────────────────────────────────────────────
{
  const root = newRoot('exempt-orphan')
  try {
    setSessionsDataRoot(root)
    mkdirSync(sessionsPath(root, 'main', 'transcripts'), { recursive: true })
    ageOneHour(sessionsPath(root, 'main'))
    writeIndexRaw(root, [])
    // pruneOrphanSessionDirs 返回被清目录名数组（不是 {pruned}）
    const pruned = pruneOrphanSessionDirs()
    check('7c pruneOrphanSessionDirs 豁免 main（目录还在）', existsSync(sessionsPath(root, 'main')))
    check('7c main 不在被清列表', !pruned.includes('main'))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

// ────────────────────────────────────────────────────────────────────────────
// 8. 回归对照：普通会话仍是时间戳目录，空壳仍被清
// ────────────────────────────────────────────────────────────────────────────
{
  const root = newRoot('normal')
  try {
    setSessionsDataRoot(root)
    const normal = ensureSessionDir('sess-normal', 'x')
    check('8 普通会话 relativeDir 是 14 位时间戳', /^\d{14}$/.test(normal.relativeDir))
    check('8 普通会话 folderName === relativeDir', normal.folderName === normal.relativeDir)
    check('8 普通会话没落进 sessions/main', normal.absolutePath !== sessionsPath(root, 'main'))

    // 让它变成孤儿空壳（index 里没有它），并越过 10 分钟年龄闸
    writeIndexRaw(root, [])
    ageOneHour(normal.absolutePath)
    const pruned = pruneOrphanSessionDirs()
    check('8 普通会话空壳仍被 pruneOrphanSessionDirs 清掉', !existsSync(normal.absolutePath))
    check('8 清掉的是那条时间戳目录', pruned.includes(normal.relativeDir))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

console.log(`\n${passed} passed, ${failed} failed`)
if (failed) process.exitCode = 1
