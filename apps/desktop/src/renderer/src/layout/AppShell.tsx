import { useRef, useState, useCallback, useEffect, type PointerEvent as ReactPointerEvent } from 'react'
import { Layout, Empty } from 'antd'
import LeftSidebar from './LeftSidebar'
import ChatPanel from '../chat/ChatPanel'
import SkillsPanel from '../skills/SkillsPanel'
import ActivityPage from '../activity/ActivityPage'
import IdeasPage from '../ideas/IdeasPage'
import PluginsPanel from '../plugins/PluginsPanel'
import SettingsPanel from './SettingsPanel'
import TitleBar from './TitleBar'
import { OPEN_PLUGIN_CONFIG_EVENT, OPEN_PLUGIN_PAGE_EVENT, OPEN_SETTINGS_MODEL_EVENT, type SettingsTabKey } from './settingsNav'
import OutputPanel from '../output/OutputPanel'
import { useSession } from '../state/SessionContext'
import { useSettings } from '../state/SettingsContext'
import { useAgentBridge } from '../hooks/useAgentBridge'
import { loadLayout, saveLayout } from '../state/storage'
import type { LayoutState } from '../types/session'
import { requestComposerFill } from '../chat/composerFocus'
import { t } from '../i18n/i18n'
import { HostSlotOutlet, useSlotEntries, useSlotHasOccupant } from '../slots/SlotHost'

// 'activity' = 活动页（侧栏「Fatiao」下方那一项）：热力图 + 动态时间线。
type MainView = 'chat' | 'activity' | 'ideas' | 'skills' | 'plugins' | 'automation' | 'settings' | 'knowledge' | 'plugin'

const { Sider } = Layout

// Expose platform for chrome layout before first paint (constant; set at module load).
document.documentElement.dataset.platform = window.api.platform

const defaultLayout: LayoutState = {
  siderCollapsed: false,
  splitterSizes: [70, 30],
  rightExpanded: false
}

const OVERLAY_MIN = 20
const OVERLAY_MAX = 70

function isValidSizes(sizes: number[]): sizes is [number, number] {
  if (sizes.length !== 2) return false
  const sum = sizes[0] + sizes[1]
  return sum > 90 && sum < 110
}

function clampOverlayPct(pct: number): number {
  if (!Number.isFinite(pct)) return 30
  return Math.min(OVERLAY_MAX, Math.max(OVERLAY_MIN, pct))
}

