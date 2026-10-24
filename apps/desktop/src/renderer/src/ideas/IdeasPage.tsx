/**
 * 灵感页（Ideas）— #169：卡片流 + 「试试」直接发 + 自动刷新 + 可删除。
 *
 * 一卡三行（spec §4 Lane C）：
 *   1. 建议       ← `<span aria-hidden>{card.icon}</span>` + `card.title`
 *   2. 为什么给你 ← `t(locale,'ideas.why')` 标签 + `card.why` + **可点证据**
 *   3. 「试试」   ← `t(locale,'ideas.try')`，点了由 AppShell 切主 chat 并真的发出
 *                   `card.prompt`（走 composer 的那条 onSend 链，本页不拼 agentRun）。
 *
 * 取数走 preload 的 `ideasCards({refresh?})`（`ideas:cards`）。
 * 三种状态都必须有：loading（Spin）/ 失败（`ideas.loadFailed`）/ 空态（`ideas.empty`）。
 * 失败**不白屏**：主进程那边已经把「没配模型/改写失败」收敛成模板卡，所以这里的失败
 * 只可能是 IPC 层（数据根目录不可用等），显示一行提示 + 重试按钮即可。
 *
 * 刷新是**自动的**（batch2 §4，手动「换一批」按钮已删）：
 *   - mount 时 `load(false)` 读缓存（主进程 5 分钟 TTL，命中即秒回）；
 *   - 每 5 分钟静默 `load(true)`（`setInterval`，cleanup 里 `clearInterval`）；
 *   - 窗口重新可见 / 重新获得焦点，且距上次刷新 > 5 分钟 ⇒ `load(true)`。
 *   刷新期**不显示 spinner**（静默替换卡片），只有失败才显示 `ideas.loadFailed`。
 *
 * 删除（右上角 `×`，hover 才显示）是**乐观更新**：本地立刻移除该卡 → 调
 * `ideasDismiss(id)`；IPC 失败就把卡放回原位并 `message.error`。
 *
 * 结构语言与活动页一致（`ft-auto-panel` / `ft-auto-body` + 行内 style），**不新建 css**。
 * 文案全部走 `t(locale, '<key>')`，不在代码里写死中英文（§0 规则 8）。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Alert, App, Button, Card, Empty, Spin, Typography } from 'antd'
import { CloseOutlined } from '@ant-design/icons'
import { useSettings } from '../state/SettingsContext'
import { t } from '../i18n/i18n'
import { mapIdeasEvidence, type IdeaEvidenceRow } from './ideasEvidence'

const { Text, Title } = Typography

/** 自动刷新的周期；也是「重新获得焦点时值不值得刷」的阈值（batch2 §4：5 分钟）。 */
export const IDEAS_AUTO_REFRESH_MS = 5 * 60 * 1000

/** §1 的 IdeaCard（渲染端自带一份：渲染端不 import main）。 */
export interface IdeaCardView {
  id?: string
  icon?: unknown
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
  const { message } = App.useApp()

  const [cards, setCards] = useState<IdeaCardView[]>([])
  const [loading, setLoading] = useState(true)
  const [failed, setFailed] = useState(false)
  /** 卸载后不再 setState（IPC 可能比组件活得久）。 */
  const aliveRef = useRef(true)
  /** 一次只跑一个请求；自动刷新和焦点刷新不会并发打两枪。 */
  const inflightRef = useRef(false)
  /** 上次**成功/尝试**刷新的时刻（`Date.now()`）；焦点刷新用它判断要不要刷。 */
  const lastLoadedAtRef = useRef<number>(0)
  /** 删除后回滚要用的「移除前那批卡片」。 */
  const cardsRef = useRef<IdeaCardView[]>([])
  /** 哪张卡正在被 hover（删除按钮只在这张卡上显示）。 */
  const [hoverKey, setHoverKey] = useState<string | null>(null)

  /**
   * 取数。`refresh:true` 绕过主进程缓存；`silent:true`（=> 一定是自动刷新）
   * 时**不动** loading 态 —— 卡片静默替换，页面不闪 spinner。
   */
  const load = useCallback(async (refresh: boolean): Promise<void> => {
    if (inflightRef.current) return
    inflightRef.current = true
    lastLoadedAtRef.current = Date.now()
    if (!refresh) setLoading(true)
    try {
      const api = window.api as { ideasCards?: (payload?: { refresh?: boolean }) => Promise<unknown> }
      const res = typeof api?.ideasCards === 'function' ? await api.ideasCards(refresh ? { refresh: true } : {}) : undefined
      const parsed = unwrapCards(res)
      if (!aliveRef.current) return
      setCards(parsed.items)
      cardsRef.current = parsed.items
      setFailed(!parsed.ok)
    } catch {
      // 方法缺失（老 preload / harness 没 mock）或 IPC 抛：都收敛成失败态。
      if (!aliveRef.current) return
      setCards([])
      cardsRef.current = []
      setFailed(true)
    } finally {
      inflightRef.current = false
      if (aliveRef.current) setLoading(false)
    }
  }, [])

