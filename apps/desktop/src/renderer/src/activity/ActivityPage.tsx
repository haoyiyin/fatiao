/**
 * 动态页（spec §4 Lane D-8，lane D 定稿；QA-174 §3b 改成 Muse 式信息流）。
 *
 * 结构（自上而下）：
 *   1. 大标题 `activity.usageTitle`（「热力图」）= 从首页搬过来的 TaskHeatmap
 *      （复用现成组件，一行不改）。
 *   2. 大标题 `activity.timeline`（「动态」）+ `Segmented` **四档**：
 *      全部 / 事件 / 审批 / 产物（这一段按 QA-174 保持**文字**分段，不改图标）。
 *   3. 信息流本体（QA-174 §3b）：**没有 card / 边框 / 行背景 / 分割线**。
 *      每行 = 左侧 44×44 圆角图标块 + 右侧三行左对齐文字：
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
 * 样式只用现有 CSS 变量 + 行内 style（不新建 css 文件 —— App.css 不归本 lane）。
 */
import { useEffect, useMemo, useState, type CSSProperties, type KeyboardEvent } from 'react'
import { Alert, Empty, Segmented, Spin, Typography } from 'antd'
import {
  CheckCircleOutlined,
  CloseCircleOutlined,
  DownOutlined,
  FileTextOutlined,
  RightOutlined,
  SafetyCertificateOutlined,
  ThunderboltOutlined,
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

/** 记录栏的一行（`activity:usage` 的形状，主进程 activity/events.ts）。 */
interface EventRow {
  id: string
  ts: number
  sessionId: string
  title: string
  summary: string
  messageCount: number
  artifactCount: number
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

/** preload 的 Result 形状（本仓没有共享导出，按形状读）。 */
type ResultLike = { ok?: boolean; value?: { items?: unknown } }

function str(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

function optStr(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

function isFiniteNum(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

function count(value: unknown): number {
  return isFiniteNum(value) ? Math.max(0, Math.floor(value)) : 0
}

/**
 * Result<unknown> ⇒ 原始行数组。ok:false / 非对象 / items 非数组都算「这一路失败」，
 * 返回 ok:false + 空数组（页面既不崩，也不当成功）。
 */
function unwrapRows(res: unknown): { ok: boolean; rows: Record<string, unknown>[] } {
  const r = (res ?? null) as ResultLike | null
  if (!r || r.ok !== true || !Array.isArray(r.value?.items)) return { ok: false, rows: [] }
  const rows: Record<string, unknown>[] = []
  for (const it of r.value!.items as unknown[]) {
    if (it && typeof it === 'object' && !Array.isArray(it)) rows.push(it as Record<string, unknown>)
  }
  return { ok: true, rows }
}

/** 记录行 ⇒ EventRow。没有 sessionId 的行丢掉（它是产物归属/事件标识的一部分）。 */
function toEventRow(row: Record<string, unknown>): EventRow | null {
  if (!isFiniteNum(row.ts)) return null
  const sessionId = str(row.sessionId)
  if (!sessionId) return null
  const summary = str(row.summary)
  if (summary.length === 0) return null
  return {
    id: optStr(row.id) ?? `event:${sessionId}:${row.ts}`,
    ts: row.ts,
    sessionId,
    title: str(row.title),
    summary,
    messageCount: count(row.messageCount),
    artifactCount: count(row.artifactCount),
    kind: 'event',
  }
}

/** decisions[] 的形状校验：三条键都得对，坏的一条就丢（宁可少一句，也不半句）。 */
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
    const title = str(o.title)
    if (!isFiniteNum(o.ts) || title.length === 0) continue
    out.push({ ts: o.ts, title, allow: o.allow === true })
  }
  return out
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
 * 审批行 ⇒ ApprovalRow。ts 不是有限数字、或没有可读 title ⇒ 丢行：主进程已经
 * 把文案算好了（含聚合），这里**不**重新实现一遍（那条规则只许有一个实现点）。
 * `grouped:false` 的老形状（无 decisions/无计数）退化成「一条决策」也照常显示。
 */
function toApprovalRow(row: Record<string, unknown>, locale: string): ApprovalRow | null {
  if (!isFiniteNum(row.ts)) return null
  const title = str(row.title)
  if (title.length === 0) return null
  const decisions = toDecisions(row.decisions, row.ts, title, row.allow === true)
  const allowFromDecisions = decisions.filter((d) => d.allow).length
  const allowCount = isFiniteNum(row.allowCount) ? count(row.allowCount) : allowFromDecisions
  const denyCount = isFiniteNum(row.denyCount) ? count(row.denyCount) : Math.max(0, decisions.length - allowFromDecisions)
  const sessionId = optStr(row.sessionId)
  const runId = optStr(row.runId)
  const risk = optStr(row.risk)
  return {
    id: optStr(row.id) ?? `approval:${row.ts}`,
    ts: row.ts,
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
  if (!isFiniteNum(row.ts)) return null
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
    ts: row.ts,
    exists: row.exists === true,
  }
}

/** 拉一路数据；抛错/超时都收敛成 ok:false，绝不把 reject 漏出 effect。 */
async function readActivity<T>(
  call: () => Promise<unknown>,
  map: (row: Record<string, unknown>) => T | null,
): Promise<ReadResult<T>> {
  try {
    const { ok, rows } = unwrapRows(await call())
    if (!ok) return { ok: false, rows: [] }
    const out: T[] = []
    for (const row of rows) {
      const mapped = map(row)
      if (mapped !== null) out.push(mapped)
    }
    return { ok: true, rows: out }
  } catch {
    return { ok: false, rows: [] }
  }
}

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

/** 第 1 行：标题（主色、600、17px，可换行）。 */
const TITLE_STYLE: CSSProperties = {
  fontSize: 17,
  fontWeight: 600,
  lineHeight: 1.42,
  color: 'var(--ft-text)',
  overflowWrap: 'anywhere',
}

/** 第 2 行：副标题（次要色、15px，最多两行；意图 → 结果）。 */
const SUBTITLE_STYLE: CSSProperties = {
  fontSize: 15,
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
  fontSize: 14,
  lineHeight: 1.42,
  color: 'var(--ft-text-secondary)',
}

/** 日期分节标题：粗体 20px、左对齐、距本组第一行 ~24px。 */
const DAY_HEADER_STYLE: CSSProperties = {
  fontSize: 20,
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
  icon: JSX.Element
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
      <div style={ICON_TILE_STYLE}>{props.icon}</div>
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
        readActivity(() => api.activityUsage({ locale }), toEventRow),
        readActivity(() => api.activityApprovals({ locale }), (row) => toApprovalRow(row, locale)),
        readActivity(() => api.activityArtifacts(), toArtifactRow),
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

  /**
   * 所有档位都归一成带 kind 的一行：渲染侧只认一种形状，「全部」时按 ts 倒序
   * 归并三路（三路各自已经有序，这里只做一次 merge）。
   */
  const visible = useMemo<TimelineRow[]>(() => {
    const merged: TimelineRow[] = [
      ...events.map((row) => ({ key: `usage:${row.id}`, ts: row.ts, kind: 'usage' as const, event: row })),
      ...approvals.map((row) => ({ key: `approval:${row.id}`, ts: row.ts, kind: 'approval' as const, approval: row })),
      ...artifacts.map((row) => ({ key: `artifact:${row.id}`, ts: row.ts, kind: 'artifact' as const, artifact: row })),
    ]
    if (filter !== 'all') return merged.filter((row) => row.kind === filter)
    merged.sort((a, b) => b.ts - a.ts)
    return merged
  }, [events, approvals, artifacts, filter])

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

  /** 记录行：title = 主进程出的成品句子；subtitle = 计数（请求数 / 产物数）。 */
  const renderEventRow = (row: EventRow, key: string): JSX.Element => {
    const parts = [t(locale, 'activity.event.requests', { n: row.messageCount })]
    if (row.artifactCount > 0) parts.push(t(locale, 'activity.event.artifacts', { n: row.artifactCount }))
    return (
      <FeedRow
        key={key}
        icon={<ThunderboltOutlined />}
        title={row.summary}
        subtitle={parts.join(' · ')}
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

          {visible.length === 0 ? (
            loading ? (
              <div style={{ display: 'flex', justifyContent: 'center', padding: '32px 0' }}>
                <Spin size="small" />
              </div>
            ) : (
              <Empty
                image={Empty.PRESENTED_IMAGE_SIMPLE}
                description={t(locale, 'activity.empty')}
                style={{ margin: '32px 0' }}
              />
            )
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
