// askAffordance — which ask-user tool the model can actually call.
//
// Issue #117: ask is host-owned now. The native `ask_question` tool is always
// registered by the host, so no enabled plugin pack is required. The legacy
// alias names remain supported by hostAskTool (`ASK_QUESTION_LEGACY_NAMES`).

export const ASK_AFFORDANCE_TOOL_NAME = 'ask_question'

/**
 * Resolve the model-facing ask tool name. The native tool is built-in, so this
 * is always `ask_question` regardless of dataRoot or installed packs. Kept as a
 * function (and in this module) for callers of the pre-#117 contract.
 */
export function resolveAskToolName(dataRoot: string | undefined): string {
  void dataRoot
  return ASK_AFFORDANCE_TOOL_NAME
}
