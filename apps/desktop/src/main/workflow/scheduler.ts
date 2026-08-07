import {
  listAutomations,
  saveAutomation,
  resolveAutomationSnapshotFile,
  type Automation,
} from './automationsStore'
import { workflowRunRegistry, runWorkflow } from './runner'
import { invokeTool } from '../tools/registry'
import { getWorkflow as _getWorkflow } from './store'
import { validateWorkflow as _validateWorkflow, WorkflowDocument } from './schema'
import { resolveWorkflowRunKey, workflowHasUnapprovedCode } from './runService'
import { getAction } from '../actions/actionsStore'
import { createExpandAction } from '../actions/expandAction'
import type { WorkflowEvent } from './events'
import { readFileSync, existsSync } from 'fs'
import { isAutomationDue } from './scheduleDue'

let timer: ReturnType<typeof setInterval> | null = null

// ── Public ──

export function startScheduler(): void {
  if (timer) return
  tick() // run immediately on start
  timer = setInterval(tick, 15_000)
}

export function stopScheduler(): void {
  if (timer) {
    clearInterval(timer)
    timer = null
  }
}

// ── Internal ──

function tick(): void {
  const automations = listAutomations()
  const now = Date.now()

  const fires: Promise<void>[] = []
  for (const auto of automations) {
    if (!auto.enabled) continue
    if (!auto.workflowId) continue
    if (auto.maxRuns != null && auto.runCount >= auto.maxRuns) continue
    if (!isAutomationDue(auto.schedule, now, auto.lastRunAt)) continue

    fires.push(fireAutomation(auto))
  }

  if (fires.length > 0) {
    Promise.allSettled(fires).catch(() => {})
  }
}

async function fireAutomation(auto: Automation): Promise<void> {
  // Resolve workflow — snapshot first (canonical path only; ignore free-form path string), then legacy store
  try {
    let doc = null
    const snapFp = resolveAutomationSnapshotFile(auto.id)
    if (snapFp && existsSync(snapFp)) {
      try {
        const raw = readFileSync(snapFp, 'utf-8')
        doc = WorkflowDocument.parse(JSON.parse(raw))
      } catch {
        // snapshot broken, fall through to legacy
      }
    }
    if (!doc) {
      doc = _getWorkflow(auto.workflowId)
    }
    if (!doc) {
      auto.lastStatus = 'fail'
      auto.lastRunAt = Date.now()
      saveAutomation(auto)
      return
    }

    const structErr = _validateWorkflow(doc)
    if (structErr) {
      auto.lastStatus = 'fail'
      auto.lastRunAt = Date.now()
      saveAutomation(auto)
      return
    }

    // Code-node consent gate: refuse scheduled run without doc-level approval.
    if (workflowHasUnapprovedCode(doc, getAction) && doc.codeApproval?.status !== 'approved') {
      auto.lastStatus = 'fail'
      auto.lastRunAt = Date.now()
      saveAutomation(auto)
      return
    }

    const runKey = resolveWorkflowRunKey({ sessionId: doc.sessionId, workflowId: doc.id }, doc)

    const mode = doc.runMode === 'real' ? 'real' : 'sandbox'

    // Claim stamp BEFORE begin/await so interval isDue cannot re-fire every 15s
    // while a long run is still in flight (no global isRunning gate anymore).
    auto.lastRunAt = Date.now()
    // once: disable immediately on claim so only one fire ever
    if (auto.schedule.kind === 'once') {
      auto.enabled = false
    }
    saveAutomation(auto)

    const handle = workflowRunRegistry.beginRun(runKey, doc.id, doc.sessionId)

    const emit = (event: WorkflowEvent) => {
      return workflowRunRegistry.pushEvent(runKey, event)
    }

    if (mode === 'sandbox') {
      const { runWorkflowSandboxed } = await import('./sandbox/hostRun')
      await runWorkflowSandboxed({ doc, runKey, handle, emit })
    } else {
      const { execCodeNode } = await import('./codeNode/codeNodeHost')
      await runWorkflow({
        doc,
        runKey,
        handle,
        emit,
        invokeTool,
        execCodeNode,
        expandAction: createExpandAction({ invokeTool, execCodeNode, getAction }),
        mode: 'real',
      })
    }

    // Status of THIS fire only (not latest for runKey under multi-run).
    const status = workflowRunRegistry.getStatusByRunId(handle.runId)
    if (status === 'done') {
      auto.runCount++
      auto.lastStatus = 'ok'
    } else if (status === 'cancelled') {
      auto.lastStatus = 'cancelled'
    } else if (status === 'error') {
      auto.lastStatus = 'fail'
    } else {
      // unexpected non-terminal — mark fail so UI not stuck on prior ok
      auto.lastStatus = 'fail'
    }
  } catch {
    auto.lastStatus = 'fail'
    // lastRunAt may already be claimed; still stamp if never set
    if (auto.lastRunAt == null) auto.lastRunAt = Date.now()
  }

  saveAutomation(auto)
}
