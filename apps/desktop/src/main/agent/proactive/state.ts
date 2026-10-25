/**
 * state.ts — #165 主动消息的**节流状态**（`<dataRoot>/proactive/state.json`）。
 *
 * 只有一件事：记住「上次什么时候问过模型」「今天已经发了几条」，让
 * `canSend()` 能在**不调模型**的前提下挡住第二次打扰。产品约束只有一条
 * （plan §3.4 + 用户决定 + QA-1026 §5）：
 *   1. **两次裁判至少隔 `minGapMs`**（tick.ts 的 `MIN_JUDGE_GAP_MS` = 60 分钟）。
 *      「不发」也要更新 `lastJudgeAt`（见 tick.ts），否则每 15 秒问一次模型。
 *
 * QA-1026 §5：原先的「每天最多 `proactiveDailyMax` 条」硬闸**已删除**（用户：删掉
 * 每日上限，保留 60 分钟间隔）。`sentDate/sentCount/sentIds` 保留下来**只作诊断**
 * （仍然由 `withSent` 写入，仍然喂给裁判 prompt 当「今天已经打扰过几次」），
 * `canSend` 不再看它们。日期仍按**本地时区**算 —— 用户眼里的「今天」是本地的今天。
 *
 * 存储形状（plan §3.4 原样）：
 *   { lastJudgeAt: number, sentDate: 'YYYY-MM-DD', sentCount: number, sentIds: string[] }
 *
 * 三条实现约束：
 *  · **原子写**：复用 `settings/store.ts#atomicWriteFileSync`（同目录 tmp + rename，
 *    带 Windows EPERM/EBUSY 退避）—— 半写的 JSON 会让下一次读变成「今天已发满」，
 *    也就是永久静默，必须避免。
 *  · **坏 JSON ⇒ 空 state**（不抛）。空 state 的语义是「今天还没发、也没问过」，
 *    最坏结果是多问一次模型，绝不会变成发不出去。
 *  · **不 import electron**：自检用 plain node 打（§0 规则 5）。
 */
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { atomicWriteFileSync } from '../../settings/store'

/** §3.4 的 state 文件形状。 */
export interface ProactiveState {
  /** 上次问模型的时刻（epoch ms）；0 = 从没问过。 */
  lastJudgeAt: number
  /** 上次发送的**本地**日历日 `YYYY-MM-DD`；'' = 从没发过。 */
  sentDate: string
  /** `sentDate` 那一天已经发了几条。 */
  sentCount: number
  /** 已发送的消息 id（诊断/去重用，最多保留 `MAX_SENT_IDS` 条）。 */
  sentIds: string[]
}

/** `sentIds` 的保留上限：只用来排查，不需要无限增长。 */
export const MAX_SENT_IDS = 50

export function emptyState(): ProactiveState {
  return { lastJudgeAt: 0, sentDate: '', sentCount: 0, sentIds: [] }
}

/** `<dataRoot>/proactive/state.json`。 */
export function proactiveStatePath(dataRoot: string): string {
  return join(dataRoot, 'proactive', 'state.json')
}

/**
 * 本地日历日 `YYYY-MM-DD`。**不用 `toISOString()`** —— 那是 UTC，东八区凌晨
 * 0-8 点会被算成昨天，用户会看到「今天发了几条」按 UTC 天统计（跨天归零的时机不对）。
 */
