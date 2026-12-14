/**
 * Child AgentSession for fatiao subagents.
 * Depth=1: no Agent/ask_user/todo tools. Bridged desktop tools + read/bash/edit/write.
 */
import type { AgentSessionEvent, ModelRuntime } from '@earendil-works/pi-coding-agent'
import type { Model } from '@earendil-works/pi-ai/compat'
import { mkdirSync } from 'fs'
import { homedir } from 'os'
import { join } from 'path'
import { agentDir as resolveAgentDir, authPath, modelsPath } from './agentPaths'
import { createBashWithHardTimeout } from './bashGuard'
import { wrapFileToolDefinitions } from './sandboxToolGuards'
import { withAgentSessionId, getCurrentAgentRunId } from './runContext'
import { createToolApprovalExtension, decideToolCall } from './toolApproval'
import { ensureCustomProvidersRegistered, getCredentialStore } from './modelAuth'
import { resolveLlmConfig } from './llmConfig'
import { resolveModel } from './resolveModel'
import { CHILD_SYSTEM_PROMPT } from './childPrompt'
import { reportSkillDiagnostics } from './skillDiagnostics'
import { ensureSubagentsDir } from '../session/sessionLayout'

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
  parentRunId: string
  dataRoot?: string
  sandbox?: boolean
  modelOverride?: { providerId: string; modelId: string }
  model?: Model<any>
  modelRuntime?: ModelRuntime
  shellPath?: string
  signal: AbortSignal
  parentSessionId: string
  onTextDelta: (delta: string) => void
  onToolActivity: (toolName: string | undefined) => void
  /** Override tool wiring (sandbox worker). Default: host fatiaoTools + bash. */
  extensionFactories?: Array<(pi: any) => void>
  activeToolNames?: string[]
}

function resolveDataRoot(): string {
  if (process.env['FATIAO_DATA_ROOT']) return process.env['FATIAO_DATA_ROOT']
  if (process.platform === 'win32') {
    return join(process.env['APPDATA'] || join(homedir(), 'AppData', 'Roaming'), 'Fatiao')
  }
  return join(homedir(), '.fatiao')
}

/**
 * Child model runtime factory. Exported for the regression selfcheck
 * (`modelAuthRuntime.selfcheck.mjs`) — the reuse-vs-build decision is the
 * contract, not an implementation detail.
 */
export async function createChildModelRuntime(opts: {
  dataRoot?: string
  parentSessionId?: string
  agentId?: string
  modelOverride?: { providerId: string; modelId: string }
  model?: Model<any>
  /** Parent run's runtime — reused so OAuth providers are already registered. */
  modelRuntime?: ModelRuntime
}): Promise<{
  runtime: ModelRuntime
  model: Model<any>
}> {
  const dataRoot = opts.dataRoot ?? resolveDataRoot()
  // #316: reuse the caller's runtime when it has one. The parent (inproc seat or
  // sandbox worker) already registered the OAuth bridge providers on it, so a
  // child created from it can run an OAuth model. Building a fresh runtime here
  // dropped those providers and produced `No API key for <provider>/<model>`
  // for every subagent/pack child on an OAuth model.
  if (opts.modelRuntime) {
    const rt = opts.modelRuntime
    const { provider, modelId } = resolveChildModelIds(opts, dataRoot)
    const apiKey = resolveChildApiKey(opts, dataRoot)
    // Never overwrite a credential the parent runtime already holds; only seed
    // the legacy llm.json key when the shared runtime has no auth for it.
    if (apiKey && !rt.hasConfiguredAuth(provider)) await rt.setRuntimeApiKey(provider, apiKey)
    if (!rt.hasConfiguredAuth(provider)) {
      throw new Error(`No credentials for ${provider}. Configure in Settings → Model.`)
    }
    return { runtime: rt, model: resolveModel(rt, provider, modelId) }
  }
  // Phase 1 peel: pi is ESM-only (require() throws ERR_REQUIRE_ESM) — load
  // lazily inside the async fn.
  const { ModelRuntime } = await import('@earendil-works/pi-coding-agent')
  // #166: credentials come from the OS-encrypted store (per-root, so the child
  // shares the parent's per-provider serialization chain). `authPath` stays as
  // the legacy fallback layer for non-secret `$…`/`!…` references only.
  const rt = await ModelRuntime.create({
    credentials: getCredentialStore(dataRoot),
    authPath: authPath(dataRoot),
    modelsPath: modelsPath(dataRoot),
    allowModelNetwork: false, // pi otherwise awaits a 15s remote catalog refresh
  })
  await ensureCustomProvidersRegistered(rt, dataRoot)
  // Fallback child runtime: register the same OAuth gateway bridge the sandbox
  // worker uses, otherwise this runtime only knows api-key providers. Fail-open
  // — no OAuth host configured simply means api-key providers as before.
  // A child tags its OAuth traffic with a derived id (`parent::child::agent`)
  // so per-session adapter resources (the ACP pool's isolated `agy acp`
  // subprocess) stay keyed separately from the parent's turns. The caller
  // (`runChildSession`) drops it via `disposeOAuthSession` in `finally`.
  const childOAuthSessionId =
    opts.parentSessionId && opts.agentId ? `${opts.parentSessionId}::child::${opts.agentId}` : opts.parentSessionId
  try {
    const { buildWorkerOAuthBridge, registerOAuthProvidersInRuntime } = await import('./oauth/index')
    const bridge = await buildWorkerOAuthBridge()
    if (bridge) await registerOAuthProvidersInRuntime(rt, bridge, { sessionId: childOAuthSessionId })
  } catch {
    /* fail-open: the child still works for non-OAuth providers */
  }

  const { provider, modelId } = resolveChildModelIds(opts, dataRoot)
  const apiKey = resolveChildApiKey(opts, dataRoot)

  if (apiKey) {
    await rt.setRuntimeApiKey(provider, apiKey)
  } else if (!rt.hasConfiguredAuth(provider)) {
    throw new Error(`No credentials for ${provider}. Configure in Settings → Model.`)
  }

  const childModel = resolveModel(rt, provider, modelId)
  return { runtime: rt, model: childModel }
}

