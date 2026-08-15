/**
 * Child AgentSession for fatiao subagents.
 * Depth=1: no Agent/ask_user/todo tools. Bridged desktop tools + read/bash/edit/write.
 */
import {
  createAgentSession,
  DefaultResourceLoader,
  SettingsManager,
  SessionManager,
  ModelRuntime,
  type AgentSessionEvent,
} from '@earendil-works/pi-coding-agent'
import type { Model } from '@earendil-works/pi-ai/compat'
import { mkdirSync } from 'fs'
import { homedir } from 'os'
import { join } from 'path'
import { agentDir as resolveAgentDir, authPath, modelsPath } from '../agentPaths'
import { createBashWithHardTimeout } from '../bashGuard'
import { wrapFileToolDefinitions } from '../sandboxToolGuards'
import { withAgentSessionId, getCurrentAgentRunId } from '../runContext'
import { requestApproval, getRunApproval } from '../approvalQueue'
import { riskForTool } from '../bridgePolicy'
import { ensureCustomProvidersRegistered } from '../modelAuth'
import { resolveLlmConfig } from '../llmConfig'
import { resolveModel } from '../resolveModel'

export type ChildSessionHandle = {
  abort: () => Promise<void>
  dispose: () => void
  steer: (message: string) => Promise<void>
  done: Promise<{ ok: boolean; text: string; error?: string }>
}

export type ChildSessionOpts = {
  agentId: string
  prompt: string
  name: string
  description: string
  sessionCwd: string
  model: Model<any>
  modelRuntime: ModelRuntime
  shellPath?: string
  signal: AbortSignal
  parentSessionId: string
  onTextDelta: (delta: string) => void
  onToolActivity: (toolName: string | undefined) => void
  /** Override tool wiring (sandbox worker). Default: host fatiaoTools + bash. */
  extensionFactories?: Array<(pi: any) => void>
  activeToolNames?: string[]
}

const CHILD_SYSTEM_PROMPT = `You are a focused subagent worker inside fatiao (发条).
Execute the assigned task thoroughly. Use tools as needed.
Do not ask the user questions. Do not spawn further subagents.
When done, state a concise final answer and stop calling tools.
Match the language of the task brief for user-visible text.`

function resolveDataRoot(): string {
  if (process.env['FATIAO_DATA_ROOT']) return process.env['FATIAO_DATA_ROOT']
  if (process.platform === 'win32') {
    return join(process.env['APPDATA'] || join(homedir(), 'AppData', 'Roaming'), 'Fatiao')
  }
  return join(homedir(), '.fatiao')
}

async function createChildModelRuntime(opts: Pick<ChildSessionOpts, 'model'>): Promise<{
  runtime: ModelRuntime
  model: Model<any>
}> {
  const dataRoot = resolveDataRoot()
  const rt = await ModelRuntime.create({
    authPath: authPath(dataRoot),
    modelsPath: modelsPath(dataRoot),
  })
  await ensureCustomProvidersRegistered(rt)

  const provider = opts.model.provider
  const modelId = opts.model.id
  const llm = resolveLlmConfig({ dataRoot })
  if (llm.apiKey) {
    await rt.setRuntimeApiKey(provider, llm.apiKey)
  } else if (!rt.hasConfiguredAuth(provider)) {
    throw new Error(`No credentials for ${provider}. Configure in Settings → Model.`)
  }

  const childModel = resolveModel(rt, provider, modelId)
  return { runtime: rt, model: childModel }
}

