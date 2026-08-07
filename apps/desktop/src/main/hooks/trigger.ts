import { getWorkflow } from '../workflow/store'
import { validateWorkflow } from '../workflow/schema'
import { workflowRunRegistry, runWorkflow } from '../workflow/runner'
import { resolveWorkflowRunKey, workflowHasUnapprovedCode } from '../workflow/runService'
import { markHookFired } from './hooksStore'
import { getAction } from '../actions/actionsStore'
import { createExpandAction } from '../actions/expandAction'
import type { Hook } from './hooksStore'
import type { WorkflowEvent } from '../workflow/events'

/**
 * Resolve the workflow document, validate it, claim a run, execute per
 * doc.runMode, and write terminal status back to the hook record.
 *
 * Concurrency contract: mirrors the scheduler's runKey discipline.
 * Hooks have no session, so runKey = workflowId. If a run for that
 * workflowId is already in flight, the trigger skips (status 'skipped')
 * to avoid double-firing.
 *
 * Code-node consent gate (A2b): if the workflow contains a code node
 * without `codeApproval.status === 'approved'`, the trigger records
 * 'error' without starting a run — same behaviour as runService.
 */
export async function triggerWorkflowRun(
  hook: Hook,
  payload: Record<string, unknown>,
): Promise<void> {
  // ── Resolve workflow ──────────────────────────────────────────────
  const doc = getWorkflow(hook.workflowId)
  if (!doc) {
    markHookFired(hook.id, 'error')
    console.error(`[hooks] trigger: workflow ${hook.workflowId} not found`)
    return
  }

  // ── Validate ──────────────────────────────────────────────────────
  const structErr = validateWorkflow(doc)
  if (structErr) {
    markHookFired(hook.id, 'error')
    console.error(
      `[hooks] trigger: workflow ${hook.workflowId} invalid: ${structErr}`,
    )
    return
  }

  // ── Code-node consent gate (A2b) ──────────────────────────────────
  if (workflowHasUnapprovedCode(doc, getAction) && doc.codeApproval?.status !== 'approved') {
    markHookFired(hook.id, 'error')
    console.error(
      `[hooks] trigger: workflow ${hook.workflowId} has unapproved code node(s)`,
    )
    return
  }

  const runKey = resolveWorkflowRunKey({ workflowId: doc.id }, doc)

  // ── Claim-guard: skip if already running for this runKey ───────────
  // getRun returns the latest handle for runKey (prefers running over
  // terminal). If ANY handle for that key is still running, skip.
  const existing = workflowRunRegistry.getRun(runKey)
  if (existing?.status === 'running') {
    markHookFired(hook.id, 'skipped')
    return
  }

  // ── Mark fired + begin run ────────────────────────────────────────
  markHookFired(hook.id, 'fired')

  const handle = workflowRunRegistry.beginRun(runKey, doc.id, doc.sessionId)
  const mode: 'real' | 'sandbox' =
    doc.runMode === 'real' ? 'real' : 'sandbox'

  const emit = (event: WorkflowEvent): boolean => {
    return workflowRunRegistry.pushEvent(runKey, event)
  }

  try {
    if (mode === 'sandbox') {
      const { runWorkflowSandboxed } = await import(
        '../workflow/sandbox/hostRun'
      )
      await runWorkflowSandboxed({
        doc,
        runKey,
        handle,
        emit,
        initialVars: payload,
      })
    } else {
      const { invokeTool } = await import('../tools/registry')
      const { execCodeNode } = await import(
        '../workflow/codeNode/codeNodeHost'
      )
      await runWorkflow({
        doc,
        runKey,
        handle,
        emit,
        invokeTool,
        execCodeNode,
        expandAction: createExpandAction({ invokeTool, execCodeNode, getAction }),
        mode: 'real',
        initialVars: payload,
      })
    }

    // ── Terminal status ────────────────────────────────────────────
    const status = workflowRunRegistry.getStatusByRunId(handle.runId)
    if (status === 'done') {
      markHookFired(hook.id, 'ok')
    } else {
      // cancelled / error / unexpected → error
      markHookFired(hook.id, 'error')
    }
  } catch (err) {
    console.error(
      `[hooks] trigger: run failed for ${hook.id}:`,
      err,
    )
    markHookFired(hook.id, 'error')
  }
}
