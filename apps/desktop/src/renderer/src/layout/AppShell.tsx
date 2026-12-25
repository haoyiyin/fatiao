import { useRef, useState, useCallback, useEffect, type PointerEvent as ReactPointerEvent, lazy, Suspense } from 'react'
import { Layout, Button, Empty, message as antdMessage } from 'antd'
import { PlusOutlined } from '@ant-design/icons'
import LeftSidebar from './LeftSidebar'
import BotRail from './BotRail'
import ChatPanel from '../chat/ChatPanel'
import TitleBar from './TitleBar'
import { useBots } from '../bots/useBots'
import { sortBotsForRail } from '../bots/botConfigModel'
import { useChatModelOptions } from '../hooks/useChatModelOptions'
import {
  OPEN_PLUGIN_CONFIG_EVENT,
  OPEN_PLUGIN_PAGE_EVENT,
  OPEN_SETTINGS_MODEL_EVENT,
  type OpenSettingsModelDetail,
  type SettingsTabKey,
} from './settingsNav'
import { useSession } from '../state/SessionContext'
import { useSettings } from '../state/SettingsContext'
import { MAIN_CHAT_ID, DEFAULT_BOT_ID, botIdFromMainChatId, mainChatId } from '../state/mainChat'
import { useAgentBridge } from '../hooks/useAgentBridge'
import { loadLayout, saveLayout } from '../state/storage'
import { buildBotAvatarPrompt } from '../bots/BotAvatar'
import { DEFAULT_OVERLAY_PCT, clampOverlayPct, hostWidthForWindow } from './overlayClamp'
import { shouldCollapseOutputOnEscape } from './overlayEscape'
import { FATIAOAI_OAUTH_PROVIDER_ID } from './quotaRingModel'
import type { LayoutState } from '../types/session'
import { requestComposerFill } from '../chat/composerFocus'
import { t } from '../i18n/i18n'
import { HostSlotOutlet, useSlotEntries, useSlotHasOccupant } from '../slots/SlotHost'
import { createCompletionChimeListener } from '../chat/completionChime'

const ActivityPage = lazy(() => import('../activity/ActivityPage'))
const MarketplacePage = lazy(() => import('../marketplace/MarketplacePage'))
const MarketPage = lazy(() => import('../marketplace/MarketPage'))
const LibraryPage = lazy(() => import('../library/LibraryPage'))
const SettingsPanel = lazy(() => import('./SettingsPanel'))
const BotConfigView = lazy(() => import('../bots/BotConfigView'))
const CreateBotModal = lazy(() => import('../bots/CreateBotModal'))
const OutputPanel = lazy(() => import('../output/OutputPanel'))

// 'activity' = 活动页；'botconfig' = #252 的多 Bot 面（#276 删了群聊视图）。
import type { MainView } from './mainView'

const { Sider } = Layout

// Expose platform for chrome layout before first paint (constant; set at module load).
document.documentElement.dataset.platform = window.api.platform

const defaultLayout: LayoutState = {
  siderCollapsed: false,
  splitterSizes: [70, 30],
  rightExpanded: false
}

// Overlay drag range (20…70) + the 420px chat-column floor live in `./overlayClamp`
// (pure, gate-driven). The floor can only ever lower the ceiling.

function isValidSizes(sizes: number[]): sizes is [number, number] {
  if (sizes.length !== 2) return false
  const sum = sizes[0] + sizes[1]
  return sum > 90 && sum < 110
}

