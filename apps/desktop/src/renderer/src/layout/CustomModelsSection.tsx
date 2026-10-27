/**
 * 自定义模型页（宿主版，2026-10-27「自定义模型收归宿主」规格 §3）。
 *
 * 形态由用户选定：卡片网格 + 末尾永远一张虚线「添加模型」卡；点它原地展开表单卡
 * （`grid-column: 1 / -1`），虚线卡此时消失。全程**没有** antd `Modal`、**没有**
 * antd `Button` —— 可点面一律是 `role="button"` + `tabIndex` + `aria-label` 的裸
 * 节点（Enter / Space 可激活），删除走 `Popconfirm` 二次确认。
 *
 * CRUD 与额度探测都在宿主 main（`modelAuth:*` IPC，规格 §1.4）：这一页只是消费面。
 * 行里的名字带 `Custom Models / ` 前缀（composer 下拉直接读 `m.name`），显示时剥掉。
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import type { CSSProperties, KeyboardEvent as ReactKeyboardEvent } from 'react'
import { App, Input, InputNumber, Popconfirm, Segmented } from 'antd'
import { DeleteOutlined, EditOutlined, PlusOutlined } from '@ant-design/icons'
import { t } from '../i18n/i18n'
import { useSettings } from '../state/SettingsContext'

type CustomModelRow = {
  id: string
  name: string
  baseUrl: string
  modelId: string
  hasKey: boolean
  createdAt?: string
  updatedAt?: string
  contextWindow: number
  maxTokens: number
}

type Limits = { contextWindow?: number; maxTokens?: number }
type Result<T> = { ok: true; value: T } | { ok: false; message: string }
type DetectState =
  | null
  | { status: 'loading' }
  | { status: 'error'; message: string }
  | { status: 'done'; contextWindow?: number; maxTokens?: number }

type FormState = {
  name: string
  baseUrl: string
  modelId: string
  apiKey: string
  contextWindow?: number
  maxTokens?: number
}

// 宿主 main 侧 `agent/customModels/store.ts` 的 CUSTOM_NAME_PREFIX 镜像。渲染层不
// import main 模块（那会把 node 侧代码拖进 web bundle），所以这两行就地复写；
// 值必须逐字节相同，否则显示名会带着前缀。
const CUSTOM_NAME_PREFIX = 'Custom Models / '
function stripCustomName(name: string): string {
  return typeof name === 'string' && name.startsWith(CUSTOM_NAME_PREFIX)
    ? name.slice(CUSTOM_NAME_PREFIX.length).trim()
    : String(name ?? '')
}

/** 卡片头像那一枚字：取显示名的首字符（中文取首字，英文取首字母）。 */
function initialOf(name: string): string {
  const s = (name || '').trim()
  return s.length > 0 ? Array.from(s)[0] : '?'
}

// 规格 §1.6：这些方法由宿主 preload 暴露。写成本地结构化类型而不是等 env.d.ts
// （那是另一条 lane 的文件），这一页因此不依赖它的落地顺序。
type ModelAuthApi = {
  modelAuthListCustomModels: () => Promise<unknown>
  modelAuthUpsertCustomModel: (input: unknown) => Promise<unknown>
  modelAuthRemoveCustomModel: (id: string) => Promise<unknown>
  modelAuthDetectModelLimits: (query: unknown) => Promise<unknown>
  modelAuthDefaultLimits: () => Promise<unknown>
  onModelAuthEvent?: (cb: (payload: unknown) => void) => () => void
}

const api = (): ModelAuthApi => (window as unknown as { api: ModelAuthApi }).api

function asResult<T>(raw: unknown): Result<T> {
  if (raw && typeof raw === 'object' && 'ok' in raw) {
    const r = raw as { ok: boolean; value?: T; message?: string }
    return r.ok ? { ok: true, value: r.value as T } : { ok: false, message: r.message ?? 'unknown error' }
  }
  return { ok: false, message: 'invalid response' }
}

