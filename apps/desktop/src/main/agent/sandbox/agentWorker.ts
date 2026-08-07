import * as readline from 'readline'
import {
  createAgentSession,
  DefaultResourceLoader,
  SettingsManager,
  ModelRuntime,
} from '@earendil-works/pi-coding-agent'
import type { AgentSessionEvent } from '@earendil-works/pi-coding-agent'
import { resolveModel } from '../resolveModel'
import { resolveLlmConfig } from '../llmConfig'
import { setSettingsDataRoot } from '../../settings/store'
import { ensureCustomProvidersRegistered } from '../modelAuth'
import { getMainSettings } from '../../settings/store'
import { buildSystemPrompt } from '../systemPrompt'
import { detectShellRuntime } from '../shellDetect'
import { resolvePromptTier } from '../promptTier'
import type { AgentEvent } from '../types'
import { classifyAgentError } from '../agentErrors'
import type { HostToWorker, WorkerToHost } from './protocol'
import { encode, parseLine } from './protocol'
import { createBashWithHardTimeout } from '../bashGuard'
import { PendingToolBridge, createWorkerToolsExtension } from './workerPiTools'
import {
  HERMES_TOOL_NAMES,
  ensureHermesConfig,
  isHermesNativeAbiError,
  isHermesToolName,
  loadHermesFactory,
} from '../hermesTools'
import {
  todoExtension,
  TODO_TOOL_NAME,
  beginTodoRunContext,
  endTodoRunContext,
  runWithTodoContext,
} from '../todo/todoTool'
import { getTodoState, setTodoState, emitTodoSnapshot } from '../todo/todoStore'
import { openPiSessionManager } from '../piSessionStore'
import { mkdirSync } from 'fs'
import { join } from 'path'
import { homedir } from 'os'

import { installNetworkLock } from './networkLock'
import { installFsJail } from './fsJail'

// ─── stderr logger ────────────────────────────────────────────────────────────
const log = (...args: unknown[]) =>
  process.stderr.write(args.map(String).join(' ') + '\n')

// ─── helpers ──────────────────────────────────────────────────────────────────

function resolveDataRoot(): string {
  const env = process.env['FATIAO_DATA_ROOT']
  if (env) return env
  if (process.platform === 'win32') {
    return join(process.env['APPDATA'] || join(homedir(), 'AppData', 'Roaming'), 'Fatiao')
  }
  return join(homedir(), '.fatiao')
}



// ─── write protocol message ───────────────────────────────────────────────────

function send(msg: WorkerToHost): void {
  process.stdout.write(encode(msg))
}

// ─── globals for the running session ──────────────────────────────────────────

let bridge: PendingToolBridge | null = null
let currentSession: Awaited<ReturnType<typeof createAgentSession>>['session'] | null = null
let aborted = false

// ─── run pi goal ──────────────────────────────────────────────────────────────

