/**
 * Model-facing tool names contributed by factory packs.
 *
 * The host composes each run's active-tool list (pi `setActiveToolsByName`) and
 * marks HITL tools silent, so it needs the NAMES a pack's pi-extension.js
 * registers — never their implementation. Keep these in sync with each pack
 * (the pack owns the tool body; this file is the name contract only).
 *
 * Implementation lives in:
 *   ask_user_question → resources/plugins/ask/pi-extension.js
 *   todo → resources/plugins/todo/pi-extension.js
 *   memory / memory_search / session_search → resources/plugins/memory/pi-extension.js
 *   Agent / get_subagent_result / steer_subagent → resources/plugins/subagent/pi-extension.js
 *   harness_list / harness_get / harness_upsert / harness_remove / harness_refine /
 *   harness_rollback / skill_author → resources/plugins/evolution/pi-extension.js
 */
export const ASK_USER_QUESTION_TOOL_NAME = 'ask_user_question'

/** Parent-only memory surface (the pack owns the store and the learn hooks). */
export const MEMORY_TOOL_NAMES = ['memory', 'memory_search', 'session_search'] as const

/** Native todo tool (resources/plugins/todo/pi-extension.js). */
export const TODO_TOOL_NAME = 'todo'

/** Parent-only subagent trio (depth=1 children never receive them). */
export const AGENT_TOOL_NAME = 'Agent'
export const GET_SUBAGENT_RESULT_TOOL_NAME = 'get_subagent_result'
export const STEER_SUBAGENT_TOOL_NAME = 'steer_subagent'

const SUBAGENT_TOOL_NAME_SET = new Set<string>([
  AGENT_TOOL_NAME,
  GET_SUBAGENT_RESULT_TOOL_NAME,
  STEER_SUBAGENT_TOOL_NAME,
])

/** True for the subagent trio — those rows are rendered by the subagent panel, not as tool rows. */
export function isSubagentToolName(name: string): boolean {
  return SUBAGENT_TOOL_NAME_SET.has(name)
}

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
