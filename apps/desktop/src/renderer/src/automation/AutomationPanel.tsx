import { useState, useCallback, useEffect, useMemo, useRef } from 'react'
import {
  Button, Modal, Input, Switch, Tag, Empty, Space, Typography,
  Select, InputNumber, Radio, Checkbox, App, Popconfirm, Segmented, Splitter, Alert,
} from 'antd'
import { PlusOutlined, EditOutlined, DeleteOutlined, ArrowLeftOutlined } from '@ant-design/icons'
import { useSettings } from '../state/SettingsContext'
import { useSession } from '../state/SessionContext'
import { t } from '../i18n/i18n'
import type { Automation, AutomationRun, AutomationSchedule } from '../types/automation'
import type { Artifact, Message, ModelOverride, QueuedMessage, SessionPermissionMode } from '../types/session'
import ChatPanel from '../chat/ChatPanel'
import OutputPanel from '../output/OutputPanel'
import type { TodoSnapshot } from '../chat/TodoPanel'

const { Text } = Typography

const api = (): Window['api'] => (window as unknown as Window).api

async function loadAutomations(): Promise<Automation[]> {
  const res = await api().automationsList() as { ok: boolean; value?: Automation[] }
  if (res?.ok && Array.isArray(res.value)) return res.value
  return []
}

async function saveAutomation(
  data: Partial<Automation> & { id?: string },
): Promise<Automation | null> {
  const res = await api().automationsUpsert(data) as { ok: boolean; value?: Automation; message?: string }
  if (res?.ok && res.value) return res.value
  return null
}

async function removeAutomation(id: string): Promise<boolean> {
  const res = await api().automationsRemove({ id }) as { ok: boolean }
  return res?.ok === true
}

async function setEnabled(id: string, enabled: boolean): Promise<boolean> {
  const res = await api().automationsSetEnabled({ id, enabled }) as { ok: boolean }
  return res?.ok === true
}

interface FormData {
  name: string
  goal: string
  scheduleKind: 'interval' | 'daily' | 'once' | 'weekly'
  intervalMinutes: number
  dailyAt: string
  onceAt: string
  weekDays: number[]
  timeZone: string
  maxRuns: string
  notes: string
  permission: 'wsw-never' | 'wsw-ask'
}

const emptyForm: FormData = {
  name: '',
  goal: '',
  scheduleKind: 'interval',
  intervalMinutes: 5,
  dailyAt: '09:00',
  onceAt: '',
  weekDays: [1, 2, 3, 4, 5],
  timeZone: '',
  maxRuns: '',
  notes: '',
  permission: 'wsw-never',
}

const MIN_INTERVAL_MINUTES = 0.5

type PanelTab = 'list' | 'history'

