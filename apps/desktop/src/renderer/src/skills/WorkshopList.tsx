import { useCallback, useEffect, useState } from 'react'
import { App, Button, Empty, List, Space, Tag, Typography } from 'antd'
import { useSettings } from '../state/SettingsContext'
import { t } from '../i18n/i18n'

const { Text } = Typography

interface WorkshopItem {
  itemId: string
  title: string
  description?: string
  installed: boolean
  slug?: string
}

type IpcResult<T> = { ok: true; value: T } | { ok: false; message?: string; fatiaoCode?: string }

const api = (): Window['api'] => (window as unknown as Window).api

export default function WorkshopList(props: {
  kind: 'skill' | 'plugin'
  onInstalled?: () => void
}): JSX.Element {
  const { kind, onInstalled } = props
  const { message: msg } = App.useApp()
  const { settings } = useSettings()
  const { locale } = settings
  const [items, setItems] = useState<WorkshopItem[]>([])
  const [loading, setLoading] = useState(true)
  const [offline, setOffline] = useState(false)
  const [archUnsupported, setArchUnsupported] = useState(false)
  const [loadFailed, setLoadFailed] = useState(false)
  const [installingId, setInstallingId] = useState<string | null>(null)
  const [localInstalled, setLocalInstalled] = useState<Record<string, boolean>>({})

  useEffect(() => {
    let cancelled = false
    setItems([])
    setOffline(false)
    setArchUnsupported(false)
    setLoadFailed(false)
    setLocalInstalled({})
    setLoading(true)
    const load = async () => {
      try {
        const status = (await api().workshopStatus()) as IpcResult<{ available: boolean }>
        if (!status?.ok || !status.value?.available) {
          if (!cancelled) {
            if (!status?.ok && status?.fatiaoCode === 'E_STEAM_ARCH_UNSUPPORTED') {
              setArchUnsupported(true)
            } else {
              setOffline(true)
            }
          }
          return
        }
        const list = (await api().workshopList({
          tag: kind === 'skill' ? 'skill' : 'plugin',
        })) as IpcResult<{ available: boolean; items: WorkshopItem[] }>
        if (cancelled) return
        if (!list?.ok) {
          setLoadFailed(true)
          msg.error(list?.message || t(locale, 'workshop.loadError'))
          return
        }
        if (!list.value?.available) {
          setOffline(true)
          return
        }
        setItems(Array.isArray(list.value?.items) ? list.value.items : [])
      } catch {
        if (!cancelled) {
          setLoadFailed(true)
          msg.error(t(locale, 'workshop.loadError'))
        }
      } finally {
        if (!cancelled) setLoading(false)
      }
    }
    void load()
    return () => {
      cancelled = true
    }
  }, [kind, locale, msg])

  const handleInstall = useCallback(
    async (item: WorkshopItem, reinstall?: boolean) => {
      setInstallingId(item.itemId)
      try {
        const res = (await api().workshopInstall({
          itemId: item.itemId,
          kind,
          reinstall,
        })) as IpcResult<{ status: 'installed' | 'already_installed'; slug: string; itemId: string }>
        if (res?.ok) {
          setLocalInstalled((prev) => ({ ...prev, [item.itemId]: true }))
          if (res.value?.status === 'installed') onInstalled?.()
        } else {
          msg.error(res?.message || t(locale, 'workshop.error'))
        }
      } catch {
        msg.error(t(locale, 'workshop.error'))
      } finally {
        setInstallingId(null)
      }
    },
    [kind, locale, msg, onInstalled],
  )

  if (offline || archUnsupported) {
    return (
      <Empty
        description={
          t(locale, archUnsupported ? 'workshop.archUnsupported' : 'workshop.steamOffline')
        }
        style={{ marginTop: 40 }}
      />
    )
  }
  if (loadFailed) {
    return <Empty description={t(locale, 'workshop.loadError')} style={{ marginTop: 40 }} />
  }
  if (items.length === 0 && !loading) {
    return <Empty description={t(locale, 'workshop.empty')} style={{ marginTop: 40 }} />
  }
  return (
    <List
      loading={loading}
      dataSource={items}
      renderItem={(item) => {
        const installed = item.installed || localInstalled[item.itemId] === true
        const installing = installingId === item.itemId
        return (
          <List.Item
            actions={[
              installing ? (
                <Button key="installing" size="small" disabled>
                  {t(locale, 'workshop.installing')}
                </Button>
              ) : installed ? (
                <Space key="actions" size={8}>
                  <Tag style={{ marginInlineEnd: 0 }}>{t(locale, 'workshop.installed')}</Tag>
                  <Button key="reinstall" size="small" onClick={() => void handleInstall(item, true)}>
                    {t(locale, 'workshop.reinstall')}
                  </Button>
                </Space>
              ) : (
                <Button
                  key="install"
                  size="small"
                  type="primary"
                  onClick={() => void handleInstall(item)}
                >
                  {t(locale, 'workshop.install')}
                </Button>
              ),
            ]}
          >
            <List.Item.Meta
              title={<Text strong>{item.title}</Text>}
              description={
                <span className="ft-skill-desc" title={item.description || item.itemId}>
                  {item.description || item.itemId}
                </span>
              }
            />
          </List.Item>
        )
      }}
    />
  )
}
