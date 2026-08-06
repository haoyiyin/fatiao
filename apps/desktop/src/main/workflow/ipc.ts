import { ipcMain, BrowserWindow } from 'electron'
import { z } from 'zod'
import {
  WorkflowDocument,
  WorkflowReplaceInput,
  WorkflowApplyParams,
  PatchOp,
  validateWorkflow,
  type WorkflowDocument as WorkflowDocumentType,
  type PatchOp as PatchOpType,
} from './schema'
import {
  listWorkflowSummaries,
  getWorkflow,
  getWorkflowBySession,
  saveWorkflow,
  createEmptyWorkflow,
  applyOps,
  deleteWorkflow,
  genWorkflowId,
} from './store'
import { listTools, invokeTool as invokeToolFn } from '../tools/registry'
import { workflowRunRegistry } from './runner'
import { startWorkflowRun } from './runService'
import { setWorkflowNotifyWindow, broadcastWorkflowChanged } from './notify'
import { refreshSnapshotsForWorkflow, removeAutomationsForWorkflow } from './automationsStore'
import { exportWorkflowTemplate, importWorkflowTemplate } from './templateExport'

// ── Result types ──
type Ok<T> = { ok: true; value: T }
type Err = { ok: false; message: string }
type Result<T> = Ok<T> | Err

function success<T>(value: T): Ok<T> {
  return { ok: true, value }
}
function failure(message: string): Err {
  return { ok: false, message }
}

function formatZodError(err: z.ZodError): string {
  return (err.issues as { path: PropertyKey[]; message: string }[])
    .map((e) => `${e.path.join('.')}: ${e.message}`)
    .join('; ')
}

// ── Tool validation ──

