/**
 * 动态页（spec §4 Lane D-8，lane D 定稿；QA-174 §3b 改成 Muse 式信息流）。
 *
 * 结构（自上而下）：
 *   1. 大标题 `activity.usageTitle`（「热力图」）= 从首页搬过来的 TaskHeatmap
 *      （复用现成组件，一行不改）。
 *   2. 大标题 `activity.timeline`（「动态」）+ `Segmented` **四档**：
 *      全部 / 事件 / 审批 / 产物（这一段按 QA-174 保持**文字**分段，不改图标）。
 *   3. 信息流本体（QA-174 §3b）：**没有 card / 边框 / 行背景 / 分割线**。
 *      每行 = 左侧图标 + 右侧三行左对齐文字：
 *        · 事件行（#177 addendum）：左列是 **20px 裸 emoji**（`flex: '0 0 20px'` /
 *          `fontSize: 20` / `lineHeight: 1` / `aria-hidden`，**不裹** ICON_TILE_STYLE）；
 *        · 审批 / 产物行：左侧仍是 44×44 圆角图标块（SafetyCertificate / FileText）。
 *      三行文字（两页共用）：
 *        · title（主色、600、17px，可换行）
 *        · subtitle（次要色、15px，最多两行；意图 → 结果，绝不出现裸工具名）
 *        · timestamp（13px、更暗，**左对齐在文字列里**，不右浮）
 *      行与行之间 ~24px；整条流是一个滚动组。
 *      **日期分节**：「今天」/「昨天」/具体日期，粗体 20px、左对齐、距本组第一行 ~24px。
 *
 * 审批行（QA-174 §3c）：主进程已经把同一次 run（或同会话 10 分钟窗口）的审批塌成
 * 一行（`activity/approvalGroups.ts`），这里只负责**展开**——点行（或 Enter/Space）
 * 切换它下面那句一句的决策清单，chevron 给出可展开的暗示，`aria-expanded` 给读屏。
 * **不新增任何 IPC**：清单就是组行自带的 `decisions[]`。
 *
 * 用户口径（spec 明确）：**这一页没有会话列，也没有任何「跳回会话」的点击**。
 * 产物行只在 `exists` 为真时可点，点开走 `onOpenArtifact(artifactId, sessionId)`
 * （AppShell 那侧 = select session + `ui/selectArtifact`）。`exists === false`（文件没了 /
 * 会话删了）时整行是死文本，副标题写「已失效」。
 *
 * 取数：三路各自独立（Promise.all + 各自 ok 标记），一路坏不拖累其它两路，只点亮
 * `activity.loadError` 的 warning Alert。坏数据/缺 API 都不 throw、不白屏。
 *
 * QA-1026 §3：外层信封**三种形状都吃**（`{ok,value:{items}}` / `{ok,value:[...]}` / 裸数组），
 * 行内 ts 允许数字字符串；非空 payload 被 map 全丢掉时打 `console.warn` 留痕。
 *
 * #177 addendum（hide until copyReady，无 spinner）：
 *   - 事件行只有 `copyReady === true` 才画；模板句（`copyReady: false`）留在内存里等
 *     `activity:events-updated` 推送按 id 覆盖成 `true` 后出现 —— 不闪模板。
 *   - 这条时间线**没有** `<Spin>`：初始 IPC 只读盘，等待时就是空白。
 *   - Empty 的条件是 `events.length + approvals.length + artifacts.length === 0`（加载完成后），
 *     不是 `visible.length` —— pending 事件算「有数据」，空态不许闪。
 *
 * 样式只用现有 CSS 变量 + 行内 style（不新建 css 文件 —— App.css 不归本 lane）。
 */
import { useEffect, useMemo, useState, type CSSProperties, type KeyboardEvent } from 'react'
import { Alert, Segmented, Typography } from 'antd'
import {
  CheckCircleOutlined,
  CloseCircleOutlined,
  DownOutlined,
  FileTextOutlined,
  RightOutlined,
  SafetyCertificateOutlined,
} from '@ant-design/icons'
import { useSettings } from '../state/SettingsContext'
import { t } from '../i18n/i18n'
import { TaskHeatmap } from '../chat/TaskHeatmap'

const { Text } = Typography

interface ActivityPageProps {
  /**
   * 产物行的唯一出口（AppShell 传入）：选中产物所属会话 + `ui/selectArtifact`。
   * 只在 `exists === true` 时才会被调用；不传时所有行都不可点，页面照常渲染。
   */
  onOpenArtifact?: (artifactId: string, sessionId: string) => void
}

/** 过滤档位：全部 / 事件 / 审批 / 产物。 */
type ActivityFilter = 'all' | 'usage' | 'approval' | 'artifact'

/**
 * 记录栏的一行（`activity:usage` 的形状，主进程 activity/events.ts）。
 *
 * #177：`summary` = 第一行（模板句，或后台 LLM 覆盖后的自然句），`subtitle` = 第二行
 * （模板 = 空串；只有 LLM 会填）。`FeedRow` 在 `subtitle.length === 0` 时**不画**第二行。
 *
 * #177 addendum：`copyReady` 是布尔。为 `false` 时这一行**不画**（模板句不闪），
 * 等 `activity:events-updated` 推送把它 merge 成 `true` 才出现。
 *
 * #177 addendum 2：`emoji` 是 LLM 按事件内容自己挑的一枚表情（左列 20px 裸 emoji）。
 * 空串 = 还没有可画的 emoji（模板行 / 推送不带 emoji）⇒ 这一行同样不画。
 */
interface EventRow {
  id: string
  ts: number
  sessionId: string
  title: string
  summary: string
  subtitle: string
  messageCount: number
  artifactCount: number
  /** LLM 给的那枚 emoji（模板行 = ''；空串不可画）。 */
  emoji: string
  copyReady: boolean
  kind: 'event'
}

