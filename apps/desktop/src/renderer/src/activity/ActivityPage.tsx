/**
 * 活动页（spec §5 B2.2）。
 *
 * 结构：顶部「使用记录」= 从首页搬过来的热力图（复用现成的 TaskHeatmap，不改它），
 * 下面「动态」= 会话 / 自动化运行 / 审批记录合成的一条时间线。
 *
 * 取数：审批与自动化走 preload 的 activityApprovals() / activityAutomation()
 * （spec §2.3 的形状 `Result<{items: Row[]}>`），会话直接读 store.sessions。
 * 三路全空 ⇒ activity.empty；任一路读取失败 ⇒ activity.loadError 的 warning Alert。
 * 坏数据/缺 API 都不 throw、不白屏。
 *
 * 会话行的点击通过 `onOpenSession` prop 交给 AppShell —— 页面自己不拿 dispatch。
 * 样式只用现有 CSS 变量 + 行内 style（不新建 css 文件）。
 */
import { useEffect, useMemo, useState } from 'react'
import { Alert, Empty, List, Segmented, Spin, Tag, Typography } from 'antd'
import { useSession } from '../state/SessionContext'
import { useSettings } from '../state/SettingsContext'
import { t } from '../i18n/i18n'
import { TaskHeatmap } from '../chat/TaskHeatmap'
import {
  buildActivityTimeline,
  type ActivityApprovalInput,
  type ActivityAutomationInput,
  type ActivityItem,
  type ActivityKind,
  type ActivitySessionInput,
} from './activityTimeline'

const { Text } = Typography

interface ActivityPageProps {
  /**
   * 会话行点击的出口，由 AppShell 传入（它才拿得到 dispatch）：选中该会话并回到
   * chat 视图。不传时会话行只是不可点，页面照常渲染。
   */
  onOpenSession?: (id: string) => void
}

/** 过滤档位：全部 / 会话 / 自动化 / 审批。 */
type ActivityFilter = 'all' | ActivityKind

/** 一路 IPC 的取数结果：ok=false 表示这一路读失败（形状不对/抛错/ok:false）。 */
type ReadResult<T> = { ok: boolean; rows: T[] }

/** preload 的 Result 形状（本仓没有共享导出，按形状读）。 */
type ResultLike = { ok?: boolean; value?: { items?: unknown } }

/** kind ⇒ activity.kind.* 文案键。 */
const KIND_LABEL: Record<ActivityKind, string> = {
  session: 'activity.kind.session',
  automation: 'activity.kind.automation',
  approval: 'activity.kind.approval',
}

function str(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

function optStr(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined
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
    if (it && typeof it === 'object') rows.push(it as Record<string, unknown>)
  }
  return { ok: true, rows }
}

/**
 * 审批行 ⇒ ActivityApprovalInput。ts 不是有限数字、或 toolName 不是非空串 ⇒ 丢行：
 * 没有工具名的审批记录在时间线上没有任何可指认的信息，猜一个空标题只会更糟。
 */
function toApproval(row: Record<string, unknown>): ActivityApprovalInput | null {
  if (typeof row.ts !== 'number' || !Number.isFinite(row.ts)) return null
  if (typeof row.toolName !== 'string' || row.toolName.length === 0) return null
  const sessionId = optStr(row.sessionId)
  return {
    ts: row.ts,
    toolName: row.toolName,
    allow: row.allow === true,
    source: str(row.source),
    reason: str(row.reason),
    ...(sessionId !== undefined ? { sessionId } : {}),
  }
}

/** 自动化行 ⇒ ActivityAutomationInput（jobId 是标题的兜底来源，缺了同样丢行）。 */
function toAutomationRun(row: Record<string, unknown>): ActivityAutomationInput | null {
  if (typeof row.ts !== 'number' || !Number.isFinite(row.ts)) return null
  if (typeof row.jobId !== 'string' || row.jobId.length === 0) return null
  const tool = optStr(row.tool)
  const message = optStr(row.message)
  const sessionId = optStr(row.sessionId)
  return {
    ts: row.ts,
    jobId: row.jobId,
    status: str(row.status),
    ...(tool !== undefined ? { tool } : {}),
    ...(message !== undefined ? { message } : {}),
    ...(sessionId !== undefined ? { sessionId } : {}),
  }
}

/** 拉一路活动数据；抛错/超时都收敛成 ok:false，绝不把 reject 漏出 effect。 */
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

