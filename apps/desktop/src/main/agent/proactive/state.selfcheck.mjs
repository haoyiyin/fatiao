#!/usr/bin/env node
/**
 * proactive/state.selfcheck.mjs — #165 节流状态的**闸门**门。
 *
 * run（仓库根）：node apps/desktop/src/main/agent/proactive/state.selfcheck.mjs
 *
 * 这个门盯的是「每天最多 N 条」这张**硬闸**（用户决定：默认 1 条）。
 * 它错一个方向就是不打扰（漏发，可接受），错另一个方向就是天天轰炸用户
 * （不可接受）。所以每条判定都必须单独变红。
 *
 * 断言：
 *   A. `localDateKey` 用**本地时区**，不是 UTC：构造本地 00:30 的时刻，
 *      key 必须是本地的今天（`toISOString()` 在东八区会返回昨天，这里直接打真函数）。
 *   B. 同一天发满 `dailyMax` ⇒ `canSend=false`（reason 'daily-max'）。
 *   C. **跨天重置**：昨天发满 1 条，今天（本地）⇒ `canSend=true`。
 *   D. `minGapMs` 之内 ⇒ `canSend=false`（reason 'gap'）；刚好等于间隔 ⇒ true。
 *   E. 坏 JSON / 缺文件 / 非对象 / 字段类型全错 ⇒ 空 state，**不抛**。
 *   F. 原子写 + 回读：`writeState` → `readState` 逐字段一致；目录不存在自动建。
 *   G. `withSent` / `withJudgeAt`：纯函数，跨天会把 sentCount 重置成 1。
 *   H. 负向对照（MUT）：`FATIAO_STATE_MUT=utc-date` 把日期换成 `toISOString()`
 *      的 UTC 切片 ⇒ A（东八区凌晨）必红；`FATIAO_STATE_MUT=no-daily` 让
 *      canSend 不看每日上限 ⇒ B 必红。
 *
 * 临时夹具：`mkdtempSync(join(tmpdir(),'fatiao-proactive-state-'))`，finally 删（§0 规则 4）。
 */
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { registerHooks } from 'node:module'

const MUT = process.env.FATIAO_STATE_MUT || ''

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (
      (specifier.startsWith('./') || specifier.startsWith('../')) &&
      !/\.(ts|mts|mjs|cjs|js|json)$/.test(specifier) &&
      !context.parentURL?.includes('/node_modules/')
    ) {
      return nextResolve(specifier + '.ts', context)
    }
    return nextResolve(specifier, context)
  },
})

let failures = 0
const check = (name, cond, detail) => {
  if (cond) {
    console.log(`PASS ${name}`)
  } else {
    failures += 1
    console.error(`FAIL ${name}${detail === undefined ? '' : ` — ${String(detail).slice(0, 300)}`}`)
  }
}

const here = dirname(fileURLToPath(import.meta.url))
const state = await import('./state.ts')
const {
  MAX_SENT_IDS,
  canSend,
  emptyState,
  localDateKey,
  normalizeState,
  proactiveStatePath,
  readState,
  sentCountToday,
  withJudgeAt,
  withSent,
  writeState,
} = state

const MINUTE = 60_000
const HOUR = 3_600_000
const DAY = 24 * HOUR

/** 真日期，不用 Date.now()：断言里所有时刻都是显式构造的。 */
const NOW = new Date(2026, 4, 20, 14, 30, 0).getTime() // 本地 2026-05-20 14:30

/** MUT：把本地日期换成 UTC 日期（东八区凌晨会落到昨天，见 A）。 */
function dateKey(ms) {
  if (MUT === 'utc-date') return new Date(ms).toISOString().slice(0, 10)
  return localDateKey(ms)
}

/** MUT：`no-daily` 让每日上限这道闸消失（= 回到「只有间隔闸」的旧行为）。B 必红。 */
function canSendMaybe(state, dailyMax, now, minGapMs) {
  if (MUT === 'no-daily') return canSend({ ...state, sentCount: 0, sentDate: '' }, dailyMax, now, minGapMs)
  return canSend(state, dailyMax, now, minGapMs)
}

