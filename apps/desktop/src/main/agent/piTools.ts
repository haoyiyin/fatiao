import { Type } from "typebox";
import { defineTool, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { invokeTool, listToolDefs } from "../tools/registry";
import { CORE_TOOL_NAMES } from "../tools/adapters";

// ponytail: loose TypeBox schema for model; Zod validates on invokeTool.
// Upgrade path: convert Zod schemas to TypeBox per-tool if tighter model
// awareness is needed.
const looseParams = Type.Object({}, { additionalProperties: true });

function bridgeTool(def: { name: string; description: string }) {
  return defineTool({
    name: def.name,
    label: def.name,
    description: def.description,
    parameters: looseParams,
    async execute(_toolCallId, params, _signal) {
      const observation = await invokeTool(def.name, params);
      if (observation.ok) {
        const text =
          observation.value !== undefined
            ? JSON.stringify(observation.value)
            : "ok";
        return {
          content: [{ type: "text" as const, text }],
          details: undefined,
        };
      }
      return {
        content: [
          { type: "text" as const, text: `Error: ${observation.message}` },
        ],
        details: undefined,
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

export function listBridgedToolNames(): string[] {
  return [...CORE_TOOL_NAMES];
}

/** Self-check: count of tools that would be bridged. */
export function buildFatiaoPiToolsCount(): number {
  return listToolDefs().length;
}