  // mount：读缓存（refresh:false）；之后每 5 分钟静默刷一次。
  useEffect(() => {
    aliveRef.current = true
    void load(false)
    const timer = setInterval(() => void load(true), IDEAS_AUTO_REFRESH_MS)
    return () => {
      aliveRef.current = false
      clearInterval(timer)
    }
  }, [load])

  // 窗口重新可见 / 重新获得焦点：距上次刷新 > 5 分钟才刷（避免切窗口就重算）。
  useEffect(() => {
    const maybeRefresh = (): void => {
      // 只看「窗口真的在前台」这一种情况；后台 tab 不浪费一次 IPC + 可能的模型调用。
      const visibleNow = document.visibilityState === 'visible'
      if (!visibleNow) return
      if (Date.now() - lastLoadedAtRef.current < IDEAS_AUTO_REFRESH_MS) return
      void load(true)
    }
    document.addEventListener('visibilitychange', maybeRefresh)
    window.addEventListener('focus', maybeRefresh)
    return () => {
      document.removeEventListener('visibilitychange', maybeRefresh)
      window.removeEventListener('focus', maybeRefresh)
    }
  }, [load])

  /** 乐观删除：本地立刻移除；IPC 失败则把卡片放回原位并提示。 */
  const dismiss = useCallback(
    async (card: IdeaCardView, index: number): Promise<void> => {
      const id = str(card.id)
      // 没有稳定 id 就不删（主进程只认 id；猜一个会删错东西）。
      if (!id) return
      setHoverKey(null)
      const before = cardsRef.current
      const after = before.filter((_, i) => i !== index)
      setCards(after)
      cardsRef.current = after
      let ok = false
      try {
        const api = window.api as { ideasDismiss?: (id: string) => Promise<unknown> }
        const res = typeof api?.ideasDismiss === 'function' ? await api.ideasDismiss(id) : undefined
        ok = (res as ResultLike | null)?.ok === true
      } catch {
        ok = false
      }
      if (ok || !aliveRef.current) return
      // 回滚：把这一张卡按原位置塞回去（其它卡的位置保持用户看到的样子）。
      const restored = [...cardsRef.current]
      restored.splice(Math.min(index, restored.length), 0, card)
      setCards(restored)
      cardsRef.current = restored
      message.error(t(locale, 'automation.deleteFail'))
    },
    [locale, message],
  )

  const handlers = useMemo(
    () => ({
      ...(onOpenSession ? { onOpenSession } : {}),
      ...(onOpenArtifact ? { onOpenArtifact } : {}),
    }),
    [onOpenSession, onOpenArtifact],
  )

  const header = (
    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, margin: '4px 0 12px' }}>
      <Title level={4} style={{ margin: 0 }}>
        {t(locale, 'nav.ideas')}
      </Title>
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
              {t(locale, 'output.workspace.retry')}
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
          const icon = str(card.icon)
          const title = str(card.title)
          const why = str(card.why)
          const prompt = str(card.prompt)
          const canDismiss = str(card.id).length > 0
          const rowKey = str(card.id) || `idea-${index}`
          const hovered = hoverKey === rowKey
          const rows = mapIdeasEvidence(card.evidence, handlers)
          const canTry = typeof onTry === 'function' && prompt.trim().length > 0
          return (
            <Card
              // id 是主进程给的稳定值；缺失时退回索引（同一批数据顺序稳定）。
              key={rowKey}
              size="small"
              style={{ background: 'var(--ft-bg-elevated)', border: 'var(--ft-border)', position: 'relative' }}
              styles={{ body: { padding: 14 } }}
              // 删除按钮 hover 才显示（用组件状态而不是新 css：本页不新建样式文件）。
              // 键盘用户 Tab 到按钮时也算「进入」，否则键盘用户永远看不到它。
              onMouseEnter={() => setHoverKey(rowKey)}
              onMouseLeave={() => setHoverKey((cur) => (cur === rowKey ? null : cur))}
              onFocus={() => setHoverKey(rowKey)}
              onBlur={() => setHoverKey((cur) => (cur === rowKey ? null : cur))}
            >
              {canDismiss ? (
                <Button
                  type="text"
                  size="small"
                  aria-label={t(locale, 'ideas.dismiss')}
                  title={t(locale, 'ideas.dismiss')}
                  icon={<CloseOutlined />}
                  onClick={() => void dismiss(card, index)}
                  style={{
                    position: 'absolute',
                    top: 6,
                    insetInlineEnd: 6,
                    opacity: hovered ? 1 : 0,
                    pointerEvents: hovered ? 'auto' : 'none',
                    transition: 'opacity .12s ease',
                  }}
                />
              ) : null}
              <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                {/* 第 1 行：一句建议（前面是本地 emoji，装饰性，读屏跳过） */}
                <Text strong style={{ fontSize: 15, color: 'var(--ft-text)' }}>
                  {icon ? (
                    <span aria-hidden style={{ marginInlineEnd: 6 }}>
                      {icon}
                    </span>
                  ) : null}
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