export default function AppShell(): JSX.Element {
  const { settings, theme } = useSettings()
  const { store, dispatch } = useSession()
  const { onSend, onStop, running, messageQueue, queueHeld, updateQueuedMessage, cancelQueuedMessage, editAndRerun, promoteQueuedMessage, pendingApprovals, onRespondApproval } = useAgentBridge({
    onUploadWarnings: (warnings) => {
      for (const w of warnings) antdMessage.warning(w)
    },
  })
  /** Mirror mode: send-now (↑) is always available while the queue has entries — unless the
   *  rows are only the post-Stop pin, which main will drain on the next send (F2). */
  const completionChimeRef = useRef(settings.completionChime !== false)
  completionChimeRef.current = settings.completionChime !== false
  useEffect(() => {
    const listener = createCompletionChimeListener({
      isEnabled: () => completionChimeRef.current,
    })
    const off = window.api.onAgentLog((payload) => listener(payload))
    return () => {
      off?.()
    }
  }, [])
  const queueBusy = messageQueue.length > 0 && !queueHeld
  const [mainView, setMainView] = useState<MainView>('chat')
  // ── #252 multi-bot state ──────────────────────────────────────────────────
  // The registry lives on disk (#248); this hook is the renderer's mirror and
  // `refresh` is what the `bots:changed` push (#255) calls, so a mutation made by
  // an agent tool anywhere in the app re-renders the rail + sidebar + config tabs
  // WITHOUT a reload.
  const { bots, loading: botsLoading, refresh: refreshBots } = useBots()
  useEffect(() => window.api.bots.onChanged(() => refreshBots()), [refreshBots])
  // `default` first, then custom bots by name (`sortBotsForRail` is pure + gated).
  const railBots = sortBotsForRail(bots)
  const activeBotId = store.activeBotId ?? DEFAULT_BOT_ID
  const activeBot = railBots.find((b) => b.id === activeBotId) ?? null
  // Cold boot / stale selection after `default` was deleted: once the list settles,
  // land on a real bot instead of showing `bot.notFound` on the dead `default`.
  useEffect(() => {
    if (botsLoading || railBots.length === 0) return
    if (railBots.some((b) => b.id === activeBotId)) return
    dispatch({ type: 'session/setActiveBot', botId: railBots[0].id })
  }, [botsLoading, railBots, activeBotId, dispatch])
  const [createBotOpen, setCreateBotOpen] = useState(false)
  const { options: modelOptions } = useChatModelOptions()
  const peerBots = railBots.filter((b) => b.id !== activeBotId)
  // issue #233: an artifact search hit opens the Library with the query seeded.
  const [librarySeed, setLibrarySeed] = useState('')
  /**
   * View Settings was entered from — closing it returns there (F1: a main view with no
   * exit is a dead end). Written only on entry, so re-entering Settings from Settings
   * (composer jump, sidebar gear) never overwrites it with 'settings'.
   */
  const settingsReturnViewRef = useRef<MainView>('chat')
  /** Controlled settings sub-tab — composer jump sets 'model' before mainView=settings. */
  const [settingsTab, setSettingsTab] = useState<SettingsTabKey>('general')
  /**
   * Pending "open the Login card on this provider" request (Steam bonus banner).
   * The nonce makes a second click on the same provider re-open the card, and
   * `<OAuthProvidersSection>` clears it through the consume callback so a
   * re-mount (tab switch) does not re-open a stale form.
   */
  const [oauthLoginIntent, setOauthLoginIntent] = useState<{ providerId: string; nonce: number } | null>(null)
  /**
   * Pending "open the FatiaoAI top-up modal" request, raised by the chat-area
   * balance reminder. Same nonce/consume contract as `oauthLoginIntent`: the
   * nonce keeps a second click meaningful, and consuming it at the Model tab
   * means a later tab switch can never re-open a stale Steam checkout.
   */
  const [oauthTopupIntent, setOauthTopupIntent] = useState<{ providerId: string; nonce: number } | null>(null)
  /** Monotonic nonce source — a Date.now() pair inside one tick would collide. */
  const topupIntentSeqRef = useRef(0)
  /** Plugin config jump target + remount key so PluginsPanel applies initialSelectedId per event. */
  const [pluginConfigTarget, setPluginConfigTarget] = useState<string | null>(null)
  const [marketplacePanelKey, setMarketplacePanelKey] = useState(0)
  const [layout, setLayout] = useState<LayoutState>(() => loadLayout() ?? defaultLayout)
  const [rightExpanded, setRightExpanded] = useState(layout.rightExpanded)
  const prevSizesRef = useRef<[number, number]>(
    isValidSizes(layout.splitterSizes) ? [layout.splitterSizes[0], layout.splitterSizes[1]] : [70, 30]
  )
  const overlayHostRef = useRef<HTMLDivElement>(null)
  /**
   * Live width of the chat host. The overlay percentage is a share of the host, so the
   * 420px chat-column floor (§4) can only be enforced against a real measurement — the
   * drag handler gets one from `getBoundingClientRect()`, this mirror lets the persisted
   * percentage be clamped the same way on every render.
   */
  const [hostWidth, setHostWidth] = useState(() => hostWidthForWindow(window.innerWidth))

  // Per-session open tracking (default collapsed)
  const [openedMap, setOpenedMap] = useState<Record<string, true>>({})

  const hasActiveTask = Boolean(store.activeSessionId)
  const activeSession = store.sessions.find((s) => s.id === store.activeSessionId)
  /**
   * 当前在屏的那个 artifact tab。#192 L3 把 tab 扳成了 store 全局（`activeArtifactTabId`，
   * 见 `types/session.ts:280-282`），会话上的 `activeArtifactId` 只剩「拥有者镜像」；
   * L3 在类型里点名让 **本文件**改读全局字段（“Once AppShell reads `store.activeArtifactTabId`，
   * this mirror and the field both go away”）。这里写成 `?? 镜像` 的两级取数：
   * L3 的 reducer 到位后自动走全局，今日 reducer 不填全局字段 ⇒ 行为逐字不变。
   */
  const activeArtifactTabId = store.activeArtifactTabId ?? activeSession?.activeArtifactId ?? null
  // Panel opens when the user explicitly opened it (openedMap), clicked an artifact
  // card (activeArtifactId), or the browser was revealed. A live browser tab alone no
  // longer forces the panel open — collapse keeps the tab alive in background.
  //
  // #192: an artifact tab is GLOBAL and outlives its session, so it must be able to open
  // the panel with NO active session — that is exactly the Library's "open an artifact
  // without switching chats" contract (§0.3). Without the `!!activeArtifactTabId` half
  // outside the ternary the panel stayed hidden and the click looked dead.
  const isOpened = !!activeArtifactTabId || (store.activeSessionId ? !!openedMap[store.activeSessionId] : false)

  // A global artifact tab is content in its own right (it carries its own owner session),
  // so it keeps the panel up even when no session is selected.
  const outputVisible = isOpened && (hasActiveTask || !!activeArtifactTabId)

  const isExpanded = rightExpanded && outputVisible && mainView === 'chat'
  const knowledgeTaken = useSlotHasOccupant('shell.main.knowledge')
  const pluginPageTaken = useSlotHasOccupant('shell.main.plugin')
  // `shell.main.plugin` is a LIST seat: every pack that ships a full page has its
  // own registration. The pack's nav item selects its page through the
  // `fatiao:open-plugin-page {pluginId}` event; remember that pick and fall back
  // to the first registration so a plain onMainViewChange('plugin') still lands
  // somewhere real.
  const pluginPages = useSlotEntries('shell.main.plugin')
  const [pluginPageId, setPluginPageId] = useState<string | null>(null)
  const activePluginPageId =
    pluginPageId && pluginPages.some((p) => p.id === pluginPageId) ? pluginPageId : pluginPages[0]?.id


  const handleResize = useCallback((sizes: number[]) => {
    if (rightExpanded) return
    if (sizes.length === 2) {
      prevSizesRef.current = [sizes[0], sizes[1]]
    }
    setLayout((prev) => {
      const next = { ...prev, splitterSizes: sizes }
      saveLayout(next)
      return next
    })
  }, [rightExpanded])

  const handleOverlayPointerDown = useCallback((e: ReactPointerEvent<HTMLDivElement>) => {
    if (rightExpanded) return
    if (e.button !== 0) return
    e.preventDefault()
    const host = overlayHostRef.current
    if (!host) return
    const handleEl = e.currentTarget
    const pointerId = e.pointerId
    try {
      handleEl.setPointerCapture?.(pointerId)
    } catch {
      // Capture is best-effort; dragging still works while the pointer is over the handle.
    }
    let cleaned = false
    const cleanup = () => {
      if (cleaned) return
      cleaned = true
      handleEl.removeEventListener('pointermove', onMove)
      handleEl.removeEventListener('pointerup', onUp)
      handleEl.removeEventListener('pointercancel', onUp)
      handleEl.removeEventListener('lostpointercapture', onLostCapture)
    }
    const releaseCapture = (ev: PointerEvent) => {
      try {
        if (handleEl.hasPointerCapture?.(ev.pointerId)) handleEl.releasePointerCapture(ev.pointerId)
      } catch {
        // The element may already have lost capture or been detached.
      }
    }
    const onMove = (ev: PointerEvent) => {
      const rect = host.getBoundingClientRect()
      if (rect.width <= 0) return
      const rtl = document.documentElement.dir === 'rtl'
      // `rect.width` is the host width: refuse a drag that would leave < CHAT_COLUMN_MIN_PX
      // for the chat, so the persisted splitterSizes percentage is not a lie (§4).
      const pct = clampOverlayPct(
        ((rtl ? (ev.clientX - rect.left) : (rect.right - ev.clientX)) / rect.width) * 100,
        rect.width
      )
      handleResize([100 - pct, pct])
    }
    const onUp = (ev: PointerEvent) => {
      cleanup()
      releaseCapture(ev)
    }
    const onLostCapture = () => {
      cleanup()
    }
    handleEl.addEventListener('pointermove', onMove)
    handleEl.addEventListener('pointerup', onUp)
    handleEl.addEventListener('pointercancel', onUp)
    handleEl.addEventListener('lostpointercapture', onLostCapture)
  }, [rightExpanded, handleResize])

  const handleCollapse = useCallback((collapsed: boolean) => {
    setLayout((prev) => {
      const next = { ...prev, siderCollapsed: collapsed }
      saveLayout(next)
      return next
    })
  }, [])

  const handleToggleExpand = useCallback(() => {
    setRightExpanded((prev) => {
      const next = !prev
      // Overlay width=100% when expanded; only persist flag.
      // Keep layout.splitterSizes as last user drag — never write [0,100].
      setLayout((cur) => {
        if (next && !prev) {
          prevSizesRef.current = [...cur.splitterSizes] as [number, number]
        }
        const nextLayout: LayoutState = { ...cur, rightExpanded: next }
        saveLayout({
          ...nextLayout,
          splitterSizes: next ? prevSizesRef.current : nextLayout.splitterSizes,
        })
        return nextLayout
      })
      return next
    })
  }, [])

  const handleCollapseOutput = useCallback(() => {
    // On NewTaskPage (activeSessionId === null) global artifact tabs can still
    // be open: collapse/unmaximize must work there too.
    // If rightExpanded: only un-maximize and return early (keep sidebar open).
    if (rightExpanded) {
      setRightExpanded(false)
      setLayout((prev) => {
        const next: LayoutState = { ...prev, rightExpanded: false }
        saveLayout(next)
        return next
      })
      return
    }
    // rightExpanded is false: drop the selected artifact, keep browser tab alive.
    if (activeArtifactTabId) {
      dispatch({ type: 'ui/closeArtifact', sessionId: store.activeSessionId ?? '' })
    }
    const sid = store.activeSessionId
    if (sid) {
      setOpenedMap((m) => {
        const { [sid]: _, ...rest } = m
        return rest
      })
    }
  }, [store.activeSessionId, rightExpanded, activeArtifactTabId, dispatch])

  const handleShowOutput = useCallback(() => {
    if (!store.activeSessionId) return
    setOpenedMap((m) => ({ ...m, [store.activeSessionId!]: true }))
  }, [store.activeSessionId])

  // Keep the host width in sync with the live DOM so the §4 floor clamp uses real pixels.
  // Sider collapse/expand and window resizes both change it; ResizeObserver covers both
  // (plus the expand-overlay path, which hides the sider at `ft-shell-expanded`).
  useEffect(() => {
    const host = overlayHostRef.current
    const sync = (width: number) => {
      if (!Number.isFinite(width) || width <= 0) return
      setHostWidth((prev) => (Math.abs(prev - width) < 0.5 ? prev : width))
    }
    const onWinResize = () => sync(hostWidthForWindow(window.innerWidth))
    if (host) {
      const rect = host.getBoundingClientRect()
      if (rect.width > 0) sync(rect.width)
    }
    window.addEventListener('resize', onWinResize)
    let ro: ResizeObserver | null = null
    if (host && typeof ResizeObserver === 'function') {
      ro = new ResizeObserver((entries) => {
        // BORDER box, never `contentRect`: the host's content box shrinks exactly as
        // padding-right grows, so feeding the content width back into the clamp would
        // oscillate (bigger overlay ⇒ smaller host ⇒ smaller overlay …).
        const entry = entries[0]
        const border = entry?.borderBoxSize?.[0]?.inlineSize
        const width = typeof border === 'number' ? border : host.getBoundingClientRect().width
        sync(width)
      })
      ro.observe(host)
    }
    return () => {
      window.removeEventListener('resize', onWinResize)
      ro?.disconnect()
    }
    // re-attach when the chat host (re)mounts — the ref is null on non-chat main views
  }, [mainView])

  // Main → renderer: reveal the output overlay and select the browser tab.
  useEffect(() => {
    const unsub = window.api.browser.onReveal(({ tabId }) => {
      handleShowOutput()
      if (!store.activeSessionId || !tabId) return
      dispatch({
        type: 'ui/openBrowserTab',
        sessionId: store.activeSessionId,
        tab: { id: tabId, title: '', url: '' },
      })
    })
    return unsub
  }, [handleShowOutput, store.activeSessionId, dispatch])

  // Composer "add custom model" → Marketplace ▸ Plugins with the target pack's
  // config selected (#265: the config card lives in the Marketplace now).
  useEffect(() => {
    const onOpenPluginConfig = (e: Event) => {
      const pluginId = (e as CustomEvent<{ pluginId: string }>).detail?.pluginId
      setPluginConfigTarget(pluginId)
      setMarketplacePanelKey((k) => k + 1)
      setMainView('marketplace')
      setRightExpanded(false)
    }
    window.addEventListener(OPEN_PLUGIN_CONFIG_EVENT, onOpenPluginConfig)
    return () => window.removeEventListener(OPEN_PLUGIN_CONFIG_EVENT, onOpenPluginConfig)
  }, [])

  // Every route into Settings goes through `enterSettings` so the remembered view
  // (what `closeSettings` restores) is always the one the user actually came from.
  const enterSettings = useCallback((tab: SettingsTabKey) => {
    if (mainView !== 'settings') settingsReturnViewRef.current = mainView
    setSettingsTab(tab)
    setMainView('settings')
    setRightExpanded(false)
  }, [mainView])

  const closeSettings = useCallback(() => {
    setMainView(settingsReturnViewRef.current)
  }, [])

  // Composer "add model" row → Settings ▸ Model tab. The tab is chosen here, not by
  // handleMainViewChange (which resets it to 'general' on the way in).
  useEffect(() => {
    const onOpenSettingsModel = (event: Event) => {
      // The Steam bonus banner carries the provider it wants pre-selected; the
      // composer's "add model" jump carries nothing and must behave as before.
      const providerId = (event as CustomEvent<OpenSettingsModelDetail>).detail?.oauthProviderId
      if (typeof providerId === 'string' && providerId) {
        setOauthLoginIntent((prev) => ({ providerId, nonce: (prev?.nonce ?? 0) + 1 }))
      }
      enterSettings('model')
    }
    window.addEventListener(OPEN_SETTINGS_MODEL_EVENT, onOpenSettingsModel)
    return () => window.removeEventListener(OPEN_SETTINGS_MODEL_EVENT, onOpenSettingsModel)
  }, [enterSettings])

  const consumeOAuthLoginIntent = useCallback(() => setOauthLoginIntent(null), [])
  const consumeOAuthTopupIntent = useCallback(() => setOauthTopupIntent(null), [])

  /**
   * Chat-area balance reminder → Settings ▸ Model ▸ FatiaoAI ▸ top-up modal.
   * `enterSettings` keeps the return-view bookkeeping (a Settings view with no
   * exit is a dead end), then the intent hands the actual modal to the OAuth
   * section, which owns the only Steam top-up UI.
   */
  const openFatiaoTopupInSettings = useCallback(() => {
    enterSettings('model')
    setOauthTopupIntent({
      providerId: FATIAOAI_OAUTH_PROVIDER_ID,
      nonce: ++topupIntentSeqRef.current,
    })
  }, [enterSettings])

  // Any plugin's own UI can jump to the generic plugin page (shell.main.plugin)
  // without owning the sidebar's onMainViewChange prop.
  useEffect(() => {
    const onOpenPluginPage = (event: Event) => {
      const id = (event as CustomEvent<{ pluginId?: unknown }>).detail?.pluginId
      if (typeof id === 'string' && id) setPluginPageId(id)
      setMainView('plugin')
      setRightExpanded(false)
    }
    window.addEventListener(OPEN_PLUGIN_PAGE_EVENT, onOpenPluginPage)
    return () => window.removeEventListener(OPEN_PLUGIN_PAGE_EVENT, onOpenPluginPage)
  }, [])

  /**
   * 「新建插件 / 技能 / 资源库」三个 `+` 共用的一条路（issue #210）：切到**主 chat**
   * ⇒ 切到 chat 视图 ⇒ 把模板填进 composer。
   *
   * When targetBotId is passed: if different from active bot, switch bot; otherwise
   * select that bot's main chat. When omitted: keep selecting MAIN_CHAT_ID.
   * MUST be `session/select` onto MAIN_CHAT_ID (or mainChatId(botId)), never
   * `session/clearActive`: the spec says the `+` fills the MAIN CHAT (no new session,
   * no empty hero). ChatComposer (the in-session composer) listens for FILL_COMPOSER_EVENT
   * too, so the fill lands on the main-chat box — the old clearActive path made the
   * `+` look like it opened a fresh hero instead. Three timeouts (0/50/150) because
   * the view switch mounts the composer after the click: the first shot often finds
   * no listener (the fill is idempotent, see shouldApplyComposerFill).
   */
  const fillMainChatComposer = useCallback(
    (text: string, targetBotId?: string) => {
      if (document.activeElement instanceof HTMLElement) document.activeElement.blur()
      if (targetBotId) {
        if (targetBotId !== (store.activeBotId ?? DEFAULT_BOT_ID)) {
          dispatch({ type: 'session/setActiveBot', botId: targetBotId })
        } else {
          dispatch({ type: 'session/select', sessionId: mainChatId(targetBotId) })
        }
      } else {
        dispatch({ type: 'session/select', sessionId: mainChatId(store.activeBotId ?? DEFAULT_BOT_ID) })
      }
      setMainView('chat')
      const fill = () => requestComposerFill(text)
      window.setTimeout(fill, 0)
      window.setTimeout(fill, 50)
      window.setTimeout(fill, 150)
    },
    [dispatch, store.activeBotId],
  )

  const handleCreatePlugin = useCallback(() => {
    fillMainChatComposer(t(settings.locale, 'plugins.createTemplate'))
  }, [fillMainChatComposer, settings.locale])

  /** #285 — generate avatar prompt for a bot. */
  const handleGenerateBotAvatar = useCallback((targetBotId: string) => {
    const target = bots.find((b) => b.id === targetBotId)
    fillMainChatComposer(
      buildBotAvatarPrompt(settings.locale, { id: targetBotId, name: target?.name ?? targetBotId }),
      targetBotId,
    )
  }, [bots, fillMainChatComposer, settings.locale])

  const handleCreateSkill = useCallback(() => {
    fillMainChatComposer(t(settings.locale, 'skills.createTemplate'))
  }, [fillMainChatComposer, settings.locale])

  /** 资源库的 `+`（issue #192 lane L4；#210 与插件/技能合并到同一条路）。 */
  const handleCreateArtifact = useCallback(() => {
    fillMainChatComposer(t(settings.locale, 'library.createTemplate'))
  }, [fillMainChatComposer, settings.locale])

  const handleMainViewChange = useCallback((v: MainView) => {
    // Sidebar → settings: start on general; closing returns to the remembered view.
    if (v === 'settings') {
      enterSettings('general')
      return
    }
    setMainView(v)
  }, [enterSettings])

  /**
   * 活动页产物栏的出口（spec §4 Lane D-8）：主进程已经把 artifactId + 所属 sessionId
   * 一起给了（`activity:artifacts` 的行），所以这里不需要再问 `artifact:get` —— 直接选中
   * 会话、选中产物、切 chat。
   */
  const handleOpenActivityArtifact = useCallback(
    (artifactId: string, sessionId: string) => {
      if (!artifactId || !sessionId) return
      if (!store.sessions.some((s) => s.id === sessionId)) return
      const target = store.sessions.find((s) => s.id === sessionId)
      const targetBotId = target?.botId ?? DEFAULT_BOT_ID
      if (targetBotId !== (store.activeBotId ?? DEFAULT_BOT_ID)) {
        dispatch({ type: 'session/setActiveBot', botId: targetBotId })
      }
      dispatch({ type: 'session/select', sessionId })
      dispatch({ type: 'ui/selectArtifact', sessionId, artifactId })
      setMainView('chat')
    },
    [dispatch, store.sessions, store.activeBotId],
  )

  /**
   * Rail → bot. Switching a bot switches the WHOLE context: sessions, skills,
   * memory and artifacts all belong to it, so we land on that bot's main chat.
   */
  const handleSelectBot = useCallback(
    (botId: string) => {
      if (!botId) return
      // `session/setActiveBot` also selects `mainChatId(botId)` — one action owns it.
      if (botId !== (store.activeBotId ?? DEFAULT_BOT_ID)) {
        dispatch({ type: 'session/setActiveBot', botId })
      } else {
        dispatch({ type: 'session/select', sessionId: mainChatId(botId) })
      }
      setMainView('chat')
    },
    [dispatch, store.activeBotId],
  )

  /**
   * A deleted bot takes its sessions/memory/skills/cron with it (#248 host contract),
   * so the renderer must leave the ghost before the next render: land on `default`'s
   * main chat, which `mainChatAfterBotDelete` (pure, gated) names.
   */
  const handleBotDeleted = useCallback(
    (nextSessionId: string, nextBotId?: string) => {
      refreshBots()
      const targetBotId =
        nextBotId ||
        botIdFromMainChatId(nextSessionId) ||
        railBots.find((b) => b.id !== activeBotId)?.id ||
        DEFAULT_BOT_ID
      dispatch({ type: 'session/setActiveBot', botId: targetBotId })
      if (nextSessionId) dispatch({ type: 'session/select', sessionId: nextSessionId })
      setMainView('chat')
    },
    [activeBotId, dispatch, railBots, refreshBots],
  )

  const overlayPct = clampOverlayPct(
    isValidSizes(layout.splitterSizes) ? layout.splitterSizes[1] : DEFAULT_OVERLAY_PCT,
    hostWidth
  )
  const showOverlay = mainView === 'chat' && outputVisible

  /**
   * QA-1101 B2 — Escape dismisses the artifact overlay, calling the SAME `onCollapse`
   * the header's Collapse button calls (`handleCollapseOutput`, wired to OutputPanel at
   * `onCollapse={handleCollapseOutput}` below).
   *
   * ONE owner: this listener exists only while the overlay is on screen (the effect's
   * gate), and `overlayEscape` decides when a closer surface owns the key instead — an
   * artifact-editor field holding in-progress text, an open antd popup, or a handler
   * that already consumed the event. No second global Escape listener is added: the only
   * other document-level one is SettingsPanel's, and Settings and the overlay can never
   * be mounted at the same time (Settings is its own `mainView`, the overlay needs
   * `mainView === 'chat'`).
   *
   * `document` (bubble) rather than `onKeyDown` on the host: opening a card is a click in
   * the chat column, so focus stays on <body> and no keydown ever reaches the overlay.
   */
  useEffect(() => {
    if (!showOverlay) return
    const onKeyDown = (e: KeyboardEvent): void => {
      if (e.key !== 'Escape') return
      if (!shouldCollapseOutputOnEscape(e.target, { root: document, defaultPrevented: e.defaultPrevented })) return
      e.preventDefault()
      handleCollapseOutput()
    }
    document.addEventListener('keydown', onKeyDown)
    return () => document.removeEventListener('keydown', onKeyDown)
  }, [showOverlay, handleCollapseOutput])

  const chatPanel = (
    <ChatPanel
      onSend={onSend}
      onStop={onStop}
      running={running}
      showResults={Boolean(store.activeSessionId) && !outputVisible}
      onShowResults={handleShowOutput}
      messageQueue={messageQueue}
      updateQueuedMessage={updateQueuedMessage}
      cancelQueuedMessage={cancelQueuedMessage}
      onQueueSendNow={(id) => promoteQueuedMessage(store.activeSessionId ?? '', id)}
      queueBusy={queueBusy}
      peerBots={peerBots}
      bots={railBots}
      onOpenFatiaoTopup={openFatiaoTopupInSettings}
      pendingApprovals={pendingApprovals}
      onRespondApproval={onRespondApproval}
      onEditSave={(sessionId, messageId, content, kbIds, kbSegments, knowledgeBases) => editAndRerun(sessionId, messageId, content, kbIds, kbSegments, knowledgeBases)}
    />
  )

  return (
    <div style={{ height: '100vh', display: 'flex', flexDirection: 'column' }}>
      <Layout className={`ft-shell ft-shell-3col${isExpanded ? ' ft-shell-expanded' : ''}`} style={{ flex: 1, minHeight: 0 }}>
      {/* Column 1 — always visible, 52px, owns switch bot / workbench. */}
      <BotRail
        locale={settings.locale}
        bots={railBots}
        activeBotId={activeBotId}
        mainView={mainView}
        pluginPageId={activePluginPageId}
        collapsed={layout.siderCollapsed}
        onCreateBot={() => setCreateBotOpen(true)}
        onSelectBot={handleSelectBot}
        onMainViewChange={handleMainViewChange}
        onToggleCollapse={() => handleCollapse(!layout.siderCollapsed)}
      />
      {/* Column 2 — context-switched, collapsible, HIDDEN while the output panel is
          expanded (expanded = the artifact is the subject; a sidebar would just
          squeeze it). Not conditional on `collapsed` only, hence both guards. */}
      {layout.siderCollapsed || isExpanded ? null : (
        <Sider
          width={224}
          theme={theme}
          className="ft-sider"
          trigger={null}
        >
          <LeftSidebar
            mainView={mainView}
            pluginPageId={activePluginPageId}
            onMainViewChange={handleMainViewChange}
            onCloseSettings={closeSettings}
            onOpenSearchArtifact={(q) => {
              setLibrarySeed(q)
              setMainView('library')
            }}
            bot={activeBot}
            bots={railBots}
            onOpenBotConfig={() => setMainView('botconfig')}
            onBotDeleted={handleBotDeleted}
            onGenerateAvatar={handleGenerateBotAvatar}
          />
        </Sider>
      )}
      <Layout className="ft-main">
        <TitleBar />
        <Suspense fallback={null}>
        {mainView === 'activity' ? (
          <ActivityPage onOpenArtifact={handleOpenActivityArtifact} />
        ) : mainView === 'botconfig' ? (
          activeBot ? (
            <BotConfigView
              key={activeBot.id}
              botId={activeBot.id}
              bots={railBots}
              locale={settings.locale}
              modelOptions={modelOptions}
              onCreateSkill={handleCreateSkill}
              onCreatePlugin={handleCreatePlugin}
              onChanged={refreshBots}
              onDeleted={handleBotDeleted}
              onGenerateAvatar={handleGenerateBotAvatar}
            />
          ) : (
            <Empty description={t(settings.locale, 'bot.notFound')} style={{ marginTop: 64 }} />
          )
        ) : mainView === 'library' ? (
          <LibraryPage
            onCreate={handleCreateArtifact}
            seedQuery={librarySeed}
            onSeedConsumed={() => setLibrarySeed('')}
          />
        ) : mainView === 'marketplace' ? (
          <MarketplacePage
            key={marketplacePanelKey}
            initialTab="plugins"
            initialSelectedId={pluginConfigTarget ?? undefined}
            onCreatePlugin={handleCreatePlugin}
            onCreateSkill={handleCreateSkill}
          />
        ) : mainView === 'market' ? (
          <MarketPage
            bots={railBots}
            onRefresh={() => refreshBots()}
            onInstall={(botId) => {
              refreshBots()
              setMainView('chat')
              dispatch({ type: 'session/setActiveBot', botId })
            }}
          />
        ) : mainView === 'plugin' ? (
          pluginPageTaken ? (
            // One page at a time: the pack's nav item selects its own page via
            // `fatiao:open-plugin-page {pluginId}`. No cross-pack tab strip — each
            // channel keeps an independent detail page.
            <HostSlotOutlet name="shell.main.plugin" opts={{ filterId: activePluginPageId }} />
          ) : (
            <Empty description={t(settings.locale, 'shell.pluginPageDisabled')} style={{ marginTop: 64 }} />
          )
        ) : mainView === 'knowledge' && knowledgeTaken ? (
          <HostSlotOutlet name="shell.main.knowledge" />
        ) : mainView === 'settings' ? (
          <SettingsPanel
            tab={settingsTab}
            onTabChange={setSettingsTab}
            onClose={closeSettings}
            oauthLoginIntent={oauthLoginIntent}
            onConsumeOAuthLoginIntent={consumeOAuthLoginIntent}
            oauthTopupIntent={oauthTopupIntent}
            onConsumeOAuthTopupIntent={consumeOAuthTopupIntent}
          />
        ) : (
          <div
            className="ft-chat-host"
            ref={overlayHostRef}
            style={{ ['--ft-overlay-w' as string]: showOverlay && !isExpanded ? `${overlayPct}%` : '0px' }}
          >
            {chatPanel}
            {showOverlay ? (
              <div
                className="ft-output-overlay"
                style={{ width: isExpanded ? '100%' : `${overlayPct}%` }}
              >
                {isExpanded ? null : (
                  <div
                    className="ft-output-overlay-handle"
                    onPointerDown={handleOverlayPointerDown}
                    role="separator"
                    aria-orientation="vertical"
                  />
                )}
                <Suspense fallback={null}>
                  <OutputPanel
                    expanded={isExpanded}
                    onToggleExpand={handleToggleExpand}
                    onCollapse={handleCollapseOutput}
                    onEnsureOpen={handleShowOutput}
                  />
                </Suspense>
              </div>
            ) : null}
          </div>
        )}
        </Suspense>
      </Layout>
      </Layout>
      {createBotOpen ? (<Suspense fallback={null}><CreateBotModal open={createBotOpen} locale={settings.locale} modelOptions={modelOptions} bots={bots} onCancel={() => setCreateBotOpen(false)} onCreated={(bot) => { setCreateBotOpen(false); refreshBots(); dispatch({ type: 'session/setActiveBot', botId: bot.id }); setMainView('chat'); }} /></Suspense>) : null}
    </div>
  )
}
