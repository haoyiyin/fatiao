import { memo } from 'react'
import { Handle, Position, type NodeProps } from '@xyflow/react'

export type FlowNodeData = {
  label: string
  kind: string
  toolId?: string
  [key: string]: unknown
}

function BaseNode({
  data,
  selected,
  color,
  children,
}: {
  data: FlowNodeData
  selected?: boolean
  color?: string
  children?: React.ReactNode
}): JSX.Element {
  return (
    <div
      className={`ft-flow-node${selected ? ' ft-flow-node-selected' : ''}`}
      style={{
        borderColor: selected ? 'var(--ft-accent)' : color ?? 'var(--ft-flow-node-border)',
        boxShadow: selected ? '0 0 0 1px var(--ft-accent)' : undefined,
      }}>
      {children ?? data.label}
    </div>
  )
}

export const StartFlowNode = memo(function StartFlowNode({ data, selected }: NodeProps) {
  const d = data as FlowNodeData
  return (
    <BaseNode data={d} selected={selected} color="#52c41a">
      <Handle type="source" position={Position.Right} id="out" />
      {d.label}
    </BaseNode>
  )
})

export const EndFlowNode = memo(function EndFlowNode({ data, selected }: NodeProps) {
  const d = data as FlowNodeData
  return (
    <BaseNode data={d} selected={selected} color="#8c8c8c">
      <Handle type="target" position={Position.Left} id="in" />
      {d.label}
    </BaseNode>
  )
})

export const ToolFlowNode = memo(function ToolFlowNode({ data, selected }: NodeProps) {
  const d = data as FlowNodeData
  return (
    <BaseNode data={d} selected={selected} color="#1677ff">
      <Handle type="target" position={Position.Left} id="in" />
      <div>{d.label}</div>
      {d.toolId && <div style={{ fontSize: 10, opacity: 0.7 }}>{d.toolId}</div>}
      <Handle type="source" position={Position.Right} id="out" />
    </BaseNode>
  )
})

export const WaitFlowNode = memo(function WaitFlowNode({ data, selected }: NodeProps) {
  const d = data as FlowNodeData
  return (
    <BaseNode data={d} selected={selected} color="#faad14">
      <Handle type="target" position={Position.Left} id="in" />
      {d.label}
      <Handle type="source" position={Position.Right} id="out" />
    </BaseNode>
  )
})

export const IfFlowNode = memo(function IfFlowNode({ data, selected }: NodeProps) {
  const d = data as FlowNodeData
  return (
    <BaseNode data={d} selected={selected} color="#722ed1">
      <Handle type="target" position={Position.Left} id="in" />
      {d.label}
      <Handle
        type="source"
        position={Position.Right}
        id="true"
        style={{ top: '30%' }}
        title="true"
      />
      <Handle
        type="source"
        position={Position.Right}
        id="false"
        style={{ top: '70%' }}
        title="false"
      />
      <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 9, marginTop: 2 }}>
        <span>T</span>
        <span>F</span>
      </div>
    </BaseNode>
  )
})

export const LoopFlowNode = memo(function LoopFlowNode({ data, selected }: NodeProps) {
  const d = data as FlowNodeData
  return (
    <BaseNode data={d} selected={selected} color="#13c2c2">
      <Handle type="target" position={Position.Left} id="in" />
      {d.label}
      <Handle type="source" position={Position.Bottom} id="body" style={{ left: '35%' }} title="body" />
      <Handle type="source" position={Position.Right} id="done" title="done" />
      <div style={{ fontSize: 9, marginTop: 2 }}>body↓ done→</div>
    </BaseNode>
  )
})

export const SwitchFlowNode = memo(function SwitchFlowNode({ data, selected }: NodeProps) {
  const d = data as FlowNodeData
  return (
    <BaseNode data={d} selected={selected} color="#eb2f96">
      <Handle type="target" position={Position.Left} id="in" />
      {d.label}
      <Handle type="source" position={Position.Right} id="default" style={{ top: '30%' }} />
      <Handle type="source" position={Position.Right} id="case:0" style={{ top: '70%' }} />
      <div style={{ fontSize: 9 }}>def / case</div>
    </BaseNode>
  )
})

export const ParallelFlowNode = memo(function ParallelFlowNode({ data, selected }: NodeProps) {
  const d = data as FlowNodeData
  return (
    <BaseNode data={d} selected={selected} color="#2f54eb">
      <Handle type="target" position={Position.Left} id="in" />
      {d.label}
      <Handle type="source" position={Position.Right} id="branch:0" style={{ top: '25%' }} />
      <Handle type="source" position={Position.Right} id="branch:1" style={{ top: '50%' }} />
      <Handle type="source" position={Position.Right} id="done" style={{ top: '75%' }} />
      <div style={{ fontSize: 9 }}>b0 / b1 / done</div>
    </BaseNode>
  )
})

export const CodeFlowNode = memo(function CodeFlowNode({ data, selected }: NodeProps) {
  const d = data as FlowNodeData & { code?: string; module?: string }
  const codeText = d.code ?? d.module ?? ''
  const lines = codeText.split('\n').filter((l) => l.trim().length > 0)
  const preview = lines.slice(0, 2).join('\n')
  const truncated = preview.length > 80 ? preview.slice(0, 80) + '…' : preview
  return (
    <BaseNode data={d} selected={selected} color="#fa8c16">
      <Handle type="target" position={Position.Left} id="in" />
      {d.label}
      {truncated && (
        <div
          style={{
            fontSize: 10,
            opacity: 0.65,
            marginTop: 2,
            fontFamily: 'var(--ft-font-mono, monospace)',
            whiteSpace: 'pre-wrap',
            wordBreak: 'break-all',
            maxWidth: 180,
          }}
          title={preview}
        >
          {truncated}
        </div>
      )}
      <Handle type="source" position={Position.Right} id="out" />
    </BaseNode>
  )
})

export const ActionFlowNode = memo(function ActionFlowNode({ data, selected }: NodeProps) {
  const d = data as FlowNodeData & { actionId?: string }
  return (
    <BaseNode data={d} selected={selected} color="#52c41a">
      <Handle type="target" position={Position.Left} id="in" />
      {d.label}
      {d.actionId && (
        <div style={{ fontSize: 10, opacity: 0.65, marginTop: 2 }}>{d.actionId}</div>
      )}
      <Handle type="source" position={Position.Right} id="out" />
    </BaseNode>
  )
})

export const flowNodeTypes = {
  start: StartFlowNode,
  end: EndFlowNode,
  tool: ToolFlowNode,
  wait: WaitFlowNode,
  if: IfFlowNode,
  loop: LoopFlowNode,
  switch: SwitchFlowNode,
  parallel: ParallelFlowNode,
  code: CodeFlowNode,
  action: ActionFlowNode,
}
