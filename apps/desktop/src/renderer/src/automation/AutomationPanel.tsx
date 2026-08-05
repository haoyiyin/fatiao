import { useState, useCallback, useEffect } from 'react'
import {
  Button, Modal, Input, Switch, Tag, Empty, Space, Typography,
  Select, InputNumber, Radio, message, Popconfirm,
} from 'antd'
import { PlusOutlined, EditOutlined, DeleteOutlined } from '@ant-design/icons'
import { useSettings } from '../state/SettingsContext'
import { t } from '../i18n/i18n'
import type { Automation, AutomationSchedule } from '../types/automation'

const { Text } = Typography

// ── IPC helpers (typed-weak via window.api) ──

const api = (): Window['api'] => (window as unknown as Window).api

async function loadAutomations(): Promise<Automation[]> {
  const res = await api().automationsList() as { ok: boolean; value?: Automation[] }
  if (res?.ok && Array.isArray(res.value)) return res.value
  return []
}

async function saveAutomation(
  data: Partial<Automation> & { id?: string },
): Promise<Automation | null> {
  const res = await api().automationsUpsert(data) as { ok: boolean; value?: Automation }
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

async function loadWorkflows(): Promise<{ id: string; title: string }[]> {
  const res = await api().workflowList() as { ok: boolean; value?: { id: string; title: string; updatedAt?: number }[] }
  if (res?.ok && Array.isArray(res.value)) {
    return [...res.value].sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))
  }
  return []
}

// ── Form types ──

interface FormData {
  name: string
  workflowId: string
  scheduleKind: 'interval' | 'daily'
  intervalMinutes: number
  dailyAt: string
  maxRuns: string
  notes: string
}

const emptyForm: FormData = {
  name: '',
  workflowId: '',
  scheduleKind: 'interval',
  intervalMinutes: 5,
  dailyAt: '09:00',
  maxRuns: '',
  notes: '',
}

const MIN_INTERVAL_MINUTES = 0.5 // 30 seconds

// ── Component ──

