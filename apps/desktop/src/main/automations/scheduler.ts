import {
  listAutomations,
  getAutomation,
  patchAutomation,
  capRuns,
  type Automation,
  type AutomationRun,
} from './automationsStore'
import { isAutomationDue } from './scheduleDue'
import type { PermissionConfig } from '@fatiao/shared'
import { ensureSessionDir } from '../session/store'
import { runAgentGoal, type RunAgentGoalOpts } from '../agent/runAgentGoal'
import { runGatedGoal } from '../agent/autonomousGate'
import { isSafeSlug } from '../skillsStore'
import { getPluginToolDef, invokePluginTool } from '../pluginRuntime'
import { getAutomationsDataRoot } from './automationsStore'
import {
  listPluginJobs,
  getPluginJob,
  recordPluginRun,
  patchPluginJob,
  healStalePluginRuns,
  type PluginJobStatus,
} from './schema'

let timer: ReturnType<typeof setInterval> | null = null
/** Skip re-fire while a run for this autoId is in flight. */
const inFlight = new Set<string>()
/** Skip re-fire while a plugin job is in flight. */
const inFlightPlugin = new Set<string>()

// ── Unattended permission (P1.4) ──

/** Unattended automation always runs approval-free — no human to approve a modal. */
const AUTOMATION_DEFAULT_PERMISSION: PermissionConfig = { approval: 'never' as const }

/**
 * Runtime permission for an unattended automation run.
 * Unattended = no approval park, so every run is { approval: 'never' }.
 * Inlined here (not imported from agentIpc) so this module stays electron-free
 * and the plain-node selfcheck can import it.
 */
export function resolveAutomationPermission(_auto: Automation): PermissionConfig {
  return AUTOMATION_DEFAULT_PERMISSION
}

function healStaleRunning(): void {
  // Crash/restart leaves claim rows status=running forever — flip to fail.
  for (const auto of listAutomations()) {
    const runs = auto.runs
    if (!runs?.some((r) => r.status === 'running')) continue
    const next = runs.map((r) =>
      r.status === 'running' ? { ...r, status: 'fail' as const } : r,
    )
    const patch: Partial<Automation> = { runs: next }
    if (auto.sessionId) {
      const lastForSession = [...next].reverse().find((r) => r.sessionId === auto.sessionId)
      if (lastForSession?.status === 'fail') patch.lastStatus = 'fail'
    }
    patchAutomation(auto.id, patch)
  }
}

export function startScheduler(): void {
  if (timer) return
  try {
    healStaleRunning()
  } catch {
    // ignore heal errors
  }
  try {
    healStalePluginRuns()
  } catch {
    // ignore heal errors
  }
  tick()
  timer = setInterval(tick, 15_000)
}

export function isSchedulerRunning(): boolean {
  return timer !== null
}

export function stopScheduler(): void {
  if (timer) {
    clearInterval(timer)
    timer = null
  }
}

function tick(): void {
  const automations = listAutomations()
  const now = Date.now()

  const fires: Promise<void>[] = []
  for (const auto of automations) {
    if (!auto.enabled) continue
    if (inFlight.has(auto.id)) continue
    if (!hasRunnableTarget(auto)) continue
    if (auto.maxRuns != null && auto.runCount >= auto.maxRuns) continue
    if (!isAutomationDue(auto.schedule, now, auto.lastRunAt)) continue
    fires.push(fireAutomation(auto.id))
  }

  // ── Plugin jobs (C3 schedule capability) ──
  for (const job of listPluginJobs()) {
    if (!job.enabled) continue
    if (inFlightPlugin.has(job.id)) continue
    if (!isAutomationDue(job.schedule, now, job.lastRunAt)) continue
    fires.push(firePluginJob(job.id))
  }

  if (fires.length > 0) {
    Promise.allSettled(fires).catch(() => {})
  }
}

function hasRunnableTarget(auto: Automation): boolean {
  if ((auto.goal ?? '').trim()) return true
  const skill = (auto.skillSlug ?? '').trim()
  return skill.length > 0 && isSafeSlug(skill)
}

function buildGoal(auto: Automation): string {
  const goal = (auto.goal ?? '').trim()
  const skillRaw = (auto.skillSlug ?? '').trim()
  const skill = skillRaw && isSafeSlug(skillRaw) ? skillRaw : ''
  if (skill && goal) {
    return `使用技能「${skill}」执行以下任务：\n${goal}`
  }
  if (skill) {
    return `按照技能「${skill}」执行其描述的任务。`
  }
  return goal
}

