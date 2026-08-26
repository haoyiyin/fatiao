import type { ExtensionAPI } from '@earendil-works/pi-coding-agent'
import {
  AGENT_TOOL_NAME,
  GET_SUBAGENT_RESULT_TOOL_NAME,
  STEER_SUBAGENT_TOOL_NAME,
  AgentParamsSchema,
  GetResultParamsSchema,
  SteerParamsSchema,
  isSubagentToolName,
  friendlySubagentError,
} from './types'
import { getSubagentManager, getCurrentSubagentSessionId } from './subagentStore'

export {
  AGENT_TOOL_NAME,
  GET_SUBAGENT_RESULT_TOOL_NAME,
  STEER_SUBAGENT_TOOL_NAME,
  isSubagentToolName,
}

type DefineTool = typeof import("@earendil-works/pi-coding-agent")["defineTool"];

// Phase 1 peel: pi is ESM-only (require() throws ERR_REQUIRE_ESM). Preload at
// module init so registerSubagentTools stays sync — extension factories must
// remain sync for pi's extensionFactories contract.
let defineToolImpl: DefineTool | null = null;
void import("@earendil-works/pi-coding-agent").then((m) => {
  defineToolImpl = m.defineTool;
});

function getDefineTool(): DefineTool {
  if (!defineToolImpl) {
    throw new Error(
      "pi-coding-agent not loaded yet — subagentExtension ran before module init",
    );
  }
  return defineToolImpl;
}

export {
  beginSubagentRunContext,
  endSubagentRunContext,
  runWithSubagentContext,
  clearSubagentSession,
  cancelAllSubagents,
  cancelAndDrainSubagents,
} from './subagentStore'

function textResult(text: string, details?: unknown) {
  return {
    content: [{ type: 'text' as const, text }],
    details,
  }
}

function errorResult(message: string) {
  return textResult(`Error: ${message}`, { error: message })
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

function minLengthError(field: string): string {
  return `${field} must be a non-empty string`
}

export async function executeAgent(params: unknown, sessionId?: string | null) {
  const manager = getSubagentManager(sessionId ?? getCurrentSubagentSessionId())
  if (!manager) return errorResult('no active subagent run context')
  const p = (isRecord(params) ? params : {}) as {
    name?: unknown
    prompt?: unknown
    description?: unknown
    run_in_background?: unknown
  }
  if (typeof p.name !== 'string' || p.name.length === 0) {
    return errorResult(minLengthError('name'))
  }
  if (typeof p.prompt !== 'string' || p.prompt.length === 0) {
    return errorResult(minLengthError('prompt'))
  }
  if (typeof p.description !== 'string' || p.description.length === 0) {
    return errorResult(minLengthError('description'))
  }
  try {
    const bg = p.run_in_background !== false
    const spawned = manager.spawnWithPrompt({
      name: p.name,
      prompt: p.prompt,
      description: p.description,
      runInBackground: bg,
    })
    if (!bg && spawned.done) {
      const final = await spawned.done
      const err = friendlySubagentError(final.error)
      const view = { ...final, ...(err ? { error: err } : { error: undefined }) }
      return textResult(
        JSON.stringify({
          agent_id: view.id,
          name: view.name,
          status: view.status,
          text: view.text,
          error: view.error,
        }),
        view,
      )
    }
    return textResult(
      JSON.stringify({
        agent_id: spawned.agent_id,
        name: spawned.name,
        status: spawned.status,
      }),
      spawned,
    )
  } catch (err) {
    return errorResult(err instanceof Error ? err.message : String(err))
  }
}

export async function executeGetResult(params: unknown, sessionId?: string | null) {
  const manager = getSubagentManager(sessionId ?? getCurrentSubagentSessionId())
  if (!manager) return errorResult('no active subagent run context')
  const p = (isRecord(params) ? params : {}) as { agent_id?: unknown; wait?: unknown }
  if (typeof p.agent_id !== 'string' || p.agent_id.length === 0) {
    return errorResult(minLengthError('agent_id'))
  }
  try {
    const raw = await manager.getResult(p.agent_id, !!p.wait)
    const err = friendlySubagentError(raw.error)
    const view = { ...raw, ...(err !== undefined ? { error: err } : {}) }
    return textResult(JSON.stringify(view), view)
  } catch (err) {
    return errorResult(err instanceof Error ? err.message : String(err))
  }
}

export async function executeSteer(params: unknown, sessionId?: string | null) {
  const manager = getSubagentManager(sessionId ?? getCurrentSubagentSessionId())
  if (!manager) return errorResult('no active subagent run context')
  const p = (isRecord(params) ? params : {}) as { agent_id?: unknown; message?: unknown }
  if (typeof p.agent_id !== 'string' || p.agent_id.length === 0) {
    return errorResult(minLengthError('agent_id'))
  }
  if (typeof p.message !== 'string' || p.message.length === 0) {
    return errorResult(minLengthError('message'))
  }
  try {
    await manager.steer(p.agent_id, p.message)
    return textResult(JSON.stringify({ ok: true, agent_id: p.agent_id }), { ok: true })
  } catch (err) {
    return errorResult(err instanceof Error ? err.message : String(err))
  }
}

export function registerSubagentTools(pi: ExtensionAPI): void {
  const defineTool = getDefineTool()
  pi.registerTool(
    defineTool({
      name: AGENT_TOOL_NAME,
      label: 'Agent',
      description:
        'Spawn a subagent for a focused subtask. Prefer parallel background spawns for independent work. name = personified nickname from the subtask (e.g. research→小研/Scout); description = short 3–5 word label; prompt = full brief. Returns agent_id immediately when run_in_background (default true). If the system prompt lists 用户预设小助理 (preset subagents), prefer dispatching a matching preset over creating a new subagent; create ad-hoc only when no preset fits the subtask.',
      promptSnippet: 'Spawn parallel subagents for independent subtasks',
      promptGuidelines: [
        'Split independent work into multiple Agent calls with run_in_background true',
        'name: personified nickname matching user language and the subtask role',
        'description is a short UI label (3–5 words)',
        'Join results with get_subagent_result (wait true when needed)',
        'Do not nest Agent inside a subagent (depth 1)',
        'Prefer a matching 用户预设小助理 preset when the prompt lists one; else create ad-hoc',
      ],
      parameters: AgentParamsSchema,
      async execute(_id, params) {
        return executeAgent(params, getCurrentSubagentSessionId())
      },
    }),
  )

  pi.registerTool(
    defineTool({
      name: GET_SUBAGENT_RESULT_TOOL_NAME,
      label: 'Get subagent result',
      description:
        'Get status/output of a subagent. Set wait=true to block until queued or running agents finish.',
      parameters: GetResultParamsSchema,
      async execute(_id, params) {
        return executeGetResult(params, getCurrentSubagentSessionId())
      },
    }),
  )

  pi.registerTool(
    defineTool({
      name: STEER_SUBAGENT_TOOL_NAME,
      label: 'Steer subagent',
      description: 'Inject a mid-run message into a still-running subagent to redirect work.',
      parameters: SteerParamsSchema,
      async execute(_id, params) {
        return executeSteer(params, getCurrentSubagentSessionId())
      },
    }),
  )
}

export function subagentExtension(pi: ExtensionAPI): void {
  registerSubagentTools(pi)
}
