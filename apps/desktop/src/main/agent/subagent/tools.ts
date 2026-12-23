// subagent/tools.ts — tool metadata + re-exports for the host subagent
// extension (issue #117).

import {
  AgentParamsSchema,
  GetResultParamsSchema,
  SteerParamsSchema,
  SUBAGENT_SPAWN_TOOL_NAME,
  SUBAGENT_RESULT_TOOL_NAME,
  SUBAGENT_STEER_TOOL_NAME,
  SUBAGENT_TOOL_NAMES,
  isSubagentToolName,
} from './runtime'
import {
  HostSubagentSessionRegistry,
  createHostSubagentExtension,
  type HostSubagentExtensionOptions,
} from './manager'

export {
  HostSubagentSessionRegistry,
  createHostSubagentExtension,
  type HostSubagentExtensionOptions,
}

export {
  AgentParamsSchema,
  GetResultParamsSchema,
  SteerParamsSchema,
  SUBAGENT_SPAWN_TOOL_NAME,
  SUBAGENT_RESULT_TOOL_NAME,
  SUBAGENT_STEER_TOOL_NAME,
  SUBAGENT_TOOL_NAMES,
  isSubagentToolName,
}

export function createHostSubagentTools(
  registry: HostSubagentSessionRegistry = new HostSubagentSessionRegistry(),
  opts: HostSubagentExtensionOptions = {},
) {
  const ctx = { ...opts, registry }
  const ext = createHostSubagentExtension(ctx)
  const tools: unknown[] = []
  ext({
    registerTool: (t: unknown) => tools.push(t),
    on: () => {},
  })
  return tools
}

export async function executeSubagentSpawn(
  registry: HostSubagentSessionRegistry,
  args: unknown,
  toolCtx?: unknown,
  ctx?: unknown,
): Promise<string> {
  return registry.spawnTool(args, toolCtx, ctx)
}

export async function executeSubagentResult(
  registry: HostSubagentSessionRegistry,
  args: unknown,
  toolCtx?: unknown,
  ctx?: unknown,
): Promise<string> {
  return registry.resultTool(args, toolCtx, ctx)
}

export async function executeSubagentSteer(
  registry: HostSubagentSessionRegistry,
  args: unknown,
  toolCtx?: unknown,
  ctx?: unknown,
): Promise<string> {
  return registry.steerTool(args, toolCtx, ctx)
}
