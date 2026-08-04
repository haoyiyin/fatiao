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
import type { WorkflowEvent } from './events'
import { readFileSync, existsSync } from 'fs'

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

const MIN_INTERVAL_MS = 30_000

function tick(): void {
  const automations = listAutomations()
  const now = Date.now()

  // Already running? skip
  if (workflowRunRegistry.isRunning()) return

  for (const auto of automations) {
    if (!auto.enabled) continue
    if (!auto.workflowId) continue
    if (auto.maxRuns != null && auto.runCount >= auto.maxRuns) continue
    if (!isDue(auto, now)) continue

    // Fire
    void fireAutomation(auto).catch(() => {})
    return // only 1 per tick
  }
}

function isDue(auto: Automation, now: number): boolean {
  const sched = auto.schedule

  if (sched.kind === 'interval') {
    const ms = Math.max(sched.intervalMs, MIN_INTERVAL_MS)
    if (auto.lastRunAt == null) return false
    return now - auto.lastRunAt >= ms
  }

  if (sched.kind === 'daily') {
    const [h, m] = sched.dailyAt.split(':').map(Number)
    if (isNaN(h) || isNaN(m)) return false
    const nowDate = new Date(now)
    const targetMin = h * 60 + m
    const nowMin = nowDate.getHours() * 60 + nowDate.getMinutes()

    // Not yet past the target minute
    if (nowMin < targetMin) return false

    // Already ran today (any terminal attempt blocks further daily fires)
    if (auto.lastRunAt != null) {
      const lastDate = new Date(auto.lastRunAt)
      if (
        lastDate.getFullYear() === nowDate.getFullYear() &&
        lastDate.getMonth() === nowDate.getMonth() &&
        lastDate.getDate() === nowDate.getDate()
      ) {
        return false
      }
    }
    return true
  }

  return false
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

    // MUST match registry key contract (sessionId ?? workflowId), otherwise
    // finishRun/pushEvent/getStatus key-mismatch → run status stays 'running'
    // forever → global single-run lock wedged → no automation (or manual run)
    // fires again until app restart. Regression: `auto:${auto.id}`.
    const runKey = doc.sessionId ?? doc.id

    if (workflowRunRegistry.isRunning()) {
      // Should not happen due to guard in tick, but defense
      auto.lastStatus = 'fail'
      auto.lastRunAt = Date.now()
      saveAutomation(auto)
      return
    }

    const mode = doc.runMode === 'real' ? 'real' : 'sandbox'

    const handle = workflowRunRegistry.beginRun(runKey, doc.id, doc.sessionId)
    if (!handle) {
      auto.lastStatus = 'fail'
      auto.lastRunAt = Date.now()
      saveAutomation(auto)
      return
    }

    const emit = (event: WorkflowEvent) => {
      return workflowRunRegistry.pushEvent(runKey, event)
    }

    if (mode === 'sandbox') {
      const { runWorkflowSandboxed } = await import('./sandbox/hostRun')
      await runWorkflowSandboxed({ doc, runKey, handle, emit })
    } else {
      await runWorkflow({ doc, runKey, handle, emit, invokeTool, mode })
    }

    auto.lastRunAt = Date.now()
    const status = workflowRunRegistry.getStatus(runKey)
    if (status === 'done') {
      auto.runCount++
      auto.lastStatus = 'ok'
    } else if (status === 'cancelled') {
      auto.lastStatus = 'cancelled'
    } else if (status === 'error') {
      auto.lastStatus = 'fail'
    }
  } catch {
    auto.lastStatus = 'fail'
    auto.lastRunAt = Date.now()
  }

  saveAutomation(auto)
}
