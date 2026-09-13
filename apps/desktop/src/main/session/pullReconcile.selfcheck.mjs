#!/usr/bin/env node
/**
 * session/pullReconcile selfcheck — mount-time pull 对账
 * Run: node --import tsx apps/desktop/src/main/session/pullReconcile.selfcheck.mjs
 *
 * 断言：
 *  - 纯函数 computeSessionPrune（@fatiao/shared）：全部存在→无剔除；部分缺失→只剔缺失的；
 *    活动会话缺失→activeSessionId 被换掉（优先首个非 auto_sess_）；空列表/空返回不炸；重复 id 去重
 *  - main 侧胶水 listExistingSessionIds：磁盘上有文件夹的 id 集合（删除/墓碑/幽灵都不在集合内）
 *  - 变异测试：让「缺失集合恒为空」（exists 判定反转为恒真）→ 真实实现非空的断言必须转红
 *  - 静态广播接线锁（防退化，源码级）：对账结果确实被广播给 renderer
 */
import { registerHooks } from 'node:module'
import { mkdtempSync, rmSync, readFileSync } from 'node:fs'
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

// Pure function imported through the public @fatiao/shared barrel — proves the
// export wiring main relies on (sessionIpc.ts imports it the same way).
const { computeSessionPrune } = await import('@fatiao/shared')
const store = await import('./store.ts')
const {
  setSessionsDataRoot,
  ensureSessionDir,
  deleteSessionDir,
  listExistingSessionIds,
} = store

let failed = 0
function check(name, cond) {
  if (cond) console.log(`PASS  ${name}`)
  else { failed++; console.log(`FAIL  ${name}`) }
}

// ────────────────────────────────────────────────────────────────────────────
// 1. 纯函数 computeSessionPrune
// ────────────────────────────────────────────────────────────────────────────
{
  // 全部存在 → 无剔除，active 不变
  let r = computeSessionPrune(['a', 'b'], 'a', new Set(['a', 'b']))
  check('all exist → no prune', r.missingIds.length === 0)
  check('all exist → active unchanged', r.nextActiveSessionId === 'a')

  // 部分缺失 → 只剔缺失的（保序、去重）
  r = computeSessionPrune(['a', 'ghost', 'b', 'ghost'], 'a', new Set(['a', 'b']))
  check('partial missing → only missing pruned', JSON.stringify(r.missingIds) === JSON.stringify(['ghost']))
  check('partial missing → active unchanged', r.nextActiveSessionId === 'a')

  // 活动会话缺失 → active 被换掉（优先首个非 auto_sess_）
  r = computeSessionPrune(['auto_sess_1', 'ghost', 'normal'], 'ghost', new Set(['auto_sess_1', 'normal']))
  check('active missing → swapped off ghost', r.nextActiveSessionId !== 'ghost')
  check('active missing → prefers normal over auto', r.nextActiveSessionId === 'normal')

  r = computeSessionPrune(['auto_sess_1'], 'auto_sess_1', new Set([]))
  check('active missing + only auto left → null', r.nextActiveSessionId === null)

  // 活动会话缺失且它是列表里唯一被剔的 → 换到首个存活
  r = computeSessionPrune(['a', 'b'], 'a', new Set(['b']))
  check('active missing → swaps to first survivor', r.nextActiveSessionId === 'b' && JSON.stringify(r.missingIds) === JSON.stringify(['a']))

  // 空列表 / 空返回
  r = computeSessionPrune([], null, new Set(['x']))
  check('empty candidates → empty missing, null active', r.missingIds.length === 0 && r.nextActiveSessionId === null)
  r = computeSessionPrune(['a'], 'a', new Set([]))
  check('empty existing → all missing', JSON.stringify(r.missingIds) === JSON.stringify(['a']) && r.nextActiveSessionId === null)

  // 重复 id 去重 + 空串/非法项被跳过
  r = computeSessionPrune(['a', 'a', '', 'b', 'a'], 'a', new Set(['b']))
  check('duplicates deduped', JSON.stringify(r.missingIds) === JSON.stringify(['a']))
  check('empty-string id skipped', r.missingIds.length === 1)
}

