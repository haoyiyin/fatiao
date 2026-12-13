import { useCallback, useEffect, useRef, useState } from 'react'
import { Alert, App, Button, Empty, List, Space, Tag, Typography } from 'antd'
import { useSettings } from '../state/SettingsContext'
import { t } from '../i18n/i18n'

// #266 — host-integrated packs: never offer them as installable Marketplace rows.
// Mirrors `main/bots/types.ts#HOST_INTEGRATED_PLUGIN_SLUGS`.
const HOST_INTEGRATED_PLUGIN_SLUGS = new Set(['memory', 'automation'])
import { ListPager, ListSearch, useListQuery } from './ListControls'

const { Text } = Typography

interface WorkshopItem {
  itemId: string
  title: string
  description?: string
  installed: boolean
  subscribed?: boolean
  slug?: string
}

type IpcResult<T> = { ok: true; value: T } | { ok: false; message?: string; fatiaoCode?: string; agreementUrl?: string }

const api = (): Window['api'] => (window as unknown as Window).api

const AGREEMENT_URL = 'https://steamcommunity.com/sharedfiles/workshoplegalagreement'
// External Steam Store page for Fatiao itself. Used only when Steam is not
// running/logged in, so the offline notice offers a way to install/launch it.
export const FATIAO_STEAM_STORE_URL = 'https://store.steampowered.com/app/1416190'
const autoOpenedAgreementUrls = new Set<string>()

// Optimistic overrides that survive WorkshopList remount (Segmented tab switch / sidebar nav).
// WorkshopList is conditionally mounted, so per-instance state is lost on switch.
// Track concurrent busy operations with Set instead of single busyId.
// The Set itself is not reactive; a tiny pub-sub makes every mounted list (and a
// remounted list on tab switch) re-render when an in-flight op starts/finishes.
const busyIds = new Set<string>()
const busySubscribers = new Set<(ids: Set<string>) => void>()
function notifyBusyChange(): void {
  const snapshot = new Set(busyIds)
  for (const subscriber of busySubscribers) subscriber(snapshot)
}
const persistedUnsubscribed: Record<string, boolean> = Object.create(null)
const persistedInstalled: Record<string, boolean> = Object.create(null)

// #266 — Steam paid entitlement cache at module scope. Switching Skills/Plugins/Bots tabs
// never flickers the banner. null = not yet probed; true = paid; false = free/family-shared/free-weekend.
let entitledCache: boolean | null = null

