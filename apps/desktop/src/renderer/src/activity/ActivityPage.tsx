/**
 * 动态页（spec §5 B2.2，lane B2-b 定稿）。
 *
 * 结构（自上而下）：
 *   1. 大标题 `activity.usageTitle`（「热力图」）= 从首页搬过来的 TaskHeatmap
 *      （复用现成组件，一行不改）。
 *   2. 大标题 `activity.timeline`（「动态」）+ `Segmented` 三项：全部 / 记录 / 审批。
 *      - 记录 = 会话 + 产物（`activity:usage`，用户口径：自动化、审批都不算记录）
 *      - 审批 = 单独一类目（主进程已经把它翻成人话：title/detail）
 *
 * 取数：记录走 preload 的 `activityUsage()`、审批走 `activityApprovals({ locale })`
 * （`Result<{items: Row[]}>` 信封）。两路各自独立：一路坏不拖累另一路，只点亮
 * `activity.loadError` 的 warning Alert。坏数据/缺 API 都不 throw、不白屏。
 *
 * 会话行的点击通过 `onOpenSession` prop 交给 AppShell —— 页面自己不拿 dispatch
 * （照抄 IdeasPage 的 `onOpenSession` 用法，AppShell 那边是 `session/select` + 切
 * chat 视图）。
 *
 * 样式只用现有 CSS 变量 + 行内 style（不新建 css 文件）。
 */
import { useCallback, useEffect, useMemo, useState, type CSSProperties } from 'react'
import { Alert, Empty, List, Segmented, Spin, Tag, Typography } from 'antd'
import { useSettings } from '../state/SettingsContext'
import { t } from '../i18n/i18n'
import { TaskHeatmap } from '../chat/TaskHeatmap'

const { Text } = Typography

interface ActivityPageProps {
  /**
   * 会话行点击的出口，由 AppShell 传入（它才拿得到 dispatch）：选中该会话并回到
   * chat 视图。不传时记录行只是不可点，页面照常渲染。
   */
  onOpenSession?: (id: string) => void
}

/** 过滤档位：全部 / 记录（会话+产物）/ 审批。 */
type ActivityFilter = 'all' | 'usage' | 'approval'

/** 记录栏的一行（`activity:usage` 的形状，主进程 activity/usage.ts）。 */
interface UsageRow {
  id: string
  ts: number
  sessionId: string
  sessionTitle: string
  kind: 'chat' | 'artifact'
  summary: string
  artifactCount: number
}

/** 审批栏的一行：审计原字段 + 主进程出的 title/detail(/risk)。 */
interface ApprovalRow {
  ts: number
  toolName: string
  allow: boolean
  title: string
  detail: string
  risk?: string
  sessionId?: string
}

/** 一路 IPC 的取数结果：ok=false 表示这一路读失败（形状不对/抛错/ok:false）。 */
type ReadResult<T> = { ok: boolean; rows: T[] }

/** preload 的 Result 形状（本仓没有共享导出，按形状读）。 */
type ResultLike = { ok?: boolean; value?: { items?: unknown } }

/** kind ⇒ activity.kind.* 文案键（只有两个类目，自动化不进记录）。 */
const KIND_LABEL: Record<ActivityFilter & ('usage' | 'approval'), string> = {
  usage: 'activity.kind.usage',
  approval: 'activity.kind.approval',
}

