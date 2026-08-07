import { z } from 'zod'
import type { BrowserWindow } from 'electron'
import type { Observation, ToolDef } from './types'
import { register, listTools, invokeTool as invokeToolFn } from './registry'
import { isDeniedToolName } from './denyList'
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
import { coerceWorkflowApplyArgs, formatApplyError } from '../workflow/applyArgs'
import { getCurrentAgentSessionId } from '../agent/runContext'
import { broadcastWorkflowChanged } from '../workflow/notify'
import { startWorkflowRun, waitForWorkflowTerminal } from '../workflow/runService'
import type { TerminalSummary } from '../workflow/runService'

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
      if (isDeniedToolName(node.data.toolId)) {
        return `该工具不允许在工作流中使用："${node.data.toolId}"（节点 "${node.id}"）`
      }
      if (!names.has(node.data.toolId)) {
        return `Tool not registered: "${node.data.toolId}" on node "${node.id}"`
      }
    }
  }
  return null
}

function validateCodeNodes(nodes: WorkflowDocumentType['nodes']): string | null {
  for (const node of nodes) {
    if (node.type === 'code' && node.data.kind === 'code') {
      if (!node.data.code || node.data.code.trim().length === 0) {
        return `代码节点 "${node.id}" 的代码内容为空`
      }
      if (node.data.code.length >= 64 * 1024) {
        return `代码节点 "${node.id}" 的代码超过 64KB 限制`
      }
    }
  }
  return null
}

// ── Tool defs ──

// ── Stashed deps for workflow.run (set by registerWorkflowTools) ──
let _getMainWindow: (() => BrowserWindow | null) | null = null

function formatTerminal(summary: TerminalSummary): Observation {
  const { runId, workflowId, ok, status, message, nodeResults } = summary
  const value = { runId, workflowId, status, nodeResults }
  if (ok) return { ok: true, value }
  const failBits = nodeResults
    .filter((n) => n.ok === false)
    .slice(0, 5)
    .map((n) => `${n.nodeId}${n.toolId ? `(${n.toolId})` : ''}: ${n.message ?? 'fail'}`)
    .join('; ')
  const base = message ?? `workflow terminated: ${status}`
  return {
    ok: false,
    message: failBits ? `${base} | ${failBits}` : `${base} (runId=${runId})`,
  }
}

