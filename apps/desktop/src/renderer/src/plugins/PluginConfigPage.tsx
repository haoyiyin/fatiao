import { useCallback, useEffect, useState } from 'react'
import { Button, Empty, Input, InputNumber, Select, Space, Switch, Typography, App } from 'antd'
import { ArrowLeftOutlined } from '@ant-design/icons'
import { useSettings } from '../state/SettingsContext'
import { t } from '../i18n/i18n'

const { Text } = Typography

type OptionType = 'string' | 'password' | 'number' | 'boolean' | 'select'

interface PluginOption {
  key: string
  label: string
  type: OptionType
  description?: string
  required?: boolean
  default?: string | number | boolean
  choices?: string[]
}

type PluginConfig = Record<string, string | number | boolean>

interface PluginDetail {
  pluginId: string
  name: string
  description?: string
  options: PluginOption[]
  config: PluginConfig
}

const api = (): Window['api'] => (window as unknown as Window).api

function seedValues(detail: PluginDetail): PluginConfig {
  const next: PluginConfig = {}
  for (const opt of detail.options) {
    if (detail.config[opt.key] !== undefined) next[opt.key] = detail.config[opt.key]
    else if (opt.default !== undefined) next[opt.key] = opt.default
    else if (opt.type === 'boolean') next[opt.key] = false
    else if (opt.type === 'number') next[opt.key] = 0
    else next[opt.key] = ''
  }
  return next
}

export default function PluginConfigPage({
  pluginId,
  onBack,
}: {
  pluginId: string
  onBack: () => void
}): JSX.Element {
  const { message: msg } = App.useApp()
  const { settings } = useSettings()
  const { locale } = settings
  const [detail, setDetail] = useState<PluginDetail | null>(null)
  const [values, setValues] = useState<PluginConfig>({})
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [loadFailed, setLoadFailed] = useState(false)

  const load = useCallback(async () => {
    setLoading(true)
    try {
      const res = (await api().pluginsGet({ pluginId })) as {
        ok: boolean
        value?: PluginDetail
        message?: string
      }
      if (!res?.ok || !res.value) {
        setLoadFailed(true)
        msg.error(res?.message || t(locale, 'plugins.configLoadError'))
        return
      }
      setLoadFailed(false)
      setDetail(res.value)
      setValues(seedValues(res.value))
    } catch {
      setLoadFailed(true)
      msg.error(t(locale, 'plugins.configLoadError'))
    } finally {
      setLoading(false)
    }
  }, [pluginId, locale, msg])

  useEffect(() => {
    void load()
  }, [load])

  const setVal = (key: string, v: string | number | boolean) => {
    setValues((prev) => ({ ...prev, [key]: v }))
  }

  const handleSave = async () => {
    if (!detail) return
    for (const opt of detail.options) {
      if (!opt.required) continue
      const v = values[opt.key]
      if (v === undefined || v === '') {
        msg.error(`${opt.label}: ${t(locale, 'plugins.configRequired')}`)
        return
      }
    }
    setSaving(true)
    try {
      const res = (await api().pluginsSetConfig({ pluginId, config: values })) as {
        ok: boolean
        value?: PluginDetail
        message?: string
      }
      if (!res?.ok || !res.value) {
        msg.error(res?.message || t(locale, 'plugins.configSaveError'))
        return
      }
      setDetail(res.value)
      setValues(seedValues(res.value))
      msg.success(t(locale, 'plugins.configSaved'))
    } catch {
      msg.error(t(locale, 'plugins.configSaveError'))
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="ft-auto-panel ft-skills-panel">
      <div className="ft-skills-header">
        <Space size={8}>
          <Button
            type="text"
            size="small"
            icon={<ArrowLeftOutlined />}
            onClick={onBack}
            aria-label={t(locale, 'plugins.configBack')}
            title={t(locale, 'plugins.configBack')}
          />
          <Text strong style={{ fontSize: 14, color: 'var(--ft-text-title)' }}>
            {detail?.name || t(locale, 'plugins.configTitle')}
          </Text>
        </Space>
        {detail && detail.options.length > 0 ? (
          <Button type="primary" size="small" loading={saving} onClick={() => void handleSave()}>
            {t(locale, 'plugins.configSave')}
          </Button>
        ) : null}
      </div>
      <div className="ft-skills-body" style={{ padding: '12px 16px' }}>
        {loadFailed && !detail && !loading ? (
          <Empty description={t(locale, 'plugins.configLoadError')} style={{ marginTop: 40 }} />
        ) : detail && detail.options.length === 0 && !loading ? (
          <Empty description={t(locale, 'plugins.configEmpty')} style={{ marginTop: 40 }} />
        ) : (
          <Space direction="vertical" size={16} style={{ width: '100%' }}>
            {detail?.description ? (
              <Text type="secondary">{detail.description}</Text>
            ) : null}
            {detail?.options.map((opt) => (
              <div key={opt.key}>
                <div style={{ marginBottom: 4 }}>
                  <Text>
                    {opt.label}
                    {opt.required ? ' *' : ''}
                  </Text>
                </div>
                {opt.type === 'password' ? (
                  <Input.Password
                    value={String(values[opt.key] ?? '')}
                    onChange={(e) => setVal(opt.key, e.target.value)}
                    autoComplete="off"
                  />
                ) : opt.type === 'number' ? (
                  <InputNumber
                    style={{ width: '100%' }}
                    value={typeof values[opt.key] === 'number' ? (values[opt.key] as number) : undefined}
                    onChange={(n) => setVal(opt.key, typeof n === 'number' ? n : 0)}
                  />
                ) : opt.type === 'boolean' ? (
                  <Switch
                    checked={values[opt.key] === true}
                    onChange={(on) => setVal(opt.key, on)}
                  />
                ) : opt.type === 'select' ? (
                  <Select
                    style={{ width: '100%' }}
                    options={(opt.choices ?? []).map((c) => ({ label: c, value: c }))}
                    value={typeof values[opt.key] === 'string' && values[opt.key] !== '' ? String(values[opt.key]) : undefined}
                    onChange={(v) => setVal(opt.key, String(v))}
                  />
                ) : (
                  <Input
                    value={String(values[opt.key] ?? '')}
                    onChange={(e) => setVal(opt.key, e.target.value)}
                  />
                )}
                {opt.description ? (
                  <div>
                    <Text type="secondary" style={{ fontSize: 12 }}>
                      {opt.description}
                    </Text>
                  </div>
                ) : null}
              </div>
            ))}
          </Space>
        )}
      </div>
    </div>
  )
}
