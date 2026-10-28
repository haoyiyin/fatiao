import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { pickLocalizedText } from '../i18n/localizedText'
import {
  getPluginLocaleVersion,
  hydratePluginCopy,
  subscribePluginLocaleTables,
} from './pluginLocaleText'
import { Button, Empty, Input, InputNumber, Select, Space, Switch, Typography, App } from 'antd'
import { ArrowLeftOutlined } from '@ant-design/icons'
import { useSettings } from '../state/SettingsContext'
import { t, type MessageKey } from '../i18n/i18n'
import { HostSlotOutlet, useSlotEntries } from '../slots/SlotHost'
import { loadFailureAction } from './pluginPane'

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
  labelEn?: string
  ui?: string
}

type PluginConfig = Record<string, string | number | boolean>

interface PluginDetail {
  pluginId: string
  name: string
  nameEn?: string
  description?: string
  descriptionEn?: string
  options: PluginOption[]
  config: PluginConfig
  slug?: string
}

interface ChromeState {
  defaults: Record<string, Record<string, boolean>>
  pins: Record<string, Record<string, boolean>>
}

/** Known pin seats → i18n label key. */
const SEAT_LABEL: Record<string, MessageKey> = {
  'shell.nav.item': 'plugins.pin.nav',
  'settings.tab': 'plugins.pin.settingsTab',
  'conversation.input.left': 'plugins.pin.at',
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
  onBack: onBackProp,
}: {
  pluginId: string
  onBack: () => void
}): JSX.Element {
  const { message: msg } = App.useApp()
  const { settings } = useSettings()
  const { locale } = settings
  const [detail, setDetail] = useState<PluginDetail | null>(null)
  const [values, setValues] = useState<PluginConfig>({})
  const [chrome, setChrome] = useState<ChromeState>({ defaults: {}, pins: {} })
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [loadFailed, setLoadFailed] = useState(false)
  const configSeats = useSlotEntries('plugin.config')

  const loadChrome = useCallback(async () => {
    try {
      const res = (await api().pluginsGetChrome()) as {
        ok: boolean
        value?: ChromeState
      }
      if (res?.ok && res.value) {
        setChrome({
          defaults: res.value.defaults ?? {},
          pins: res.value.pins ?? {},
        })
      }
    } catch {
      // chrome load failure is non-fatal; pin switches fall back to defaults
    }
  }, [])

  // A pack can disappear while this page is mounted (uninstall from another
  // window, or the row click that the uninstall Popconfirm bubbles into).
  // plugins:get then fails and the page would render "Failed to load settings"
  // forever; when plugins:list no longer carries the plugin, leave instead.
  //
  // `onBack` is always read through a ref: the parent (PluginsPanel) passes a
  // fresh `() => setSelectedId(null)` arrow on every render and AppShell re-renders
  // on every session-store change, so making it a dependency of `leaveIfGone` put
  // it into `load`'s dependency chain — the load effect then re-ran once per parent
  // commit, and because `load()` opens with `setLoading(true)` the no-config empty
  // state (gated on `!loading`) unmounted/remounted every frame: the #186-3
  // flicker, plus one `plugins:get` + `plugins:getChrome` IPC per frame. This
  // handler has a stable identity, so a parent re-render no longer reloads.
  const onBackRef = useRef(onBackProp)
  useEffect(() => {
    onBackRef.current = onBackProp
  }, [onBackProp])
  const onBack = useCallback(() => onBackRef.current(), [])
  const leaveIfGone = useCallback(async (): Promise<boolean> => {
    let listed: unknown = null
    try {
      listed = await api().pluginsList()
    } catch {
      listed = null
    }
    if (loadFailureAction(listed, pluginId) === 'back') {
      onBack()
      return true
    }
    return false
  }, [onBack, pluginId])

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
        if (await leaveIfGone()) return
        msg.error(res?.message || t(locale, 'plugins.configLoadError'))
        return
      }
      setLoadFailed(false)
      setDetail(res.value)
      setValues(seedValues(res.value))
      void loadChrome()
    } catch {
      setLoadFailed(true)
      if (await leaveIfGone()) return
      msg.error(t(locale, 'plugins.configLoadError'))
    } finally {
      setLoading(false)
    }
  }, [pluginId, locale, msg, leaveIfGone])

  useEffect(() => {
    void load()
  }, [load])

  const setVal = (key: string, v: string | number | boolean) => {
    setValues((prev) => ({ ...prev, [key]: v }))
  }

  const pinChecked = (slug: string, seat: string): boolean => {
    const explicit = chrome.pins[slug]?.[seat]
    if (typeof explicit === 'boolean') return explicit
    return chrome.defaults[slug]?.[seat] === true
  }

  const handleTogglePin = async (slug: string, seat: string, pinned: boolean) => {
    // Capture previous pin state before the optimistic flip so we can roll it
    // back if the API call fails.
    const prev = chrome.pins[slug]?.[seat]
    // optimistic local update
    setChrome((prevState) => ({
      ...prevState,
      pins: {
        ...prevState.pins,
        [slug]: { ...(prevState.pins[slug] ?? {}), [seat]: pinned },
      },
    }))
    const rollback = () => {
      setChrome((prevState) => ({
        ...prevState,
        pins: {
          ...prevState.pins,
          [slug]: { ...(prevState.pins[slug] ?? {}), [seat]: prev },
        },
      }))
    }
    try {
      const res = (await api().pluginsSetPin({ storageKey: slug, seat, pinned })) as {
        ok: boolean
        message?: string
      }
      if (!res?.ok) {
        rollback()
        msg.error(res?.message || t(locale, 'plugins.pin.saveError'))
      }
    } catch {
      rollback()
      msg.error(t(locale, 'plugins.pin.saveError'))
    }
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

  const slug = detail?.slug
  // Pack-declared copy for a locale the pack itself translates (ja/ko/ru/vi/ar/
  // es/zh-hant). The tables come from the plugin UI loader's existing
  // plugins:listLocales fetch, which may resolve after this page mounted.
  useSyncExternalStore(subscribePluginLocaleTables, getPluginLocaleVersion)
  // Pack-declared header copy: a pack that translates its own name in
  // <pack>/locales.json (agents ships "nav.title": "エージェント" for ja) supplies
  // both language slots here, so the pickLocalizedText calls below return the
  // pack string rather than the manifest's English name. A pack with no table
  // for this locale leaves the detail object untouched — today's behaviour.
  const shown = detail ? hydratePluginCopy(detail, locale) : detail
  const hasConfigSeat = !!slug && configSeats.some((e) => e.id === slug)
  const hasManifestPins = !!slug && Object.keys(chrome.defaults[slug] ?? {}).length > 0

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
            {pickLocalizedText(locale, shown?.name, shown?.nameEn) ||
              t(locale, 'plugins.configTitle')}
          </Text>
        </Space>
        {detail && detail.options.length > 0 && !hasConfigSeat ? (
          <Button type="primary" size="small" loading={saving} onClick={() => void handleSave()}>
            {t(locale, 'plugins.configSave')}
          </Button>
        ) : null}
      </div>
      <div className="ft-skills-body" style={{ padding: '12px 16px' }}>
        {loadFailed && !detail && !loading ? (
          <Empty description={t(locale, 'plugins.configLoadError')} style={{ marginTop: 40 }} />
        ) : detail && detail.options.length === 0 && !hasConfigSeat && !hasManifestPins && !loading ? (
          <Space direction="vertical" size={12} style={{ width: '100%' }}>
            {pickLocalizedText(locale, shown?.description, shown?.descriptionEn) ? (
              <Text type="secondary">
                {pickLocalizedText(locale, shown?.description, shown?.descriptionEn)}
              </Text>
            ) : null}
            <Empty description={t(locale, 'plugins.configEmpty')} style={{ marginTop: 8 }} />
          </Space>
        ) : (
          <>
            <Space direction="vertical" size={16} style={{ width: '100%' }}>
            {shown && pickLocalizedText(locale, shown.description, shown.descriptionEn) ? (
              <Text type="secondary">
                {pickLocalizedText(locale, shown.description, shown.descriptionEn)}
              </Text>
            ) : null}
            {slug && Object.keys(chrome.defaults[slug] ?? {}).length > 0 ? (
              <div>
                <Text strong style={{ fontSize: 13 }}>
                  {t(locale, 'plugins.pin.section')}
                </Text>
                <Space direction="vertical" size={8} style={{ width: '100%', marginTop: 8 }}>
                  {Object.keys(chrome.defaults[slug] ?? {}).map((seat) => (
                    <div
                      key={seat}
                      style={{
                        display: 'flex',
                        justifyContent: 'space-between',
                        alignItems: 'center',
                        gap: 12,
                      }}
                    >
                      <Text>{t(locale, SEAT_LABEL[seat] ?? 'plugins.pin.section')}</Text>
                      <Switch
                        checked={pinChecked(detail.slug as string, seat)}
                        onChange={(on) => void handleTogglePin(detail.slug as string, seat, on)}
                      />
                    </div>
                  ))}
                </Space>
              </div>
            ) : null}
            {!hasConfigSeat && detail?.options.map((opt) => (
              <div key={opt.key}>
                <div style={{ marginBottom: 4 }}>
                  <Text>
                    {pickLocalizedText(locale, opt.label, opt.labelEn)}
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
                  opt.ui === 'textarea' ? (
                    <Input.TextArea
                      value={String(values[opt.key] ?? '')}
                      onChange={(e) => setVal(opt.key, e.target.value)}
                      autoSize={{ minRows: 8, maxRows: 20 }}
                    />
                  ) : (
                    <Input
                      value={String(values[opt.key] ?? '')}
                      onChange={(e) => setVal(opt.key, e.target.value)}
                    />
                  )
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
          </Space>          {detail?.slug ? (
            <HostSlotOutlet name="plugin.config" opts={{ filterId: detail.slug }} />
          ) : null}
        </>
      )}
      </div>
    </div>
  )
}