/** Model ids a child run targets: explicit model, else llm config / override. */
function resolveChildModelIds(
  opts: { dataRoot?: string; modelOverride?: { providerId: string; modelId: string }; model?: Model<any> },
  dataRoot: string,
): { provider: string; modelId: string } {
  if (opts.model) {
    // Explicit model from the caller (e2e / worker): keep prior behavior.
    return { provider: opts.model.provider, modelId: opts.model.id }
  }
  // Product path: resolve model ids from llm config / modelOverride.
  const llm = resolveLlmConfig({ dataRoot, override: opts.modelOverride })
  if (!llm.provider || !llm.model) {
    throw new Error('runChildSession requires model or modelOverride/llm config')
  }
  return { provider: llm.provider, modelId: llm.model }
}

/** Legacy llm.json apiKey for the child's provider (undefined = use stored auth). */
function resolveChildApiKey(
  opts: { dataRoot?: string; modelOverride?: { providerId: string; modelId: string }; model?: Model<any> },
  dataRoot: string,
): string | undefined {
  return opts.model
    ? resolveLlmConfig({ dataRoot }).apiKey
    : resolveLlmConfig({ dataRoot, override: opts.modelOverride }).apiKey
}


export async function runChildSession(opts: ChildSessionOpts): Promise<ChildSessionHandle> {
  // Phase 1 peel: pi is ESM-only (require() throws ERR_REQUIRE_ESM). Prime the
  // module before SettingsManager.inMemory / wrapFileToolDefinitions /
  // createBashWithHardTimeout run (all sync, below).
  const pi = await import('@earendil-works/pi-coding-agent')
  // Isolate child workdir so parallel edit/write/bash do not stomp parent tree.
  // Parent sessionCwd is still reachable via relative paths if brief says so.
  // `subagents/<agentId>` (legacy `pi-subagents/<agentId>` migrates on first use);
  // child sessions are in-memory, so no transcript dir is created in here.
  const childDir = join(ensureSubagentsDir(opts.sessionCwd), opts.agentId)
  mkdirSync(childDir, { recursive: true })
  const workCwd = childDir

  const settingsManager = pi.SettingsManager.inMemory({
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
    const { fatiaoToolsExtension, listBridgedToolNames } = await import('./piTools')
    // Depth=1: agent-seat tools (todo/ask/subagent, seat:'agent') are
    // parent-only. They live in the plugin instance tool list, so they must be
    // filtered out of the default child surface (sandbox children already get
    // a filtered list via childActiveTools).
    const { listAgentSeatToolApiNames } = await import('../pluginRuntime')
    const parentOnly = new Set(listAgentSeatToolApiNames(opts.dataRoot ?? resolveDataRoot()))
    factories =
      factories ??
      [
        fatiaoToolsExtension,
        // Children are gated too (all tools): the parent's session/run identity
        // carries the verdict cache + per-run budget.
        createToolApprovalExtension(async ({ toolName, args }) => {
          const rid = getCurrentAgentRunId()
          return decideToolCall({
            sessionId: opts.parentSessionId,
            ...(rid ? { runId: rid } : {}),
            toolName,
            args,
          })
        }),
        (pi: any) => pi.registerTool(createBashWithHardTimeout(workCwd, opts.shellPath)),
      ]
    activeTools = activeTools ?? ['read', 'bash', 'edit', 'write', ...listBridgedToolNames().filter((n) => !parentOnly.has(n))]
  }

  factories = [...fileToolFactories, ...factories]

  // agentDir: reuse parent dataRoot/agent via PI_CODING_AGENT_DIR already set by parent run
  const resolvedAgentDir =
    process.env['PI_CODING_AGENT_DIR'] || resolveAgentDir(resolveDataRoot())

  const resourceLoader = new pi.DefaultResourceLoader({
    cwd: workCwd,
    agentDir: resolvedAgentDir,
    extensionFactories: factories,
    noExtensions: true,
    noSkills: true,
    // Subagents are deliberately skill-less: the per-run skill override port is
    // not wired here (agent-bot scope = parent runs only).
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
  reportSkillDiagnostics(resourceLoader)

  const sessionManager = pi.SessionManager.inMemory(workCwd)

  const created = await createChildModelRuntime({
    dataRoot: opts.dataRoot,
    parentSessionId: opts.parentSessionId,
    agentId: opts.agentId,
    modelOverride: opts.modelOverride,
    model: opts.model,
  })
  let childRuntime: ModelRuntime | null = created.runtime
  const childModel = created.model

  const { session } = await pi.createAgentSession({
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
      // Drop this child's isolated OAuth/ACP session resources (best-effort:
      // the pool entry is keyed by the derived child id, never the parent's).
      try {
        const { disposeOAuthSession } = await import('./oauth/index')
        await disposeOAuthSession(`${opts.parentSessionId}::child::${opts.agentId}`)
      } catch {
        /* best-effort cleanup — never fail a settled child run */
      }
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
