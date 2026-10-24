/**
 * 灵感页（Ideas）— #169：卡片流 + 「试试」直接发。
 *
 * 一卡三行（spec §4 Lane C）：
 *   1. 建议       ← `card.title`
 *   2. 为什么给你 ← `t(locale,'ideas.why')` 标签 + `card.why` + **可点证据**
 *   3. 「试试」   ← `t(locale,'ideas.try')`，点了由 AppShell 切主 chat 并真的发出
 *                   `card.prompt`（走 composer 的那条 onSend 链，本页不拼 agentRun）。
 *
 * 取数走 preload 的 `ideasCards({refresh?})`（`ideas:cards`，§1 已由父侧备好）。
 * 三种状态都必须有：loading（Spin）/ 失败（`ideas.loadFailed`）/ 空态（`ideas.empty`）。
 * 失败**不白屏**：主进程那边已经把「没配模型/改写失败」收敛成模板卡，所以这里的失败
 * 只可能是 IPC 层（数据根目录不可用等），显示一行提示 + 重试按钮即可。
 *
 * 结构语言与活动页一致（`ft-auto-panel` / `ft-auto-body` + 行内 style），**不新建 css**。
 * 文案全部走 `t(locale, '<key>')`，不在代码里写死中英文（§0 规则 8）。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Alert, Button, Card, Empty, Spin, Typography } from 'antd'
import { ReloadOutlined } from '@ant-design/icons'
import { useSettings } from '../state/SettingsContext'
import { t } from '../i18n/i18n'
import { mapIdeasEvidence, type IdeaEvidenceRow } from './ideasEvidence'

const { Text, Title } = Typography

/** §1 的 IdeaCard（渲染端自带一份：渲染端不 import main）。 */
export interface IdeaCardView {
  id?: string
  title?: unknown
  why?: unknown
  evidence?: unknown
  prompt?: unknown
  source?: unknown
}

export interface IdeasPageProps {
  /**
   * 「试试」的出口，由 AppShell 传入：切主 chat + 真的把 prompt 发出去。
   * 不传时按钮仍然显示但禁用（没有入口就绝不假装发出去）。
   */
  onTry?: (prompt: string) => void
  /** 证据里的 session 行点击出口（AppShell 才拿得到 dispatch）。 */
  onOpenSession?: (sessionId: string) => void
  /** 证据里的 artifact 行点击出口。 */
  onOpenArtifact?: (artifactId: string) => void
}

/** preload 的 Result 形状（本仓没有共享导出，按形状读）。 */
type ResultLike = { ok?: boolean; value?: { items?: unknown } }

