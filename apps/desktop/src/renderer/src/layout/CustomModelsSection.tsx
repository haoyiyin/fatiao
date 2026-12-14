/**
 * 自定义模型页（宿主版，2026-10-27「自定义模型收归宿主」规格 §3）。
 *
 * 形态（用户 2026-10-27 二次定稿，照参考图重做）：页头 = 标题 + 一行说明 + 右上角
 * 「+ 添加模型」按钮；正文 = 单列行列表，每行「名字 + modelId」/「接口地址 · 额度 ·
 * 密钥状态」，右侧 编辑 / 删除 / 启用开关。表单**原地展开**在列表顶部，全程没有
 * antd `Modal`；删除走 `Popconfirm` 二次确认。
 *
 * 开关是**真功能**：关掉 = 该模型不再出现在输入框的模型下拉里（`enabled === false`），
 * 行、密钥、额度全部保留。判定在 main（`listRunnableChatOptions`）与渲染层
 * （`useChatModelOptions`）各做一次，两边读同一个字段。
 *
 * CRUD 与额度探测都在宿主 main（`modelAuth:*` IPC，规格 §1.4）：这一页只是消费面。
 * 行里的名字带 `Custom Models / ` 前缀（composer 下拉直接读 `m.name`），显示时剥掉。
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import type { CSSProperties, KeyboardEvent as ReactKeyboardEvent } from 'react'
import { App, Button, Input, InputNumber, Popconfirm, Segmented, Switch } from 'antd'
import { DeleteOutlined, EditOutlined, PlusOutlined } from '@ant-design/icons'
import { t } from '../i18n/i18n'
import { useSettings } from '../state/SettingsContext'

type CustomModelRow = {
  id: string
  name: string
  baseUrl: string
  modelId: string
  hasKey: boolean
  /** 缺失 = 启用（老行），`false` = 用户关掉了这一行。 */
  enabled?: boolean
  createdAt?: string
  updatedAt?: string
  contextWindow: number
  maxTokens: number
}

type Limits = { contextWindow?: number; maxTokens?: number }
type Result<T> = { ok: true; value: T } | { ok: false; message: string; code?: string }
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

/** 老行没有这个字段 = 启用（与 main 侧 `enabled !== false` 同一判据）。 */
const isEnabled = (row: CustomModelRow): boolean => row.enabled !== false

// 规格 §1.6：这些方法由宿主 preload 暴露。写成本地结构化类型而不是等 env.d.ts
// （那是另一条 lane 的文件），这一页因此不依赖它的落地顺序。
type ModelAuthApi = {
  modelAuthListCustomModels: () => Promise<unknown>
  modelAuthUpsertCustomModel: (input: unknown) => Promise<unknown>
  modelAuthRemoveCustomModel: (id: string) => Promise<unknown>
  /** 关掉只是不再进下拉，行/密钥/额度全留。缺失时这一页不显示开关行为。 */
  modelAuthSetCustomModelEnabled?: (id: string, enabled: boolean) => Promise<unknown>
  modelAuthDetectModelLimits: (query: unknown) => Promise<unknown>
  modelAuthDefaultLimits: () => Promise<unknown>
  onModelAuthEvent?: (cb: (payload: unknown) => void) => () => void
}

const api = (): ModelAuthApi => (window as unknown as { api: ModelAuthApi }).api

function asResult<T>(raw: unknown): Result<T> {
  if (raw && typeof raw === 'object' && 'ok' in raw) {
    const r = raw as { ok: boolean; value?: T; message?: string; code?: string }
    return r.ok
      ? { ok: true, value: r.value as T }
      : { ok: false, message: r.message ?? 'unknown error', ...(r.code ? { code: r.code } : {}) }
  }
  return { ok: false, message: 'invalid response' }
}