// 规格 §1.2 / §1.4 的契约常量（宿主 `modelAuth:defaultLimits` 返回同一对数字）。
// 只在 IPC 回来之前垫住「默认（65536）」标签，回来之后一律用宿主的答案。
const DEFAULT_CONTEXT_WINDOW = 65536
const DEFAULT_MAX_TOKENS = 16384

const EMPTY_FORM: FormState = {
  name: '',
  baseUrl: '',
  modelId: '',
  apiKey: '',
  contextWindow: undefined,
  maxTokens: undefined,
}

// 1024 进制缩写：「128000 ctx」读不出量级，卡片上只有 12px 一行可用。
const kTokens = (n: number): string => `${Math.round(n / 1024)}k`

export function CustomModelsSection(): JSX.Element {
  const { settings } = useSettings()
  const locale = settings.locale
  const { message: msg } = App.useApp()

  const [rows, setRows] = useState<CustomModelRow[]>([])
  // 「默认（65536）」里的数字以宿主 modelAuth:defaultLimits 为准。
  const [defaults, setDefaults] = useState<{ contextWindow: number; maxTokens: number }>({
    contextWindow: DEFAULT_CONTEXT_WINDOW,
    maxTokens: DEFAULT_MAX_TOKENS,
  })
  const [formOpen, setFormOpen] = useState(false)
  const [editId, setEditId] = useState<string | null>(null)
  const [form, setForm] = useState<FormState>(EMPTY_FORM)
  const [ctxMode, setCtxMode] = useState<'default' | 'custom'>('default')
  const [maxMode, setMaxMode] = useState<'default' | 'custom'>('default')
  const [detect, setDetect] = useState<DetectState>(null)
  const [saving, setSaving] = useState(false)
  const [hoverId, setHoverId] = useState<string | null>(null)
  const [addHover, setAddHover] = useState(false)
  const detectSeq = useRef(0)

  const load = useCallback(async () => {
    const res = asResult<{ models?: CustomModelRow[] }>(await api().modelAuthListCustomModels())
    setRows(res.ok && Array.isArray(res.value?.models) ? (res.value.models as CustomModelRow[]) : [])
  }, [])

  useEffect(() => {
    void load()
  }, [load])

  useEffect(() => {
    void (async () => {
      const res = asResult<Limits>(await api().modelAuthDefaultLimits())
      if (res.ok && res.value && typeof res.value === 'object') {
        setDefaults({
          contextWindow:
            typeof res.value.contextWindow === 'number' ? res.value.contextWindow : DEFAULT_CONTEXT_WINDOW,
          maxTokens: typeof res.value.maxTokens === 'number' ? res.value.maxTokens : DEFAULT_MAX_TOKENS,
        })
      }
    })()
  }, [])

  // 宿主每次写完都推 custom_models_changed（另一个窗口 / agent 工具也能改）。
  useEffect(() => {
    const off = api().onModelAuthEvent?.((payload) => {
      const ev = payload as { type?: string } | null
      if (ev && ev.type === 'custom_models_changed') void load()
    })
    return () => {
      off?.()
    }
  }, [load])

  function openAdd(): void {
    setEditId(null)
    setForm(EMPTY_FORM)
    setCtxMode('default')
    setMaxMode('default')
    setDetect(null)
    setFormOpen(true)
  }

  function openEdit(row: CustomModelRow): void {
    setEditId(row.id)
    setForm({
      name: stripCustomName(row.name),
      baseUrl: row.baseUrl,
      modelId: row.modelId,
      apiKey: '',
      contextWindow: typeof row.contextWindow === 'number' ? row.contextWindow : undefined,
      maxTokens: typeof row.maxTokens === 'number' ? row.maxTokens : undefined,
    })
    // 行落地永远带具体数值（规格 §1.2），所以编辑态两个额度都是显式值。
    setCtxMode(typeof row.contextWindow === 'number' ? 'custom' : 'default')
    setMaxMode(typeof row.maxTokens === 'number' ? 'custom' : 'default')
    setDetect(null)
    setFormOpen(true)
  }

  function closeForm(): void {
    if (saving) return
    detectSeq.current++
    setFormOpen(false)
    setEditId(null)
    setDetect(null)
  }

  /** 只问、不写：探测结果的取值口径（blur 提示与保存前兜底共用）。 */
  async function probeLimits(timeoutMs: number): Promise<Limits | null> {
    const baseUrl = form.baseUrl.trim()
    const modelId = form.modelId.trim()
    if (!baseUrl || !modelId) return null
    const res = asResult<Limits>(
      await api().modelAuthDetectModelLimits({
        baseUrl,
        modelId,
        ...(form.apiKey.trim() ? { apiKey: form.apiKey.trim() } : {}),
        ...(editId ? { id: editId } : {}),
        timeoutMs,
      }),
    )
    if (!res.ok) return null
    const v = res.value
    if (!v || (v.contextWindow == null && v.maxTokens == null)) return null
    return v
  }

  // 接口地址 / 模型 ID / API 密钥 blur 都探一次（规格 §3）。探测**只填空字段**，
  // 永不覆盖手填值；失败不阻止保存，只是如实显示原因。
  async function detectLimits(): Promise<void> {
    const baseUrl = form.baseUrl.trim()
    const modelId = form.modelId.trim()
    if (!baseUrl || !modelId) return
    const seq = ++detectSeq.current
    setDetect({ status: 'loading' })
    const res = asResult<Limits>(
      await api().modelAuthDetectModelLimits({
        baseUrl,
        modelId,
        ...(form.apiKey.trim() ? { apiKey: form.apiKey.trim() } : {}),
        ...(editId ? { id: editId } : {}),
        timeoutMs: 6000,
      }),
    )
    if (seq !== detectSeq.current) return
    if (!res.ok) {
      setDetect({ status: 'error', message: res.message })
      return
    }
    const v = res.value
    if (!v || (v.contextWindow == null && v.maxTokens == null)) {
      setDetect({ status: 'error', message: t(locale, 'settings.model.detectEmpty') })
      return
    }
    setDetect({ status: 'done', contextWindow: v.contextWindow, maxTokens: v.maxTokens })
    setForm((f) => ({
      ...f,
      contextWindow: f.contextWindow == null && v.contextWindow != null ? v.contextWindow : f.contextWindow,
      maxTokens: f.maxTokens == null && v.maxTokens != null ? v.maxTokens : f.maxTokens,
    }))
    if (v.contextWindow != null) setCtxMode((m) => (m === 'default' ? 'custom' : m))
    if (v.maxTokens != null) setMaxMode((m) => (m === 'default' ? 'custom' : m))
  }

  // 自动填充刻意不覆盖已有值（老行带着上次探测的数字就永远拿不到新值），所以
  // 探测结果另外给一个显式入口：点一下就采用。
  function applyDetected(): void {
    if (!detect || detect.status !== 'done') return
    const done = detect
    setForm((f) => ({
      ...f,
      contextWindow: done.contextWindow != null ? done.contextWindow : f.contextWindow,
      maxTokens: done.maxTokens != null ? done.maxTokens : f.maxTokens,
    }))
    if (done.contextWindow != null) setCtxMode('custom')
    if (done.maxTokens != null) setMaxMode('custom')
  }

  async function handleSave(): Promise<void> {
    if (saving) return
    const name = form.name.trim()
    const baseUrl = form.baseUrl.trim()
    const modelId = form.modelId.trim()
    try {
      const url = new URL(baseUrl)
      if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('protocol')
    } catch {
      msg.error(t(locale, 'settings.model.invalidUrl'))
      return
    }
    let contextWindow = ctxMode === 'custom' ? form.contextWindow : undefined
    let maxTokens = maxMode === 'custom' ? form.maxTokens : undefined
    // 未显式设置的额度在这里补：先探一次（6000ms 预算），拿不到就用宿主默认值。
    // 行落地永远带具体数值 —— 这是宿主删掉两个启动 heal pass 的前提（规格 §1.2）。
    if (contextWindow == null || maxTokens == null) {
      setSaving(true)
      const v = await probeLimits(6000)
      setSaving(false)
      if (v) {
        if (contextWindow == null && v.contextWindow != null) contextWindow = v.contextWindow
        if (maxTokens == null && v.maxTokens != null) maxTokens = v.maxTokens
      }
    }
    const input: Record<string, unknown> = {
      ...(editId ? { id: editId } : {}),
      name,
      baseUrl,
      modelId,
      contextWindow: contextWindow ?? defaults.contextWindow,
      maxTokens: maxTokens ?? defaults.maxTokens,
    }
    if (form.apiKey.trim()) input.apiKey = form.apiKey.trim()

    setSaving(true)
    const res = asResult<{ model?: CustomModelRow }>(await api().modelAuthUpsertCustomModel(input))
    setSaving(false)
    if (res.ok) {
      msg.success(t(locale, 'settings.model.saveOk'))
      setFormOpen(false)
      setEditId(null)
      setDetect(null)
      await load()
      return
    }
    const serverMessage = res.message || ''
    msg.error(
      /already exists|duplicate|已存在/i.test(serverMessage)
        ? t(locale, 'settings.model.duplicateName')
        : serverMessage,
    )
  }

  async function handleRemove(id: string): Promise<void> {
    const res = asResult<{ id?: string }>(await api().modelAuthRemoveCustomModel(id))
    if (res.ok) {
      msg.success(t(locale, 'settings.model.removeOk'))
      await load()
    } else {
      msg.error(res.message)
    }
  }

  const isActivationKey = (e: ReactKeyboardEvent<HTMLElement>): boolean =>
    e.key === 'Enter' || e.key === ' ' || e.key === 'Spacebar'

  const activate =
    (run: () => void) =>
    (e: ReactKeyboardEvent<HTMLElement>): void => {
      // 表单卡的 Enter=保存 挂在容器上：卡内某个裸节点的 Enter 必须自己消化掉，
      // 否则「取消」会被容器的保存抢走。
      if (isActivationKey(e)) {
        e.preventDefault()
        e.stopPropagation()
        run()
      }
    }

  // 删除控件包在 Popconfirm 里：Popup 由 antd 克隆进子节点的 onClick 打开，键盘
  // 激活只能自己去点它一次（span 上按 Enter 不会原生派发 click）。
  const activateByClick = (e: ReactKeyboardEvent<HTMLElement>): void => {
    if (!isActivationKey(e)) return
    e.preventDefault()
    e.stopPropagation()
    e.currentTarget.click()
  }

  const actionStyle: CSSProperties = {
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    width: 22,
    height: 22,
    borderRadius: 'var(--ft-radius-sm)',
    color: 'var(--ft-text-secondary)',
    cursor: 'pointer',
    fontSize: 13,
  }
  const linkStyle: CSSProperties = {
    fontSize: 13,
    color: 'var(--ft-text-title)',
    cursor: 'pointer',
  }
  const ellipsis: CSSProperties = {
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  }
  const dashed = (hover: boolean): CSSProperties => ({
    border: `1px dashed ${hover ? 'var(--ft-text-muted)' : 'var(--ft-divider)'}`,
  })

  function field(labelKey: string, child: JSX.Element): JSX.Element {
    return (
      <div style={{ marginBottom: 12 }}>
        <div style={{ marginBottom: 4, fontSize: 13, color: 'var(--ft-text-secondary)' }}>
          {t(locale, labelKey)}
        </div>
        {child}
      </div>
    )
  }

  const limitsHint = (): JSX.Element | null => {
    if (!detect) return null
    if (detect.status === 'loading') {
      return (
        <div data-ft-detect="loading" style={{ fontSize: 12, color: 'var(--ft-text-muted)' }}>
          {t(locale, 'settings.model.detecting')}
        </div>
      )
    }
    if (detect.status === 'error') {
      return (
        <div
          data-ft-detect="error"
          style={{ fontSize: 12, color: 'var(--ft-text-muted)', overflowWrap: 'anywhere' }}
        >
          {t(locale, 'settings.model.detectFailed', { message: detect.message })}
        </div>
      )
    }
    const summary = [detect.contextWindow != null ? `${kTokens(detect.contextWindow)} ctx` : null, detect.maxTokens != null ? `${detect.maxTokens} max` : null]
      .filter(Boolean)
      .join(' · ')
    return (
      <div
        data-ft-detect="done"
        style={{ fontSize: 12, color: 'var(--ft-text-secondary)', overflowWrap: 'anywhere' }}
      >
        {t(locale, 'settings.model.detected', { value: summary })}
        <span
          role="button"
          tabIndex={0}
          aria-label={t(locale, 'settings.model.detectedApply')}
          style={{ marginInlineStart: 6, cursor: 'pointer', textDecoration: 'underline' }}
          onClick={applyDetected}
          onKeyDown={activate(applyDetected)}
        >
          {t(locale, 'settings.model.detectedApply')}
        </span>
      </div>
    )
  }

  // Empty: one centred column, so the lone dashed card reads as the page's
  // invitation instead of a 260px stub pinned to the top-left corner.
  const empty = rows.length === 0

  return (
    <div
      style={{
        display: 'grid',
        gridTemplateColumns: empty
          ? 'minmax(0, 460px)'
          : 'repeat(auto-fill, minmax(260px, 1fr))',
        justifyContent: empty ? 'center' : undefined,
        gap: 12,
        alignContent: 'start',
        paddingTop: empty ? 24 : 0,
      }}
    >
      {rows.map((m) => {
        const showActions = hoverId === m.id
        return (
          <div
            key={m.id}
            data-ft-model-card={m.id}
            onMouseEnter={() => setHoverId(m.id)}
            onMouseLeave={() => setHoverId((cur) => (cur === m.id ? null : cur))}
            style={{
              position: 'relative',
              border: 'var(--ft-border)',
              borderRadius: 'var(--ft-radius-md)',
              background: 'var(--ft-bg-elevated)',
              padding: 14,
            }}
          >
            <div style={{ display: 'flex', gap: 10 }}>
              {/* 头像块：名字首字符。卡片靠它一眼区分，不用再读整行文字。 */}
              <div
                aria-hidden
                style={{
                  flex: '0 0 32px',
                  width: 32,
                  height: 32,
                  borderRadius: 'var(--ft-radius-sm)',
                  background: 'var(--ft-bg-hover)',
                  color: 'var(--ft-text-title)',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  fontSize: 14,
                  fontWeight: 500,
                  textTransform: 'uppercase',
                  userSelect: 'none',
                }}
              >
                {initialOf(stripCustomName(m.name))}
              </div>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 3, minWidth: 0, flex: 1 }}>
                <div style={{ ...ellipsis, fontSize: 15, fontWeight: 500, color: 'var(--ft-text-title)' }}>
                  {stripCustomName(m.name)}
                </div>
                <div style={{ ...ellipsis, fontSize: 12, color: 'var(--ft-text-secondary)' }}>{m.modelId}</div>
                <div style={{ ...ellipsis, fontSize: 12, color: 'var(--ft-text-muted)' }}>{m.baseUrl}</div>
              </div>
            </div>
            <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: 8,
                  fontSize: 12,
                  color: 'var(--ft-text-muted)',
                  marginTop: 10,
                }}
              >
                <span style={ellipsis}>
                  {t(locale, 'settings.model.limitsSummary', {
                    ctx: kTokens(m.contextWindow),
                    max: String(m.maxTokens),
                  })}
                </span>
                <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4, whiteSpace: 'nowrap' }}>
                  <span
                    aria-hidden
                    style={{
                      width: 6,
                      height: 6,
                      borderRadius: '50%',
                      background: m.hasKey ? '#52c41a' : 'var(--ft-text-muted)',
                    }}
                  />
                  {m.hasKey ? t(locale, 'settings.model.hasKey') : t(locale, 'settings.model.noKey')}
                </span>
              </div>
            {/* hover 才出现的两个 icon-only 控件。不用 antd Button（规格 §3），
                焦点落到它们身上时也显形，键盘用户不会摸到看不见的按钮。 */}
            <div
              style={{
                position: 'absolute',
                top: 6,
                insetInlineEnd: 6,
                display: 'flex',
                gap: 2,
                opacity: showActions ? 1 : 0,
                pointerEvents: showActions ? 'auto' : 'none',
                transition: 'opacity var(--ft-ease)',
              }}
            >
              <span
                role="button"
                tabIndex={0}
                aria-label={t(locale, 'settings.model.edit')}
                title={t(locale, 'settings.model.edit')}
                style={actionStyle}
                onClick={() => openEdit(m)}
                onFocus={() => setHoverId(m.id)}
                onBlur={() => setHoverId((cur) => (cur === m.id ? null : cur))}
                onKeyDown={activate(() => openEdit(m))}
              >
                <EditOutlined />
              </span>
              <Popconfirm
                title={t(locale, 'settings.model.removeConfirm')}
                okText={t(locale, 'common.delete')}
                cancelText={t(locale, 'common.cancel')}
                onConfirm={() => void handleRemove(m.id)}
              >
                <span
                  role="button"
                  tabIndex={0}
                  aria-label={t(locale, 'settings.model.remove')}
                  title={t(locale, 'settings.model.remove')}
                  style={actionStyle}
                  onFocus={() => setHoverId(m.id)}
                  onKeyDown={activateByClick}
                >
                  <DeleteOutlined />
                </span>
              </Popconfirm>
            </div>
          </div>
        )
      })}

      {formOpen ? (
        <div
          data-ft-model-form="open"
          style={{
            gridColumn: '1 / -1',
            border: 'var(--ft-border)',
            borderRadius: 'var(--ft-radius-md)',
            background: 'var(--ft-bg-elevated)',
            padding: 14,
          }}
          onKeyDown={(e) => {
            if (e.key === 'Escape') {
              e.stopPropagation()
              closeForm()
            } else if (e.key === 'Enter') {
              e.preventDefault()
              void handleSave()
            }
          }}
        >
          {field(
            'settings.model.name',
            <Input
              aria-label={t(locale, 'settings.model.name')}
              value={form.name}
              onChange={(e) => setForm((f) => ({ ...f, name: e.target.value }))}
            />,
          )}
          {field(
            'settings.model.baseUrl',
            <Input
              aria-label={t(locale, 'settings.model.baseUrl')}
              value={form.baseUrl}
              placeholder="https://api.openai.com/v1"
              onChange={(e) => setForm((f) => ({ ...f, baseUrl: e.target.value }))}
              onBlur={() => void detectLimits()}
            />,
          )}
          {field(
            'settings.model.modelId',
            <Input
              aria-label={t(locale, 'settings.model.modelId')}
              value={form.modelId}
              placeholder="gpt-4o"
              onChange={(e) => setForm((f) => ({ ...f, modelId: e.target.value }))}
              onBlur={() => void detectLimits()}
            />,
          )}
          {field(
            'settings.model.apiKey',
            <Input.Password
              aria-label={t(locale, 'settings.model.apiKey')}
              value={form.apiKey}
              placeholder="sk-…"
              onChange={(e) => setForm((f) => ({ ...f, apiKey: e.target.value }))}
              onBlur={() => void detectLimits()}
            />,
          )}
          <div style={{ fontSize: 12, color: 'var(--ft-text-muted)', marginBottom: 12 }}>
            {t(locale, 'settings.model.apiKeyHint')}
          </div>
          {field(
            'settings.model.contextWindow',
            <>
              <Segmented
                size="small"
                value={ctxMode}
                onChange={(v) => setCtxMode(v as 'default' | 'custom')}
                options={[
                  {
                    value: 'default',
                    label: t(locale, 'settings.model.limitsDefault', { value: String(defaults.contextWindow) }),
                  },
                  { value: 'custom', label: t(locale, 'settings.model.limitsCustom') },
                ]}
              />
              {ctxMode === 'custom' ? (
                <InputNumber
                  aria-label={t(locale, 'settings.model.contextWindow')}
                  min={4096}
                  max={1048576}
                  step={1024}
                  value={form.contextWindow}
                  onChange={(v) => setForm((f) => ({ ...f, contextWindow: typeof v === 'number' ? v : undefined }))}
                  style={{ width: '100%', marginTop: 8 }}
                />
              ) : null}
            </>,
          )}
          {field(
            'settings.model.maxTokens',
            <>
              <Segmented
                size="small"
                value={maxMode}
                onChange={(v) => setMaxMode(v as 'default' | 'custom')}
                options={[
                  {
                    value: 'default',
                    label: t(locale, 'settings.model.limitsDefault', { value: String(defaults.maxTokens) }),
                  },
                  { value: 'custom', label: t(locale, 'settings.model.limitsCustom') },
                ]}
              />
              {maxMode === 'custom' ? (
                <InputNumber
                  aria-label={t(locale, 'settings.model.maxTokens')}
                  min={512}
                  max={262144}
                  step={512}
                  value={form.maxTokens}
                  onChange={(v) => setForm((f) => ({ ...f, maxTokens: typeof v === 'number' ? v : undefined }))}
                  style={{ width: '100%', marginTop: 8 }}
                />
              ) : null}
            </>,
          )}
          {limitsHint()}
          <div style={{ display: 'flex', gap: 16, marginTop: 4 }}>
            <span
              role="button"
              tabIndex={0}
              aria-label={t(locale, 'common.save')}
              style={linkStyle}
              onClick={() => void handleSave()}
              onKeyDown={activate(() => void handleSave())}
            >
              {t(locale, 'common.save')}
            </span>
            <span
              role="button"
              tabIndex={0}
              aria-label={t(locale, 'common.cancel')}
              style={linkStyle}
              onClick={closeForm}
              onKeyDown={activate(closeForm)}
            >
              {t(locale, 'common.cancel')}
            </span>
          </div>
        </div>
      ) : (
        <div
          role="button"
          tabIndex={0}
          aria-label={t(locale, 'settings.model.addModel')}
          title={t(locale, 'settings.model.addModel')}
          data-ft-model-add="1"
          onMouseEnter={() => setAddHover(true)}
          onMouseLeave={() => setAddHover(false)}
          onClick={openAdd}
          onKeyDown={activate(openAdd)}
          style={{
            ...dashed(addHover),
            borderRadius: 'var(--ft-radius-md)',
            padding: empty ? '34px 18px' : '22px 14px',
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'center',
            justifyContent: 'center',
            gap: 6,
            cursor: 'pointer',
            background: 'transparent',
            color: 'var(--ft-text-secondary)',
            fontSize: 13,
            textAlign: 'center',
          }}
        >
          <PlusOutlined />
          <span>{t(locale, 'settings.model.addModel')}</span>
          {rows.length === 0 ? (
            <span style={{ fontSize: 12, color: 'var(--ft-text-muted)' }}>
              {t(locale, 'settings.model.empty')}
            </span>
          ) : null}
        </div>
      )}
    </div>
  )
}

export default CustomModelsSection
