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
  genWorkflowId,
} from './store'
import { listTools } from '../tools/registry'
import { workflowRunRegistry, runWorkflow } from './runner'
import type { WorkflowEvent } from './events'
import { setWorkflowNotifyWindow, broadcastWorkflowChanged } from './notify'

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
          runMode: input.runMode ?? existingDoc?.runMode ?? 'dry',
        }

        const structErr = validateWorkflow(doc)
        if (structErr) return failure(structErr)

        if (toolList.length > 0) {
          const toolErr = validateToolNodes(doc.nodes, toolList)
          if (toolErr) return failure(toolErr)
        }

        saveWorkflow(doc)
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

      if (!doc) {
        if (sessionId) {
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
    mode: z.enum(['dry', 'real']).optional(),
  })

  ipcMain.handle('workflow:run', async (_e, params: unknown): Promise<Result<unknown>> => {
    try {
      const parsed = RunParams.safeParse(params)
      if (!parsed.success) return failure(formatZodError(parsed.error))

      const { workflowId, sessionId, mode: explicitMode } = parsed.data

      // Resolve doc
      let doc: WorkflowDocumentType | null = null
      if (workflowId) {
        doc = getWorkflow(workflowId)
      } else if (sessionId) {
        doc = getWorkflowBySession(sessionId)
      }
      if (!doc) return failure('Workflow not found')

      // Resolve run mode: explicit param > doc.runMode > dry
      const mode = explicitMode ?? doc.runMode ?? 'dry'

      const structErr = validateWorkflow(doc)
      if (structErr) return failure(structErr)

      const runKey = sessionId ?? doc.id

      if (workflowRunRegistry.isRunning()) {
        return failure('Workflow already running')
      }

      const handle = workflowRunRegistry.beginRun(runKey, doc.id, sessionId ?? doc.sessionId)
      if (!handle) return failure('Workflow already running')

      const win = getMainWindow()
      const emit = (event: WorkflowEvent) => {
        if (!workflowRunRegistry.pushEvent(runKey, event)) return false
        win?.webContents.send('workflow:log', event)
        return true
      }

      // Fire-and-forget
      runWorkflow({ doc, runKey, handle, emit, mode }).catch(() => {
        // errors already emitted via events
      })

      return success({ runId: handle.runId, workflowId: doc.id })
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

      const { workflowId, sessionId } = parsed.data
      const runKey = sessionId ?? workflowId
      if (!runKey) return failure('workflowId or sessionId required')

      const aborted = workflowRunRegistry.abortRun(runKey)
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
  })

  ipcMain.handle('workflow:subscribe', async (_e, params: unknown): Promise<Result<unknown>> => {
    try {
      const parsed = SubscribeParams.safeParse(params)
      if (!parsed.success) return failure(formatZodError(parsed.error))

      const { workflowId, sessionId } = parsed.data
      const runKey = sessionId ?? workflowId
      if (!runKey) return failure('workflowId or sessionId required')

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
}
