import { useRef, useState, useCallback, useEffect } from 'react'
import { Layout, Splitter } from 'antd'
import LeftSidebar from './LeftSidebar'
import ChatPanel from '../chat/ChatPanel'
import AutomationPanel from '../automation/AutomationPanel'
import OutputPanel from '../output/OutputPanel'
import { useSession } from '../state/SessionContext'
import { useSettings } from '../state/SettingsContext'
import { useAgentBridge } from '../hooks/useAgentBridge'
import AskUserModal from '../chat/AskUserModal'
import { loadLayout, saveLayout } from '../state/storage'
import type { LayoutState } from '../types/session'

type MainView = 'chat' | 'automation'

const { Sider } = Layout

const defaultLayout: LayoutState = {
  siderCollapsed: false,
  splitterSizes: [70, 30],
  rightExpanded: false
}

function isValidSizes(sizes: number[]): sizes is [number, number] {
  if (sizes.length !== 2) return false
  const sum = sizes[0] + sizes[1]
  return sum > 90 && sum < 110
}

export default function AppShell(): JSX.Element {
  const { settings } = useSettings()
  const { store } = useSession()
  const { onSend, onStop, running, askUserPrompt, onAskUserAnswer } = useAgentBridge()
  const [mainView, setMainView] = useState<MainView>('chat')
  const [layout, setLayout] = useState<LayoutState>(() => loadLayout() ?? defaultLayout)
  const [rightExpanded, setRightExpanded] = useState(layout.rightExpanded)
  const prevSizesRef = useRef<[number, number]>(
    isValidSizes(layout.splitterSizes) ? [layout.splitterSizes[0], layout.splitterSizes[1]] : [70, 30]
  )

  // Per-session collapse tracking
  const [collapsedMap, setCollapsedMap] = useState<Record<string, boolean>>({})
  const prevCountRef = useRef<Record<string, number>>({})

  const active = store.sessions.find((s) => s.id === store.activeSessionId)
  const artifactCount = active?.artifacts.length ?? 0
  const hasArtifacts = artifactCount > 0
  const hasWorkflow = Boolean(active?.workflowId)
  // Always allow right panel when a task is selected (canvas can load by sessionId).
  const hasActiveTask = Boolean(store.activeSessionId)
  const userCollapsed = store.activeSessionId ? !!collapsedMap[store.activeSessionId] : false

  useEffect(() => {
    const id = store.activeSessionId
    if (!id) return
    const prev = prevCountRef.current[id] ?? 0
    const next = artifactCount
    if (prev === 0 && next > 0) {
      // auto-show on 0→N
      setCollapsedMap((m) => {
        if (!m[id]) return m
        const { [id]: _, ...rest } = m
        return rest
      })
    }
    if (next === 0 && collapsedMap[id]) {
      // cleanup on artifacts→0
      setCollapsedMap((m) => {
        const { [id]: _, ...rest } = m
        return rest
      })
    }
    prevCountRef.current[id] = next
  }, [store.activeSessionId, artifactCount])

  // Auto-show when workflowId appears 0→N
  const workflowIdRef = useRef<string | null | undefined>(undefined)
  useEffect(() => {
    const id = store.activeSessionId
    if (!id) return
    const prev = workflowIdRef.current
    const next = active?.workflowId
    if (!prev && next) {
      setCollapsedMap((m) => {
        if (!m[id]) return m
        const { [id]: _, ...rest } = m
        return rest
      })
    }
    workflowIdRef.current = next
  }, [store.activeSessionId, active?.workflowId])

  const outputVisible = (hasWorkflow || hasArtifacts || hasActiveTask) && !userCollapsed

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
      // Controlled Panel size={isExpanded?100%:…} fills width; only persist flag.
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
    setCollapsedMap((m) => ({ ...m, [store.activeSessionId!]: true }))
    if (rightExpanded) {
      setRightExpanded(false)
      setLayout((prev) => {
        const next: LayoutState = { ...prev, rightExpanded: false }
        saveLayout(next)
        return next
      })
    }
  }, [store.activeSessionId, rightExpanded])

  const handleShowOutput = useCallback(() => {
    if (!store.activeSessionId) return
    setCollapsedMap((m) => {
      const { [store.activeSessionId!]: _, ...rest } = m
      return rest
    })
  }, [store.activeSessionId])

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
          onMainViewChange={setMainView}
          onToggleCollapse={() => handleCollapse(!layout.siderCollapsed)}
        />
      </Sider>
      <Layout className="ft-main">
        {mainView === 'automation' ? (
          <AutomationPanel />
        ) : outputVisible ? (
          <Splitter
            key="norm"
            className="ft-splitter"
            onResize={handleResize}>
            <Splitter.Panel
              size={isExpanded ? '0%' : `${layout.splitterSizes[0]}%`}
              min={isExpanded ? 0 : '30%'}
              resizable={!isExpanded}>
              <ChatPanel
                onSend={onSend}
                onStop={onStop}
                running={running}
                showResults={false}
              />
            </Splitter.Panel>
            <Splitter.Panel
              size={isExpanded ? '100%' : `${layout.splitterSizes[1]}%`}
              min={isExpanded ? 0 : '20%'}>
              <OutputPanel
                expanded={isExpanded}
                onToggleExpand={handleToggleExpand}
                onCollapse={handleCollapseOutput}
              />
            </Splitter.Panel>
          </Splitter>
        ) : (
          <ChatPanel
            onSend={onSend}
            onStop={onStop}
            running={running}
            showResults={(hasArtifacts || hasWorkflow) && userCollapsed}
            onShowResults={handleShowOutput}
          />
        )}
      </Layout>
      <AskUserModal
        prompt={askUserPrompt}
        locale={settings.locale}
        onAnswer={onAskUserAnswer}
      />
    </Layout>
  )
}
