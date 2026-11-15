import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { invokeTool, listToolDefs } from "../tools/registry";
import { parametersForRegistry } from "./toolTypebox";
import { checkCircuit, recordResult, argsKeyOf } from "./toolCircuitBreaker";
import { getCurrentAgentSessionId, getCurrentAgentRunId } from "./runContext";
import {
  isDeniedTool,
  isAgentBridgedTool,
  allBridgedRegistryNames,
  resolveSessionCaptureFile,
} from "./bridgePolicy";
import { listEnabledPluginToolDefs, invokePluginTool } from "../pluginRuntime";
import { MCP_TOOL_NAME_PREFIX } from "./toolApproval";
import { FatiaoErrorMessageZh } from "@fatiao/shared";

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

type DefineTool = typeof import("@earendil-works/pi-coding-agent")["defineTool"];

// Phase 1 peel: pi is ESM-only (require() throws ERR_REQUIRE_ESM). Preload at
// module init so bridgeTool/bridgePluginTool stay sync — ExtensionAPI factory
// fatiaoToolsExtension must remain sync for pi's extensionFactories contract.
// By the time factories run, createRunModelRuntime has awaited the same module.
let defineToolImpl: DefineTool | null = null;
void import("@earendil-works/pi-coding-agent").then((m) => {
  defineToolImpl = m.defineTool;
});

function getDefineTool(): DefineTool {
  if (!defineToolImpl) {
    throw new Error(
      "pi-coding-agent not loaded yet — fatiaoToolsExtension ran before module init",
    );
  }
  return defineToolImpl;
}

function bridgePluginTool(def: {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  seat?: 'host' | 'agent';
  promptSnippet?: string;
  promptGuidelines?: string[];
}) {
  const apiName = toApiToolName(def.name);
  const dataRoot = process.env.FATIAO_DATA_ROOT ?? undefined;
  return getDefineTool()({
    name: apiName,
    label: def.name,
    description: def.description,
    parameters: def.parameters,
    ...(def.promptSnippet !== undefined ? { promptSnippet: def.promptSnippet } : {}),
    ...(def.promptGuidelines !== undefined ? { promptGuidelines: def.promptGuidelines } : {}),
    async execute(_toolCallId, params, signal) {
      // P0.2 circuit breaker: check before invoking (args-scoped: a corrected retry is allowed).
      const sid = getCurrentAgentSessionId();
      const rid = getCurrentAgentRunId();
      const cbArgs = argsKeyOf(params);
      if (sid && rid) {
        const check = checkCircuit(sid, rid, def.name, cbArgs);
        if (!check.allowed) {
          throw new Error(check.message!);
        }
      }

      const session = sid ? { id: sid, runId: rid ?? undefined, ...(signal ? { signal } : {}) } : undefined
      const observation = await invokePluginTool(dataRoot ?? '', def.name, params, session);
      const failMsg = observation.ok ? undefined : observation.message

      // Record result for circuit breaker.
      if (sid && rid) {
        recordResult(sid, rid, def.name, observation.ok, failMsg, cbArgs);
      }

      if (!observation.ok) {
        throw new Error(failMsg ?? "tool failed");
      }
      // Agent-seat tools already have their result normalized by
      // invokePluginTool (string verbatim / 'ok' / JSON) — render it as-is so a
      // pack-authored string is not JSON-encoded a second time. Host-seat tools
      // keep today's JSON.stringify wrapper.
      const text =
        def.seat === 'agent'
          ? typeof observation.value === 'string'
            ? observation.value
            : JSON.stringify(observation.value ?? 'ok')
          : observation.value !== undefined
            ? JSON.stringify(observation.value)
            : "ok";
      // details surfaces as tool_end.result for renderer (actions/artifacts need .id)
      return {
        content: [{ type: "text" as const, text }],
        details: observation.value,
      };
    },
  });
}