// ── A. 本地时区 ─────────────────────────────────────────────────────────────
// 本地时间 2026-05-20 00:30。在 UTC+8 下 toISOString() 是 2026-05-19T16:30Z。
const localEarlyMorning = new Date(2026, 4, 20, 0, 30, 0).getTime()
const earlyKey = dateKey(localEarlyMorning)
check(
  'localDateKey uses the LOCAL calendar day (00:30 is today, not UTC yesterday)',
  earlyKey === '2026-05-20',
  `got ${earlyKey}; utc would be ${new Date(localEarlyMorning).toISOString().slice(0, 10)}`,
)
check('localDateKey is zero-padded YYYY-MM-DD', /^\d{4}-\d{2}-\d{2}$/.test(localDateKey(NOW)), localDateKey(NOW))
// 时区无关的硬断言：实现必须读**本地**分量。在 UTC 机器上 A 的时间断言无法
// 区分本地/UTC（两者相等），但这条源码断言在任何时区都成立 —— 改成
// toISOString()/toJSON() 的 UTC 切片必定变红。
{
  const src = readFileSync(join(here, 'state.ts'), 'utf8')
  const fnBody = src.slice(src.indexOf('export function localDateKey'), src.indexOf('export function normalizeState'))
  check('localDateKey reads local getFullYear/getMonth/getDate (never toISOString)', /\.getFullYear\(\)/.test(fnBody) && /\.getMonth\(\)/.test(fnBody) && /\.getDate\(\)/.test(fnBody) && !/toISOString|toJSON|\.getUTC/.test(fnBody), fnBody.replace(/\s+/g, ' ').slice(0, 260))
}
check('sentCountToday: a stored date != today counts as 0', sentCountToday({ lastJudgeAt: 0, sentDate: '2020-01-01', sentCount: 5, sentIds: [] }, NOW) === 0)

// ── B. 同一天发满 ───────────────────────────────────────────────────────────
const todayKey = dateKey(NOW)
const sentOnce = { lastJudgeAt: NOW - HOUR, sentDate: todayKey, sentCount: 1, sentIds: ['x'] }
check('dailyMax=1 and 1 sent today → blocked', canSendMaybe(sentOnce, 1, NOW, 30 * MINUTE).ok === false)
check('blocked reason is daily-max', canSendMaybe(sentOnce, 1, NOW, 30 * MINUTE).reason === 'daily-max')
check('dailyMax=2 with 1 sent today → allowed', canSend(sentOnce, 2, NOW, 30 * MINUTE).ok === true)
const sentTwice = { lastJudgeAt: NOW - HOUR, sentDate: todayKey, sentCount: 2, sentIds: ['a', 'b'] }
check('dailyMax=2 and 2 sent today → blocked', canSendMaybe(sentTwice, 2, NOW, 30 * MINUTE).ok === false)
check('an illegal dailyMax (0/NaN) degrades to 1, not to unlimited', canSendMaybe(sentOnce, 0, NOW, 30 * MINUTE).ok === false && canSendMaybe(sentOnce, Number.NaN, NOW, 30 * MINUTE).ok === false)

// ── C. 跨天重置 ─────────────────────────────────────────────────────────────
const yesterdayKey = dateKey(NOW - DAY)
const sentYesterday = { lastJudgeAt: NOW - DAY, sentDate: yesterdayKey, sentCount: 3, sentIds: ['a', 'b', 'c'] }
check('yesterday\'s sends do not block today (local reset)', canSend(sentYesterday, 1, NOW, 30 * MINUTE).ok === true, JSON.stringify(sentYesterday))
check('sentCountToday ignores yesterday\'s count', sentCountToday(sentYesterday, NOW) === 0)
// 跨天但还没到 minGap：仍然应该被间隔挡住（两条闸独立）
check('crossing midnight does not bypass the min-gap gate', canSend(sentYesterday, 1, NOW - DAY + 10 * MINUTE, 30 * MINUTE).ok === false)

