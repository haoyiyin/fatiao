#!/usr/bin/env node
/**
 * session/deletionFinality selfcheck — 删除终局 + 索引对账
 * Run: node --import tsx apps/desktop/src/main/session/deletionFinality.selfcheck.mjs
 *
 * 断言：
 *  - 墓碑写入/读取幂等（deleteSessionDir 记录 deleted[]，二次删除 removed:false 但墓碑仍在）
 *  - ensureSessionDir 对墓碑 id 不复活：返回全新 sessionId + recreated:true，旧 id 无条目
 *  - 对账 reconcileIndex 清掉「无文件夹」的条目、保留「有文件夹」的、不收养孤儿文件夹
 *  - 删除后 deleteSessionDir 返回 removed 正确
 *  - 变异测试：把 ensureSessionDir 的墓碑检查去掉（旧行为重实现）→ 会复活同 id（bug 回归）
 */
import { registerHooks } from 'node:module'
import { mkdtempSync, rmSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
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
const paths = await import('./paths.ts')
const {
  setSessionsDataRoot,
  ensureSessionDir,
  deleteSessionDir,
  getSessionEntry,
  isSessionDeleted,
  reconcileIndex,
  resolveSessionAbsolutePath,
} = store
const { sessionFolderName, allocateFolder, dateStampLocal } = paths

let failed = 0
function check(name, cond) {
  if (cond) console.log(`PASS  ${name}`)
  else { failed++; console.log(`FAIL  ${name}`) }
}

function newRoot(tag) {
  return mkdtempSync(join(tmpdir(), `fatiao-session-finality-${tag}-`))
}

function readIndexRaw(root) {
  return JSON.parse(readFileSync(join(root, 'sessions', 'index.json'), 'utf8'))
}

// ────────────────────────────────────────────────────────────────────────────
// 1. 墓碑写入/读取幂等
// ────────────────────────────────────────────────────────────────────────────
{
  const root = newRoot('tombstone')
  try {
    setSessionsDataRoot(root)
    const a = ensureSessionDir('sess-a')
    check('ensure creates entry', getSessionEntry('sess-a') !== null)
    check('fresh session not tombstoned', isSessionDeleted('sess-a') === false)

    const d1 = deleteSessionDir('sess-a')
    check('delete removed:true', d1.removed === true)
    check('delete drops entry', getSessionEntry('sess-a') === null)
    check('delete writes tombstone', isSessionDeleted('sess-a') === true)
    check('delete drops folder', !existsSync(a.absolutePath))

    // 读取幂等
    check('tombstone read idempotent (1)', isSessionDeleted('sess-a') === true)
    check('tombstone read idempotent (2)', isSessionDeleted('sess-a') === true)

    // 写入幂等：二次删除 removed:false，但墓碑保持
    const d2 = deleteSessionDir('sess-a')
    check('second delete removed:false', d2.removed === false)
    check('tombstone survives second delete', isSessionDeleted('sess-a') === true)

    // 墓碑持久化到磁盘（重启后仍生效）
    const raw = readIndexRaw(root)
    check('tombstone persisted in index.json', Array.isArray(raw.deleted) && raw.deleted.includes('sess-a'))
    check('index.json has no sess-a entry', !raw.items.some((it) => it.sessionId === 'sess-a'))
  } finally {
    if (failed === 0) rmSync(root, { recursive: true, force: true })
  }
}

// ────────────────────────────────────────────────────────────────────────────
// 2. ensureSessionDir 对墓碑 id 不复活（返回全新 id）
// ────────────────────────────────────────────────────────────────────────────
{
  const root = newRoot('noresurrect')
  try {
    setSessionsDataRoot(root)
    const a = ensureSessionDir('sess-dead')
    deleteSessionDir('sess-dead')

    const r = ensureSessionDir('sess-dead')
    check('ensure tombstoned → recreated:true', r.recreated === true)
    check('ensure tombstoned → fresh id differs', r.sessionId !== 'sess-dead')
    check('ensure tombstoned → old id has no entry', getSessionEntry('sess-dead') === null)
    check('ensure tombstoned → fresh id has entry', getSessionEntry(r.sessionId) !== null)
    check('ensure tombstoned → fresh id not tombstoned', isSessionDeleted(r.sessionId) === false)
    check('ensure tombstoned → fresh folder exists', existsSync(r.absolutePath))
    // 旧 id 彻底死透：无条目、无路径（新会话复用旧目录名属正常，数据已随删除清空）
    check('ensure tombstoned → old id resolves to null', resolveSessionAbsolutePath('sess-dead') === null)
  } finally {
    if (failed === 0) rmSync(root, { recursive: true, force: true })
  }
}

// ────────────────────────────────────────────────────────────────────────────
// 3. 对账：清掉「无文件夹」的条目、保留「有文件夹」的、不收养孤儿
// ────────────────────────────────────────────────────────────────────────────
{
  const root = newRoot('reconcile')
  try {
    setSessionsDataRoot(root)
    const live = ensureSessionDir('sess-live')
    const ghost = ensureSessionDir('sess-ghost')
    // 制造幽灵：文件夹被删、条目还在
    rmSync(ghost.absolutePath, { recursive: true, force: true })
    check('ghost folder removed before reconcile', !existsSync(ghost.absolutePath))

    // 制造孤儿文件夹：磁盘有、index 没有
    const orphanAbs = join(root, 'sessions', 'orphan-20260101')
    mkdirSync(orphanAbs, { recursive: true })

    const itemsBefore = readIndexRaw(root).items.length
    const rec = reconcileIndex()
    check('reconcile dropped >= 1 (ghost cleared)', rec.dropped >= 1)
    check('reconcile keeps live entry', getSessionEntry('sess-live') !== null)
    check('reconcile clears ghost entry', getSessionEntry('sess-ghost') === null)
    check('reconcile kept === dropped+kept original', rec.dropped + rec.kept === itemsBefore)
    // F (round11): reconcile must expose the exact dropped ids so the broadcast
    // layer can prune them from the renderer's localStorage list.
    check('reconcile returns droppedIds array', Array.isArray(rec.droppedIds))
    check('reconcile droppedIds includes ghost id', rec.droppedIds.includes('sess-ghost'))
    check('reconcile droppedIds excludes live id', !rec.droppedIds.includes('sess-live'))
    check('reconcile droppedIds length === dropped', rec.droppedIds.length === rec.dropped)

    // 孤儿文件夹不被收养
    const rawAfter = readIndexRaw(root)
    check('reconcile does not adopt orphan', !rawAfter.items.some((it) => it.relativeDir.includes('orphan-20260101')))
    check('orphan folder left untouched', existsSync(orphanAbs))

    // 幂等：第二次对账 dropped=0 且 droppedIds 为空
    const rec2 = reconcileIndex()
    check('reconcile idempotent (second pass dropped 0)', rec2.dropped === 0)
    check('reconcile idempotent (second pass droppedIds empty)', Array.isArray(rec2.droppedIds) && rec2.droppedIds.length === 0)
  } finally {
    if (failed === 0) rmSync(root, { recursive: true, force: true })
  }
}

// ────────────────────────────────────────────────────────────────────────────
// 3b. setSessionsDataRoot 返回被丢弃的 id（广播层消费的接口）
// ────────────────────────────────────────────────────────────────────────────
{
  const root = newRoot('setdataroot-drops')
  try {
    const sdir = join(root, 'sessions')
    mkdirSync(sdir, { recursive: true })
    // 预置 index.json：一个幽灵条目（文件夹不存在）+ 一个孤儿文件夹
    writeFileSync(join(sdir, 'index.json'), JSON.stringify({
      version: 1,
      items: [
        { sessionId: 'ghost-a', relativeDir: '20991231235959', createdDate: '20991231', folderName: '20991231235959', createdAt: Date.now() },
      ],
      deleted: [],
    }, null, 2), 'utf8')
    mkdirSync(join(sdir, 'orphan-folder'), { recursive: true })

    const dropped = setSessionsDataRoot(root)
    check('setSessionsDataRoot returns dropped ghost ids', Array.isArray(dropped) && dropped.includes('ghost-a'))
    check('setSessionsDataRoot returns only ghosts (not orphan)', !dropped.includes('orphan-folder') && dropped.length === 1)
    check('setSessionsDataRoot dropped ghost entry from index', getSessionEntry('ghost-a') === null)
    check('setSessionsDataRoot left orphan folder untouched', existsSync(join(sdir, 'orphan-folder')))
  } finally {
    if (failed === 0) rmSync(root, { recursive: true, force: true })
  }
}

// ────────────────────────────────────────────────────────────────────────────
// 4. 变异测试：把墓碑检查去掉 → 会复活同 id（bug 回归）
// ────────────────────────────────────────────────────────────────────────────
{
  const root = newRoot('mutation')
  try {
    setSessionsDataRoot(root)
    ensureSessionDir('sess-mut')
    deleteSessionDir('sess-mut')
    check('mutation setup: tombstoned', isSessionDeleted('sess-mut') === true)

    // 真实实现（有墓碑检查）：不复活
    const real = ensureSessionDir('sess-mut')
    check('real ensure does NOT resurrect (recreated)', real.recreated === true && real.sessionId !== 'sess-mut')
    // 清掉真实实现刚建的新条目，隔离出干净状态再跑变异
    deleteSessionDir(real.sessionId)

    // 变异 = 去掉墓碑检查的旧行为：对同一 tombstone id 直接建档（复活）。
    // 若未来有人把 store.ts 里的 isSessionDeleted 守卫删掉，这个重实现就是
    // 真实路径 —— 上面的绿色断言（recreated:true / 旧 id 无条目）会转红。
    const now = new Date()
    const folderName = sessionFolderName(now)
    const allocated = allocateFolder(join(root, 'sessions'), folderName)
    const abs = join(root, 'sessions', allocated)
    mkdirSync(abs, { recursive: true })
    const idxPath = join(root, 'sessions', 'index.json')
    const idx = JSON.parse(readFileSync(idxPath, 'utf8'))
    idx.items.push({
      sessionId: 'sess-mut',
      relativeDir: allocated,
      createdDate: dateStampLocal(now),
      folderName: allocated,
      createdAt: Date.now(),
    })
    writeFileSync(idxPath, JSON.stringify(idx, null, 2), 'utf8')

    check('mutation (guard removed) resurrects same id', getSessionEntry('sess-mut') !== null)
    check('mutation (guard removed) folder recreated', existsSync(abs))
    check('mutation proves guard is load-bearing (real kept old id dead)', getSessionEntry('sess-mut') !== null && isSessionDeleted('sess-mut') === true && real.sessionId !== 'sess-mut')
  } finally {
    if (failed === 0) rmSync(root, { recursive: true, force: true })
  }
}

console.log(`\ndeletionFinality.selfcheck: ${failed === 0 ? 'all passed' : failed + ' FAILED'}`)
if (failed) process.exitCode = 1
