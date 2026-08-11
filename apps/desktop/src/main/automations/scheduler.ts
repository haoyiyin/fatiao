import {
  listAutomations,
  getAutomation,
  patchAutomation,
  type Automation,
} from './automationsStore'
import { isAutomationDue } from './scheduleDue'
import { ensureSessionDir } from '../session/store'
import { runAgentGoal } from '../agent/runAgentGoal'
import { isSafeSlug } from '../skillsStore'

let timer: ReturnType<typeof setInterval> | null = null
/** Skip re-fire while a run for this autoId is in flight. */
const inFlight = new Set<string>()

export function startScheduler(): void {
  if (timer) return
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
    const claim: Partial<Automation> = { lastRunAt: Date.now() }
    if (auto.schedule.kind === 'once') {
      claim.enabled = false
    }
    let sessionId = auto.sessionId
    if (!sessionId) {
      sessionId = `auto_sess_${auto.id}`
      claim.sessionId = sessionId
    }
    patchAutomation(autoId, claim)
    ensureSessionDir(sessionId)

    // Unattended: full permission — no approval modal hang on Stage-2/3
    const result = await runAgentGoal({
      sessionId,
      goal: goalStr,
      permissionMode: 'full',
    })

    // Reload-before-save so concurrent UI upsert is not clobbered
    const latest = getAutomation(autoId)
    if (!latest) return

    if (result.ok) {
      patchAutomation(autoId, {
        runCount: latest.runCount + 1,
        lastStatus: 'ok',
      })
    } else if (result.fatiaoCode === 'E_CANCELLED' || /cancel/i.test(result.message ?? '')) {
      patchAutomation(autoId, { lastStatus: 'cancelled' })
    } else {
      patchAutomation(autoId, { lastStatus: 'fail' })
    }
  } catch {
    const latest = getAutomation(autoId)
    if (latest) {
      patchAutomation(autoId, {
        lastStatus: 'fail',
        lastRunAt: latest.lastRunAt ?? Date.now(),
      })
    }
  } finally {
    inFlight.delete(autoId)
  }
}