// ────────────────────────────────────────────────────────────────────────────
// 2. main 侧胶水 listExistingSessionIds
// ────────────────────────────────────────────────────────────────────────────
{
  const root = mkdtempSync(join(tmpdir(), 'fatiao-pullreconcile-'))
  try {
    setSessionsDataRoot(root)
    const live = ensureSessionDir('sess-live')
    const ghost = ensureSessionDir('sess-ghost')
    // 幽灵：条目在、文件夹被删
    rmSync(ghost.absolutePath, { recursive: true, force: true })
    // 显式删除（墓碑）
    ensureSessionDir('sess-dead')
    deleteSessionDir('sess-dead')

    const existing = listExistingSessionIds()
    check('existing includes live', existing.has('sess-live'))
    check('existing excludes ghost (folder gone)', !existing.has('sess-ghost'))
    check('existing excludes tombstoned id', !existing.has('sess-dead'))

    // 端到端胶水：renderer 列表里 live+ghost+dead，main 应只剔 ghost+dead
    const candidateIds = ['sess-live', 'sess-ghost', 'sess-dead']
    const { missingIds } = computeSessionPrune(candidateIds, null, existing)
    check('glue prunes only ghost + dead', missingIds.includes('sess-ghost') && missingIds.includes('sess-dead') && !missingIds.includes('sess-live') && missingIds.length === 2)
    check('listExistingSessionIds is read-only (index intact)', store.getSessionEntry('sess-live') !== null)
  } finally {
    if (failed === 0) rmSync(root, { recursive: true, force: true })
  }
}

// ────────────────────────────────────────────────────────────────────────────
// 3. 变异测试：让「缺失集合恒为空」（exists 判定反转为恒真）
// ────────────────────────────────────────────────────────────────────────────
{
  // 变异 = 旧行为重实现：把存在性判定反转为「全部存在」→ missingIds 恒为空。
  // 若生产实现回归成此形态，第 1 节里「partial missing → only missing pruned」
  // 等非空断言会立即转红 —— 这就是 load-bearing 的证明。
  function mutatedComputeSessionPrune(candidateIds, activeSessionId, _existingIds) {
    const seen = new Set()
    const missing = []
    for (const id of candidateIds) {
      if (typeof id !== 'string' || id.length === 0) continue
      if (seen.has(id)) continue
      seen.add(id)
      // BUG：永远不推入 missing（等价于「磁盘上全都存在」）
    }
    return { missingIds: missing, nextActiveSessionId: activeSessionId }
  }

  const candidates = ['a', 'ghost', 'b']
  const existing = new Set(['a', 'b'])
  const real = computeSessionPrune(candidates, 'a', existing)
  const mutated = mutatedComputeSessionPrune(candidates, 'a', existing)

  check('mutation (missing forced empty) returns no prune', mutated.missingIds.length === 0)
  check('mutation is load-bearing (real non-empty vs mutated empty)', real.missingIds.length === 1 && real.missingIds[0] === 'ghost' && mutated.missingIds.length === 0)
  check('mutation would break the partial-missing assertion', real.missingIds.length > mutated.missingIds.length)
}

