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
 * QA-1026 §3（用户原话：「打开秒开（读盘上已有内容），后台增量更新；数据没变就不重算；
 * 1 小时算过期」）之后，取数语义变成**读盘优先**：
 *   - mount 时 `load(false)` —— 主进程直接读盘上的 `ideas/cache.json` 秒回，
 *     **暖缓存看不到 spinner**（首屏请求超过 `IDEAS_SPINNER_DELAY_MS` 才转圈）；
 *   - 每 5 分钟 / 窗口重新可见 / 重新获得焦点，仍然是 `load(false)`（**不是**
 *     `load(true)`）—— 主进程拿素材指纹和缓存比，没变就一次模型都不问；
 *     变了就先把旧卡还给页面、后台重算，算完用 `ideas:updated` 推过来（见下）；
 *   - 订阅 preload 的 `onIdeasUpdated`：payload 是 `{items}`，**不是**「数组」形态
 *     就自己忽略（老宿主 / 坏 payload 不能让页面崩）；
 *   - 只有用户点「重试」时才是 `load(true)`（显式同步重算）。
 *
 * 删除（右上角 `×`，hover 才显示）是**乐观更新**：本地立刻移除该卡 → 调
 * `ideasDismiss(id)`；IPC 失败就把卡放回原位并 `message.error`。
 *
 * 结构语言与活动页一致（`ft-auto-panel` / `ft-auto-body` + 行内 style），**不新建 css**。
 * 文案全部走 `t(locale, '<key>')`，不在代码里写死中英文（§0 规则 8）。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Alert, App, Button, Card, Empty, Spin, Typography } from 'antd'
import { CloseOutlined, SendOutlined } from '@ant-design/icons'
import { useSettings } from '../state/SettingsContext'
import { t } from '../i18n/i18n'
import { mapIdeasEvidence, type IdeaEvidenceRow } from './ideasEvidence'

const { Text, Title } = Typography

/** 自动刷新的周期；也是「重新获得焦点时值不值得刷」的阈值（batch2 §4：5 分钟）。 */
export const IDEAS_AUTO_REFRESH_MS = 5 * 60 * 1000

/**
 * 首屏 spinner 的延迟（QA-1026 §3.4）：盘上缓存读起来只有几毫秒，暖缓存不该闪一下
 * 转圈。超过这个时长还没回来（冷启动、真的要问模型）才把 spinner 露出来。
 */
export const IDEAS_SPINNER_DELAY_MS = 200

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

/**
 * `ideas:updated` 的 payload ⇒ 卡片数组。QA-1026 §3.3 要求「**不是**卡片数组的 payload
 * 一律忽略」：所以这里只认 `{items: [...]}`（或裸数组）且每个元素都是对象；别的一律
 * 返回 `null`（调用侧据此**不动**页面，绝不把现有卡片清空）。
 */
function unwrapUpdated(payload: unknown): IdeaCardView[] | null {
  const raw = Array.isArray(payload)
    ? payload
    : payload && typeof payload === 'object' && !Array.isArray(payload)
      ? (payload as { items?: unknown }).items
      : undefined
  if (!Array.isArray(raw)) return null
  const items: IdeaCardView[] = []
  for (const it of raw) {
    if (!it || typeof it !== 'object' || Array.isArray(it)) return null
    items.push(it as IdeaCardView)
  }
  return items
}

