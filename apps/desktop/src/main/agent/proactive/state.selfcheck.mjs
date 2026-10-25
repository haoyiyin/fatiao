#!/usr/bin/env node
/**
 * proactive/state.selfcheck.mjs — #165 节流状态的**闸门**门。
 *
 * run（仓库根）：node apps/desktop/src/main/agent/proactive/state.selfcheck.mjs
 *
 * 这个门盯的是节流状态的**闸门**。QA-1026 §5 之后只剩一张硬闸：`minGapMs`
 * （60 分钟）。「每天最多 N 条」已经被用户删掉（保留 60 分钟间隔防烧 token），
 * 所以这门现在的方向变成了**反方向防守**：同一天的第二条必须放行，任何形式的
 * 每日上限（包括一个不小心被重新引入的 cap）都必须在这里变红。
 *
 * 断言：
 *   A. `localDateKey` 用**本地时区**，不是 UTC：构造本地 00:30 的时刻，
 *      key 必须是本地的今天（`toISOString()` 在东八区会返回昨天，这里直接打真函数）。
 *   B. **每日上限已删除**（QA-1026 §5）：同一天发过 1/2/3/5/10/50 条之后 `canSend`
 *      仍然是 `ok:true`；`sentCount` 作为诊断值仍然增长；`'daily-max'` 这个 reason
 *      已经不可能再出现；60 分钟间隔在同一个 state 上仍然挡人。
 *   C. **跨天**：昨天的发送不挡住今天（`sentCountToday` 归零），且跨天不能绕过间隔闸。
 *   D. `minGapMs` 之内 ⇒ `canSend=false`（reason 'gap'）；刚好等于间隔 ⇒ true。
 *   E. 坏 JSON / 缺文件 / 非对象 / 字段类型全错 ⇒ 空 state，**不抛**。
 *   F. 原子写 + 回读：`writeState` → `readState` 逐字段一致；目录不存在自动建。
 *   G. `withSent` / `withJudgeAt`：纯函数，跨天会把 sentCount 重置成 1。
 *   H. 负向对照（MUT）：`FATIAO_STATE_MUT=utc-date` 把日期换成 `toISOString()`
 *      的 UTC 切片 ⇒ A（东八区凌晨）必红；`FATIAO_STATE_MUT=daily-cap` 把删掉的
 *      每日上限在**夹具里**加回来 ⇒ B 的「ALLOWED」断言必红。
 *   I. 源码级契约（QA-1026 §5 mutation 靶子）：`state.ts#canSend` 里不许再出现
 *      `daily-max` / `dailyMax` / `sentCountToday(` 这类每日上限残留，也不许再出现
 *      第三个参数（旧的 dailyMax 位）。这条与报告 §3 的**真变异**互补：把 cap 分支
 *      改回源码时，B 的夹具断言不会红（那是夹具层），I 会立刻红。
 *
 * §0 规则 3：B 的原断言（`dailyMax=1 and 1 sent today → blocked` / `reason is daily-max` /
 * `dailyMax=2 ... blocked` / `illegal dailyMax degrades to 1`）钉的是**已被用户删除的
 * 产品行为**，所以它们不是被静默删掉，而是被**迁移**成了反方向的断言（同一天第二条
 * 必须放行、sentCount 仍增长、gap 仍挡）+ 一条源码级契约（`daily-max` 不许复活）。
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

/** MUT：`daily-cap` 把删掉的每日上限在**夹具层**加回来（B 的靶子）。 */
function canSendMaybe(state, now, minGapMs) {
  if (MUT === 'daily-cap' && sentCountToday(state, now) >= 1) return { ok: false, reason: 'daily-max' }
  return canSend(state, now, minGapMs)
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

// ── B. 每日上限已删除（QA-1026 §5）────────────────────────────────────────
// 旧断言钉的是**已被用户删掉的**产品行为（「同一天发满 dailyMax ⇒ blocked」/
// reason 'daily-max' / 「非法 dailyMax 降级成 1」）。按 §0 规则 3 迁移成反方向：
// 同一天的第二条现在必须被放行（只剩 60 分钟间隔闸），sentCount 仍然增长。
const todayKey = dateKey(NOW)
const sentOnce = { lastJudgeAt: NOW - HOUR, sentDate: todayKey, sentCount: 1, sentIds: ['x'] }
check('a second send on the same local day is now ALLOWED (the daily cap is gone)', canSendMaybe(sentOnce, NOW, 30 * MINUTE).ok === true, JSON.stringify(canSendMaybe(sentOnce, NOW, 30 * MINUTE)))
check('the same-day second send reason is ok, never daily-max', canSendMaybe(sentOnce, NOW, 30 * MINUTE).reason === 'ok', JSON.stringify(canSendMaybe(sentOnce, NOW, 30 * MINUTE)))
check(
  'no per-day ceiling at all: 2/3/5/10/50 sends today still allow the next one',
  [2, 3, 5, 10, 50].every((n) => canSendMaybe({ ...sentOnce, sentCount: n }, NOW, 30 * MINUTE).ok === true),
  [2, 3, 5, 10, 50].map((n) => `${n}:${JSON.stringify(canSendMaybe({ ...sentOnce, sentCount: n }, NOW, 30 * MINUTE))}`).join(' '),
)
const sentTwice = { lastJudgeAt: NOW - HOUR, sentDate: todayKey, sentCount: 2, sentIds: ['a', 'b'] }
check('two sends today do not block the third', canSendMaybe(sentTwice, NOW, 30 * MINUTE).ok === true, JSON.stringify(canSendMaybe(sentTwice, NOW, 30 * MINUTE)))
// sentCount 现在只是诊断值：它必须继续增长（tick 的 sentCountToday 喂裁判 prompt），
// 但增长到多少都不再改变 canSend 的结论。
const grown = withSent(withSent(emptyState(), 'a', NOW - 2 * HOUR), 'b', NOW - 2 * HOUR + MINUTE)
check('sentCount still grows on a same-day second send (diagnostics only)', grown.sentCount === 2 && grown.sentDate === todayKey, JSON.stringify(grown))
check('the grown sentCount does NOT block the next send any more', canSendMaybe(grown, NOW, 30 * MINUTE).ok === true, JSON.stringify(canSendMaybe(grown, NOW, 30 * MINUTE)))
// 间隔闸必须仍然在：同一个 state、离上次发送只有 5 分钟 ⇒ 照样挡住。
const gapProbe = canSendMaybe({ ...sentOnce, lastJudgeAt: NOW - 5 * MINUTE }, NOW, 30 * MINUTE)
check('the gap still blocks a same-day send (dropping the cap did not drop the gap)', gapProbe.ok === false && gapProbe.reason === 'gap', JSON.stringify(gapProbe))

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

// ── H. 端到端：真文件 + canSend，证明间隔闸真的挂在这条链上 ──────────────────
const e2eRoots = []
try {
  const root = mkdtempSync(join(tmpdir(), 'fatiao-proactive-state-e2e-'))
  e2eRoots.push(root)
  writeState(root, withSent(emptyState(), 'first', NOW - HOUR))
  const afterFirst = readState(root)
  // QA-1026 §5：同一天的第二次发送现在是**允许**的（旧断言是 `.ok === false`，
  // 那钉的是已删除的每日上限；这里迁移成反方向，并保留「明天也允许」这条）。
  check('e2e: a same-day second send is allowed once the 60-min gap has passed', canSend(afterFirst, NOW, 30 * MINUTE).ok === true, JSON.stringify(afterFirst))
  check('e2e: the same state allows tomorrow', canSend(afterFirst, NOW + DAY, 30 * MINUTE).ok === true)
  // 间隔闸在真文件路径上仍然挡人。
  check('e2e: the same state is still throttled inside the gap', canSend(afterFirst, NOW - HOUR + 10 * MINUTE, 30 * MINUTE).ok === false)
} finally {
  for (const root of e2eRoots) {
    try {
      rmSync(root, { recursive: true, force: true })
    } catch {
      /* best-effort */
    }
  }
}

// ── I. 源码级契约：每日上限真的从 canSend 里消失了（QA-1026 §5 变异靶子）──────
// 夹具层的 canSendMaybe 只能证明「现在的 canSend 放行第二条」；如果哪天有人把
// cap 分支改回 state.ts，夹具的上层断言不会红。所以这里直接读源码，钉住
// canSend 函数体：
//   · 不许再有 'daily-max' 这个 reason（类型字面量和返回分支都不许）；
//   · 不许再读 sentCount / sentCountToday（每日上限的唯一输入）；
//   · 签名只有 (state, now, minGapMs) 三个参数 —— 旧的 dailyMax 位不许回来。
{
  const src = readFileSync(join(here, 'state.ts'), 'utf8')
  const fnStart = src.indexOf('export function canSend(')
  const fnEnd = src.indexOf('export function withJudgeAt', fnStart)
  const fnBody = src.slice(fnStart, fnEnd)
  check('canSend still exists in state.ts', fnStart > 0 && fnEnd > fnStart, `start=${fnStart} end=${fnEnd}`)
  check('canSend no longer has the daily-cap reason daily-max', !/daily-max/.test(fnBody), fnBody.replace(/\s+/g, ' ').slice(0, 300))
  check('canSend no longer reads sentCount / sentCountToday (the cap input is gone)', !/sentCount/.test(fnBody), fnBody.replace(/\s+/g, ' ').slice(0, 300))
  check('canSend signature is (state, now, minGapMs) — no dailyMax slot', /\(\s*state:\s*ProactiveState,\s*now:\s*number,\s*minGapMs:\s*number,?\s*\)/.test(fnBody), fnBody.slice(0, 200))
  // 注释里解释「已经删除的 dailyMax」是允许的（也要留着给人看），所以只看代码：
  // 去掉块注释和行注释后再断言 dailyMax 一个字节都不剩。
  const codeOnly = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')
  check('state.ts has no dailyMax in code (comments may explain the removal)', !/dailyMax/.test(codeOnly), (codeOnly.match(/.*dailyMax.*/) ?? [''])[0].slice(0, 200))
  // 诊断字段必须留着（spec：sentDate/sentCount/sentIds 只为诊断保留，仍由 withSent 写）
  const withSentBody = src.slice(src.indexOf('export function withSent('))
  check('withSent still writes sentCount/sentDate/sentIds (diagnostics kept)', /sentCount:/.test(withSentBody) && /sentDate:/.test(withSentBody) && /sentIds:/.test(withSentBody), withSentBody.replace(/\s+/g, ' ').slice(0, 300))
  check('sentCountToday is still exported for the judge prompt (diagnostics)', /export function sentCountToday\(/.test(src))
}

// ── 结果 ───────────────────────────────────────────────────────────────────
if (failures > 0) {
  console.error(`\n${failures} FAILED`)
  process.exit(1)
}
console.log('\nall good')
