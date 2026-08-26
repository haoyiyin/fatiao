/**
 * Agent bridge policy: tool allowlist stages, risk classification, and gating.
 *
 * Stage-1 (free):     read-only / safe desktop actions — no approval.
 * Stage-2 (mutators): window mutations, click helpers — need approval.
 * Stage-3 (injectors): mouse.* / key.* — need approval.
 * Deny:              process.kill must NEVER be bridged.
 */

import { join, isAbsolute } from 'path'
import { resolveSessionCwd } from '../session/store'
import { getPluginToolStage } from '../pluginRuntime'
import { capabilityEnabled } from '../pluginHost/capabilityRegistry'
import type { CapabilityKey } from '../pluginHost/capabilityRegistry'
import type { ToolRisk } from './types'
import type { ApprovalPolicy } from '@fatiao/shared'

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
] as const

/** Stage-2: mutators — need user approval. */
export const STAGE2_GATED_TOOLS = [] as const

/** Stage-3: input injectors — need user approval. */
export const STAGE3_GATED_TOOLS = [] as const

// ── koffi native family (dynamic) ──
//
// The koffi tool family (mouse.* / key.* / vision.* / window.*) is no longer
// statically staged. All of it lives in KOFFI_TOOL_SET and is gated at
// runtime by the `windowsOps` plugin capability: capability ON → Stage-1 free
// (no approval); OFF → fail-closed deny. See evaluateTool / isAgentBridgedTool
// / allBridgedRegistryNames below.

/**
 * All windowsOps-gated native tools, grouped by family (40 total).
 *
 * mouse.* (12): pointer positioning + click / wheel / button state.
 * key.* (5):   keyboard injection.
 * vision.* (6): screen capture + color/pic matching.
 * window.* (15): window query + mutation + click helpers.
 * sound.* (2):  beep / playSound — winmm.dll, same windowsOps gate.
 *
 * The sound family is winmm-backed, not koffi, but follows the same gate
 * rules as the koffi family (capability ON → Stage-1 free; OFF → deny).
 */
export const KOFFI_TOOL_SET = [
  // mouse.* (12)
  'mouse.moveTo',
  'mouse.moveR',
  'mouse.leftClick',
  'mouse.rightClick',
  'mouse.middleClick',
  'mouse.leftDown',
  'mouse.leftUp',
  'mouse.rightDown',
  'mouse.rightUp',
  'mouse.wheelUp',
  'mouse.wheelDown',
  'mouse.doubleClick',
  // key.* (5)
  'key.press',
  'key.down',
  'key.up',
  'key.getState',
  'key.sendText',
  // vision.* (6)
  'vision.capture',
  'vision.getColor',
  'vision.findPic',
  'vision.findColor',
  'vision.cmpColor',
  'vision.clickPic',
  // window.* (15)
  'window.getState',
  'window.getTitle',
  'window.getClientRect',
  'window.find',
  'window.getMousePointWindow',
  'window.isBind',
  'window.bind',
  'window.unbind',
  'window.setState',
  'window.setPos',
  'window.setSize',
  'window.setClientSize',
  'window.setTitle',
  'window.setTransparent',
  'window.clickClient',
  // sound (2): winmm.dll
  'system.beep',
  'system.playSound',
] as const

const koffiSet = new Set<string>(KOFFI_TOOL_SET)

export function isKoffiTool(name: string): boolean {
  return koffiSet.has(name)
}

// ── Capability-gated tool families (non-windowsOps) ──
//
// These families are not statically staged. Each is gated at runtime by its
// plugin capability: capability ON → Stage-1 free (no approval); OFF →
// fail-closed deny. Same gate model as the koffi family (windowsOps).

export const CLIPBOARD_TOOL_SET = ['clipboard.get', 'clipboard.set'] as const

export const SYSTEM_NOTIFY_TOOL_SET = ['system.notify'] as const

export const WEB_TOOL_SET = ['web.fetch', 'web.search'] as const

export const BROWSER_TOOL_SET = [
  'browser.open',
  'browser.read',
  'browser.screenshot',
  'browser.getState',
  'browser.back',
  'browser.forward',
  'browser.reload',
  'browser.click',
  'browser.type',
] as const

export const FILE_TOOL_SET = ['file.search', 'file.grep'] as const

/**
 * Aggregated capability → tool-set table. Order matters only for iteration
 * (a tool belongs to exactly one family).
 */
export const CAPABILITY_TOOL_SETS: ReadonlyArray<{ cap: CapabilityKey; set: readonly string[] }> = [
  { cap: 'clipboard', set: CLIPBOARD_TOOL_SET },
  { cap: 'systemNotify', set: SYSTEM_NOTIFY_TOOL_SET },
  { cap: 'web', set: WEB_TOOL_SET },
  { cap: 'browser', set: BROWSER_TOOL_SET },
  { cap: 'file', set: FILE_TOOL_SET },
  { cap: 'windowsOps', set: KOFFI_TOOL_SET },
]

const capToolLookup = new Map<string, { cap: CapabilityKey; set: readonly string[] }>()
for (const entry of CAPABILITY_TOOL_SETS) {
  for (const t of entry.set) capToolLookup.set(t, entry)
}

