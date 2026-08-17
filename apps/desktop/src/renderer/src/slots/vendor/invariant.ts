/**
 * Local assert helper for vendored ui-slots.
 * Replaces @deepseek-ai/dsh-invariants — no cordis, no @deepseek-ai.
 */

export function invariant(cond: unknown, message: string): asserts cond {
  if (!cond) throw new Error(message)
}
