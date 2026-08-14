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

let timer: ReturnType<typeof setInterval> | null = null
/** Skip re-fire while a run for this autoId is in flight. */
const inFlight = new Set<string>()

// ── Unattended permission (P1.4) ──

/** Legacy string form a stored automation row may carry (pre-PermissionConfig). */
type LegacyPermissionMode = 'default' | 'full'

/**
 * Automation store type has no permissionConfig field yet (P9 adds it). Widen
 * inline so the scheduler can read a hand-carried row without a 4th-file edit.
 */
type AutomationWithPermission = Automation & {
  permissionConfig?: PermissionConfig | LegacyPermissionMode
}

/** Unattended safe default: workspace-write + never (no approval park). */
const AUTOMATION_DEFAULT_PERMISSION: PermissionConfig = {
  sandbox: 'workspace-write',
  approval: 'never',
}

/**
 * Runtime permission for an unattended automation run.
 * - No field (legacy row) → workspace-write + never.
 * - Legacy string → same mapping as normalizePermissionConfig:
 *   'default' → workspace-write + ask; 'full' → danger-full-access + ask.
 * - Object → pass through.
 * Inlined here (not imported from agentIpc) so this module stays electron-free
 * and the plain-node selfcheck can import it.
 */
export function resolveAutomationPermission(auto: Automation): PermissionConfig {
  const raw = (auto as AutomationWithPermission).permissionConfig
  if (raw == null) return AUTOMATION_DEFAULT_PERMISSION
  if (typeof raw === 'string') {
    if (raw === 'full') return { sandbox: 'danger-full-access', approval: 'ask' }
    return { sandbox: 'workspace-write', approval: 'ask' }
  }
  return raw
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
  tick()
  timer = setInterval(tick, 15_000)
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

    // Unattended: resolve record permission (legacy rows fall back to wsw+never)
    // so gated tools never park on an approval modal.
    // ponytail: runAgentGoal opts type is still narrow ('default'|'full'); the
    // wired runner normalizes any object, so cast is an inline widen (4-file guard).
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