export const WORKFLOW_TOOLS: ToolDef[] = [
  {
    name: 'workflow.run',
    description:
      '运行当前 session 绑定的 workflow 图验证。如工作流含代码节点需先在界面确认。Runner 执行 tool 节点，勿用桌面 tool 直调。',
    schema: z.object({
      sessionId: z.string().optional(),
      workflowId: z.string().optional(),
      mode: z.enum(['sandbox', 'real']).optional(),
    }),
    fn: async (args): Promise<Observation> => {
      const raw = args as {
        sessionId?: string
        workflowId?: string
        mode?: 'sandbox' | 'real'
      }

      const sessionId = resolveSessionId(raw.sessionId)
      const { workflowId, mode } = raw

      if (!_getMainWindow) {
        return { ok: false, message: 'workflow.run: main window not available' }
      }

      // Resolve doc to check existence
      let doc: WorkflowDocumentType | null = null
      if (workflowId) {
        doc = getWorkflow(workflowId)
      } else if (sessionId) {
        doc = getWorkflowBySession(sessionId)
      }

      if (!doc) {
        if (sessionId && !workflowId) {
          return {
            ok: false,
            message: 'No workflow bound to this session yet; create one with workflow.apply first',
          }
        }
        return { ok: false, message: 'Workflow not found' }
      }

      const result = await startWorkflowRun(
        { workflowId: doc.id, sessionId, mode },
        { invokeTool: invokeToolFn, getMainWindow: _getMainWindow },
      )

      if (!result.ok) return result

      const { runKey, runId } = result.value
      const summary = await waitForWorkflowTerminal(runKey, runId, {
        timeoutMs: 120_000,
      })

      return formatTerminal(summary)
    },
  },
  {
    name: 'workflow.get',
    description: '读取当前 session 绑定的 workflow 图 JSON。无图返回 empty:true，用 workflow.apply 创建。优先传 sessionId。',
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

      if (!doc) {
        // sessionId resolved but no doc yet — not an error, just empty
        if (sessionId && !workflowId) {
          return {
            ok: true,
            value: {
              empty: true,
              sessionId,
              message: 'No workflow bound yet; use workflow.apply to create',
            },
          }
        }
        return { ok: false, message: 'Workflow not found' }
      }
      return { ok: true, value: doc }
    },
  },
  {
    name: 'workflow.apply',
    description: '优先 mode=patch，ops 为对象数组 [{op:"setNode",...}]，切勿传字符串 workflow/ops。也可 mode=replace 提交完整图。节点 toolId 须为已注册英文 tool id。',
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

      const coerceResult = coerceWorkflowApplyArgs({ mode, workflow, ops })
      if (!coerceResult.ok) {
        return { ok: false, message: formatApplyError({ class: coerceResult.class, mode }) }
      }

      const toolList = listTools()
      const now = Date.now()

      if (mode === 'replace') {
        // Parse input via same schema as IPC
        const parsed = WorkflowReplaceInput.safeParse(coerceResult.workflow ?? {})
        if (!parsed.success) {
          return {
            ok: false,
            message: formatApplyError({
              class: 'object',
              mode,
              zodIssues: parsed.error.issues.map((i) => ({ path: i.path.map(String), message: i.message })),
            }),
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
          runMode: input.runMode ?? 'sandbox',
        }

        const structErr = validateWorkflow(doc)
        if (structErr) return { ok: false, message: structErr }

        if (toolList.length > 0) {
          const toolErr = validateToolNodes(doc.nodes, toolList)
          if (toolErr) return { ok: false, message: toolErr }
        }

        const codeErr = validateCodeNodes(doc.nodes)
        if (codeErr) return { ok: false, message: codeErr }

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

      // Only seed start/end graph for structural graph edits (same rule as IPC).
      // Metadata-only ops (setRunMode/setTitle/setSessionId/setViewport) on a
      // missing doc must fail, not create ghost start+end nodes.
      const opsPreview = coerceResult.ops ?? (Array.isArray(ops) ? ops : [])
      const needsGraphSeed = opsPreview.some((raw) => {
        const op = raw && typeof raw === 'object' && 'op' in raw ? String((raw as { op?: unknown }).op ?? '') : ''
        return (
          op === 'setNode' ||
          op === 'removeNode' ||
          op === 'setEdge' ||
          op === 'removeEdge' ||
          op === 'setNodePosition' ||
          op === 'replace'
        )
      })

      if (!doc) {
        if (sessionId && needsGraphSeed) {
          doc = createEmptyWorkflow({ sessionId })
          saveWorkflow(doc)
        } else {
          return { ok: false, message: 'Workflow not found; provide workflowId or sessionId' }
        }
      }

      const effectiveOps = coerceResult.ops ?? ops
      if (effectiveOps && effectiveOps.length > 0) {
        const patchOps: PatchOpType[] = []
        for (const rawOp of effectiveOps) {
          const po = PatchOp.safeParse(rawOp)
          if (!po.success) {
            return {
              ok: false,
              message: formatApplyError({
                class: 'ops_invalid',
                mode,
                zodIssues: po.error.issues.map((i) => ({ path: i.path.map(String), message: i.message })),
              }),
            }
          }
          patchOps.push(po.data)
        }

        doc = applyOps(doc.id, patchOps)

        if (toolList.length > 0) {
          const toolErr = validateToolNodes(doc.nodes, toolList)
          if (toolErr) return { ok: false, message: toolErr }
        }

        const codeErr = validateCodeNodes(doc.nodes)
        if (codeErr) return { ok: false, message: codeErr }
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
const required = ['workflow.get', 'workflow.apply', 'workflow.run']
for (const name of required) {
  if (!WORKFLOW_TOOL_NAMES.includes(name)) {
    throw new Error(`workflow tool check: missing ${name}`)
  }
}

export function registerWorkflowTools(
  getMainWindow: () => BrowserWindow | null,
): void {
  _getMainWindow = getMainWindow
  for (const def of WORKFLOW_TOOLS) {
    register(def)
  }
}