export async function runChildSession(opts: ChildSessionOpts): Promise<ChildSessionHandle> {
  // Isolate child workdir so parallel edit/write/bash do not stomp parent tree.
  // Parent sessionCwd is still reachable via relative paths if brief says so.
  const childDir = join(opts.sessionCwd, 'pi-subagents', opts.agentId)
  mkdirSync(childDir, { recursive: true })
  const workCwd = childDir

  const settingsManager = SettingsManager.inMemory({
    compaction: { enabled: true },
    retry: { enabled: true, maxRetries: 2 },
    ...(opts.shellPath ? { shellPath: opts.shellPath } : {}),
  })

  // P5.1: child file tools are constant full-access (same as parent worker).
  const fileTools = wrapFileToolDefinitions({ sandboxMode: 'danger-full-access', cwd: workCwd })
  const fileToolFactories: Array<(pi: any) => void> = [
    (pi: any) => pi.registerTool(fileTools.read),
    (pi: any) => pi.registerTool(fileTools.write),
    (pi: any) => pi.registerTool(fileTools.edit),
  ]

  // Default host path: dynamic import piTools so sandbox worker (which passes
  // extensionFactories) never loads koffi/registry via static import.
  let factories = opts.extensionFactories
  let activeTools = opts.activeToolNames
  if (!factories || !activeTools) {
    const { fatiaoToolsExtension, listBridgedToolNames } = await import('../piTools')
    // Step 5: in-proc child bash approval gate. Children run inside the parent's
    // in-proc run, where agentIpc sets currentRunId around the whole run, so the
    // parent runId resolves via getCurrentAgentRunId(); approval policy comes
    // from that run's approval queue context. No runId → no approve callback
    // (child bash passthrough, same open risk noted by the plan).
    const rid = getCurrentAgentRunId()
    const childApproval = rid ? getRunApproval(rid) : undefined
    const approve =
      childApproval === 'ask' && rid
        ? (command: string) =>
            requestApproval(rid, {
              toolName: 'bash',
              args: { command },
              risk: riskForTool('bash'),
            })
        : undefined
    factories =
      factories ??
      [
        fatiaoToolsExtension,
        (pi: any) => pi.registerTool(createBashWithHardTimeout(workCwd, opts.shellPath, approve)),
      ]
    activeTools = activeTools ?? ['read', 'bash', 'edit', 'write', ...listBridgedToolNames()]
  }

  factories = [...fileToolFactories, ...factories]

  // agentDir: reuse parent dataRoot/agent via PI_CODING_AGENT_DIR already set by parent run
  const resolvedAgentDir =
    process.env['PI_CODING_AGENT_DIR'] || resolveAgentDir(resolveDataRoot())

  const resourceLoader = new DefaultResourceLoader({
    cwd: workCwd,
    agentDir: resolvedAgentDir,
    extensionFactories: factories,
    noExtensions: true,
    noSkills: true,
    additionalSkillPaths: [],
    noContextFiles: true,
    noPromptTemplates: true,
    noThemes: true,
    systemPromptOverride: () =>
      `${CHILD_SYSTEM_PROMPT}
Working directory: ${workCwd}
Parent workspace (read via relative paths if needed): ${opts.sessionCwd}`,
  })
  await resourceLoader.reload()

  const sessionManager = SessionManager.inMemory(workCwd)

  const created = await createChildModelRuntime(opts)
  let childRuntime: ModelRuntime | null = created.runtime
  const childModel = created.model

  const { session } = await createAgentSession({
    cwd: workCwd,
    model: childModel,
    modelRuntime: childRuntime,
    resourceLoader,
    sessionManager,
    settingsManager,
  })

  try {
    session.setSessionName(`${opts.name}#${opts.agentId.slice(0, 8)}`)
  } catch {
    /* ignore */
  }

  session.setActiveToolsByName(activeTools)

  let fullText = ''
  let lastStopReason: string | undefined
  let lastErrorMessage: string | undefined
  let settled = false

  const unsubscribe = session.subscribe((event: AgentSessionEvent) => {
    if (event.type === 'message_update') {
      const ame = event.assistantMessageEvent
      if (ame.type === 'text_delta') {
        fullText += ame.delta
        opts.onTextDelta(ame.delta)
      }
      return
    }
    if (event.type === 'tool_execution_start') {
      opts.onToolActivity(event.toolName)
      return
    }
    if (event.type === 'tool_execution_end') {
      opts.onToolActivity(undefined)
      return
    }
    if (event.type === 'message_end') {
      const msg = event.message
      if (msg && (msg as { role?: string }).role === 'assistant') {
        const am = msg as { stopReason?: string; errorMessage?: string }
        if (am.stopReason) lastStopReason = am.stopReason
        if (am.errorMessage) lastErrorMessage = am.errorMessage
      }
    }
  })

  const onAbort = () => {
    void session.abort().catch(() => {})
  }
  if (opts.signal.aborted) {
    onAbort()
  } else {
    opts.signal.addEventListener('abort', onAbort, { once: true })
  }

  const done = (async (): Promise<{ ok: boolean; text: string; error?: string }> => {
    try {
      // Bridged tools use parent sessionId for artifacts / circuit breaker
      await withAgentSessionId(opts.parentSessionId, () => session.prompt(opts.prompt))
      if (opts.signal.aborted || lastStopReason === 'aborted') {
        return { ok: false, text: fullText, error: 'cancelled' }
      }
      if (lastStopReason === 'error') {
        return { ok: false, text: fullText, error: lastErrorMessage || 'model error' }
      }
      return { ok: true, text: fullText }
    } catch (err) {
      if (opts.signal.aborted) return { ok: false, text: fullText, error: 'cancelled' }
      const msg = err instanceof Error ? err.message : String(err)
      return { ok: false, text: fullText, error: msg }
    } finally {
      settled = true
      opts.signal.removeEventListener('abort', onAbort)
      unsubscribe()
    }
  })()

  return {
    abort: async () => {
      try {
        await session.abort()
      } catch {
        /* ignore */
      }
    },
    dispose: () => {
      try {
        opts.signal.removeEventListener('abort', onAbort)
        if (!settled) void session.abort().catch(() => {})
        session.dispose()
      } catch {
        /* ignore */
      }
      childRuntime = null
    },
    steer: async (message: string) => {
      // Only real mid-run steer — never second prompt (races first session.prompt).
      const s = session as { steer?: (m: string) => Promise<void> }
      if (typeof s.steer !== 'function') {
        throw new Error('steer not supported by this session runtime')
      }
      await withAgentSessionId(opts.parentSessionId, () => s.steer!(message))
    },
    done,
  }
}
