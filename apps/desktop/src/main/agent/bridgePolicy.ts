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
import type { ToolRisk } from './types'
import type { SandboxMode } from '@fatiao/shared'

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
  'action.get',
  'app.openPath',
  'app.start',
  'app.openUrl',
  'clipboard.get',
  'clipboard.set',
  'window.getState',
  'window.getTitle',
  'window.getClientRect',
  'window.find',
  'window.getMousePointWindow',
  'window.isBind',
  'system.beep',
  'vision.capture',
  'vision.getColor',
  'vision.findPic',
  'vision.findColor',
  'vision.cmpColor',
  'web.fetch',
  'web.search',
  'browser.open',
  'browser.navigate',
  'browser.read',
  'browser.screenshot',
  'browser.getState',
  'file.search',
  'file.grep',
  'office.get',
  'office.view',
  'knowledge.search',
  'skill.installGithub',
  'skill.list',
  'skill.setEnabled',
] as const

/** Stage-2: mutators — need user approval. */
export const STAGE2_GATED_TOOLS = [
  'action.apply',
  'action.run',
  'window.bind',
  'window.unbind',
  'window.setState',
  'window.setPos',
  'window.setSize',
  'window.setClientSize',
  'window.setTitle',
  'window.setTransparent',
  'window.clickClient',
  'vision.clickPic',
  'browser.back',
  'browser.forward',
  'browser.reload',
  'browser.click',
  'browser.type',
  'office.create',
  'office.set',
  'office.add',
  'office.remove',
  'office.batch',
] as const

/** Stage-3: input injectors — need user approval. */
export const STAGE3_GATED_TOOLS = [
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
] as const

// ── Helpers ──

const denySet = new Set<string>(AGENT_BRIDGE_DENY)

const stage1Set = new Set<string>(STAGE1_FREE_TOOLS)
const stage2Set = new Set<string>(STAGE2_GATED_TOOLS)
const stage3Set = new Set<string>(STAGE3_GATED_TOOLS)

const allBridged = new Set<string>([...stage1Set, ...stage2Set, ...stage3Set])

/**
 * Stage-1 tools that mutate state (disk / desktop) — denied under read-only
 * even though they are free under workspace-write+ (P2.2, user decision:
 * read-only rejects desktop mutators outright).
 */
const READ_ONLY_EXTRA_DENY = new Set(['skill.installGithub', 'clipboard.set', 'vision.capture'])

export function isReadOnlyExtraDenied(name: string): boolean {
  return READ_ONLY_EXTRA_DENY.has(name)
}

/** Risk map: highest-significance risk per tool. */
const riskMap: Record<string, ToolRisk> = {}

for (const t of STAGE1_FREE_TOOLS) riskMap[t] = 'none'
for (const t of STAGE2_GATED_TOOLS) riskMap[t] = 'mutate'
riskMap['action.run'] = 'network' // executes arbitrary tool chain
for (const t of STAGE3_GATED_TOOLS) riskMap[t] = 'input'

// Override specific tools with more accurate risk
riskMap['app.openUrl'] = 'network'
riskMap['app.openPath'] = 'network'
riskMap['app.start'] = 'network'
riskMap['web.fetch'] = 'network'
riskMap['web.search'] = 'network'
riskMap['browser.open'] = 'network'
riskMap['browser.navigate'] = 'network'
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

export function isAgentBridgedTool(name: string): boolean {
  return allBridged.has(name) && !denySet.has(name)
}

export function requiresApproval(name: string): boolean {
  return stage2Set.has(name) || stage3Set.has(name)
}

/**
 * Mode-aware gate decision. denyList is intentionally NOT consulted here —
 * callers must check isDeniedTool first (process.kill never reaches this).
 */
export type ToolGateDecision = 'allow' | 'ask' | 'deny'

export function evaluateTool(name: string, sandboxMode: SandboxMode): ToolGateDecision {
  const gated = stage2Set.has(name) || stage3Set.has(name)
  const known = stage1Set.has(name) || gated
  // Fail closed: unlisted tool names never bridge (approval-bypass guard).
  if (!known) return 'deny'
  if (!gated) {
    // Free tools stay free except write-ish Stage-1 tools under read-only.
    return sandboxMode === 'read-only' && READ_ONLY_EXTRA_DENY.has(name) ? 'deny' : 'allow'
  }
  if (sandboxMode === 'read-only') return 'deny'
  return 'ask'
}

export function riskForTool(name: string): ToolRisk {
  return riskMap[name] ?? 'none'
}

export function allBridgedRegistryNames(): string[] {
  return [...allBridged].filter((n) => !denySet.has(n))
}
