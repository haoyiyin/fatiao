/**
 * 动态页（spec §4 Lane D-8，lane D 定稿）。
 *
 * 结构（自上而下）：
 *   1. 大标题 `activity.usageTitle`（「热力图」）= 从首页搬过来的 TaskHeatmap
 *      （复用现成组件，一行不改）。
 *   2. 大标题 `activity.timeline`（「动态」）+ `Segmented` **四档**：
 *      全部 / 记录 / 审批 / 产物。
 *      - 记录 = **事件级**（`activity:usage` → events.ts）：一个事件一行，人话句子。
 *      - 审批 = 命令行实际做了什么（主进程已翻成人话：title/detail，带 target）。
 *      - 产物 = 从记录里单列出来（`activity:artifacts`），点开在它所属会话的右侧面板。
 *
 * 用户口径（spec 明确）：**这一页没有会话列，也没有任何「跳回会话」的点击**。
 * 记录行的主语是「事件」，不是会话；产物行只在 `exists` 为真时可点，点开走
 * `onOpenArtifact(artifactId, sessionId)`（AppShell 那侧 = select session +
 * `ui/selectArtifact`）。`exists === false`（文件没了 / 会话删了）时整行是死文本。
 *
 * 取数：三路各自独立（Promise.all + 各自 ok 标记），一路坏不拖累其它两路，只点亮
 * `activity.loadError` 的 warning Alert。坏数据/缺 API 都不 throw、不白屏。
 *
 * 样式只用现有 CSS 变量 + 行内 style（不新建 css 文件）。
 */
import { useEffect, useMemo, useState, type CSSProperties } from 'react'
import { Alert, Empty, List, Segmented, Spin, Tag, Typography } from 'antd'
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

/** 过滤档位：全部 / 记录（事件）/ 审批 / 产物。 */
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