async function runGoal(start: HostToWorker & { type: 'start' }): Promise<void> {
  const { goal, sessionId, runId, toolNames, toolParameters, toolDescriptions, provider, model: modelId } = start

  // ── Network lock: install BEFORE any pi session / model init ──────────
  if (start.networkAllowlist && start.networkAllowlist.length > 0 && start.proxyPort && start.proxyPort > 0) {
    installNetworkLock({
      allowlist: start.networkAllowlist,
      proxyPort: start.proxyPort,
    })
    log('[networkLock] installed for:', start.networkAllowlist.join(', '))
  }

  const llm = resolveLlmConfig()
  const dataRoot = resolveDataRoot()

  const sessionCwd = start.sessionCwd || (() => {
    // legacy: sandbox worker started without sessionCwd (shouldn't happen after protocol update)
    const legacy = join(dataRoot, 'workspace')
    mkdirSync(legacy, { recursive: true })
    return legacy
  })()

  // ── FS jail: install BEFORE pi session so builtin read/write/edit tools are jailed ──
  if (start.sandboxHardening !== false) {
    installFsJail([dataRoot, sessionCwd])
    log('[fsJail] installed for roots:', dataRoot, sessionCwd)
  }
  const agentDir = join(dataRoot, 'pi')
  mkdirSync(agentDir, { recursive: true })
  const skillsPath = join(dataRoot, 'agent', 'skills')
  mkdirSync(skillsPath, { recursive: true })
  process.env['PI_CODING_AGENT_DIR'] = agentDir

  const agentMemoryWanted = start.agentMemory !== false

  const modelRuntime = await ModelRuntime.create({
    authPath: join(dataRoot, 'pi', 'auth.json'),
    modelsPath: join(dataRoot, 'pi', 'models.json'),
  })

  // Register custom model providers so custom_* ids + FATIAO_LLM_* env override work in sandbox
  setSettingsDataRoot(dataRoot)
  try {
    await ensureCustomProvidersRegistered(modelRuntime)
  } catch {
    // settings not initialized; custom models unavailable in sandbox
  }

  if (llm.apiKey) {
    await modelRuntime.setRuntimeApiKey(provider || llm.provider, llm.apiKey)
  } else {
    const pid = provider || llm.provider
    if (!modelRuntime.hasConfiguredAuth(pid)) {
      const c = classifyAgentError(`No credentials for ${pid}. Configure in Settings → Model.`)
      send({ type: 'fatal', message: c.message, fatiaoCode: c.code })
      process.exit(1)
    }
  }

  let model: any
  try {
    model = resolveModel(modelRuntime, provider || llm.provider, modelId || llm.model)
  } catch (err) {
    const c = classifyAgentError(err instanceof Error ? err.message : String(err))
    send({ type: 'fatal', message: c.message, fatiaoCode: c.code })
    process.exit(1)
  }

  // Auto-compact when context near window; silent — no AgentEvent kind for UI.
  const shellRuntime = detectShellRuntime()
  const settingsManager = SettingsManager.inMemory({
    compaction: { enabled: true },
    retry: { enabled: true, maxRetries: 2 },
    ...(shellRuntime.shellPath ? { shellPath: shellRuntime.shellPath } : {}),
  })

  bridge = new PendingToolBridge()
  bridge.setSender(send)

  const factories: Array<(pi: any) => void> = [
    createWorkerToolsExtension(toolNames, bridge, toolParameters, toolDescriptions),
    (pi: any) => pi.registerTool(createBashWithHardTimeout(sessionCwd)),
    todoExtension,
  ]
  let hermesOn = false
  if (agentMemoryWanted) {
    ensureHermesConfig(agentDir)
    const hermesFactory = await loadHermesFactory()
    if (hermesFactory) {
      factories.push(hermesFactory)
      hermesOn = true
    } else {
      console.warn('[fatiao] hermes unavailable in worker; continuing without memory')
    }
  }

  const resourceLoader = new DefaultResourceLoader({
    cwd: sessionCwd,
    agentDir,
    extensionFactories: factories,
    noExtensions: true,
    noSkills: true,
    additionalSkillPaths: [skillsPath],
    noContextFiles: true,
    noPromptTemplates: true,
    noThemes: true,
    systemPromptOverride: () => {
      const p = provider || llm.provider
      const customMeta = getMainSettings().customModels?.find((m) => m.id === p)
      const tier =
        resolvePromptTier({ provider: p, promptTier: customMeta?.promptTier }) === 'small'
          ? 'small'
          : 'full'
      return buildSystemPrompt(tier, shellRuntime)
    },
  })
  await resourceLoader.reload()

  const { session } = await createAgentSession({
    cwd: sessionCwd,
    model,
    modelRuntime,
    resourceLoader,
    sessionManager: openPiSessionManager(sessionCwd, start.piSessionDir),
    settingsManager,
  })

  // Agent-first: pi coding tools + Fatiao desktop extensions (bridged to main)
  session.setActiveToolsByName([
    'read',
    'bash',
    'edit',
    'write',
    ...toolNames,
    TODO_TOOL_NAME,
    ...(hermesOn ? [...HERMES_TOOL_NAMES] : []),
  ])
  currentSession = session

  let hermesDead = false
  const dropHermesTools = (): void => {
    if (!hermesOn || hermesDead) return
    hermesDead = true
    hermesOn = false
    try {
      session.setActiveToolsByName(['read', 'bash', 'edit', 'write', ...toolNames, TODO_TOOL_NAME])
    } catch {
      /* settling */
    }
    console.warn('[fatiao] hermes ABI fail in worker; dropped memory tools for this run')
  }

  // Rehydrate TaskState from host snapshot so todo tool sees prior run state
  if (start.initialTodoState && Array.isArray(start.initialTodoState.tasks)) {
    setTodoState(sessionId, {
      tasks: start.initialTodoState.tasks.map((t) => ({ ...t })),
      nextId: start.initialTodoState.nextId || 1,
    })
  }

  const emit = (event: AgentEvent): void => {
    send({ type: 'event', event })
  }

  beginTodoRunContext(sessionId, runId, emit)

  // Re-emit snapshot so UI panel syncs on worker restart (ring replay may miss)
  if (
    start.initialTodoState &&
    getTodoState(sessionId).tasks.some((t) => t.status !== 'deleted')
  ) {
    emitTodoSnapshot(sessionId)
  }

  // Subscribe: forward assistant_text; capture stopReason for terminal classification.
  // Host synthesizes tool_start/tool_end around invokeTool, so worker MUST
  // NOT emit tool_execution_* events — that would double-emit.
  let toolStartCount = 0
  let assistantTextChars = 0
  let lastStopReason: string | undefined
  let lastErrorMessage: string | undefined

  const unsubscribe = session.subscribe((e: AgentSessionEvent) => {
    if (e.type === 'message_update') {
      const ame = e.assistantMessageEvent
      if (ame.type === 'text_delta') {
        assistantTextChars += ame.delta.length
        emit({ sessionId, runId, kind: 'assistant_text', ts: Date.now(), text: ame.delta })
      }
      if (ame.type === 'thinking_delta') {
        emit({ sessionId, runId, kind: 'assistant_thinking', ts: Date.now(), text: ame.delta })
      }
    }
    if (e.type === 'message_end') {
      const msg = e.message
      if (msg && msg.role === 'assistant') {
        const am = msg as import('@earendil-works/pi-ai').AssistantMessage
        if (am.stopReason) lastStopReason = am.stopReason
        if (am.errorMessage) lastErrorMessage = am.errorMessage
      }
    }
    if (e.type === 'auto_retry_end') {
      if (!e.success && e.finalError) {
        lastStopReason = 'error'
        lastErrorMessage = e.finalError
      }
    }
    // tool_execution_start — count only; host synthesizes tool_start/tool_end,
    // so worker MUST NOT emit tool events to avoid double-emit.
    if (e.type === 'tool_execution_start') {
      toolStartCount++
    }
    // tool_execution_end: host emits tool_end; still watch hermes ABI thrash.
    if (e.type === 'tool_execution_end') {
      const name = e.toolName
      if (
        e.isError &&
        isHermesToolName(name) &&
        isHermesNativeAbiError(e.result ?? e)
      ) {
        dropHermesTools()
      }
    }
  })

  try {
    await runWithTodoContext(sessionId, () => session.prompt(goal))

    // User stop: session.abort() resolves prompt with stopReason 'aborted' (no throw).
    // Must emit cancelled — never E_MODEL_ERROR.
    if (aborted || lastStopReason === 'aborted') {
      emit({ sessionId, runId, kind: 'cancelled', ts: Date.now() })
      return
    }
    if (lastStopReason === 'error') {
      const c = classifyAgentError(lastErrorMessage || '模型调用失败')
      emit({ sessionId, runId, kind: 'error', ts: Date.now(), message: c.message, fatiaoCode: c.code })
      return
    }
    if (toolStartCount === 0 && assistantTextChars === 0) {
      const c = classifyAgentError('模型无响应，请检查网络与模型配置')
      emit({ sessionId, runId, kind: 'error', ts: Date.now(), message: c.message, fatiaoCode: c.code })
      return
    }

    emit({ sessionId, runId, kind: 'done', ts: Date.now(), ok: true })
  } catch (err) {
    if (aborted) {
      emit({ sessionId, runId, kind: 'cancelled', ts: Date.now() })
      return
    }
    const c = classifyAgentError(err instanceof Error ? err.message : String(err))
    emit({ sessionId, runId, kind: 'error', ts: Date.now(), message: c.message, fatiaoCode: c.code })
  } finally {
    unsubscribe()
    session.dispose()
    bridge?.rejectAll('session ended')
    bridge = null
    currentSession = null
    endTodoRunContext(sessionId)
  }
}

