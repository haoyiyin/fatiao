// subagent/pi-extension.js — the pack owns the whole subagent runtime (PORT C).
//
// The engine + preset policy live in ./subagentRuntime.js (faithful port of
// apps/desktop/src/main/agent/subagent/{types,SubagentManager,subagentPolicy}).
// This file is the pi-facing surface: it registers Agent / get_subagent_result /
// steer_subagent, contributes the preset appendix via before_agent_start, and
// drains children on agent_settled.
//
// Running in BOTH seats (Electron main and the sandboxed agent worker): the api
// shape is identical there, so this file imports only the sibling runtime module
// — never host modules. Children are spawned through api.createChildSession,
// which the host supplies with the same { abort, dispose, steer, done } contract
// as runChildSession; this pack never constructs a pi session itself.
//
// Run context: the host calls createPiExtensions(api) once per RUN (for a
// resident session the returned factories are not re-registered, but this call
// still happens), so calling it registers the run's api. Tools and the
// agent_settled hook resolve the CURRENT manager by sessionId at call time —
// never a stale run's emit/createChildSession closure.

import {
  AGENT_TOOL_NAME,
  GET_SUBAGENT_RESULT_TOOL_NAME,
  STEER_SUBAGENT_TOOL_NAME,
  AgentParamsSchema,
  GetResultParamsSchema,
  SteerParamsSchema,
  SubagentManager,
  formatPresetsForPrompt,
  friendlySubagentError,
  presetsFromConfig,
  resolveMaxConcurrent,
} from './subagentRuntime.js'

// Re-export the runtime surface so consumers (and the pack selfcheck) can keep
// importing everything from the pi-extension entry point.
export {
  AGENT_TOOL_NAME,
  GET_SUBAGENT_RESULT_TOOL_NAME,
  STEER_SUBAGENT_TOOL_NAME,
  SUBAGENT_TOOL_NAMES,
  TEXT_CAP,
  MAX_CONCURRENT,
  EMIT_THROTTLE_MS,
  SUBAGENT_STATE_FILE,
  AgentParamsSchema,
  GetResultParamsSchema,
  SteerParamsSchema,
  appendCapped,
  friendlySubagentError,
  resolveMaxConcurrent,
  parsePluginSubagentPresets,
  presetsFromConfig,
  formatPresetsForPrompt,
  isSubagentToolName,
  SubagentManager,
} from './subagentRuntime.js'

// ── Run registry (mirrors host subagentStore contexts + ALS fallback) ──
//
// One entry per session, replaced on every run (createPiExtensions runs per
// run). Tools and the agent_settled hook look the entry up by sessionId so a
// resident session never uses a stale run's api closures.

const sessions = new Map()

function getManager(sessionId) {
  // Explicit sessionId = strict lookup (host parity: no fallback when a session
  // is known). Single-context fallback only for a session-less call.
  if (sessionId) return sessions.get(sessionId)?.manager ?? null
  if (sessions.size === 1) {
    return [...sessions.values()][0].manager
  }
  return null
}

function readHostConfig(api) {
  if (!api || typeof api.hostCall !== 'function') return Promise.resolve({})
  let p
  try {
    p = api.hostCall('getPluginConfig', {})
  } catch {
    return Promise.resolve({})
  }
  return Promise.resolve(p)
    .then((cfg) => (cfg && typeof cfg === 'object' && !Array.isArray(cfg) ? cfg : {}))
    .catch(() => ({}))
}

async function resolveSessionCwd(api) {
  if (typeof api.cwd === 'string' && api.cwd) return api.cwd
  try {
    const dir = await api.hostCall('ensureSessionDir', { sessionId: api.sessionId })
    if (dir && typeof dir.absolutePath === 'string') return dir.absolutePath
  } catch {
    /* fall through — persistence is skipped without a cwd */
  }
  return ''
}

async function beginRunContext(api) {
  const sessionId = api.sessionId
  const config = await readHostConfig(api)
  const sessionCwd = await resolveSessionCwd(api)
  const prev = sessions.get(sessionId)
  const prevHadAgents = prev ? prev.manager.snapshot().length > 0 : false
  if (prev) prev.manager.cancelAll('superseded')

  const manager = new SubagentManager({
    parentSessionId: sessionId,
    parentRunId: null,
    sessionCwd,
    maxConcurrent: resolveMaxConcurrent(config),
    emit: (e) => {
      if (typeof api.emitEvent === 'function') api.emitEvent(e)
    },
    spawnChild: (req) => {
      if (typeof api.createChildSession !== 'function') {
        throw new Error('createChildSession not available in this run context')
      }
      return api.createChildSession(req)
    },
  })
  sessions.set(sessionId, { manager, api })
  // Wipe previous run's snapshot only if it actually had agents (host parity:
  // a cancelled run's records survive until the new run spawns its own).
  if (prevHadAgents && typeof api.emitEvent === 'function') {
    api.emitEvent({ sessionId, runId: null, kind: 'subagent', ts: Date.now(), agents: [] })
  }
  return manager
}

