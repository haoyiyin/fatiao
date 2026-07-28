import { useRef, useState, useCallback, useEffect } from 'react'
import { Layout, Splitter, Typography } from 'antd'
import LeftSidebar from './LeftSidebar'
import ChatPanel from '../chat/ChatPanel'
import OutputPanel from '../output/OutputPanel'
import { loadLayout, saveLayout } from '../state/storage'
import type { LayoutState } from '../types/session'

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
  const [layout, setLayout] = useState<LayoutState>(() => loadLayout() ?? defaultLayout)
  const [rightExpanded, setRightExpanded] = useState(layout.rightExpanded)
  const prevSizesRef = useRef<[number, number]>(
    isValidSizes(layout.splitterSizes) ? [layout.splitterSizes[0], layout.splitterSizes[1]] : [70, 30]
  )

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

  return (
    <Layout style={{ height: '100vh' }}>
      <Sider
        collapsible
        collapsed={layout.siderCollapsed}
        onCollapse={handleCollapse}
        width={240}
        collapsedWidth={52}
        theme="light"
        style={{ borderRight: '1px solid #f0f0f0' }}
      >
        <LeftSidebar collapsed={layout.siderCollapsed} />
      </Sider>
      <Layout>
        <Splitter
          key={rightExpanded ? 'exp' : 'norm'}
          style={{ height: '100%' }}
          onResize={handleResize}>
          <Splitter.Panel
            defaultSize={`${layout.splitterSizes[0]}%`}
            min={rightExpanded ? 0 : '30%'}
            style={rightExpanded ? { display: 'none' } : undefined}>
            <ChatPanel />
          </Splitter.Panel>
          <Splitter.Panel
            defaultSize={`${layout.splitterSizes[1]}%`}
            min={rightExpanded ? '100%' : '20%'}>
            <OutputPanel expanded={rightExpanded} onToggleExpand={handleToggleExpand} />
          </Splitter.Panel>
        </Splitter>
        <div style={{
          height: 22,
          lineHeight: '22px',
          padding: '0 12px',
          background: '#fafafa',
          borderTop: '1px solid #f0f0f0',
          flexShrink: 0
        }}>
          <Text type="secondary" style={{ fontSize: 11 }}>
            发条 · {toolsCount} 工具 · agent 就绪
          </Text>
        </div>
      </Layout>
    </Layout>
  )
}
