import { isAutomationDue } from './scheduleDue'
import { ensureSessionDir } from '../session/store'
import { runAgentGoal, type RunAgentGoalOpts } from '../agent/runAgentGoal'
import { isSafeSlug } from '../skillsStore'
import { getPluginToolDef, invokePluginTool } from '../pluginRuntime'
import { capabilityEnabled } from '../pluginHost/capabilityRegistry'
import {
  getAutomationsDataRoot,
  listPluginJobs,
  getPluginJob,
  recordPluginRun,
  patchPluginJob,
  healStalePluginRuns,
  type PluginJobStatus,
  type AgentJob,
} from './schema'

let timer: ReturnType<typeof setInterval> | null = null
/** Skip re-fire while a plugin job is in flight. */
const inFlightPlugin = new Set<string>()

export function startScheduler(): void {
  if (timer) return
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
  // Schedule capability gate: only fire jobs when some enabled plugin declares
  // the `schedule` capability. Fail-closed — no capability, no firing.
  if (!capabilityEnabled(getAutomationsDataRoot(), 'schedule')) return
  const now = Date.now()

  const fires: Promise<void>[] = []
  // ── Plugin jobs (C3 schedule capability) ──
  for (const job of listPluginJobs()) {
    if (!job.enabled) continue
    if (inFlightPlugin.has(job.id)) continue
    if (!isAutomationDue(job.schedule, now, job.lastRunAt)) continue
    fires.push(job.kind === 'agent' ? fireAgentJob(job.id) : firePluginJob(job.id))
  }

  if (fires.length > 0) {
    Promise.allSettled(fires).catch(() => {})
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
    if (job.kind !== 'plugin') return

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
    recordPluginRun(jobId, { at, status: 'running', tool: fullName, sessionId })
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
      sessionId,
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

// ── Agent job fire (C3 schedule capability, kind:'agent') ──

/**
 * Build the goal string for an agent job, merging the skill hint the same way
 * fireAutomation merges skillSlug into an Automation goal.
 */
function buildAgentGoal(job: AgentJob): string {
  const goal = (job.goal ?? '').trim()
  const skillRaw = (job.skillSlug ?? '').trim()
  const skill = skillRaw && isSafeSlug(skillRaw) ? skillRaw : ''
  if (skill && goal) {
    return `使用技能「${skill}」执行以下任务：\n${goal}`
  }
  if (skill) {
    return `按照技能「${skill}」执行其描述的任务。`
  }
  return goal
}

/**
 * Fire one agent job: run the job's goal in a NEW session each fire with
 * permissionMode 'full' (scheduled host automation — no human to approve a
 * modal). Cloned from fireAutomation's claim-before-await + finalize flow, but
 * writes runs through recordPluginRun so the plugin UI can show which sidebar
 * session each run produced. Shared inFlightPlugin guard keeps both kinds from
 * re-firing while a run is in flight.
 */
async function fireAgentJob(jobId: string): Promise<void> {
  if (inFlightPlugin.has(jobId)) return
  inFlightPlugin.add(jobId)
  try {
    const job = getPluginJob(jobId)
    if (!job || !job.enabled) return
    if (job.kind !== 'agent') return

    const goalStr = buildAgentGoal(job)
    if (!goalStr) {
      const at = Date.now()
      recordPluginRun(jobId, { at, status: 'skipped', message: 'empty goal' })
      patchPluginJob(jobId, { lastRunAt: at })
      return
    }

    // Claim stamp BEFORE await so interval isDue cannot re-fire every 15s.
    // Each fire = new session (history opens one session per run).
    // plugin_sess_ prefix (NOT auto_sess_): the sidebar filters auto_sess_*,
    // so agent-job sessions must use the unfiltered prefix to show as normal
    // session-list entries (user requirement: runs = sidebar sessions).
    const at = Date.now()
    // Keep under assertSafeSessionId 128-char limit (job.id itself may be long)
    const ts = at.toString(36)
    const prefix = 'plugin_sess_'
    const maxIdLen = Math.max(8, 128 - prefix.length - 1 - ts.length)
    const shortJobId = job.id.length > maxIdLen ? job.id.slice(0, maxIdLen) : job.id
    const sessionId = `${prefix}${shortJobId}_${ts}`
    ensureSessionDir(sessionId)
    recordPluginRun(jobId, { at, status: 'running', sessionId })
    patchPluginJob(jobId, { lastRunAt: at })
    if (job.schedule.kind === 'once') {
      patchPluginJob(jobId, { enabled: false })
    }

    // Unattended: always approval-free so gated tools never park on a modal.
    // ponytail: runAgentGoal opts type is still narrow ('default'|'full'); the
    // wired runner normalizes any object, so cast is an inline widen.
    const permissionMode = 'full' as RunAgentGoalOpts['permissionMode']
    const runOpts: RunAgentGoalOpts = { sessionId, goal: goalStr, permissionMode }
    if (job.modelOverride) runOpts.modelOverride = job.modelOverride
    const result = await runAgentGoal(runOpts)

    const status: PluginJobStatus = result.ok ? 'ok' : 'fail'
    recordPluginRun(jobId, {
      at,
      status,
      sessionId,
      message: result.ok ? undefined : result.message,
    })
  } catch {
    const latest = getPluginJob(jobId)
    const at = latest?.lastRunAt ?? Date.now()
    recordPluginRun(jobId, { at, status: 'fail', message: 'unexpected error' })
  } finally {
    inFlightPlugin.delete(jobId)
  }
}
