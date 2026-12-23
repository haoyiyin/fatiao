// index.ts — host-owned automation / schedule runtime entry point.
//
// Replaces apps/desktop/resources/plugins/automation/backend.js with pure host
// TypeScript modules. Zero static Electron imports so every selfcheck runs under
// `node --import tsx`. Exposes both the clean host DI seam
// (`configureHostAutomation` / `startHostAutomation` / `stopHostAutomation`)
// and the legacy `register(bridge)` shim used by ported selfchecks and old hosts.

import {
  clearPluginJobs,
  getPluginJob,
  healStalePluginRuns,
  listPluginJobs,
  ownSlug,
  patchPluginJob,
  recordPluginRun,
  removeBotJobs,
  removePluginJob,
  setDataRoot,
  setHostCaller,
  setOwnSlug,
  upsertJobOp,
  upsertPluginJob,
  validatePluginJob,
  type PluginJob,
} from './store'
import {
  fireAgentJob,
  firePluginJob,
  getTickCount,
  pruneLegacyGuideJob,
  startTick,
  stopTick,
} from './scheduler'
import { executeJobTool } from './tools'
import type { BotCronJobView, BotCronPort } from '../bots/botTools'

export {
  DEFAULT_BOT_ID,
  MIN_PLUGIN_INTERVAL_MS,
  TARGET_SESSIONS,
  WEEKDAY_ALIASES,
  capPluginRuns,
  clearPluginJobs,
  ensureDataRoot,
  getDataRoot,
  getPluginJob,
  healStalePluginRuns,
  hostCall,
  isSafeSlug,
  listPluginJobs,
  loadPluginJobs,
  normalizeBotId,
  normalizeUpsertJobInput,
  ownSlug,
  patchPluginJob,
  pluginJobsFilePath,
  recordPluginRun,
  removeBotJobs,
  removePluginJob,
  requireOwnedJob,
  savePluginJobs,
  setClaimReleaser,
  setDataRoot,
  setHostCaller,
  setInFlightChecker,
  setOwnSlug,
  upsertJobOp,
  upsertPluginJob,
  validatePluginJob,
} from './store'
export {
  GUIDE_DAILY_AT,
  GUIDE_FIRST_RUN_DELAY_MS,
  GUIDE_JOB_ID,
  GUIDE_JOB_NAME,
  GUIDE_JOB_NAME_KEY,
  MAIN_CHAT_ID,
  MIN_INTERVAL_MS,
  fireAgentJob,
  firePluginJob,
  getTickCount,
  isAutomationDue,
  mainChatLooksEmpty,
  pruneLegacyGuideJob,
  seedDefaultGuideJob,
  startTick,
  stopTick,
} from './scheduler'
export {
  AUTOMATION_TOOL_NAMES,
  AUTOMATION_TOOLS,
  AutomationJobSchema,
  automationJobTool,
  executeJobTool,
  registerAutomationTools,
} from './tools'
export type {
  AutomationSchedule,
  PermissionMode,
  PluginJob,
  PluginJobAgent,
  PluginJobBase,
  PluginJobInput,
  PluginJobPlugin,
  PluginJobRun,
  PluginJobStatus,
  RemoveBotJobsResult,
} from './store'

export interface HostAutomationHostPort {
  call(name: string, args?: Record<string, unknown>): Promise<unknown>
}

export interface HostAutomationConfig {
  dataRoot: string
  hostCall: (name: string, args?: Record<string, unknown>) => Promise<unknown>
}

/** Wire the host-owned automation runtime (data root + host-call port). */
export function configureHostAutomation(config: HostAutomationConfig): void {
  setDataRoot(config.dataRoot)
  setOwnSlug('automation')
  setHostCaller(config.hostCall)
}

/** Host boot hook: prune retired guide row, then start the 15s tick. */
export function startHostAutomation(): void {
  try {
    pruneLegacyGuideJob()
  } catch {
    // No data root yet (or a broken store): the next launch retries.
  }
  startTick()
}

/** Host teardown hook: stop the 15s tick. */
export function stopHostAutomation(): void {
  stopTick()
}

function cronJobView(raw: unknown): BotCronJobView | null {
  if (!raw || typeof raw !== 'object') return null
  const row = raw as Record<string, unknown>
  if (typeof row.id !== 'string') return null
  const botId = typeof row.botId === 'string' && row.botId ? row.botId : 'default'
  const targetSession = row.targetSession === 'new' ? 'new' : row.targetSession === 'main' ? 'main' : undefined
  return {
    id: row.id,
    botId,
    ...(typeof row.name === 'string' && row.name ? { name: row.name } : {}),
    ...(typeof row.goal === 'string' ? { goal: row.goal } : {}),
    ...(targetSession ? { targetSession } : {}),
    ...(row.schedule !== undefined ? { schedule: row.schedule } : {}),
    enabled: row.enabled === true,
    lastRunAt: typeof row.lastRunAt === 'number' ? row.lastRunAt : null,
    lastStatus: typeof row.lastStatus === 'string' ? row.lastStatus : null,
  }
}