/** 审批组里的一条决策（主进程 `approvalGroups.ts` 的 decisions[]，句子不重拼）。 */
interface ApprovalDecisionRow {
  ts: number
  title: string
  allow: boolean
}

/**
 * 审批栏的一行：主进程出的组行（QA-174 §3c）。
 * `detail` 是**只有计数**的副标题（「允许 3 项 · 拒绝 1 项」），`decisions[]` 是展开
 * 后的逐条句子；`grouped:false` 的旧形状（无 decisions）也吃得下，退化成一条。
 */
interface ApprovalRow {
  id: string
  ts: number
  allowCount: number
  denyCount: number
  title: string
  detail: string
  risk?: string
  decisions: ApprovalDecisionRow[]
  sessionId?: string
  runId?: string
}

/** 产物栏的一行（`activity:artifacts` 的形状，主进程 activity/artifacts.ts）。 */
interface ArtifactRow {
  id: string
  artifactId: string
  sessionId: string
  title: string
  format: string
  status: string
  ts: number
  exists: boolean
}

/** 一路 IPC 的取数结果：ok=false 表示这一路读失败（形状不对/抛错/ok:false）。 */
type ReadResult<T> = { ok: boolean; rows: T[] }

/** preload 的 Result 形状（本仓没有共享导出，按形状读）。`value` 有三种可能形态。 */
type ResultLike = { ok?: boolean; value?: unknown }

