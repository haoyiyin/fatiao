/**
 * 侧栏会话列表的行筛选/排序 — spec §3 A6。
 *
 * 纯函数：不 import React / antd / i18n，也不碰任何存储。它是原来
 * `LeftSidebar.tsx` 里那段内联 filter/sort 的搬版，**可见集合逐条等价**（同进同出，
 * `sidebarRows.selfcheck.mjs` 拿旧内联实现做集合对照），只是多了两条：
 *   · 主 chat（`MAIN_CHAT_ID`）**单独返回**，绝不进 `rows`（spec §0.2「会话列表里不出现它」）；
 *   · 背景运行（`plugin_sess_*`）整组排在普通会话之后（旧内联实现最后多了一次全局
 *     降序，所以时间新的背景行会插到普通会话前面；这里按 spec §3 A6 的字面规则排在后面）。
 *
 * `SidebarSession` 是结构最小集，`Session` 天然满足；函数写成泛型，所以
 * `LeftSidebar` 传 `store.sessions` 出来仍然是 `Session[]`，行内渲染不用转型。
 */
import { botIdFromMainChatId, isMainChat } from './mainChat'
import { isBackgroundSessionId, MAX_BACKGROUND_SESSIONS } from './sessionCap'
import { isAutoSessionId, isHistoryRow } from './sessionAdopt'

/** 列表需要的那几个字段（`Session` 的结构子集）。 */
export interface SidebarSession {
  id: string
  updatedAt: number
  messages?: readonly unknown[]
  sessionDir?: string | null
  folderName?: string | null
  /** #249 — owner bot. Absent = `default` (every pre-#249 row / hand-built test row). */
  botId?: string
  /**
   * 工具面物化标记（`main/session/store.ts#SessionIndexEntry.draft`）：目录是因为某个包
   * 需要写入位置才建的，不是因为用户发过消息。`isHistoryRow` 把它当“非历史”，绝不进列表。
   */
  draft?: boolean | null
}

export interface SidebarRowsOptions {
  /** 用户会话最多显示几条；省略＝此处不再裁（列表上限由 sessionCap 在存储层负责）。 */
  maxSessions?: number
  /** 背景运行（`plugin_sess_*`）最多显示几条，默认 `MAX_BACKGROUND_SESSIONS`（50）。 */
  maxBackground?: number
  /** 当前选中的会话：被上限切掉也要留着，与 sessionCap 的 active pinning 同一条规则。 */
  activeSessionId?: string | null
  /**
   * #249 — 只看这个 Bot 的会话（主 chat + 子会话）。省略 = 全部 Bot（老调用方），
   * 所以「看到所有东西」仍是默认行为，切换 Bot 是调用方显式传值的效果。
   */
  botId?: string
}

export interface SidebarRows<T extends SidebarSession> {
  /** 主 chat 行本身（没有则 null）。它永远不在 `rows` 里。 */
  mainChat: T | null
  /** 会话列表的显示行：普通会话在前、背景运行在后，两组各自按 `updatedAt` 降序。 */
  rows: T[]
}

const byUpdatedDesc = (a: SidebarSession, b: SidebarSession): number => b.updatedAt - a.updatedAt

/** #249 — 一个会话属于哪个 Bot：行上的 `botId`，否则 id 形状（`main_<botId>`），否则 `default`。 */
export function sidebarSessionBotId(s: { id: string; botId?: string }): string {
  return s.botId ?? botIdFromMainChatId(s.id) ?? 'default'
}

/**
 * 截断并保住 active：先把它摘出来、放回 kept 首位，剩下的补满 cap。
 * `sessionCap.capSessions` 用的是同一个手法，两处语义不要分叉。
 * 没给 active（或 active 不在这一组里）时就是普通的 `slice(0, cap)`，与旧内联实现一致。
 */
function capByPinnedActive<T extends SidebarSession>(rows: readonly T[], cap: number, activeSessionId?: string | null): T[] {
  if (!(cap >= 0) || rows.length <= cap) return [...rows]
  const pinned = activeSessionId ? rows.find((s) => s.id === activeSessionId) ?? null : null
  const rest = rows.filter((s) => s !== pinned)
  if (!pinned) return rest.slice(0, cap)
  return [pinned, ...rest.slice(0, Math.max(0, cap - 1))]
}

/**
 * 侧栏要显示什么：`{ mainChat, rows }`。
 *
 * 规则（逐条对应旧的 `LeftSidebar` 内联代码）：
 *  1. 主 chat 不进列表（单独返回）。
 *  2. `auto_sess_*`（老调度器的自动化历史）不进列表 — 沿用现规则。
 *  3. 未发送草稿（没有 sessionDir/folderName，且 messages 为空）不算历史，不进列表。
 *     带 `draft: true` 的行一律不算历史（工具面物化：`+` 挂载时 todo 包调
 *     `ensureSessionDir` 建了目录，但用户什么都没发）——这是 QA-1026 §1 的入口之一。
 *  4. `plugin_sess_*`（automation 包的真实运行）进列表，但最多 `maxBackground` 条，
 *     并且整组排在普通会话之后（磁盘留全量，只裁列表，同 sessionCap 的口径）。
 *  5. 两组内部按 `updatedAt` 降序。
 */
export function buildSidebarRows<T extends SidebarSession>(
  sessions: readonly T[],
  opts: SidebarRowsOptions = {},
): SidebarRows<T> {
  const list = Array.isArray(sessions) ? [...sessions] : []
  const maxBackground = opts.maxBackground ?? MAX_BACKGROUND_SESSIONS
  // #249 — Bot 归属先裁一遍：切换 Bot 看到的就是「它自己的主 chat + 子会话」，别的
  // Bot 的行（包括它自己的 `main_<bot>`）一行都不进来。省略 botId 时不过滤。
  const scoped = opts.botId
    ? list.filter((s) => sidebarSessionBotId(s) === opts.botId)
    : list
  // 主 chat 单独摘出来。负向对照的靶子就是下面那行的 `!isMainChat(s.id)`：
  // 删掉它，主 chat 会带着永久累积的上下文混进会话列表。
  const mainChat = scoped.find((s) => isMainChat(s.id)) ?? null
  const candidates = scoped
    .filter((s) => !isMainChat(s.id) && !isAutoSessionId(s.id) && isHistoryRow(s))
    .sort(byUpdatedDesc)

  const userRows = candidates.filter((s) => !isBackgroundSessionId(s.id))
  const backgroundRows = candidates.filter((s) => isBackgroundSessionId(s.id))

  const cappedUser = typeof opts.maxSessions === 'number'
    ? capByPinnedActive(userRows, opts.maxSessions, opts.activeSessionId)
    : userRows
  const cappedBackground = capByPinnedActive(backgroundRows, maxBackground, opts.activeSessionId)

  // 普通会话在前、背景运行整组在后（两组内部都已按 updatedAt 降序）。
  return { mainChat, rows: [...cappedUser, ...cappedBackground] }
}
