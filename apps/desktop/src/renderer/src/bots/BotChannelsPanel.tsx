/**
 * Bot Config ▸ Channels — real configuration and pairing for the five shipped
 * IM channels (Feishu/Lark, QQ, WeChat, Telegram, Signal).
 *
 * Every status label is honest: a bound shell without credentials/login reads
 * `setup_required`, never `connected`. Secrets are only ever typed into
 * `Input.Password`, never displayed back, and cleared from local state after a
 * successful save. QR matrices are drawn directly as an inline SVG with a
 * 4-module white quiet zone (never a data URL / innerHTML).
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import { Alert, App, Button, Input, Select, Spin, Switch, Tag, Typography } from 'antd'
import {
  MessageOutlined,
  QqOutlined,
  SendOutlined,
  WechatOutlined,
} from '@ant-design/icons'
import { t } from '../i18n/i18n'

const { Text } = Typography
const { TextArea } = Input

export type ChannelUiStatus =
  | 'connected'
  | 'waiting_qr'
  | 'downloading'
  | 'connecting'
  | 'error'
  | 'paused'
  | 'setup_required'

interface QrMatrixLike {
  size: number
  rows: string[]
}

type ChannelRuntimeLike = {
  supported?: boolean
  ready?: boolean
  progress?: unknown
  downloadBytes?: number
  [key: string]: unknown
}

type ChannelPairingLike = {
  status?: string
  qr?: QrMatrixLike | null
  botId?: string
  draftId?: string
  adopted?: boolean
  [key: string]: unknown
} | null

interface ChannelDetailLike {
  state?: string
  qr?: QrMatrixLike | null
  pairing?: ChannelPairingLike
  runtime?: ChannelRuntimeLike | null
  bots?: ChannelAccountView[]
  accounts?: ChannelAccountView[]
  [key: string]: unknown
}

type AccountLike = Partial<ChannelAccountView> & {
  appId?: unknown
  [key: string]: unknown
}

const CHANNEL_STATUS_KEYS: Record<ChannelUiStatus, string> = {
  connected: 'bot.channels.status.connected',
  waiting_qr: 'bot.channels.status.waiting_qr',
  downloading: 'bot.channels.status.downloading',
  connecting: 'bot.channels.status.connecting',
  error: 'bot.channels.status.error',
  paused: 'bot.channels.status.paused',
  setup_required: 'bot.channels.status.setup_required',
}

const PHASE_KEYS: Record<string, string> = {
  wait: 'bot.channels.phase.wait',
  scaned: 'bot.channels.phase.scaned',
  confirmed: 'bot.channels.phase.confirmed',
  expired: 'bot.channels.phase.expired',
  error: 'bot.channels.phase.error',
  cancelled: 'bot.channels.phase.cancelled',
  denied: 'bot.channels.phase.denied',
}

const SETUP_KEYS: Record<string, string> = {
  feishu: 'bot.channels.setup.feishu',
  qq: 'bot.channels.setup.qq',
  wechat: 'bot.channels.setup.wechat',
  telegram: 'bot.channels.setup.telegram',
  signal: 'bot.channels.setup.signal',
}

const STATUS_COLOR: Record<ChannelUiStatus, string> = {
  connected: 'success',
  waiting_qr: 'processing',
  downloading: 'processing',
  connecting: 'processing',
  error: 'error',
  paused: 'default',
  setup_required: 'warning',
}

function lower(value: unknown): string {
  return typeof value === 'string' ? value.trim().toLowerCase() : ''
}

function nonEmpty(value: unknown): boolean {
  return typeof value === 'string' && value.trim() !== ''
}

function nonMasked(value: unknown): boolean {
  const s = typeof value === 'string' ? value.trim() : ''
  return s !== '' && !/^[*•·]+$/.test(s)
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function isQrMatrix(value: unknown): value is QrMatrixLike {
  const rec = asRecord(value)
  return Boolean(rec && Number.isInteger(rec.size) && Array.isArray(rec.rows))
}

function isActiveQrPairing(detail: ChannelDetailLike | null | undefined): boolean {
  if (!detail) return false
  const qr: unknown = detail.qr
  if (qr && typeof qr === 'object') return true
  if (typeof qr === 'string' && qr.trim() !== '') return true
  const pairing = asRecord(detail.pairing)
  const status = lower(pairing?.status)
  return ['wait', 'scaned', 'scaned_but_redirect', 'pending', 'waiting', 'waiting-qr', 'waiting-link'].includes(status)
}

function accountConfigured(account: AccountLike | null | undefined): boolean {
  if (!account) return false
  return Boolean(
    account.hasToken ||
      account.hasSecret ||
      account.hasAccount ||
      nonEmpty(account.appIdHint) ||
      nonEmpty(account.tokenHint) ||
      nonEmpty(account.username) ||
      nonEmpty(account.maskedAccount) ||
      nonEmpty(account.phone) ||
      nonMasked(account.appId),
  )
}

/**
 * Honest, pure status classifier shared by the panel and its selfcheck.
 * Missing credentials / login always land in `setup_required`, never `connected`.
 */
export function classifyChannelStatus(
  botStatus: ChannelBotStatus | Record<string, unknown> | null | undefined,
  account: AccountLike | null | undefined,
  channelDetail: ChannelDetailLike | null | undefined,
): ChannelUiStatus {
  const acc = asRecord(account)
  const detail = asRecord(channelDetail)
  const bot = asRecord(botStatus)
  if (acc?.connected === true) return 'connected'

  const state =
    lower(acc?.state) || lower(detail?.state) || lower(bot?.state) || lower(bot?.status)
  if (
    state === 'waiting-qr' ||
    state === 'waiting_qr' ||
    state === 'waiting-link' ||
    state === 'waiting_link' ||
    isActiveQrPairing(channelDetail)
  ) {
    return 'waiting_qr'
  }

  const runtime = asRecord(detail?.runtime)
  if (state === 'downloading' || Boolean(runtime?.progress)) return 'downloading'
  if (state === 'connecting' || state === 'starting' || state === 'reconnecting') {
    return 'connecting'
  }

  const configured = accountConfigured(account)
  if (state === 'error' || state === 'expired' || (configured && nonEmpty(acc?.lastError))) {
    return 'error'
  }
  if (configured && acc?.enabled === false) return 'paused'
  return 'setup_required'
}

/**
 * Turns a compact `{ size, rows }` QR matrix into an SVG path with a 4-module
 * offset. Callers paint the white quiet zone behind it and the path in black.
 */
export function buildQrSvgPath(
  qr: QrMatrixLike | null | undefined,
): { viewBox: string; path: string } | null {
  if (!qr || typeof qr !== 'object') return null
  const { size, rows } = qr
  if (!Number.isInteger(size) || size <= 0) return null
  if (!Array.isArray(rows) || rows.length !== size) return null

  let path = ''
  for (let y = 0; y < size; y++) {
    const row = rows[y]
    if (typeof row !== 'string' || row.length !== size || !/^[01]+$/.test(row)) return null
    let x = 0
    while (x < size) {
      if (row[x] !== '1') {
        x++
        continue
      }
      let end = x
      while (end < size && row[end] === '1') end++
      const width = end - x
      path += `M${x + 4} ${y + 4}h${width}v1h-${width}z`
      x = end
    }
  }
  const total = size + 8
  return { viewBox: `0 0 ${total} ${total}`, path }
}

function QrMatrix({
  qr,
  label,
}: {
  qr: QrMatrixLike | null | undefined
  label: string
}): JSX.Element | null {
  const shape = buildQrSvgPath(qr)
  if (!shape) return null
  return (
    <div className="ft-bot-channel-qr">
      <svg
        viewBox={shape.viewBox}
        role="img"
        aria-label={label}
        shapeRendering="crispEdges"
        xmlns="http://www.w3.org/2000/svg"
      >
        <rect x="0" y="0" width="100%" height="100%" fill="#ffffff" />
        <path d={shape.path} fill="#000000" />
      </svg>
    </div>
  )
}

function ChannelIcon({ channel }: { channel: string }): JSX.Element {
  if (channel === 'wechat') return <WechatOutlined />
  if (channel === 'qq') return <QqOutlined />
  if (channel === 'telegram') return <SendOutlined />
  return <MessageOutlined />
}

function valueOf<T>(raw: unknown): T | null {
  if (raw && typeof raw === 'object' && (raw as { ok?: unknown }).ok === true) {
    return ((raw as { value?: T }).value ?? null) as T | null
  }
  return null
}

function isOkEnvelope(raw: unknown): boolean {
  return Boolean(raw && typeof raw === 'object' && (raw as { ok?: unknown }).ok === true)
}

function messageOf(raw: unknown): string {
  if (raw && typeof raw === 'object') {
    const m = (raw as { message?: unknown }).message
    if (typeof m === 'string' && m) return m
  }
  return ''
}

function service(channel: string, method: string, args?: unknown): Promise<unknown> {
  return window.api.channels.service(channel, method, args)
}

type ServiceResult<T> = { ok: true; value: T | null } | { ok: false; message: string }

async function runService<T = unknown>(
  channel: string,
  method: string,
  args?: unknown,
): Promise<ServiceResult<T>> {
  try {
    const raw = await service(channel, method, args)
    if (isOkEnvelope(raw)) return { ok: true, value: valueOf<T>(raw) }
    return { ok: false, message: messageOf(raw) }
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : String(error) }
  }
}

function allowlistToText(value: unknown): string {
  if (Array.isArray(value)) return value.map((item) => String(item).trim()).filter(Boolean).join('\n')
  if (typeof value === 'string') {
    return value
      .split(/[\n,;]+/)
      .map((item) => item.trim())
      .filter(Boolean)
      .join('\n')
  }
  return ''
}

function channelLabelFor(
  locale: string,
  channel: string,
  label?: { zh?: string; en?: string } | null,
): string {
  const zh = locale === 'zh' || locale === 'zh-hant'
  const text = zh ? label?.zh || label?.en : label?.en || label?.zh
  return text || channel
}

