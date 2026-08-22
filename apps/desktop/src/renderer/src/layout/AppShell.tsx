import { useRef, useState, useCallback, useEffect, type PointerEvent as ReactPointerEvent } from 'react'
import { FloatButton, Layout } from 'antd'
import { GlobalOutlined } from '@ant-design/icons'
import LeftSidebar from './LeftSidebar'
import ChatPanel from '../chat/ChatPanel'
import SkillsPanel from '../skills/SkillsPanel'
import PluginsPanel from '../plugins/PluginsPanel'
import AutomationPanel from '../automation/AutomationPanel'
import KnowledgePanel from '../knowledge/KnowledgePanel'
import SettingsPanel from './SettingsPanel'
import { OPEN_SETTINGS_MODEL_EVENT, type SettingsTabKey } from './settingsNav'
import OutputPanel from '../output/OutputPanel'
import { useSession } from '../state/SessionContext'
import { useSettings } from '../state/SettingsContext'
import { useAgentBridge } from '../hooks/useAgentBridge'
import ApprovalModal from '../chat/ApprovalModal'
import { loadLayout, saveLayout } from '../state/storage'
import type { LayoutState } from '../types/session'
import { requestComposerFill } from '../chat/composerFocus'
import { t } from '../i18n/i18n'

type MainView = 'chat' | 'skills' | 'plugins' | 'automation' | 'settings' | 'knowledge'

const { Sider } = Layout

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
  const { settings } = useSettings()
  const { store, dispatch } = useSession()
  const { onSend, onStop, running, askUserPrompt, onAskUserAnswer, todoSnapshot, subagentSnapshot, messageQueue, updateQueuedMessage, cancelQueuedMessage, approvalPrompt, onApprovalResolve, editAndRerun } = useAgentBridge()
  const [mainView, setMainView] = useState<MainView>('chat')
  /** Controlled settings sub-tab — composer jump sets 'model' before mainView=settings. */
  const [settingsTab, setSettingsTab] = useState<SettingsTabKey>('general')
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
      const pct = clampOverlayPct(((rect.right - ev.clientX) / rect.width) * 100)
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
    const unsub = window.api.browser.onReveal(() => {
      handleShowOutput()
      if (store.activeSessionId) {
        dispatch({ type: 'ui/selectBrowserTab', sessionId: store.activeSessionId })
      }
    })
    return unsub
  }, [handleShowOutput, store.activeSessionId, dispatch])

  // Composer "add custom model" → Settings Model tab (tab state owned here, not pending consume)
  useEffect(() => {
    const onOpenModel = () => {
      setSettingsTab('model')
      setMainView('settings')
      setRightExpanded(false)
    }
    window.addEventListener(OPEN_SETTINGS_MODEL_EVENT, onOpenModel)
    return () => window.removeEventListener(OPEN_SETTINGS_MODEL_EVENT, onOpenModel)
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
      todoSnapshot={todoSnapshot}
      subagentSnapshot={subagentSnapshot}
      messageQueue={messageQueue}
      updateQueuedMessage={updateQueuedMessage}
      cancelQueuedMessage={cancelQueuedMessage}
      askUserPrompt={askUserPrompt}
      onAskUserAnswer={onAskUserAnswer}
      onEditSave={(sessionId, messageId, content, kbIds, kbSegments, knowledgeBases) => editAndRerun(sessionId, messageId, content, kbIds, kbSegments, knowledgeBases)}
    />
  )

  return (
    <Layout className={`ft-shell${isExpanded ? ' ft-shell-expanded' : ''}`} style={{ height: '100vh' }}>
      <Sider
        collapsible
        collapsed={layout.siderCollapsed}
        onCollapse={handleCollapse}
        width={240}
        collapsedWidth={52}
        theme={settings.theme}
        className="ft-sider"
        trigger={null}
        style={isExpanded ? { display: 'none' } : undefined}
      >
        <LeftSidebar
          collapsed={layout.siderCollapsed}
          mainView={mainView}
          onMainViewChange={handleMainViewChange}
          onToggleCollapse={() => handleCollapse(!layout.siderCollapsed)}
        />
      </Sider>
      <Layout className="ft-main">
        {mainView === 'skills' ? (
          <SkillsPanel onCreate={handleCreateSkill} />
        ) : mainView === 'plugins' ? (
          <PluginsPanel onCreate={handleCreatePlugin} />
        ) : mainView === 'knowledge' ? (
          <KnowledgePanel />
        ) : mainView === 'automation' ? (
          <AutomationPanel
            onSend={onSend}
            onStop={onStop}
            running={running}
            todoSnapshot={todoSnapshot}
            messageQueue={messageQueue}
            updateQueuedMessage={updateQueuedMessage}
            cancelQueuedMessage={cancelQueuedMessage}
          />
        ) : mainView === 'settings' ? (
          <SettingsPanel tab={settingsTab} onTabChange={setSettingsTab} />
        ) : (
          <div className="ft-chat-host" ref={overlayHostRef}>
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
                />
              </div>
            ) : null}
            {!showOverlay && mainView === 'chat' && activeSession?.activeBrowserTab ? (
              <FloatButton
                className="ft-browser-reopen"
                icon={<GlobalOutlined />}
                tooltip={t(settings.locale, 'output.browserReopen')}
                onClick={() => {
                  handleShowOutput()
                  if (store.activeSessionId) {
                    dispatch({ type: 'ui/selectBrowserTab', sessionId: store.activeSessionId })
                  }
                }}
              />
            ) : null}
          </div>
        )}
      </Layout>
      <ApprovalModal
        prompt={approvalPrompt}
        locale={settings.locale}
        onResolve={onApprovalResolve}
      />
    </Layout>
  )
}