async function endRunContext(sessionId, reason = 'parent_end') {
  const entry = sessions.get(sessionId)
  if (!entry) return
  try {
    await entry.manager.cancelAndDrain(reason)
  } finally {
    sessions.delete(sessionId)
  }
}

/**
 * Cancel + drain EVERY active run manager in this process.
 * Host lifecycle hook (plugin disable/uninstall) via backend.js service
 * `cancelAndDrain`; also used by the sandbox worker's cancel_subagents frame.
 * Never throws: each manager drain is best-effort.
 */
export async function cancelAndDrainAll(reason = 'cancelled') {
  const entries = [...sessions.values()]
  sessions.clear()
  await Promise.allSettled(entries.map((e) => e.manager.cancelAndDrain(reason)))
}

/**
 * Drop one session's run context AND cancel its children (session delete).
 * Host parity with HEAD's `manager.cancelAll('session_delete')`: the session is
 * gone, so a still-running child has no owner left to report to — dropping the
 * map entry alone would leave the child's pi session alive and writing into a
 * workdir the host is about to delete.
 */
export function clearSession(sessionId) {
  if (typeof sessionId !== 'string' || !sessionId) return
  const entry = sessions.get(sessionId)
  sessions.delete(sessionId)
  if (entry) entry.manager.cancelAll('session_delete')
}

// ── Tool execution (ported from subagentTool.ts) ──

function textResult(text, details) {
  return { content: [{ type: 'text', text }], details }
}

function errorResult(message) {
  return textResult(`Error: ${message}`, { error: message })
}

function isRecord(v) {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

function minLengthError(field) {
  return `${field} must be a non-empty string`
}

export async function executeAgent(params, sessionId) {
  const manager = getManager(sessionId)
  if (!manager) return errorResult('no active subagent run context')
  const p = isRecord(params) ? params : {}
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

export async function executeGetResult(params, sessionId) {
  const manager = getManager(sessionId)
  if (!manager) return errorResult('no active subagent run context')
  const p = isRecord(params) ? params : {}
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

export async function executeSteer(params, sessionId) {
  const manager = getManager(sessionId)
  if (!manager) return errorResult('no active subagent run context')
  const p = isRecord(params) ? params : {}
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

// ── Tool registration (raw ToolDefinition objects: plain JSON schemas) ──

export function registerSubagentTools(pi, sessionId) {
  pi.registerTool({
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
    async execute(_toolCallId, params) {
      return executeAgent(params, sessionId)
    },
  })

  pi.registerTool({
    name: GET_SUBAGENT_RESULT_TOOL_NAME,
    label: 'Get subagent result',
    description:
      'Get status/output of a subagent. Set wait=true to block until queued or running agents finish.',
    parameters: GetResultParamsSchema,
    async execute(_toolCallId, params) {
      return executeGetResult(params, sessionId)
    },
  })

  pi.registerTool({
    name: STEER_SUBAGENT_TOOL_NAME,
    label: 'Steer subagent',
    description: 'Inject a mid-run message into a still-running subagent to redirect work.',
    parameters: SteerParamsSchema,
    async execute(_toolCallId, params) {
      return executeSteer(params, sessionId)
    },
  })
}

// ── Extension entry ──

export async function createPiExtensions(api) {
  const sessionId = typeof api.sessionId === 'string' && api.sessionId ? api.sessionId : null
  if (sessionId) {
    try {
      await beginRunContext(api)
    } catch (err) {
      // Config/cwd resolution must never disable the tools for a run.
      try {
        api.log('subagent run context init failed:', err instanceof Error ? err.message : String(err))
      } catch {
        /* ignore */
      }
    }
  }

  return {
    subagent: [
      (pi) => {
        registerSubagentTools(pi, sessionId)
        // Prompt contribution: own preset appendix (host no longer composes it).
        pi.on('before_agent_start', async (event) => {
          try {
            const config = await readHostConfig(api)
            const presets = presetsFromConfig(config)
            if (presets.length === 0) return undefined
            const base = event && typeof event.systemPrompt === 'string' ? event.systemPrompt : ''
            return { systemPrompt: base + formatPresetsForPrompt(presets) }
          } catch {
            return undefined
          }
        })
        // Parent run end (normal, error or abort): cancel + drain children, then
        // drop the run context so a later tool call fails closed (host parity:
        // cancelAndDrainSubagents + endSubagentRunContext in the run finally).
        pi.on('agent_settled', async () => {
          if (!sessionId) return
          try {
            await endRunContext(sessionId)
          } catch (err) {
            try {
              api.log('subagent drain failed:', err instanceof Error ? err.message : String(err))
            } catch {
              /* never throw into pi */
            }
          }
        })
      },
    ],
  }
}