/** BotCronPort adapter for bots/botTools.ts (`setBotToolPorts({ cron })`). */
export function createHostBotCronPort(): BotCronPort {
  return {
    async list(botId: string) {
      const rows = listPluginJobs(botId)
      const out: BotCronJobView[] = []
      for (const raw of rows) {
        const view = cronJobView(raw)
        if (view && view.botId === botId) out.push(view)
      }
      return out
    },
    async get(id: string) {
      return cronJobView(getPluginJob(id))
    },
    async create(input: Record<string, unknown>) {
      const job = upsertPluginJob({ kind: 'agent', pluginSlug: 'automation', ...input })
      const view = cronJobView(job)
      if (!view) throw new Error('automation runtime returned no job row')
      return view
    },
    async update(id: string, patch: Record<string, unknown>) {
      return cronJobView(patchPluginJob(id, patch))
    },
    async setEnabled(id: string, enabled: boolean) {
      return cronJobView(patchPluginJob(id, { enabled }))
    },
    async trigger(id: string) {
      const job = getPluginJob(id)
      if (!job) throw new Error('job not found')
      const p = job.kind === 'agent' ? fireAgentJob(job.id, { force: true }) : firePluginJob(job.id, { force: true })
      p.catch(() => {})
      return { started: true, id: job.id }
    },
    async remove(id: string) {
      return removePluginJob(id)
    },
  }
}

/** Bot-delete cascade hook for bots/hooks.ts (#250). */
export function stopAndRemoveHostBotJobs(botId: string): ReturnType<typeof removeBotJobs> {
  return removeBotJobs({ botId })
}

// ── Legacy plugin-bridge compatibility shim ──

interface LegacyBridge {
  slug?: string
  require?: (name: string) => unknown
  registerTool?: (name: string, fn: (args: unknown, ctx?: unknown) => unknown) => void
  registerIpcChannel?: (name: string, fn: unknown) => void
  registerService?: (name: string, fn: (args: any) => unknown) => void
  registerRetrieval?: (name: string, fn: unknown) => void
  onLifecycle?: (fn: (ev: { type: string }) => void) => void
  host?: HostAutomationHostPort
}

/**
 * Legacy `register(bridge)` entry point (same services/tool/lifecycle contract
 * the old pack backend exposed). Kept so ported selfchecks and existing host
 * wiring keep working without depending on resources/plugins/automation/.
 */
export function register(bridge: LegacyBridge): () => void {
  const slug = typeof bridge.slug === 'string' && bridge.slug ? bridge.slug : 'automation'
  setOwnSlug(slug)
  if (bridge.host && typeof bridge.host.call === 'function') {
    setHostCaller((name, args) => bridge.host!.call(name, args))
  }

  const svc = bridge.registerService ?? (() => {})
  svc('listJobs', (args) => {
    const botId = args && typeof args.botId === 'string' ? args.botId : undefined
    return listPluginJobs(botId).filter((j) => j.pluginSlug === slug)
  })
  svc('runJobNow', (args) => {
    const job = requireOwned(args && args.id)
    const p = job.kind === 'agent' ? fireAgentJob(job.id, { force: true }) : firePluginJob(job.id, { force: true })
    p.catch(() => {})
    return { started: true, id: job.id }
  })
  svc('upsertJob', (args) => upsertJobOp(args))
  svc('removeJob', (args) => {
    requireOwned(args && args.id)
    removePluginJob(args.id)
    return true
  })
  svc('setJobEnabled', (args) => {
    const job = requireOwned(args && args.id)
    const updated = patchPluginJob(job.id, { enabled: !!(args && args.enabled) })
    if (!updated) throw new Error('任务不存在')
    return updated
  })
  svc('setDataRoot', (args) => {
    setDataRoot(args?.root ?? null)
  })
  svc('listPluginJobs', (args) => listPluginJobs(args && args.botId))
  svc('stopAndRemoveBotJobs', (args) => removeBotJobs(args))
  svc('deleteJobsForBot', (args) => removeBotJobs(args))
  svc('getPluginJob', (args) => getPluginJob(args.id))
  svc('upsertPluginJob', (args) => upsertPluginJob(args))
  svc('patchPluginJob', (args) => patchPluginJob(args.id, args.patch))
  svc('removePluginJob', (args) => removePluginJob(args.id))
  svc('clearPluginJobs', (args) => clearPluginJobs(args.dataRoot))
  svc('validatePluginJob', (args) => validatePluginJob(args.raw))
  svc('recordPluginRun', (args) => recordPluginRun(args.jobId, args.run))
  svc('healStalePluginRuns', () => healStalePluginRuns())

  if (bridge.registerTool) bridge.registerTool('job', (args, ctx) => executeJobTool(args, ctx))

  if (bridge.onLifecycle) {
    bridge.onLifecycle((ev) => {
      if (ev.type === 'app-ready') {
        try {
          pruneLegacyGuideJob()
        } catch {
          // No data root yet (or a broken store): the next launch retries.
        }
      }
      if (ev.type === 'app-ready' || ev.type === 'plugin-enabled') startTick()
      if (ev.type === 'before-quit' || ev.type === 'plugin-disabled') stopTick()
    })
  }

  return () => {
    stopTick()
  }
}

function requireOwned(id: unknown): PluginJob {
  const job = typeof id === 'string' ? getPluginJob(id) : undefined
  if (!job || job.pluginSlug !== ownSlug()) throw new Error('任务不存在或不属于该插件')
  return job
}