function bridgeTool(def: { name: string; description: string }) {
  const apiName = toApiToolName(def.name);
  const dataRoot = process.env.FATIAO_DATA_ROOT ?? undefined;
  return getDefineTool()({
    name: apiName,
    label: def.name,
    description: def.description,
    parameters: parametersForRegistry(def.name),
    async execute(_toolCallId, params, signal) {
      // P0.2 circuit breaker: check before invoking (args-scoped: a corrected retry is allowed).
      const sid = getCurrentAgentSessionId();
      const rid = getCurrentAgentRunId();
      const cbArgs = argsKeyOf(params);
      if (sid && rid) {
        const check = checkCircuit(sid, rid, def.name, cbArgs);
        if (!check.allowed) {
          throw new Error(check.message!);
        }
      }

      // vision.capture writes under dataRoot; rewrite relative file to the
      // session cwd so the agent can read it back with its builtin read/bash.
      if (def.name === "vision.capture") {
        const p = params as Record<string, unknown> | undefined;
        if (p && typeof p.file === "string") {
          const sid = getCurrentAgentSessionId() ?? undefined;
          p.file = resolveSessionCaptureFile(
            p.file,
            sid,
            process.env["FATIAO_DATA_ROOT"] ?? "",
          );
        }
      }

      // pi's per-run abort signal (agent.signal) reaches builtin tool executes;
      // forwarding it lets signal-aware executors stop on session abort instead
      // of outliving the run. Same ctx shape the sandbox bridge uses.
      const invokeCtx =
        rid || signal
          ? { ...(rid ? { runId: rid } : {}), ...(signal ? { signal } : {}) }
          : undefined
      const observation = await invokeTool(def.name, params, invokeCtx);

      // Record result for circuit breaker.
      if (sid && rid) {
        recordResult(sid, rid, def.name, observation.ok, observation.ok ? undefined : observation.message, cbArgs);
      }

      if (!observation.ok) {
        throw new Error(observation.message ?? "tool failed");
      }
      const text =
        observation.value !== undefined
          ? JSON.stringify(observation.value)
          : "ok";
      // details surfaces as tool_end.result for renderer (actions/artifacts need .id)
      return {
        content: [{ type: "text" as const, text }],
        details: observation.value,
      };
    },
  });
}

/**
 * Registry names the pi agent may call (Stage-1 + Stage-2 + Stage-3 allowlist).
 * Hard denylist: process.kill must never appear here.
 * Computed at module load from the current dataRoot (koffi family included
 * only when the windowsOps capability is on).
 */
export const AGENT_BRIDGED_REGISTRY_NAMES = allBridgedRegistryNames(
  process.env.FATIAO_DATA_ROOT ?? undefined,
)

/**
 * Register Fatiao tools with pi agent.
 * Core registry tools: Stage-1 free, unknown tools denied by bridge policy;
 * plugin instance tools are allowed when declared. koffi family is gated by the windowsOps
 * capability. process.kill is denied — never bridged.
 *
 * Must be called after {@link registerCoreTools}.
 */
export function fatiaoToolsExtension(pi: ExtensionAPI): void {
  const dataRoot = process.env.FATIAO_DATA_ROOT ?? undefined;
  for (const def of listToolDefs()) {
    if (isDeniedTool(def.name)) continue
    if (!isAgentBridgedTool(def.name, dataRoot)) continue
    pi.registerTool(bridgeTool(def))
  }

  if (!dataRoot) return
  for (const def of listEnabledPluginToolDefs(dataRoot)) {
    pi.registerTool(bridgePluginTool(def))
  }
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

/** Self-check: count of tools that would be bridged. */
export function buildFatiaoPiToolsCount(): number {
  return allBridgedRegistryNames(process.env.FATIAO_DATA_ROOT ?? undefined).length
}

// ponytail: CORE_TOOLS re-export kept for external consumers that import from piTools.
export { CORE_TOOL_NAMES } from "../tools/adapters";
