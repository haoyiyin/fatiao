import { useCallback, useEffect, useMemo, useRef } from 'react'
import {
  ReactFlow,
  ReactFlowProvider,
  Background,
  Controls,
  MiniMap,
  useNodesState,
  useEdgesState,
  type Node,
  type Edge,
  type NodeChange,
  type EdgeChange
} from '@xyflow/react'
import '@xyflow/react/dist/style.css'
import { Empty } from 'antd'
import { useSettings } from '../state/SettingsContext'
import { t } from '../i18n/i18n'
import { flowNodeTypes } from './flowNodeTypes'

import type { NodeRunStatus } from '../types/workflow'

interface FlowEditorProps {
  workflowId?: string | null
  sessionId: string | null
  onWorkflowId?: (id: string) => void
  nodeStatus?: Record<string, NodeRunStatus>
  running?: boolean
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

function docToXYFlow(doc: WorkflowDoc): { nodes: Node[]; edges: Edge[] } {
  const nodes: Node[] = doc.nodes.map((n) => {
    const kind = n.data?.kind ?? n.type
    const toolId = (n.data as { toolId?: string }).toolId
    const label = toolId ? `${n.type} · ${toolId}` : kind
    return {
      id: n.id,
      type: n.type,
      position: n.position,
      data: { ...n.data, kind: n.type, label }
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
  running: _running
}: FlowEditorProps): JSX.Element {
  const { settings } = useSettings()
  const { locale } = settings
  const [baseNodes, setBaseNodes, onNodesChangeBase] = useNodesState<Node>([])
  const [edges, setEdges, onEdgesChangeBase] = useEdgesState<Edge>([])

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
      const { nodes: xyNodes, edges: xyEdges } = docToXYFlow(doc)
      setBaseNodes(xyNodes)
      setEdges(xyEdges)

      if (doc.id && onWorkflowIdRef.current) {
        onWorkflowIdRef.current(doc.id)
      }
    } catch {
      // workflowGet not available on main side — ignore
    }
  }, [workflowId, sessionId, setBaseNodes, setEdges])

  useEffect(() => {
    load()
  }, [load])

  // ── Remote change listener ──
  useEffect(() => {
    const unsub = window.api.onWorkflowChanged((payload) => {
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

  return (
    <div className="ft-flow-host">
      <ReactFlow
        className="ft-flow-canvas"
        nodeTypes={flowNodeTypes}
        nodes={nodes}
        edges={edges}
        onNodesChange={handleNodesChange}
        onEdgesChange={handleEdgesChange}
        nodesDraggable={false}
        nodesConnectable={false}
        elementsSelectable={true}
        deleteKeyCode={null}
        panOnDrag
        fitView
        proOptions={{ hideAttribution: true }}
        colorMode={settings.theme === 'dark' ? 'dark' : 'light'}
      >
        <Background color="var(--ft-flow-grid)" gap={18} size={1} />
        <Controls />
        <MiniMap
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
    </div>
  )
}

export default function FlowEditor(props: FlowEditorProps): JSX.Element {
  return (
    <ReactFlowProvider>
      <FlowEditorInner {...props} />
    </ReactFlowProvider>
  )
}
