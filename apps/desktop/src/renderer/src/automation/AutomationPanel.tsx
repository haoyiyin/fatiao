import { useState, useCallback } from 'react'
import { Button, Modal, Input, Switch, Tag, Alert, Empty, Space, Typography, message } from 'antd'
import { PlusOutlined, EditOutlined, DeleteOutlined } from '@ant-design/icons'
import { useSettings } from '../state/SettingsContext'
import { t } from '../i18n/i18n'
import { loadAutomations, saveAutomations, MAX_AUTOMATIONS } from '../state/storage'
import type { Automation } from '../types/automation'
import { defaultAutomationsStore } from '../types/automation'

const { Text } = Typography

function generateId(): string {
  if (typeof crypto !== 'undefined' && crypto.randomUUID) {
    return crypto.randomUUID()
  }
  return `${Date.now()}-${Math.random().toString(36).slice(2, 11)}`
}

const DEFAULT_SCHEDULE = '手动 / 未设置'

interface FormData {
  name: string
  goal: string
  scheduleLabel: string
}

const emptyForm: FormData = { name: '', goal: '', scheduleLabel: DEFAULT_SCHEDULE }

export default function AutomationPanel(): JSX.Element {
  const { settings } = useSettings()
  const { locale } = settings
  const [items, setItems] = useState<Automation[]>(() => loadAutomations().items)
  const [modalOpen, setModalOpen] = useState(false)
  const [editingId, setEditingId] = useState<string | null>(null)
  const [form, setForm] = useState<FormData>(emptyForm)

  const persist = useCallback(
    (nextItems: Automation[]) => {
      setItems(nextItems)
      saveAutomations({ ...defaultAutomationsStore, items: nextItems })
    },
    []
  )

  const openCreate = useCallback(() => {
    setEditingId(null)
    setForm(emptyForm)
    setModalOpen(true)
  }, [])

  const openEdit = useCallback((item: Automation) => {
    setEditingId(item.id)
    setForm({
      name: item.name,
      goal: item.goal,
      scheduleLabel: item.scheduleLabel
    })
    setModalOpen(true)
  }, [])

  const handleDelete = useCallback(
    (id: string) => {
      if (!window.confirm(t(locale, 'common.deleteConfirm'))) return
      persist(items.filter((it) => it.id !== id))
    },
    [locale, items, persist]
  )

  const handleSave = useCallback(() => {
    const name = form.name.trim()
    const goal = form.goal.trim()
    if (!name || !goal) return

    const now = Date.now()
    if (editingId) {
      persist(
        items.map((it) =>
          it.id === editingId
            ? { ...it, name, goal, scheduleLabel: form.scheduleLabel, updatedAt: now }
            : it
        )
      )
    } else {
      if (items.length >= MAX_AUTOMATIONS) {
        message.warning(t(locale, 'automation.maxReached'))
        return
      }
      const newItem: Automation = {
        id: generateId(),
        name,
        goal,
        scheduleLabel: form.scheduleLabel,
        enabled: false,
        lastRunAt: null,
        createdAt: now,
        updatedAt: now
      }
      persist([...items, newItem])
    }
    setModalOpen(false)
  }, [form, editingId, items, persist])

  const handleEnableChange = useCallback(
    (id: string, enabled: boolean) => {
      if (enabled) {
        message.info(t(locale, 'automation.comingSoon'))
      }
      persist(items.map((it) => (it.id === id ? { ...it, enabled, updatedAt: Date.now() } : it)))
    },
    [locale, items, persist]
  )

  const formatLastRun = (ts?: number | null): string => {
    if (!ts) return t(locale, 'automation.never')
    try {
      return new Date(ts).toLocaleString()
    } catch {
      return t(locale, 'automation.never')
    }
  }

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

      <Alert
        type="info"
        message={t(locale, 'automation.comingSoon')}
        style={{ marginBottom: 12, borderRadius: 'var(--ft-radius-md)' }}
        showIcon
      />

      {items.length === 0 ? (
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
                  {item.scheduleLabel}&nbsp;·&nbsp;
                  {t(locale, 'automation.lastRun')}: {formatLastRun(item.lastRunAt)}
                </div>
              </div>
              <Tag>{item.scheduleLabel}</Tag>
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
                <Button
                  size="small"
                  danger
                  icon={<DeleteOutlined />}
                  onClick={() => handleDelete(item.id)}
                />
              </Space>
            </div>
          ))}
        </div>
      )}

      <Modal
        title={editingId ? t(locale, 'automation.name') : t(locale, 'automation.new')}
        open={modalOpen}
        onOk={handleSave}
        onCancel={() => setModalOpen(false)}
        okText={t(locale, 'common.save')}
        cancelText={t(locale, 'common.cancel')}
        okButtonProps={{
          disabled: !form.name.trim() || !form.goal.trim()
        }}
        destroyOnClose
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
              placeholder={t(locale, 'automation.goal')}
              rows={3}
            />
          </div>
          <div>
            <Text strong style={{ display: 'block', marginBottom: 4 }}>
              {t(locale, 'automation.schedule')}
            </Text>
            <Input
              value={form.scheduleLabel}
              onChange={(e) => setForm((f) => ({ ...f, scheduleLabel: e.target.value }))}
              placeholder={DEFAULT_SCHEDULE}
            />
          </div>
        </div>
      </Modal>
    </div>
  )
}