export default function WorkshopList(props: {
  kind: 'skill' | 'plugin' | 'bot'
  refreshKey?: number
  agreementNeeded?: boolean
  agreementUrl?: string
  onAgreementHandled?: () => void
  onInstalled?: (slug?: string) => void
}): JSX.Element {
  const { kind, refreshKey, agreementNeeded, agreementUrl, onAgreementHandled, onInstalled } = props
  const { message: msg } = App.useApp()
  const { settings } = useSettings()
  const { locale } = settings
  const [items, setItems] = useState<WorkshopItem[]>([])
  // Lazy workshop query: the first page renders immediately and the remaining
  // pages merge in the background — re-fetch while hasMore stays true.
  const [hasMore, setHasMore] = useState(false)
  const [query, setQuery] = useState('')
  const [loading, setLoading] = useState(true)
  const [offline, setOffline] = useState(false)
  const [archUnsupported, setArchUnsupported] = useState(false)
  const [helperMissing, setHelperMissing] = useState(false)
  const [helperMissingDev, setHelperMissingDev] = useState(false)
  const [loadFailed, setLoadFailed] = useState(false)
  const [localInstalled, setLocalInstalled] = useState<Record<string, boolean>>(() => ({ ...persistedInstalled }))
  const [localUnsubscribed, setLocalUnsubscribed] = useState<Record<string, boolean>>(() => ({ ...persistedUnsubscribed }))
  const localUnsubscribedRef = useRef<Record<string, boolean>>({ ...persistedUnsubscribed })
  // Keep ref + module persistence in sync for loadList (memoised) and remount.
  // Handlers also mutate both synchronously before refresh() so the next fetch
  // sees the override without waiting for the effect to flush.
  useEffect(() => {
    localUnsubscribedRef.current = localUnsubscribed
    for (const k of Object.keys(persistedUnsubscribed)) delete persistedUnsubscribed[k]
    for (const [k, v] of Object.entries(localUnsubscribed)) if (v) persistedUnsubscribed[k] = true
  }, [localUnsubscribed])
  useEffect(() => {
    for (const k of Object.keys(persistedInstalled)) delete persistedInstalled[k]
    for (const [k, v] of Object.entries(localInstalled)) if (v) persistedInstalled[k] = true
  }, [localInstalled])
  const [localAgreement, setLocalAgreement] = useState(false)
  const [localAgreementUrl, setLocalAgreementUrl] = useState<string | undefined>(undefined)
  const { page, setPage, pageItems, filtered, total } = useListQuery(items, query)
  const didSyncRef = useRef(false)
  const autoOpenedRef = useRef(false)
  const [entitled, setEntitled] = useState<boolean | null>(() => entitledCache)
  const [, setBusyTick] = useState(0)

  useEffect(() => {
    const subscriber = (): void => setBusyTick((n) => n + 1)
    busySubscribers.add(subscriber)
    subscriber()
    return () => {
      busySubscribers.delete(subscriber)
    }
  }, [])

  const showAgreement = Boolean(agreementNeeded || localAgreement)
  const activeAgreementUrl = agreementUrl || localAgreementUrl || AGREEMENT_URL

  const openAgreement = useCallback(async (): Promise<boolean> => {
    const url = activeAgreementUrl
    try {
      await api().workshopOpenExternal({ url })
      msg.info(t(locale, 'workshop.agreementHint'))
      msg.info(t(locale, 'workshop.agreementRestartHint'))
      return true
    } catch {
      msg.error(t(locale, 'workshop.agreementOpenFailed'))
      return false
    }
  }, [activeAgreementUrl, locale, msg])

  const openSteamStore = useCallback(async (): Promise<void> => {
    try {
      const res = (await api().workshopOpenExternal({ url: FATIAO_STEAM_STORE_URL })) as IpcResult<null>
      if (!res?.ok) msg.error(t(locale, 'workshop.steamStoreOpenFailed'))
    } catch {
      msg.error(t(locale, 'workshop.steamStoreOpenFailed'))
    }
  }, [locale, msg])

  useEffect(() => {
    if (!showAgreement) {
      autoOpenedRef.current = false
      return
    }
    if (autoOpenedRef.current) return
    if (autoOpenedAgreementUrls.has(activeAgreementUrl)) return
    autoOpenedRef.current = true
    void openAgreement().then((ok) => {
      if (ok) autoOpenedAgreementUrls.add(activeAgreementUrl)
    })
  }, [showAgreement, openAgreement, activeAgreementUrl])

  // Probe Steam entitlement once on mount; re-probe when switching tabs to catch Steam start.
  useEffect(() => {
    if (entitledCache === true) return
    if (typeof api().steamProfile !== 'function') {
      setEntitled(false)
      return
    }
    let cancelled = false
    api().steamProfile?.().then((raw: unknown) => {
      if (cancelled) return
      const res = raw as { ok?: boolean; value?: { entitled?: boolean }; entitled?: boolean } | null | undefined
      const val = res?.ok ? Boolean(res?.value?.entitled) : Boolean(res?.entitled)
      if (!cancelled) setEntitled(val)
      if (val === true) entitledCache = true
    }).catch(() => {
      if (!cancelled) setEntitled(false)
    })
    return () => { cancelled = true }
  }, [])

  const handleAgreementClose = useCallback(() => {
    setLocalAgreement(false)
    setLocalAgreementUrl(undefined)
    onAgreementHandled?.()
  }, [onAgreementHandled])

  const loadList = useCallback(async (cancelledRef: { current: boolean }, opts?: { silent?: boolean }) => {
    setOffline(false)
    setArchUnsupported(false)
    setHelperMissing(false)
    setHelperMissingDev(false)
    setLoadFailed(false)
    // Do not wipe localInstalled/localUnsubscribed here — they are optimistic
    // overrides that must survive refresh() after subscribe/unsubscribe. Only
    // clear them when the fresh Steam truth contradicts them (below).
    // A background follow-up (silent) must not flash the list spinner.
    if (!opts?.silent) setLoading(true)
    try {
      const status = (await api().workshopStatus()) as IpcResult<{ available: boolean }>
      if (!status?.ok || !status.value?.available) {
        if (!cancelledRef.current) {
          setHasMore(false)
          if (
            !status?.ok &&
            (status?.fatiaoCode === 'E_STEAM_HELPER_MISSING' ||
              status?.fatiaoCode === 'E_STEAM_HELPER_MISSING_DEV')
          ) {
            setHelperMissing(true)
            setHelperMissingDev(status.fatiaoCode === 'E_STEAM_HELPER_MISSING_DEV')
          } else if (
            !status?.ok &&
            (status?.fatiaoCode === 'E_STEAM_HELPER_CRASHED' ||
              status?.fatiaoCode === 'E_STEAM_ARCH_UNSUPPORTED')
          ) {
            setArchUnsupported(true)
          } else {
            setOffline(true)
          }
        }
        return
      }
      // Opportunistic sync once per mount cycle — no polling, just one steal
      // of Steam's already-downloaded subscribed content into SoR.
      if (!didSyncRef.current) {
        didSyncRef.current = true
        try {
          await api().workshopSync()
        } catch {
          // best-effort
        }
      }
      const list = (await api().workshopList({
        tag: kind,
      })) as IpcResult<{ available: boolean; items: WorkshopItem[]; hasMore?: boolean }>
      if (cancelledRef.current) return
      if (!list?.ok) {
        setLoadFailed(true)
        setHasMore(false)
        msg.error(list?.message || t(locale, 'workshop.loadError'))
        return
      }
      if (!list.value?.available) {
        setOffline(true)
        setHasMore(false)
        return
      }
      const rawItems: WorkshopItem[] = (Array.isArray(list.value?.items) ? list.value.items : []).filter(
        // #266 — Memory/Automation are host capabilities; never offer them as
        // installable packs (or let a stale catalog entry resurrect the rail).
        (it) => kind !== 'plugin' || !it.slug || !HOST_INTEGRATED_PLUGIN_SLUGS.has(it.slug),
      )
      const overrides = localUnsubscribedRef.current
      const hasOverrides = Object.keys(overrides).length > 0
      const patched = hasOverrides
        ? rawItems.map((it) => (overrides[it.itemId] ? { ...it, subscribed: false, installed: false } : it))
        : rawItems
      setItems(patched)
      setHasMore(list.value?.hasMore === true)
      // Reconcile optimistic maps against fresh Steam truth.
      // Keep the override while Steam still reports subscribed=true; clear once Steam confirms.
      if (hasOverrides) {
        const stillSubscribed = new Set(rawItems.filter((it) => it.subscribed).map((it) => it.itemId))
        const next: Record<string, boolean> = {}
        let changed = false
        for (const id of Object.keys(overrides)) {
          if (stillSubscribed.has(id)) {
            next[id] = true
          } else {
            changed = true
          }
        }
        // Also drop any localUnsubscribed ids that are no longer in stillSubscribed but not in ref (defensive)
        if (Object.keys(overrides).length !== Object.keys(next).length) changed = true
        if (changed) {
          localUnsubscribedRef.current = next
          for (const k of Object.keys(persistedUnsubscribed)) delete persistedUnsubscribed[k]
          for (const [k, v] of Object.entries(next)) if (v) persistedUnsubscribed[k] = true
          setLocalUnsubscribed(next)
        }
      }
      // localInstalled is only an optimistic "just subscribed" flag — once
      // Steam confirms subscribed=true we can drop it; keep it only for ids
      // still not confirmed.
      setLocalInstalled((prev) => {
        if (Object.keys(prev).length === 0) return prev
        const subscribedIds = new Set(rawItems.filter((it) => it.subscribed).map((it) => it.itemId))
        let changed = false
        const next = { ...prev }
        for (const id of Object.keys(prev)) {
          if (subscribedIds.has(id)) {
            delete next[id]
            changed = true
          }
        }
        return changed ? next : prev
      })
    } catch {
      if (!cancelledRef.current) {
        setLoadFailed(true)
        msg.error(t(locale, 'workshop.loadError'))
      }
    } finally {
      if (!cancelledRef.current) setLoading(false)
    }
  }, [kind, locale, msg])

  useEffect(() => {
    const ref = { current: false }
    void loadList(ref)
    return () => {
      ref.current = true
    }
  }, [loadList, refreshKey])

  const refresh = useCallback(async () => {
    const ref = { current: false }
    await loadList(ref)
  }, [loadList])

  // Follow the background page fill: each silent re-fetch returns more rows
  // until the main process reports hasMore=false. Capped so a Steam hiccup
  // cannot turn this into an endless timer.
  const followUpsRef = useRef(0)
  useEffect(() => {
    if (!hasMore || loading) return
    if (followUpsRef.current >= 6) return
    const id = setTimeout(() => {
      followUpsRef.current += 1
      const ref = { current: false }
      void loadList(ref, { silent: true })
    }, 1500)
    return () => clearTimeout(id)
  }, [hasMore, loading, loadList])

  const handleSubscribe = useCallback(
    async (item: WorkshopItem) => {
      busyIds.add(item.itemId)
      notifyBusyChange()
      try {
        const res = (await api().workshopInstall({
          itemId: item.itemId,
          kind,
        })) as IpcResult<{
          status: 'installed' | 'already_installed' | 'downloading'
          slug?: string
          itemId: string
        }>
        if (res?.ok) {
          persistedInstalled[item.itemId] = true
          setLocalInstalled((prev) => ({ ...prev, [item.itemId]: true }))
          // Sync ref + persisted before refresh() so loadList's patch sees the cleared override immediately
          const nextUnsub = { ...localUnsubscribedRef.current }
          if (item.itemId in nextUnsub) {
            delete nextUnsub[item.itemId]
            localUnsubscribedRef.current = nextUnsub
            delete persistedUnsubscribed[item.itemId]
          }
          setLocalUnsubscribed((prev) => {
            if (!(item.itemId in prev)) return prev
            const next = { ...prev }
            delete next[item.itemId]
            return next
          })
          // Optimistic: show subscribed immediately without waiting for Steam state flip
          setItems((prev) =>
            prev.map((it) => (it.itemId === item.itemId ? { ...it, subscribed: true } : it)),
          )
          if (res.value?.status === 'downloading') {
            msg.info(t(locale, 'workshop.downloading'))
          } else if (kind === 'bot') {
            msg.success(t(locale, 'workshop.botSubscribed'))
            onInstalled?.(res.value?.slug)
          } else if (res.value?.status === 'installed') {
            onInstalled?.(res.value?.slug)
          }
          await refresh()
        } else {
          msg.error(res?.message || t(locale, 'workshop.error'))
        }
      } catch {
        msg.error(t(locale, 'workshop.error'))
      } finally {
        busyIds.delete(item.itemId)
        notifyBusyChange()
      }
    },
    [kind, locale, msg, onInstalled, refresh],
  )

  const handleUnsubscribe = useCallback(
    async (item: WorkshopItem) => {
      busyIds.add(item.itemId)
      notifyBusyChange()
      try {
        const res = (await api().workshopUnsubscribe({
          itemId: item.itemId,
          kind,
        })) as IpcResult<{ status: string }>
        if (res?.ok) {
          delete persistedInstalled[item.itemId]
          setLocalInstalled((prev) => {
            if (!(item.itemId in prev)) return prev
            const next = { ...prev }
            delete next[item.itemId]
            return next
          })
          // Sync ref + persisted before refresh() so loadList's patch masks stale Steam state immediately
          persistedUnsubscribed[item.itemId] = true
          localUnsubscribedRef.current = { ...localUnsubscribedRef.current, [item.itemId]: true }
          setLocalUnsubscribed((prev) => ({ ...prev, [item.itemId]: true }))
          // Optimistic: flip to unsubscribed immediately — refresh() may still
          // see stale Steam state (async unsubscribe / offline), so we keep the
          // override until Steam confirms.
          setItems((prev) =>
            prev.map((it) =>
              it.itemId === item.itemId ? { ...it, subscribed: false, installed: false } : it,
            ),
          )
          if (kind === 'bot') {
            msg.success(t(locale, 'workshop.botUnsubscribed'))
          } else {
            msg.success(t(locale, 'workshop.unsubscribed'))
            onInstalled?.()
          }
          await refresh()
        } else {
          msg.error(res?.message || t(locale, 'workshop.unsubscribeError'))
        }
      } catch (e: unknown) {
        msg.error((e as { message?: string })?.message || t(locale, 'workshop.unsubscribeError'))
      } finally {
        busyIds.delete(item.itemId)
        notifyBusyChange()
      }
    },
    [kind, locale, msg, onInstalled, refresh],
  )

  const agreementAlert = showAgreement ? (
    <Alert
      type="warning"
      showIcon
      closable
      onClose={handleAgreementClose}
      style={{ marginBottom: 12 }}
      message={t(locale, 'workshop.agreementBanner')}
      description={
        <Button type="link" size="small" onClick={() => void openAgreement()} style={{ padding: 0 }}>
          {t(locale, 'workshop.agreementAction')}
        </Button>
      }
    />
  ) : null

  // Product rule: the market is a full-version feature; the free build can only
  // upload. Entitlement gating prevents flicker across tab switches.
  const freeNotice = entitled === false
    ? <Alert type="info" showIcon style={{ marginBottom: 12 }} message={t(locale, 'workshop.freeNotice')} />
    : null

  if (offline || archUnsupported || helperMissing) {
    return (
      <>
        {agreementAlert}
        {freeNotice}
        <Empty
          description={
            t(
              locale,
              helperMissing
                ? helperMissingDev
                  ? 'workshop.helperMissingDev'
                  : 'workshop.helperMissing'
                : archUnsupported
                  ? 'workshop.archUnsupported'
                  : 'workshop.steamOffline',
            )
          }
          style={{ marginTop: 12 }}
        >
          {/* External store link is offline-only: arch/helper-missing states
              are host limitations that a Store page cannot fix. */}
          {offline ? (
            <Button
              type="primary"
              size="small"
              data-ft-workshop-steam-store="1"
              onClick={() => void openSteamStore()}
            >
              {t(locale, 'workshop.openSteamStore')}
            </Button>
          ) : null}
        </Empty>
      </>
    )
  }
  if (loadFailed) {
    return (
      <>
        {agreementAlert}
        {freeNotice}
        <Empty description={t(locale, 'workshop.loadError')} style={{ marginTop: 12 }} />
      </>
    )
  }
  if (items.length === 0 && !loading) {
    return (
      <>
        {agreementAlert}
        {freeNotice}
        <Empty description={t(locale, 'workshop.empty')} style={{ marginTop: 12 }} />
      </>
    )
  }
  return (
    <>
      {agreementAlert}
      {freeNotice}
      <ListSearch value={query} onChange={setQuery} locale={locale} />
      {filtered.length === 0 && items.length > 0 ? (
        <Empty description={t(locale, 'common.noResults')} style={{ marginTop: 12 }} />
      ) : (
      <List
        loading={loading}
        dataSource={pageItems}
        renderItem={(item) => {
        const baseSubscribed = (item.subscribed ?? item.installed) || localInstalled[item.itemId] === true
        const subscribed = baseSubscribed && localUnsubscribed[item.itemId] !== true
        const busy = busyIds.has(item.itemId)
        return (
          <List.Item
            actions={[
              busy ? (
                <Button key="busy" size="small" disabled>
                  {t(locale, subscribed ? 'workshop.unsubscribing' : 'workshop.subscribing')}
                </Button>
              ) : subscribed ? (
                <Space key="actions" size={8}>
                  <Tag color="green" style={{ marginInlineEnd: 0 }}>{t(locale, 'workshop.subscribed')}</Tag>
                  <Button danger size="small" onClick={() => void handleUnsubscribe(item)}>
                    {t(locale, 'workshop.unsubscribe')}
                  </Button>
                </Space>
              ) : (
                <Button
                  key="subscribe"
                  size="small"
                  type="primary"
                  onClick={() => void handleSubscribe(item)}
                >
                  {t(locale, 'workshop.subscribe')}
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
      )}
      <ListPager total={total} page={page} onChange={setPage} />
      </>
  )
}