function validateToolNodes(nodes: WorkflowDocumentType['nodes'], registryTools: { name: string }[]): string | null {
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

// ── IPC registration ──

export function registerWorkflowIpc(getMainWindow: () => BrowserWindow | null): void {
  setWorkflowNotifyWindow(getMainWindow)

  // ── workflow:list ──
  ipcMain.handle('workflow:list', async (): Promise<Result<unknown>> => {
    try {
      return success(listWorkflowSummaries())
    } catch (err) {
      return failure(err instanceof Error ? err.message : String(err))
    }
  })

  // ── workflow:get ──
  const GetParams = z.object({
    workflowId: z.string().optional(),
    sessionId: z.string().optional(),
  })

  ipcMain.handle('workflow:get', async (_e, params: unknown): Promise<Result<unknown>> => {
    try {
      const parsed = GetParams.safeParse(params)
      if (!parsed.success) return failure(formatZodError(parsed.error))

      const { workflowId, sessionId } = parsed.data

      let doc: WorkflowDocumentType | null = null
      if (workflowId) {
        doc = getWorkflow(workflowId)
      } else if (sessionId) {
        doc = getWorkflowBySession(sessionId)
      } else {
        return failure('workflowId or sessionId required')
      }

      if (!doc) return failure('Workflow not found')
      return success(doc)
    } catch (err) {
      return failure(err instanceof Error ? err.message : String(err))
    }
  })

  // ── workflow:apply ──
  ipcMain.handle('workflow:apply', async (_e, params: unknown): Promise<Result<unknown>> => {
    try {
      const parsed = WorkflowApplyParams.safeParse(params)
      if (!parsed.success) return failure(formatZodError(parsed.error))

      const { sessionId, workflowId, mode, workflow, ops } = parsed.data
      const toolList = listTools() // always available, may be empty
      const now = Date.now()

      if (mode === 'replace') {
        // Parse and fill defaults
        const input = WorkflowReplaceInput.parse(workflow ?? {})
        const id = input.id ?? workflowId ?? genWorkflowId()
        const existingDoc = id ? getWorkflow(id) : null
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
          runMode: input.runMode ?? existingDoc?.runMode ?? 'sandbox',
        }

        const structErr = validateWorkflow(doc)
        if (structErr) return failure(structErr)

        if (toolList.length > 0) {
          const toolErr = validateToolNodes(doc.nodes, toolList)
          if (toolErr) return failure(toolErr)
        }

        saveWorkflow(doc)
        // Keep automation snapshots in sync so schedulers run the current graph.
        refreshSnapshotsForWorkflow(doc.id)
        broadcastWorkflowChanged({ workflowId: doc.id, sessionId: doc.sessionId })
        return success(doc)
      }

      // mode === 'patch'
      // Resolve doc
      let doc: WorkflowDocumentType | null = null
      if (workflowId) {
        doc = getWorkflow(workflowId)
      } else if (sessionId) {
        doc = getWorkflowBySession(sessionId)
      }

      // Only seed start/end graph for structural graph edits.
      // Metadata-only ops (setRunMode/setTitle/...) must not create ghost nodes.
      const opsPreview = Array.isArray(ops) ? ops : []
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
          return failure('Workflow not found; provide workflowId or sessionId')
        }
      }

      if (ops && ops.length > 0) {
        // Each op in ops is unknown — parse into PatchOp array
        const patchOps: PatchOpType[] = []
        for (const rawOp of ops) {
          const po = PatchOp.safeParse(rawOp)
          if (!po.success) {
            return failure(formatZodError(po.error))
          }
          patchOps.push(po.data)
        }

        doc = applyOps(doc.id, patchOps)

        if (toolList.length > 0) {
          const toolErr = validateToolNodes(doc.nodes, toolList)
          if (toolErr) return failure(toolErr)
        }
      }

      // Bind sessionId if provided and not already set
      if (sessionId != null && doc.sessionId !== sessionId) {
        doc = applyOps(doc.id, [{ op: 'setSessionId', sessionId }])
      }

      // Keep automation snapshots in sync after graph edits.
      refreshSnapshotsForWorkflow(doc.id)
      broadcastWorkflowChanged({ workflowId: doc.id, sessionId: doc.sessionId })
      return success(doc)
    } catch (err) {
      return failure(err instanceof Error ? err.message : String(err))
    }
  })

  // ── workflow:run ──
  const RunParams = z.object({
    workflowId: z.string().optional(),
    sessionId: z.string().optional(),
    mode: z.preprocess((v) => v === 'dry' ? 'sandbox' : v, z.enum(['sandbox', 'real'])).optional(),
  })

  ipcMain.handle('workflow:run', async (_e, params: unknown): Promise<Result<unknown>> => {
    try {
      const parsed = RunParams.safeParse(params)
      if (!parsed.success) return failure(formatZodError(parsed.error))

      const result = await startWorkflowRun(parsed.data, {
        invokeTool: invokeToolFn,
        getMainWindow,
      })

      if (!result.ok) return result
      return success(result.value)
    } catch (err) {
      return failure(err instanceof Error ? err.message : String(err))
    }
  })

  // ── workflow:cancel ──
  const CancelParams = z.object({
    workflowId: z.string().optional(),
    sessionId: z.string().optional(),
    runId: z.string().optional(),
  })

  ipcMain.handle('workflow:cancel', async (_e, params: unknown): Promise<Result<unknown>> => {
    try {
      const parsed = CancelParams.safeParse(params)
      if (!parsed.success) return failure(formatZodError(parsed.error))

      const { workflowId, sessionId, runId } = parsed.data

      let aborted: boolean
      if (runId) {
        aborted = workflowRunRegistry.abortRunByRunId(runId)
      } else {
        const runKey = sessionId ?? workflowId
        if (!runKey) return failure('workflowId, sessionId, or runId required')
        aborted = workflowRunRegistry.abortRun(runKey)
      }

      return aborted
        ? success({ cancelled: true })
        : success({ alreadyIdle: true })
    } catch (err) {
      return failure(err instanceof Error ? err.message : String(err))
    }
  })

  // ── workflow:subscribe ──
  const SubscribeParams = z.object({
    workflowId: z.string().optional(),
    sessionId: z.string().optional(),
    runId: z.string().optional(),
  })

  ipcMain.handle('workflow:subscribe', async (_e, params: unknown): Promise<Result<unknown>> => {
    try {
      const parsed = SubscribeParams.safeParse(params)
      if (!parsed.success) return failure(formatZodError(parsed.error))

      const { workflowId, sessionId, runId } = parsed.data

      if (runId) {
        const handle = workflowRunRegistry.getHandleByRunId(runId)
        return success({
          status: workflowRunRegistry.getStatusByRunId(runId),
          runId: handle?.runId,
          events: workflowRunRegistry.getEventsByRunId(runId),
        })
      }

      const runKey = sessionId ?? workflowId
      if (!runKey) return failure('workflowId, sessionId, or runId required')

      const run = workflowRunRegistry.getRun(runKey)
      return success({
        status: workflowRunRegistry.getStatus(runKey),
        runId: run?.runId,
        events: workflowRunRegistry.getEvents(runKey),
      })
    } catch (err) {
      return failure(err instanceof Error ? err.message : String(err))
    }
  })

  // ── workflow:delete ──
  const DeleteParams = z.object({
    id: z.string(),
  })

  ipcMain.handle('workflow:delete', async (_e, params: unknown): Promise<Result<unknown>> => {
    try {
      const parsed = DeleteParams.safeParse(params)
      if (!parsed.success) return failure(formatZodError(parsed.error))

      const { id } = parsed.data
      const automationsRemoved = removeAutomationsForWorkflow(id)
      const removed = deleteWorkflow(id)

      return success({ removed, automationsRemoved })
    } catch (err) {
      return failure(err instanceof Error ? err.message : String(err))
    }
  })

  // ── workflow:exportTemplate ──
  const ExportTemplateParams = z.object({
    workflowId: z.string().min(1),
  })

  ipcMain.handle('workflow:exportTemplate', async (_e, params: unknown): Promise<Result<unknown>> => {
    try {
      const parsed = ExportTemplateParams.safeParse(params)
      if (!parsed.success) return failure(formatZodError(parsed.error))

      const r = await exportWorkflowTemplate(getMainWindow, parsed.data.workflowId)
      return r.ok ? success(r) : failure(r.message)
    } catch (err) {
      return failure(err instanceof Error ? err.message : String(err))
    }
  })

  // ── workflow:importTemplate ──
  ipcMain.handle('workflow:importTemplate', async (): Promise<Result<unknown>> => {
    try {
      const r = await importWorkflowTemplate(getMainWindow)
      return r.ok ? success(r.value) : failure(r.message)
    } catch (err) {
      return failure(err instanceof Error ? err.message : String(err))
    }
  })
}
