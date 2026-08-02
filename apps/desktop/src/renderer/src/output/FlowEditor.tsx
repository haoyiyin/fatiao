import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  ReactFlow,
  ReactFlowProvider,
  Background,
  Controls,
  MiniMap,
  useNodesState,
  useEdgesState,
  useReactFlow,
  type Node,
  type Edge,
  type NodeChange,
  type EdgeChange
} from '@xyflow/react'
import '@xyflow/react/dist/style.css'
import { Drawer, Empty, Tag } from 'antd'
import { useSettings } from '../state/SettingsContext'
import { t } from '../i18n/i18n'
import { flowNodeTypes } from './flowNodeTypes'
import { getNodeTitle } from './nodeDisplay'

import type { NodeRunStatus } from '../types/workflow'

interface FlowEditorProps {
  workflowId?: string | null
  sessionId: string | null
  onWorkflowId?: (id: string) => void
  nodeStatus?: Record<string, NodeRunStatus>
  running?: boolean
  nodeResults?: Record<string, NodeEndResult>
}

export interface NodeEndResult {
  ok?: boolean
  message?: string
  result?: unknown
  dry?: boolean
}

// Transparent status tints — readable on light + dark canvas
const STATUS_COLORS: Record<NodeRunStatus, { border: string; bg: string } | null> = {
  running: { border: '#1677ff', bg: 'rgba(22, 119, 255, 0.18)' },
  ok: { border: '#52c41a', bg: 'rgba(82, 196, 26, 0.16)' },
  fail: { border: '#ff4d4f', bg: 'rgba(255, 77, 79, 0.16)' },
  idle: null,
  skipped: { border: 'var(--ft-flow-node-border)', bg: 'rgba(128, 128, 128, 0.12)' }
}

interface DocNode {
  id: string
  type: string
  position: { x: number; y: number }
  data: {
    kind?: string
    toolId?: string
    label?: string
    [key: string]: unknown
  }
}

interface DocEdge {
  id: string
  source: string
  target: string
  sourceHandle?: string
  targetHandle?: string
}

interface WorkflowDoc {
  id: string
  nodes: DocNode[]
  edges: DocEdge[]
}

function docToXYFlow(
  doc: WorkflowDoc,
  locale: 'zh' | 'en'
): { nodes: Node[]; edges: Edge[] } {
  const nodes: Node[] = doc.nodes.map((n) => {
    const kind = n.data?.kind ?? n.type
    const label = getNodeTitle(n as { data?: Record<string, unknown>; type?: string }, locale)
    return {
      id: n.id,
      type: n.type,
      position: n.position,
      data: { ...n.data, kind, label }
    }
  })

  const edges: Edge[] = doc.edges.map((e) => ({
    id: e.id,
    source: e.source,
    target: e.target,
    sourceHandle: e.sourceHandle ?? undefined,
    targetHandle: e.targetHandle ?? undefined
  }))

  return { nodes, edges }
}