export default function AutomationPanel(props: {
  onSend: (
    text: string,
    opts?: { modelOverride?: ModelOverride | null; permissionMode?: SessionPermissionMode },
  ) => void | boolean | Promise<void | boolean>
  onStop: () => void
  running: boolean
  todoSnapshot?: TodoSnapshot | null
  messageQueue?: QueuedMessage[]
  updateQueuedMessage?: (id: string, text: string) => boolean
  cancelQueuedMessage?: (id: string) => void
}): JSX.Element {
  const {
    onSend,
    onStop,
    running,
    todoSnapshot,
    messageQueue,
    updateQueuedMessage,
    cancelQueuedMessage,
  } = props
  const { message: msg, modal } = App.useApp()
  const { settings } = useSettings()
  const { locale } = settings
  const { store, dispatch } = useSession()
  const [items, setItems] = useState<Automation[]>([])
  const [tab, setTab] = useState<PanelTab>('list')
  const [modalOpen, setModalOpen] = useState(false)
  const [editingId, setEditingId] = useState<string | null>(null)
  const [form, setForm] = useState<FormData>(emptyForm)
  const [loading, setLoading] = useState(false)
  const [openingId, setOpeningId] = useState<string | null>(null)
  /** History detail open: session is store-active under history tab (not main chat view). */
  const [historySessionId, setHistorySessionId] = useState<string | null>(null)
  /** Right artifact pane under history detail — same UX as homepage OutputPanel. */
  const [historyOutputVisible, setHistoryOutputVisible] = useState(false)
  const [historyOutputExpanded, setHistoryOutputExpanded] = useState(false)
  const historyTitle = historySessionId
    ? (store.sessions.find((s) => s.id === historySessionId)?.title ?? '')
    : ''
  const prevActiveIdRef = useRef<string | null>(null)
  const activeSessionIdRef = useRef<string | null>(store.activeSessionId)
  const historySessionIdRef = useRef<string | null>(null)
  const openGenRef = useRef(0)
  activeSessionIdRef.current = store.activeSessionId
  historySessionIdRef.current = historySessionId

  const refresh = useCallback(async (opts?: { silent?: boolean }) => {
    if (!opts?.silent) setLoading(true)
    try {
      const autos = await loadAutomations()
      setItems(autos)
    } finally {
      if (!opts?.silent) setLoading(false)
    }
  }, [])

  useEffect(() => {
    void refresh()
    // Poll so once-fire disable / lastStatus show without manual reopen
    const t = window.setInterval(() => {
      void refresh({ silent: true })
    }, 10_000)
    return () => window.clearInterval(t)
  }, [refresh])

  const openCreate = useCallback(async () => {
    setEditingId(null)
    setForm(emptyForm)
    setModalOpen(true)
  }, [])

  const openEdit = useCallback(async (item: Automation) => {
    setEditingId(item.id)
    const s = item.schedule
    const mins =
      s.kind === 'interval'
        ? Math.max(s.intervalMs / 60_000, MIN_INTERVAL_MINUTES)
        : 5
    setForm({
      name: item.name,
      goal: item.goal ?? '',
      scheduleKind: s.kind,
      intervalMinutes: Number(mins.toFixed(1)),
      dailyAt:
        s.kind === 'daily'
          ? s.dailyAt
          : s.kind === 'weekly'
            ? s.at
            : '09:00',
      onceAt: s.kind === 'once' ? s.at : '',
      weekDays: s.kind === 'weekly' ? [...s.days].sort((a, b) => a - b) : [1, 2, 3, 4, 5],
      timeZone: (s.kind === 'daily' || s.kind === 'once' || s.kind === 'weekly') ? (s.timeZone ?? '') : '',
      maxRuns: item.maxRuns != null ? String(item.maxRuns) : '',
      notes: item.notes ?? '',
      permission:
        (item as Automation & { permissionConfig?: { sandbox?: string; approval?: string } }).permissionConfig
          ?.sandbox === 'workspace-write' &&
        (item as Automation & { permissionConfig?: { sandbox?: string; approval?: string } }).permissionConfig
          ?.approval === 'ask'
          ? 'wsw-ask'
          : 'wsw-never',
    })
    setModalOpen(true)
  }, [])


  const handleSave = useCallback(async () => {
    const name = form.name.trim()
    const goal = form.goal.trim()
    if (!name || !goal) return

    const tz = form.timeZone.trim() || undefined
    let schedule: AutomationSchedule
    switch (form.scheduleKind) {
      case 'interval':
        schedule = { kind: 'interval', intervalMs: Math.round(form.intervalMinutes * 60_000) }
        break
      case 'daily':
        schedule = { kind: 'daily', dailyAt: form.dailyAt, ...(tz ? { timeZone: tz } : {}) }
        break
      case 'once':
        schedule = { kind: 'once', at: form.onceAt, ...(tz ? { timeZone: tz } : {}) }
        break
      case 'weekly':
        schedule = {
          kind: 'weekly',
          days: [...new Set(form.weekDays)].sort((a, b) => a - b),
          at: form.dailyAt,
          ...(tz ? { timeZone: tz } : {}),
        }
        break
    }

    const maxRuns = form.maxRuns.trim() ? Number(form.maxRuns.trim()) : null

    type PermissionConfigLike = { sandbox: 'workspace-write'; approval: 'never' | 'ask' }
    const permissionConfig: PermissionConfigLike =
      form.permission === 'wsw-ask'
        ? { sandbox: 'workspace-write', approval: 'ask' }
        : { sandbox: 'workspace-write', approval: 'never' }
    const editingItem = editingId ? items.find((it) => it.id === editingId) : undefined
    const curPc = editingItem
      ? (editingItem as Automation & { permissionConfig?: PermissionConfigLike }).permissionConfig
      : undefined
    const permissionUnchanged =
      editingId != null &&
      curPc?.sandbox === permissionConfig.sandbox &&
      curPc.approval === permissionConfig.approval

    const result = await saveAutomation({
      id: editingId ?? undefined,
      name,
      goal,
      // Create: no skill UI. Edit: omit skillSlug so legacy rows keep slug.
      ...(editingId ? {} : { skillSlug: null }),
      schedule,
      maxRuns,
      notes: form.notes.trim() || undefined,
      ...(permissionUnchanged ? {} : { permissionConfig }),
    } as Parameters<typeof saveAutomation>[0] & { permissionConfig?: PermissionConfigLike })

    if (result) {
      setItems((prev) => {
        const idx = prev.findIndex((it) => it.id === result.id)
        if (idx >= 0) {
          const copy = [...prev]
          copy[idx] = result
          return copy
        }
        return [...prev, result]
      })
      setModalOpen(false)
    } else {
      msg.error(t(locale, 'automation.saveFail'))
    }
  }, [form, editingId, locale, msg])

  const handleEnableChange = useCallback(
    async (id: string, enabled: boolean) => {
      if (enabled) {
        modal.confirm({
          title: t(locale, 'automation.confirmEnable'),
          okText: t(locale, 'common.confirm'),
          cancelText: t(locale, 'common.cancel'),
          centered: true,
          onOk: async () => {
            const ok = await setEnabled(id, true)
            if (ok) {
              setItems((prev) =>
                prev.map((it) => (it.id === id ? { ...it, enabled: true, updatedAt: Date.now() } : it)),
              )
            } else {
              msg.error(t(locale, 'automation.enableFail'))
            }
          },
        })
        return
      }
      const ok = await setEnabled(id, false)
      if (ok) {
        setItems((prev) =>
          prev.map((it) => (it.id === id ? { ...it, enabled: false, updatedAt: Date.now() } : it)),
        )
      }
    },
    [locale, modal, msg],
  )

  const formatLastRun = (item: Automation): string => {
    if (!item.lastRunAt) return t(locale, 'automation.never')
    try {
      return new Date(item.lastRunAt).toLocaleString()
    } catch {
      return t(locale, 'automation.never')
    }
  }

  type HistoryRow = {
    key: string
    autoId: string
    name: string
    goal: string
    sessionId: string
    at: number
    status: AutomationRun['status'] | null
  }

  const historyItems = useMemo((): HistoryRow[] => {
    const rows: HistoryRow[] = []
    for (const it of items) {
      const runs = Array.isArray(it.runs) ? it.runs : []
      if (runs.length > 0) {
        for (const r of runs) {
          rows.push({
            key: r.sessionId,
            autoId: it.id,
            name: it.name,
            goal: it.goal ?? '',
            sessionId: r.sessionId,
            at: r.at,
            status: r.status,
          })
        }
      } else if (it.runCount > 0 || it.lastRunAt) {
        // Legacy sticky backfill before store reload
        const sid = it.sessionId || `auto_sess_${it.id}`
        rows.push({
          key: sid,
          autoId: it.id,
          name: it.name,
          goal: it.goal ?? '',
          sessionId: sid,
          at: it.lastRunAt ?? it.updatedAt,
          status: it.lastStatus ?? null,
        })
      }
    }
    rows.sort((a, b) => b.at - a.at)
    return rows
  }, [items])

  const DAY_SHORT = [
    () => t(locale, 'automation.day0'),
    () => t(locale, 'automation.day1'),
    () => t(locale, 'automation.day2'),
    () => t(locale, 'automation.day3'),
    () => t(locale, 'automation.day4'),
    () => t(locale, 'automation.day5'),
    () => t(locale, 'automation.day6'),
  ]

  const tzSuffix = (tz?: string) => (tz ? ` (${tz})` : '')

  const scheduleLabel = (sched: AutomationSchedule): string => {
    switch (sched.kind) {
      case 'interval': {
        const mins = sched.intervalMs / 60_000
        if (mins >= 1) return t(locale, 'automation.scheduleInterval', { n: mins })
        return t(locale, 'automation.scheduleIntervalSec', { n: (mins * 60).toFixed(0) })
      }
      case 'daily':
        return t(locale, 'automation.scheduleDaily', { time: sched.dailyAt }) + tzSuffix(sched.timeZone)
      case 'once':
        return t(locale, 'automation.scheduleOnce', { time: sched.at }) + tzSuffix(sched.timeZone)
      case 'weekly': {
        const days = sched.days.map((d) => DAY_SHORT[d]?.() ?? d).join(',')
        return t(locale, 'automation.scheduleWeekly', { days, time: sched.at }) + tzSuffix(sched.timeZone)
      }
    }
  }

  const canSave =
    !!form.name.trim() &&
    !!form.goal.trim() &&
    !(form.scheduleKind === 'once' && !form.onceAt.trim()) &&
    !(form.scheduleKind === 'weekly' && form.weekDays.length === 0)

  const closeHistoryDetail = useCallback(() => {
    const leavingId = historySessionIdRef.current
    historySessionIdRef.current = null
    setHistorySessionId(null)
    setHistoryOutputVisible(false)
    setHistoryOutputExpanded(false)
    const prev = prevActiveIdRef.current
    prevActiveIdRef.current = null
    const active = activeSessionIdRef.current
    // Restore homepage if still on this history session, or active is another
    // auto_sess / null after session/delete auto-pick.
    if (!leavingId) return
    if (active === leavingId || active?.startsWith('auto_sess_') || active == null) {
      if (prev) {
        dispatch({ type: 'session/select', sessionId: prev })
      } else if (active?.startsWith('auto_sess_') || active === leavingId) {
        dispatch({ type: 'session/clearActive' })
      }
    }
  }, [dispatch])

  const handleDelete = useCallback(
    async (id: string) => {
      const target = items.find((it) => it.id === id)
      const ok = await removeAutomation(id)
      if (ok) {
        const sessionIds = new Set<string>()
        for (const r of target?.runs ?? []) sessionIds.add(r.sessionId)
        if (target?.sessionId) sessionIds.add(target.sessionId)
        // Restore homepage before mass session/delete auto-picks another id
        if (historySessionIdRef.current && sessionIds.has(historySessionIdRef.current)) {
          closeHistoryDetail()
        }
        for (const sid of sessionIds) {
          try {
            await api().sessionDeleteDir({ sessionId: sid })
          } catch {
            // best-effort
          }
          dispatch({ type: 'session/delete', sessionId: sid })
        }
        setItems((prev) => prev.filter((it) => it.id !== id))
        msg.success(t(locale, 'automation.deleteSuccess'))
      }
    },
    [closeHistoryDetail, dispatch, items, locale, msg],
  )

  const handleHistoryCollapseOutput = useCallback(() => {
    if (historySessionId) {
      const sess = store.sessions.find((s) => s.id === historySessionId)
      if (sess?.activeArtifactId) {
        dispatch({ type: 'ui/closeArtifact', sessionId: historySessionId })
      }
    }
    setHistoryOutputVisible(false)
    setHistoryOutputExpanded(false)
  }, [dispatch, historySessionId, store.sessions])

  const handleHistoryToggleExpand = useCallback(() => {
    setHistoryOutputExpanded((v) => !v)
  }, [])

  const handleHistoryShowOutput = useCallback(() => {
    setHistoryOutputVisible(true)
    setHistoryOutputExpanded(false)
  }, [])

  const handleDeleteHistoryRun = useCallback(
    (row: { autoId: string; sessionId: string; key: string; name: string }) => {
      modal.confirm({
        title: t(locale, 'common.deleteConfirm'),
        okText: t(locale, 'common.delete'),
        cancelText: t(locale, 'common.cancel'),
        okButtonProps: { danger: true },
        centered: true,
        onOk: async () => {
          const res = await api().automationsRemoveRun({
            autoId: row.autoId,
            sessionId: row.sessionId,
          }) as { ok?: boolean; value?: Automation; message?: string }
          if (!res?.ok || !res.value) {
            msg.error(res?.message || t(locale, 'automation.deleteFail'))
            throw new Error(res?.message || 'removeRun failed')
          }
          setItems((prev) => prev.map((it) => (it.id === res.value!.id ? res.value! : it)))
          // Restore homepage BEFORE session/delete (delete auto-picks filtered[0])
          if (historySessionIdRef.current === row.sessionId) {
            closeHistoryDetail()
          }
          try {
            await api().sessionDeleteDir({ sessionId: row.sessionId })
          } catch {
            // meta already dropped; disk best-effort
          }
          dispatch({ type: 'session/delete', sessionId: row.sessionId })
          msg.success(t(locale, 'automation.deleteSuccess'))
        },
      })
    },
    [closeHistoryDetail, dispatch, locale, modal, msg],
  )

  // Homepage parity: selecting an artifact card re-opens the right pane
  useEffect(() => {
    if (!historySessionId) return
    const sess = store.sessions.find((s) => s.id === historySessionId)
    if (sess?.activeArtifactId) setHistoryOutputVisible(true)
  }, [historySessionId, store.sessions])

  // Unmount-only: do not rebind cleanup on every activeSessionId change
  // (that races closeHistoryDetail restore and can clearActive afterward).
  useEffect(() => {
    return () => {
      const prev = prevActiveIdRef.current
      prevActiveIdRef.current = null
      const active = activeSessionIdRef.current
      const hist = historySessionIdRef.current
      if (!hist) return
      if (active === hist || active?.startsWith('auto_sess_')) {
        if (prev) {
          dispatch({ type: 'session/select', sessionId: prev })
        } else {
          dispatch({ type: 'session/clearActive' })
        }
      }
    }
  }, [dispatch])

  const openHistoryItem = useCallback(
    async (row: HistoryRow) => {
      const sessionId = row.sessionId
      const gen = ++openGenRef.current
      setOpeningId(row.key)
      try {
        const [txRes, artRes] = await Promise.all([
          api().sessionLoadTranscript({ sessionId }) as Promise<{
            ok: boolean
            value?: { messages?: Message[] }
          }>,
          api().artifactList({ sessionId }) as Promise<{
            ok: boolean
            value?: Array<{
              id: string
              sessionId: string
              format?: Artifact['format']
              title?: string
              status?: Artifact['status']
              updatedAt?: number
            }>
          }>,
        ])

        const messages =
          txRes?.ok && Array.isArray(txRes.value?.messages) ? txRes.value!.messages! : []
        const artifacts: Artifact[] =
          artRes?.ok && Array.isArray(artRes.value)
            ? artRes.value.map((meta) => ({
                id: meta.id,
                sessionId: meta.sessionId,
                createdAt: meta.updatedAt ?? Date.now(),
                kind: 'tool-result' as const,
                title: meta.title ?? '',
                ok: true,
                summary: '',
                format: meta.format,
                status: meta.status ?? 'final',
                editable: true,
                downloadable: true,
              }))
            : []

        if (gen !== openGenRef.current) return
        // Remember homepage session; activate history session for composer/output
        if (prevActiveIdRef.current == null) {
          const cur = store.activeSessionId
          prevActiveIdRef.current =
            cur && !cur.startsWith('auto_sess_') ? cur : null
        }

        dispatch({
          type: 'session/open',
          sessionId,
          title: row.name,
          messages,
          artifacts,
        })
        if (artifacts.length > 0) {
          dispatch({
            type: 'ui/selectArtifact',
            sessionId,
            artifactId: artifacts[0].id,
          })
          setHistoryOutputVisible(true)
        } else {
          setHistoryOutputVisible(false)
        }
        setHistoryOutputExpanded(false)
        setHistorySessionId(sessionId)
      } catch {
        if (gen === openGenRef.current) {
          msg.error(t(locale, 'automation.openFail'))
        }
      } finally {
        if (gen === openGenRef.current) setOpeningId(null)
      }
    },
    [dispatch, locale, msg, store.activeSessionId],
  )

  return (
    <div className="ft-auto-panel">
      <div className="ft-auto-header">
        <Segmented
          size="small"
          value={tab}
          onChange={(v) => {
            const next = v as PanelTab
            setTab(next)
            if (next !== 'history') closeHistoryDetail()
          }}
          options={[
            { label: t(locale, 'automation.title'), value: 'list' },
            { label: t(locale, 'automation.history'), value: 'history' },
          ]}
        />
        <Button
          type="primary"
          icon={<PlusOutlined />}
          onClick={openCreate}
          style={tab === 'list' ? undefined : { visibility: 'hidden', pointerEvents: 'none' }}
          tabIndex={tab === 'list' ? undefined : -1}
          aria-hidden={tab !== 'list'}
        >
          {t(locale, 'automation.new')}
        </Button>
      </div>

      <div className="ft-auto-body">
      {tab === 'list' ? (
        items.length === 0 && !loading ? (
          <Empty
            description={t(locale, 'automation.empty')}
            style={{ marginTop: 40 }}
          />
        ) : (
          <div className="ft-auto-list">
            {items.map((item) => (
              <div key={item.id} className="ft-auto-item">
                <div className="ft-auto-item-body">
                  <div className="ft-auto-item-name">{item.name}</div>
                  <div className="ft-auto-item-meta">
                    <Tag>{scheduleLabel(item.schedule)}</Tag>
                    {item.skillSlug && <Tag color="blue">{item.skillSlug}</Tag>}
                    {item.lastRunAt && item.lastStatus === 'ok' && (
                      <Tag color="green">{t(locale, 'automation.statusOk')}</Tag>
                    )}
                    {item.lastRunAt && item.lastStatus === 'fail' && (
                      <Tag color="red">{t(locale, 'automation.statusFail')}</Tag>
                    )}
                    {item.lastRunAt && item.lastStatus === 'cancelled' && (
                      <Tag color="orange">{t(locale, 'automation.statusCancelled')}</Tag>
                    )}
                    {item.maxRuns != null && (
                      <span style={{ fontSize: 12, color: 'var(--ft-text-muted)' }}>
                        {item.runCount}/{item.maxRuns}
                      </span>
                    )}
                    <span style={{ fontSize: 12, color: 'var(--ft-text-muted)', marginLeft: 8 }}>
                      {formatLastRun(item)}
                    </span>
                  </div>
                  {item.goal && (
                    <div style={{ fontSize: 12, color: 'var(--ft-text-muted)', marginTop: 4, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                      {item.goal}
                    </div>
                  )}
                </div>
                <Switch
                  checked={item.enabled}
                  onChange={(v) => handleEnableChange(item.id, v)}
                />
                <Space size={4}>
                  <Button
                    size="small"
                    icon={<EditOutlined />}
                    onClick={() => openEdit(item)}
                  />
                  <Popconfirm
                    title={t(locale, 'common.deleteConfirm')}
                    onConfirm={() => handleDelete(item.id)}
                    okText={t(locale, 'common.delete')}
                    cancelText={t(locale, 'common.cancel')}
                  >
                    <Button size="small" danger icon={<DeleteOutlined />} />
                  </Popconfirm>
                </Space>
              </div>
            ))}
          </div>
        )
      ) : historySessionId ? (
        <div className="ft-auto-history-detail">
          <div className="ft-auto-history-detail-bar">
            <Button
              type="text"
              size="small"
              icon={<ArrowLeftOutlined />}
              onClick={closeHistoryDetail}
              title={t(locale, 'automation.historyBack')}
              aria-label={t(locale, 'automation.historyBack')}
            />
            <Text strong ellipsis style={{ flex: 1, minWidth: 0 }}>
              {historyTitle}
            </Text>
            <Button
              type="text"
              size="small"
              danger
              icon={<DeleteOutlined />}
              title={t(locale, 'common.delete')}
              aria-label={t(locale, 'common.delete')}
              onClick={() => {
                const row = historyItems.find((r) => r.sessionId === historySessionId)
                if (row) handleDeleteHistoryRun(row)
              }}
            />
          </div>
          <div className="ft-auto-history-detail-body">
            {historyOutputVisible ? (
              <Splitter className="ft-splitter" style={{ height: '100%' }}>
                <Splitter.Panel
                  size={historyOutputExpanded ? '0%' : '65%'}
                  min={historyOutputExpanded ? 0 : '35%'}
                  resizable={!historyOutputExpanded}
                >
                  <ChatPanel
                    onSend={onSend}
                    onStop={onStop}
                    running={running}
                    showResults={false}
                    todoSnapshot={todoSnapshot ?? null}
                    messageQueue={messageQueue ?? []}
                    updateQueuedMessage={updateQueuedMessage}
                    cancelQueuedMessage={cancelQueuedMessage}
                  />
                </Splitter.Panel>
                <Splitter.Panel
                  size={historyOutputExpanded ? '100%' : '35%'}
                  min={historyOutputExpanded ? 0 : '20%'}
                >
                  <OutputPanel
                    expanded={historyOutputExpanded}
                    onToggleExpand={handleHistoryToggleExpand}
                    onCollapse={handleHistoryCollapseOutput}
                  />
                </Splitter.Panel>
              </Splitter>
            ) : (
              <ChatPanel
                onSend={onSend}
                onStop={onStop}
                running={running}
                showResults
                onShowResults={handleHistoryShowOutput}
                todoSnapshot={todoSnapshot ?? null}
                messageQueue={messageQueue ?? []}
                updateQueuedMessage={updateQueuedMessage}
                cancelQueuedMessage={cancelQueuedMessage}
              />
            )}
          </div>
        </div>
      ) : historyItems.length === 0 ? (
        <Empty description={t(locale, 'automation.historyEmpty')} style={{ marginTop: 40 }} />
      ) : (
        <div className="ft-auto-list">
          {historyItems.map((row) => {
            const lr = row.at ? new Date(row.at).toLocaleString() : ''
            const statusTag =
              row.status === 'ok' ? (
                <Tag color="green">{t(locale, 'automation.statusOk')}</Tag>
              ) : row.status === 'fail' ? (
                <Tag color="red">{t(locale, 'automation.statusFail')}</Tag>
              ) : row.status === 'cancelled' ? (
                <Tag color="orange">{t(locale, 'automation.statusCancelled')}</Tag>
              ) : row.status === 'running' ? (
                <Tag color="blue">{t(locale, 'automation.statusRunning')}</Tag>
              ) : null
            const busy = openingId === row.key
            return (
              <div
                key={row.key}
                className={`ft-auto-item${busy ? ' is-loading' : ''}`}
                role="button"
                tabIndex={0}
                style={{
                  cursor: busy ? 'wait' : 'pointer',
                  opacity: busy ? 0.6 : 1,
                }}
                onClick={() => {
                  if (!busy) void openHistoryItem(row)
                }}
                onKeyDown={(e) => {
                  if ((e.key === 'Enter' || e.key === ' ') && !busy) {
                    e.preventDefault()
                    void openHistoryItem(row)
                  }
                }}
              >
                <div className="ft-auto-item-body">
                  <div className="ft-auto-item-name">{row.name}</div>
                  <div className="ft-auto-item-meta">
                    {statusTag}
                    {lr && (
                      <span style={{ fontSize: 12, color: 'var(--ft-text-muted)', marginLeft: 8 }}>
                        {lr}
                      </span>
                    )}
                  </div>
                  {row.goal && (
                    <div style={{ fontSize: 12, color: 'var(--ft-text-muted)', marginTop: 4, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                      {row.goal}
                    </div>
                  )}
                </div>
                <Button
                  size="small"
                  type="text"
                  danger
                  icon={<DeleteOutlined />}
                  title={t(locale, 'common.delete')}
                  aria-label={t(locale, 'common.delete')}
                  onClick={(e) => {
                    e.stopPropagation()
                    handleDeleteHistoryRun(row)
                  }}
                />
              </div>
            )
          })}
        </div>
      )}

      </div>

      <Modal
        title={editingId ? t(locale, 'automation.edit') : t(locale, 'automation.new')}
        open={modalOpen}
        onOk={handleSave}
        onCancel={() => setModalOpen(false)}
        okText={t(locale, 'common.save')}
        cancelText={t(locale, 'common.cancel')}
        okButtonProps={{ disabled: !canSave }}
        destroyOnClose
        width={480}
      >
        <div style={{ display: 'flex', flexDirection: 'column', gap: 14, marginTop: 8 }}>
          <Alert
            type="warning"
            showIcon
            message={t(locale, 'automation.permissionNotice')}
          />

          <div>
            <Text strong style={{ display: 'block', marginBottom: 4 }}>
              {t(locale, 'automation.name')}
            </Text>
            <Input
              value={form.name}
              onChange={(e) => setForm((f) => ({ ...f, name: e.target.value }))}
              placeholder={t(locale, 'automation.name')}
            />
          </div>

          <div>
            <Text strong style={{ display: 'block', marginBottom: 4 }}>
              {t(locale, 'automation.goal')}
            </Text>
            <Input.TextArea
              value={form.goal}
              onChange={(e) => setForm((f) => ({ ...f, goal: e.target.value }))}
              placeholder={t(locale, 'automation.goalPlaceholder')}
              rows={3}
            />
          </div>

          <div>
            <Text strong style={{ display: 'block', marginBottom: 4 }}>
              {t(locale, 'automation.schedule')}
            </Text>
            <Radio.Group
              value={form.scheduleKind}
              onChange={(e) => setForm((f) => ({ ...f, scheduleKind: e.target.value }))}
              style={{ marginBottom: 8 }}
            >
              <Radio.Button value="interval">{t(locale, 'automation.scheduleKindInterval')}</Radio.Button>
              <Radio.Button value="daily">{t(locale, 'automation.scheduleKindDaily')}</Radio.Button>
              <Radio.Button value="once">{t(locale, 'automation.scheduleKindOnce')}</Radio.Button>
              <Radio.Button value="weekly">{t(locale, 'automation.scheduleKindWeekly')}</Radio.Button>
            </Radio.Group>

            {form.scheduleKind === 'interval' && (
              <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <span>{t(locale, 'automation.every')}</span>
                <InputNumber
                  min={MIN_INTERVAL_MINUTES}
                  step={0.5}
                  value={form.intervalMinutes}
                  onChange={(v) => setForm((f) => ({ ...f, intervalMinutes: v ?? 1 }))}
                  style={{ width: 100 }}
                />
                <span>{t(locale, 'automation.minutes')}</span>
              </div>
            )}

            {(form.scheduleKind === 'daily' || form.scheduleKind === 'weekly') && (
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 8 }}>
                <span>{t(locale, 'automation.scheduleDailyShort')}</span>
                <Input
                  type="time"
                  value={form.dailyAt}
                  onChange={(e) => setForm((f) => ({ ...f, dailyAt: e.target.value }))}
                  style={{ width: 140 }}
                />
              </div>
            )}

            {form.scheduleKind === 'once' && (
              <div style={{ marginBottom: 8 }}>
                <Text strong style={{ display: 'block', marginBottom: 4 }}>{t(locale, 'automation.onceAt')}</Text>
                <Input
                  type="datetime-local"
                  value={form.onceAt}
                  onChange={(e) => setForm((f) => ({ ...f, onceAt: e.target.value }))}
                  style={{ width: 240 }}
                />
              </div>
            )}

            {form.scheduleKind === 'weekly' && (
              <div style={{ marginBottom: 8 }}>
                <Text strong style={{ display: 'block', marginBottom: 4 }}>{t(locale, 'automation.weekDays')}</Text>
                <Checkbox.Group
                  value={form.weekDays}
                  onChange={(v) => setForm((f) => ({ ...f, weekDays: v as number[] }))}
                  options={[
                    { label: t(locale, 'automation.day0'), value: 0 },
                    { label: t(locale, 'automation.day1'), value: 1 },
                    { label: t(locale, 'automation.day2'), value: 2 },
                    { label: t(locale, 'automation.day3'), value: 3 },
                    { label: t(locale, 'automation.day4'), value: 4 },
                    { label: t(locale, 'automation.day5'), value: 5 },
                    { label: t(locale, 'automation.day6'), value: 6 },
                  ]}
                />
              </div>
            )}

            {(form.scheduleKind === 'daily' || form.scheduleKind === 'once' || form.scheduleKind === 'weekly') && (
              <div style={{ marginBottom: 8 }}>
                <Text strong style={{ display: 'block', marginBottom: 4 }}>{t(locale, 'automation.timeZone')}</Text>
                <Select
                  value={form.timeZone || undefined}
                  onChange={(v) => setForm((f) => ({ ...f, timeZone: v ?? '' }))}
                  allowClear
                  placeholder={t(locale, 'automation.timeZoneSystem')}
                  style={{ width: 240 }}
                  options={[
                    { label: t(locale, 'automation.timeZoneSystem'), value: '' },
                    { label: 'Asia/Shanghai', value: 'Asia/Shanghai' },
                    { label: 'Asia/Tokyo', value: 'Asia/Tokyo' },
                    { label: 'America/New_York', value: 'America/New_York' },
                    { label: 'Europe/London', value: 'Europe/London' },
                    { label: 'UTC', value: 'UTC' },
                  ]}
                />
              </div>
            )}
          </div>

          <div>
            <Text strong style={{ display: 'block', marginBottom: 4 }}>
              {t(locale, 'automation.maxRuns')}
            </Text>
            <InputNumber
              min={1}
              value={form.maxRuns ? Number(form.maxRuns) : undefined}
              onChange={(v) => setForm((f) => ({ ...f, maxRuns: v != null ? String(v) : '' }))}
              placeholder={t(locale, 'automation.unlimited')}
              style={{ width: 120 }}
            />
          </div>

          <div>
            <Text strong style={{ display: 'block', marginBottom: 4 }}>
              {t(locale, 'approval.policyMode')}
            </Text>
            <Select
              value={form.permission}
              onChange={(v) => setForm((f) => ({ ...f, permission: v as FormData['permission'] }))}
              style={{ width: 240 }}
              options={[
                {
                  value: 'wsw-never',
                  label: `${t(locale, 'approval.modeWorkspaceWrite')} + ${t(locale, 'approval.policyNever')}`,
                },
                {
                  value: 'wsw-ask',
                  label: `${t(locale, 'approval.modeWorkspaceWrite')} + ${t(locale, 'approval.policyAsk')}`,
                },
              ]}
            />
          </div>

          <div>
            <Text strong style={{ display: 'block', marginBottom: 4 }}>
              {t(locale, 'automation.notes')}
            </Text>
            <Input.TextArea
              value={form.notes}
              onChange={(e) => setForm((f) => ({ ...f, notes: e.target.value }))}
              placeholder={t(locale, 'automation.notesPlaceholder')}
              rows={2}
            />
          </div>
        </div>
      </Modal>
    </div>
  )
}