/** Reverse lookup: which capability gates this tool, if any? */
export function toolCapability(name: string): CapabilityKey | null {
  return capToolLookup.get(name)?.cap ?? null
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

/** Static bridged set plus capability-gated families when their cap is on. */
function bridgedSet(dataRoot: string): Set<string> {
  let set = staticBridged
  for (const entry of CAPABILITY_TOOL_SETS) {
    if (capabilityEnabled(dataRoot, entry.cap)) {
      if (set === staticBridged) set = new Set<string>(staticBridged)
      for (const t of entry.set) set.add(t)
    }
  }
  return set
}

/** Risk map: highest-significance risk per tool. */
const riskMap: Record<string, ToolRisk> = {}

for (const t of STAGE1_FREE_TOOLS) riskMap[t] = 'none'
for (const t of STAGE2_GATED_TOOLS) riskMap[t] = 'mutate'
for (const t of STAGE3_GATED_TOOLS) riskMap[t] = 'input'

// koffi family risk (kept for riskForTool even though capability-gated).
for (const t of KOFFI_TOOL_SET) riskMap[t] = 'mutate'
for (const t of [
  'mouse.moveTo',
  'mouse.moveR',
  'mouse.leftClick',
  'mouse.rightClick',
  'mouse.middleClick',
  'mouse.leftDown',
  'mouse.leftUp',
  'mouse.rightDown',
  'mouse.rightUp',
  'mouse.wheelUp',
  'mouse.wheelDown',
  'mouse.doubleClick',
  'key.press',
  'key.down',
  'key.up',
  'key.getState',
  'key.sendText',
  'vision.clickPic',
  'window.clickClient',
]) {
  riskMap[t] = 'input'
}

// Capability-gated family risks (kept for riskForTool even though capability-gated).
for (const t of CLIPBOARD_TOOL_SET) riskMap[t] = 'none'
for (const t of SYSTEM_NOTIFY_TOOL_SET) riskMap[t] = 'none'
for (const t of WEB_TOOL_SET) riskMap[t] = 'network'
for (const t of BROWSER_TOOL_SET) riskMap[t] = 'network'
for (const t of FILE_TOOL_SET) riskMap[t] = 'none'

// Override specific tools with more accurate risk
riskMap['web.fetch'] = 'network'
riskMap['web.search'] = 'network'
riskMap['browser.open'] = 'network'
riskMap['browser.read'] = 'network'
riskMap['browser.screenshot'] = 'network'
riskMap['browser.getState'] = 'network'
riskMap['browser.back'] = 'input'
riskMap['browser.forward'] = 'input'
riskMap['browser.reload'] = 'input'
riskMap['browser.click'] = 'input'
riskMap['browser.type'] = 'input'

export function isDeniedTool(name: string): boolean {
  return denySet.has(name)
}

/**
 * Runtime Stage-2 instance tools: plugin.<slug>.<tool> where slug and tool are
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
  // Capability-gated families are bridged only when their cap is on.
  const cap = toolCapability(name)
  if (cap !== null) {
    return capabilityEnabled(dataRoot, cap) && !denySet.has(name)
  }
  return (staticBridged.has(name) || isPluginInstanceTool(name)) && !denySet.has(name)
}

export function requiresApproval(name: string): boolean {
  return stage2Set.has(name) || stage3Set.has(name) || isPluginInstanceTool(name)
}

/**
 * Approval-aware gate decision. denyList is intentionally NOT consulted here —
 * callers must check isDeniedTool first (process.kill never reaches this).
 */
export type ToolGateDecision = 'allow' | 'ask' | 'deny'

export function evaluateTool(name: string, approval: ApprovalPolicy, dataRoot: string | undefined = process.env.FATIAO_DATA_ROOT ?? undefined): ToolGateDecision {
  // Capability-gated families (incl. koffi/windowsOps) are dynamically gated
  // by their plugin capability: ON → Stage-1 free (no approval); OFF →
  // fail-closed deny.
  const cap = toolCapability(name)
  if (cap !== null) {
    return capabilityEnabled(dataRoot, cap) ? 'allow' : 'deny'
  }
  const instance = isPluginInstanceTool(name)
  // Plugin instance tools default to Stage-2; a manifest declaring
  // approval.stage===1 downgrades ONLY its text/artifact kinds to Stage-1.
  const stage = instance ? getPluginToolStage(name, dataRoot ?? '') : 2
  const gated = stage2Set.has(name) || stage3Set.has(name) || (instance && stage === 2)
  const known = stage1Set.has(name) || gated
  // Fail closed: unlisted tool names never bridge (approval-bypass guard).
  if (!known) return 'deny'
  // Stage-1 tools are free regardless of approval policy.
  if (!gated) return 'allow'
  // Stage-2/3 tools (incl. runtime plugin instance tools) need approval under
  // 'ask'; 'never' bypasses the prompt.
  return approval === 'ask' ? 'ask' : 'allow'
}

export function riskForTool(name: string): ToolRisk {
  if (isPluginInstanceTool(name)) return 'network'
  return riskMap[name] ?? 'none'
}

export function allBridgedRegistryNames(dataRoot: string | undefined = process.env.FATIAO_DATA_ROOT ?? undefined): string[] {
  const base = [...staticBridged].filter((n) => !denySet.has(n))
  const extra: string[] = []
  for (const entry of CAPABILITY_TOOL_SETS) {
    if (capabilityEnabled(dataRoot, entry.cap)) {
      for (const t of entry.set) {
        if (!denySet.has(t)) extra.push(t)
      }
    }
  }
  return extra.length > 0 ? [...base, ...extra] : base
}