function str(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

function optStr(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

function isFiniteNum(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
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

/**
 * 记录行 ⇒ UsageRow。没有 sessionId 的行丢掉：记录项的价值就是「点回那段会话」，
 * 点不动的记录只会让用户以为是坏数据。
 */
function toUsageRow(row: Record<string, unknown>): UsageRow | null {
  if (!isFiniteNum(row.ts)) return null
  const sessionId = str(row.sessionId)
  if (!sessionId) return null
  const artifactCount = isFiniteNum(row.artifactCount) ? Math.max(0, Math.floor(row.artifactCount)) : 0
  return {
    id: optStr(row.id) ?? `usage:${sessionId}`,
    ts: row.ts,
    sessionId,
    sessionTitle: str(row.sessionTitle),
    kind: artifactCount > 0 ? 'artifact' : 'chat',
    summary: str(row.summary),
    artifactCount,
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
  return {
    ts: row.ts,
    toolName: str(row.toolName),
    allow: row.allow === true,
    title,
    detail: str(row.detail),
    ...(risk !== undefined ? { risk } : {}),
    ...(sessionId !== undefined ? { sessionId } : {}),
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

/** 「全部」视图里的一行：kind 决定渲染哪一支，key 保证 List 不重排。 */
type TimelineRow =
  | { key: string; ts: number; kind: 'usage'; usage: UsageRow }
  | { key: string; ts: number; kind: 'approval'; approval: ApprovalRow }

/** 记录行的摘要：主进程给的 `summary` 是中文兜底，有 artifactCount 时按 locale 重出。 */
function usageSummary(row: UsageRow, locale: string): string {
  if (row.artifactCount > 0) return t(locale, 'activity.usage.artifacts', { n: row.artifactCount })
  // 时间线上只有「浏览过」这一种无产物的说法（拿不到轮数，见 usage.ts）。
  return t(locale, 'activity.usage.browsed')
}

/** 记录行的标题：会话标题为空（老会话没有标题）就退回「新建会话」。 */
function usageTitle(row: UsageRow, locale: string): string {
  const raw = row.sessionTitle.trim()
  return raw.length > 0 ? raw : t(locale, 'nav.newSession')
}

const TIME_STYLE: CSSProperties = {
  flex: '0 0 auto',
  fontSize: 12,
  color: 'var(--ft-text-secondary)',
  fontVariantNumeric: 'tabular-nums',
  whiteSpace: 'nowrap',
}

export default function ActivityPage({ onOpenSession }: ActivityPageProps): JSX.Element {
  const { settings } = useSettings()
  const { locale } = settings

  const [usage, setUsage] = useState<UsageRow[]>([])
  const [approvals, setApprovals] = useState<ApprovalRow[]>([])
  const [loadError, setLoadError] = useState(false)
  const [loading, setLoading] = useState(true)
  const [filter, setFilter] = useState<ActivityFilter>('all')

  // 两路 IPC 各自独立：一路坏不拖累另一路，只把 loadError 点亮。方法缺失（老
  // preload / harness 未补 mock）同样收敛成 ok:false，不崩。
  // 审批要带上 locale：title/detail 是主进程出的成品句子（B2-b）。
  useEffect(() => {
    let alive = true
    void (async () => {
      const api = window.api
      const [us, ap] = await Promise.all([
        readActivity(() => api.activityUsage(), toUsageRow),
        readActivity(() => api.activityApprovals({ locale }), toApprovalRow),
      ])
      if (!alive) return
      setUsage(us.rows)
      setApprovals(ap.rows)
      setLoadError(!us.ok || !ap.ok)
      setLoading(false)
    })()
    return () => {
      alive = false
    }
  }, [locale])

  /**
   * 所有档位都归一成带 kind 的一行：渲染侧只认一种形状，「全部」时按 ts 倒序
   * 归并两路（两路各自已经有序，这里只做一次 merge）。
   */
  const visible = useMemo<TimelineRow[]>(() => {
    const merged: TimelineRow[] = [
      ...usage.map((row) => ({ key: `usage:${row.id}`, ts: row.ts, kind: 'usage' as const, usage: row })),
      ...approvals.map((row) => ({
        key: `approval:${row.ts}:${row.toolName}`,
        ts: row.ts,
        kind: 'approval' as const,
        approval: row,
      })),
    ]
    if (filter !== 'all') return merged.filter((row) => row.kind === filter)
    merged.sort((a, b) => b.ts - a.ts)
    return merged
  }, [usage, approvals, filter])

  const openSession = useCallback(
    (sessionId: string) => {
      if (!sessionId || !onOpenSession) return
      onOpenSession(sessionId)
    },
    [onOpenSession],
  )

  const renderUsageRow = (row: UsageRow): JSX.Element => {
    // 整行可点（B3）：sessionId 非空且有出口时，点一下 = 选中该会话 + 切 chat
    // （出口在 AppShell，`session/select` 那一句就在那里）。
    const openable = Boolean(row.sessionId) && Boolean(onOpenSession)
    const title = usageTitle(row, locale)
    const summary = usageSummary(row, locale)
    return (
      <List.Item
        onClick={openable ? () => openSession(row.sessionId) : undefined}
        style={openable ? { cursor: 'pointer' } : undefined}
      >
        <div style={{ display: 'flex', alignItems: 'baseline', gap: 8, width: '100%', minWidth: 0 }}>
          <span style={{ flex: '0 0 auto', fontSize: 11, color: 'var(--ft-text-muted)' }}>
            {t(locale, KIND_LABEL.usage)}
          </span>
          <span
            title={title}
            style={{
              flex: '0 1 auto',
              minWidth: 48,
              maxWidth: '45%',
              overflow: 'hidden',
              textOverflow: 'ellipsis',
              whiteSpace: 'nowrap',
              color: 'var(--ft-text)',
            }}
          >
            {title}
          </span>
          <span
            title={summary}
            style={{
              flex: '1 1 auto',
              minWidth: 0,
              overflow: 'hidden',
              textOverflow: 'ellipsis',
              whiteSpace: 'nowrap',
              fontSize: 12,
              color: 'var(--ft-text-secondary)',
            }}
          >
            {summary}
          </span>
          <span style={TIME_STYLE}>{formatTs(row.ts, locale)}</span>
        </div>
      </List.Item>
    )
  }

  /** 审批行：第一行 title（人话），第二行 detail（11px 灰），右侧状态 Tag。 */
  const renderApprovalRow = (row: ApprovalRow): JSX.Element => (
    <List.Item>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, width: '100%', minWidth: 0 }}>
        <div style={{ flex: '1 1 auto', minWidth: 0 }}>
          <div
            title={row.title}
            style={{
              overflow: 'hidden',
              textOverflow: 'ellipsis',
              whiteSpace: 'nowrap',
              color: 'var(--ft-text)',
            }}
          >
            {row.title}
          </div>
          <div
            title={row.risk ? `${row.detail} · ${row.risk}` : row.detail}
            style={{
              overflow: 'hidden',
              textOverflow: 'ellipsis',
              whiteSpace: 'nowrap',
              fontSize: 11,
              color: 'var(--ft-text-muted)',
            }}
          >
            {row.detail}
            {row.risk ? (
              <span style={{ marginInlineStart: 6, color: 'var(--ft-danger, #d4380d)' }}>{row.risk}</span>
            ) : null}
          </div>
        </div>
        <Tag color={row.allow ? 'green' : 'red'} style={{ flex: '0 0 auto', marginInlineEnd: 0 }}>
          {t(locale, row.allow ? 'activity.approved' : 'activity.denied')}
        </Tag>
        <span style={TIME_STYLE}>{formatTs(row.ts, locale)}</span>
      </div>
    </List.Item>
  )

  const renderRow = (row: TimelineRow): JSX.Element =>
    row.kind === 'usage' ? renderUsageRow(row.usage) : renderApprovalRow(row.approval)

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
            <List
              size="small"
              rowKey="key"
              dataSource={visible}
              renderItem={renderRow}
            />
          )}
        </div>
      </div>
    </div>
  )
}