/** 标题兜底（§2.4 规则 2：会话 title 原样透传，空串由页面兜底）。 */
function displayTitle(item: ActivityItem, locale: string): string {
  const raw = String(item.title ?? '')
  if (raw.trim().length > 0) return raw
  // 会话沿用 store 给未命名会话的默认标题；另两类退回 kind 文案本身。
  return item.kind === 'session' ? t(locale, 'nav.newSession') : t(locale, KIND_LABEL[item.kind])
}

export default function ActivityPage({ onOpenSession }: ActivityPageProps): JSX.Element {
  const { store } = useSession()
  const { settings } = useSettings()
  const { locale } = settings

  const [approvals, setApprovals] = useState<ActivityApprovalInput[]>([])
  const [automation, setAutomation] = useState<ActivityAutomationInput[]>([])
  const [loadError, setLoadError] = useState(false)
  const [loading, setLoading] = useState(true)
  const [filter, setFilter] = useState<ActivityFilter>('all')

  // 两路 IPC 各自独立：一路坏不拖累另一路，只把 loadError 点亮。方法缺失（老
  // preload / harness 未补 mock）同样收敛成 ok:false，不崩。
  useEffect(() => {
    let alive = true
    void (async () => {
      const api = window.api
      const [ap, au] = await Promise.all([
        readActivity(() => api.activityApprovals(), toApproval),
        readActivity(() => api.activityAutomation(), toAutomationRun),
      ])
      if (!alive) return
      setApprovals(ap.rows)
      setAutomation(au.rows)
      setLoadError(!ap.ok || !au.ok)
      setLoading(false)
    })()
    return () => {
      alive = false
    }
  }, [])

  // 会话侧：形状直接对齐 §2.4 的输入，草稿过滤交给纯函数（规则 1）。
  const sessions = useMemo<ActivitySessionInput[]>(
    () =>
      store.sessions.map((s) => ({
        id: s.id,
        title: s.title,
        ...(typeof s.firstMessageAt === 'number' ? { firstMessageAt: s.firstMessageAt } : {}),
        updatedAt: s.updatedAt,
        messages: s.messages ?? [],
      })),
    [store.sessions],
  )

  const items = useMemo(
    () => buildActivityTimeline({ sessions, automation, approvals }),
    [sessions, automation, approvals],
  )

  const visible = useMemo(
    () => (filter === 'all' ? items : items.filter((i) => i.kind === filter)),
    [items, filter],
  )

  const renderRow = (item: ActivityItem): JSX.Element => {
    // 只有会话行可点：审批/自动化行没有「打开这个上下文」的语义。
    const openable = item.kind === 'session' && Boolean(item.sessionId) && Boolean(onOpenSession)
    const title = displayTitle(item, locale)
    return (
      <List.Item
        onClick={openable ? () => onOpenSession?.(String(item.sessionId)) : undefined}
        style={openable ? { cursor: 'pointer' } : undefined}
      >
        <div style={{ display: 'flex', alignItems: 'baseline', gap: 8, width: '100%', minWidth: 0 }}>
          <span style={{ flex: '0 0 auto', fontSize: 11, color: 'var(--ft-text-muted)' }}>
            {t(locale, KIND_LABEL[item.kind])}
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
          {item.detail ? (
            <span
              title={item.detail}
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
              {item.detail}
            </span>
          ) : (
            // 占位撑住右对齐：detail 缺失时时间仍然贴行尾（flex 自动跟随 dir）。
            <span style={{ flex: '1 1 auto', minWidth: 0 }} />
          )}
          {item.kind === 'approval' ? (
            <Tag color={item.allow ? 'green' : 'red'} style={{ flex: '0 0 auto', marginInlineEnd: 0 }}>
              {t(locale, item.allow ? 'activity.approved' : 'activity.denied')}
            </Tag>
          ) : null}
          <span
            style={{
              flex: '0 0 auto',
              fontSize: 12,
              color: 'var(--ft-text-secondary)',
              fontVariantNumeric: 'tabular-nums',
              whiteSpace: 'nowrap',
            }}
          >
            {formatTs(item.ts, locale)}
          </span>
        </div>
      </List.Item>
    )
  }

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
                { label: t(locale, 'activity.kind.session'), value: 'session' },
                { label: t(locale, 'activity.kind.automation'), value: 'automation' },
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
            <List size="small" dataSource={visible} renderItem={renderRow} />
          )}
        </div>
      </div>
    </div>
  )
}
