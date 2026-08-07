import { BrowserWindow } from 'electron'
import {
  getWorkflow,
  getWorkflowBySession,
} from './store'
import { validateWorkflow } from './schema'
import type { WorkflowDocument } from './schema'
import { invokeTool as _invokeTool } from '../tools/registry'
import { workflowRunRegistry, runWorkflow } from './runner'
import type { WorkflowEvent } from './events'
import { getAction } from '../actions/actionsStore'
import { createExpandAction } from '../actions/expandAction'

// ── Run key helper ──

/**
 * Single source of truth for workflow run identity.
 * `args.sessionId ?? doc.sessionId ?? doc.id` — ensures start, finish,
 * and registry lookups always agree on the same key.
 */
export function resolveWorkflowRunKey(
  args: { sessionId?: string | null; workflowId?: string },
  doc: { id: string; sessionId?: string | null },
): string {
  return args.sessionId ?? doc.sessionId ?? doc.id
}

// ── Types ──

export interface StartWorkflowRunArgs {
  workflowId?: string
  sessionId?: string
  /** 'dry' is preprocessed to 'sandbox' by callers (Zod preprocess in IPC). */
  mode?: 'sandbox' | 'real'
}

export interface StartWorkflowRunOk {
  runId: string
  workflowId: string
  runKey: string
}

export type StartWorkflowRunResult =
  | { ok: true; value: StartWorkflowRunOk }
  | { ok: false; message: string }

// ── Deps ──

export interface StartWorkflowRunDeps {
  invokeTool: typeof _invokeTool
  getMainWindow: () => BrowserWindow | null
}

// ── Code-consent gate (shared by runService / hooks trigger / scheduler) ──

/**
 * True when a doc contains code nodes OR action nodes whose steps embed code.
 * Action-embedded code steps must pass the same doc-level codeApproval gate.
 */
export function workflowHasUnapprovedCode(
  doc: WorkflowDocument,
  getActionFn: (id: string) => { steps: { toolId: string }[] } | undefined,
): boolean {
  if (doc.nodes.some((n) => n.type === 'code')) return true
  return doc.nodes
    .filter((n) => n.type === 'action')
    .some((n) => {
      const actionId = (n.data as { actionId?: string }).actionId
      if (!actionId) return false
      const action = getActionFn(actionId)
      return !!action?.steps.some((s) => s.toolId === 'code')
    })
}

// ── startWorkflowRun ──

export async function startWorkflowRun(
  args: StartWorkflowRunArgs,
  deps: StartWorkflowRunDeps,
): Promise<StartWorkflowRunResult> {
  const { workflowId, sessionId, mode: explicitMode } = args

  // Resolve doc
  let doc: WorkflowDocument | null = null
  if (workflowId) {
    doc = getWorkflow(workflowId)
  } else if (sessionId) {
    doc = getWorkflowBySession(sessionId)
  }
  if (!doc) return { ok: false, message: 'Workflow not found' }

  // Resolve mode: explicit > doc.runMode > sandbox
  const mode = explicitMode ?? (doc.runMode as 'sandbox' | 'real' | undefined) ?? 'sandbox'

  const structErr = validateWorkflow(doc)
  if (structErr) return { ok: false, message: structErr }

  // Code-node consent gate: refuse first run without doc-level approval.
  if (workflowHasUnapprovedCode(doc, getAction) && doc.codeApproval?.status !== 'approved') {
    return {
      ok: false,
      message: '工作流包含代码节点，需先在「工作流」界面确认后运行。',
    }
  }

  const runKey = resolveWorkflowRunKey({ sessionId, workflowId }, doc)

  const handle = workflowRunRegistry.beginRun(runKey, doc.id, sessionId ?? doc.sessionId)
  // beginRun always creates a handle now — no global single-run gate

  const win = deps.getMainWindow()
  const emit = (event: WorkflowEvent) => {
    if (!workflowRunRegistry.pushEvent(runKey, event)) return false
    win?.webContents.send('workflow:log', event)
    return true
  }

  // Fire and forget — do not await terminal (Phase 1 adds waitForWorkflowTerminal)
  if (mode === 'sandbox') {
    const { runWorkflowSandboxed } = await import('./sandbox/hostRun')
    runWorkflowSandboxed({ doc, runKey, handle, emit }).catch(() => {
      // errors already emitted via events
    })
  } else {
    const { execCodeNode } = await import('./codeNode/codeNodeHost')
    runWorkflow({
      doc,
      runKey,
      handle,
      emit,
      invokeTool: deps.invokeTool,
      execCodeNode,
      expandAction: createExpandAction({ invokeTool: deps.invokeTool, execCodeNode, getAction }),
      mode: 'real',
    }).catch(() => {
      // errors already emitted via events
    })
  }

  return { ok: true, value: { runId: handle.runId, workflowId: doc.id, runKey } }
}

// ── Terminal wait (Phase 1) ──

export interface TerminalSummary {
  runId: string
  workflowId: string
  ok: boolean
  status: 'done' | 'error' | 'cancelled' | 'timeout'
  message?: string
  nodeResults: Array<{ nodeId: string; ok?: boolean; message?: string; toolId?: string }>
}

const POLL_MS = 100
const ABORT_DRAIN_MS = 300
const MAX_NODE_RESULTS = 50

function buildTerminalSummary(
  _runKey: string,
  runId: string,
  status: 'done' | 'error' | 'cancelled' | 'timeout',
): TerminalSummary {
  // Multi same-key: getEvents(runKey) is latest-only — always read by runId.
  const events = workflowRunRegistry.getEventsByRunId(runId)
  const workflowId =
    events[0]?.workflowId ??
    workflowRunRegistry.getHandleByRunId(runId)?.workflowId ??
    ''

  const nodeResults: TerminalSummary['nodeResults'] = []
  const seen = new Set<string>()
  for (const e of events) {
    if (e.kind === 'node_end' && e.nodeId && !seen.has(e.nodeId)) {
      seen.add(e.nodeId)
      const nr: TerminalSummary['nodeResults'][number] = { nodeId: e.nodeId }
      if (e.ok !== undefined) nr.ok = e.ok
      if (e.message) nr.message = e.message
      if (e.toolId) nr.toolId = e.toolId
      nodeResults.push(nr)
      if (nodeResults.length >= MAX_NODE_RESULTS) break
    }
  }

  const errorEvent = events.find((e) => e.kind === 'workflow_error')

  return {
    runId,
    workflowId,
    ok: status === 'done',
    status,
    message: errorEvent?.message,
    nodeResults,
  }
}

export async function waitForWorkflowTerminal(
  runKey: string,
  runId: string,
  opts: { timeoutMs?: number } = {},
): Promise<TerminalSummary> {
  const timeoutMs = opts.timeoutMs ?? 120_000
  const deadline = Date.now() + timeoutMs

  while (true) {
    const status = workflowRunRegistry.getStatusByRunId(runId)
    if (status !== 'running' && status !== 'idle') {
      return buildTerminalSummary(runKey, runId, status as 'done' | 'error' | 'cancelled')
    }

    if (Date.now() >= deadline) {
      workflowRunRegistry.abortRunByRunId(runId)
      // Let abort propagate — runner checks signal.aborted on next tick
      await new Promise((r) => setTimeout(r, ABORT_DRAIN_MS))
      const finalStatus = workflowRunRegistry.getStatusByRunId(runId)
      return buildTerminalSummary(
        runKey,
        runId,
        finalStatus === 'cancelled' ? 'cancelled' : 'timeout',
      )
    }

    await new Promise((r) => setTimeout(r, POLL_MS))
  }
}