/* @activity-rows-pure-start —— 取数/映射的纯函数（activityRows.selfcheck 直接从源码里抠出来跑）*/
function str(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

function optStr(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

/**
 * 数字 / 「数字字符串」⇒ 有限数；其余（undefined / null / 空串 / 布尔 / 对象）⇒ null。
 *
 * 为什么要有「数字字符串」这一支：ts 走 IPC 时可能被序列化成字符串（真机 mac/arm 上
 * `activityApprovals` 的 decisions[].ts 就是这样）。旧代码用「typeof === 'number' &&
 * Number.isFinite」一刀切把这种行整条丢掉 —— 审批档因此渲染成 0 行。这里只放宽「同一个
 * 值的两种表示」，不放宽「这个值到底存不存在」。
 */
function num(value: unknown): number | null {
  const n =
    typeof value === 'number'
      ? value
      : typeof value === 'string' && value.trim() !== ''
        ? Number(value)
        : Number.NaN
  return Number.isFinite(n) ? n : null
}

function count(value: unknown): number {
  const n = num(value)
  return n === null ? 0 : Math.max(0, Math.floor(n))
}

/**
 * Result<unknown> ⇒ 原始行数组。三种信封形状都吃（与 `SessionContext.tsx:1751` 里
 * `artifactList` 已经在做的 `Array.isArray(res) ? res : res.ok ? res.value : []` 同一条规则）：
 *
 *   ① `{ ok: true, value: { items: [...] } }` ← 本仓 IPC 信封（activityIpc 的 success({items})）
 *   ② `{ ok: true, value: [...] }`           ← 薄 preload / 老封装，value 直接是数组
 *   ③ `[...]`（裸数组）                       ← harness mock / 直接 resolve 数组的老 preload
 *
 * `ok: false` / 非对象 / 认不出形状 ⇒ 仍然算「这一路失败」（`ok: false` + 空数组）。
 * 放宽的只是**外层信封**，行级校验（每一条自己过 map）一点没动。之前只认 ①，于是 ②③
 * 被静默折成 `{ok:false}` —— 页面既不显示行，也拿不到任何提示。
 */
function unwrapRows(res: unknown): { ok: boolean; rows: Record<string, unknown>[] } {
  const r = (res ?? null) as ResultLike | null
  let items: unknown = null
  if (Array.isArray(r)) {
    items = r
  } else if (r && typeof r === 'object') {
    if (r.ok !== true) return { ok: false, rows: [] }
    const value = (r as { value?: unknown }).value
    if (Array.isArray(value)) items = value
    else if (value && typeof value === 'object' && Array.isArray((value as { items?: unknown }).items)) {
      items = (value as { items: unknown }).items
    }
  }
  if (!Array.isArray(items)) return { ok: false, rows: [] }
  const rows: Record<string, unknown>[] = []
  for (const it of items as unknown[]) {
    if (it && typeof it === 'object' && !Array.isArray(it)) rows.push(it as Record<string, unknown>)
  }
  return { ok: true, rows }
}

/** 记录行 ⇒ EventRow。没有 sessionId 的行丢掉（它是产物归属/事件标识的一部分）。 */
function toEventRow(row: Record<string, unknown>): EventRow | null {
  const ts = num(row.ts)
  if (ts === null) return null
  const sessionId = str(row.sessionId)
  if (!sessionId) return null
  const summary = str(row.summary)
  if (summary.length === 0) return null
  return {
    id: optStr(row.id) ?? `event:${sessionId}:${ts}`,
    ts,
    sessionId,
    title: str(row.title),
    summary,
    // #177：第二行。模板行是空串（老宿主没有这个字段也退化成空串）——FeedRow 会跳过它。
    subtitle: str(row.subtitle),
    messageCount: count(row.messageCount),
    artifactCount: count(row.artifactCount),
    // #177 addendum 2：左列 20px 裸 emoji 由 LLM 给；缺失 / 脏值 ⇒ 空串（不可画）。
    emoji: str(row.emoji),
    // #177 addendum：只有**真布尔 true** 才算就绪；缺失 / 非 true（含 'true' 字符串）⇒ false。
    copyReady: row.copyReady === true,
    kind: 'event',
  }
}

/**
 * decisions[] ⇒ 展开后的决策清单。
 *
 * 旧规则是「ts 不是有限数字 **或** title 是空 ⇒ 整条丢掉」，于是跨 IPC 序列化成字符串的
 * `ts` 会把**每一条**都丢掉，组的 decisions 变空（`grouped:false` 的兜底也不会触发，因为
 * raw 确实是数组）。新规则只丢「真正不可用的行」（不是对象）：
 *   · ts 用 `num()` 强转，拿不到就退回组的时间戳（时间不精确，胜过整条消失）；
 *   · title 空着**留在原地**，由调用侧用组标题兜一句（`toApprovalRow` 里补）。
 */
function toDecisions(
  raw: unknown,
  fallbackTs: number,
  fallbackTitle: string,
  fallbackAllow: boolean,
): ApprovalDecisionRow[] {
  if (!Array.isArray(raw)) return [{ ts: fallbackTs, title: fallbackTitle, allow: fallbackAllow }]
  const out: ApprovalDecisionRow[] = []
  for (const d of raw) {
    if (!d || typeof d !== 'object' || Array.isArray(d)) continue
    const o = d as Record<string, unknown>
    const ts = num(o.ts)
    out.push({ ts: ts === null ? fallbackTs : ts, title: str(o.title), allow: o.allow === true })
  }
  return out
}

/**
 * 组标题的兜底：主进程一定给 `title`；这一句只在它缺失/脏的时候顶上，保证「行在、句子短」
 * 而不是整行消失。复用现成的中性句 `activity.approval.groupTitleMixed`，不新增文案键。
 */
function fallbackApprovalTitle(n: number, locale: string): string {
  const k = Number.isFinite(n) ? Math.max(1, Math.floor(n)) : 1
  return t(locale, 'activity.approval.groupTitleMixed', { n: k })
}

/**
 * 组行的副标题**兜底**：主进程一定给 `detail`（「允许 3 项 · 拒绝 1 项」），这里只在
 * 它缺失/为空时用 i18n 的两条计数模板拼一份，免得行上出现一条空副标题。
 * 这是**兜底**，不是第二份文案实现 —— 正常路径永远用主进程的 `detail`。
 */
function fallbackDetail(allowCount: number, denyCount: number, locale: string): string {
  const parts: string[] = []
  if (allowCount > 0) parts.push(t(locale, 'activity.approval.allowed', { n: allowCount }))
  if (denyCount > 0) parts.push(t(locale, 'activity.approval.denied', { n: denyCount }))
  return parts.join(' · ')
}

/**
 * 审批行 ⇒ ApprovalRow。主进程已经把文案算好了（含聚合），这里**不**重新实现一遍
 * （那条规则只许有一个实现点）。
 *
 * 丢行只留给「真的不能用」：ts 连 `Number()` 都得不到。title 缺失 / decisions 里 ts 是
 * 字符串都**不**丢行 —— 前者用中性句兜底，后者退回组时间戳，结果是「行在、句子变短」
 * 而不是整行消失（真机上审批档渲染成 0 行就是这个原因）。
 * `grouped:false` 的老形状（无 decisions/无计数）退化成「一条决策」也照常显示。
 */
function toApprovalRow(row: Record<string, unknown>, locale: string): ApprovalRow | null {
  // ts 强转（跨 IPC 可能是字符串）；**只有**连数字都得不到的行才丢 —— 主进程一定写了 ts，
  // 拿不到就说明这一行真的不能用。
  const ts = num(row.ts)
  if (ts === null) return null
  const rawTitle = str(row.title)
  const decisions0 = toDecisions(row.decisions, ts, rawTitle, row.allow === true)
  // 组标题缺失 ⇒ 用中性句顶上（行保留，句子变短），再把空 title 的决策句补成组标题。
  const title = rawTitle.length > 0 ? rawTitle : fallbackApprovalTitle(decisions0.length, locale)
  const decisions = decisions0.map((d) => (d.title.length > 0 ? d : { ...d, title }))
  const allowFromDecisions = decisions.filter((d) => d.allow).length
  const allowCount = num(row.allowCount) !== null ? count(row.allowCount) : allowFromDecisions
  const denyCount =
    num(row.denyCount) !== null ? count(row.denyCount) : Math.max(0, decisions.length - allowFromDecisions)
  const sessionId = optStr(row.sessionId)
  const runId = optStr(row.runId)
  const risk = optStr(row.risk)
  return {
    id: optStr(row.id) ?? `approval:${ts}`,
    ts,
    allowCount,
    denyCount,
    title,
    detail: str(row.detail).length > 0 ? str(row.detail) : fallbackDetail(allowCount, denyCount, locale),
    decisions,
    ...(risk !== undefined ? { risk } : {}),
    ...(sessionId !== undefined ? { sessionId } : {}),
    ...(runId !== undefined ? { runId } : {}),
  }
}

/**
 * 产物行 ⇒ ArtifactRow。`exists` 必须是**布尔 true** 才算可点 —— 缺字段/脏值一律当
 * 死链（宁可少一次点击，也不能点到不存在的产物）。
 */
function toArtifactRow(row: Record<string, unknown>): ArtifactRow | null {
  const ts = num(row.ts)
  if (ts === null) return null
  const artifactId = str(row.artifactId)
  const sessionId = str(row.sessionId)
  if (!artifactId || !sessionId) return null
  return {
    id: optStr(row.id) ?? `artifact:${artifactId}`,
    artifactId,
    sessionId,
    title: str(row.title),
    format: str(row.format),
    status: str(row.status),
    ts,
    exists: row.exists === true,
  }
}

/**
 * 拉一路数据；抛错/超时都收敛成 ok:false，绝不把 reject 漏出 effect。
 *
 * `label` 只用于诊断：**非空 payload 被 map 全丢掉**时打一条 `console.warn` —— 这正是
 * 「IPC 说 ok:true n:2、页面却 0 行」在真机上最难查的那种静默归零，日志里必须留痕。
 */
async function readActivity<T>(
  call: () => Promise<unknown>,
  map: (row: Record<string, unknown>) => T | null,
  label = 'activity',
): Promise<ReadResult<T>> {
  try {
    const { ok, rows } = unwrapRows(await call())
    if (!ok) return { ok: false, rows: [] }
    const out: T[] = []
    for (const row of rows) {
      const mapped = map(row)
      if (mapped !== null) out.push(mapped)
    }
    if (out.length === 0 && rows.length > 0) {
      console.warn(
        `[activity] ${label}: ${rows.length} row(s) arrived from IPC but every row was dropped by the row mapper`,
        rows[0],
      )
    }
    return { ok: true, rows: out }
  } catch (err) {
    console.warn(`[activity] ${label}: read failed`, err)
    return { ok: false, rows: [] }
  }
}

/**
 * `activity:events-updated` 的 payload ⇒ 一条条 `{ id, title, subtitle, emoji }`。
 *
 * 主进程推的是 `{ items: [...] }`（和 `ideas:updated` 同一个形状）。坏 payload
 * （不是对象 / items 不是数组 / 老宿主）⇒ `[]`，页面上的行**一个字都不动**。
 * 行内不合规的条目直接丢掉（不猜文案）。
 *
 * #177 addendum 2：`emoji` 也一起收下（渲染端左列 20px 裸 emoji）；缺失 ⇒ 空串，
 * 由 `mergeEventCopy` 决定「空 emoji 不置 copyReady」（那一行继续不画）。
 */
function eventCopyItems(payload: unknown): { id: string; title: string; subtitle: string; emoji: string }[] {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return []
  const items = (payload as { items?: unknown }).items
  if (!Array.isArray(items)) return []
  const out: { id: string; title: string; subtitle: string; emoji: string }[] = []
  for (const it of items) {
    if (!it || typeof it !== 'object' || Array.isArray(it)) continue
    const o = it as Record<string, unknown>
    const id = str(o.id)
    const title = str(o.title)
    // title 空 = 没有可替换的第一行（主进程不会这么发），整条丢掉。
    if (id.length === 0 || title.length === 0) continue
    out.push({ id, title, subtitle: str(o.subtitle), emoji: str(o.emoji) })
  }
  return out
}

/**
 * 把后台改写结果按 `id` 并回内存里的行（#177）。
 *
 * 只换 `summary` / `subtitle` / `emoji`，并把 `copyReady` 置 `true`（行才允许上屏）：
 * `ts` / 顺序 / 计数一概不动（页面按 ts 排序，改写不该让它重排）。
 * 对不上的 id 直接忽略（行已经翻页/被删）。
 *
 * #177 addendum 2：**空 emoji 的推送不置 copyReady** —— 没有 emoji 的行画不出来
 * （左列是 20px 裸 emoji），宁可让它继续 hidden 等下一轮，也不要出现一条没有图标、
 * 或者带占位符的行。
 *
 * #177 addendum：`copyReady` 也是「有没有变」的一部分 —— 即使文字碰巧相同，
 * `copyReady: false → true` 也必须换一个新对象（否则行永远不出现）。
 */
function mergeEventCopy(
  rows: EventRow[],
  items: { id: string; title: string; subtitle: string; emoji?: string }[],
): EventRow[] {
  if (!Array.isArray(rows) || !Array.isArray(items) || items.length === 0) return rows
  const byId = new Map<string, { title: string; subtitle: string; emoji: string }>()
  // emoji 去空白：只有空白也算「没有 emoji」（主进程不会这么发，但坏 payload 不该让行上屏）。
  for (const it of items) {
    byId.set(it.id, { title: it.title, subtitle: it.subtitle, emoji: str(it.emoji).trim() })
  }
  let touched = false
  const out = rows.map((row) => {
    const next = byId.get(row.id)
    if (!next) return row
    // 空 emoji ⇒ 这一条推送还画不出来，行原样留着（继续 hidden）。
    if (next.emoji.length === 0) return row
    if (
      row.copyReady === true &&
      row.summary === next.title &&
      row.subtitle === next.subtitle &&
      row.emoji === next.emoji
    ) {
      return row
    }
    touched = true
    return { ...row, summary: next.title, subtitle: next.subtitle, emoji: next.emoji, copyReady: true }
  })
  return touched ? out : rows
}
/* @activity-rows-pure-end */

/**
 * zh*（zh、zh-hant、zh-CN…）一律按 zh-CN 出日期，其余照传。
 * 非法 locale 会让 toLocaleString 抛 RangeError —— 兜底回默认 locale。
 */
function formatTs(ts: number, locale: string): string {
  const code = /^zh(?:-|$)/i.test(String(locale ?? '')) ? 'zh-CN' : String(locale ?? '')
  try {
    return new Date(ts).toLocaleString(code || undefined)
  } catch {
    return new Date(ts).toLocaleString()
  }
}

/* @feed-pure-start —— 日期分节的两个纯函数（自检直接从源码里抠出来跑）*/
/**
 * 本地日历日的起点（00:00:00.000）。按**本地**时间切天，跨时区/夏令时都不会把
 * 23:59 和 00:01 算成同一天。
 */
function feedDayStart(ts: number): number {
  const d = new Date(ts)
  d.setHours(0, 0, 0, 0)
  return d.getTime()
}

/** 这是「今天」=(0)、「昨天」=(1)、还是更早（≥2）？负数（未来）也按今天算。 */
function feedDayOffset(ts: number, now: number): number {
  const dayMs = 24 * 60 * 60 * 1000
  const diff = feedDayStart(now) - feedDayStart(ts)
  return diff <= 0 ? 0 : Math.round(diff / dayMs)
}

/** 分节键（同一天的行落在同一节里）。 */
function feedDayKey(ts: number): string {
  const d = new Date(ts)
  return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`
}
/* @feed-pure-end */

/**
 * 分节标题：今天 / 昨天 / 具体日期（本地化）。所有文案都走 i18n 键，不在这里写死。
 */
function daySectionLabel(ts: number, now: number, locale: string): string {
  const offset = feedDayOffset(ts, now)
  if (offset === 0) return t(locale, 'activity.day.today')
  if (offset === 1) return t(locale, 'activity.day.yesterday')
  const code = /^zh(?:-|$)/i.test(String(locale ?? '')) ? 'zh-CN' : String(locale ?? '')
  try {
    return new Date(ts).toLocaleDateString(code || undefined)
  } catch {
    return new Date(ts).toLocaleDateString()
  }
}

/**
 * 产物格式 ⇒ 文案键。必须覆盖 `main/artifact/schema.ts` 的 `ArtifactFormat` **全 12 个成员**
 * （document / word / spreadsheet / app / image / html / pdf / file / office / doc / sheet / deck），
 * 否则 html、image、pdf 这些会被 fallback 成「文件」。旧的 `artifact.format.*`（无 activity.
 * 前缀）继续保留给别处的消费者，这里用带前缀的 `activity.artifact.format.*` 一组。
 */
const FORMAT_LABEL: Record<string, string> = {
  document: 'activity.artifact.format.doc',
  word: 'activity.artifact.format.doc',
  doc: 'activity.artifact.format.doc',
  office: 'activity.artifact.format.doc',
  spreadsheet: 'activity.artifact.format.sheet',
  sheet: 'activity.artifact.format.sheet',
  deck: 'activity.artifact.format.deck',
  app: 'activity.artifact.format.app',
  image: 'activity.artifact.format.image',
  html: 'activity.artifact.format.html',
  pdf: 'activity.artifact.format.pdf',
  file: 'activity.artifact.format.file',
}

/** 未知/脏值的兜底键（与 `file` 同一个键，不另造）。 */
const FORMAT_LABEL_FALLBACK = 'activity.artifact.format.file'

function formatLabel(format: string, locale: string): string {
  const key = Object.prototype.hasOwnProperty.call(FORMAT_LABEL, format)
    ? FORMAT_LABEL[format]
    : FORMAT_LABEL_FALLBACK
  return t(locale, key)
}

/** 产物状态 ⇒ 文案键：store 里只有 draft / final 两枚，其余按「草稿」当未知值。 */
const STATUS_LABEL: Record<string, string> = {
  draft: 'activity.artifact.status.draft',
  final: 'activity.artifact.status.final',
}

function statusLabel(status: string, locale: string): string {
  const key = Object.prototype.hasOwnProperty.call(STATUS_LABEL, status)
    ? STATUS_LABEL[status]
    : 'activity.artifact.status.draft'
  return t(locale, key)
}

/** 「全部」视图里的一行：kind 决定渲染哪一支，key 保证列表不重排。 */
type TimelineRow =
  | { key: string; ts: number; kind: 'usage'; event: EventRow }
  | { key: string; ts: number; kind: 'approval'; approval: ApprovalRow }
  | { key: string; ts: number; kind: 'artifact'; artifact: ArtifactRow }

/** 一天的分节（今天 / 昨天 / 日期）。 */
interface FeedSection {
  key: string
  label: string
  rows: TimelineRow[]
}

// ── Muse 式信息流的行内样式（no card / no border / no row background）──────────

/** 一行的外框：图标块 + 文字列，左对齐、顶对齐，行间 ~24px。 */
const FEED_ROW_STYLE: CSSProperties = {
  display: 'flex',
  alignItems: 'flex-start',
  gap: 12,
  width: '100%',
  minWidth: 0,
  padding: 0,
  margin: '0 0 24px 0',
  background: 'none',
  border: 'none',
}

/** 可点 / 可展开的行：只给手型光标（没有底色、没有 hover 底）。 */
const FEED_ROW_CLICKABLE_STYLE: CSSProperties = {
  cursor: 'pointer',
}

/** 44×44、圆角 12 的图标块（subtle fill），顶对齐到标题第一行。 */
const ICON_TILE_STYLE: CSSProperties = {
  flex: '0 0 44px',
  width: 44,
  height: 44,
  borderRadius: 12,
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'center',
  fontSize: 20,
  lineHeight: 1,
  color: 'var(--ft-text-secondary)',
  background: 'var(--ft-accent-muted)',
}

/**
 * 事件行的左列：**20px 裸 emoji**（#177 addendum）。
 *
 * 与灵感页（`IdeasPage.tsx`）事件可比列**逐字相同**的三个数：
 * `flex: '0 0 20px'` / `fontSize: 20` / `lineHeight: 1`；`aria-hidden`（装饰性，
 * 读屏只读 title 那一行）。没有 ICON_TILE_STYLE 的 44×44 / radius 12 / accent 底色 ——
 * 用户明确要求「动态和灵感都用 emoji，尺寸统一成 20」。
 */
const EVENT_EMOJI_STYLE: CSSProperties = {
  flex: '0 0 20px',
  fontSize: 20,
  lineHeight: 1,
  textAlign: 'center',
}

/** 第 1 行：标题（主色、600、14px，可换行）。round 2：字号降到 Skill / Plugin 页那一档。 */
const TITLE_STYLE: CSSProperties = {
  fontSize: 13,
  fontWeight: 600,
  lineHeight: 1.42,
  color: 'var(--ft-text)',
  overflowWrap: 'anywhere',
}

/** 第 2 行：副标题（次要色、13px，最多两行；意图 → 结果）。 */
const SUBTITLE_STYLE: CSSProperties = {
  fontSize: 13,
  lineHeight: 1.42,
  color: 'var(--ft-text-secondary)',
  marginTop: 2,
  display: '-webkit-box',
  WebkitBoxOrient: 'vertical',
  WebkitLineClamp: 2,
  overflow: 'hidden',
  overflowWrap: 'anywhere',
}

/** 第 3 行：时间（13px、更暗、**左对齐在文字列里**，不右浮）。 */
const TS_STYLE: CSSProperties = {
  fontSize: 13,
  lineHeight: 1.4,
  color: 'var(--ft-text-muted)',
  marginTop: 4,
  textAlign: 'left',
  fontVariantNumeric: 'tabular-nums',
}

/** 展开指示（chevron）：不占标题的宽度预算，靠右但不浮到行外。 */
const CHEVRON_STYLE: CSSProperties = {
  flex: '0 0 auto',
  alignSelf: 'flex-start',
  marginTop: 12,
  fontSize: 12,
  color: 'var(--ft-text-muted)',
}

/** 展开后的决策清单：缩进到文字列（图标块 44 + gap 12），没有边框/底色。 */
const DECISIONS_STYLE: CSSProperties = {
  margin: '-12px 0 24px 56px',
  display: 'flex',
  flexDirection: 'column',
  gap: 8,
}

/** 一条决策：小勾/叉 + 句子（句子是主进程出的原文，不在这里拼）。 */
const DECISION_ROW_STYLE: CSSProperties = {
  display: 'flex',
  alignItems: 'flex-start',
  gap: 8,
  fontSize: 13,
  lineHeight: 1.42,
  color: 'var(--ft-text-secondary)',
}

/** 日期分节标题：粗体 14px、左对齐、距本组第一行 ~24px（round 2：20 → 14）。 */
const DAY_HEADER_STYLE: CSSProperties = {
  fontSize: 13,
  fontWeight: 700,
  lineHeight: 1.3,
  color: 'var(--ft-text-title)',
  textAlign: 'left',
  margin: '24px 0 12px',
}

/**
 * 一行信息流：图标块 + 三行文字（title / subtitle / timestamp），可点或可展开时
 * 整行是 button 语义（Enter / Space 也触发），并给读屏 `aria-expanded`。
 */
function FeedRow(props: {
  /**
   * 左列内容：#177 addendum 2 起允许**两态** ——
   *  · `string` = 事件行的裸 emoji（20px、无 tile，`EVENT_EMOJI_STYLE`）；
   *  · `JSX.Element` = 审批 / 产物的既有图标（仍包在 44×44 的 `ICON_TILE_STYLE` 里）。
   */
  icon: JSX.Element | string
  title: string
  subtitle: string
  ts: number
  locale: string
  onClick?: () => void
  /** 可展开的行（审批）：true 时画 chevron + aria-expanded。 */
  expandable?: boolean
  expanded?: boolean
  /** 读屏用的一句话（含展开/收起动作）。 */
  ariaLabel?: string
  /** 悬停时 chevron 上的提示（「展开这 3 条审批」）。 */
  hoverHint?: string
}): JSX.Element {
  const clickable = typeof props.onClick === 'function'
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>): void => {
    if (!clickable) return
    if (e.key === 'Enter' || e.key === ' ' || e.key === 'Spacebar') {
      e.preventDefault()
      props.onClick?.()
    }
  }
  return (
    <div
      role={clickable ? 'button' : undefined}
      tabIndex={clickable ? 0 : undefined}
      aria-expanded={props.expandable ? props.expanded === true : undefined}
      aria-label={props.ariaLabel}
      onClick={clickable ? props.onClick : undefined}
      onKeyDown={clickable ? onKeyDown : undefined}
      style={clickable ? { ...FEED_ROW_STYLE, ...FEED_ROW_CLICKABLE_STYLE } : FEED_ROW_STYLE}
    >
      {typeof props.icon === 'string' ? (
        <span aria-hidden="true" style={EVENT_EMOJI_STYLE}>
          {props.icon}
        </span>
      ) : (
        <div style={ICON_TILE_STYLE}>{props.icon}</div>
      )}
      <div style={{ flex: '1 1 auto', minWidth: 0 }}>
        <div title={props.title} style={TITLE_STYLE}>
          {props.title}
        </div>
        {props.subtitle.length > 0 ? (
          <div title={props.subtitle} style={SUBTITLE_STYLE}>
            {props.subtitle}
          </div>
        ) : null}
        <div style={TS_STYLE}>{formatTs(props.ts, props.locale)}</div>
      </div>
      {props.expandable ? (
        <span title={props.hoverHint} aria-hidden="true" style={CHEVRON_STYLE}>
          {props.expanded ? <DownOutlined /> : <RightOutlined />}
        </span>
      ) : null}
    </div>
  )
}

export default function ActivityPage({ onOpenArtifact }: ActivityPageProps): JSX.Element {
  const { settings } = useSettings()
  const { locale } = settings

  const [events, setEvents] = useState<EventRow[]>([])
  const [approvals, setApprovals] = useState<ApprovalRow[]>([])
  const [artifacts, setArtifacts] = useState<ArtifactRow[]>([])
  const [loadError, setLoadError] = useState(false)
  const [loading, setLoading] = useState(true)
  const [filter, setFilter] = useState<ActivityFilter>('all')
  /** 展开的审批组（键 = 行的 key）。默认全收起。 */
  const [expandedKeys, setExpandedKeys] = useState<ReadonlySet<string>>(() => new Set<string>())

  // 三路 IPC 各自独立：一路坏不拖累其它两路，只把 loadError 点亮。方法缺失（老
  // preload / harness 未补 mock）同样收敛成 ok:false，不崩。审批/记录都要带上
  // locale：title/detail/summary 是主进程出的成品句子。
  useEffect(() => {
    let alive = true
    void (async () => {
      const api = window.api
      const [us, ap, ar] = await Promise.all([
        readActivity(() => api.activityUsage({ locale }), toEventRow, 'activityUsage'),
        readActivity(
          () => api.activityApprovals({ locale }),
          (row) => toApprovalRow(row, locale),
          'activityApprovals',
        ),
        readActivity(() => api.activityArtifacts(), toArtifactRow, 'activityArtifacts'),
      ])
      if (!alive) return
      setEvents(us.rows)
      setApprovals(ap.rows)
      setArtifacts(ar.rows)
      setLoadError(!us.ok || !ap.ok || !ar.ok)
      setLoading(false)
    })()
    return () => {
      alive = false
    }
  }, [locale])

  // #177：后台 LLM 文案改写完成（main → renderer 的 `activity:events-updated`）。
  // payload 是 `{ items: [{ id, title, subtitle }] }` —— 按 id 就地换掉那两行文字，
  // 不重拉整页、不重排、不动计数。坏 payload ⇒ 一个字都不动。卸载时 off()。
  useEffect(() => {
    const api = window.api as
      | { onActivityEventsUpdated?: (cb: (payload: unknown) => void) => () => void }
      | undefined
    if (typeof api?.onActivityEventsUpdated !== 'function') return undefined
    const off = api.onActivityEventsUpdated((payload) => {
      const items = eventCopyItems(payload)
      if (items.length === 0) return
      setEvents((prev) => mergeEventCopy(prev, items))
    })
    return () => {
      if (typeof off === 'function') off()
    }
  }, [])

  /**
   * 所有档位都归一成带 kind 的一行：渲染侧只认一种形状，「全部」时按 ts 倒序
   * 归并三路（三路各自已经有序，这里只做一次 merge）。
   *
   * #177 addendum：`kind === 'usage'` 且 `copyReady !== true` 的行**跳过** —— 模板句
   * 不许闪，LLM 文案就绪（推送 / 缓存命中）才让它进来。审批与产物永远画。
   * #177 addendum 2：`emoji` 为空的 usage 行也跳过 —— 左列是 20px 裸 emoji，
   * 没有 emoji 就没有图，宁可继续 hidden（正常路径下 overlay 只给带 emoji 的行置 ready）。
   */
  const visible = useMemo<TimelineRow[]>(() => {
    const merged: TimelineRow[] = [
      ...events
        .filter((row) => row.copyReady === true && row.emoji.length > 0)
        .map((row) => ({ key: `usage:${row.id}`, ts: row.ts, kind: 'usage' as const, event: row })),
      ...approvals.map((row) => ({ key: `approval:${row.id}`, ts: row.ts, kind: 'approval' as const, approval: row })),
      ...artifacts.map((row) => ({ key: `artifact:${row.id}`, ts: row.ts, kind: 'artifact' as const, artifact: row })),
    ]
    if (filter !== 'all') return merged.filter((row) => row.kind === filter)
    merged.sort((a, b) => b.ts - a.ts)
    return merged
  }, [events, approvals, artifacts, filter])


  /**
   * QA-1027 L6：**pending** 行数 —— 就是 visible 那条过滤丢掉的那些 usage 行
   * （`copyReady !== true` 或没有 emoji）。过去这类行在页面上什么都画不出来：
   * 三路长度和 > 0 ⇒ 不走空态；visible 为 0 ⇒ 分节是空的，body 整块空白。
   * 只数当前档位会展示的行：审批 / 产物档位下没有 pending 这回事。
   */
  const pendingCount = useMemo<number>(() => {
    if (filter !== 'all' && filter !== 'usage') return 0
    return events.filter((row) => !(row.copyReady === true && row.emoji.length > 0)).length
  }, [events, filter])

  /** 把（已按 ts 倒序的）行切成「今天 / 昨天 / 日期」分节。 */
  const sections = useMemo<FeedSection[]>(() => {
    const now = Date.now()
    const out: FeedSection[] = []
    for (const row of visible) {
      const key = feedDayKey(row.ts)
      const last = out.length > 0 ? out[out.length - 1] : undefined
      if (last && last.key === key) {
        last.rows.push(row)
        continue
      }
      out.push({ key, label: daySectionLabel(row.ts, now, locale), rows: [row] })
    }
    return out
  }, [visible, locale])

  /** 展开/收起一个审批组（同一个 key 反复点就是切换）。 */
  const toggleExpanded = (key: string): void => {
    setExpandedKeys((prev) => {
      const next = new Set(prev)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })
  }

  /**
   * 记录行：title = 第一行（主进程出的句子），subtitle = 第二行（同样来自主进程）。
   *
   * #177：计数**不再**在这里拼。模板句里没有计数，副标题是主进程 LLM 写的一句细节
   * （可能为空 ⇒ FeedRow 跳过第二行）。页面不再自己 join「N 次请求 · M 份产物」。
   *
   * #177 addendum 2：左列 = `row.emoji`（LLM 按事件内容自己挑的那枚 emoji，20px 裸字）。
   * 事件行不再用固定的「雷 / 自动化」类别图标：用户要的是 LLM 自由发挥的 emoji。
   */
  const renderEventRow = (row: EventRow, key: string): JSX.Element => {
    return (
      <FeedRow
        key={key}
        // #177 addendum 2：左列是 LLM 给的那枚 emoji（20px 裸 emoji，不裹 tile）。
        // 不再用固定的「雷 / 自动化」类别图标（那是旧形状，事件行不该有它）。
        icon={row.emoji}
        title={row.summary}
        subtitle={row.subtitle}
        ts={row.ts}
        locale={locale}
      />
    )
  }

  /**
   * 审批行：title = 组的主导决策文案；subtitle = 计数（允许 3 项 · 拒绝 1 项，可带风险句）。
   * 可展开：点行/Enter/Space 切换 decisions[] 的逐条句子；**没有新 IPC**。
   */
  const renderApprovalRow = (row: ApprovalRow, key: string): JSX.Element => {
    const expandable = row.decisions.length > 0
    const expanded = expandedKeys.has(key)
    const subtitle = row.risk ? `${row.detail} · ${row.risk}` : row.detail
    return (
      <div key={key}>
        <FeedRow
          icon={<SafetyCertificateOutlined />}
          title={row.title}
          subtitle={subtitle}
          ts={row.ts}
          locale={locale}
          expandable={expandable}
          expanded={expanded}
          ariaLabel={`${row.title} · ${
            expanded
              ? t(locale, 'activity.approval.collapse', { n: row.decisions.length })
              : t(locale, 'activity.approval.expand', { n: row.decisions.length })
          }`}
          hoverHint={expanded ? t(locale, 'activity.approval.collapse', { n: row.decisions.length }) : t(locale, 'activity.approval.expand', { n: row.decisions.length })}
          onClick={expandable ? () => toggleExpanded(key) : undefined}
        />
        {expanded && expandable ? (
          <div style={DECISIONS_STYLE} role="list">
            {row.decisions.map((d, i) => (
              <div key={`${key}:${d.ts}:${i}`} role="listitem" style={DECISION_ROW_STYLE}>
                <span
                  aria-hidden="true"
                  style={{ flex: '0 0 auto', marginTop: 2, color: d.allow ? 'var(--ft-focus)' : 'var(--ft-text-muted)' }}
                >
                  {d.allow ? <CheckCircleOutlined /> : <CloseCircleOutlined />}
                </span>
                <span style={{ flex: '1 1 auto', minWidth: 0 }}>
                  {d.title}
                  <span style={{ marginLeft: 8, fontSize: 12, color: 'var(--ft-text-muted)' }}>
                    {t(locale, d.allow ? 'activity.approved' : 'activity.denied')}
                  </span>
                </span>
                <span style={{ flex: '0 0 auto', fontSize: 12, color: 'var(--ft-text-muted)', fontVariantNumeric: 'tabular-nums' }}>
                  {formatTs(d.ts, locale)}
                </span>
              </div>
            ))}
          </div>
        ) : null}
      </div>
    )
  }

  /**
   * 产物行：title = 这是什么（标题）；subtitle = 格式 · 状态（死链时说明原因）。
   * 只有 `exists === true` 且拿到出口时才可点；否则整行是**死文本**（不变手型、
   * 不挂 onClick），点了也不会跳会话或开面板。
   */
  const renderArtifactRow = (row: ArtifactRow, key: string): JSX.Element => {
    const clickable = row.exists === true && Boolean(onOpenArtifact)
    const name = row.title.trim().length > 0 ? row.title : t(locale, 'activity.noTarget')
    const meta = row.exists
      ? `${formatLabel(row.format, locale)} · ${statusLabel(row.status, locale)}`
      : `${formatLabel(row.format, locale)} · ${t(locale, 'activity.artifact.missing')}`
    return (
      <FeedRow
        key={key}
        icon={<FileTextOutlined />}
        title={name}
        subtitle={meta}
        ts={row.ts}
        locale={locale}
        {...(clickable ? { onClick: () => onOpenArtifact?.(row.artifactId, row.sessionId) } : {})}
      />
    )
  }

  const renderRow = (row: TimelineRow): JSX.Element =>
    row.kind === 'usage'
      ? renderEventRow(row.event, row.key)
      : row.kind === 'approval'
        ? renderApprovalRow(row.approval, row.key)
        : renderArtifactRow(row.artifact, row.key)

  return (
    <div className="ft-auto-panel">
      <div className="ft-auto-body">
        <div style={{ width: '100%', maxWidth: 980, margin: '0 auto' }}>
          <Text strong style={{ display: 'block', margin: '4px 0 8px' }}>
            {t(locale, 'activity.usageTitle')}
          </Text>
          <TaskHeatmap locale={locale} />

          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 12,
              margin: '20px 0 4px',
            }}
          >
            <Text strong>{t(locale, 'activity.timeline')}</Text>
            <Segmented
              size="small"
              value={filter}
              onChange={(v) => setFilter(v as ActivityFilter)}
              options={[
                { label: t(locale, 'activity.all'), value: 'all' },
                { label: t(locale, 'activity.kind.usage'), value: 'usage' },
                { label: t(locale, 'activity.kind.approval'), value: 'approval' },
                { label: t(locale, 'activity.kind.artifact'), value: 'artifact' },
              ]}
            />
          </div>

          {loadError ? (
            <Alert
              type="warning"
              showIcon
              style={{ margin: '8px 0 0' }}
              message={t(locale, 'activity.loadError')}
            />
          ) : null}

          {/*
            #177 addendum：这条时间线**没有** <Spin>。
              · loading（初始 IPC 只读盘、很快）⇒ 空白（什么都不画）；
              · 加载完了且三路一行都没有（events + approvals + artifacts === 0）⇒ 一行字空态；
              · 有数据但一行都画不出来（例如事件全是 copyReady:false 的 pending 行）
                ⇒ 一行过渡文案 `activity.eventsPending`（QA-1027 L6），**不是**空态
                  （pending 事件算「有数据」，空态不许闪）。
              空态的条件有意**不是** visible.length：visible 只含已就绪的行。
          */}
          {loading ? null : events.length + approvals.length + artifacts.length === 0 ? (
            // round 2：空态是一行字，不是 antd Empty（那一大块插画被用户点名删掉）。
            <div className="ft-empty-line">{t(locale, 'activity.empty')}</div>
          ) : visible.length === 0 && pendingCount > 0 ? (
            // QA-1027 L6：有数据但一行都画不出来（全是 pending 的 usage 行）⇒ 一行过渡
            // 文案，不是空态（空态说「还没有动态」是假状态，pending 行马上就到）。
            <div
              className="ft-pending-line"
              style={{ fontSize: 13, color: 'var(--ft-text-muted)', padding: '8px 0' }}
            >
              {t(locale, 'activity.eventsPending')}
            </div>
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', width: '100%' }}>
              {sections.map((section) => (
                <section key={section.key} style={{ width: '100%' }}>
                  <div style={DAY_HEADER_STYLE}>{section.label}</div>
                  {section.rows.map(renderRow)}
                </section>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  )
}