// ── D. minGapMs ─────────────────────────────────────────────────────────────
const judgedJustNow = { lastJudgeAt: NOW - 5 * MINUTE, sentDate: '', sentCount: 0, sentIds: [] }
check('judged 5 min ago (< 30 min gap) → blocked', canSend(judgedJustNow, 1, NOW, 30 * MINUTE).ok === false)
check('blocked reason is gap', canSend(judgedJustNow, 1, NOW, 30 * MINUTE).reason === 'gap')
const judgedLongAgo = { lastJudgeAt: NOW - 31 * MINUTE, sentDate: '', sentCount: 0, sentIds: [] }
check('judged 31 min ago → allowed', canSend(judgedLongAgo, 1, NOW, 30 * MINUTE).ok === true)
const exactlyGap = { lastJudgeAt: NOW - 30 * MINUTE, sentDate: '', sentCount: 0, sentIds: [] }
check('exactly at the gap → allowed (>= not >)', canSend(exactlyGap, 1, NOW, 30 * MINUTE).ok === true)
check('a fresh empty state is allowed', canSend(emptyState(), 1, NOW, 30 * MINUTE).ok === true)

// ── E. 坏 JSON / 坏形状 —— 永远空 state、永不抛 ─────────────────────────────
for (const raw of [null, undefined, 42, 'string', [], {}, { lastJudgeAt: 'x', sentCount: 'y', sentDate: 7, sentIds: 'nope' }]) {
  let out = null
  let threw = null
  try {
    out = normalizeState(raw)
  } catch (err) {
    threw = err
  }
  check(`normalizeState(${JSON.stringify(raw)}) does not throw`, threw === null, threw)
  check(`normalizeState(${JSON.stringify(raw)}) yields a usable shape`, out !== null && typeof out.lastJudgeAt === 'number' && typeof out.sentDate === 'string' && typeof out.sentCount === 'number' && Array.isArray(out.sentIds))
}
check('normalizeState keeps a valid sentDate', normalizeState({ sentDate: '2026-05-20', sentCount: 2 }).sentCount === 2)
check('normalizeState drops an invalid sentDate and zeroes the count', normalizeState({ sentDate: 'yesterday', sentCount: 9 }).sentCount === 0)
check('normalizeState caps sentIds at MAX_SENT_IDS', normalizeState({ sentIds: Array.from({ length: 200 }, (_, i) => `id-${i}`) }).sentIds.length === MAX_SENT_IDS)

// ── F. 落盘 round-trip（临时夹具，finally 删）───────────────────────────────
const roots = []
const newRoot = () => {
  const root = mkdtempSync(join(tmpdir(), 'fatiao-proactive-state-'))
  roots.push(root)
  return root
}

