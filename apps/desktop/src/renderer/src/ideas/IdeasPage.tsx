/**
 * 灵感页（Ideas）— #169 接线 / #177 空白等待 / #178 扁平化列表。
 *
 * 一条灵感 = 一行扁平内容（#178 用户原话：「去掉按键背景，还有每条灵感也需要扁平化，
 * 去掉卡片，紧凑点，emoji 大点」）：
 *   - 左列：`<span aria-hidden>{card.icon}</span>`（**20px** 裸 emoji，装饰性，读屏跳过；
 *     #177 用户原话：「灵感的 emoji 对齐动态的 emoji 的尺寸，灵感的现在太大了」——
 *     从 36px 降到 20px，和动态事件行的 emoji 同一尺寸，不再是「大字标题」）；
 *   - 中列：`card.title` 一行省略 + `card.why` 正文（多行截断）+ **可点证据**；
 *   - 右列：动作簇 —— 「试试」纯图标按钮（`type="text"`，无填充）+ hover 才显示的 ×。
 * 行本身没有背景 / 边框 / 阴影 / 圆角 / 分隔线（全部走行内 style，本页不新建 css）。
 *
 * 「试试」点了由 AppShell 切主 chat 并真的发出 `card.prompt`（走 composer 的那条
 * onSend 链，本页不拼 agentRun）。「为什么给你」标签已随扁平化删掉：正文只渲染
 * `card.why`（i18n 里的 `ideas.why` 键保留，不删键）。
 *
 * 取数走 preload 的 `ideasCards({refresh?})`（`ideas:cards`）。
 * 三种状态都必须有：
 *   - 等待（#177：**空白占位**，不是 spinner —— 首屏没卡之前什么都不画）；
 *   - 失败（`ideas.loadFailed` + 重试）；
 *   - 空态（`ideas.empty`，只在生成真的结束且一张卡都没有时）。
 * 失败**不白屏**：主进程那边已经把失败收敛成**空结果**（`rewriteIdeas → []`，#177：
 * 生成好之前一张卡都不画，也不拿模板卡兜底），所以这里的失败只可能是 IPC 层
 * （数据根目录不可用等），显示一行提示 + 重试按钮即可。
 *
 * QA-1026 §3（用户原话：「打开秒开（读盘上已有内容），后台增量更新；数据没变就不重算；
 * 1 小时算过期」）之后，取数语义变成**读盘优先**：
 *   - mount 时 `load(false)` —— 主进程直接读盘上的 `ideas/cache.json` 秒回；
 *   - 每 5 分钟 / 窗口重新可见 / 重新获得焦点，仍然是 `load(false)`（**不是**
 *     `load(true)`）—— 主进程拿素材指纹和缓存比，没变就一次模型都不问；
 *     变了就先把旧卡还给页面、后台重算，算完用 `ideas:updated` 推过来（见下）；
 *   - 订阅 preload 的 `onIdeasUpdated`：payload 是 `{items}`，**不是**「数组」形态
 *     就自己忽略（老宿主 / 坏 payload 不能让页面崩）；
 *   - 只有用户点「重试」时才是 `load(true)`（主进程也会立刻回包、重算走后台）。
 *
 * #177（用户原话：「ideas 也不要先画，等生成完再画；等待时不要转圈，空白就行」）：
 *   - 盘上没有卡时主进程回 `{items: [], pending: true}`：页面只画一行 `ideas.generating`
 *     的 `aria-busy` 文案（QA-1028 #186-5：原来是一块 120px 的空白矩形，用户看就是
 *     「整个页面坏了」），既不转圈也不显 Empty —— 生成完 `ideas:updated` 到货才画卡；
 *   - 生成结束是空结果（`{items: []}`）且页面本来就空 ⇒ 收掉 pending、落到 Empty；
 *     页面上已经有卡 ⇒ 忽略这次空推，**不把上一批好卡清成空白**；
 *   - 页面上**没有**任何 spinner 代码（`Spin` / `spinnerVisible` / 延迟计时器全部删掉）。
 *
 * 删除（行右侧动作簇里的 `×`，hover 才显示）是**乐观更新**：本地立刻移除该行 → 调
 * `ideasDismiss(id)`；IPC 失败就把卡放回原位并 `message.error`。
 *
 * 结构语言与活动页一致（`ft-auto-panel` / `ft-auto-body` + 行内 style），**不新建 css**。
 * 文案全部走 `t(locale, '<key>')`，不在代码里写死中英文（§0 规则 8）。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Alert, App, Button, Typography } from 'antd'
import { CloseOutlined, ExperimentOutlined } from '@ant-design/icons'
import { useSettings } from '../state/SettingsContext'
import { t } from '../i18n/i18n'
import { mapIdeasEvidence, type IdeaEvidenceRow } from './ideasEvidence'

const { Text } = Typography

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
type ResultLike = { ok?: boolean; value?: { items?: unknown; pending?: unknown } }

function str(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

/**
 * Result<unknown> ⇒ 卡片数组 + pending 位。`ok:false` / 形状不对 ⇒ failed（页面显示
 * `ideas.loadFailed`），**不抛**、不把异常甩给渲染树。
 *
 * `pending === true`（#177）= 主进程正在后台生成、盘上还没卡：页面保持空白，
 * 既不是「加载中」（不转圈）也不是「没有卡」（不显 Empty）。
 */
