import {
  createAgentSession,
  DefaultResourceLoader,
  SessionManager,
  SettingsManager,
  ModelRuntime,
  getAgentDir,
} from '@earendil-works/pi-coding-agent'
import type { AgentSessionEvent } from '@earendil-works/pi-coding-agent'
import type { Model } from '@earendil-works/pi-ai/compat'
import { resolveLlmConfig } from './llmConfig'
import { getModelAuthRuntime, migrateLegacyLlmJsonIfNeeded } from './modelAuth'
import { SYSTEM_PROMPT } from './systemPrompt'
import { fatiaoToolsExtension, listBridgedToolNames } from './piTools'
import type { AgentEvent } from './types'
import { join } from 'path'
import { homedir } from 'os'

function resolveDataRoot(dataRoot?: string): string {
  if (dataRoot) return dataRoot
  if (process.env['FATIAO_DATA_ROOT']) return process.env['FATIAO_DATA_ROOT']
  if (process.platform === 'win32') {
    return join(process.env['APPDATA'] || join(homedir(), 'AppData', 'Roaming'), 'Fatiao')
  }
  return join(homedir(), '.fatiao')
}

function resolveModel(modelRuntime: ModelRuntime, provider: string, modelId: string): Model<any> {
  const m = modelRuntime.getModel(provider, modelId)
  if (m) return m
  const all = modelRuntime.getAvailableSnapshot()
  const fallback = all.find(x => x.id === modelId)
  if (fallback) return fallback
  throw new Error(`Model ${provider}/${modelId} not found in pi registry`)
}

export async function runPiGoal(
  goal: string,
  opts: {
    sessionId: string
    runId: string
    signal: AbortSignal
    onEvent: (e: AgentEvent) => void
    dataRoot?: string
  },
): Promise<{ ok: boolean; message: string }> {
  const emit = (e: AgentEvent) => opts.onEvent(e)
  const { sessionId, runId, signal } = opts

  const llm = resolveLlmConfig({ dataRoot: opts.dataRoot })
  const dataRoot = resolveDataRoot(opts.dataRoot)

  if (signal.aborted) {
    emit({ sessionId, runId, kind: 'cancelled', ts: Date.now() })
    return { ok: false, message: 'cancelled' }
  }

  await migrateLegacyLlmJsonIfNeeded().catch(() => {})

  const agentDir = getAgentDir()

  // Prefer shared runtime when modelAuth root set; else create with resolveDataRoot paths
  let modelRuntime: ModelRuntime
  try {
    modelRuntime = await getModelAuthRuntime()
  } catch {
    modelRuntime = await ModelRuntime.create({
      authPath: join(dataRoot, 'pi', 'auth.json'),
      modelsPath: join(dataRoot, 'pi', 'models.json'),
    })
  }

  if (llm.apiKey) {
    await modelRuntime.setRuntimeApiKey(llm.provider, llm.apiKey)
  } else {
    const status = modelRuntime.getProviderAuthStatus(llm.provider)
    const any =
      modelRuntime.hasConfiguredAuth(llm.provider) ||
      (await modelRuntime.listCredentials()).length > 0
    if (!status.configured && !any) {
      return {
        ok: false,
        message: `No credentials for ${llm.provider}. Configure in Settings → Model or set ${llm.apiKeyEnv}.`,
      }
    }
  }

  const model = resolveModel(modelRuntime, llm.provider, llm.model)

  const settingsManager = SettingsManager.inMemory({
    compaction: { enabled: false },
    retry: { enabled: true, maxRetries: 2 },
  })

  const resourceLoader = new DefaultResourceLoader({
    cwd: process.cwd(),
    agentDir,
    extensionFactories: [fatiaoToolsExtension],
    noExtensions: true,
    noSkills: true,
    noContextFiles: true,
    noPromptTemplates: true,
    noThemes: true,
    systemPromptOverride: () => SYSTEM_PROMPT,
  })
  await resourceLoader.reload()

  const { session } = await createAgentSession({
    cwd: process.cwd(),
    model,
    modelRuntime,
    resourceLoader,
    noTools: 'builtin',
    sessionManager: SessionManager.inMemory(process.cwd()),
    settingsManager,
  })

  session.setActiveToolsByName(listBridgedToolNames())

  const unsubscribe = session.subscribe((event: AgentSessionEvent) => {
    if (event.type === 'message_update') {
      const ame = event.assistantMessageEvent
      if (ame.type === 'text_delta') {
        emit({ sessionId, runId, kind: 'assistant_text', ts: Date.now(), text: ame.delta })
      }
      return
    }
    if (event.type === 'tool_execution_start') {
      emit({
        sessionId,
        runId,
        kind: 'tool_start',
        ts: Date.now(),
        call: { name: event.toolName, args: event.args },
      })
      return
    }
    if (event.type === 'tool_execution_end') {
      emit({
        sessionId,
        runId,
        kind: 'tool_end',
        ts: Date.now(),
        call: { name: event.toolName },
        ok: !event.isError,
        result: event.result,
        message: event.isError ? String(event.result) : undefined,
      })
      return
    }
  })

  let done = false

  const onAbort = () => {
    // Best-effort abort; session may already be settling.
    void session.abort().catch(() => {})
  }

  if (signal.aborted) {
    unsubscribe()
    void session.abort().catch(() => {})
    session.dispose()
    emit({ sessionId, runId, kind: 'cancelled', ts: Date.now() })
    return { ok: false, message: 'cancelled' }
  }

  signal.addEventListener('abort', onAbort, { once: true })

  try {
    await session.prompt(goal)
    done = true
    emit({ sessionId, runId, kind: 'done', ts: Date.now(), ok: true })
    return { ok: true, message: 'done' }
  } catch (err) {
    if (signal.aborted && !done) {
      emit({ sessionId, runId, kind: 'cancelled', ts: Date.now() })
      return { ok: false, message: 'cancelled' }
    }
    const msg = err instanceof Error ? err.message : String(err)
    emit({ sessionId, runId, kind: 'error', ts: Date.now(), message: msg })
    return { ok: false, message: msg }
  } finally {
    signal.removeEventListener('abort', onAbort)
    unsubscribe()
    session.dispose()
  }
}