// ────────────────────────────────────────────────────────────────────────────
// 4. 静态广播接线锁（防退化）—— 源码级断言
// ────────────────────────────────────────────────────────────────────────────
// 局限：这是源码级文本断言，不执行 Electron 启动路径，只能锁「接线存在」，
// 不能证明时序。它防的是有人把对账结果广播这段误删/改坏而自检不红；
// 时序正确性由 pull 对账（本任务的确定性机制）承担，不依赖广播。
{
  const indexSrc = readFileSync(new URL('../index.ts', import.meta.url), 'utf8')
  const sessionIpcSrc = readFileSync(new URL('../sessionIpc.ts', import.meta.url), 'utf8')

  check('index.ts imports broadcastReconciledDeletions', /broadcastReconciledDeletions/.test(indexSrc))
  check('index.ts broadcasts droppedGhostIds', /broadcastReconciledDeletions\(\s*droppedGhostIds\s*\)/.test(indexSrc))
  check('sessionIpc.ts defines broadcastReconciledDeletions', /export function broadcastReconciledDeletions/.test(sessionIpcSrc))
  check('broadcastReconciledDeletions iterates ids', /for \(const id of sessionIds\) broadcastSessionChanged\(id, true\)/.test(sessionIpcSrc))
  check('broadcastSessionChanged sends session:changed', /webContents\.send\('session:changed'/.test(sessionIpcSrc))
  check('broadcastSessionChanged marks deleted:true', /deleted: true/.test(sessionIpcSrc))
}

// 5. P1 empty-session exempt — renderer only reconciles sessions with messages
{
  function rendererCandidateIds(sessions) {
    return sessions.filter(s => Array.isArray(s.messages) && s.messages.length > 0).map(s => s.id)
  }
  const sessions = [
    { id: 'empty-new', messages: [] },
    { id: 'live-with-msg', messages: [{ id: 'm1', role: 'user', content: 'hi' }] },
    { id: 'ghost-with-msg', messages: [{ id: 'm2', role: 'user', content: 'hi' }] },
  ]
  const candidateIds = rendererCandidateIds(sessions)
  check('P1 empty session excluded from candidates', !candidateIds.includes('empty-new'))
  check('P1 non-empty sessions included', candidateIds.includes('live-with-msg') && candidateIds.includes('ghost-with-msg'))
  const existing = new Set(['live-with-msg'])
  const { missingIds } = computeSessionPrune(candidateIds, null, existing)
  check('P1 empty not pruned (not in candidates)', !missingIds.includes('empty-new'))
  check('P1 ghost-with-msg still pruned', missingIds.includes('ghost-with-msg') && missingIds.length === 1)
  check('P1 live-with-msg not pruned', !missingIds.includes('live-with-msg'))
  const sessions2 = [{ id: 'empty-active', messages: [] }]
  const c2 = rendererCandidateIds(sessions2)
  check('P1 active empty not in reconcile list', c2.length === 0)
  const sessions3 = [{ id: 'to-prune', messages: [{ id:'m', role:'user', content:'hi'}] }]
  const c3 = rendererCandidateIds(sessions3)
  const { missingIds: m3 } = computeSessionPrune(c3, null, new Set())
  check('P1 non-empty ghost still pruned', m3.includes('to-prune'))
  const sessions4 = [
    { id: 'ghost-active', messages: [{ id:'m', role:'user', content:'x'}] },
    { id: 'survivor', messages: [{ id:'m', role:'user', content:'y'}] },
    { id: 'auto_sess_1', messages: [{ id:'m', role:'user', content:'z'}] },
  ]
  const c4 = rendererCandidateIds(sessions4)
  const r4 = computeSessionPrune(c4, 'ghost-active', new Set(['survivor', 'auto_sess_1']))
  check('P1 handoff when active pruned', r4.missingIds.includes('ghost-active') && r4.nextActiveSessionId === 'survivor')
  const root2 = mkdtempSync(join(tmpdir(), 'fatiao-pullreconcile-tomb-'))
  try {
    setSessionsDataRoot(root2)
    ensureSessionDir('tomb-sess')
    deleteSessionDir('tomb-sess')
    const ex2 = listExistingSessionIds()
    const c5 = ['tomb-sess']
    const { missingIds: m5 } = computeSessionPrune(c5, null, ex2)
    check('P1 tombstoned id still reported missing', m5.includes('tomb-sess'))
  } finally { rmSync(root2, { recursive: true, force: true }) }
  const ctxSrc = readFileSync(new URL('../../renderer/src/state/SessionContext.tsx', import.meta.url), 'utf8')
  check('P1 SessionContext filters by messages.length', ctxSrc.includes('messages.length > 0'))
}
// 6. P1 mutation: remove empty exempt -> must go red
{
  function rendererCandidateIds_correct(sessions) {
    return sessions.filter(s => s.messages.length > 0).map(s => s.id)
  }
  function rendererCandidateIds_mutated(sessions) {
    return sessions.map(s => s.id)
  }
  const sessions = [
    { id: 'empty-new', messages: [] },
    { id: 'live-with-msg', messages: [{ id: 'm1', role: 'user', content: 'hi' }] },
  ]
  const existing = new Set(['live-with-msg'])
  const correctIds = rendererCandidateIds_correct(sessions)
  const mutatedIds = rendererCandidateIds_mutated(sessions)
  const correctMissing = computeSessionPrune(correctIds, null, existing).missingIds
  const mutatedMissing = computeSessionPrune(mutatedIds, null, existing).missingIds
  check('P1 mutation empty in mutated candidates', mutatedIds.includes('empty-new'))
  check('P1 mutation would prune empty (red)', mutatedMissing.includes('empty-new'))
  check('P1 mutation correct does NOT prune empty (green)', !correctMissing.includes('empty-new'))
  check('P1 mutation load-bearing', mutatedMissing.length > correctMissing.length && mutatedMissing.includes('empty-new') && !correctMissing.includes('empty-new'))
}

console.log(`\npullReconcile.selfcheck: ${failed === 0 ? 'all passed' : failed + ' FAILED'}`)
if (failed) process.exitCode = 1