/** 宿主 `customModels/store.ts` 的 `E_NAME_REQUIRED` 镜像（渲染层不 import main）。 */
const E_NAME_REQUIRED = 'E_NAME_REQUIRED'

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
  // 「请填写模型名称」走表单内的字段错误，不走 toast：宿主原话是 `name: Required`（QA-1027 L4）。
  const [nameError, setNameError] = useState<string | null>(null)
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
    setNameError(null)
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
    setNameError(null)
    setFormOpen(true)
  }

  function closeForm(): void {
    if (saving) return
    detectSeq.current++
    setFormOpen(false)
    setEditId(null)
    setDetect(null)
    setNameError(null)
  }

  // QA: clicking 「+ Add model」 leaves focus on the header button, outside the form,
  // so the form's own onKeyDown never sees Escape while `settingsEscape.ts` still
  // blocks Settings from closing on `[data-ft-model-form="open"]`. Listen on the
  // document (capture phase, ahead of SettingsPanel's bubble listener) so ONE
  // Escape always closes the form and a SECOND one closes Settings.
  useEffect(() => {
    if (!formOpen) return
    const onKeyDown = (e: KeyboardEvent): void => {
      if (e.key !== 'Escape' || e.defaultPrevented) return
      if (
        document.querySelector(
          '.ant-select-dropdown:not(.ant-select-dropdown-hidden), .ant-dropdown:not(.ant-dropdown-hidden), .ant-modal-wrap',
        ) != null
      ) {
        return
      }
      e.preventDefault()
      e.stopPropagation()
      closeForm()
    }
    document.addEventListener('keydown', onKeyDown, true)
    return () => document.removeEventListener('keydown', onKeyDown, true)
  }, [formOpen, saving])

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
    if (!name) {
      setNameError(t(locale, 'settings.model.nameRequired'))
      return
    }
    setNameError(null)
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
    let res: Result<{ model?: CustomModelRow }>
    try {
      res = asResult<{ model?: CustomModelRow }>(await api().modelAuthUpsertCustomModel(input))
    } catch (err) {
      msg.error(err instanceof Error ? err.message : String(err))
      return
    } finally {
      setSaving(false)
    }
    if (res.ok) {
      msg.success(t(locale, 'settings.model.saveOk'))
      setFormOpen(false)
      setEditId(null)
      setDetect(null)
      await load()
      return
    }
    // 空名是字段错误，不是 toast：宿主的原始 message（`name: Required`）不许上屏。
    if (res.code === E_NAME_REQUIRED) {
      setNameError(t(locale, 'settings.model.nameRequired'))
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

  // 开关：写宿主，行与密钥都留着；列表由 custom_models_changed 回读。
  async function handleToggle(row: CustomModelRow, next: boolean): Promise<void> {
    const setEnabled = api().modelAuthSetCustomModelEnabled
    if (!setEnabled) return
    const res = asResult<{ id?: string }>(await setEnabled(row.id, next))
    if (res.ok) await load()
    else msg.error(res.message)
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
    width: 28,
    height: 28,
    borderRadius: 'var(--ft-radius-sm)',
    color: 'var(--ft-text-secondary)',
    cursor: 'pointer',
    fontSize: 15,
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
      // 主行说结论（保存照样过，额度用默认值），宿主原话（`model list request failed …`）
      // 只做悬停提示：单独一句 probe failed 读起来像死路（F4）。
      return (
        <div
          data-ft-detect="error"
          title={detect.message}
          style={{ fontSize: 12, color: 'var(--ft-text-muted)', overflowWrap: 'anywhere' }}
        >
          {t(locale, 'settings.model.probeFailedSaved', {
            ctx: String(defaults.contextWindow),
            max: String(defaults.maxTokens),
          })}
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

  const enabledLabel = t(locale, 'settings.model.enabled')

  return (
    <div>
      {/* 页头：标题 + 一行说明，右侧「+ 添加模型」。 */}
      <div
        style={{
          display: 'flex',
          alignItems: 'flex-start',
          justifyContent: 'space-between',
          gap: 12,
          marginBottom: 22,
        }}
      >
        <div style={{ minWidth: 0 }}>
          {/* Lane 2: 订阅账号 and 模型 are sibling sections on Settings ▸ 模型, so
              they share one heading scale: 16/600 title + 12px secondary subtitle
              (`.ft-oauth-title-wrap h2` / `.ft-oauth-subtitle`). The old 26/700
              page-title treatment made the second section read as a different page. */}
          <div style={{ fontSize: 16, fontWeight: 600, lineHeight: '22px', color: 'var(--ft-text-title)' }}>
            {t(locale, 'settings.model.title')}
          </div>
          <div style={{ marginTop: 4, fontSize: 12, color: 'var(--ft-text-secondary)' }}>
            {t(locale, 'settings.model.subtitle')}
          </div>
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flex: '0 0 auto' }}>
          <Button
            style={{
              background: 'var(--ft-bg-active)',
              border: 'var(--ft-border-strong)',
              color: 'var(--ft-text-title)',
              fontWeight: 500,
            }}
            icon={<PlusOutlined />}
            data-ft-model-add="1"
            aria-label={t(locale, 'settings.model.addModel')}
            onClick={openAdd}
          >
            {t(locale, 'settings.model.addModel')}
          </Button>
        </div>
      </div>

      {formOpen ? (
        <div
          data-ft-model-form="open"
          style={{
            // 参考图里列表卡是无描边的浅填充；表单卡沿用同一层，紧贴列表上方。
            borderRadius: 'var(--ft-radius-lg)',
            background: 'var(--ft-bg-surface)',
            padding: '18px 20px',
            marginBottom: 12,
          }}
          onKeyDown={(e) => {
            if (e.key === 'Escape') {
              e.preventDefault()
              e.stopPropagation()
              closeForm()
            } else if (e.key === 'Enter') {
              const target = e.target as HTMLElement | null
              const tag = target?.tagName?.toUpperCase()
              const role = target?.getAttribute?.('role')
              if (tag === 'BUTTON' || tag === 'TEXTAREA' || role === 'combobox') return
              e.preventDefault()
              void handleSave()
            }
          }}
        >
          {field(
            'settings.model.name',
            <>
              <Input
                aria-label={t(locale, 'settings.model.name')}
                aria-invalid={nameError ? true : undefined}
                status={nameError ? 'error' : undefined}
                value={form.name}
                onChange={(e) => {
                  setNameError(null)
                  setForm((f) => ({ ...f, name: e.target.value }))
                }}
              />
              {nameError ? (
                <div
                  role="alert"
                  data-ft-model-name-error="1"
                  style={{ marginTop: 4, fontSize: 12, color: 'var(--ft-danger, #cf1322)' }}
                >
                  {nameError}
                </div>
              ) : null}
            </>,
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
      ) : null}
      {rows.length === 0 ? (
        <div style={{ padding: '18px 2px', fontSize: 13, color: 'var(--ft-text-secondary)' }}>
          {t(locale, 'settings.model.empty')}
        </div>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          {rows.map((m) => {
            // 正在编辑的那一行不进列表：表单已经把它的值全摆出来了，下面再留一张
            // 同名的行会让人以为有两条记录（用户报的就是这个）。
            if (editId && m.id === editId) return null
            const on = isEnabled(m)
            const summary = t(locale, 'settings.model.limitsSummary', {
              ctx: kTokens(m.contextWindow),
              max: String(m.maxTokens),
            })
            const keyState = m.hasKey
              ? t(locale, 'settings.model.hasKey')
              : t(locale, 'settings.model.noKey')
            return (
              <div
                key={m.id}
                data-ft-model-card={m.id}
                data-ft-model-enabled={on ? '1' : '0'}
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: 12,
                  padding: '18px 20px',
                  border: 'var(--ft-border)',
                  borderRadius: 'var(--ft-radius-lg)',
                  background: 'var(--ft-bg-elevated)',
                }}
              >
                <div style={{ minWidth: 0, flex: 1, opacity: on ? 1 : 0.45 }}>
                  <div style={{ display: 'flex', alignItems: 'baseline', gap: 10, minWidth: 0 }}>
                    <span
                      style={{
                        ...ellipsis,
                        fontSize: 16,
                        fontWeight: 600,
                        color: 'var(--ft-text-title)',
                      }}
                    >
                      {stripCustomName(m.name)}
                    </span>
                    <span style={{ ...ellipsis, fontSize: 13, color: 'var(--ft-text-secondary)' }}>
                      {m.modelId}
                    </span>
                  </div>
                  <div
                    style={{
                      ...ellipsis,
                      marginTop: 8,
                      fontSize: 13,
                      color: 'var(--ft-text-secondary)',
                    }}
                  >
                    {m.baseUrl}
                    {' · '}
                    {summary}
                    {' · '}
                    {keyState}
                  </div>
                </div>
                <div style={{ display: 'flex', alignItems: 'center', gap: 4, flex: 'none' }}>
                <span
                  role="button"
                  tabIndex={0}
                  aria-label={t(locale, 'settings.model.edit')}
                  title={t(locale, 'settings.model.edit')}
                  style={actionStyle}
                  onClick={() => openEdit(m)}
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
                    onKeyDown={activateByClick}
                  >
                    <DeleteOutlined />
                  </span>
                </Popconfirm>
                <Switch
                  className="ft-model-switch"
                  style={{ marginInlineStart: 12 }}
                  checked={on}
                  aria-label={enabledLabel}
                  title={enabledLabel}
                  onChange={(next) => void handleToggle(m, next)}
                />
                </div>
              </div>
            )
          })}
        </div>
      )}
    </div>
  )
}

export default CustomModelsSection
