import { useState, useCallback, useEffect, useMemo } from 'react'
import { Button, Empty, Typography, Popconfirm, App, Tag } from 'antd'
import { DeleteOutlined, DownloadOutlined, UploadOutlined, ThunderboltOutlined } from '@ant-design/icons'
import { useSettings } from '../state/SettingsContext'
import { useSession } from '../state/SessionContext'
import { t } from '../i18n/i18n'
import type { MessageKey } from '../i18n/i18n'

const { Text } = Typography

// ── Types ──

interface WorkflowSummary {
  id: string
  title: string
  updatedAt: number
  sessionId?: string | null
}

interface HookBrief {
  id: string
  workflowId: string
  enabled: boolean
  lastFiredAt?: number | null
  lastStatus?: string | null
  source: { kind: 'fileWatch' | 'hotkey' | 'imap' | 'webhook' }
}

const HOOK_TRIGGER_KEYS: Record<HookBrief['source']['kind'], MessageKey> = {
  fileWatch: 'hooks.trigger.fileWatch',
  hotkey: 'hooks.trigger.hotkey',
  imap: 'hooks.trigger.imap',
  webhook: 'hooks.trigger.webhook',
}

interface Props {
  selectedId?: string | null
  onSelect?: (id: string | null) => void
  /** After selecting a live task, parent should switch mainView to chat. */
  onNavigateToChat?: () => void
}

// ── IPC helpers ──

const api = (): Window['api'] => (window as unknown as Window).api

async function loadWorkflowList(): Promise<WorkflowSummary[]> {
  const res = (await api().workflowList()) as { ok: boolean; value?: WorkflowSummary[] }
  if (res?.ok && Array.isArray(res.value)) return res.value
  return []
}

async function removeWorkflow(id: string): Promise<boolean> {
  const res = (await api().workflowDelete({ id })) as { ok: boolean }
  return res?.ok === true
}

async function countLinkedAutomations(workflowId: string): Promise<number> {
  const res = (await api().automationsList()) as { ok: boolean; value?: { workflowId: string }[] }
  if (res?.ok && Array.isArray(res.value)) {
    return res.value.filter((a) => a.workflowId === workflowId).length
  }
  return 0
}

async function loadHooks(): Promise<HookBrief[]> {
  const res = (await api().hooksList()) as { ok: boolean; value?: HookBrief[] }
  if (res?.ok && Array.isArray(res.value)) return res.value
  return []
}

async function exportTemplate(id: string): Promise<{ ok: boolean; message?: string }> {
  const res = (await api().workflowExportTemplate({ workflowId: id })) as {
    ok: boolean
    message?: string
  }
  return res
}

async function importTemplate(): Promise<{
  ok: boolean
  message?: string
  value?: { workflowId: string; title: string }
}> {
  const res = (await api().workflowImportTemplate()) as any
  return res
}

// ── Component ──

