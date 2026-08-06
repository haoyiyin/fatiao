/**
 * Agent bridge policy: tool allowlist stages, risk classification, and gating.
 *
 * Stage-1 (free):     read-only / safe desktop actions — no approval.
 * Stage-2 (mutators): window mutations, click helpers, mail.send — need approval.
 * Stage-3 (injectors): mouse.* / key.* — need approval.
 * Deny:              process.kill must NEVER be bridged.
 */

import type { ToolRisk } from './types'

export type { ToolRisk }

/** Hard deny — must never appear in any bridged list. */
export const AGENT_BRIDGE_DENY = ['process.kill'] as const

/** Stage-1: free tools (read-only / safe desktop open). */
export const STAGE1_FREE_TOOLS = [
  'workflow.get',
  'workflow.apply',
  'workflow.run',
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
] as const

/** Stage-2: mutators — need user approval. */
export const STAGE2_GATED_TOOLS = [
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
  'mail.send',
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

/** Risk map: highest-significance risk per tool. */
const riskMap: Record<string, ToolRisk> = {}

for (const t of STAGE1_FREE_TOOLS) riskMap[t] = 'none'
for (const t of STAGE2_GATED_TOOLS) riskMap[t] = 'mutate'
for (const t of STAGE3_GATED_TOOLS) riskMap[t] = 'input'

// Override specific tools with more accurate risk
riskMap['mail.send'] = 'network'
riskMap['app.openUrl'] = 'network'
riskMap['app.openPath'] = 'network'
riskMap['app.start'] = 'network'

export function isDeniedTool(name: string): boolean {
  return denySet.has(name)
}

export function isAgentBridgedTool(name: string): boolean {
  return allBridged.has(name) && !denySet.has(name)
}

export function requiresApproval(name: string): boolean {
  return stage2Set.has(name) || stage3Set.has(name)
}

export function riskForTool(name: string): ToolRisk {
  return riskMap[name] ?? 'none'
}

export function allBridgedRegistryNames(): string[] {
  return [...allBridged].filter((n) => !denySet.has(n))
}
