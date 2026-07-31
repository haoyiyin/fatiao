import { defineTool, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { invokeTool, listToolDefs } from "../tools/registry";
import { CORE_TOOL_NAMES } from "../tools/adapters";
import { parametersForRegistry } from "./toolTypebox";

/**
 * OpenAI/compatible function.name must match ^[a-zA-Z0-9_-]+$.
 * Registry keeps dotted product ids (mouse.moveTo); API sees mouse_moveTo.
 */
export function toApiToolName(registryName: string): string {
  return registryName.replace(/\./g, "_");
}

/** Reverse of {@link toApiToolName}. All CORE tools have exactly one category.action dot. */
export function fromApiToolName(apiName: string): string {
  if (apiName.includes(".")) return apiName; // already registry form
  return apiName.replace(/_/, ".");
}

function bridgeTool(def: { name: string; description: string }) {
  const apiName = toApiToolName(def.name);
  return defineTool({
    name: apiName,
    label: def.name,
    description: def.description,
    parameters: parametersForRegistry(def.name),
    async execute(_toolCallId, params, _signal) {
      const observation = await invokeTool(def.name, params);
      if (!observation.ok) {
        throw new Error(observation.message ?? "tool failed");
      }
      const text =
        observation.value !== undefined
          ? JSON.stringify(observation.value)
          : "ok";
      // details surfaces as tool_end.result for renderer (workflow bind needs .id)
      return {
        content: [{ type: "text" as const, text }],
        details: observation.value,
      };
    },
  });
}

/**
 * Register all fatiao CORE_TOOLS as pi agent tools.
 *
 * Must be called after {@link registerCoreTools} populates the tool registry.
 */
export function fatiaoToolsExtension(pi: ExtensionAPI): void {
  const defs = listToolDefs();
  for (const def of defs) {
    pi.registerTool(bridgeTool(def));
  }
}

export { CORE_TOOL_NAMES } from "../tools/adapters";

/** API-safe names registered with pi / setActiveToolsByName / sandbox worker. */
export function listBridgedToolNames(): string[] {
  return listToolDefs().map((d) => toApiToolName(d.name));
}

/** Self-check: count of tools that would be bridged. */
export function buildFatiaoPiToolsCount(): number {
  return listToolDefs().length;
}