async function fireAutomation(autoId: string): Promise<void> {
  if (inFlight.has(autoId)) return
  inFlight.add(autoId)
  try {
    const auto = getAutomation(autoId)
    if (!auto || !auto.enabled) return

    const goalStr = buildGoal(auto)
    if (!goalStr) {
      patchAutomation(autoId, { lastStatus: 'fail', lastRunAt: Date.now() })
      return
    }

    // Claim stamp BEFORE await so interval isDue cannot re-fire every 15s
    // Each fire = new session (history opens one session per run)
    const at = Date.now()
    // Keep under assertSafeSessionId 128-char limit (autoId itself may be long)
    const ts = at.toString(36)
    const prefix = 'auto_sess_'
    const maxIdLen = Math.max(8, 128 - prefix.length - 1 - ts.length)
    const shortAutoId = auto.id.length > maxIdLen ? auto.id.slice(0, maxIdLen) : auto.id
    const sessionId = `${prefix}${shortAutoId}_${ts}`
    const runEntry: AutomationRun = { sessionId, at, status: 'running' }
    const prevRuns = Array.isArray(auto.runs) ? auto.runs : []
    const claim: Partial<Automation> = {
      lastRunAt: at,
      sessionId,
      runs: capRuns([...prevRuns, runEntry]),
    }
    if (auto.schedule.kind === 'once') {
      claim.enabled = false
    }
    patchAutomation(autoId, claim)
    const sessDir = ensureSessionDir(sessionId)

    // Unattended: always approval-free so gated tools never park on a modal.
    // ponytail: runAgentGoal opts type is still narrow ('default'|'full'); the
    // wired runner normalizes any object, so cast is an inline widen.
    const permissionMode = resolveAutomationPermission(auto) as unknown as RunAgentGoalOpts['permissionMode']
    let status: AutomationRun['status']
    let gateOutput: string | undefined

    if (auto.gate) {
      const gated = await runGatedGoal({
        sessionId,
        goal: goalStr,
        gate: auto.gate,
        sessionCwd: sessDir.absolutePath,
        runOnce: (sid, g) =>
          runAgentGoal({ sessionId: sid, goal: g, permissionMode }),
      })
      status = gated.status === 'ok' ? 'ok' : 'fail'
      if (gated.status === 'gate_failed' && gated.gateOutput) {
        gateOutput = gated.gateOutput
      }
    } else {
      const result = await runAgentGoal({
        sessionId,
        goal: goalStr,
        permissionMode,
      })
      status = result.ok
        ? 'ok'
        : result.fatiaoCode === 'E_CANCELLED' || /cancel/i.test(result.message ?? '')
          ? 'cancelled'
          : 'fail'
    }

    // Reload-before-save so concurrent UI upsert is not clobbered
    const latest = getAutomation(autoId)
    if (!latest) return

    const runs = capRuns(
      (latest.runs ?? []).map((r) => {
        if (r.sessionId !== sessionId) return r
        const next: AutomationRun = { ...r, status }
        if (gateOutput !== undefined) next.gateOutput = gateOutput
        return next
      }),
    )
    if (status === 'ok') {
      patchAutomation(autoId, {
        runCount: latest.runCount + 1,
        lastStatus: 'ok',
        runs,
      })
    } else {
      patchAutomation(autoId, { lastStatus: status, runs })
    }
  } catch {
    const latest = getAutomation(autoId)
    if (latest) {
      // Only fail the most recent running claim for this auto (avoid mass-fail)
      const runsList = latest.runs ?? []
      let targetSid = latest.sessionId
      if (!targetSid) {
        const run = [...runsList].reverse().find((r) => r.status === 'running')
        targetSid = run?.sessionId
      }
      const runs = capRuns(
        runsList.map((r) =>
          targetSid && r.sessionId === targetSid && r.status === 'running'
            ? { ...r, status: 'fail' as const }
            : r,
        ),
      )
      patchAutomation(autoId, {
        lastStatus: 'fail',
        lastRunAt: latest.lastRunAt ?? Date.now(),
        runs,
      })
    }
  } finally {
    inFlight.delete(autoId)
  }
}

// ── Plugin job fire (C3 schedule capability) ──

/**
 * Fire one plugin job: validate the tool still exists in the pack, invoke it
 * under a synthetic session. Plugin tools are direct host invocations (full
 * trust — no agent sandbox/permission gate), so this is the "permissionMode
 * full" execution path. A missing/expired tool is warned and skipped (never
 * crashes the tick). ponytail: artifact/retrieval tools need a session cwd, so
 * we always create a synthetic session like agent automations do.
 */
export async function firePluginJob(jobId: string): Promise<void> {
  if (inFlightPlugin.has(jobId)) return
  inFlightPlugin.add(jobId)
  const dataRoot = getAutomationsDataRoot()
  try {
    const job = getPluginJob(jobId)
    if (!job || !job.enabled) return

    const fullName = `plugin.${job.pluginSlug}.${job.toolName}`
    // Validate tool still exists in the pack — else warn + skip (no crash).
    const def = getPluginToolDef(dataRoot, fullName)
    if (!def) {
      console.warn(`[scheduler] plugin job ${job.id}: tool not found (${fullName}); skipping`)
      const at = Date.now()
      recordPluginRun(jobId, { at, status: 'skipped', tool: fullName, message: 'tool not found' })
      patchPluginJob(jobId, { lastRunAt: at })
      return
    }

    // Claim stamp BEFORE await so interval isDue cannot re-fire every 15s.
    const at = Date.now()
    const ts = at.toString(36)
    const prefix = 'plugin_sess_'
    const maxIdLen = Math.max(4, 128 - prefix.length - 1 - ts.length)
    const shortJobId = job.id.length > maxIdLen ? job.id.slice(0, maxIdLen) : job.id
    const sessionId = `${prefix}${shortJobId}_${ts}`
    ensureSessionDir(sessionId)
    recordPluginRun(jobId, { at, status: 'running', tool: fullName })
    patchPluginJob(jobId, { lastRunAt: at })
    if (job.schedule.kind === 'once') {
      patchPluginJob(jobId, { enabled: false })
    }

    const result = await invokePluginTool(dataRoot, fullName, job.args ?? {}, { id: sessionId, runId: '' })
    const status: PluginJobStatus = result.ok ? 'ok' : 'fail'
    recordPluginRun(jobId, {
      at,
      status,
      tool: fullName,
      message: result.ok ? undefined : result.message,
    })
  } catch {
    const latest = getPluginJob(jobId)
    if (latest && latest.lastRunAt != null) {
      recordPluginRun(jobId, { at: latest.lastRunAt, status: 'fail', message: 'unexpected error' })
    } else {
      recordPluginRun(jobId, { at: Date.now(), status: 'fail', message: 'unexpected error' })
    }
  } finally {
    inFlightPlugin.delete(jobId)
  }
}
