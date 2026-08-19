import { useState, useCallback, useEffect } from 'react'
import { Button, List, Empty, Typography, App, Space, Switch, Popconfirm, Tabs, Collapse } from 'antd'
import { RollbackOutlined, DeleteOutlined } from '@ant-design/icons'
import { useSettings } from '../state/SettingsContext'
import { t } from '../i18n/i18n'

const { Text, Paragraph } = Typography

type HarnessEntryKind = 'prompt' | 'skill' | 'subagent'

interface HarnessEntries {
  prompt: HarnessEntry[]
  skill: HarnessEntry[]
  subagent: HarnessEntry[]
}

const api = (): Window['api'] => (window as unknown as Window).api

function formatDate(iso: string | null): string {
  if (!iso) return '—'
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return '—'
  return d.toLocaleString()
}

export default function EvolutionSection(): JSX.Element {
  const { message: msg } = App.useApp()
  const { settings, setAgentSelfImprove } = useSettings()
  const { locale } = settings
  const [statsValue, setStatsValue] = useState<HarnessStats | null>(null)
  const [entries, setEntries] = useState<HarnessEntries | null>(null)
  const [refinements, setRefinements] = useState<RefinementResult[]>([])
  const [loading, setLoading] = useState(false)
  const [loadFailed, setLoadFailed] = useState(false)
  const [rollingBack, setRollingBack] = useState(false)
  const [removing, setRemoving] = useState(false)

  // withRefinements=false skips the history fetch (cheap refresh after delete)
  const refresh = useCallback(
    async (withRefinements: boolean) => {
      setLoading(true)
      try {
        const [statsRes, entriesRes, refsRes] = await Promise.all([
          api().harnessStats(),
          api().harnessEntries(),
          withRefinements ? api().harnessRefinements(50) : Promise.resolve(null),
        ])
        if (!statsRes?.ok || !statsRes.value || !entriesRes?.ok || !entriesRes.value ||
            (withRefinements && (!refsRes?.ok || !refsRes.value))) {
          setLoadFailed(true)
          msg.error(
            statsRes?.message || entriesRes?.message || refsRes?.message ||
              t(locale, 'settings.evolution.loadError'),
          )
          return
        }
        setLoadFailed(false)
        setStatsValue(statsRes.value)
        setEntries(entriesRes.value)
        if (withRefinements && refsRes?.value) setRefinements(refsRes.value.refinements)
      } catch {
        setLoadFailed(true)
        msg.error(t(locale, 'settings.evolution.loadError'))
      } finally {
        setLoading(false)
      }
    },
    [locale],
  )

  useEffect(() => {
    void refresh(true)
  }, [refresh])

  const handleRollback = useCallback(
    async (refinementId: string) => {
      setRollingBack(true)
      try {
        const res = (await api().harnessRollback(refinementId)) as {
          ok: boolean
          message?: string
        }
        if (res?.ok) {
          msg.success(t(locale, 'settings.evolution.rollbackSuccess'))
          await refresh(true)
        } else {
          msg.error(res?.message || t(locale, 'settings.evolution.rollbackError'))
        }
      } catch {
        msg.error(t(locale, 'settings.evolution.rollbackError'))
      } finally {
        setRollingBack(false)
      }
    },
    [locale, refresh],
  )

  const handleRemove = useCallback(
    async (kind: HarnessEntryKind, id: string) => {
      setRemoving(true)
      try {
        const res = (await api().harnessRemove({ kind, id })) as {
          ok: boolean
          message?: string
        }
        if (res?.ok) {
          msg.success(t(locale, 'settings.evolution.removeSuccess'))
          await refresh(false)
        } else {
          msg.error(res?.message || t(locale, 'settings.evolution.removeError'))
        }
      } catch {
        msg.error(t(locale, 'settings.evolution.removeError'))
      } finally {
        setRemoving(false)
      }
    },
    [locale, refresh],
  )

  const stats =
    statsValue &&
    [
      { label: t(locale, 'settings.evolution.statPrompt'), value: statsValue.counts.prompt },
      { label: t(locale, 'settings.evolution.statSkill'), value: statsValue.counts.skill },
      { label: t(locale, 'settings.evolution.statSubagent'), value: statsValue.counts.subagent },
      { label: t(locale, 'settings.evolution.statTotalRefinements'), value: statsValue.totalRefinements },
    ]

  const renderEntryRow = (kind: HarnessEntryKind, entry: HarnessEntry): JSX.Element => (
    <List.Item
      key={entry.id}
      actions={[
        <Popconfirm
          key="remove"
          title={t(locale, 'settings.evolution.removeConfirm')}
          okText={t(locale, 'common.confirm')}
          cancelText={t(locale, 'common.cancel')}
          okType="danger"
          onConfirm={() => void handleRemove(kind, entry.id)}
          disabled={removing}
        >
          <Button
            size="small"
            type="text"
            danger
            icon={<DeleteOutlined />}
            disabled={removing}
            title={t(locale, 'settings.evolution.remove')}
            aria-label={t(locale, 'settings.evolution.remove')}
          />
        </Popconfirm>,
      ]}
    >
      <div style={{ width: '100%' }}>
        <Space size={8} wrap>
          <Text strong style={{ fontSize: 12 }}>
            {entry.title || entry.id}
          </Text>
          <Text type="secondary" style={{ fontSize: 12 }}>
            {formatDate(entry.updated_at)}
          </Text>
        </Space>
        <Paragraph
          style={{ marginTop: 4, marginBottom: 0 }}
          ellipsis={{ rows: 2, expandable: false }}
        >
          {entry.content}
        </Paragraph>
      </div>
    </List.Item>
  )

  const tabItems = (['prompt', 'skill', 'subagent'] as const).map((kind) => {
    const rows = entries?.[kind] ?? []
    return {
      key: kind,
      label: `${t(locale, `settings.evolution.tabs.${kind}`)} (${rows.length})`,
      children:
        rows.length === 0 && !loading ? (
          <Empty description={t(locale, 'settings.evolution.emptyEntries')} image={Empty.PRESENTED_IMAGE_SIMPLE} />
        ) : (
          <List
            size="small"
            loading={loading}
            dataSource={rows}
            renderItem={(entry) => renderEntryRow(kind, entry)}
          />
        ),
    }
  })

  return (
    <div>
      <div style={{ marginBottom: 16 }}>
        <div style={{ marginBottom: 8, fontSize: 13, color: 'var(--ft-text-secondary)' }}>
          {t(locale, 'settings.evolution.desc')}
        </div>
        <div style={{ marginBottom: 8, fontSize: 12, color: 'var(--ft-text-muted)' }}>
          {locale === 'zh'
            ? '记忆类改进归属「记忆」面板（MEMORY.md / USER.md / failures.md），不计入本页提示词/技能/小助理统计。'
            : 'Memory refinements belong to the Memory panel (MEMORY.md / USER.md / failures.md) and are not counted in the prompt/skill/subagent stats on this page.'}
        </div>
        <Space>
          <Switch
            checked={settings.agentSelfImprove === true}
            onChange={setAgentSelfImprove}
            aria-label={t(locale, 'settings.evolution.selfImprove')}
            title={t(locale, 'settings.evolution.selfImprove')}
          />
        </Space>
      </div>

      {stats && statsValue && (
        <div
          style={{
            marginBottom: 16,
            display: 'flex',
            flexWrap: 'wrap',
            gap: '8px 24px',
          }}
        >
          {stats.map((s) => (
            <div key={s.label} style={{ minWidth: 80 }}>
              <div style={{ fontSize: 12, color: 'var(--ft-text-muted)' }}>{s.label}</div>
              <div style={{ fontSize: 16, fontWeight: 500 }}>{s.value}</div>
            </div>
          ))}
        </div>
      )}

      <Text strong style={{ fontSize: 13 }}>
        {t(locale, 'settings.evolution.sectionCurrent')}
      </Text>
      <Tabs size="small" items={tabItems} style={{ marginTop: 4 }} />

      <Text strong style={{ fontSize: 13 }}>
        {t(locale, 'settings.evolution.sectionHistory')}
      </Text>
      <Collapse
        style={{ marginTop: 8 }}
        size="small"
        items={[
          {
            key: 'history',
            label: `${t(locale, 'settings.evolution.statTotalRefinements')} (${refinements.length})`,
            children:
              refinements.length === 0 && !loading ? (
                <Empty
                  description={t(locale, 'settings.evolution.empty')}
                  image={Empty.PRESENTED_IMAGE_SIMPLE}
                />
              ) : (
                <List
                  size="small"
                  loading={loading}
                  dataSource={refinements}
                  renderItem={(r) => (
                    <List.Item
                      key={r.id}
                      actions={[
                        <Popconfirm
                          key="rollback"
                          title={t(locale, 'settings.evolution.rollbackConfirm')}
                          okText={t(locale, 'common.confirm')}
                          cancelText={t(locale, 'common.cancel')}
                          okType="danger"
                          onConfirm={() => void handleRollback(r.id)}
                          disabled={rollingBack}
                        >
                          <Button
                            size="small"
                            type="text"
                            danger
                            icon={<RollbackOutlined />}
                            disabled={rollingBack}
                            title={t(locale, 'settings.evolution.rollback')}
                            aria-label={t(locale, 'settings.evolution.rollback')}
                          />
                        </Popconfirm>,
                      ]}
                    >
                      <div style={{ width: '100%' }}>
                        <Space size={8} wrap>
                          <Text strong style={{ fontSize: 12 }}>
                            {r.trigger}
                          </Text>
                          <Text type="secondary" style={{ fontSize: 12 }}>
                            {formatDate(r.created_at)}
                          </Text>
                        </Space>
                        {r.changes.length > 0 && (
                          <div style={{ marginTop: 4 }}>
                            <Text type="secondary" style={{ fontSize: 12 }}>
                              {r.changes.join('，')}
                            </Text>
                          </div>
                        )}
                        <Paragraph
                          style={{ marginTop: 4, marginBottom: 0 }}
                          ellipsis={{ rows: 2, expandable: false }}
                        >
                          {r.evidence || r.outcome}
                        </Paragraph>
                      </div>
                    </List.Item>
                  )}
                />
              ),
          },
        ]}
      />
      {loadFailed && statsValue === null && entries === null && refinements.length === 0 && !loading && (
        <Empty description={t(locale, 'settings.evolution.loadError')} />
      )}
    </div>
  )
}
