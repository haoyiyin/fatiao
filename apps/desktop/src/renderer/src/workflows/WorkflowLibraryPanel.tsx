import { useState, useCallback, useEffect, useMemo } from 'react'
import { Button, Empty, Typography, Popconfirm, message } from 'antd'
import { DeleteOutlined } from '@ant-design/icons'
import { useSettings } from '../state/SettingsContext'
import { useSession } from '../state/SessionContext'
import { t } from '../i18n/i18n'

const { Text } = Typography

// ── Types ──

interface WorkflowSummary {
  id: string
  title: string
  updatedAt: number
  sessionId?: string | null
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

// ── Component ──

export default function WorkflowLibraryPanel({
  selectedId,
  onSelect,
  onNavigateToChat,
}: Props): JSX.Element {
  const { settings } = useSettings()
  const { locale } = settings
  const { store, dispatch } = useSession()
  const [items, setItems] = useState<WorkflowSummary[]>([])
  const [loading, setLoading] = useState(false)
  const [deleteCounts, setDeleteCounts] = useState<Record<string, number>>({})

  // Live task ids only — deleted chats must not show 关联任务
  const liveSessionIds = useMemo(
    () => new Set(store.sessions.map((s) => s.id)),
    [store.sessions],
  )

  const refresh = useCallback(async () => {
    setLoading(true)
    const list = await loadWorkflowList()
    // defensive client sort: newest first
    list.sort((a, b) => b.updatedAt - a.updatedAt)
    setItems(list)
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
        message.success(t(locale, 'workflows.deleteSuccess'))
        if (id === selectedId) onSelect?.(null)
      }
    },
    [locale, selectedId, onSelect],
  )

  const prefetchDeleteCount = useCallback(async (id: string) => {
    const n = await countLinkedAutomations(id)
    setDeleteCounts((prev) => ({ ...prev, [id]: n }))
  }, [])

  const openBoundSession = useCallback(
    (sessionId: string, workflowId: string) => {
      let target = store.sessions.find((s) => s.id === sessionId) ?? null
      if (!target && workflowId) {
        target = store.sessions.find((s) => s.workflowId === workflowId) ?? null
      }
      if (!target) {
        message.warning(t(locale, 'workflows.boundSessionMissing'))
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