export default function IdeasPage({ onTry, onOpenSession, onOpenArtifact }: IdeasPageProps = {}): JSX.Element {
  const { settings } = useSettings()
  const { locale } = settings
  const { message } = App.useApp()

  const [cards, setCards] = useState<IdeaCardView[]>([])
  const [loading, setLoading] = useState(true)
  /** 首屏请求拖过 `IDEAS_SPINNER_DELAY_MS` 才置 true —— 暖缓存永远看不到 spinner。 */
  const [spinnerVisible, setSpinnerVisible] = useState(false)
  const [failed, setFailed] = useState(false)
  /** 卸载后不再 setState（IPC 可能比组件活得久）。 */
  const aliveRef = useRef(true)
  /** 一次只跑一个请求；自动刷新和焦点刷新不会并发打两枪。 */
  const inflightRef = useRef(false)
  /** 上次**成功/尝试**刷新的时刻（`Date.now()`）；焦点刷新用它判断要不要刷。 */
  const lastLoadedAtRef = useRef<number>(0)
  /** 首屏 spinner 的延迟计时器（拿到数据 / 卸载都要清掉）。 */
  const spinnerTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  /** 删除后回滚要用的「移除前那批卡片」。 */
  const cardsRef = useRef<IdeaCardView[]>([])
  /** 哪张卡正在被 hover（删除按钮只在这张卡上显示）。 */
  const [hoverKey, setHoverKey] = useState<string | null>(null)

  /**
   * 取数。`refresh:true` = 显式同步重算（只有「重试」按钮会用）；
   * `refresh:false` = 主进程的「读盘缓存 + 指纹闸门」（mount / 定时 / 焦点都走它）。
   * 刷新期**不动** loading 态 —— 卡片静默替换，页面不闪 spinner。
   */
  const load = useCallback(async (refresh: boolean): Promise<void> => {
    if (inflightRef.current) return
    inflightRef.current = true
    lastLoadedAtRef.current = Date.now()
    if (!refresh) setLoading(true)
    if (!refresh) {
      // 暖缓存（盘上已有内容）通常几毫秒就回来：先不给 spinner，超时才露出来。
      if (spinnerTimerRef.current) clearTimeout(spinnerTimerRef.current)
      spinnerTimerRef.current = setTimeout(() => {
        if (aliveRef.current && inflightRef.current) setSpinnerVisible(true)
      }, IDEAS_SPINNER_DELAY_MS)
    }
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
      if (spinnerTimerRef.current) {
        clearTimeout(spinnerTimerRef.current)
        spinnerTimerRef.current = null
      }
      if (aliveRef.current) {
        setLoading(false)
        setSpinnerVisible(false)
      }
    }
  }, [])

  // mount：读盘上缓存（refresh:false，秒回）；之后每 5 分钟静默刷一次 ——
  // 仍然是 refresh:false（指纹闸门）：工作区没变就一次模型都不跑（QA-1026 §3）。
  useEffect(() => {
    aliveRef.current = true
    void load(false)
    const timer = setInterval(() => void load(false), IDEAS_AUTO_REFRESH_MS)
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
      // 同样走 refresh:false：回到窗口只是「看一眼有没有变」，不是「重算一遍」。
      void load(false)
    }
    document.addEventListener('visibilitychange', maybeRefresh)
    window.addEventListener('focus', maybeRefresh)
    return () => {
      document.removeEventListener('visibilitychange', maybeRefresh)
      window.removeEventListener('focus', maybeRefresh)
    }
  }, [load])

  /**
   * 后台重算完成（main → renderer 的 `ideas:updated`）：静默换卡。
   *
   * payload 不是卡片数组（老宿主 / 坏 payload / `{items: 42}`）⇒ **直接忽略**，
   * 页面上的卡片一张都不动（QA-1026 §3.3）。卸载后收到的推送也不 setState。
   */
  const applyUpdated = useCallback((payload: unknown): void => {
    const items = unwrapUpdated(payload)
    if (!items) return
    if (!aliveRef.current) return
    setCards(items)
    cardsRef.current = items
    setFailed(false)
    setHoverKey(null)
    lastLoadedAtRef.current = Date.now()
  }, [])

  useEffect(() => {
    const api = window.api as { onIdeasUpdated?: (cb: (payload: unknown) => void) => () => void }
    if (typeof api?.onIdeasUpdated !== 'function') return undefined
    const off = api.onIdeasUpdated(applyUpdated)
    return () => {
      if (typeof off === 'function') off()
    }
  }, [applyUpdated])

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
    if (loading && cards.length === 0) {
      // 暖缓存不该闪 spinner：首屏请求还没超时就先留一块等高的空白。
      if (!spinnerVisible) return <div style={{ minHeight: 120 }} aria-busy="true" />
      return (
        <div style={{ display: 'flex', justifyContent: 'center', padding: '48px 0' }}>
          <Spin size="small" />
        </div>
      )
    }
    // 已有卡片时的静默刷新：卡片留在原位，不闪 spinner、也不清空。
    if (loading) return renderCards()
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
    return renderCards()
  }

  /** 卡片流（静默刷新时直接复用，避免卡片被 loading 态挤掉）。 */
  function renderCards(): JSX.Element {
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
                {/* 第 3 行：试试（直接发）—— QA-174 §5：纯图标按钮，
                    文案「试试」同时作为 aria-label 与 title（tooltip），
                    点击链路不变（仍是 onTry?.(prompt)），按钮里没有文本节点。 */}
                <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
                  <Button
                    size="small"
                    type="primary"
                    icon={<SendOutlined />}
                    aria-label={t(locale, 'ideas.try')}
                    title={t(locale, 'ideas.try')}
                    disabled={!canTry}
                    onClick={canTry ? () => onTry?.(prompt) : undefined}
                  />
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
