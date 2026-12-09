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
   * 需要写入位置才建的，不是因为用户发过消息。`isHistoryRow` 把它当"非历史"，绝不进列表。
   */
  draft?: boolean | null
  /** #281 — 会话绑定的项目绝对路径；未绑定为 null。 */
  projectPath?: string | null
  // Additional fields added by LeftSidebar after mapping
  title?: string | null
  running?: boolean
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
  /** #281 — UI locale，用于 Default 组标签本地化。 */
  locale?: string
}

/** @deprecated Use groupByProject instead. Returns grouped result flattened for backward compatibility. */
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
 * 侧栏要显示什么：`{ mainChat, rows }` (deprecated, use groupByProject).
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
  const grouped = groupByProject(sessions, opts)
  // Flatten all groups for backward compatibility
  const rows = [...grouped.groups.flatMap((g) => g.sessions), ...grouped.defaultGroup.sessions] as T[]
  return { mainChat: grouped.mainChat, rows }
}

/** #281 — 按 projectPath 分组会话：返回 `{ groups, default }`。*/
export interface ProjectGroup {
  /** Normalized grouping key (slashes folded, trailing separators stripped, Windows case folded). */
  projectPath: string
  /** First raw OS path seen for this key — use this for IPC / new-session dispatch so casing survives. */
  rawProjectPath?: string
  label: string // basename of rawProjectPath
  sessions: SidebarSession[]
}

export interface GroupedSidebarRows<T extends SidebarSession> {
  mainChat: T | null
  groups: ProjectGroup[]
  defaultGroup: ProjectGroup
}

/** 从绝对路径计算显示标签：strip trailing slashes/backslashes before splitting so `/foo/bar/` -> `bar` and `C:\proj\` -> `proj`. */
export function projectPathLabel(absolutePath: string): string {
  // Strip trailing separators while preserving POSIX root (`/`) and drive root (`C:\`).
  const path = absolutePath.replace(/[/\\]+$/, '')
  if (path === '') return absolutePath
  if (/^[A-Za-z]:$/.test(path)) return `${path}\\`
  const parts = path.split(/[/\\]/)
  return parts[parts.length - 1] || absolutePath
}

/**
 * The single project-path key rule used by grouping, search auto-expand and rename.
 * `C:\proj\` and `C:/proj` both become `c:/proj`; drive roots keep their slash
 * (`C:\` -> `c:/`).
 */
export function normalizeProjectPathKey(path: string): string {
  let key = path.replace(/[/\\]+$/, '')
  if (key === '') return ''
  if (/^[A-Za-z]:$/.test(key)) return `${key.toLowerCase()}/`
  key = key.replace(/\\/g, '/')
  if (/^[A-Za-z]:/.test(key)) key = key.toLowerCase()
  return key
}

/**
 * Auto-expand groups that matched the current search. Returns `prev` by reference
 * when every match is already expanded, so React skips the render and the
 * localStorage effect does not re-fire (sidebar search used to write thousands of
 * times per second).
 */
export function expandGroupsForSearch(prev: Set<string>, matched: Iterable<string>): Set<string> {
  let next: Set<string> | null = null
  for (const key of matched) {
    if (prev.has(key)) continue
    if (!next) next = new Set(prev)
    next.add(key)
  }
  return next ?? prev
}

/**
 * 侧栏会话按项目分组：{ groups, default }。
 *
 * 规则：
 *   · 主 chat 单独返回（不进组）。
 *   · 普通过滤规则同 buildSidebarRows（auto_sess_*、草稿等排除）。
 *   · 按 durable `projectPath` 分组；null 归入 Default。
 *   · 项目组排序：先按 label 升序，再按 path 升序；Default 永远最后。
 *   · 每组内会话按 updatedAt 降序。
 *   · 每个会话只出现一次。
 */
export function groupByProject<T extends SidebarSession>(
  sessions: readonly T[],
  opts: SidebarRowsOptions = {},
): GroupedSidebarRows<T> {
  const list = Array.isArray(sessions) ? [...sessions] : []
  const maxBackground = opts.maxBackground ?? MAX_BACKGROUND_SESSIONS
  const scoped = opts.botId
    ? list.filter((s) => sidebarSessionBotId(s) === opts.botId)
    : list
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

  const allRows = [...cappedUser, ...cappedBackground]
  const activeSession = opts.activeSessionId ? allRows.find((s) => s.id === opts.activeSessionId) ?? null : null

  // 分组：空/纯空白 projectPath 归入 Default，其他按 path 分组
  const groupsMap = new Map<string, T[]>()
  const rawPathByKey = new Map<string, string>()
  const defaultSessions: T[] = []
  for (const s of allRows) {
    if (!s.projectPath || s.projectPath.trim().length === 0) {
      defaultSessions.push(s)
    } else {
      const key = normalizeProjectPathKey(s.projectPath)
      if (!rawPathByKey.has(key)) rawPathByKey.set(key, s.projectPath)
      const existing = groupsMap.get(key) ?? []
      existing.push(s)
      groupsMap.set(key, existing)
    }
  }

  // 构建组对象：label = basename(raw path)，排序键 = [label, path]
  const groups: ProjectGroup[] = Array.from(groupsMap.entries()).map(([path, sessions]) => {
    const rawProjectPath = rawPathByKey.get(path) ?? path
    return {
      projectPath: path,
      rawProjectPath,
      label: projectPathLabel(rawProjectPath),
      sessions,
    }
  })

  // 排序：先按 label 升序，再按 path 升序
  groups.sort((a, b) => {
    const cmp = a.label.localeCompare(b.label)
    if (cmp !== 0) return cmp
    return a.projectPath.localeCompare(b.projectPath)
  })

  // Default 永远最后
  const defaultGroup: ProjectGroup = { projectPath: '', label: 'Default', sessions: defaultSessions }

  return { mainChat, groups, defaultGroup }
}
