/**
 * Shared deny list for tools that must NEVER be executable through
 * workflows, actions, or any indirect invocation path.
 *
 * Invariant: process.kill 永不桥通过 workflow/action 调用链。
 */

export const DENIED_TOOL_NAMES = ['process.kill'] as const

const _denied = new Set<string>(DENIED_TOOL_NAMES)

export function isDeniedToolName(name: string): boolean {
  return _denied.has(name)
}