function mergeAccount(
  statusAccount: ChannelAccountView | null | undefined,
  detailAccount: ChannelAccountView | null | undefined,
): AccountLike | null {
  if (!statusAccount && !detailAccount) return null
  const merged = { ...(statusAccount || {}), ...(detailAccount || {}) } as AccountLike
  if (!nonEmpty(merged.appIdHint) && nonEmpty(merged.appId)) {
    const appId = String(merged.appId)
    merged.appIdHint =
      appId.length > 10 ? `${appId.slice(0, 4)}…${appId.slice(-4)}` : appId
  }
  return merged
}

function phaseKeyFor(status: unknown): string {
  const s = lower(status)
  if (s === 'scaned' || s === 'scaned_but_redirect') return PHASE_KEYS.scaned
  if (s === 'confirmed' || s === 'completed' || s === 'success') return PHASE_KEYS.confirmed
  if (s === 'expired') return PHASE_KEYS.expired
  if (s === 'cancelled' || s === 'canceled') return PHASE_KEYS.cancelled
  if (s === 'denied') return PHASE_KEYS.denied
  if (s === 'error' || s === 'fail' || s === 'failed') return PHASE_KEYS.error
  return PHASE_KEYS.wait
}

function useTimers() {
  const intervalsRef = useRef<Set<ReturnType<typeof setInterval>>>(new Set())
  const timeoutsRef = useRef<Set<ReturnType<typeof setTimeout>>>(new Set())
  const clearTimers = useCallback(() => {
    intervalsRef.current.forEach((id) => clearInterval(id))
    intervalsRef.current.clear()
    timeoutsRef.current.forEach((id) => clearTimeout(id))
    timeoutsRef.current.clear()
  }, [])
  const every = useCallback((fn: () => void, ms: number) => {
    const id = setInterval(fn, ms)
    intervalsRef.current.add(id)
    return id
  }, [])
  const after = useCallback((fn: () => void, ms: number) => {
    const id = setTimeout(() => {
      timeoutsRef.current.delete(id)
      fn()
    }, ms)
    timeoutsRef.current.add(id)
    return id
  }, [])
  useEffect(() => clearTimers, [clearTimers])
  return { clearTimers, every, after }
}

function useChannelFlow() {
  const { clearTimers, every, after } = useTimers()
  const aliveRef = useRef(true)
  const flowRef = useRef(0)
  const pollBusyRef = useRef(false)
  useEffect(() => {
    aliveRef.current = true
    return () => {
      aliveRef.current = false
      flowRef.current++
    }
  }, [])
  const stopAll = useCallback(() => {
    flowRef.current++
    pollBusyRef.current = false
    clearTimers()
  }, [clearTimers])
  const begin = useCallback(() => {
    flowRef.current++
    pollBusyRef.current = false
    clearTimers()
    return flowRef.current
  }, [clearTimers])
  return { aliveRef, flowRef, pollBusyRef, stopAll, begin, every, after }
}

function useStopRegistration(
  stopAll: () => void,
  registerStop: (fn: () => void) => void,
): void {
  useEffect(() => {
    registerStop(stopAll)
    return () => {
      stopAll()
      registerStop(() => {})
    }
  }, [registerStop, stopAll])
}

function PolicyEditor({
  locale,
  dmPolicy,
  onDmPolicyChange,
  allowedText,
  onAllowedTextChange,
  onSave,
  saving,
}: {
  locale: string
  dmPolicy: 'allowlist' | 'open'
  onDmPolicyChange: (value: 'allowlist' | 'open') => void
  allowedText: string
  onAllowedTextChange: (value: string) => void
  onSave: () => void
  saving: boolean
}): JSX.Element {
  return (
    <div className="ft-bot-channel-section">
      <div className="ft-bot-channel-field">
        <Text className="ft-bot-field-label">{t(locale, 'bot.channels.dmPolicy')}</Text>
        <Select
          value={dmPolicy}
          onChange={(value) => onDmPolicyChange(value === 'open' ? 'open' : 'allowlist')}
          options={[
            { value: 'allowlist', label: t(locale, 'bot.channels.dmPolicy.allowlist') },
            { value: 'open', label: t(locale, 'bot.channels.dmPolicy.open') },
          ]}
          style={{ width: 220 }}
        />
      </div>
      <label className="ft-bot-channel-field">
        <span className="ft-bot-field-label">{t(locale, 'bot.channels.allowedUserIds')}</span>
        <TextArea
          value={allowedText}
          onChange={(e) => onAllowedTextChange(e.target.value)}
          placeholder={t(locale, 'bot.channels.allowedUserIdsPlaceholder')}
          autoSize={{ minRows: 2, maxRows: 6 }}
        />
      </label>
      <div className="ft-bot-channel-actions">
        <Button size="small" loading={saving} onClick={onSave}>
          {t(locale, 'bot.channels.savePolicy')}
        </Button>
      </div>
    </div>
  )
}

interface ConfigProps {
  botId: string
  accountId: string
  account: AccountLike | null
  detail: ChannelDetailLike | null
  locale: string
  onChanged: () => void
  onPairedComplete?: () => void
  changeSeq?: number
  registerStop: (fn: () => void) => void
}

interface FeishuPairStart {
  status?: string
  userCode?: string
  qr?: QrMatrixLike | null
  verificationUrl?: string
  fallbackUrl?: string
  expiresInMs?: number
}

interface FeishuPairSnapshot {
  status?: string
  mismatch?: boolean
  message?: string
  userCode?: string
  expiresInMs?: number
  botId?: string
}

interface DiagnoseStep {
  step?: string
  ok?: boolean
  detail?: string
}

interface DiagnoseResult {
  at?: number
  ok?: boolean
  steps?: DiagnoseStep[]
  error?: string
  hint?: string
}

const FEISHU_TERMINAL = new Set([
  'completed',
  'success',
  'expired',
  'error',
  'cancelled',
  'canceled',
  'denied',
  'idle',
])

