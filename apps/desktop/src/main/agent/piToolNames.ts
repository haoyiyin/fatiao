import { allBridgedRegistryNames } from './bridgePolicy'
import { listEnabledPluginToolDefs } from '../pluginRuntime'
import { MCP_TOOL_NAME_PREFIX } from './toolApproval'

/**
 * Model-facing tool names contributed by hook-heavy factory packs (PORT B).
 *
 * The host composes each run's active-tool list (pi `setActiveToolNames`) and
 * needs the NAMES those packs register through their extension.js — never
 * their implementation. Keep these in sync with each pack (the pack owns the
 * tool body; this file is the name contract only).
 *
 * Agent-seat tools (todo / ask / subagent) are declared in each pack's
 * `tools.json` and their API names are derived from the specs
 * (pluginRuntime.listAgentSeatToolApiNames / listAgentSeatSilentApiNames) — do
 * NOT add name constants for them here.
 *
 * Implementation lives in:
 *   memory / memory_search / session_search → resources/plugins/memory/extension.js
 *   harness_list / harness_get / harness_upsert / harness_remove / harness_refine /
 *   harness_rollback / skill_author → resources/plugins/evolution/extension.js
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

/**
 * External MCP tool names: `mcp__<server>__<tool>`, built at runtime by pi-mcp's
 * `createMcpToolName` (pi-mcp is not a dependency of this repo yet — the names
 * arrive from the host's MCP registration). Such a name is ALREADY the registry id
 * AND already provider-safe, so both mappings below pass it through UNTOUCHED.
 * Rewriting it is not cosmetic: `fromApiToolName('mcp__a__b')` returned
 * `mcp._a__b`, the sandbox worker then looked up a registry entry that does not
 * exist, and the reverse map stopped being a function inverse.
 *
 * The prefix itself is owned by `toolApproval.ts` (the approval side needs it
 * too); importing it here keeps the naming side and the policy side from drifting.
 * This is the NAMING side of that check; `toolApproval.isExternalMcpTool` is the
 * approval side, and the selfcheck pins that the two agree.
 */
export function isMcpToolName(name: string): boolean {
  return (
    typeof name === "string" &&
    name.startsWith(MCP_TOOL_NAME_PREFIX) &&
    name.length > MCP_TOOL_NAME_PREFIX.length
  );
}

/**
 * OpenAI/compatible function.name must match ^[a-zA-Z0-9_-]+$.
 * Registry keeps dotted product ids (mouse.moveTo); API sees mouse_moveTo.
 */
export function toApiToolName(registryName: string): string {
  // MCP names are already API-safe and dot-free; a `.`→`_` rewrite would break
  // the round trip below (and the registry lookup that depends on it).
  if (isMcpToolName(registryName)) return registryName;
  return registryName.replace(/\./g, "_");
}

/** Reverse of {@link toApiToolName}. All CORE tools have exactly one category.action dot. */
export function fromApiToolName(apiName: string): string {
  // External MCP tools are their own registry id — never `mcp.<server>__<tool>`,
  // never `plugin.<slug>.<tool>`. Verbatim, or the worker/sandbox call path
  // (hostRunner/workerHost → parametersForRegistry) cannot resolve the ToolDef.
  if (isMcpToolName(apiName)) return apiName;
  if (apiName.includes(".")) return apiName; // already registry form
  if (apiName.startsWith("plugin_")) {
    const rest = apiName.slice("plugin_".length)
    const i = rest.indexOf("_")
    if (i > 0) {
      const slug = rest.slice(0, i)
      const tool = rest.slice(i + 1)
      if (slug && tool && !slug.includes("_")) return `plugin.${slug}.${tool}`
    }
  }
  return apiName.replace(/_/, ".");
}

/**
 * API-safe names registered with pi / setActiveToolsByName / sandbox worker.
 *
 * External MCP tools (`mcp__<server>__<tool>`) are ordinary entries of the same
 * registry (the host's MCP registration puts them there), so they are included here — and in
 * `allBridgedRegistryNames` / `assertBridgedRegistryComplete` — like any other
 * host tool. Nothing may filter them out: the worker's allowlist and
 * `parametersForRegistry` are keyed by these exact names.
 */
export function listBridgedToolNames(): string[] {
  const dataRoot = process.env.FATIAO_DATA_ROOT ?? undefined;
  const instance = dataRoot ? listEnabledPluginToolDefs(dataRoot).map((d) => d.name) : [];
  return [...allBridgedRegistryNames(dataRoot), ...instance].map(toApiToolName)
}