try {
  const root = newRoot()
  check('readState on a missing file → empty state (no throw)', JSON.stringify(readState(root)) === JSON.stringify(emptyState()), JSON.stringify(readState(root)))
  check('proactiveStatePath is <dataRoot>/proactive/state.json', proactiveStatePath(root) === join(root, 'proactive', 'state.json'), proactiveStatePath(root))

  const written = { lastJudgeAt: NOW, sentDate: todayKey, sentCount: 1, sentIds: ['id-1'] }
  writeState(root, written)
  const back = readState(root)
  check('writeState → readState round-trips every field', JSON.stringify(back) === JSON.stringify(written), JSON.stringify(back))
  check('the state file is real JSON on disk', JSON.parse(readFileSync(proactiveStatePath(root), 'utf8')).sentCount === 1)
  check('writeState creates the proactive/ dir', readFileSync(proactiveStatePath(root), 'utf8').length > 0)

  // 坏 JSON ⇒ 空 state（不抛）。这也覆盖「半写的文件」这个真实故障面。
  writeFileSync(proactiveStatePath(root), '{ this is not json', 'utf8')
  let badThrew = null
  let badOut = null
  try {
    badOut = readState(root)
  } catch (err) {
    badThrew = err
  }
  check('corrupt state.json → empty state, no throw', badThrew === null && JSON.stringify(badOut) === JSON.stringify(emptyState()), badThrew ?? JSON.stringify(badOut))

  // 目录被同名普通文件占位 ⇒ writeState 抛（调用方 tick 有 try/catch），readState 不抛。
  const blockedRoot = newRoot()
  mkdirSync(blockedRoot, { recursive: true })
  writeFileSync(join(blockedRoot, 'proactive'), 'not a dir', 'utf8')
  let writeThrew = false
  try {
    writeState(blockedRoot, written)
  } catch {
    writeThrew = true
  }
  check('writeState throws when the dir cannot be created (caller catches)', writeThrew === true)
  let readThrew = null
  try {
    readState(blockedRoot)
  } catch (err) {
    readThrew = err
  }
  check('readState still never throws when the path is unusable', readThrew === null, readThrew)
} finally {
  for (const root of roots) {
    try {
      rmSync(root, { recursive: true, force: true })
    } catch {
      /* best-effort */
    }
  }
}

// ── G. withSent / withJudgeAt 是纯函数 ─────────────────────────────────────
const before = emptyState()
const afterJudge = withJudgeAt(before, NOW)
check('withJudgeAt only moves lastJudgeAt', afterJudge.lastJudgeAt === NOW && afterJudge.sentCount === 0 && afterJudge.sentDate === '')
check('withJudgeAt does not mutate its input', before.lastJudgeAt === 0)

const afterSend = withSent(before, 'msg-1', NOW)
check('withSent sets sentDate to the LOCAL day', afterSend.sentDate === localDateKey(NOW), afterSend.sentDate)
check('withSent increments sentCount to 1', afterSend.sentCount === 1, afterSend.sentCount)
check('withSent records the id', afterSend.sentIds.includes('msg-1'))
check('withSent also advances lastJudgeAt', afterSend.lastJudgeAt === NOW)
const afterSecond = withSent(afterSend, 'msg-2', NOW + MINUTE)
check('a second send on the same day increments to 2', afterSecond.sentCount === 2, afterSecond.sentCount)
check('a second send appends the id', afterSecond.sentIds.join(',') === 'msg-1,msg-2', afterSecond.sentIds.join(','))
const nextDay = withSent(afterSecond, 'msg-3', NOW + DAY)
check('a send on a NEW local day resets sentCount to 1', nextDay.sentCount === 1, nextDay.sentCount)
check('a send on a new day resets sentDate', nextDay.sentDate === localDateKey(NOW + DAY), nextDay.sentDate)
check('a send on a new day drops yesterday\'s ids', nextDay.sentIds.join(',') === 'msg-3', nextDay.sentIds.join(','))

// ── H. 端到端：真文件 + canSend，证明两道闸都真的挂在这条链上 ────────────────
const e2eRoots = []
try {
  const root = mkdtempSync(join(tmpdir(), 'fatiao-proactive-state-e2e-'))
  e2eRoots.push(root)
  writeState(root, withSent(emptyState(), 'first', NOW - HOUR))
  const afterFirst = readState(root)
  check('e2e: after one send today, canSend is false', canSend(afterFirst, 1, NOW, 30 * MINUTE).ok === false, JSON.stringify(afterFirst))
  check('e2e: the same state allows tomorrow', canSend(afterFirst, 1, NOW + DAY, 30 * MINUTE).ok === true)
} finally {
  for (const root of e2eRoots) {
    try {
      rmSync(root, { recursive: true, force: true })
    } catch {
      /* best-effort */
    }
  }
}

// ── 结果 ───────────────────────────────────────────────────────────────────
if (failures > 0) {
  console.error(`\n${failures} FAILED`)
  process.exit(1)
}
console.log('\nall good')
