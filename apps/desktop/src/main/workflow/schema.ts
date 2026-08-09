import { z } from 'zod'

/** code 节点沙箱执行超时（毫秒）。systemPrompt 同源引用，勿手写数字。 */
export const CODE_NODE_TIMEOUT_MS = 30_000

// ── ValueRef ──

export const ValueRefSchema = z.discriminatedUnion('src', [
  z.object({ src: z.literal('literal'), value: z.unknown() }),
  z.object({ src: z.literal('var'), name: z.string().min(1) }),
  z.object({ src: z.literal('lastResult'), path: z.string().optional() }),
  z.object({ src: z.literal('nodeResult'), nodeId: z.string().min(1), path: z.string().optional() }),
])

export type ValueRef = z.infer<typeof ValueRefSchema>

// ── Shared helpers ──

const positionSchema = z.object({ x: z.number(), y: z.number() })
const cmpOp = z.enum(['eq', 'neq', 'truthy', 'falsy', 'gt', 'lt'])

const whileCondition = z.object({
  op: cmpOp,
  left: ValueRefSchema,
  right: ValueRefSchema.optional(),
})

// ── Node data variants ──

const StartData = z.object({ kind: z.literal('start'), comment: z.string().optional() })
const EndData = z.object({ kind: z.literal('end'), comment: z.string().optional() })
const ToolData = z.object({
  kind: z.literal('tool'),
  toolId: z.string().min(1),
  args: z.record(z.string(), z.unknown()).default({}),
  label: z.string().optional(),
  comment: z.string().optional(),
})
const IfData = z.object({
  kind: z.literal('if'),
  op: cmpOp,
  left: ValueRefSchema,
  right: ValueRefSchema.optional(),
  comment: z.string().optional(),
})
const SwitchData = z.object({
  kind: z.literal('switch'),
  key: ValueRefSchema,
  cases: z.array(
    z.object({ value: z.union([z.string(), z.number(), z.boolean()]), port: z.string().min(1) }),
  ),
  defaultPort: z.string().min(1),
  comment: z.string().optional(),
})
const LoopData = z.object({
  kind: z.literal('loop'),
  mode: z.enum(['count', 'while']),
  count: z.number().int().positive().optional(),
  maxIterations: z.number().int().min(1).max(1000).default(100),
  while: whileCondition.optional(),
  comment: z.string().optional(),
})
const WaitData = z.object({
  kind: z.literal('wait'),
  ms: z.number().int().min(0).max(300_000),
  comment: z.string().optional(),
})
const ParallelData = z.object({
  kind: z.literal('parallel'),
  mode: z.enum(['all', 'race']).default('all'),
  maxConcurrency: z.number().int().min(1).max(4).default(1),
  comment: z.string().optional(),
})
const CodeData = z.object({
  kind: z.literal('code'),
  code: z.string().min(1),
  params: z.record(z.string(), ValueRefSchema).optional(),
  label: z.string().optional(),
  comment: z.string().optional(),
})
const ActionData = z.object({
  kind: z.literal('action'),
  actionId: z.string().min(1),
  params: z.record(z.string(), ValueRefSchema).optional(),
  label: z.string().optional(),
  comment: z.string().optional(),
})

// ── WorkflowNode (discriminated by type; data.kind automatically matches) ──

export const WorkflowNode = z.discriminatedUnion('type', [
  z.object({ id: z.string().min(1), type: z.literal('start'), position: positionSchema, data: StartData }),
  z.object({ id: z.string().min(1), type: z.literal('end'), position: positionSchema, data: EndData }),
  z.object({ id: z.string().min(1), type: z.literal('tool'), position: positionSchema, data: ToolData }),
  z.object({ id: z.string().min(1), type: z.literal('if'), position: positionSchema, data: IfData }),
  z.object({ id: z.string().min(1), type: z.literal('switch'), position: positionSchema, data: SwitchData }),
  z.object({ id: z.string().min(1), type: z.literal('loop'), position: positionSchema, data: LoopData }),
  z.object({ id: z.string().min(1), type: z.literal('wait'), position: positionSchema, data: WaitData }),
  z.object({ id: z.string().min(1), type: z.literal('parallel'), position: positionSchema, data: ParallelData }),
  z.object({ id: z.string().min(1), type: z.literal('code'), position: positionSchema, data: CodeData }),
  z.object({ id: z.string().min(1), type: z.literal('action'), position: positionSchema, data: ActionData }),
])

export type WorkflowNode = z.infer<typeof WorkflowNode>

// ── WorkflowEdge ──