function FlowEditorInner({
  workflowId,
  sessionId,
  onWorkflowId,
  nodeStatus,
  running: _running,
  nodeResults
}: FlowEditorProps): JSX.Element {
  const { settings } = useSettings()
  const { locale } = settings
  const [baseNodes, setBaseNodes, onNodesChangeBase] = useNodesState<Node>([])
  const [edges, setEdges, onEdgesChangeBase] = useEdgesState<Edge>([])
  const [drawerNode, setDrawerNode] = useState<Node | null>(null)
  const { fitView } = useReactFlow()

  // fitView on first meaningful load only (0 → N)
  const didInitialFitRef = useRef(false)
  // suppress workflow:changed reload for own setNodePosition echo (ms timestamp)
  const suppressReloadUntilRef = useRef(0)

  // Merge nodeStatus into nodes without wiping positions
  const nodes = useMemo(() => {
    if (!nodeStatus) return baseNodes
    return baseNodes.map((n) => {
      const s = nodeStatus[n.id]
      if (!s || s === 'idle') return n
      const c = STATUS_COLORS[s]
      if (!c) return n
      return {
        ...n,
        style: { ...n.style, borderColor: c.border, backgroundColor: c.bg }
      }
    })
  }, [baseNodes, nodeStatus])

  const empty = useMemo(() => nodes.length === 0, [nodes])
  const onWorkflowIdRef = useRef(onWorkflowId)
  onWorkflowIdRef.current = onWorkflowId

  // ── Load ──
  const load = useCallback(async () => {
    try {
      const result = (await window.api.workflowGet({
        workflowId: workflowId ?? undefined,
        sessionId: sessionId ?? undefined
      })) as { ok: boolean; value?: WorkflowDoc }

      if (!result?.ok || !result?.value) return

      const doc = result.value
      const { nodes: xyNodes, edges: xyEdges } = docToXYFlow(doc, locale)
      setBaseNodes(xyNodes)
      setEdges(xyEdges)

      // fitView only on first population (0→N), never on subsequent reloads
      if (!didInitialFitRef.current && xyNodes.length > 0) {
        didInitialFitRef.current = true
        // defer so ReactFlow has rendered new nodes before fitting
        setTimeout(() => fitView({ duration: 200 }), 50)
      }

      if (doc.id && onWorkflowIdRef.current) {
        onWorkflowIdRef.current(doc.id)
      }
    } catch {
      // workflowGet not available on main side — ignore
    }
  }, [workflowId, sessionId, setBaseNodes, setEdges, locale])

  useEffect(() => {
    load()
  }, [load])

  // ── Remote change listener ──
  useEffect(() => {
    const unsub = window.api.onWorkflowChanged((payload) => {
      // skip echo-back from own setNodePosition
      if (Date.now() < suppressReloadUntilRef.current) return

      const p = payload as { workflowId?: string; sessionId?: string }
      if (
        p.workflowId === workflowId ||
        p.sessionId === sessionId ||
        (!p.workflowId && !p.sessionId)
      ) {
        load()
      }
    })
    return () => {
      unsub()
    }
  }, [workflowId, sessionId, load])

  // ── Selection-only node/edge changes (no doc write) ──
  const handleNodesChange = useCallback(
    (changes: NodeChange[]) => {
      onNodesChangeBase(changes)
    },
    [onNodesChangeBase]
  )

  const handleEdgesChange = useCallback(
    (changes: EdgeChange[]) => {
      onEdgesChangeBase(changes)
    },
    [onEdgesChangeBase]
  )

  // ── Drag persistence ──
  const handleNodeDragStop = useCallback(
    (_event: unknown, node: Node) => {
      // suppress echo-back reload for 500ms after own position update
      suppressReloadUntilRef.current = Date.now() + 500

      window.api.workflowApply({
        workflowId: workflowId ?? undefined,
        sessionId: sessionId ?? undefined,
        mode: 'patch',
        ops: [{ op: 'setNodePosition', nodeId: node.id, position: node.position }]
      }).catch(() => {
        // best-effort persist, ignore failures
      })
    },
    [workflowId, sessionId]
  )

  // ── Node click → drawer ──
  const handleNodeClick = useCallback(
    (_event: React.MouseEvent, node: Node) => {
      setDrawerNode(node)
    },
    []
  )

  const handleDrawerClose = useCallback(() => {
    setDrawerNode(null)
  }, [])

  // ── Drawer content ──
  const drawerData = drawerNode?.data as Record<string, unknown> | undefined
  const result = drawerNode ? nodeResults?.[drawerNode.id] : undefined

  return (
    <div className="ft-flow-host">
      <ReactFlow
        className="ft-flow-canvas"
        nodeTypes={flowNodeTypes}
        nodes={nodes}
        edges={edges}
        onNodesChange={handleNodesChange}
        onEdgesChange={handleEdgesChange}
        onNodeClick={handleNodeClick}
        onNodeDragStop={handleNodeDragStop}
        nodesDraggable={true}
        nodesConnectable={false}
        elementsSelectable={true}
        deleteKeyCode={null}
        panOnDrag
        proOptions={{ hideAttribution: true }}
        colorMode={settings.theme === 'dark' ? 'dark' : 'light'}
      >
        <Background color="var(--ft-flow-grid)" gap={18} size={1} />
        <Controls />
        <MiniMap
          pannable
          zoomable
          maskColor="var(--ft-flow-minimap-mask)"
          nodeColor="var(--ft-flow-node-bg)"
        />
      </ReactFlow>
      {empty && (
        <div
          style={{
            position: 'absolute',
            inset: 0,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            pointerEvents: 'none'
          }}>
          <Empty
            description={t(locale, 'output.workflowEmpty')}
            image={Empty.PRESENTED_IMAGE_SIMPLE}
          />
        </div>
      )}
      <Drawer
        title={t(locale, 'output.drawer.title')}
        open={drawerNode !== null}
        onClose={handleDrawerClose}
        size="default"
        destroyOnClose
      >
        {drawerNode && drawerData && (
          <table style={{ width: '100%', fontSize: 13, borderCollapse: 'collapse' }}>
            <tbody>
              <DrawerRow label={t(locale, 'output.drawer.id')} value={drawerNode.id} />
              <DrawerRow
                label={t(locale, 'output.drawer.type')}
                value={String(drawerNode.type ?? drawerData.kind ?? '–')}
              />
              <DrawerRow
                label={t(locale, 'output.drawer.kind')}
                value={String(drawerData.kind ?? '–')}
              />
              {drawerData.comment != null && String(drawerData.comment).trim().length > 0 && (
                <DrawerRow
                  label={t(locale, 'output.drawer.comment')}
                  value={String(drawerData.comment)}
                />
              )}
              {(drawerData.kind === 'wait' || drawerNode.type === 'wait') &&
                drawerData.ms != null && (
                  <DrawerRow
                    label={t(locale, 'output.drawer.waitMs')}
                    value={
                      typeof drawerData.ms === 'number'
                        ? drawerData.ms >= 1000 && drawerData.ms % 1000 === 0
                          ? `${drawerData.ms} ms (${drawerData.ms / 1000}s)`
                          : drawerData.ms >= 1000
                            ? `${drawerData.ms} ms (${(drawerData.ms / 1000).toFixed(1)}s)`
                            : `${drawerData.ms} ms`
                        : String(drawerData.ms)
                    }
                  />
                )}
              {drawerData.toolId != null && (
                <DrawerRow
                  label={t(locale, 'output.drawer.toolId')}
                  value={String(drawerData.toolId)}
                />
              )}
              {drawerData.args != null && (
                <tr>
                  <td style={tdLabelStyle}>{t(locale, 'output.drawer.args')}</td>
                  <td style={tdValueStyle}>
                    <pre style={preStyle}>
                      {typeof drawerData.args === 'string'
                        ? drawerData.args
                        : JSON.stringify(drawerData.args, null, 2)}
                    </pre>
                  </td>
                </tr>
              )}
              <tr><td colSpan={2}><hr style={{ border: 'none', borderTop: '1px solid var(--ft-border)', margin: '8px 0' }} /></td></tr>
              {result ? (
                <>
                  <DrawerRow
                    label={t(locale, 'output.drawer.lastStatus')}
                    value={
                      <span>
                        <Tag color={result.ok ? 'green' : 'red'}>
                          {result.ok ? 'OK' : 'FAIL'}
                        </Tag>
                        {result.dry && (
                          <Tag color="orange">{t(locale, 'output.drawer.dry')}</Tag>
                        )}
                      </span>
                    }
                  />
                  {result.message && (
                    <DrawerRow label={t(locale, 'output.drawer.lastMessage')} value={result.message} />
                  )}
                  {result.result != null && (
                    <tr>
                      <td style={tdLabelStyle}>{t(locale, 'output.drawer.lastResult')}</td>
                      <td style={tdValueStyle}>
                        <pre style={preStyle}>
                          {typeof result.result === 'string'
                            ? result.result
                            : JSON.stringify(result.result, null, 2)}
                        </pre>
                      </td>
                    </tr>
                  )}
                </>
              ) : (
                <tr>
                  <td colSpan={2} style={{ color: 'var(--ft-text-secondary)', fontStyle: 'italic', padding: '4px 8px' }}>
                    {t(locale, 'output.drawer.noRun')}
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        )}
      </Drawer>
    </div>
  )
}

const tdLabelStyle: React.CSSProperties = {
  padding: '4px 8px',
  fontWeight: 600,
  whiteSpace: 'nowrap',
  verticalAlign: 'top',
  color: 'var(--ft-text-secondary)',
  width: 1
}

const tdValueStyle: React.CSSProperties = {
  padding: '4px 8px',
  wordBreak: 'break-all',
  verticalAlign: 'top'
}

const preStyle: React.CSSProperties = {
  margin: 0,
  fontSize: 12,
  whiteSpace: 'pre-wrap',
  wordBreak: 'break-all',
  maxHeight: 160,
  overflow: 'auto',
  background: 'var(--ft-bg-elevated)',
  padding: '6px 8px',
  borderRadius: 4
}

function DrawerRow({
  label,
  value
}: {
  label: string
  value: React.ReactNode
}): JSX.Element {
  return (
    <tr>
      <td style={tdLabelStyle}>{label}</td>
      <td style={tdValueStyle}>{value}</td>
    </tr>
  )
}

export default function FlowEditor(props: FlowEditorProps): JSX.Element {
  return (
    <ReactFlowProvider>
      <FlowEditorInner {...props} />
    </ReactFlowProvider>
  )
}