// ─── main: readline loop ──────────────────────────────────────────────────────

function main(): void {
  send({ type: 'ready' })

  const rl = readline.createInterface({
    input: process.stdin,
    crlfDelay: Infinity,
  })

  let started = false

  rl.on('line', (line: string) => {
    const msg = parseLine(line)
    if (!msg) return

    // tool_result — route to bridge
    if (!started && msg.type !== 'start' && msg.type !== 'tool_result') {
      // ignore; maybe a stray tool_result from a prior session
    }

    if (msg.type === 'tool_result') {
      bridge?.resolveResult(msg.callId, {
        ok: msg.ok,
        value: msg.value,
        message: msg.message,
      })
      return
    }

    if (msg.type === 'start') {
      if (started) {
        log('WARN: duplicate start message ignored')
        return
      }
      started = true
      runGoal(msg).catch((err) => {
        const raw = err instanceof Error ? err.message : String(err)
        log('FATAL:', raw)
        const c = classifyAgentError(raw)
        send({ type: 'fatal', message: c.message, fatiaoCode: c.code })
        process.exit(1)
      })
      return
    }

    if (msg.type === 'abort') {
      aborted = true
      void currentSession?.abort().catch(() => {})
      return
    }
  })

  rl.on('close', () => {
    // stdin closed — exit cleanly
    process.exit(0)
  })
}

main()