function FeishuConfig({
  account,
  accountId,
  locale,
  onChanged,
  onPairedComplete,
  changeSeq,
  registerStop,
}: ConfigProps): JSX.Element {
  const { message } = App.useApp()
  const flow = useChannelFlow()
  useStopRegistration(flow.stopAll, registerStop)
  const initialBrand = account?.brand === 'lark' ? 'lark' : 'feishu'
  const [brand, setBrand] = useState<'feishu' | 'lark'>(initialBrand)
  const [appId, setAppId] = useState('')
  const [appSecret, setAppSecret] = useState('')
  const [dmPolicy, setDmPolicy] = useState<'allowlist' | 'open'>(
    account?.dmPolicy === 'open' ? 'open' : 'allowlist',
  )
  const [allowedText, setAllowedText] = useState(allowlistToText(account?.allowedUserIds))
  const [pair, setPair] = useState<{
    active: boolean
    status: string
    qr: QrMatrixLike | null
    userCode: string
    expiresAt: number
    message: string
  }>({ active: false, status: 'idle', qr: null, userCode: '', expiresAt: 0, message: '' })
  const [now, setNow] = useState(Date.now())
  const [busy, setBusy] = useState('')
  const [testResult, setTestResult] = useState<{ type: 'success' | 'warning' | 'error'; text: string } | null>(null)
  const [diagnoseResult, setDiagnoseResult] = useState<DiagnoseResult | null>(null)

  useEffect(() => {
    if (account?.brand === 'lark' || account?.brand === 'feishu') setBrand(account.brand)
  }, [account?.brand])
  useEffect(() => {
    if (account?.dmPolicy === 'open' || account?.dmPolicy === 'allowlist') setDmPolicy(account.dmPolicy)
    if (Array.isArray(account?.allowedUserIds)) setAllowedText(allowlistToText(account.allowedUserIds))
  }, [account?.dmPolicy, account?.allowedUserIds])

  const pollPair = async (flowId: number): Promise<void> => {
    if (flow.pollBusyRef.current) return
    flow.pollBusyRef.current = true
    try {
      const res = await runService<FeishuPairSnapshot>('feishu', 'pairPoll', {})
      if (!flow.aliveRef.current || flow.flowRef.current !== flowId) return
      if (!res.ok || !res.value) return
      const snap = res.value
      const status = String(snap.status || '')
      const terminal = FEISHU_TERMINAL.has(status)
      setPair((prev) => ({
        ...prev,
        status: status || prev.status,
        userCode: snap.userCode ? String(snap.userCode) : prev.userCode,
        message: snap.message ? String(snap.message) : prev.message,
        expiresAt: Number.isFinite(Number(snap.expiresInMs))
          ? Date.now() + Number(snap.expiresInMs)
          : prev.expiresAt,
        active: terminal ? false : prev.active,
      }))
      if (terminal) {
        flow.stopAll()
        if (status === 'completed' || status === 'success') {
          if (onPairedComplete) onPairedComplete()
          else onChanged()
        }
      }
    } finally {
      flow.pollBusyRef.current = false
    }
  }

  useEffect(() => {
    if (changeSeq && changeSeq > 0 && pair.active) {
      void pollPair(flow.flowRef.current)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [changeSeq])

  const startPairing = async (): Promise<void> => {
    const flowId = flow.begin()
    setNow(Date.now())
    setPair({ active: true, status: 'polling', qr: null, userCode: '', expiresAt: 0, message: '' })
    setBusy('pair')
    try {
      const res = await runService<FeishuPairStart>('feishu', 'pairStart', {
        brand,
        botId: accountId,
      })
      if (!flow.aliveRef.current || flow.flowRef.current !== flowId) return
      if (!res.ok) {
        setPair((prev) => ({ ...prev, active: false, status: 'error', message: res.message }))
        message.error(res.message || t(locale, 'bot.channels.actionFailed'))
        return
      }
      const value = res.value
      setPair({
        active: true,
        status: String(value?.status || 'polling'),
        qr: value?.qr && isQrMatrix(value.qr) ? value.qr : null,
        userCode: String(value?.userCode || ''),
        expiresAt: Date.now() + (Number(value?.expiresInMs) || 0),
        message: '',
      })
      flow.every(() => void pollPair(flowId), 800)
      flow.every(() => setNow(Date.now()), 1000)
    } finally {
      setBusy('')
    }
  }

  const cancelPairing = async (): Promise<void> => {
    flow.stopAll()
    setPair((prev) => ({ ...prev, active: false, status: 'cancelled' }))
    const res = await runService('feishu', 'pairCancel', {})
    if (!flow.aliveRef.current) return
    if (!res.ok) message.error(res.message || t(locale, 'bot.channels.actionFailed'))
  }

  const testConnection = async (): Promise<void> => {
    setBusy('test')
    try {
      const res = await runService<{
        ok?: boolean
        appName?: string
        hint?: string
        ws?: { ok?: boolean; detail?: string }
      }>('feishu', 'testConnection', {
        id: accountId,
        brand,
        ...(appId.trim() ? { appId: appId.trim() } : {}),
        ...(appSecret.trim() ? { appSecret: appSecret.trim() } : {}),
      })
      if (!flow.aliveRef.current) return
      if (!res.ok) {
        setTestResult({ type: 'error', text: res.message })
        message.error(res.message || t(locale, 'bot.channels.actionFailed'))
        return
      }
      const value = res.value
      const ok = value?.ws?.ok !== false
      const text =
        [value?.appName, value?.hint, value?.ws?.detail].filter(Boolean).join(' · ') ||
        t(locale, 'bot.channels.testSuccess')
      setTestResult({ type: ok ? 'success' : 'warning', text })
      if (ok) message.success(t(locale, 'bot.channels.testSuccess'))
      else message.warning(text)
    } finally {
      setBusy('')
    }
  }

  const diagnose = async (): Promise<void> => {
    setBusy('diagnose')
    try {
      const res = await runService<DiagnoseResult>('feishu', 'diagnose', {
        id: accountId,
        botId: accountId,
      })
      if (!flow.aliveRef.current) return
      if (!res.ok) {
        message.error(res.message || t(locale, 'bot.channels.actionFailed'))
        return
      }
      setDiagnoseResult(res.value)
      if (res.value?.ok) message.success(t(locale, 'bot.channels.diagnoseOk'))
      else message.error(res.value?.error || t(locale, 'bot.channels.actionFailed'))
      onChanged()
    } finally {
      setBusy('')
    }
  }

  const saveCredentials = async (): Promise<void> => {
    setBusy('save')
    try {
      const res = await runService('feishu', 'botsUpdate', {
        id: accountId,
        brand,
        ...(appId.trim() ? { appId: appId.trim() } : {}),
        ...(appSecret.trim() ? { appSecret: appSecret.trim() } : {}),
        enabled: true,
      })
      if (!flow.aliveRef.current) return
      if (!res.ok) {
        message.error(res.message || t(locale, 'bot.channels.saveFailed'))
        return
      }
      setAppId('')
      setAppSecret('')
      message.success(t(locale, 'bot.channels.saved'))
      if (onPairedComplete) onPairedComplete()
      else onChanged()
    } finally {
      setBusy('')
    }
  }

  const savePolicy = async (): Promise<void> => {
    setBusy('policy')
    try {
      const res = await runService('feishu', 'botsUpdate', {
        id: accountId,
        brand,
        dmPolicy,
        allowedUserIds: allowedText,
      })
      if (!flow.aliveRef.current) return
      if (!res.ok) {
        message.error(res.message || t(locale, 'bot.channels.saveFailed'))
        return
      }
      message.success(t(locale, 'bot.channels.saved'))
      onChanged()
    } finally {
      setBusy('')
    }
  }

  const openConsole = async (): Promise<void> => {
    const res = await runService('feishu', 'openConsole', { brand })
    if (!flow.aliveRef.current) return
    if (!res.ok) message.error(res.message || t(locale, 'bot.channels.actionFailed'))
  }

  const remaining = pair.expiresAt ? Math.max(0, Math.ceil((pair.expiresAt - now) / 1000)) : null
  const phase = phaseKeyFor(pair.status)

  return (
    <>
      <div className="ft-bot-channel-section">
        <Text className="ft-bot-field-label">{t(locale, 'bot.channels.brand')}</Text>
        <Select
          value={brand}
          onChange={(value) => setBrand(value === 'lark' ? 'lark' : 'feishu')}
          options={[
            { value: 'feishu', label: t(locale, 'bot.channels.brand.feishu') },
            { value: 'lark', label: t(locale, 'bot.channels.brand.lark') },
          ]}
          style={{ width: 160 }}
        />
        <div className="ft-bot-channel-actions">
          <Button size="small" loading={busy === 'pair' || pair.active} onClick={() => void startPairing()}>
            {t(locale, 'bot.channels.scanToCreate')}
          </Button>
          {pair.active ? (
            <Button size="small" onClick={() => void cancelPairing()}>
              {t(locale, 'common.cancel')}
            </Button>
          ) : null}
          <Button size="small" onClick={() => void openConsole()}>
            {t(locale, 'bot.channels.openConsole')}
          </Button>
        </div>
        {pair.active || pair.qr || pair.status !== 'idle' ? (
          <div className="ft-bot-channel-section">
            <QrMatrix qr={pair.qr} label={t(locale, 'bot.channels.qrHint')} />
            <Text className="ft-bot-channel-meta">{t(locale, 'bot.channels.qrHint')}</Text>
            <Text className="ft-bot-channel-meta">{t(locale, phase)}</Text>
            {pair.userCode ? (
              <Text className="ft-bot-channel-meta">
                {t(locale, 'bot.channels.userCode')}: {pair.userCode}
              </Text>
            ) : null}
            {remaining !== null && pair.active ? (
              <Text className="ft-bot-channel-meta">
                {t(locale, 'bot.channels.qrExpiresIn', { seconds: remaining })}
              </Text>
            ) : null}
            {pair.status === 'expired' ? (
              <Text className="ft-bot-channel-meta">{t(locale, 'bot.channels.qrExpired')}</Text>
            ) : null}
            {pair.message ? <Alert type="error" showIcon message={pair.message} /> : null}
          </div>
        ) : null}
      </div>

      <details className="ft-bot-channel-advanced">
        <summary>{t(locale, 'bot.channels.manualCredentials')}</summary>
        <div className="ft-bot-channel-section">
        <label className="ft-bot-channel-field">
          <span className="ft-bot-field-label">{t(locale, 'bot.channels.appId')}</span>
          <Input
            value={appId}
            placeholder={account?.appIdHint || t(locale, 'bot.channels.appId')}
            onChange={(e) => setAppId(e.target.value)}
            autoComplete="off"
          />
        </label>
        <label className="ft-bot-channel-field">
          <span className="ft-bot-field-label">{t(locale, 'bot.channels.appSecret')}</span>
          <Input.Password
            value={appSecret}
            placeholder={t(locale, 'bot.channels.appSecret')}
            onChange={(e) => setAppSecret(e.target.value)}
            autoComplete="new-password"
          />
        </label>
        <div className="ft-bot-channel-actions">
          <Button size="small" loading={busy === 'save'} onClick={() => void saveCredentials()}>
            {t(locale, 'bot.channels.saveAndConnect')}
          </Button>
          <Button size="small" loading={busy === 'test'} onClick={() => void testConnection()}>
            {t(locale, 'bot.channels.testConnection')}
          </Button>
          <Button size="small" loading={busy === 'diagnose'} onClick={() => void diagnose()}>
            {t(locale, 'bot.channels.diagnose')}
          </Button>
        </div>
        {testResult ? <Alert type={testResult.type} showIcon message={testResult.text} /> : null}
        {diagnoseResult ? (
          <Alert
            type={diagnoseResult.ok ? 'success' : 'error'}
            showIcon
            message={
              diagnoseResult.ok
                ? t(locale, 'bot.channels.diagnoseOk')
                : diagnoseResult.error || t(locale, 'bot.channels.actionFailed')
            }
            description={
              <div>
                {(diagnoseResult.steps || []).map((step, idx) => (
                  <div key={`${step.step || 'step'}:${idx}`}>
                    {step.ok ? '✓' : '✗'} {step.step}: {step.detail}
                  </div>
                ))}
                {diagnoseResult.hint ? <div>{diagnoseResult.hint}</div> : null}
              </div>
            }
          />
        ) : null}
        </div>
      </details>

      <PolicyEditor
        locale={locale}
        dmPolicy={dmPolicy}
        onDmPolicyChange={setDmPolicy}
        allowedText={allowedText}
        onAllowedTextChange={setAllowedText}
        onSave={() => void savePolicy()}
        saving={busy === 'policy'}
      />
    </>
  )
}

interface QqPairStart {
  taskId?: string
  qr?: QrMatrixLike | null
  expiresInMs?: number
}

interface QqPairSnapshot {
  status?: string
  qr?: QrMatrixLike | null
  expiresInMs?: number
  error?: string
}

const QQ_TERMINAL = new Set(['completed', 'expired', 'error', 'idle'])

function QqConfig({
  account,
  accountId,
  locale,
  onChanged,
  onPairedComplete,
  changeSeq,
  registerStop,
}: ConfigProps): JSX.Element {
  const { message } = App.useApp()
  const flow = useChannelFlow()
  useStopRegistration(flow.stopAll, registerStop)
  const [appId, setAppId] = useState('')
  const [appSecret, setAppSecret] = useState('')
  const [dmPolicy, setDmPolicy] = useState<'allowlist' | 'open'>(
    account?.dmPolicy === 'open' ? 'open' : 'allowlist',
  )
  const [allowedText, setAllowedText] = useState(allowlistToText(account?.allowedUserIds))
  const [pair, setPair] = useState<{
    active: boolean
    status: string
    qr: QrMatrixLike | null
    expiresAt: number
    error: string
  }>({ active: false, status: 'idle', qr: null, expiresAt: 0, error: '' })
  const [now, setNow] = useState(Date.now())
  const [busy, setBusy] = useState('')

  useEffect(() => {
    if (account?.dmPolicy === 'open' || account?.dmPolicy === 'allowlist') setDmPolicy(account.dmPolicy)
    if (Array.isArray(account?.allowedUserIds)) setAllowedText(allowlistToText(account.allowedUserIds))
  }, [account?.dmPolicy, account?.allowedUserIds])

  const pollPair = async (flowId: number): Promise<void> => {
    if (flow.pollBusyRef.current) return
    flow.pollBusyRef.current = true
    try {
      const res = await runService<QqPairSnapshot>('qq', 'pairPoll', {})
      if (!flow.aliveRef.current || flow.flowRef.current !== flowId) return
      if (!res.ok || !res.value) return
      const snap = res.value
      const status = String(snap.status || '')
      const terminal = QQ_TERMINAL.has(status)
      setPair((prev) => ({
        ...prev,
        status: status || prev.status,
        qr: snap.qr && isQrMatrix(snap.qr) ? snap.qr : terminal ? null : prev.qr,
        expiresAt: Number.isFinite(Number(snap.expiresInMs))
          ? Date.now() + Number(snap.expiresInMs)
          : prev.expiresAt,
        error: snap.error ? String(snap.error) : prev.error,
        active: terminal ? false : prev.active,
      }))
      if (terminal) {
        flow.stopAll()
        if (status === 'completed') {
          if (onPairedComplete) onPairedComplete()
          else onChanged()
        }
      }
    } finally {
      flow.pollBusyRef.current = false
    }
  }

  useEffect(() => {
    if (changeSeq && changeSeq > 0 && pair.active) {
      void pollPair(flow.flowRef.current)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [changeSeq])

  const startPairing = async (): Promise<void> => {
    const flowId = flow.begin()
    setNow(Date.now())
    setPair({ active: true, status: 'pending', qr: null, expiresAt: 0, error: '' })
    setBusy('pair')
    try {
      const res = await runService<QqPairStart>('qq', 'pairStart', { botId: accountId })
      if (!flow.aliveRef.current || flow.flowRef.current !== flowId) return
      if (!res.ok) {
        setPair((prev) => ({ ...prev, active: false, status: 'error', error: res.message }))
        message.error(res.message || t(locale, 'bot.channels.actionFailed'))
        return
      }
      setPair({
        active: true,
        status: 'pending',
        qr: res.value?.qr && isQrMatrix(res.value.qr) ? res.value.qr : null,
        expiresAt: Date.now() + (Number(res.value?.expiresInMs) || 0),
        error: '',
      })
      flow.every(() => void pollPair(flowId), 800)
      flow.every(() => setNow(Date.now()), 1000)
    } finally {
      setBusy('')
    }
  }

  const cancelPairing = async (): Promise<void> => {
    flow.stopAll()
    setPair((prev) => ({ ...prev, active: false, status: 'cancelled', qr: null }))
    const res = await runService('qq', 'pairCancel', {})
    if (!flow.aliveRef.current) return
    if (!res.ok) message.error(res.message || t(locale, 'bot.channels.actionFailed'))
  }

  const openPlatform = async (): Promise<void> => {
    const res = await runService('qq', 'openPlatform', {})
    if (!flow.aliveRef.current) return
    if (!res.ok) message.error(res.message || t(locale, 'bot.channels.actionFailed'))
  }

  const saveCredentials = async (): Promise<void> => {
    setBusy('save')
    try {
      const res = await runService('qq', 'botsUpdate', {
        id: accountId,
        patch: {
          ...(appId.trim() ? { appId: appId.trim() } : {}),
          ...(appSecret.trim() ? { appSecret: appSecret.trim() } : {}),
          enabled: true,
        },
      })
      if (!flow.aliveRef.current) return
      if (!res.ok) {
        message.error(res.message || t(locale, 'bot.channels.saveFailed'))
        return
      }
      setAppId('')
      setAppSecret('')
      message.success(t(locale, 'bot.channels.saved'))
      if (onPairedComplete) onPairedComplete()
      else onChanged()
    } finally {
      setBusy('')
    }
  }

  const savePolicy = async (): Promise<void> => {
    setBusy('policy')
    try {
      const res = await runService('qq', 'botsUpdate', {
        id: accountId,
        patch: { dmPolicy, allowedUserIds: allowedText },
      })
      if (!flow.aliveRef.current) return
      if (!res.ok) {
        message.error(res.message || t(locale, 'bot.channels.saveFailed'))
        return
      }
      message.success(t(locale, 'bot.channels.saved'))
      onChanged()
    } finally {
      setBusy('')
    }
  }

  const remaining = pair.expiresAt ? Math.max(0, Math.ceil((pair.expiresAt - now) / 1000)) : null

  return (
    <>
      <div className="ft-bot-channel-section">
        <div className="ft-bot-channel-actions">
          <Button size="small" loading={busy === 'pair' || pair.active} onClick={() => void startPairing()}>
            {t(locale, 'bot.channels.scanToBind')}
          </Button>
          {pair.active ? (
            <Button size="small" onClick={() => void cancelPairing()}>
              {t(locale, 'common.cancel')}
            </Button>
          ) : null}
          <Button size="small" onClick={() => void openPlatform()}>
            {t(locale, 'bot.channels.openPlatform')}
          </Button>
        </div>
        {pair.active || pair.qr || pair.status !== 'idle' ? (
          <div className="ft-bot-channel-section">
            <QrMatrix qr={pair.qr} label={t(locale, 'bot.channels.qrHint')} />
            <Text className="ft-bot-channel-meta">{t(locale, 'bot.channels.qrHint')}</Text>
            <Text className="ft-bot-channel-meta">{t(locale, phaseKeyFor(pair.status))}</Text>
            {remaining !== null && pair.active ? (
              <Text className="ft-bot-channel-meta">
                {t(locale, 'bot.channels.qrExpiresIn', { seconds: remaining })}
              </Text>
            ) : null}
            {pair.status === 'expired' ? (
              <Text className="ft-bot-channel-meta">{t(locale, 'bot.channels.qrExpired')}</Text>
            ) : null}
            {pair.error ? <Alert type="error" showIcon message={pair.error} /> : null}
          </div>
        ) : null}
      </div>

      <details className="ft-bot-channel-advanced">
        <summary>{t(locale, 'bot.channels.manualCredentials')}</summary>
        <div className="ft-bot-channel-section">
        <label className="ft-bot-channel-field">
          <span className="ft-bot-field-label">{t(locale, 'bot.channels.appId')}</span>
          <Input
            value={appId}
            placeholder={account?.appIdHint || t(locale, 'bot.channels.appId')}
            onChange={(e) => setAppId(e.target.value)}
            autoComplete="off"
          />
        </label>
        <label className="ft-bot-channel-field">
          <span className="ft-bot-field-label">{t(locale, 'bot.channels.appSecret')}</span>
          <Input.Password
            value={appSecret}
            placeholder={t(locale, 'bot.channels.appSecret')}
            onChange={(e) => setAppSecret(e.target.value)}
            autoComplete="new-password"
          />
        </label>
        <div className="ft-bot-channel-actions">
          <Button size="small" loading={busy === 'save'} onClick={() => void saveCredentials()}>
            {t(locale, 'bot.channels.saveAndConnect')}
          </Button>
        </div>
        </div>
      </details>

      <PolicyEditor
        locale={locale}
        dmPolicy={dmPolicy}
        onDmPolicyChange={setDmPolicy}
        allowedText={allowedText}
        onAllowedTextChange={setAllowedText}
        onSave={() => void savePolicy()}
        saving={busy === 'policy'}
      />
    </>
  )
}

interface WechatGlobalGet {
  dmPolicy?: string
  allowedUserIds?: unknown
  hasToken?: boolean
}

interface WechatLoginStart {
  qr?: QrMatrixLike | null
  expiresAt?: number
  expiresInMs?: number
}

interface WechatStatusValue {
  qr?: { status?: string; qr?: QrMatrixLike | null } | null
  bots?: Array<{ id?: string; state?: string; connected?: boolean; hasToken?: boolean }>
}

interface WechatPairingResult {
  status?: string
  botId?: string
  draftId?: string
  adopted?: boolean
}

function normalizeWechatPhase(raw: unknown): string {
  const s = lower(raw)
  if (s === 'scaned' || s === 'scaned_but_redirect') return 'scaned'
  if (s === 'confirmed' || s === 'connected') return 'confirmed'
  if (s === 'expired') return 'expired'
  if (s === 'error' || s === 'verify_code_blocked') return 'error'
  return 'wait'
}

function WechatConfig({
  botId,
  account,
  accountId,
  locale,
  onChanged,
  onPairedComplete,
  changeSeq,
  registerStop,
}: ConfigProps): JSX.Element {
  const { message } = App.useApp()
  const flow = useChannelFlow()
  useStopRegistration(flow.stopAll, registerStop)
  const [dmPolicy, setDmPolicy] = useState<'allowlist' | 'open'>(
    account?.dmPolicy === 'open' ? 'open' : 'allowlist',
  )
  const [allowedText, setAllowedText] = useState(allowlistToText(account?.allowedUserIds))
  const [hasToken, setHasToken] = useState(Boolean(account?.hasToken || account?.connected))
  const [pair, setPair] = useState<{
    active: boolean
    qr: QrMatrixLike | null
    phase: string
    expiresAt: number
    error: string
  }>({ active: false, qr: null, phase: 'wait', expiresAt: 0, error: '' })
  const [now, setNow] = useState(Date.now())
  const [busy, setBusy] = useState('')

  useEffect(() => {
    let alive = true
    void runService<WechatGlobalGet>('wechat', 'globalGet', { botId: accountId }).then((res) => {
      if (!alive || !res.ok || !res.value) return
      if (res.value.dmPolicy === 'open' || res.value.dmPolicy === 'allowlist') {
        setDmPolicy(res.value.dmPolicy)
      }
      if (res.value.allowedUserIds !== undefined) {
        setAllowedText(allowlistToText(res.value.allowedUserIds))
      }
      if (typeof res.value.hasToken === 'boolean') setHasToken(res.value.hasToken)
    })
    return () => {
      alive = false
    }
  }, [accountId])

  useEffect(() => {
    if (typeof account?.hasToken === 'boolean') setHasToken(account.hasToken)
  }, [account?.hasToken])

  const pollPairing = async (flowId: number): Promise<void> => {
    if (flow.pollBusyRef.current) return
    flow.pollBusyRef.current = true
    try {
      const [statusRes, pairingRes] = await Promise.all([
        runService<WechatStatusValue>('wechat', 'status', {}),
        runService<WechatPairingResult>('wechat', 'pairingResult', {}),
      ])
      if (!flow.aliveRef.current || flow.flowRef.current !== flowId) return
      const statusValue = statusRes.ok ? statusRes.value : null
      const pairValue = pairingRes.ok ? pairingRes.value : null
      const row = statusValue?.bots?.find((item) => item.id === accountId)
      const qrSnap = statusValue?.qr && typeof statusValue.qr === 'object' ? statusValue.qr : null
      const qr = qrSnap?.qr && isQrMatrix(qrSnap.qr) ? qrSnap.qr : null
      const confirmed =
        lower(pairValue?.status) === 'confirmed' || (row?.connected === true && !qrSnap) ||
        lower(qrSnap?.status) === 'confirmed' ||
        (!qrSnap && row?.hasToken === true)
      const phase = confirmed
        ? 'confirmed'
        : qrSnap?.status
          ? normalizeWechatPhase(qrSnap.status)
          : row?.state
            ? normalizeWechatPhase(row.state)
            : null

      setPair((prev) => ({
        ...prev,
        qr: qr || prev.qr,
        phase: phase || prev.phase,
      }))

      if (confirmed) {
        const adoptedId = typeof pairValue?.botId === 'string' ? pairValue.botId : ''
        if (pairValue?.adopted === true && adoptedId && adoptedId !== accountId) {
          try {
            const raw = await window.api.channels.bind({ botId, channel: 'wechat', accountId: adoptedId })
            if (!flow.aliveRef.current) return
            if (!isOkEnvelope(raw)) {
              message.error(messageOf(raw) || t(locale, 'bot.channels.bindFailed'))
              flow.stopAll()
              return
            }
            flow.stopAll()
            setPair((prev) => ({ ...prev, active: false, phase: 'confirmed', qr: null }))
            setHasToken(true)
            if (onPairedComplete) onPairedComplete()
            else onChanged()
            return
          } catch (error) {
            if (!flow.aliveRef.current) return
            message.error(error instanceof Error ? error.message : t(locale, 'bot.channels.bindFailed'))
            flow.stopAll()
            return
          }
        }
        flow.stopAll()
        setPair((prev) => ({ ...prev, active: false, phase: 'confirmed', qr: null, expiresAt: 0 }))
        setHasToken(true)
        if (onPairedComplete) onPairedComplete()
        else onChanged()
        return
      }

      if (phase === 'expired' || phase === 'error') {
        flow.stopAll()
        setPair((prev) => ({ ...prev, active: false, phase: phase || 'error' }))
        if (row?.state) onChanged()
      }
    } finally {
      flow.pollBusyRef.current = false
    }
  }

  useEffect(() => {
    if (changeSeq && changeSeq > 0 && pair.active) {
      void pollPairing(flow.flowRef.current)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [changeSeq])

  const startLogin = async (): Promise<void> => {
    const flowId = flow.begin()
    setNow(Date.now())
    setPair({ active: true, qr: null, phase: 'wait', expiresAt: 0, error: '' })
    setBusy('login')
    try {
      const res = await runService<WechatLoginStart>('wechat', 'loginStart', { botId: accountId })
      if (!flow.aliveRef.current || flow.flowRef.current !== flowId) return
      if (!res.ok) {
        setPair((prev) => ({ ...prev, active: false, phase: 'error', error: res.message }))
        message.error(res.message || t(locale, 'bot.channels.actionFailed'))
        return
      }
      setPair({
        active: true,
        qr: res.value?.qr && isQrMatrix(res.value.qr) ? res.value.qr : null,
        phase: 'wait',
        expiresAt:
          Number(res.value?.expiresAt) ||
          (Number(res.value?.expiresInMs) ? Date.now() + Number(res.value?.expiresInMs) : 0),
        error: '',
      })
      flow.every(() => void pollPairing(flowId), 800)
      flow.every(() => setNow(Date.now()), 1000)
    } finally {
      setBusy('')
    }
  }

  const cancelPairing = async (): Promise<void> => {
    flow.stopAll()
    setPair((prev) => ({ ...prev, active: false, qr: null }))
    const res = await runService('wechat', 'pairCancel', { botId: accountId, keepDraft: true })
    if (!flow.aliveRef.current) return
    if (!res.ok) message.error(res.message || t(locale, 'bot.channels.actionFailed'))
    else onChanged()
  }

  const openLoginUrl = async (): Promise<void> => {
    const res = await runService('wechat', 'openLoginUrl', { botId: accountId })
    if (!flow.aliveRef.current) return
    if (!res.ok) message.error(res.message || t(locale, 'bot.channels.actionFailed'))
  }

  const logout = async (): Promise<void> => {
    flow.stopAll()
    setBusy('logout')
    try {
      const res = await runService('wechat', 'logout', { botId: accountId })
      if (!flow.aliveRef.current) return
      if (!res.ok) {
        message.error(res.message || t(locale, 'bot.channels.actionFailed'))
        return
      }
      setHasToken(false)
      setAllowedText('')
      setPair({ active: false, qr: null, phase: 'wait', expiresAt: 0, error: '' })
      message.success(t(locale, 'bot.channels.saved'))
      onChanged()
    } finally {
      setBusy('')
    }
  }

  const savePolicy = async (): Promise<void> => {
    setBusy('policy')
    try {
      const res = await runService('wechat', 'globalSet', {
        botId: accountId,
        dmPolicy,
        allowedUserIds: allowedText,
      })
      if (!flow.aliveRef.current) return
      if (!res.ok) {
        message.error(res.message || t(locale, 'bot.channels.saveFailed'))
        return
      }
      message.success(t(locale, 'bot.channels.saved'))
      onChanged()
    } finally {
      setBusy('')
    }
  }

  const remaining = pair.expiresAt ? Math.max(0, Math.ceil((pair.expiresAt - now) / 1000)) : null

  return (
    <>
      <div className="ft-bot-channel-section">
        <div className="ft-bot-channel-actions">
          <Button size="small" loading={busy === 'login' || pair.active} onClick={() => void startLogin()}>
            {t(locale, 'bot.channels.scanToSignIn')}
          </Button>
          {pair.active ? (
            <>
              <Button size="small" onClick={() => void openLoginUrl()}>
                {t(locale, 'bot.channels.openLoginLink')}
              </Button>
              <Button size="small" onClick={() => void cancelPairing()}>
                {t(locale, 'common.cancel')}
              </Button>
            </>
          ) : null}
          {hasToken ? (
            <Button size="small" loading={busy === 'logout'} onClick={() => void logout()}>
              {t(locale, 'bot.channels.signOut')}
            </Button>
          ) : null}
        </div>
        {pair.active || pair.qr || pair.phase === 'confirmed' || pair.phase === 'expired' || pair.phase === 'error' ? (
          <div className="ft-bot-channel-section">
            <QrMatrix qr={pair.qr} label={t(locale, 'bot.channels.qrHint')} />
            {pair.qr ? <Text className="ft-bot-channel-meta">{t(locale, 'bot.channels.qrHint')}</Text> : null}
            <Text className="ft-bot-channel-meta">
              {t(locale, PHASE_KEYS[pair.phase] || PHASE_KEYS.wait)}
            </Text>
            {remaining !== null && pair.active ? (
              <Text className="ft-bot-channel-meta">
                {t(locale, 'bot.channels.qrExpiresIn', { seconds: remaining })}
              </Text>
            ) : null}
            {pair.phase === 'expired' ? (
              <Text className="ft-bot-channel-meta">{t(locale, 'bot.channels.qrExpired')}</Text>
            ) : null}
            {pair.error ? <Alert type="error" showIcon message={pair.error} /> : null}
          </div>
        ) : null}
      </div>

      <PolicyEditor
        locale={locale}
        dmPolicy={dmPolicy}
        onDmPolicyChange={setDmPolicy}
        allowedText={allowedText}
        onAllowedTextChange={setAllowedText}
        onSave={() => void savePolicy()}
        saving={busy === 'policy'}
      />
    </>
  )
}

function TelegramConfig({
  account,
  accountId,
  locale,
  onChanged,
  onPairedComplete,
  registerStop,
}: ConfigProps): JSX.Element {
  const { message } = App.useApp()
  const flow = useChannelFlow()
  useStopRegistration(flow.stopAll, registerStop)
  const [token, setToken] = useState('')
  const [dmPolicy, setDmPolicy] = useState<'allowlist' | 'open'>(
    account?.dmPolicy === 'open' ? 'open' : 'allowlist',
  )
  const [allowedText, setAllowedText] = useState(allowlistToText(account?.allowedUserIds))
  const [verifiedUsername, setVerifiedUsername] = useState(String(account?.username || ''))
  const [busy, setBusy] = useState('')

  useEffect(() => {
    if (account?.dmPolicy === 'open' || account?.dmPolicy === 'allowlist') setDmPolicy(account.dmPolicy)
    if (Array.isArray(account?.allowedUserIds)) setAllowedText(allowlistToText(account.allowedUserIds))
  }, [account?.dmPolicy, account?.allowedUserIds])
  useEffect(() => {
    if (account?.username) setVerifiedUsername(String(account.username))
  }, [account?.username])

  const openBotFather = async (): Promise<void> => {
    const res = await runService('telegram', 'openBotFather', {})
    if (!flow.aliveRef.current) return
    if (!res.ok) message.error(res.message || t(locale, 'bot.channels.actionFailed'))
  }

  const verifyToken = async (): Promise<void> => {
    setBusy('verify')
    try {
      const res = await runService<{ username?: string; botUserId?: string; name?: string }>(
        'telegram',
        'botsVerify',
        { botId: accountId, ...(token.trim() ? { token: token.trim() } : {}) },
      )
      if (!flow.aliveRef.current) return
      if (!res.ok) {
        message.error(res.message || t(locale, 'bot.channels.actionFailed'))
        return
      }
      const username = String(res.value?.username || '')
      setVerifiedUsername(username)
      message.success(
        username
          ? t(locale, 'bot.channels.verifiedAs', { username: `@${username.replace(/^@/, '')}` })
          : t(locale, 'bot.channels.testSuccess'),
      )
    } finally {
      setBusy('')
    }
  }

  const saveCredentials = async (): Promise<void> => {
    setBusy('save')
    try {
      const res = await runService('telegram', 'botsUpdate', {
        botId: accountId,
        patch: {
          ...(token.trim() ? { token: token.trim() } : {}),
          enabled: true,
        },
      })
      if (!flow.aliveRef.current) return
      if (!res.ok) {
        message.error(res.message || t(locale, 'bot.channels.saveFailed'))
        return
      }
      setToken('')
      message.success(t(locale, 'bot.channels.saved'))
      if (onPairedComplete) onPairedComplete()
      else onChanged()
    } finally {
      setBusy('')
    }
  }

  const savePolicy = async (): Promise<void> => {
    setBusy('policy')
    try {
      const res = await runService('telegram', 'botsUpdate', {
        botId: accountId,
        patch: { dmPolicy, allowedUserIds: allowedText },
      })
      if (!flow.aliveRef.current) return
      if (!res.ok) {
        message.error(res.message || t(locale, 'bot.channels.saveFailed'))
        return
      }
      message.success(t(locale, 'bot.channels.saved'))
      onChanged()
    } finally {
      setBusy('')
    }
  }

  return (
    <>
      <div className="ft-bot-channel-section">
        <div className="ft-bot-channel-actions">
          <Button size="small" onClick={() => void openBotFather()}>
            {t(locale, 'bot.channels.openBotFather')}
          </Button>
        </div>
        <label className="ft-bot-channel-field">
          <span className="ft-bot-field-label">{t(locale, 'bot.channels.botToken')}</span>
          <Input.Password
            value={token}
            placeholder={account?.tokenHint || t(locale, 'bot.channels.botTokenPlaceholder')}
            onChange={(e) => setToken(e.target.value)}
            autoComplete="new-password"
          />
        </label>
        <div className="ft-bot-channel-actions">
          <Button size="small" loading={busy === 'save'} onClick={() => void saveCredentials()}>
            {t(locale, 'bot.channels.saveAndConnect')}
          </Button>
          <Button size="small" loading={busy === 'verify'} onClick={() => void verifyToken()}>
            {t(locale, 'bot.channels.verifyToken')}
          </Button>
        </div>
        {verifiedUsername ? (
          <Text className="ft-bot-channel-meta">
            @{verifiedUsername.replace(/^@/, '')}
          </Text>
        ) : null}
      </div>

      <PolicyEditor
        locale={locale}
        dmPolicy={dmPolicy}
        onDmPolicyChange={setDmPolicy}
        allowedText={allowedText}
        onAllowedTextChange={setAllowedText}
        onSave={() => void savePolicy()}
        saving={busy === 'policy'}
      />
    </>
  )
}

interface SignalRuntimeLike extends ChannelRuntimeLike {
  supported?: boolean
  ready?: boolean
  progress?: { phase?: string; label?: string; percent?: number } | null
  downloadBytes?: number
}

interface SignalStatusValue {
  qr?: QrMatrixLike | null
  pairing?: (ChannelPairingLike & { botId?: string }) | null
  runtime?: SignalRuntimeLike | null
  bots?: Array<{ id?: string; hasAccount?: boolean; connected?: boolean }>
}

interface SignalPairingResult {
  status?: string
  botId?: string
  draftId?: string
  adopted?: boolean
  qr?: QrMatrixLike | null
}

function extractSignalQr(status: SignalStatusValue | null | undefined): QrMatrixLike | null {
  if (!status) return null
  if (status.qr && isQrMatrix(status.qr)) return status.qr
  if (status.pairing?.qr && isQrMatrix(status.pairing.qr)) return status.pairing.qr
  return null
}

function SignalConfig({
  botId,
  account,
  accountId,
  detail,
  locale,
  onChanged,
  onPairedComplete,
  changeSeq,
  registerStop,
}: ConfigProps): JSX.Element {
  const { message } = App.useApp()
  const flow = useChannelFlow()
  useStopRegistration(flow.stopAll, registerStop)
  const [runtime, setRuntime] = useState<SignalRuntimeLike | null>(
    (detail?.runtime as SignalRuntimeLike | undefined) || null,
  )
  const [dmPolicy, setDmPolicy] = useState<'allowlist' | 'open'>(
    account?.dmPolicy === 'open' ? 'open' : 'allowlist',
  )
  const [allowedText, setAllowedText] = useState(allowlistToText(account?.allowedUserIds))
  const [installing, setInstalling] = useState(false)
  const [sawProgress, setSawProgress] = useState(false)
  const sawProgressRef = useRef(false)
  const [pair, setPair] = useState<{
    active: boolean
    qr: QrMatrixLike | null
    phase: string
    error: string
  }>({ active: false, qr: null, phase: 'wait', error: '' })
  const sawPairingRef = useRef(false)
  const runtimePollRef = useRef(false)
  const [busy, setBusy] = useState('')

  const pollRuntime = async (flowId: number): Promise<void> => {
    if (flow.pollBusyRef.current) return
    flow.pollBusyRef.current = true
    try {
      const res = await runService<SignalStatusValue>('signal', 'status', {})
      if (!flow.aliveRef.current || flow.flowRef.current !== flowId) return
      if (!res.ok || !res.value) return
      const rt = res.value.runtime || null
      setRuntime(rt)
      if (rt?.progress) {
        sawProgressRef.current = true
        setSawProgress(true)
      }
      if (rt?.ready) {
        runtimePollRef.current = false
        flow.stopAll()
        setInstalling(false)
        onChanged()
        return
      }
      if (sawProgressRef.current && !rt?.progress) {
        runtimePollRef.current = false
        flow.stopAll()
        setInstalling(false)
        onChanged()
      }
    } finally {
      flow.pollBusyRef.current = false
    }
  }

  const startRuntimePoll = (flowId: number): void => {
    if (runtimePollRef.current) return
    runtimePollRef.current = true
    flow.every(() => void pollRuntime(flowId), 800)
  }

  useEffect(() => {
    let alive = true
    void runService<SignalStatusValue>('signal', 'status', {}).then((res) => {
      if (!alive || !res.ok || !res.value) return
      if (res.value.runtime) {
        setRuntime(res.value.runtime)
        if (res.value.runtime.progress && !res.value.runtime.ready) {
          sawProgressRef.current = true
          setSawProgress(true)
          setInstalling(true)
          startRuntimePoll(flow.flowRef.current)
        }
      }
    })
    return () => {
      alive = false
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [accountId])

  useEffect(() => {
    let alive = true
    void runService<{ text?: string; dmPolicy?: string }>('signal', 'allowlistText', {
      botId: accountId,
    }).then((res) => {
      if (!alive || !res.ok || !res.value) return
      if (res.value.dmPolicy === 'open' || res.value.dmPolicy === 'allowlist') {
        setDmPolicy(res.value.dmPolicy)
      }
      if (res.value.text !== undefined) setAllowedText(allowlistToText(res.value.text))
    })
    return () => {
      alive = false
    }
  }, [accountId])

  const installRuntime = async (): Promise<void> => {
    const flowId = flow.begin()
    runtimePollRef.current = false
    sawProgressRef.current = false
    setSawProgress(false)
    setInstalling(true)
    setBusy('runtime')
    try {
      const res = await runService<SignalStatusValue>('signal', 'runtimeInstall', {})
      if (!flow.aliveRef.current || flow.flowRef.current !== flowId) return
      if (!res.ok) {
        setInstalling(false)
        message.error(res.message || t(locale, 'bot.channels.actionFailed'))
        return
      }
      if (res.value?.runtime) {
        setRuntime(res.value.runtime)
        if (res.value.runtime.progress) {
          sawProgressRef.current = true
          setSawProgress(true)
        }
      }
      startRuntimePoll(flowId)
    } finally {
      setBusy('')
    }
  }

  const pollPairing = async (flowId: number): Promise<void> => {
    if (flow.pollBusyRef.current) return
    flow.pollBusyRef.current = true
    try {
      const [statusRes, pairRes] = await Promise.all([
        runService<SignalStatusValue>('signal', 'status', {}),
        runService<SignalPairingResult>('signal', 'pairingResult', {}),
      ])
      if (!flow.aliveRef.current || flow.flowRef.current !== flowId) return
      const statusValue = statusRes.ok ? statusRes.value : null
      const pairValue = pairRes.ok ? pairRes.value : null
      if (statusValue?.runtime) setRuntime(statusValue.runtime)
      const qr = extractSignalQr(statusValue)
      const hasPairing = Boolean(statusValue?.pairing) || Boolean(qr)
      if (hasPairing) sawPairingRef.current = true
      if (qr) setPair((prev) => ({ ...prev, qr }))

      if (lower(pairValue?.status) === 'confirmed') {
        const adoptedId = typeof pairValue?.botId === 'string' ? pairValue.botId : ''
        if (pairValue?.adopted === true && adoptedId && adoptedId !== accountId) {
          try {
            const raw = await window.api.channels.bind({ botId, channel: 'signal', accountId: adoptedId })
            if (!flow.aliveRef.current) return
            if (!isOkEnvelope(raw)) {
              message.error(messageOf(raw) || t(locale, 'bot.channels.bindFailed'))
              flow.stopAll()
              return
            }
            flow.stopAll()
            setPair((prev) => ({ ...prev, active: false, qr: null, phase: 'confirmed' }))
            message.success(t(locale, 'bot.channels.adopted'))
            if (onPairedComplete) onPairedComplete()
            else onChanged()
            return
          } catch (error) {
            if (!flow.aliveRef.current) return
            message.error(error instanceof Error ? error.message : t(locale, 'bot.channels.bindFailed'))
            flow.stopAll()
            return
          }
        }
        flow.stopAll()
        setPair((prev) => ({ ...prev, active: false, qr: null, phase: 'confirmed' }))
        if (onPairedComplete) onPairedComplete()
        else onChanged()
        return
      }

      if (sawPairingRef.current && !hasPairing) {
        const row = statusValue?.bots?.find((item) => item.id === accountId)
        if (row?.hasAccount || row?.connected) {
          flow.stopAll()
          setPair((prev) => ({ ...prev, active: false, qr: null, phase: 'confirmed' }))
          if (onPairedComplete) onPairedComplete()
          else onChanged()
        }
      }
    } finally {
      flow.pollBusyRef.current = false
    }
  }

  useEffect(() => {
    if (changeSeq && changeSeq > 0 && pair.active) {
      void pollPairing(flow.flowRef.current)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [changeSeq])

  const startPairing = async (): Promise<void> => {
    const flowId = flow.begin()
    sawPairingRef.current = false
    setPair({ active: true, qr: null, phase: 'wait', error: '' })
    setBusy('pair')
    try {
      const res = await runService<SignalStatusValue>('signal', 'pairStart', { botId: accountId })
      if (!flow.aliveRef.current || flow.flowRef.current !== flowId) return
      if (!res.ok) {
        setPair((prev) => ({ ...prev, active: false, phase: 'error', error: res.message }))
        message.error(res.message || t(locale, 'bot.channels.actionFailed'))
        return
      }
      const qr = extractSignalQr(res.value)
      if (qr || res.value?.pairing) sawPairingRef.current = true
      if (res.value?.runtime) setRuntime(res.value.runtime)
      setPair({ active: true, qr, phase: 'wait', error: '' })
      flow.every(() => void pollPairing(flowId), 800)
    } finally {
      setBusy('')
    }
  }

  const cancelPairing = async (): Promise<void> => {
    flow.stopAll()
    sawPairingRef.current = false
    setPair((prev) => ({ ...prev, active: false, qr: null }))
    const res = await runService('signal', 'pairCancel', { botId: accountId, keepDraft: true })
    if (!flow.aliveRef.current) return
    if (!res.ok) message.error(res.message || t(locale, 'bot.channels.actionFailed'))
    else onChanged()
  }

  const savePolicy = async (): Promise<void> => {
    setBusy('policy')
    try {
      const res = await runService('signal', 'globalSet', {
        botId: accountId,
        dmPolicy,
        allowedUserIds: allowedText,
      })
      if (!flow.aliveRef.current) return
      if (!res.ok) {
        message.error(res.message || t(locale, 'bot.channels.saveFailed'))
        return
      }
      message.success(t(locale, 'bot.channels.saved'))
      onChanged()
    } finally {
      setBusy('')
    }
  }

  const progress = runtime?.progress || null
  const downloadMB = Math.round((Number(runtime?.downloadBytes) || 0) / (1024 * 1024))

  return (
    <>
      {runtime && runtime.supported === false ? (
        <Alert type="warning" showIcon message={t(locale, 'bot.channels.unsupportedRuntime')} />
      ) : null}

      {runtime && runtime.supported !== false && !runtime.ready ? (
        <div className="ft-bot-channel-section">
          <Alert
            type="info"
            showIcon
            message={t(locale, 'bot.channels.runtimeMissing', { size: downloadMB })}
          />
          <div className="ft-bot-channel-actions">
            <Button
              size="small"
              loading={installing || busy === 'runtime'}
              onClick={() => void installRuntime()}
            >
              {t(locale, 'bot.channels.installRuntime')}
            </Button>
          </div>
          {progress ? (
            <Text className="ft-bot-channel-meta">
              {t(locale, 'bot.channels.runtimeProgress', {
                percent: Math.max(0, Math.min(100, Math.round(Number(progress.percent) || 0))),
              })}
            </Text>
          ) : sawProgress ? (
            <Text className="ft-bot-channel-meta">{t(locale, 'bot.channels.runtimeProgress', { percent: 100 })}</Text>
          ) : null}
        </div>
      ) : null}

      {runtime?.ready ? (
        <div className="ft-bot-channel-section">
          <Text className="ft-bot-channel-meta">{t(locale, 'bot.channels.runtimeReady')}</Text>
          <div className="ft-bot-channel-actions">
            <Button
              size="small"
              loading={busy === 'pair' || pair.active}
              onClick={() => void startPairing()}
            >
              {t(locale, 'bot.channels.scanToLink')}
            </Button>
            {pair.active ? (
              <Button size="small" onClick={() => void cancelPairing()}>
                {t(locale, 'common.cancel')}
              </Button>
            ) : null}
          </div>
          {pair.active || pair.qr || pair.phase === 'confirmed' || pair.phase === 'error' ? (
            <div className="ft-bot-channel-section">
              <QrMatrix qr={pair.qr} label={t(locale, 'bot.channels.qrHint')} />
              {pair.qr ? <Text className="ft-bot-channel-meta">{t(locale, 'bot.channels.qrHint')}</Text> : null}
              <Text className="ft-bot-channel-meta">
                {t(locale, PHASE_KEYS[pair.phase] || PHASE_KEYS.wait)}
              </Text>
              {pair.phase === 'expired' ? (
                <Text className="ft-bot-channel-meta">{t(locale, 'bot.channels.qrExpired')}</Text>
              ) : null}
              {pair.error ? <Alert type="error" showIcon message={pair.error} /> : null}
            </div>
          ) : null}
        </div>
      ) : null}

      <PolicyEditor
        locale={locale}
        dmPolicy={dmPolicy}
        onDmPolicyChange={setDmPolicy}
        allowedText={allowedText}
        onAllowedTextChange={setAllowedText}
        onSave={() => void savePolicy()}
        saving={busy === 'policy'}
      />
    </>
  )
}

function BoundChannelConfig(props: ConfigProps & { channel: string }): JSX.Element {
  if (props.channel === 'feishu') return <FeishuConfig {...props} />
  if (props.channel === 'qq') return <QqConfig {...props} />
  if (props.channel === 'wechat') return <WechatConfig {...props} />
  if (props.channel === 'telegram') return <TelegramConfig {...props} />
  if (props.channel === 'signal') return <SignalConfig {...props} />
  return <div className="ft-empty-line">{t(props.locale, 'bot.channels.empty')}</div>
}

export function BotChannelsPanel({
  botId,
  locale,
}: {
  botId: string
  locale: string
}): JSX.Element {
  const { message } = App.useApp()
  const [catalog, setCatalog] = useState<ChannelCatalogRow[]>([])
  const [status, setStatus] = useState<ChannelBotStatus | null>(null)
  const [detail, setDetail] = useState<ChannelDetailLike | null>(null)
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState('')
  const [configExpanded, setConfigExpanded] = useState(false)
  const [changeSeq, setChangeSeq] = useState(0)
  const prevConfiguredRef = useRef<{ key: string; configured: boolean } | null>(null)
  const pairedNotifiedRef = useRef(false)
  const aliveRef = useRef(true)
  const seqRef = useRef(0)
  const stopPollingRef = useRef<() => void>(() => {})
  const registerStop = useCallback((fn: () => void) => {
    stopPollingRef.current = fn
  }, [])

  const load = useCallback(
    async (silent = false): Promise<void> => {
      const seq = ++seqRef.current
      if (!silent) setLoading(true)
      try {
        const [catalogRaw, statusRaw] = await Promise.all([
          window.api.channels.catalog(),
          window.api.channels.statusForBot(botId),
        ])
        if (!aliveRef.current || seq !== seqRef.current) return
        const nextCatalog = valueOf<ChannelCatalogRow[]>(catalogRaw) || []
        const nextStatus = valueOf<ChannelBotStatus>(statusRaw)
        let nextDetail: ChannelDetailLike | null = null
        if (nextStatus?.bound && nextStatus.channel) {
          const detailRaw = await service(nextStatus.channel, 'status', {})
          if (!aliveRef.current || seq !== seqRef.current) return
          nextDetail = valueOf<ChannelDetailLike>(detailRaw)
        }
        setCatalog(Array.isArray(nextCatalog) ? nextCatalog : [])
        setStatus(nextStatus)
        setDetail(nextDetail)
      } catch {
        if (!aliveRef.current || seq !== seqRef.current) return
        setCatalog((prev) => prev)
      } finally {
        if (aliveRef.current && seq === seqRef.current) setLoading(false)
      }
    },
    [botId],
  )

  useEffect(() => {
    aliveRef.current = true
    setStatus(null)
    setDetail(null)
    setLoading(true)
    void load()
    const unsub = window.api.channels.onChanged?.(() => {
      void load(true)
      setChangeSeq((n) => n + 1)
    })
    return () => {
      aliveRef.current = false
      seqRef.current++
      stopPollingRef.current?.()
      if (typeof unsub === 'function') unsub()
    }
  }, [botId, load])

  const bindChannel = async (channel: string): Promise<void> => {
    stopPollingRef.current?.()
    setBusy(`bind:${channel}`)
    try {
      const raw = await window.api.channels.bind({ botId, channel })
      if (!aliveRef.current) return
      if (!isOkEnvelope(raw)) {
        message.error(messageOf(raw) || t(locale, 'bot.channels.bindFailed'))
        return
      }
      await load(true)
    } finally {
      if (aliveRef.current) setBusy('')
    }
  }

  const renderUnbound = (): JSX.Element => {
    if (catalog.length === 0) {
      return <div className="ft-empty-line">{t(locale, 'bot.channels.empty')}</div>
    }
    return (
      <ul className="ft-bot-channel-list">
        {catalog.map((row) => (
          <li key={row.channel} className="ft-bot-channel-card">
            <div className="ft-bot-channel-header">
              <div className="ft-bot-channel-title">
                <ChannelIcon channel={row.channel} />
                <span className="ft-bot-channel-name">
                  {channelLabelFor(locale, row.channel, row.label)}
                </span>
              </div>
              <Button
                size="small"
                loading={busy === `bind:${row.channel}`}
                disabled={Boolean(busy)}
                onClick={() => void bindChannel(row.channel)}
              >
                {t(locale, 'bot.channels.bind')}
              </Button>
            </div>
            <Text className="ft-bot-channel-meta">
              {t(locale, SETUP_KEYS[row.channel] || 'bot.channels.configureHint')}
            </Text>
          </li>
        ))}
      </ul>
    )
  }

  const activeStatus = status && status.botId === botId ? status : null
  const bound = activeStatus?.bound === true && Boolean(activeStatus.channel)
  const boundChannel = bound ? activeStatus?.channel || '' : ''
  const accountId = bound ? activeStatus?.accountId || '' : ''
  const detailRows = Array.isArray(detail?.accounts)
    ? detail?.accounts
    : Array.isArray(detail?.bots)
      ? detail?.bots
      : []
  const detailAccount = detailRows.find((row) => row && row.id === accountId)
  const statusAccount =
    activeStatus?.accounts?.find((row) => row.id === accountId) || activeStatus?.accounts?.[0]
  const account = mergeAccount(statusAccount, detailAccount)
  const uiStatus = bound
    ? classifyChannelStatus(activeStatus, account, detail)
    : 'setup_required'
  const configured = accountConfigured(account)
  const catalogRow = catalog.find((row) => row.channel === boundChannel)
  const boundLabel = channelLabelFor(
    locale,
    boundChannel,
    activeStatus?.label || catalogRow?.label,
  )
  const identity = account?.username
    ? `@${String(account.username).replace(/^@/, '')}`
    : account?.appIdHint ||
      account?.maskedAccount ||
      account?.phone ||
      accountId
  const denied = account?.denied || account?.deniedPreview
  const deniedLabel =
    account?.deniedPreview ||
    (account?.denied && typeof (account.denied as { id?: unknown }).id === 'string'
      ? String((account.denied as { id?: string }).id)
      : '')
  const configKey = `${botId}:${boundChannel}:${accountId}`

  useEffect(() => {
    if (!bound) {
      prevConfiguredRef.current = null
      pairedNotifiedRef.current = false
      setConfigExpanded(false)
      return
    }
    const prev = prevConfiguredRef.current
    if (!prev || prev.key !== configKey) {
      prevConfiguredRef.current = { key: configKey, configured }
      pairedNotifiedRef.current = configured
      setConfigExpanded(false)
      return
    }
    prevConfiguredRef.current = { key: configKey, configured }
    if (!prev.configured && configured) {
      // Bound + configured: collapse the setup panel and notify once.
      setConfigExpanded(false)
      if (!pairedNotifiedRef.current) {
        pairedNotifiedRef.current = true
        message.success(t(locale, 'bot.channels.paired'))
      }
    } else if (prev.configured && !configured) {
      pairedNotifiedRef.current = false
    }
  }, [bound, configKey, configured, locale, message])

  const toggleEnabled = async (enabled: boolean): Promise<void> => {
    if (!boundChannel) return
    setBusy('toggle')
    try {
      const res = await runService(boundChannel, 'botsSetEnabled', {
        id: accountId,
        botId: accountId,
        enabled,
      })
      if (!aliveRef.current) return
      if (!res.ok) {
        message.error(res.message || t(locale, 'bot.channels.actionFailed'))
        return
      }
      message.success(t(locale, 'bot.channels.saved'))
      await load(true)
    } finally {
      if (aliveRef.current) setBusy('')
    }
  }

  const reconnect = async (): Promise<void> => {
    if (!boundChannel) return
    setBusy('reconnect')
    try {
      const res = await runService(boundChannel, 'botsReconnect', {
        id: accountId,
        botId: accountId,
      })
      if (!aliveRef.current) return
      if (!res.ok) {
        message.error(res.message || t(locale, 'bot.channels.actionFailed'))
        return
      }
      await load(true)
    } finally {
      if (aliveRef.current) setBusy('')
    }
  }

  const allowSender = async (): Promise<void> => {
    if (!boundChannel) return
    setBusy('allow')
    try {
      const res = await runService(boundChannel, 'botsAllowPeer', {
        id: accountId,
        botId: accountId,
      })
      if (!aliveRef.current) return
      if (!res.ok) {
        message.error(res.message || t(locale, 'bot.channels.actionFailed'))
        return
      }
      message.success(t(locale, 'bot.channels.saved'))
      await load(true)
    } finally {
      if (aliveRef.current) setBusy('')
    }
  }

  const unbind = async (): Promise<void> => {
    // Stop local polling timers FIRST so no stale poll races the teardown.
    stopPollingRef.current?.()
    setBusy('unbind')
    try {
      const raw = await window.api.channels.unbind(botId)
      if (!aliveRef.current) return
      if (!isOkEnvelope(raw)) {
        message.error(messageOf(raw) || t(locale, 'bot.channels.actionFailed'))
        return
      }
      setDetail(null)
      setStatus(null)
      message.success(t(locale, 'bot.channels.unbound'))
      await load(true)
    } finally {
      if (aliveRef.current) setBusy('')
    }
  }

  const renderBound = (): JSX.Element => (
    <>
      <div className="ft-bot-channel-card">
        <div className="ft-bot-channel-header">
          <div className="ft-bot-channel-title">
            <ChannelIcon channel={boundChannel} />
            <span className="ft-bot-channel-name">{boundLabel}</span>
            <Tag color={STATUS_COLOR[uiStatus]}>{t(locale, CHANNEL_STATUS_KEYS[uiStatus])}</Tag>
          </div>
          <div className="ft-bot-channel-actions">

            {configured ? (
              <>
                <Text className="ft-bot-channel-meta">{identity}</Text>
                <Switch
                  size="small"
                  checked={account?.enabled === true}
                  disabled={busy === 'toggle'}
                  aria-label={t(locale, 'bot.channels.enable')}
                  onChange={(checked) => void toggleEnabled(checked)}
                />
                <Button
                  size="small"
                  loading={busy === 'reconnect'}
                  onClick={() => void reconnect()}
                >
                  {t(locale, 'bot.channels.reconnect')}
                </Button>
                <Button size="small" onClick={() => void load(true)}>
                  {t(locale, 'bot.channels.refresh')}
                </Button>
                <Button size="small" onClick={() => setConfigExpanded((v) => !v)}>
                  {t(
                    locale,
                    configExpanded
                      ? 'bot.channels.collapseConfig'
                      : 'bot.channels.expandConfig',
                  )}
                </Button>
                <Button
                  size="small"
                  danger
                  loading={busy === 'unbind'}
                  onClick={() => void unbind()}
                >
                  {t(locale, 'bot.channels.unbind')}
                </Button>
              </>
            ) : (
              <Button size="small" loading={busy === 'unbind'} onClick={() => void unbind()}>
                {t(locale, 'common.cancel')}
              </Button>
            )}
          </div>
        </div>

        {account?.lastError ? <Alert type="error" showIcon message={account.lastError} /> : null}
        {denied ? (
          <Alert
            type="warning"
            showIcon
            message={t(locale, 'bot.channels.deniedTitle')}
            description={
              deniedLabel
                ? t(locale, 'bot.channels.deniedDesc', { id: deniedLabel })
                : t(locale, 'bot.channels.deniedTitle')
            }
            action={
              <Button size="small" loading={busy === 'allow'} onClick={() => void allowSender()}>
                {t(locale, 'bot.channels.allowSender')}
              </Button>
            }
          />
        ) : null}
        {!configured ? (
          <Alert type="info" showIcon message={t(locale, 'bot.channels.configureHint')} />
        ) : null}

        {!configured || configExpanded ? (
          <BoundChannelConfig
            key={`${botId}:${boundChannel}:${accountId}`}
            botId={botId}
            channel={boundChannel}
            accountId={accountId}
            account={account}
            detail={detail}
            locale={locale}
            onChanged={() => void load(true)}
            onPairedComplete={() => {
              setConfigExpanded(false)
              void load(true)
            }}
            changeSeq={changeSeq}
            registerStop={registerStop}
          />
        ) : null}
      </div>

      {configured ? (
        <div className="ft-bot-channel-section">
        <Text strong>{t(locale, 'bot.channels.otherChannels')}</Text>
        <ul className="ft-bot-channel-list">
          {catalog
            .filter((row) => row.channel !== boundChannel)
            .map((row) => (
              <li key={row.channel} className="ft-bot-channel-row">
                <ChannelIcon channel={row.channel} />
                <span className="ft-bot-channel-name">
                  {channelLabelFor(locale, row.channel, row.label)}
                </span>
                <Text className="ft-bot-channel-state">
                  {t(locale, 'bot.channels.unbindFirstHint')}
                </Text>
                <Button size="small" disabled>
                  {t(locale, 'bot.channels.bind')}
                </Button>
              </li>
            ))}
        </ul>
        </div>
      ) : null}
    </>
  )

  return (
    <div
      className="ft-botconfig-panel"
      role="tabpanel"
      id="ft-bot-panel-channels"
      aria-labelledby="ft-bot-tab-channels"
    >
      {loading ? <Spin size="small" /> : null}
      {!loading && bound ? renderBound() : null}
      {!loading && !bound ? renderUnbound() : null}
    </div>
  )
}

export default BotChannelsPanel
