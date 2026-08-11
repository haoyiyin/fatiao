import { useState, useCallback, useEffect } from 'react'
import {
  Button, Modal, Input, Switch, Tag, Empty, Space, Typography,
  Select, InputNumber, Radio, Checkbox, App, Popconfirm,
} from 'antd'
import { PlusOutlined, EditOutlined, DeleteOutlined } from '@ant-design/icons'
import { useSettings } from '../state/SettingsContext'
import { t } from '../i18n/i18n'
import type { Automation, AutomationSchedule } from '../types/automation'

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

async function loadSkills(): Promise<{ slug: string; name: string }[]> {
  const res = await api().skillsList() as {
    ok: boolean
    value?: { slug: string; name: string }[]
  }
  if (res?.ok && Array.isArray(res.value)) return res.value
  return []
}

interface FormData {
  name: string
  goal: string
  skillSlug: string
  scheduleKind: 'interval' | 'daily' | 'once' | 'weekly'
  intervalMinutes: number
  dailyAt: string
  onceAt: string
  weekDays: number[]
  timeZone: string
  maxRuns: string
  notes: string
}

const emptyForm: FormData = {
  name: '',
  goal: '',
  skillSlug: '',
  scheduleKind: 'interval',
  intervalMinutes: 5,
  dailyAt: '09:00',
  onceAt: '',
  weekDays: [1, 2, 3, 4, 5],
  timeZone: '',
  maxRuns: '',
  notes: '',
}

const MIN_INTERVAL_MINUTES = 0.5

export default function AutomationPanel(): JSX.Element {
  const { message: msg } = App.useApp()
  const { settings } = useSettings()
  const { locale } = settings
  const [items, setItems] = useState<Automation[]>([])
  const [modalOpen, setModalOpen] = useState(false)
  const [editingId, setEditingId] = useState<string | null>(null)
  const [form, setForm] = useState<FormData>(emptyForm)
  const [skills, setSkills] = useState<{ slug: string; name: string }[]>([])
  const [loading, setLoading] = useState(false)

  const refresh = useCallback(async (opts?: { silent?: boolean }) => {
    if (!opts?.silent) setLoading(true)
    try {
      const [autos, sk] = await Promise.all([loadAutomations(), loadSkills()])
      setItems(autos)
      setSkills(sk)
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
    const sk = await loadSkills()
    setSkills(sk)
    setEditingId(null)
    setForm(emptyForm)
    setModalOpen(true)
  }, [])

  const openEdit = useCallback(async (item: Automation) => {
    const sk = await loadSkills()
    setSkills(sk)
    setEditingId(item.id)
    const s = item.schedule
    const mins =
      s.kind === 'interval'
        ? Math.max(s.intervalMs / 60_000, MIN_INTERVAL_MINUTES)
        : 5
    setForm({
      name: item.name,
      goal: item.goal ?? '',
      skillSlug: item.skillSlug ?? '',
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
    })
    setModalOpen(true)
  }, [])

  const handleDelete = useCallback(
    async (id: string) => {
      const ok = await removeAutomation(id)
      if (ok) {
        setItems((prev) => prev.filter((it) => it.id !== id))
        msg.success(t(locale, 'automation.deleteSuccess'))
      }
    },
    [locale, msg],
  )

  const handleSave = useCallback(async () => {
    const name = form.name.trim()
    const goal = form.goal.trim()
    const skillSlug = form.skillSlug.trim() || null
    if (!name || (!goal && !skillSlug)) return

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

    const result = await saveAutomation({
      id: editingId ?? undefined,
      name,
      goal,
      skillSlug,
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
      setModalOpen(false)
    } else {
      msg.error(t(locale, 'automation.saveFail'))
    }
  }, [form, editingId, locale, msg])

  const handleEnableChange = useCallback(
    async (id: string, enabled: boolean) => {
      if (enabled) {
        if (!window.confirm(t(locale, 'automation.confirmEnable'))) return
      }
      const ok = await setEnabled(id, enabled)
      if (ok) {
        setItems((prev) =>
          prev.map((it) => (it.id === id ? { ...it, enabled, updatedAt: Date.now() } : it)),
        )
      } else if (enabled) {
        msg.error(t(locale, 'automation.enableFail'))
      }
    },
    [locale, msg],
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
    (!!form.goal.trim() || !!form.skillSlug.trim()) &&
    !(form.scheduleKind === 'once' && !form.onceAt.trim()) &&
    !(form.scheduleKind === 'weekly' && form.weekDays.length === 0)

  return (
    <div className="ft-auto-panel">
      <div className="ft-auto-header">
        <Text strong style={{ fontSize: 14, color: 'var(--ft-text-title)' }}>
          {t(locale, 'automation.title')}
        </Text>
        <Button type="primary" icon={<PlusOutlined />} onClick={openCreate}>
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
                  {item.skillSlug && <Tag color="blue">{item.skillSlug}</Tag>}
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
      )}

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
              {t(locale, 'automation.skill')}
            </Text>
            <Select
              value={form.skillSlug || undefined}
              onChange={(v) => setForm((f) => ({ ...f, skillSlug: v ?? '' }))}
              placeholder={t(locale, 'automation.skillPlaceholder')}
              style={{ width: '100%' }}
              allowClear
              options={skills.map((s) => ({ label: `${s.name} (${s.slug})`, value: s.slug }))}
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
