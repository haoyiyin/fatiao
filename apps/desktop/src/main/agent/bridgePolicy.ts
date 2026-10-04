/**
 * Agent bridge policy: tool allowlist stages, risk classification, and gating.
 *
 * Stage-1 (free):     static tools allowed.
 * Stage-2 (mutators): empty — hook point, no tool currently gated.
 * Stage-3 (injectors): empty — hook point, no tool currently gated.
 * Deny:              process.kill must NEVER be bridged.
 */

import { join, isAbsolute } from 'path'
import { resolveSessionCwd } from '../session/store'
import type { CapabilityKey } from '../pluginHost/capabilityRegistry'
import type { ToolRisk } from './types'
import { familyToolNames, familyRiskMap, readFamilyDecls } from '../tools/familyTools'
import { getTool } from '../tools/registry'

export type { ToolRisk }

import { DENIED_TOOL_NAMES } from '../tools/denyList'

/**
 * vision.capture writes its file under dataRoot (resolveUnderDataRoot), but the
 * agent's builtin read/bash cwd is the per-session folder. Rewrite relative
 * capture targets to the session cwd so the agent can read back its screenshots
 * at the same relative path it asked for.
 * ponytail: vision.findPic* template paths share this split — revisit when
 * template handling gets a session-aware resolve.
 */
export function resolveSessionCaptureFile(
  file: string,
  sessionId: string | undefined,
  dataRoot: string,
): string {
  if (!sessionId || isAbsolute(file)) return file
  try {
    return join(resolveSessionCwd(sessionId, dataRoot), file)
  } catch {
    return file
  }
}

/** Hard deny — must never appear in any bridged list. */
export const AGENT_BRIDGE_DENY = DENIED_TOOL_NAMES

/** Stage-1: free tools (read-only / safe desktop open). */
export const STAGE1_FREE_TOOLS = [
  'skill.list',
  'skill.setEnabled',
  'plugin.list',
  'plugin.author',
  'plugin.setEnabled',
  'plugin.remove',
  'artifact.import',
  // Host deck engine (L1): status / scaffold / check / render / finalize. Registered by
  // tools/deckTools.ts; risk 'none'. Bridged so the sandbox worker seat can call them too.
  'deck.status',
  'deck.scaffold',
  'deck.check',
  'deck.render',
  'deck.finalize',
  // Picker (theme categories + cover previews), added with the theme-picker change.
  'deck.themes',
  'deck.preview',
] as const

/** Stage-2: empty — hook point, no tool currently gated. */
export const STAGE2_GATED_TOOLS = [] as const

/** Stage-3: empty — hook point, no tool currently gated. */
export const STAGE3_GATED_TOOLS = [] as const

// ── Capability-gated desktop families (declared via familyTools) ──
//
// The six desktop tool families are no longer statically staged. Their names
// come from familyTools.readFamilyDecls(dataRoot) — each owner pack's
// tools.json (kind 'desktop', target === name) plus its capability gate. A
// name exists in the family set only when the owning capability is ON and the
// owner pack is enabled on disk, so gating is fail-closed: OFF → name absent
// → deny.

let currentDataRoot: string | undefined = process.env.FATIAO_DATA_ROOT ?? undefined

/**
 * Set the module-level dataRoot used by toolCapability/riskForTool. Wired from
 * piSession/agentIpc in a later slice; until then it reads FATIAO_DATA_ROOT.
 * ponytail: wiring lands in the session/IPC slice.
 */
export function setBridgeDataRoot(dataRoot: string | undefined): void {
  currentDataRoot = dataRoot ?? process.env.FATIAO_DATA_ROOT ?? undefined
}

/** Family tool name set for a dataRoot; empty (fail-closed) when no dataRoot. */
function familySet(dataRoot: string | undefined): Set<string> {
  return dataRoot ? familyToolNames(dataRoot) : new Set<string>()
}

/** Reverse lookup: which capability gates this family tool, if any? */
export function toolCapability(name: string, dataRoot?: string): CapabilityKey | null {
  const dr = dataRoot ?? currentDataRoot
  if (!dr) return null
  for (const d of readFamilyDecls(dr)) {
    if (d.name === name) return d.cap
  }
  return null
}

// ── Plugin events ──

/** Plugin event names the plugin host may subscribe to. Fail-closed: unlisted names are denied. */
export const PLUGIN_EVENT_ALLOWLIST = [
  'agent:done',
  'agent:error',
  'todo:updated',
  'session:switched',
  'artifact:created',
  'tool:call',
  'tool:result',
  'plugin:enabled',
  'plugin:disabled',
  'pane:replaced',
] as const