export default function AppShell(): JSX.Element {
  const { settings, theme } = useSettings()
  const { store, dispatch } = useSession()
  const { onSend, onStop, running, messageQueue, updateQueuedMessage, cancelQueuedMessage, editAndRerun, promoteQueuedMessage } = useAgentBridge()
  /** Mirror mode: send-now (↑) is always available while the queue has entries. */
  const queueBusy = messageQueue.length > 0
  const [mainView, setMainView] = useState<MainView>('chat')
  /** Controlled settings sub-tab — composer jump sets 'model' before mainView=settings. */
  const [settingsTab, setSettingsTab] = useState<SettingsTabKey>('general')
  /** Plugin config jump target + remount key so PluginsPanel applies initialSelectedId per event. */
  const [pluginConfigTarget, setPluginConfigTarget] = useState<string | null>(null)
  const [pluginsPanelKey, setPluginsPanelKey] = useState(0)
  const [layout, setLayout] = useState<LayoutState>(() => loadLayout() ?? defaultLayout)
  const [rightExpanded, setRightExpanded] = useState(layout.rightExpanded)
  const prevSizesRef = useRef<[number, number]>(
    isValidSizes(layout.splitterSizes) ? [layout.splitterSizes[0], layout.splitterSizes[1]] : [70, 30]
  )
  const overlayHostRef = useRef<HTMLDivElement>(null)

  // Per-session open tracking (default collapsed)
  const [openedMap, setOpenedMap] = useState<Record<string, true>>({})

  const hasActiveTask = Boolean(store.activeSessionId)
  const activeSession = store.sessions.find((s) => s.id === store.activeSessionId)
  // Panel opens when the user explicitly opened it (openedMap), clicked an artifact
  // card (activeArtifactId), or the browser was revealed. A live browser tab alone
  // no longer forces the panel open — collapse keeps the tab alive in background.
  const isOpened = store.activeSessionId
    ? !!openedMap[store.activeSessionId] || !!activeSession?.activeArtifactId
    : false

  const outputVisible = hasActiveTask && isOpened

  const isExpanded = rightExpanded && outputVisible && mainView === 'chat'
  const automationTaken = useSlotHasOccupant('shell.main.automation')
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
    e.preventDefault()
    const host = overlayHostRef.current
    if (!host) return
    const handleEl = e.currentTarget
    handleEl.setPointerCapture(e.pointerId)
    const onMove = (ev: PointerEvent) => {
      const rect = host.getBoundingClientRect()
      if (rect.width <= 0) return
      const rtl = document.documentElement.dir === 'rtl'
      const pct = clampOverlayPct(((rtl ? (ev.clientX - rect.left) : (rect.right - ev.clientX)) / rect.width) * 100)
      handleResize([100 - pct, pct])
    }
    const onUp = (ev: PointerEvent) => {
      handleEl.releasePointerCapture(ev.pointerId)
      handleEl.removeEventListener('pointermove', onMove)
      handleEl.removeEventListener('pointerup', onUp)
      handleEl.removeEventListener('pointercancel', onUp)
    }
    handleEl.addEventListener('pointermove', onMove)
    handleEl.addEventListener('pointerup', onUp)
    handleEl.addEventListener('pointercancel', onUp)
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
    if (!store.activeSessionId) return
    // Collapse drops the selected artifact so the panel stays closed until the user re-opens.
    // The browser tab stays alive: the view is only hidden (detached) in main, not blanked.
    if (activeSession?.activeArtifactId) {
      dispatch({ type: 'ui/closeArtifact', sessionId: store.activeSessionId })
    }
    setOpenedMap((m) => {
      const { [store.activeSessionId!]: _, ...rest } = m
      return rest
    })
    if (rightExpanded) {
      setRightExpanded(false)
      setLayout((prev) => {
        const next: LayoutState = { ...prev, rightExpanded: false }
        saveLayout(next)
        return next
      })
    }
  }, [store.activeSessionId, rightExpanded, activeSession?.activeArtifactId, dispatch])

  const handleShowOutput = useCallback(() => {
    if (!store.activeSessionId) return
    setOpenedMap((m) => ({ ...m, [store.activeSessionId!]: true }))
  }, [store.activeSessionId])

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

  // Composer "add custom model" → Plugins panel with the target plugin's config selected
  useEffect(() => {
    const onOpenPluginConfig = (e: Event) => {
      const pluginId = (e as CustomEvent<{ pluginId: string }>).detail?.pluginId
      setPluginConfigTarget(pluginId)
      setPluginsPanelKey((k) => k + 1)
      setMainView('plugins')
      setRightExpanded(false)
    }
    window.addEventListener(OPEN_PLUGIN_CONFIG_EVENT, onOpenPluginConfig)
    return () => window.removeEventListener(OPEN_PLUGIN_CONFIG_EVENT, onOpenPluginConfig)
  }, [])

  // Composer "add model" row → Settings ▸ Model tab. Does NOT go through
  // handleMainViewChange (that resets the tab to 'general' on the way in).
  useEffect(() => {
    const onOpenSettingsModel = () => {
      setSettingsTab('model')
      setMainView('settings')
      setRightExpanded(false)
    }
    window.addEventListener(OPEN_SETTINGS_MODEL_EVENT, onOpenSettingsModel)
    return () => window.removeEventListener(OPEN_SETTINGS_MODEL_EVENT, onOpenSettingsModel)
  }, [])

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

  const handleCreatePlugin = useCallback(() => {
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur()
    dispatch({ type: 'session/clearActive' })
    setMainView('chat')
    const text = t(settings.locale, 'plugins.createTemplate')
    const fill = () => requestComposerFill(text)
    window.setTimeout(fill, 0)
    window.setTimeout(fill, 50)
    window.setTimeout(fill, 150)
  }, [dispatch, settings.locale])

  const handleCreateSkill = useCallback(() => {
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur()
    dispatch({ type: 'session/clearActive' })
    setMainView('chat')
    const text = t(settings.locale, 'skills.createTemplate')
    const fill = () => requestComposerFill(text)
    window.setTimeout(fill, 0)
    window.setTimeout(fill, 50)
    window.setTimeout(fill, 150)
  }, [dispatch, settings.locale])

  const handleMainViewChange = useCallback((v: MainView) => {
    // Sidebar → settings: start on general (composer jump sets model before mainView)
    if (v === 'settings' && mainView !== 'settings') {
      setSettingsTab('general')
    }
    setMainView(v)
  }, [mainView])

  const overlayPct = clampOverlayPct(
    isValidSizes(layout.splitterSizes) ? layout.splitterSizes[1] : 30
  )
  const showOverlay = mainView === 'chat' && outputVisible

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
      onEditSave={(sessionId, messageId, content, kbIds, kbSegments, knowledgeBases) => editAndRerun(sessionId, messageId, content, kbIds, kbSegments, knowledgeBases)}
    />
  )

  return (
    <div style={{ height: '100vh', display: 'flex', flexDirection: 'column' }}>
      <Layout className={`ft-shell${isExpanded ? ' ft-shell-expanded' : ''}`} style={{ flex: 1, minHeight: 0 }}>
      <Sider
        collapsible
        collapsed={layout.siderCollapsed}
        onCollapse={handleCollapse}
        width={240}
        collapsedWidth={52}
        theme={theme}
        className="ft-sider"
        trigger={null}
        style={isExpanded ? { display: 'none' } : undefined}
      >
        <LeftSidebar
          collapsed={layout.siderCollapsed}
          mainView={mainView}
          pluginPageId={activePluginPageId}
          onMainViewChange={handleMainViewChange}
          onToggleCollapse={() => handleCollapse(!layout.siderCollapsed)}
        />
      </Sider>
      <Layout className="ft-main">
        <TitleBar />
        {mainView === 'activity' ? (
          <ActivityPage
            onOpenSession={(sessionId) => {
              dispatch({ type: 'session/select', sessionId })
              setMainView('chat')
            }}
          />
        ) : mainView === 'ideas' ? (
          <IdeasPage />
        ) : mainView === 'skills' ? (
          <SkillsPanel onCreate={handleCreateSkill} />
        ) : mainView === 'plugins' ? (
          <PluginsPanel
            key={pluginsPanelKey}
            initialSelectedId={pluginConfigTarget ?? undefined}
            onCreate={handleCreatePlugin}
          />
        ) : mainView === 'automation' ? (
          automationTaken ? (
            <HostSlotOutlet name="shell.main.automation" />
          ) : (
            <Empty description="自动化插件未启用" style={{ marginTop: 64 }} />
          )
        ) : mainView === 'plugin' ? (
          pluginPageTaken ? (
            // One page at a time: the pack's nav item selects its own page via
            // `fatiao:open-plugin-page {pluginId}`. No cross-pack tab strip — each
            // channel keeps an independent detail page.
            <HostSlotOutlet name="shell.main.plugin" opts={{ filterId: activePluginPageId }} />
          ) : (
            <Empty description="插件页面未启用" style={{ marginTop: 64 }} />
          )
        ) : mainView === 'knowledge' && knowledgeTaken ? (
          <HostSlotOutlet name="shell.main.knowledge" />
        ) : mainView === 'settings' ? (
          <SettingsPanel tab={settingsTab} onTabChange={setSettingsTab} />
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
                <OutputPanel
                  expanded={isExpanded}
                  onToggleExpand={handleToggleExpand}
                  onCollapse={handleCollapseOutput}
                  onEnsureOpen={handleShowOutput}
                />
              </div>
            ) : null}
          </div>
        )}
      </Layout>
      </Layout>
    </div>
  )
}
