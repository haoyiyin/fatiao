import { z } from 'zod'
import type { Observation, ToolDef } from './types'
import { register, listTools } from './registry'
import {
  getWorkflow,
  getWorkflowBySession,
  saveWorkflow,
  createEmptyWorkflow,
  applyOps,
  genWorkflowId,
} from '../workflow/store'
import {
  WorkflowReplaceInput,
  PatchOp,
  validateWorkflow,
} from '../workflow/schema'
import type { WorkflowDocument as WorkflowDocumentType, PatchOp as PatchOpType } from '../workflow/schema'
import { getCurrentAgentSessionId } from '../agent/runContext'
import { broadcastWorkflowChanged } from '../workflow/notify'

function resolveSessionId(explicit?: string): string | undefined {
  return explicit ?? getCurrentAgentSessionId() ?? undefined
}

function notifyDoc(doc: WorkflowDocumentType): void {
  broadcastWorkflowChanged({ workflowId: doc.id, sessionId: doc.sessionId })
}

// ── Tool validation (same pattern as ipc.ts) ──

function validateToolNodes(
  nodes: WorkflowDocumentType['nodes'],
  registryTools: { name: string }[],
): string | null {
  const names = new Set(registryTools.map((t) => t.name))
  for (const node of nodes) {
    if (node.type === 'tool' && node.data.kind === 'tool' && node.data.toolId) {
      if (!names.has(node.data.toolId)) {
        return `Tool not registered: "${node.data.toolId}" on node "${node.id}"`
      }
    }
  }
  return null
}

// ── Tool defs ──

export const WORKFLOW_TOOLS: ToolDef[] = [
  {
    name: 'workflow.get',
    description: '读取当前任务绑定的 workflow 图 JSON（WorkflowDocument）。优先传 sessionId。',
    schema: z.object({
      sessionId: z.string().optional(),
      workflowId: z.string().optional(),
    }),
    fn: (args): Observation => {
      const raw = args as { sessionId?: string; workflowId?: string }
      const sessionId = resolveSessionId(raw.sessionId)
      const workflowId = raw.workflowId

      let doc: WorkflowDocumentType | null = null
      if (workflowId) {
        doc = getWorkflow(workflowId)
      } else if (sessionId) {
        doc = getWorkflowBySession(sessionId)
      } else {
        return { ok: false, message: 'need sessionId or workflowId' }
      }

      if (!doc) return { ok: false, message: 'Workflow not found' }
      return { ok: true, value: doc }
    },
  },
  {
    name: 'workflow.apply',
    description: '创建或修改 workflow 图。mode=replace 提交完整图；mode=patch 用 ops 增量改。节点 tool.toolId 必须是已注册英文 tool id（如 mouse.moveTo）。',
    schema: z.object({
      sessionId: z.string().optional(),
      workflowId: z.string().optional(),
      mode: z.enum(['replace', 'patch']),
      workflow: z.unknown().optional(),
      ops: z.array(z.unknown()).optional(),
    }),
    fn: (args): Observation => {
      const raw = args as {
        sessionId?: string
        workflowId?: string
        mode: 'replace' | 'patch'
        workflow?: unknown
        ops?: unknown[]
      }
      const sessionId = resolveSessionId(raw.sessionId)
      const { workflowId, mode, workflow, ops } = raw

      const toolList = listTools()
      const now = Date.now()

      if (mode === 'replace') {
        // Parse input via same schema as IPC
        const parsed = WorkflowReplaceInput.safeParse(workflow ?? {})
        if (!parsed.success) {
          return {
            ok: false,
            message: parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '),
          }
        }

        const input = parsed.data
        const id = input.id ?? workflowId ?? genWorkflowId()
        const doc: WorkflowDocumentType = {
          version: 1,
          id,
          title: input.title ?? 'Untitled Workflow',
          createdAt: now,
          updatedAt: now,
          sessionId: sessionId ?? input.sessionId ?? null,
          entryNodeId: input.entryNodeId ?? '',
          nodes: input.nodes ?? [],
          edges: input.edges ?? [],
          viewport: input.viewport,
        }

        const structErr = validateWorkflow(doc)
        if (structErr) return { ok: false, message: structErr }

        if (toolList.length > 0) {
          const toolErr = validateToolNodes(doc.nodes, toolList)
          if (toolErr) return { ok: false, message: toolErr }
        }

        saveWorkflow(doc)
        notifyDoc(doc)
        return { ok: true, value: doc }
      }

      // mode === 'patch'
      let doc: WorkflowDocumentType | null = null
      if (workflowId) {
        doc = getWorkflow(workflowId)
      } else if (sessionId) {
        doc = getWorkflowBySession(sessionId)
      }

      if (!doc) {
        if (sessionId) {
          doc = createEmptyWorkflow({ sessionId })
          saveWorkflow(doc)
        } else {
          return { ok: false, message: 'Workflow not found; provide workflowId or sessionId' }
        }
      }

      if (ops && ops.length > 0) {
        const patchOps: PatchOpType[] = []
        for (const rawOp of ops) {
          const po = PatchOp.safeParse(rawOp)
          if (!po.success) {
            return {
              ok: false,
              message: po.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '),
            }
          }
          patchOps.push(po.data)
        }

        doc = applyOps(doc.id, patchOps)

        if (toolList.length > 0) {
          const toolErr = validateToolNodes(doc.nodes, toolList)
          if (toolErr) return { ok: false, message: toolErr }
        }
      }

      // Bind sessionId if provided and not already set
      if (sessionId != null && doc.sessionId !== sessionId) {
        doc = applyOps(doc.id, [{ op: 'setSessionId', sessionId }])
      }

      notifyDoc(doc)
      return { ok: true, value: doc }
    },
  },
]

export const WORKFLOW_TOOL_NAMES = WORKFLOW_TOOLS.map((t) => t.name)

// ── Self-check ──
if (!WORKFLOW_TOOL_NAMES.includes('workflow.get') || !WORKFLOW_TOOL_NAMES.includes('workflow.apply')) {
  throw new Error('workflow tool check: missing workflow.get / workflow.apply')
}

export function registerWorkflowTools(): void {
  for (const def of WORKFLOW_TOOLS) {
    register(def)
  }
}