export default function WorkflowLibraryPanel({
  selectedId,
  onSelect,
  onNavigateToChat,
}: Props): JSX.Element {
  const { message: msg } = App.useApp()
  const { settings } = useSettings()
  const { locale } = settings
  const { store, dispatch } = useSession()
  const [items, setItems] = useState<WorkflowSummary[]>([])
  const [loading, setLoading] = useState(false)
  const [deleteCounts, setDeleteCounts] = useState<Record<string, number>>({})
  const [busyId, setBusyId] = useState<string | null>(null)
  const [importing, setImporting] = useState(false)
  const [hooks, setHooks] = useState<HookBrief[]>([])

  // Live task ids only — deleted chats must not show 关联任务
  const liveSessionIds = useMemo(
    () => new Set(store.sessions.map((s) => s.id)),
    [store.sessions],
  )

  // workflowId → enabled trigger hooks (read-only badges; agent manages hooks)
  const hooksByWorkflow = useMemo(() => {
    const map = new Map<string, HookBrief[]>()
    for (const h of hooks) {
      if (!h.enabled) continue
      const arr = map.get(h.workflowId) ?? []
      arr.push(h)
      map.set(h.workflowId, arr)
    }
    return map
  }, [hooks])

  const refresh = useCallback(async () => {
    setLoading(true)
    const [list, hookList] = await Promise.all([loadWorkflowList(), loadHooks()])
    // defensive client sort: newest first
    list.sort((a, b) => b.updatedAt - a.updatedAt)
    setItems(list)
    setHooks(hookList)
    setLoading(false)
  }, [])

  useEffect(() => {
    void refresh()
  }, [refresh])

  const handleDelete = useCallback(
    async (id: string) => {
      const ok = await removeWorkflow(id)
      if (ok) {
        setItems((prev) => prev.filter((it) => it.id !== id))
        msg.success(t(locale, 'workflows.deleteSuccess'))
        if (id === selectedId) onSelect?.(null)
      }
    },
    [locale, selectedId, onSelect],
  )

  const prefetchDeleteCount = useCallback(async (id: string) => {
    const n = await countLinkedAutomations(id)
    setDeleteCounts((prev) => ({ ...prev, [id]: n }))
  }, [])

  const handleExport = useCallback(
    async (id: string) => {
      setBusyId(id)
      try {
        const res = await exportTemplate(id)
        if (res.ok) {
          msg.success(t(locale, 'workflows.exportSuccess', { path: res.message ?? '' }))
        } else {
          msg.error(t(locale, 'workflows.exportFailed', { msg: res.message ?? '' }))
        }
      } finally {
        setBusyId(null)
      }
    },
    [locale],
  )

  const handleImport = useCallback(async () => {
    setImporting(true)
    try {
      const res = await importTemplate()
      if (res.ok) {
        msg.success(
          t(locale, 'workflows.importSuccess', { title: res.value?.title ?? '' }),
        )
        await refresh()
      } else {
        msg.error(t(locale, 'workflows.importFailed', { msg: res.message ?? '' }))
      }
    } finally {
      setImporting(false)
    }
  }, [locale, refresh])

  const openBoundSession = useCallback(
    (sessionId: string, workflowId: string) => {
      let target = store.sessions.find((s) => s.id === sessionId) ?? null
      if (!target && workflowId) {
        target = store.sessions.find((s) => s.workflowId === workflowId) ?? null
      }
      if (!target) {
        msg.warning(t(locale, 'workflows.boundSessionMissing'))
        return
      }
      dispatch({ type: 'session/select', sessionId: target.id })
      onNavigateToChat?.()
      // Belt-and-suspenders: shell also listens (prop chain cannot silently no-op)
      window.dispatchEvent(
        new CustomEvent('fatiao:navigate-chat', { detail: { sessionId: target.id } }),
      )
    },
    [store.sessions, dispatch, onNavigateToChat, locale],
  )

  return (
    <div className="ft-auto-panel">
      <div className="ft-auto-header">
        <Text strong style={{ fontSize: 14, color: 'var(--ft-text-title)' }}>
          {t(locale, 'workflows.tabWorkflows')}
        </Text>
        <Button
          size="small"
          icon={<UploadOutlined />}
          title={t(locale, 'workflows.import')}
          loading={importing}
          onClick={handleImport}
        >
          {t(locale, 'workflows.import')}
        </Button>
      </div>

      {items.length === 0 && !loading ? (
        <Empty description={t(locale, 'workflows.empty')} style={{ marginTop: 40 }} />
      ) : (
        <div className="ft-auto-list">
          {items.map((item) => {
            const isSelected = item.id === selectedId
            return (
              <div
                key={item.id}
                className={`ft-auto-item${isSelected ? ' selected' : ''}`}
                style={{ cursor: 'pointer' }}
                onClick={() => onSelect?.(item.id)}
              >
                <div className="ft-auto-item-body">
                  <div className="ft-auto-item-name">{item.title}</div>
                  <div className="ft-auto-item-meta">
                    <span style={{ fontSize: 12, color: 'var(--ft-text-muted)' }}>
                      {t(locale, 'workflows.updatedAt', {
                        time: new Date(item.updatedAt).toLocaleString(),
                      })}
                    </span>
                    {(hooksByWorkflow.get(item.id) ?? []).map((h) => (
                      <Tag
                        key={h.id}
                        icon={<ThunderboltOutlined />}
                        style={{ marginLeft: 6, fontSize: 11, lineHeight: '16px' }}
                        title={`${t(locale, HOOK_TRIGGER_KEYS[h.source.kind])}${h.lastStatus ? ` · ${h.lastStatus}` : ''}`}
                      >
                        {t(locale, HOOK_TRIGGER_KEYS[h.source.kind])}
                      </Tag>
                    ))}
                    {item.sessionId && liveSessionIds.has(item.sessionId) && (
                      <Button
                        type="link"
                        size="small"
                        style={{ marginLeft: 4, paddingInline: 4, height: 'auto', fontSize: 12 }}
                        title={t(locale, 'workflows.boundSession')}
                        onMouseDown={(e) => {
                          e.preventDefault()
                          e.stopPropagation()
                        }}
                        onClick={(e) => {
                          e.preventDefault()
                          e.stopPropagation()
                          openBoundSession(item.sessionId!, item.id)
                        }}
                      >
                        {t(locale, 'workflows.boundSession')}
                      </Button>
                    )}
                  </div>
                </div>
                <Button
                  size="small"
                  icon={<DownloadOutlined />}
                  title={t(locale, 'workflows.export')}
                  disabled={busyId === item.id}
                  onClick={(e) => {
                    e.stopPropagation()
                    handleExport(item.id)
                  }}
                />
                <Popconfirm
                  title={t(locale, 'workflows.deleteConfirm', {
                    n: deleteCounts[item.id] ?? 0,
                  })}
                  onConfirm={() => handleDelete(item.id)}
                  okText={t(locale, 'workflows.delete')}
                  cancelText={t(locale, 'common.cancel')}
                  onOpenChange={(open) => {
                    if (open) prefetchDeleteCount(item.id)
                  }}
                >
                  <Button
                    size="small"
                    danger
                    icon={<DeleteOutlined />}
                    onClick={(e) => e.stopPropagation()}
                  />
                </Popconfirm>
              </div>
            )
          })}
        </div>
      )}
    </div>
  )
}
