// purgeJobs.ts — host-side purge + dataRoot home for plugin-job state.
//
// S9: the fatiao-automation pack backend owns the job schema/store/due-engine/
// fire/tick (S7a+S7b) and all runtime callers delegate to it (S8). The host
// keeps ONLY the purge function (clearPluginJobs) and the dataRoot module
// state (setAutomationsDataRoot/getAutomationsDataRoot) — both still needed
// after the pack is gone (purge on plugin uninstall; dataRoot wired at startup).
// The PluginJob row type is reproduced here (verbatim from the former
// automations/schema.ts) as a standalone export so type-only host callers
// (scheduleIpc.ts) can reference it without pulling in the deleted store.

import { join } from 'path'
import { rmSync } from 'fs'

// ── Minimal PluginJob row types (verbatim from former automations/schema.ts) ──

export type AutomationSchedule =
  | { kind: 'interval'; intervalMs: number }
  | { kind: 'daily'; dailyAt: string; timeZone?: string }
  | { kind: 'once'; at: string; timeZone?: string }
  | { kind: 'weekly'; days: number[]; at: string; timeZone?: string }

export type PluginJobStatus = 'ok' | 'fail' | 'skipped' | 'running'

export interface PluginJobRun {
  at: number
  status: PluginJobStatus
  /** Full plugin tool name (plugin.{slug}.{tool}) for traceability. */
  tool?: string
  message?: string
  /** Optional session id passthrough for traceability (agent runs). */
  sessionId?: string
}

export interface PluginToolJob {
  id: string
  kind: 'plugin'
  /** Enabled plugin slug (must be a safe slug). */
  pluginSlug: string
  /** Tool name within the plugin (safe slug); full name is plugin.{slug}.{tool}. */
  toolName: string
  /** Optional invocation args (plain object). */
  args?: Record<string, unknown>
  /** Reuses the agent AutomationSchedule shape. */
  schedule: AutomationSchedule
  enabled: boolean
  lastRunAt?: number | null
  lastStatus?: PluginJobStatus | null
  runs?: PluginJobRun[]
}

/** Agent job variant: the host scheduler fires a scheduled agent run. */
export interface AgentJob {
  id: string
  kind: 'agent'
  /** Enabled plugin slug (must be a safe slug). */
  pluginSlug: string
  name?: string
  goal: string
  skillSlug?: string | null
  modelOverride?: { providerId: string; modelId: string } | null
  /** Reuses the agent AutomationSchedule shape. */
  schedule: AutomationSchedule
  enabled: boolean
  lastRunAt?: number | null
  lastStatus?: PluginJobStatus | null
  runs?: PluginJobRun[]
}

/** Discriminated on `kind`. */
export type PluginJob = PluginToolJob | AgentJob

// ── dataRoot module state (host store dataRoot) ──

let dataRoot: string | null = null

export function setAutomationsDataRoot(root: string): void {
  dataRoot = root
}

export function getAutomationsDataRoot(): string {
  return ensureDataRoot()
}

function ensureDataRoot(): string {
  if (!dataRoot) throw new Error('Automations dataRoot not initialized')
  return dataRoot
}

// ── Purge (plugin uninstall) ──

/** Wipe plugin-job state (pluginJobs.json + legacy automations.json) on plugin
 * uninstall. Idempotent: missing files are a no-op. */
export function clearPluginJobs(dataRoot: string): void {
  rmSync(join(dataRoot, 'pluginJobs.json'), { force: true })
  rmSync(join(dataRoot, 'automations.json'), { force: true })
}

// ── Knowledge purge (plugin uninstall) ──
//
// S12: relocated verbatim from knowledge/kbStore.ts (which the S12 step deletes).
// Pure fs — wipes agent/knowledge + chroma dirs. No dependency on the rest of
// kbStore, so it lives here beside clearPluginJobs (S9 purgeJobs pattern).

/** Wipe all knowledge-base data (agent/knowledge + chroma) on plugin uninstall.
 * Idempotent: missing dirs are a no-op. */
export function clearKnowledgeData(dataRoot: string): void {
  rmSync(join(dataRoot, 'knowledge'), { recursive: true, force: true })
  rmSync(join(dataRoot, 'chroma'), { recursive: true, force: true })
}