function str(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

/**
 * Result<unknown> ⇒ 卡片数组。`ok:false` / 形状不对 ⇒ failed（页面显示
 * `ideas.loadFailed`），**不抛**、不把异常甩给渲染树。
 */
function unwrapCards(res: unknown): { ok: boolean; items: IdeaCardView[] } {
  const r = (res ?? null) as ResultLike | null
  if (!r || r.ok !== true || !Array.isArray(r.value?.items)) return { ok: false, items: [] }
  const items: IdeaCardView[] = []
  for (const it of r.value!.items as unknown[]) {
    if (it && typeof it === 'object' && !Array.isArray(it)) items.push(it as IdeaCardView)
  }
  return { ok: true, items }
}

export default function IdeasPage({ onTry, onOpenSession, onOpenArtifact }: IdeasPageProps = {}): JSX.Element {
  const { settings } = useSettings()
  const { locale } = settings

  const [cards, setCards] = useState<IdeaCardView[]>([])
  const [loading, setLoading] = useState(true)
  const [refreshing, setRefreshing] = useState(false)
  const [failed, setFailed] = useState(false)
  /** 卸载后不再 setState（IPC 可能比组件活得久）。 */
  const aliveRef = useRef(true)
  /** 一次只跑一个请求；连点「换一批」不会并发打两枪。 */
  const inflightRef = useRef(false)

  const load = useCallback(async (refresh: boolean): Promise<void> => {
    if (inflightRef.current) return
    inflightRef.current = true
    if (refresh) setRefreshing(true)
    else setLoading(true)
    try {
      const api = window.api as { ideasCards?: (payload?: { refresh?: boolean }) => Promise<unknown> }
      const res = typeof api?.ideasCards === 'function' ? await api.ideasCards(refresh ? { refresh: true } : {}) : undefined
      const parsed = unwrapCards(res)
      if (!aliveRef.current) return
      setCards(parsed.items)
      setFailed(!parsed.ok)
    } catch {
      // 方法缺失（老 preload / harness 没 mock）或 IPC 抛：都收敛成失败态。
      if (!aliveRef.current) return
      setCards([])
      setFailed(true)
    } finally {
      inflightRef.current = false
      if (aliveRef.current) {
        setLoading(false)
        setRefreshing(false)
      }
    }
  }, [])

  useEffect(() => {
    aliveRef.current = true
    void load(false)
    return () => {
      aliveRef.current = false
    }
  }, [load])

  const handlers = useMemo(
    () => ({
      ...(onOpenSession ? { onOpenSession } : {}),
      ...(onOpenArtifact ? { onOpenArtifact } : {}),
    }),
    [onOpenSession, onOpenArtifact],
  )

  const header = (
    <div
      style={{
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: 12,
        margin: '4px 0 12px',
      }}
    >
      <Title level={4} style={{ margin: 0 }}>
        {t(locale, 'nav.ideas')}
      </Title>
      <Button
        size="small"
        icon={<ReloadOutlined />}
        loading={refreshing}
        onClick={() => void load(true)}
        aria-label={t(locale, 'ideas.refresh')}
      >
        {t(locale, 'ideas.refresh')}
      </Button>
    </div>
  )

  const renderEvidence = (rows: IdeaEvidenceRow[]): JSX.Element | null => {
    if (rows.length === 0) return null
    return (
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginTop: 6 }}>
        {rows.map((row) => (
          <span
            key={row.key}
            {...(row.clickable && row.onClick
              ? {
                  role: 'button',
                  tabIndex: 0,
                  title: row.label,
                  onClick: row.onClick,
                  onKeyDown: (e: React.KeyboardEvent) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault()
                      row.onClick?.()
                    }
                  },
                  style: {
                    cursor: 'pointer',
                    fontSize: 12,
                    color: 'var(--ft-focus)',
                    textDecoration: 'underline',
                    maxWidth: 320,
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                    whiteSpace: 'nowrap',
                  },
                }
              : {
                  title: row.label,
                  style: {
                    fontSize: 12,
                    color: 'var(--ft-text-secondary)',
                    maxWidth: 320,
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                    whiteSpace: 'nowrap',
                  },
                })}
          >
            {row.label}
          </span>
        ))}
      </div>
    )
  }

  const body = (): JSX.Element => {
    if (loading) {
      return (
        <div style={{ display: 'flex', justifyContent: 'center', padding: '48px 0' }}>
          <Spin size="small" />
        </div>
      )
    }
    if (failed) {
      return (
        <Alert
          type="warning"
          showIcon
          style={{ margin: '8px 0' }}
          message={t(locale, 'ideas.loadFailed')}
          action={
            <Button size="small" onClick={() => void load(true)}>
              {t(locale, 'ideas.refresh')}
            </Button>
          }
        />
      )
    }
    if (cards.length === 0) {
      return <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={t(locale, 'ideas.empty')} style={{ margin: '48px 0' }} />
    }
    return (
      <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
        {cards.map((card, index) => {
          const title = str(card.title)
          const why = str(card.why)
          const prompt = str(card.prompt)
          const rows = mapIdeasEvidence(card.evidence, handlers)
          const canTry = typeof onTry === 'function' && prompt.trim().length > 0
          return (
            <Card
              // id 是主进程给的稳定值；缺失时退回索引（同一批数据顺序稳定）。
              key={str(card.id) || `idea-${index}`}
              size="small"
              style={{ background: 'var(--ft-bg-elevated)', border: 'var(--ft-border)' }}
              styles={{ body: { padding: 14 } }}
            >
              <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                {/* 第 1 行：一句建议 */}
                <Text strong style={{ fontSize: 15, color: 'var(--ft-text)' }}>
                  {title}
                </Text>
                {/* 第 2 行：为什么给你 + 可点证据 */}
                <div style={{ minWidth: 0 }}>
                  <span style={{ fontSize: 11, color: 'var(--ft-text-muted)', marginInlineEnd: 6 }}>
                    {t(locale, 'ideas.why')}
                  </span>
                  <span style={{ fontSize: 12, color: 'var(--ft-text-secondary)' }}>{why}</span>
                  {renderEvidence(rows)}
                </div>
                {/* 第 3 行：试试（直接发） */}
                <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
                  <Button
                    size="small"
                    type="primary"
                    disabled={!canTry}
                    onClick={canTry ? () => onTry?.(prompt) : undefined}
                  >
                    {t(locale, 'ideas.try')}
                  </Button>
                </div>
              </div>
            </Card>
          )
        })}
      </div>
    )
  }

  return (
    <div className="ft-auto-panel">
      <div className="ft-auto-body">
        <div style={{ width: '100%', maxWidth: 980, margin: '0 auto' }}>
          {header}
          {body()}
        </div>
      </div>
    </div>
  )
}
