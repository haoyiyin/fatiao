/**
 * Model-facing tool names contributed by hook-heavy factory packs (PORT B).
 *
 * The host composes each run's active-tool list (pi `setActiveToolNames`) and
 * needs the NAMES those packs register through their pi-extension.js — never
 * their implementation. Keep these in sync with each pack (the pack owns the
 * tool body; this file is the name contract only).
 *
 * Agent-seat tools (todo / ask / subagent) are declared in each pack's
 * `tools.json` and their API names are derived from the specs
 * (pluginRuntime.listAgentSeatToolApiNames / listAgentSeatSilentApiNames) — do
 * NOT add name constants for them here.
 *
 * Implementation lives in:
 *   memory / memory_search / session_search → resources/plugins/memory/pi-extension.js
 *   harness_list / harness_get / harness_upsert / harness_remove / harness_refine /
 *   harness_rollback / skill_author → resources/plugins/evolution/pi-extension.js
 */

/** Parent-only memory surface (the pack owns the store and the learn hooks). */
export const MEMORY_TOOL_NAMES = ['memory', 'memory_search', 'session_search'] as const

/** Self-improvement surface (parent-only). */
export const HARNESS_TOOL_NAMES = [
  'harness_list',
  'harness_get',
  'harness_upsert',
  'harness_remove',
  'harness_refine',
  'harness_rollback',
  'skill_author',
] as const
