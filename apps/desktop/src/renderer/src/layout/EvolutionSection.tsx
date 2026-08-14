import { useState, useCallback, useEffect } from 'react'
import { Button, List, Empty, Typography, App, Space, Switch, Popconfirm } from 'antd'
import { RollbackOutlined } from '@ant-design/icons'
import { useSettings } from '../state/SettingsContext'
import { t } from '../i18n/i18n'

const { Text, Paragraph } = Typography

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
  const [refinements, setRefinements] = useState<RefinementResult[]>([])
  const [loading, setLoading] = useState(false)
  const [loadFailed, setLoadFailed] = useState(false)
  const [rollingBack, setRollingBack] = useState(false)

  const refresh = useCallback(async () => {
    setLoading(true)
    try {
      const [statsRes, refsRes] = await Promise.all([
        api().harnessStats(),
        api().harnessRefinements(50),
      ])
      if (!statsRes?.ok || !statsRes.value || !refsRes?.ok || !refsRes.value) {
        setLoadFailed(true)
        msg.error(statsRes?.message || refsRes?.message || t(locale, 'settings.evolution.loadError'))
        return
      }
      setLoadFailed(false)
      setStatsValue(statsRes.value)
      setRefinements(refsRes.value.refinements)
    } catch {
      setLoadFailed(true)
      msg.error(t(locale, 'settings.evolution.loadError'))
    } finally {
      setLoading(false)
    }
  }, [locale])

  useEffect(() => {
    void refresh()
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
          await refresh()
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

  const stats =
    statsValue &&
    [
      { label: t(locale, 'settings.evolution.statPrompt'), value: statsValue.counts.prompt },
      { label: t(locale, 'settings.evolution.statSkill'), value: statsValue.counts.skill },
      { label: t(locale, 'settings.evolution.statSubagent'), value: statsValue.counts.subagent },
      { label: t(locale, 'settings.evolution.statMemory'), value: statsValue.counts.memory },
      { label: t(locale, 'settings.evolution.statCustomSkills'), value: statsValue.customSkills },
      { label: t(locale, 'settings.evolution.statTotalRefinements'), value: statsValue.totalRefinements },
    ]

  return (
    <div>
      <div style={{ marginBottom: 24 }}>
        <div style={{ marginBottom: 8, fontSize: 13, color: 'var(--ft-text-secondary)' }}>
          {t(locale, 'settings.evolution.desc')}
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
          <div>
            <div style={{ fontSize: 12, color: 'var(--ft-text-muted)' }}>
              {t(locale, 'settings.evolution.statLastRefinement')}
            </div>
            <div style={{ fontSize: 14 }}>{formatDate(statsValue.lastRefinementAt)}</div>
          </div>
        </div>
      )}

      {loadFailed && refinements.length === 0 && !loading ? (
        <Empty description={t(locale, 'settings.evolution.loadError')} />
      ) : refinements.length === 0 && !loading ? (
        <Empty description={t(locale, 'settings.evolution.empty')} />
      ) : (
        <List
          size="small"
          loading={loading}
          dataSource={refinements.map((r) => ({ key: r.id, kind: 'refinement' as const, r }))}
          renderItem={(row) => (
            <List.Item
              key={row.key}
              actions={[
                <Popconfirm
                  key="rollback"
                  title={t(locale, 'settings.evolution.rollbackConfirm')}
                  okText={t(locale, 'common.confirm')}
                  cancelText={t(locale, 'common.cancel')}
                  okType="danger"
                  onConfirm={() => void handleRollback(row.r.id)}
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
                    {row.r.trigger}
                  </Text>
                  <Text type="secondary" style={{ fontSize: 12 }}>
                    {formatDate(row.r.created_at)}
                  </Text>
                </Space>
                {row.r.changes.length > 0 && (
                  <div style={{ marginTop: 4 }}>
                    <Text type="secondary" style={{ fontSize: 12 }}>
                      {row.r.changes.join('，')}
                    </Text>
                  </div>
                )}
                <Paragraph
                  style={{ marginTop: 4, marginBottom: 0 }}
                  ellipsis={{ rows: 2, expandable: false }}
                >
                  {row.r.evidence || row.r.outcome}
                </Paragraph>
              </div>
            </List.Item>
          )}
        />
      )}
    </div>
  )
}
