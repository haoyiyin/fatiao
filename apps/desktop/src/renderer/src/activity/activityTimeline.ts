/**
 * 活动页时间线的纯函数层（spec §2.4）。
 *
 * 只做一件事：把「会话 / 自动化运行 / 审批记录」三条 lane 合成一条按时间倒序的
 * 记录列表。不碰 React、不碰 i18n、不碰 window.api —— 页面负责取数与文案，这里
 * 负责形状与顺序，自检（activityTimeline.selfcheck.mjs）直接打它。
 */

/** 会话侧输入：只用到 id / title / firstMessageAt / updatedAt / messages 的长度。 */
export interface ActivitySessionInput {
  id: string
  /** 原样透传（空串允许）：兜底文案是页面的事，不在这里发明。 */
  title: string
  /** 首条消息的时间。缺失 ⇒ 退回 updatedAt；但没有消息就整条不产出（规则 1）。 */
  firstMessageAt?: number
  updatedAt: number
  /** 只用来判断「有没有内容」；未发送草稿的 messages 为空。 */
  messages?: readonly unknown[]
}

/** 审批侧输入：preload 的 activityApprovals() 返回的 ApprovalRow（spec §2.3）。 */
export interface ActivityApprovalInput {
  ts: number
  toolName: string
  allow: boolean
  source: string
  reason: string
  sessionId?: string
}

/** 自动化侧输入：preload 的 activityAutomation() 返回的 AutomationRow（spec §2.3）。 */
export interface ActivityAutomationInput {
  ts: number
  jobId: string
  status: string
  tool?: string
  sessionId?: string
  message?: string
}

export type ActivityKind = 'session' | 'automation' | 'approval'

/** 一页时间线的一行。detail 缺失即「不填」，不写空串占位。 */
export interface ActivityItem {
  id: string
  ts: number
  kind: ActivityKind
  title: string
  detail?: string
  sessionId?: string
  allow?: boolean
}

/** limit 缺省值（规则 6）。模块内私有，避免多一个对外出口。 */
const DEFAULT_LIMIT = 100

/** 有限数字才当时间用；坏值退回 0，比较器才不会退化出 NaN（保证排序是全序）。 */
function finiteTs(ts: unknown): number {
  return typeof ts === 'number' && Number.isFinite(ts) ? ts : 0
}

/** firstMessageAt 只有「有限数字」才算存在，其余（缺失/null/NaN）一律当缺失。 */
function finiteOrNull(ts: unknown): number | null {
  return typeof ts === 'number' && Number.isFinite(ts) ? ts : null
}

/** messages 只数个数：非数组但存在也算一条（防御式，正常输入是数组）。 */
function messageCount(messages: readonly unknown[] | undefined): number {
  if (Array.isArray(messages)) return messages.length
  return messages ? 1 : 0
}

function isFilled(value: unknown): boolean {
  return typeof value === 'string' && value.length > 0
}

/**
 * 稳定且唯一的 id：`kind:...` 的形式，重复行再加 `#2`、`#3`。
 * 规则 5 用 id 做同 ts 的次级排序，所以 id 必须唯一；这里不读任何 Map 的迭代顺序，
 * taken 只当集合用。
 */
function takeId(base: string, taken: Set<string>): string {
  let id = base
  let n = 2
  while (taken.has(id)) {
    id = `${base}#${n}`
    n += 1
  }
  taken.add(id)
  return id
}

/** 规则 6：limit 非数字 / NaN / <=0 ⇒ 默认 100；否则 Math.max(1, Math.floor(limit))。 */
function resolveLimit(limit: number | undefined): number {
  if (typeof limit !== 'number' || !Number.isFinite(limit) || limit <= 0) return DEFAULT_LIMIT
  return Math.max(1, Math.floor(limit))
}

/**
 * 合并三条 lane ⇒ 排序 ⇒ 截断。
 *
 * 1. 会话 ts = firstMessageAt ?? updatedAt；firstMessageAt 缺失且 messages 为空 ⇒
 *    不产出（未发送草稿不算记录）。
 * 2. 会话 kind='session'，title 原样透传，detail 不填。
 * 3. 审批 kind='approval'，title = toolName，detail = reason，allow 透传。
 * 4. 自动化 kind='automation'，title = tool ?? jobId，detail = message（缺失不填）。
 * 5. ts 降序；同 ts 按 id 升序（确定性，不依赖任何迭代顺序）。
 * 6. limit 默认 100。
 * 7. 三条 lane 都要出现，没有「只有会话」的捷径。
 */
export function buildActivityTimeline(
  input: {
    sessions: readonly ActivitySessionInput[]
    automation: readonly ActivityAutomationInput[]
    approvals: readonly ActivityApprovalInput[]
  },
  opts?: { limit?: number },
): ActivityItem[] {
  const items: ActivityItem[] = []
  const taken = new Set<string>()
  const sessions = input?.sessions ?? []
  const automation = input?.automation ?? []
  const approvals = input?.approvals ?? []

  // ── 会话（规则 1 + 2）──
  for (const s of sessions) {
    if (!s) continue
    const first = finiteOrNull(s.firstMessageAt)
    if (first === null && messageCount(s.messages) === 0) continue
    items.push({
      id: takeId(`session:${s.id}`, taken),
      ts: first ?? finiteTs(s.updatedAt),
      kind: 'session',
      // title 逐字透传：空串留给页面兜底，detail 不填。
      title: typeof s.title === 'string' ? s.title : '',
      sessionId: s.id,
    })
  }

  // ── 自动化运行（规则 4）──
  for (const r of automation) {
    if (!r) continue
    items.push({
      id: takeId(`automation:${finiteTs(r.ts)}:${r.jobId}`, taken),
      ts: finiteTs(r.ts),
      kind: 'automation',
      title: isFilled(r.tool) ? (r.tool as string) : String(r.jobId ?? ''),
      ...(isFilled(r.message) ? { detail: r.message as string } : {}),
      ...(isFilled(r.sessionId) ? { sessionId: r.sessionId as string } : {}),
    })
  }

  // ── 审批记录（规则 3）──
  for (const a of approvals) {
    if (!a) continue
    items.push({
      id: takeId(`approval:${finiteTs(a.ts)}:${a.toolName}`, taken),
      ts: finiteTs(a.ts),
      kind: 'approval',
      title: isFilled(a.toolName) ? a.toolName : '',
      detail: isFilled(a.reason) ? a.reason : '',
      allow: a.allow === true,
      ...(isFilled(a.sessionId) ? { sessionId: a.sessionId as string } : {}),
    })
  }

  // 规则 5：先 ts 降序，同 ts 按 id 升序。显式比较器 ⇒ 结果与插入顺序无关。
  items.sort((a, b) => {
    if (a.ts !== b.ts) return b.ts - a.ts
    if (a.id === b.id) return 0
    return a.id < b.id ? -1 : 1
  })

  // 规则 6
  return items.slice(0, resolveLimit(opts?.limit))
}