export default function AutomationPanel(): JSX.Element {
  const { settings } = useSettings()
  const { locale } = settings
  const [items, setItems] = useState<Automation[]>([])
  const [modalOpen, setModalOpen] = useState(false)
  const [editingId, setEditingId] = useState<string | null>(null)
  const [form, setForm] = useState<FormData>(emptyForm)
  const [workflows, setWorkflows] = useState<{ id: string; title: string }[]>([])
  const [loading, setLoading] = useState(false)

  // Load automations from main on mount
  const refresh = useCallback(async () => {
    setLoading(true)
    const [autos, wfs] = await Promise.all([loadAutomations(), loadWorkflows()])
    setItems(autos)
    setWorkflows(wfs)
    setLoading(false)
  }, [])

  useEffect(() => {
    void refresh()
  }, [refresh])

  const openCreate = useCallback(async () => {
    const wfs = await loadWorkflows()
    setWorkflows(wfs)
    setEditingId(null)
    setForm(emptyForm)
    setModalOpen(true)
  }, [])

  const openEdit = useCallback(async (item: Automation) => {
    const wfs = await loadWorkflows()
    setWorkflows(wfs)
    setEditingId(item.id)
    const mins =
      item.schedule.kind === 'interval'
        ? Math.max(item.schedule.intervalMs / 60_000, MIN_INTERVAL_MINUTES)
        : 5
    setForm({
      name: item.name,
      workflowId: item.workflowId,
      scheduleKind: item.schedule.kind,
      intervalMinutes: Number(mins.toFixed(1)),
      dailyAt: item.schedule.kind === 'daily' ? item.schedule.dailyAt : '09:00',
      maxRuns: item.maxRuns != null ? String(item.maxRuns) : '',
      notes: item.notes ?? '',
    })
    setModalOpen(true)
  }, [])

  const handleDelete = useCallback(
    async (id: string) => {
      const ok = await removeAutomation(id)
      if (ok) {
        setItems((prev) => prev.filter((it) => it.id !== id))
        message.success(t(locale, 'automation.deleteSuccess'))
      }
    },
    [locale],
  )

  const handleSave = useCallback(async () => {
    const name = form.name.trim()
    const workflowId = form.workflowId
    if (!name || !workflowId) return

    const schedule: AutomationSchedule =
      form.scheduleKind === 'interval'
        ? { kind: 'interval', intervalMs: Math.round(form.intervalMinutes * 60_000) }
        : { kind: 'daily', dailyAt: form.dailyAt }

    const maxRuns = form.maxRuns.trim() ? Number(form.maxRuns.trim()) : null

    const result = await saveAutomation({
      id: editingId ?? undefined,
      name,
      workflowId,
      schedule,
      maxRuns,
      notes: form.notes.trim() || undefined,
    })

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
    }
    setModalOpen(false)
  }, [form, editingId])

  const handleEnableChange = useCallback(
    async (id: string, enabled: boolean, workflowId?: string) => {
      if (enabled) {
        // Always confirm for sandbox/real/unknown — both may invoke real desktop tools
        if (!window.confirm(t(locale, 'automation.confirmEnable'))) return
      }
      const ok = await setEnabled(id, enabled)
      if (ok) {
        setItems((prev) =>
          prev.map((it) => (it.id === id ? { ...it, enabled, updatedAt: Date.now() } : it)),
        )
      }
    },
    [locale],
  )

  const formatLastRun = (item: Automation): string => {
    if (!item.lastRunAt) return t(locale, 'automation.never')
    try {
      const s = new Date(item.lastRunAt).toLocaleString()
      const status = item.lastStatus
      if (status) return `${s} (${status})`
      return s
    } catch {
      return t(locale, 'automation.never')
    }
  }

  const scheduleLabel = (sched: AutomationSchedule): string => {
    if (sched.kind === 'interval') {
      const mins = sched.intervalMs / 60_000
      if (mins >= 1) return t(locale, 'automation.scheduleInterval', { n: mins })
      return t(locale, 'automation.scheduleIntervalSec', { n: (mins * 60).toFixed(0) })
    }
    return t(locale, 'automation.scheduleDaily', { time: sched.dailyAt })
  }

  return (
    <div className="ft-auto-panel">
      <div className="ft-auto-header">
        <Text strong style={{ fontSize: 14, color: 'var(--ft-text-title)' }}>
          {t(locale, 'automation.title')}
        </Text>
        <Button type="primary" icon={<PlusOutlined />} onClick={openCreate} disabled={workflows.length === 0}>
          {t(locale, 'automation.new')}
        </Button>
      </div>

      {items.length === 0 && !loading ? (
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
                  {item.lastRunAt && item.lastStatus && (
                    <Tag color={item.lastStatus === 'ok' ? 'green' : item.lastStatus === 'fail' ? 'red' : 'orange'}>
                      {item.lastStatus === 'ok'
                        ? t(locale, 'automation.statusOk')
                        : item.lastStatus === 'fail'
                          ? t(locale, 'automation.statusFail')
                          : t(locale, 'automation.statusCancelled')}
                    </Tag>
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
              </div>
              <Switch
                checked={item.enabled}
                onChange={(v) => handleEnableChange(item.id, v, item.workflowId)}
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
      )}

      <Modal
        title={editingId ? t(locale, 'automation.edit') : t(locale, 'automation.new')}
        open={modalOpen}
        onOk={handleSave}
        onCancel={() => setModalOpen(false)}
        okText={t(locale, 'common.save')}
        cancelText={t(locale, 'common.cancel')}
        okButtonProps={{
          disabled: !form.name.trim() || !form.workflowId,
        }}
        destroyOnClose
        width={480}
      >
        <div style={{ display: 'flex', flexDirection: 'column', gap: 14, marginTop: 8 }}>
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
              {t(locale, 'automation.workflow')}
            </Text>
            <Select
              value={form.workflowId || undefined}
              onChange={(v) => setForm((f) => ({ ...f, workflowId: v }))}
              placeholder={t(locale, 'automation.workflowPlaceholder')}
              style={{ width: '100%' }}
              options={workflows.map((w) => ({ label: w.title, value: w.id }))}
              showSearch
              filterOption={(input, option) =>
                (option?.label as string)?.toLowerCase().includes(input.toLowerCase())
              }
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
            </Radio.Group>

            {form.scheduleKind === 'interval' ? (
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
            ) : (
              <Input
                type="time"
                value={form.dailyAt}
                onChange={(e) => setForm((f) => ({ ...f, dailyAt: e.target.value }))}
                style={{ width: 140 }}
              />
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