export const WorkflowEdge = z.object({
  id: z.string().min(1),
  source: z.string().min(1),
  target: z.string().min(1),
  sourceHandle: z.string().optional(),
  targetHandle: z.string().optional(),
})

export type WorkflowEdge = z.infer<typeof WorkflowEdge>

// ── WorkflowDocument ──

export const WorkflowDocument = z.object({
  version: z.number().default(1),
  id: z.string().min(1),
  title: z.string(),
  createdAt: z.number(),
  updatedAt: z.number(),
  sessionId: z.string().nullable().optional(),
  entryNodeId: z.string().min(1),
  nodes: z.array(WorkflowNode),
  edges: z.array(WorkflowEdge),
  viewport: z.object({ x: z.number(), y: z.number(), zoom: z.number() }).optional(),
  codeApproval: z
    .object({
      status: z.enum(['approved', 'pending']),
      approvedAt: z.number().optional(),
    })
    .optional(),
  runMode: z.preprocess(
    (val) => (val === 'dry' ? 'sandbox' : val),
    z.enum(['sandbox', 'real'])
  ).default('sandbox'),
  inputs: z
    .array(
      z.object({
        name: z.string().min(1),
        schema: z.unknown().optional(),
        default: z.unknown().optional(),
      }),
    )
    .optional(),
  vars: z.record(z.string(), z.unknown()).optional(),
})

export type WorkflowDocument = z.infer<typeof WorkflowDocument>

// ── PatchOp ──

export const PatchOp = z.discriminatedUnion('op', [
  z.object({ op: z.literal('setNodePosition'), nodeId: z.string().min(1), position: z.object({ x: z.number(), y: z.number() }) }),
  z.object({ op: z.literal('setNode'), node: WorkflowNode }),
  z.object({ op: z.literal('removeNode'), nodeId: z.string().min(1) }),
  z.object({ op: z.literal('setEdge'), edge: WorkflowEdge }),
  z.object({ op: z.literal('removeEdge'), edgeId: z.string().min(1) }),
  z.object({ op: z.literal('setTitle'), title: z.string() }),
  z.object({ op: z.literal('setViewport'), viewport: z.object({ x: z.number(), y: z.number(), zoom: z.number() }) }),
  z.object({ op: z.literal('setSessionId'), sessionId: z.string().nullable() }),
  z.object({ op: z.literal('setRunMode'), runMode: z.preprocess((v) => v === 'dry' ? 'sandbox' : v, z.enum(['sandbox', 'real'])) }),
  z.object({ op: z.literal('replace'), workflow: WorkflowDocument }),
  z.object({ op: z.literal('setVars'), vars: z.record(z.string(), z.unknown()) }),
  z.object({ op: z.literal('setInputs'), inputs: z.array(z.object({ name: z.string().min(1), schema: z.unknown().optional(), default: z.unknown().optional() })) }),
])

export type PatchOp = z.infer<typeof PatchOp>

// ── IPC apply params ──

export const WorkflowApplyParams = z.object({
  sessionId: z.string().optional(),
  workflowId: z.string().optional(),
  mode: z.enum(['replace', 'patch']),
  workflow: z.unknown().optional(),
  ops: z.array(z.unknown()).optional(),
})

export type WorkflowApplyParams = z.infer<typeof WorkflowApplyParams>

// ── Lenient parse for IPC replace mode (fill id/timestamps if missing) ──

export const WorkflowReplaceInput = z.object({
  id: z.string().optional(),
  title: z.string().optional(),
  sessionId: z.string().nullable().optional(),
  nodes: z.array(WorkflowNode).optional(),
  edges: z.array(WorkflowEdge).optional(),
  entryNodeId: z.string().optional(),
  viewport: z.object({ x: z.number(), y: z.number(), zoom: z.number() }).optional(),
  version: z.number().optional(),
  runMode: z.preprocess((v) => v === 'dry' ? 'sandbox' : v, z.enum(['sandbox', 'real'])).optional(),
  inputs: z
    .array(z.object({ name: z.string().min(1), schema: z.unknown().optional(), default: z.unknown().optional() }))
    .optional(),
  vars: z.record(z.string(), z.unknown()).optional(),
}).passthrough()

export type WorkflowReplaceInput = z.infer<typeof WorkflowReplaceInput>

// ── Structural validation (no registry dependency) ──

export function validateWorkflow(doc: WorkflowDocument): string | null {
  const startNodes = doc.nodes.filter((n) => n.type === 'start')
  if (startNodes.length !== 1) return 'Workflow must have exactly one start node'
  if (doc.entryNodeId !== startNodes[0].id) return 'entryNodeId must point to the start node'
  return null
}
