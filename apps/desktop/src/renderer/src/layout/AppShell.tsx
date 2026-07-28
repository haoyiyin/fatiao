import { useRef, useState, useCallback, useEffect } from 'react'
import { Layout, Splitter, Typography } from 'antd'
import LeftSidebar from './LeftSidebar'
import ChatPanel from '../chat/ChatPanel'
import AutomationPanel from '../automation/AutomationPanel'
import OutputPanel from '../output/OutputPanel'
import { useSession } from '../state/SessionContext'
import { useSettings } from '../state/SettingsContext'
import { useAgentBridge } from '../hooks/useAgentBridge'
import { t } from '../i18n/i18n'
import { loadLayout, saveLayout } from '../state/storage'
import type { LayoutState } from '../types/session'

type MainView = 'chat' | 'automation'

const { Text } = Typography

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
  const { locale } = settings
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

  const outputVisible = hasArtifacts && !userCollapsed

  const { onSend, onStop, running } = useAgentBridge()

  const [toolsCount, setToolsCount] = useState<string>('…')

  useEffect(() => {
    let cancelled = false
    window.api
      .toolsList()
      .then((list) => {
        if (!cancelled && Array.isArray(list)) setToolsCount(String(list.length))
      })
      .catch(() => setToolsCount('?'))
    return () => { cancelled = true }
  }, [])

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
      const sizes: number[] = next ? [0, 100] : [...prevSizesRef.current]
      setLayout((curLayout) => {
        const nextLayout: LayoutState = { ...curLayout, rightExpanded: next, splitterSizes: sizes }
        saveLayout(nextLayout)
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
        const next = { ...prev, rightExpanded: false, splitterSizes: [...prevSizesRef.current] }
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
    <Layout className="ft-shell" style={{ height: '100vh' }}>
      <Sider
        collapsible
        collapsed={layout.siderCollapsed}
        onCollapse={handleCollapse}
        width={240}
        collapsedWidth={52}
        theme={settings.theme}
        className="ft-sider"
      >
        <LeftSidebar
          collapsed={layout.siderCollapsed}
          mainView={mainView}
          onMainViewChange={setMainView}
        />
      </Sider>
      <Layout className="ft-main">
        {mainView === 'automation' ? (
          <AutomationPanel />
        ) : outputVisible ? (
          <Splitter
            key={rightExpanded ? 'exp' : 'norm'}
            className="ft-splitter"
            onResize={handleResize}>
            <Splitter.Panel
              defaultSize={`${layout.splitterSizes[0]}%`}
              min={rightExpanded ? 0 : '30%'}
              style={rightExpanded ? { display: 'none' } : undefined}>
              <ChatPanel
                onSend={onSend}
                onStop={onStop}
                running={running}
                showResults={false}
              />
            </Splitter.Panel>
            <Splitter.Panel
              defaultSize={`${layout.splitterSizes[1]}%`}
              min={rightExpanded ? '100%' : '20%'}>
              <OutputPanel
                expanded={rightExpanded}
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
            showResults={hasArtifacts && userCollapsed}
            onShowResults={handleShowOutput}
          />
        )}
        <div className="ft-status">
          <Text className="ft-status-text">
            {t(locale, 'status.ready', { n: toolsCount })}
          </Text>
        </div>
      </Layout>
    </Layout>
  )
}
