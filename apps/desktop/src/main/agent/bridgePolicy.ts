/**
 * Agent bridge policy: 谁算「可调用工具」+ 插件事件允许面。
 *
 * 历史包袱已删（用户决定，2026-10-24）：STAGE1/2/3 免批白名单、`evaluateTool`
 * 的 allow/deny 判定、按工具的静态 risk 表，全部移除。
 *
 * 为什么删：审批归审批（`toolApproval.ts` 的「自动 / 跳过」按**行为**判 shape），
 * 可见性归插件/技能开关（UI 上逐项开关，禁用即不声明/不注册）。同一件事两张表
 * 各说一遍迟早互相矛盾 —— STAGE2/STAGE3 空置、`evaluateTool` 的 deny 分支在真实
 * 路径上不可达（可见 ⇒ 在名单里 ⇒ 必回 allow），就是证据。
 *
 * 留下三件仍然必要的事：
 *   1. `isDeniedTool` —— 永不桥接的名字。**插件 desktopBridge 也用它**
 *      （`pluginRuntime.ts` Gate 3），那是另一条链路的安全边界，与 agent 可见性
 *      无关，所以保留。
 *   2. `toolCapability` / family 声明 —— 域工具归哪个 pack 的哪个 capability，
 *      由插件开关决定是否声明（familyTools 的声明式路径）。
 *   3. `PLUGIN_EVENT_ALLOWLIST` —— 插件能往宿主订阅哪些事件。
 */

import { join, isAbsolute } from 'path'
import { resolveSessionCwd } from '../session/store'
import type { CapabilityKey } from '../pluginHost/capabilityRegistry'
import type { ToolRisk } from './types'
import { familyToolNames, familyRiskMap, readFamilyDecls } from '../tools/familyTools'
import { getTool, listToolDefs } from '../tools/registry'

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

/** Hard deny — 永不桥接（agent 与插件 desktopBridge 共用同一份）。 */
const denySet = new Set<string>(DENIED_TOOL_NAMES)

export function isDeniedTool(name: string): boolean {
  return denySet.has(name)
}

// ── Capability-gated desktop families (declared via familyTools) ──
//
// Desktop tool families are NOT statically staged: their names come from
// familyTools.readFamilyDecls(dataRoot) — each owner pack's tools.json
// (kind 'desktop', target === name) plus its capability gate. A name exists only
// when the owner pack is enabled, so the gate is fail-closed: disabled → absent.

let currentDataRoot: string | undefined = process.env.FATIAO_DATA_ROOT ?? undefined

/** Set the module-level dataRoot used by toolCapability/riskForTool. */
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

// ── Visibility ──

/**
 * Runtime instance tools: plugin.<slug>.<tool> where both parts are safe slugs.
 * Management tools (plugin.list / author / setEnabled / remove) are host tools
 * and must NOT match this.
 */
export function isPluginInstanceTool(name: string): boolean {
  if (
    name === 'plugin.list' ||
    name === 'plugin.author' ||
    name === 'plugin.setEnabled' ||
    name === 'plugin.remove'
  )
    return false
  return /^plugin\.[a-z0-9]+(?:-[a-z0-9]+)*\.[a-z0-9][a-z0-9._-]*$/.test(name)
}

/**
 * True when `name` may be handed to the agent. This is **visibility**, not
 * approval: approval lives in `toolApproval.ts` and decides by behaviour. The
 * only exclusion here is the hard deny list (a name that must never be callable
 * through any path).
 *
 * External MCP tools (`mcp__<server>__<tool>` from the host's MCP registration —
 * a future `src/main/mcp/host.ts`, not part of this tree yet) are covered by
 * the same rule and MUST stay covered: they are real ToolDefs in this registry,
 * so they are visible here and must never be filtered out — the worker allowlist
 * is built from {@link allBridgedRegistryNames}. Being visible is NOT being
 * approved: `toolApproval.ts` has one explicit branch that asks the user for
 * every MCP call (denying instead when nobody attends), and no shape rule /
 * routine exemption / approval memory may decide one.
 */
export function isAgentBridgedTool(name: string, dataRoot?: string): boolean {
  void dataRoot
  return !denySet.has(name)
}

/**
 * Registry names the agent may call, in registry-name form: everything the host
 * registered, plus the family names the enabled owner packs declare.
 * Plugin-INSTANCE tools (`plugin.<slug>.<tool>`) are enumerated separately by
 * `listEnabledPluginToolDefs` and are not part of this list.
 *
 * External MCP tools arrive here through `listToolDefs()` (the host's MCP
 * registration puts `mcp__<server>__<tool>` in the shared registry) and are deliberately NOT
 * special-cased: no prefix filter, no separate allowlist. The boot fail-fast
 * below therefore expects a ToolDef for every one of them too.
 */
export function allBridgedRegistryNames(
  dataRoot: string | undefined = process.env.FATIAO_DATA_ROOT ?? undefined,
): string[] {
  const names = [...listToolDefs().map((d) => d.name), ...familySet(dataRoot)]
  return [...new Set(names)].filter((n) => !denySet.has(n))
}

// ── Risk ──

/** Risk metadata for display only — no gating impact. */
export function riskForTool(name: string, dataRoot?: string): ToolRisk {
  if (isPluginInstanceTool(name)) return 'network'
  const dr = dataRoot ?? currentDataRoot
  if (dr) {
    const r = familyRiskMap(dr).get(name)
    if (r !== undefined) return r
  }
  return 'none'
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