const pluginEventSet = new Set<string>(PLUGIN_EVENT_ALLOWLIST)

export function isAllowedPluginEvent(name: string): boolean {
  return pluginEventSet.has(name)
}

export type PluginEventDecision = 'allow' | 'deny'

/** Fail-closed gate: unlisted plugin event names never reach subscribers. */
export function evaluatePluginEvent(name: string): PluginEventDecision {
  return isAllowedPluginEvent(name) ? 'allow' : 'deny'
}

// ── Helpers ──

const denySet = new Set<string>(AGENT_BRIDGE_DENY)

const stage1Set = new Set<string>(STAGE1_FREE_TOOLS)
const stage2Set = new Set<string>(STAGE2_GATED_TOOLS)
const stage3Set = new Set<string>(STAGE3_GATED_TOOLS)

const staticBridged = new Set<string>([...stage1Set, ...stage2Set, ...stage3Set])

/** Risk map for non-family Stage-1/2/3 tools only; family risk comes from familyRiskMap(dataRoot). */
const riskMap: Record<string, ToolRisk> = {}

for (const t of STAGE1_FREE_TOOLS) riskMap[t] = 'none'
for (const t of STAGE2_GATED_TOOLS) riskMap[t] = 'mutate'
for (const t of STAGE3_GATED_TOOLS) riskMap[t] = 'input'

export function isDeniedTool(name: string): boolean {
  return denySet.has(name)
}

/**
 * Runtime instance tools (always Stage-1 免批): plugin.<slug>.<tool> where slug and tool are
 * safe slugs. Management tools (plugin.list / author / setEnabled / remove)
 * are static Stage-1 names and must NOT match this.
 */
export function isPluginInstanceTool(name: string): boolean {
  if (
    name === 'plugin.list' ||
    name === 'plugin.author' ||
    name === 'plugin.setEnabled' ||
    name === 'plugin.remove'
  )
    return false
  return /^plugin\.[a-z0-9]+(?:-[a-z0-9]+)*\.[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name)
}

export function isAgentBridgedTool(name: string, dataRoot: string | undefined = process.env.FATIAO_DATA_ROOT ?? undefined): boolean {
  // Family tools are bridged only when their name is declared (cap + owner
  // pack both enabled) — fail-closed otherwise.
  if (familySet(dataRoot).has(name)) {
    return !denySet.has(name)
  }
  return (staticBridged.has(name) || isPluginInstanceTool(name)) && !denySet.has(name)
}

/**
 * Gate decision. denyList is intentionally NOT consulted here — callers check isDeniedTool first.
 */
export type ToolGateDecision = 'allow' | 'deny'

// Future ask decisions will route through a subagent auto-approver.
export function evaluateTool(name: string, dataRoot: string | undefined = process.env.FATIAO_DATA_ROOT ?? undefined): ToolGateDecision {
  if (familySet(dataRoot).has(name)) return 'allow'
  const instance = isPluginInstanceTool(name)
  // ponytail: plugin instance tools are always allowed. Plugin
  // enablement is the sole trust gate. Static lists remain empty.
  const known = stage1Set.has(name) || stage2Set.has(name) || stage3Set.has(name) || instance
  return known ? 'allow' : 'deny'
}

export function riskForTool(name: string, dataRoot?: string): ToolRisk {
  if (isPluginInstanceTool(name)) return 'network'
  const staticRisk = riskMap[name]
  if (staticRisk !== undefined) return staticRisk
  // Family tool risk from the owner pack's tools.json when a dataRoot is known;
  // otherwise 'none' (risk is display metadata — no gating impact).
  const dr = dataRoot ?? currentDataRoot
  if (dr) {
    const r = familyRiskMap(dr).get(name)
    if (r !== undefined) return r
  }
  return 'none'
}

export function allBridgedRegistryNames(dataRoot: string | undefined = process.env.FATIAO_DATA_ROOT ?? undefined): string[] {
  const base = [...staticBridged].filter((n) => !denySet.has(n))
  const extra = [...familySet(dataRoot)].filter((n) => !denySet.has(n))
  return extra.length > 0 ? [...base, ...extra] : base
}

/** Boot fail-fast: every bridged registry name must have a ToolDef. */
export function assertBridgedRegistryComplete(
  dataRoot: string | undefined = process.env.FATIAO_DATA_ROOT ?? undefined,
): void {
  const missing = allBridgedRegistryNames(dataRoot).filter((n) => !getTool(n))
  if (missing.length > 0) {
    throw new Error(`bridged tool registry incomplete: ${missing.join(', ')}`)
  }
}