export function localDateKey(now: number | Date): string {
  const d = now instanceof Date ? now : new Date(Number.isFinite(now) ? now : Date.now())
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${y}-${m}-${day}`
}

/** 任意 JSON → 合法 state（缺字段补默认、脏值丢弃）。**永不抛**。 */
export function normalizeState(raw: unknown): ProactiveState {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return emptyState()
  const o = raw as Record<string, unknown>
  const lastJudgeAt = typeof o.lastJudgeAt === 'number' && Number.isFinite(o.lastJudgeAt) && o.lastJudgeAt > 0 ? o.lastJudgeAt : 0
  const sentDate = typeof o.sentDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(o.sentDate) ? o.sentDate : ''
  const rawCount = typeof o.sentCount === 'number' && Number.isFinite(o.sentCount) ? Math.floor(o.sentCount) : 0
  const sentCount = sentDate === '' ? 0 : Math.max(0, rawCount)
  const sentIds = Array.isArray(o.sentIds)
    ? o.sentIds.filter((id): id is string => typeof id === 'string' && id !== '').slice(-MAX_SENT_IDS)
    : []
  return { lastJudgeAt, sentDate, sentCount, sentIds }
}

/** 读 state；缺文件 / 坏 JSON / 权限问题 ⇒ 空 state（不抛，plan §3.4）。 */
export function readState(dataRoot: string): ProactiveState {
  try {
    const fp = proactiveStatePath(dataRoot)
    if (!existsSync(fp)) return emptyState()
    return normalizeState(JSON.parse(readFileSync(fp, 'utf8')) as unknown)
  } catch {
    return emptyState()
  }
}

/** 原子写 state；目录不存在就建。写失败**抛**（调用方 tick 会 catch + warn）。 */
export function writeState(dataRoot: string, state: ProactiveState): void {
  const fp = proactiveStatePath(dataRoot)
  const dir = dirname(fp)
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
  const next = normalizeState(state)
  atomicWriteFileSync(fp, JSON.stringify(next, null, 2))
}

/**
 * 今天已经发了几条（按**本地**日期）。**诊断用**：`canSend` 不再拿它当闸
 * （QA-1026 §5 删除了每日上限），它只喂给裁判 prompt / 报告，让模型知道
 * 「今天已经打扰过」。跨天自动归零 —— 不用显式重置。「不发」不写 sentDate，
 * 所以 `sentDate` 保持旧值也无所谓：日期对不上就是 0 条。
 */
export function sentCountToday(state: ProactiveState, now: number | Date = Date.now()): number {
  if (!state || state.sentDate !== localDateKey(now)) return 0
  const n = Math.floor(Number(state.sentCount))
  return Number.isFinite(n) && n > 0 ? n : 0
}

export interface CanSendOptions {
  /** 两次裁判的最小间隔（tick.ts: MIN_JUDGE_GAP_MS = 60 分钟）。 */
  minGapMs: number
  /** 现在（epoch ms）；自检注入固定值。 */
  now?: number
}

export interface CanSendVerdict {
  ok: boolean
  /** 拒绝原因（诊断/自检用；不直接给用户看）。 */
  reason: 'ok' | 'gap'
}

/**
 * 纯函数：现在能不能发。plan §3.4 的**唯一**判定（QA-1026 §5 之后只剩这一条）：
 *   · 距 `lastJudgeAt` 不足 `minGapMs` ⇒ 不能发。
 *
 * 曾经的「同一个本地日历日 `sentCount >= dailyMax` ⇒ 不能发」已经删除（用户：删掉
 * 每日上限，保留 60 分钟间隔）。`sentDate/sentCount` 仍然被 `withSent` 写入，但只
 * 用于诊断和裁判 prompt —— 它们**不是**闸，所以也不会再产出 `'daily-max'` 原因。
 *
 * 注意它**不**看 `proactiveEnabled` —— 那是 tick 的第一步（用户关开关时根本不进
 * 这个函数），把两个原因混在一个返回值里会让自检分不清是哪条闸在挡。
 */
export function canSend(
  state: ProactiveState,
  now: number,
  minGapMs: number,
): CanSendVerdict {
  const last = state && Number.isFinite(state.lastJudgeAt) ? state.lastJudgeAt : 0
  const gap = Number.isFinite(minGapMs) && minGapMs > 0 ? minGapMs : 0
  if (last > 0 && now - last < gap) return { ok: false, reason: 'gap' }
  return { ok: true, reason: 'ok' }
}

/**
 * 记录「刚问过模型」（「不发」与真发送都调用）：只动 `lastJudgeAt`。
 * 返回新 state（纯），调用方决定要不要落盘。
 */
export function withJudgeAt(state: ProactiveState, now: number): ProactiveState {
  const next = normalizeState(state)
  return { ...next, lastJudgeAt: now }
}

/**
 * 记录「刚发了一条」：`sentDate` 按本地日**重置或累加**，并把 id 追加到
 * `sentIds`（保留最后 `MAX_SENT_IDS` 条）。同时把 `lastJudgeAt` 推到 `now`。
 */
export function withSent(state: ProactiveState, id: string, now: number): ProactiveState {
  const base = normalizeState(state)
  const today = localDateKey(now)
  const sameDay = base.sentDate === today
  const ids = sameDay ? base.sentIds : []
  const nextIds = id ? [...ids, id].slice(-MAX_SENT_IDS) : ids
  return {
    lastJudgeAt: now,
    sentDate: today,
    sentCount: (sameDay ? base.sentCount : 0) + 1,
    sentIds: nextIds,
  }
}
