/**
 * 时间间隔分隔条（issue #203）—— 纯函数，无 React、无 DOM、无副作用。
 *
 * 用户口径：两条消息之间隔得够久（阈值 15 分钟）就在**后一条消息之前**插一条居中的
 * 时间分隔条。文案是短格式：
 *   - 同一天        → 只给时间          `20:04`
 *   - 前一天        → `昨天 20:04`
 *   - 更早          → `10月16日 20:04`（跨年才带年份）
 *
 * 「同一天 / 昨天」判的是 **now 与 ts 的本地日历日**，不是 `now - ts < 24h`：
 * 23:55 的消息在 00:05 看仍然是「昨天」，哪怕只隔了 10 分钟（这种情形本来也
 * 不会画分隔条 —— 分支正确性与是否绘制无关）。历史从盘上回灌时 Message.createdAt
 * 已经是数字，所以主进程 / IPC / schema 都不需要动。
 *
 * 时间片段与首行时间戳（MessageList.sessionStartedAtParts）完全同款：
 * `toLocaleTimeString(locale, { hour:'2-digit', minute:'2-digit', hour12:false })`，
 * en 也读 `20:04`，不是 `08:04 PM`。
 *
 * `chat/gapTimestamps.selfcheck.mjs` 用固定 now 钉住每个分支。
 */

/** 唯一的可调常量：两行之间多久算「隔了很久」。 */
export const GAP_DIVIDER_MS = 15 * 60 * 1000

export type GapDividerParts =
  | { kind: 'time'; time: string } // 同一个本地日历日
  | { kind: 'yesterday'; time: string } // 上一个本地日历日
  | { kind: 'older'; date: string; time: string } // 其它（年份不同才带年份）

/**
 * 要不要画分隔条：两个时间戳都必须是有限的正数，且间隔 >= 阈值。
 * 时钟回拨（负间隔）→ false，永远不画。
 */
export function shouldShowGap(prevTs: number, ts: number): boolean {
  if (!Number.isFinite(prevTs) || !Number.isFinite(ts)) return false
  if (prevTs <= 0 || ts <= 0) return false
  return ts - prevTs >= GAP_DIVIDER_MS
}

/** 本地日历日键（Y-M-D，不用 UTC —— 跨午夜必须按用户所在时区判）。 */
function localDayKey(d: Date): string {
  return `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`
}

/** 24 小时制 HH:MM —— 与首行时间戳同一个调用，两处读法不会漂。 */
function clockTime(d: Date, locale: string): string {
  // hour12:false — 用户给的例子是 `20:04`，不是 `08:04 PM`。
  return d.toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit', hour12: false })
}

/**
 * 分隔条时间戳的片段。`now` 由调用方在**一次 render 里读一次**再传进来，
 * 这样同一屏里的所有分隔条对「今天 / 昨天」的判断是一致的。
 */
export function gapDividerParts(ts: number, now: number, locale: string): GapDividerParts {
  const d = new Date(ts)
  const n = new Date(now)
  const time = clockTime(d, locale)
  const tsDay = localDayKey(d)
  if (tsDay === localDayKey(n)) return { kind: 'time', time }
  // now 的前一个本地日历日（用日期构造，不用「减 24h」—— 夏令时也不过界错位）。
  const prevDay = localDayKey(new Date(n.getFullYear(), n.getMonth(), n.getDate() - 1))
  if (tsDay === prevDay) return { kind: 'yesterday', time }
  const sameYear = d.getFullYear() === n.getFullYear()
  const date = d.toLocaleDateString(
    locale,
    // 年份只在跨年时才补，平时保持 `Oct 16` 这种短格式。
    sameYear ? { month: 'short', day: 'numeric' } : { month: 'short', day: 'numeric', year: 'numeric' },
  )
  return { kind: 'older', date, time }
}

/** 分隔条的 hover 全量时间（title 用）：`Oct 16, 2026, 8:04 PM` 这一级。 */
export function gapDividerAbsolute(ts: number, locale: string): string {
  return new Date(ts).toLocaleString(locale, { dateStyle: 'medium', timeStyle: 'short' })
}