function unwrapCards(res: unknown): { ok: boolean; items: IdeaCardView[]; pending: boolean } {
  const r = (res ?? null) as ResultLike | null
  if (!r || r.ok !== true || !Array.isArray(r.value?.items)) return { ok: false, items: [], pending: false }
  const items: IdeaCardView[] = []
  for (const it of r.value!.items as unknown[]) {
    if (it && typeof it === 'object' && !Array.isArray(it)) items.push(it as IdeaCardView)
  }
  return { ok: true, items, pending: r.value?.pending === true }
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
  /**
   * #177：主进程说「正在生成、盘上还没有卡」。此时页面保持空白（不转圈、不显 Empty），
   * 等 `ideas:updated` 或下一次响应把 pending 收掉。
   */
  const [pending, setPending] = useState(false)
  const [failed, setFailed] = useState(false)
  /** 卸载后不再 setState（IPC 可能比组件活得久）。 */
  const aliveRef = useRef(true)
  /** 一次只跑一个请求；自动刷新和焦点刷新不会并发打两枪。 */
  const inflightRef = useRef(false)
  /** 上次**成功/尝试**刷新的时刻（`Date.now()`）；焦点刷新用它判断要不要刷。 */
  const lastLoadedAtRef = useRef<number>(0)
  /** 删除后回滚要用的「移除前那批卡片」。 */
  const cardsRef = useRef<IdeaCardView[]>([])
  /** 哪一条正在被 hover（删除按钮只在这一条上显示）。 */
  const [hoverKey, setHoverKey] = useState<string | null>(null)

  /**
   * 取数。`refresh:true` = 用户点了「重试」（主进程也会立刻回包、重算走后台）；
   * `refresh:false` = 主进程的「读盘缓存 + 指纹闸门」（mount / 定时 / 焦点都走它）。
   * 刷新期**不动** loading 态 —— 卡片静默替换，页面不闪任何加载指示。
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
      // #177：pending 时不动 cards —— 首屏空白就是等待态；已有卡时也不会被清掉。
      if (!parsed.pending) {
        setCards(parsed.items)
        cardsRef.current = parsed.items
      }
      setPending(parsed.pending)
      setFailed(!parsed.ok)
    } catch {
      // 方法缺失（老 preload / harness 没 mock）或 IPC 抛：都收敛成失败态。
      if (!aliveRef.current) return
      setCards([])
      cardsRef.current = []
      setPending(false)
      setFailed(true)
    } finally {
      inflightRef.current = false
      if (aliveRef.current) setLoading(false)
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
   *
   * #177：空数组 = 「生成结束了但没有卡」。
   *   - 页面已经有卡 ⇒ **忽略**，保留上一批好卡（不因为一次空结果把页面清空）；
   *   - 页面本来就空 ⇒ 收掉 pending，落到 Empty。
   */
  const applyUpdated = useCallback((payload: unknown): void => {
    const items = unwrapUpdated(payload)
    if (!items) return
    if (!aliveRef.current) return
    if (items.length === 0) {
      setPending(false)
      setFailed(false)
      setHoverKey(null)
      lastLoadedAtRef.current = Date.now()
      return
    }
    setCards(items)
    cardsRef.current = items
    setPending(false)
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
      {/* Round 2 (#12): the page heading matches the skills/plugins scale (14/600).
          antd's `Title level={4}` renders 18px and was the only text above 15px on
          this page after the type-scale pass. */}
      <Typography.Text strong style={{ fontSize: 13, lineHeight: 1.4 }}>
        {t(locale, 'nav.ideas')}
      </Typography.Text>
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
    // #177：首屏还在等（IPC 在飞 / 主进程正在后台生成）且一张卡都没有。
    // 不转圈、也不显 Empty（Empty 是「生成完真的没卡」的意思）。
    // QA-1028 #186-5：这里原来是一块 120px 高的空白 div —— 用户看到的就是「整页空白」，
    // 和「页面坏了」无法区分。改成和空态**同一槽位、同一档视觉重量**的一行字
    // （同一个 `.ft-empty-line`、同样不带内联高度 ⇒ 生成完零卡时块高不变、不跳动）。
    if ((loading || pending) && cards.length === 0) {
      return (
        <div className="ft-empty-line" aria-busy="true">
          {t(locale, 'ideas.generating')}
        </div>
      )
    }
    // 已有卡片时的静默刷新：卡片留在原位，不清空。
    if (loading) return renderCards()
    if (cards.length === 0) {
      // round 2：空态是一行字，不是 antd Empty（插画被用户点名删掉）。
      return <div className="ft-empty-line">{t(locale, 'ideas.empty')}</div>
    }
    return renderCards()
  }

  /** 扁平列表（静默刷新时直接复用，避免内容被 loading 态挤掉）。#178：没有卡片了。 */
  function renderCards(): JSX.Element {
    return (
      <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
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
            <div
              // id 是主进程给的稳定值；缺失时退回索引（同一批数据顺序稳定）。
              key={rowKey}
              // 扁平行：没有 background / border / boxShadow / borderRadius，只靠间距分隔。
              style={{ display: 'flex', alignItems: 'flex-start', gap: 12, padding: '12px 0' }}
              // 删除按钮 hover 才显示（用组件状态而不是新 css：本页不新建样式文件）。
              // 键盘用户 Tab 到按钮时也算「进入」，否则键盘用户永远看不到它。
              onMouseEnter={() => setHoverKey(rowKey)}
              onMouseLeave={() => setHoverKey((cur) => (cur === rowKey ? null : cur))}
              onFocus={() => setHoverKey(rowKey)}
              onBlur={() => setHoverKey((cur) => (cur === rowKey ? null : cur))}
            >
              {/* 左列：模型给的 emoji（装饰性，读屏跳过）。#177：裸 emoji 20px ——
                  和动态事件行同一个尺寸（对齐用户口径「灵感的现在太大了」）；没有
                  4×4 tile、没有背景填充、没有圆角。 */}
              <span aria-hidden style={{ flex: '0 0 20px', fontSize: 20, lineHeight: 1 }}>
                {icon}
              </span>
              {/* 中列：标题 + 正文（card.why，不再带「为什么给你」标签）+ 证据 */}
              <div style={{ minWidth: 0, flex: '1 1 auto' }}>
                <Text
                  strong
                  style={{
                    display: 'block',
                    // round 2：字号与 Skill / Plugin 页完全同档（17 → 13，两页正文也是 13）。
                    fontSize: 13,
                    fontWeight: 600,
                    color: 'var(--ft-text)',
                    whiteSpace: 'nowrap',
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                  }}
                >
                  {title}
                </Text>
                {why ? (
                  <div
                    style={{
                      // round 2：正文 14 → 13，和动态页副标题同档。
                      fontSize: 13,
                      color: 'var(--ft-text-secondary)',
                      marginTop: 2,
                      display: '-webkit-box',
                      WebkitBoxOrient: 'vertical',
                      WebkitLineClamp: 4,
                      overflow: 'hidden',
                    }}
                  >
                    {why}
                  </div>
                ) : null}
                {renderEvidence(rows)}
              </div>
              {/* 右列：动作簇（试试 + ×），顶部对齐标题 */}
              <div style={{ display: 'flex', alignItems: 'center', gap: 4, flex: '0 0 auto' }}>
                {/* 「试试」（直接发）—— QA-174 §5：纯图标按钮，文案「试试」同时作为
                    aria-label 与 title（tooltip），点击链路不变（仍是 onTry?.(prompt)），
                    按钮里没有文本节点。#178：type="text"（没有填充背景）。 */}
                <Button
                  size="small"
                  type="text"
                  icon={<ExperimentOutlined />}
                  aria-label={t(locale, 'ideas.try')}
                  title={t(locale, 'ideas.try')}
                  disabled={!canTry}
                  onClick={canTry ? () => onTry?.(prompt) : undefined}
                />
                {canDismiss ? (
                  // QA-1101 B6：× 的**可见性**只由 opacity 控制，不把指针/可达性
                  // 折叠进样式。原来的 `pointerEvents: hovered ? 'auto' : 'none'` 让未
                  // hover 的 × 指针命中不到（真机探针 `elementFromPoint` 返回外层 DIV）；
                  // 这里去掉门控 ⇒ × 始终可命中、可聚焦；可见性仍由行级 onFocus /
                  // onMouseEnter 置 hoverKey ⇒ opacity 1。Enter / Space 由原生 <button>
                  // （antd Button）触发同一个 onClick。
                  // 注：本 lane 实测 Chromium 156 下 pointer-events:none 并不摘除 Tab
                  // 焦点序（报告 §B6 premise check 有证据），门控对键盘的实际伤害未复现；
                  // 去掉它修的是指针命中（spec 里 hit: DIV. 的那条）并让“可聚焦”不再
                  // 依赖浏览器对 pointer-events 的实现细节。
                  <Button
                    type="text"
                    size="small"
                    aria-label={t(locale, 'ideas.dismiss')}
                    title={t(locale, 'ideas.dismiss')}
                    icon={<CloseOutlined />}
                    onClick={() => void dismiss(card, index)}
                    style={{
                      opacity: hovered ? 1 : 0,
                      transition: 'opacity .12s ease',
                    }}
                  />
                ) : null}
              </div>
            </div>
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