/** 审批栏的一行：审计原字段 + 主进程出的 title/detail(/risk)。 */
interface ApprovalRow {
  ts: number
  toolName: string
  allow: boolean
  title: string
  detail: string
  risk?: string
  target?: string
  sessionId?: string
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

/**
 * 审批行 ⇒ ApprovalRow。ts 不是有限数字、或没有可读 title ⇒ 丢行：主进程已经
 * 把文案算好了，这里**不**重新实现一遍（那条规则只许有一个实现点）。
 */
function toApprovalRow(row: Record<string, unknown>): ApprovalRow | null {
  if (!isFiniteNum(row.ts)) return null
  const title = str(row.title)
  if (title.length === 0) return null
  const sessionId = optStr(row.sessionId)
  const risk = optStr(row.risk)
  const target = optStr(row.target)
  return {
    ts: row.ts,
    toolName: str(row.toolName),
    allow: row.allow === true,
    title,
    detail: str(row.detail),
    ...(risk !== undefined ? { risk } : {}),
    ...(target !== undefined ? { target } : {}),
    ...(sessionId !== undefined ? { sessionId } : {}),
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

/** 「全部」视图里的一行：kind 决定渲染哪一支，key 保证 List 不重排。 */
type TimelineRow =
  | { key: string; ts: number; kind: 'usage'; event: EventRow }
  | { key: string; ts: number; kind: 'approval'; approval: ApprovalRow }
  | { key: string; ts: number; kind: 'artifact'; artifact: ArtifactRow }

const TIME_STYLE: CSSProperties = {
  flex: '0 0 auto',
  fontSize: 12,
  color: 'var(--ft-text-secondary)',
  fontVariantNumeric: 'tabular-nums',
  whiteSpace: 'nowrap',
}

const LINE1_STYLE: CSSProperties = {
  overflow: 'hidden',
  textOverflow: 'ellipsis',
  whiteSpace: 'nowrap',
  color: 'var(--ft-text)',
}

const LINE2_STYLE: CSSProperties = {
  overflow: 'hidden',
  textOverflow: 'ellipsis',
  whiteSpace: 'nowrap',
  fontSize: 11,
  color: 'var(--ft-text-muted)',
}

/** 两行行体（line 1 主句 / line 2 暗色元信息），右侧留时间位。 */
function TwoLine(props: {
  line1: string
  line2: string
  right?: JSX.Element | null
  onClick?: () => void
  clickable: boolean
  line2Title?: string
}): JSX.Element {
  return (
    <div
      onClick={props.clickable ? props.onClick : undefined}
      style={{ display: 'flex', alignItems: 'center', gap: 8, width: '100%', minWidth: 0 }}
    >
      <div style={{ flex: '1 1 auto', minWidth: 0 }}>
        <div title={props.line1} style={LINE1_STYLE}>
          {props.line1}
        </div>
        <div title={props.line2Title ?? props.line2} style={LINE2_STYLE}>
          {props.line2}
        </div>
      </div>
      {props.right ?? null}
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

  // 三路 IPC 各自独立：一路坏不拖累其它两路，只把 loadError 点亮。方法缺失（老
  // preload / harness 未补 mock）同样收敛成 ok:false，不崩。审批/记录都要带上
  // locale：title/detail/summary 是主进程出的成品句子。
  useEffect(() => {
    let alive = true
    void (async () => {
      const api = window.api
      const [us, ap, ar] = await Promise.all([
        readActivity(() => api.activityUsage({ locale }), toEventRow),
        readActivity(() => api.activityApprovals({ locale }), toApprovalRow),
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
      ...approvals.map((row) => ({
        key: `approval:${row.ts}:${row.toolName}`,
        ts: row.ts,
        kind: 'approval' as const,
        approval: row,
      })),
      ...artifacts.map((row) => ({ key: `artifact:${row.id}`, ts: row.ts, kind: 'artifact' as const, artifact: row })),
    ]
    if (filter !== 'all') return merged.filter((row) => row.kind === filter)
    merged.sort((a, b) => b.ts - a.ts)
    return merged
  }, [events, approvals, artifacts, filter])

  const kindTag = (kind: TimelineRow['kind']): JSX.Element | null => {
    if (filter !== 'all') return null
    const key =
      kind === 'usage' ? 'activity.kind.event' : kind === 'approval' ? 'activity.kind.approval' : 'activity.kind.artifact'
    return (
      <span style={{ flex: '0 0 auto', fontSize: 11, color: 'var(--ft-text-muted)' }}>{t(locale, key)}</span>
    )
  }

  /** 记录行：line 1 = 主进程出的成品句子；line 2 = 计数（请求数 / 产物数）。 */
  const renderEventRow = (row: EventRow): JSX.Element => {
    const parts = [t(locale, 'activity.event.requests', { n: row.messageCount })]
    if (row.artifactCount > 0) parts.push(t(locale, 'activity.event.artifacts', { n: row.artifactCount }))
    return (
      <List.Item>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, width: '100%', minWidth: 0 }}>
          {kindTag('usage')}
          <div style={{ flex: '1 1 auto', minWidth: 0 }}>
            <TwoLine
              line1={row.summary}
              line2={parts.join(' · ')}
              right={<span style={TIME_STYLE}>{formatTs(row.ts, locale)}</span>}
              clickable={false}
            />
          </div>
        </div>
      </List.Item>
    )
  }

  /** 审批行：line 1 = 人话句子；line 2 = 模式 · 原因(/风险)；右侧允许/拒绝 + 时间。 */
  const renderApprovalRow = (row: ApprovalRow): JSX.Element => (
    <List.Item>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, width: '100%', minWidth: 0 }}>
        {kindTag('approval')}
        <div style={{ flex: '1 1 auto', minWidth: 0 }}>
          <TwoLine
            line1={row.title}
            line2={row.risk ? `${row.detail} · ${row.risk}` : row.detail}
            clickable={false}
            right={
              <>
                <Tag color={row.allow ? 'green' : 'red'} style={{ flex: '0 0 auto', marginInlineEnd: 0 }}>
                  {t(locale, row.allow ? 'activity.approved' : 'activity.denied')}
                </Tag>
                <span style={TIME_STYLE}>{formatTs(row.ts, locale)}</span>
              </>
            }
          />
        </div>
      </div>
    </List.Item>
  )

  /**
   * 产物行：line 1 = 这是什么（标题）；line 2 = 格式 · 状态（死链时说明原因）。
   * 只有 `exists === true` 且拿到出口时才可点；否则整行是**死文本**（不变手型、
   * 不挂 onClick），点了也不会跳会话或开面板。
   */
  const renderArtifactRow = (row: ArtifactRow): JSX.Element => {
    const clickable = row.exists === true && Boolean(onOpenArtifact)
    const name = row.title.trim().length > 0 ? row.title : t(locale, 'activity.noTarget')
    const meta = row.exists
      ? `${formatLabel(row.format, locale)} · ${statusLabel(row.status, locale)}`
      : `${formatLabel(row.format, locale)} · ${t(locale, 'activity.artifact.missing')}`
    return (
      <List.Item style={clickable ? { cursor: 'pointer' } : undefined}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, width: '100%', minWidth: 0 }}>
          {kindTag('artifact')}
          <div style={{ flex: '1 1 auto', minWidth: 0 }}>
            <TwoLine
              line1={name}
              line2={meta}
              clickable={clickable}
              onClick={() => onOpenArtifact?.(row.artifactId, row.sessionId)}
              right={<span style={TIME_STYLE}>{formatTs(row.ts, locale)}</span>}
            />
          </div>
        </div>
      </List.Item>
    )
  }

  const renderRow = (row: TimelineRow): JSX.Element =>
    row.kind === 'usage'
      ? renderEventRow(row.event)
      : row.kind === 'approval'
        ? renderApprovalRow(row.approval)
        : renderArtifactRow(row.artifact)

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
            <List size="small" rowKey="key" dataSource={visible} renderItem={renderRow} />
          )}
        </div>
      </div>
    </div>
  )
}
