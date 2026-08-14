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
import { buildSystemPrompt } from '../systemPrompt'
import { detectShellRuntime } from '../shellDetect'
import type { AgentEvent } from '../types'
import { classifyAgentError } from '../agentErrors'
import type { HostToWorker, WorkerToHost, SandboxMode } from './protocol'
import { encode, parseLine } from './protocol'
import { createBashWithHardTimeout, setWorkerGrantConsumer } from '../bashGuard'
import { wrapFileToolDefinitions, resolveSandboxMode } from '../sandboxToolGuards'
import { PendingToolBridge, createWorkerToolsExtension } from './workerPiTools'
import {
  memoryExtension,
  MEMORY_TOOL_NAMES,
  isMemoryToolName,
} from '../memory/memoryTools'
import { harnessExtension } from '../harness/harnessTools'
import { loadHarnessState, formatPromptNotesForPrompt } from '../harness/harnessStore'
import { buildMemoryPolicyAppendix } from '../memory/memoryPolicy'
import {
  onUserMessage,
  onAssistantTurnEnd,
  runEndLearn,
  resetMemoryLearn,
  createMemoryOpsExecutor,
  type MemoryLearnDeps,
} from '../memory/memoryLearn'
import { assistantMessageText } from '../followUps'
import {
  todoExtension,
  TODO_TOOL_NAME,
  beginTodoRunContext,
  endTodoRunContext,
  runWithTodoContext,
} from '../todo/todoTool'
import { getTodoState, setTodoState, emitTodoSnapshot } from '../todo/todoStore'
import {
  subagentExtension,
  AGENT_TOOL_NAME,
  GET_SUBAGENT_RESULT_TOOL_NAME,
  STEER_SUBAGENT_TOOL_NAME,
  beginSubagentRunContext,
  endSubagentRunContext,
  runWithSubagentContext,
  cancelAllSubagents,
  cancelAndDrainSubagents,
} from '../subagent/subagentTool'
import { openPiSessionManager, findLastUserEntryParentId } from '../piSessionStore'
import { mkdirSync, appendFileSync } from 'fs'
import { join } from 'path'
import { homedir } from 'os'
import { agentDir as resolveAgentDir, authPath, modelsPath } from '../agentPaths'

import { defineTool } from '@earendil-works/pi-coding-agent'
import { Type } from 'typebox'
import { randomUUID } from 'crypto'
import { ASK_USER_QUESTION_TOOL_NAME } from '../askUserTool'
import { installNetworkLock } from './networkLock'
import { installFsJail, type ActiveEscalation } from './fsJail'
import { verifyTokenHardening, type SandboxTokenMode } from './winToken'

// ─── stderr logger ────────────────────────────────────────────────────────────
const log = (...args: unknown[]) =>
  process.stderr.write(args.map(String).join(' ') + '\n')

// ─── diagnostic step logger (gated by FATIAO_SANDBOX_DEBUG) ──────────────────
const sandboxDebugPath = process.env['FATIAO_SANDBOX_DEBUG']
if (sandboxDebugPath) {
  // A denied stdio pipe write must not crash the worker during diagnosis.
  process.stdout.on('error', () => {})
  process.stderr.on('error', () => {})
}
function sandboxDebug(step: string): void {
  if (!sandboxDebugPath) return
  const line = `${Date.now()} ${step}\n`
  try {
    appendFileSync(sandboxDebugPath, line)
  } catch {
    /* restricted token may deny this write — itself diagnostic */
  }
  try {
    process.stderr.write('[sandbox-debug] ' + line)
  } catch {
    /* ignore */
  }
}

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
let activeSessionId: string | null = null
let activeParentAbort: AbortController | null = null

// ─── P7.2b worker escalation grant store ─────────────────────────────────────

export type WorkerEscalationGrant = {
  argsHash: string
  requestedMode: SandboxMode
  expiresAt: number
}

const workerGrants: WorkerEscalationGrant[] = []
const MAX_WORKER_ESCALATION_GRANTS = 3

// ── P7.2c pending escalation requests: argsHash → waiter, resolved by the
// matching 'escalation-grant' from host (or a 30s timeout → null/rejected). ──
type EscalationWaiter = {
  resolve: (grant: ActiveEscalation | null) => void
  timer: ReturnType<typeof setTimeout>
}
const escalationWaiters = new Map<string, EscalationWaiter>()
const ESCALATION_REQUEST_TIMEOUT_MS = 30_000

function purgeExpiredWorkerGrants(now: number): void {
  for (let i = workerGrants.length - 1; i >= 0; i--) {
    if (workerGrants[i].expiresAt <= now) workerGrants.splice(i, 1)
  }
}

/** Pure: ingest an inbound 'escalation-grant' (cap 3, drop already-expired). */
export function storeWorkerEscalationGrant(grant: WorkerEscalationGrant): void {
  const now = Date.now()
  purgeExpiredWorkerGrants(now)
  if (grant.expiresAt <= now) return
  if (workerGrants.length >= MAX_WORKER_ESCALATION_GRANTS) return
  workerGrants.push(grant)
}

/**
 * Pure: consume the first unexpired grant matching argsHash (one-shot).
 * Expired grants are purged lazily. Returns undefined when nothing matches.
 */
export function consumeWorkerEscalationGrant(
  argsHash: string,
): { requestedMode: SandboxMode; expiresAt: number } | undefined {
  purgeExpiredWorkerGrants(Date.now())
  const idx = workerGrants.findIndex((g) => g.argsHash === argsHash)
  if (idx === -1) return undefined
  const [grant] = workerGrants.splice(idx, 1)
  return { requestedMode: grant.requestedMode, expiresAt: grant.expiresAt }
}

/** Deliver an inbound 'escalation-grant': resolve a pending waiter, else store. */
export function deliverWorkerEscalationGrant(grant: WorkerEscalationGrant): void {
  const waiter = escalationWaiters.get(grant.argsHash)
  if (waiter) {
    escalationWaiters.delete(grant.argsHash)
    clearTimeout(waiter.timer)
    waiter.resolve(
      grant.requestedMode === 'read-only'
        ? null
        : { mode: grant.requestedMode, expiresAt: grant.expiresAt },
    )
    return
  }
  storeWorkerEscalationGrant(grant)
}

function requestEscalationFromHost(
  argsHash: string,
  requestedMode: SandboxMode,
  justification: string,
): Promise<ActiveEscalation | null> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      escalationWaiters.delete(argsHash)
      resolve(null)
    }, ESCALATION_REQUEST_TIMEOUT_MS)
    escalationWaiters.set(argsHash, { resolve, timer })
    send({ type: 'escalation-request', argsHash, justification, requestedMode })
  })
}

/**
 * P7.2b→c joint: hand bashGuard a consumer over the REAL one-shot grant store.
 * Injected (not imported) so bashGuard → agentWorker import cycle stays broken.
 * 'read-only' grants never reach escalation (validateEscalationArgs), so a stray
 * read-only requestedMode is dropped rather than cast to EscalationMode.
 */
export function wireWorkerGrantConsumer(): void {
  setWorkerGrantConsumer(async (argsHash, requestedMode, justification) => {
    const g = consumeWorkerEscalationGrant(argsHash)
    if (g) {
      if (g.requestedMode === 'read-only') return null
      return { mode: g.requestedMode, expiresAt: g.expiresAt }
    }
    return requestEscalationFromHost(argsHash, requestedMode, justification)
  })
}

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

  // ── Startup dataRoot writes/reads — BEFORE fs jail (dataRoot is NOT a write root) ──
  sandboxDebug('runGoal:mkdirs:before')
  const agentDir = resolveAgentDir(dataRoot)
  mkdirSync(agentDir, { recursive: true })
  const skillsPath = join(dataRoot, 'agent', 'skills')
  mkdirSync(skillsPath, { recursive: true })
  sandboxDebug('runGoal:mkdirs:after')
  const { resolveEnabledSkillPaths } = await import('../../skillsStore')
  const enabledSkillPaths = resolveEnabledSkillPaths(dataRoot)
  process.env['PI_CODING_AGENT_DIR'] = agentDir

  const agentMemoryWanted = start.agentMemory !== false

  const modelRuntime = await ModelRuntime.create({
    authPath: authPath(dataRoot),
    modelsPath: modelsPath(dataRoot),
  })
  sandboxDebug('runGoal:modelRuntime:after')

  // ── FS jail: install AFTER startup writes, BEFORE pi session so builtin tools are jailed ──
  const sandboxRoots = start.roots ?? [sessionCwd, start.piSessionDir]
  if (start.sandboxHardening !== false) {
    installFsJail(sandboxRoots)
    sandboxDebug('runGoal:fsJail:after')
    log('[fsJail] installed for roots:', ...sandboxRoots)
  }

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
  // Sandbox worker runs under a low-integrity token: MSYS2/Git Bash dies at
  // startup (NtCreateDirectoryObject \BaseNamedObjects\msys-2.0… → 0xC0000022,
  // no runtime workaround — see msys2-runtime winsup/cygwin/shared.cc). Native
  // Windows PowerShell 5.1 (System32) has no named-object dependency and works
  // under low IL — use it as the bash-tool host in the worker.
  const shellRuntime = detectShellRuntime(
    process.platform === 'win32'
      ? {
          shellPathOverride: join(
            process.env['SystemRoot'] ?? 'C:\\Windows',
            'System32',
            'WindowsPowerShell',
            'v1.0',
            'powershell.exe',
          ),
        }
      : undefined,
  )
  if (process.platform === 'win32') {
    shellRuntime.note =
      'bash tool host=Windows PowerShell（沙箱低完整性环境不可用 Git Bash）; use PowerShell syntax: separate commands with ; or newlines, no &&, variables via $env:NAME'
  }
  const settingsManager = SettingsManager.inMemory({
    compaction: { enabled: true },
    retry: { enabled: true, maxRetries: 2 },
    ...(shellRuntime.shellPath ? { shellPath: shellRuntime.shellPath } : {}),
  })

  bridge = new PendingToolBridge()
  bridge.setSender(send)

  // ── ask_user_question parent-only stub (bridged to host HITL) ──
  const askUserStubFactory = (pi: any) => {
    pi.registerTool(
      defineTool({
        name: ASK_USER_QUESTION_TOOL_NAME,
        label: 'Ask user',
        description:
          'Ask the user 1–4 structured questions (2–4 options each) when intent is unclear. Prefer this over guessing.',
        parameters: Type.Object({ questions: Type.Array(Type.Any()) }),
        async execute(_toolCallId: string, params: unknown, signal: AbortSignal) {
          const callId = _toolCallId || randomUUID()
          const result = await bridge!.requestTool(
            ASK_USER_QUESTION_TOOL_NAME,
            params,
            callId,
            signal,
            600_000,
          )
          if (!result.ok) {
            throw new Error(result.message || 'ask_user_question failed')
          }
          // Host returns value = text string from content[0].text
          const text =
            typeof result.value === 'string'
              ? result.value
              : result.value && typeof result.value === 'object' && 'text' in (result.value as any)
                ? (result.value as any).text
                : JSON.stringify(result.value ?? 'ok')
          return {
            content: [{ type: 'text' as const, text }],
            details: result.value,
          }
        },
      }),
    )
  }

  const childFactories: Array<(pi: any) => void> = [
    createWorkerToolsExtension(toolNames, bridge, toolParameters, toolDescriptions),
    (pi: any) => pi.registerTool(createBashWithHardTimeout(sessionCwd, shellRuntime.shellPath ?? undefined)),
  ]
  const childActiveTools = ['read', 'bash', 'edit', 'write', ...toolNames]

  // P5.1: worker sandbox mode from env (spawnSandboxedWorker sets FATIAO_TOKEN_MODE).
  const sandboxMode = resolveSandboxMode(process.env['FATIAO_TOKEN_MODE'], 'workspace-write')
  const fileTools = wrapFileToolDefinitions({ sandboxMode, cwd: sessionCwd })

  // ask_user_question is parent-only — NOT in childFactories / childActiveTools
  const factories: Array<(pi: any) => void> = [
    ...childFactories,
    (pi: any) => pi.registerTool(fileTools.read),
    (pi: any) => pi.registerTool(fileTools.write),
    (pi: any) => pi.registerTool(fileTools.edit),
    askUserStubFactory,
    todoExtension,
    subagentExtension,
  ]
  let memoryOn = false
  if (agentMemoryWanted) {
    factories.push(memoryExtension)
    memoryOn = true
  }
  const selfImproveWanted = start.agentSelfImprove !== false
  if (selfImproveWanted) {
    factories.push((pi: any) => harnessExtension(pi, createMemoryOpsExecutor(dataRoot)))
  }
  const harnessNotes = selfImproveWanted
    ? formatPromptNotesForPrompt(await loadHarnessState(dataRoot))
    : ''

  const resourceLoader = new DefaultResourceLoader({
    cwd: sessionCwd,
    agentDir,
    extensionFactories: factories,
    noExtensions: true,
    noSkills: true,
    // Never fall back to skills root — empty means load none (disable must stick).
    additionalSkillPaths: enabledSkillPaths,
    noContextFiles: true,
    noPromptTemplates: true,
    noThemes: true,
    systemPromptOverride: () => {
      const base = buildSystemPrompt(shellRuntime, selfImproveWanted, start.kbs)
      return (memoryOn ? base + buildMemoryPolicyAppendix() : base) + harnessNotes
    },
  })
  await resourceLoader.reload()

  const sessionManager = openPiSessionManager(sessionCwd, start.piSessionDir)
  if (start.editLastUser) {
    const lastUser = findLastUserEntryParentId(sessionManager)
    if (lastUser.kind === 'root') {
      sessionManager.resetLeaf()
    } else if (lastUser.kind === 'branch') {
      sessionManager.branch(lastUser.parentId)
    }
  }

  const { session } = await createAgentSession({
    cwd: sessionCwd,
    model,
    modelRuntime,
    resourceLoader,
    sessionManager,
    settingsManager,
  })

  // Agent-first: pi coding tools + Fatiao desktop extensions (bridged to main)
  session.setActiveToolsByName([
    'read',
    'bash',
    'edit',
    'write',
    ...toolNames,
    ASK_USER_QUESTION_TOOL_NAME,
    TODO_TOOL_NAME,
    AGENT_TOOL_NAME,
    GET_SUBAGENT_RESULT_TOOL_NAME,
    STEER_SUBAGENT_TOOL_NAME,
    ...(memoryOn ? [...MEMORY_TOOL_NAMES] : []),
  ])
  currentSession = session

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

  // Abort signal for parent run (worker receives abort message → abort session)
  const parentAbort = new AbortController()
  activeSessionId = sessionId
  activeParentAbort = parentAbort
  beginSubagentRunContext(sessionId, runId, emit, parentAbort.signal, {
    sessionCwd,
    dataRoot,
    model,
    modelRuntime,
    permissionMode: 'full', // worker tools already gated on host approval queue
    shellPath: shellRuntime.shellPath ?? undefined,
    childExtensionFactories: childFactories,
    childActiveToolNames: childActiveTools,
  })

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
  let assistantTextAccum = ''
  let lastStopReason: string | undefined
  let lastErrorMessage: string | undefined

  const memoryDeps: MemoryLearnDeps | null = memoryOn
    ? {
        sessionId,
        dataRoot,
        completeSimple: async (prompt: string) => {
          try {
            const msg = await modelRuntime.completeSimple(
              model,
              { messages: [{ role: 'user' as const, content: prompt, timestamp: Date.now() }] },
              { signal: parentAbort.signal, maxTokens: 1024, temperature: 0.2 },
            )
            return assistantMessageText(msg)
          } catch {
            return ''
          }
        },
        signal: parentAbort.signal,
      }
    : null

  const unsubscribe = session.subscribe((e: AgentSessionEvent) => {
    if (e.type === 'message_update') {
      const ame = e.assistantMessageEvent
      if (ame.type === 'text_delta') {
        assistantTextChars += ame.delta.length
        assistantTextAccum += ame.delta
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
        // Mirror host: trigger background review on each assistant turn end
        if (memoryDeps && assistantTextAccum) {
          onAssistantTurnEnd(memoryDeps, assistantTextAccum)
        }
      }
    }
    if (e.type === 'auto_retry_end') {
      if (!e.success && e.finalError) {
        lastStopReason = 'error'
        lastErrorMessage = e.finalError
      }
    }
    // Builtin tools (read/bash/edit/write) execute inside the worker; bridged
    // tools execute on the host which synthesizes their tool_start/tool_end.
    // Forward builtin tool events only so the UI/e2e can observe them without
    // double-emitting bridged ones. HITL/subagent tools stay silent.
    const silentBuiltins = new Set([
      ASK_USER_QUESTION_TOOL_NAME,
      TODO_TOOL_NAME,
      AGENT_TOOL_NAME,
      GET_SUBAGENT_RESULT_TOOL_NAME,
      STEER_SUBAGENT_TOOL_NAME,
    ])
    if (e.type === 'tool_execution_start') {
      toolStartCount++
      if (!toolNames.includes(e.toolName) && !silentBuiltins.has(e.toolName)) {
        emit({
          sessionId,
          runId,
          kind: 'tool_start',
          ts: Date.now(),
          call: { name: e.toolName, args: e.args },
        })
      }
    }
    if (e.type === 'tool_execution_end') {
      if (!toolNames.includes(e.toolName) && !silentBuiltins.has(e.toolName)) {
        emit({
          sessionId,
          runId,
          kind: 'tool_end',
          ts: Date.now(),
          call: { name: e.toolName },
          ok: !e.isError,
          result: e.result,
          message: e.isError ? String(e.result) : undefined,
        })
      }
    }
  })

  // ── Memory learn: learning completion guard (hoisted so finally can skip double) ──
  let learnDone = false

  try {
    // Memory learn: reset + record user goal
    if (memoryOn) {
      resetMemoryLearn(sessionId)
      onUserMessage(sessionId, goal)
    }

    await runWithTodoContext(sessionId, () =>
      runWithSubagentContext(sessionId, () => session.prompt(goal)),
    )

    // ── End-of-run learn BEFORE any terminal emit ──
    // Host must not see done until learn is complete, otherwise host may kill
    // the worker before flushMemories/consolidate finish.
    if (memoryDeps) {
      try {
        await runEndLearn(memoryDeps, goal + '\n' + assistantTextAccum)
      } catch {
        // soft-fail — don't block done
      }
      learnDone = true
    }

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

    // Done emit AFTER learn is complete.
    emit({ sessionId, runId, kind: 'done', ts: Date.now(), ok: true })
  } catch (err) {
    // ── End-of-run learn BEFORE any terminal emit ──
    if (memoryDeps && !learnDone) {
      try {
        await runEndLearn(memoryDeps, goal + '\n' + assistantTextAccum)
      } catch {
        // soft-fail
      }
      learnDone = true
    }
    if (aborted) {
      emit({ sessionId, runId, kind: 'cancelled', ts: Date.now() })
      return
    }
    const c = classifyAgentError(err instanceof Error ? err.message : String(err))
    emit({ sessionId, runId, kind: 'error', ts: Date.now(), message: c.message, fatiaoCode: c.code })
  } finally {
    unsubscribe()
    // Drain children first (host approval still owns gated tools via IPC bridge).
    await cancelAndDrainSubagents(sessionId, 'parent_end')
    // Memory learn: if not yet done (error/throw path above), run best-effort.
    // Must complete BEFORE parentAbort.abort() so the completeSimple signal is still live.
    if (memoryDeps && !learnDone) {
      try {
        await runEndLearn(memoryDeps, goal + '\n' + assistantTextAccum)
      } catch {
        // soft-fail
      }
    }
    parentAbort.abort()
    session.dispose()
    bridge?.rejectAll('session ended')
    bridge = null
    currentSession = null
    activeSessionId = null
    activeParentAbort = null
    endTodoRunContext(sessionId)
    endSubagentRunContext(sessionId)
  }
}

// ─── main: readline loop ──────────────────────────────────────────────────────

function main(): void {
  sandboxDebug('main:start')
  let fatalSent = false
  function sendFatalAndExit(kind: string, err: unknown): void {
    if (fatalSent) return
    fatalSent = true
    try {
      const raw = err instanceof Error ? (err.stack || err.message) : String(err)
      log('FATAL', kind + ':', raw)
      const c = classifyAgentError(err instanceof Error ? err.message : String(err))
      send({ type: 'fatal', message: c.message, fatiaoCode: c.code })
    } catch {
      /* stdout closed */
    }
    process.exit(1)
  }
  process.on('unhandledRejection', (e) => sendFatalAndExit('unhandledRejection', e))
  process.on('uncaughtException', (e) => sendFatalAndExit('uncaughtException', e))

  // ── P4.3 fail-closed token self-test (before ready, never run unrestricted) ──
  if (process.platform === 'win32' && process.env.FATIAO_LEGACY_TOKEN !== '1') {
    sandboxDebug('main:self-test:before')
    const rawMode = process.env.FATIAO_TOKEN_MODE
    const mode: SandboxTokenMode =
      rawMode === 'read-only' || rawMode === 'workspace-write' || rawMode === 'danger-full-access'
        ? rawMode
        : 'workspace-write'
    const result = verifyTokenHardening({ mode, elevatedAllowed: false })
    sandboxDebug(`main:self-test:result ok=${result.ok} ${result.mismatches.join('|')}`)
    if (!result.ok) {
      const raw = `token self-test failed: ${result.mismatches.join(', ')}`
      log('FATAL tokenSelfTest:', raw)
      try {
        send({ type: 'fatal', message: raw })
      } catch {
        /* stdout closed */
      }
      process.exit(127)
    }
  }

  sandboxDebug('main:self-test:after')

  // P7.2b→c: wire the escalation grant consumer once, before any tool registration.
  wireWorkerGrantConsumer()

  sandboxDebug('main:ready:before')
  send({ type: 'ready' })
  sandboxDebug('main:ready:after')

  const rl = readline.createInterface({
    input: process.stdin,
    crlfDelay: Infinity,
  })

  let started = false

  rl.on('line', (line: string) => {
    const msg = parseLine(line)
    if (!msg) return

    // tool_result — route to bridge
    if (!started && msg.type !== 'start' && msg.type !== 'tool_result' && msg.type !== 'escalation-grant') {
      // ignore; maybe a stray tool_result from a prior session
    }

    if (msg.type === 'escalation-grant') {
      deliverWorkerEscalationGrant({
        argsHash: msg.grant.argsHash,
        requestedMode: msg.grant.requestedMode,
        expiresAt: msg.grant.expiresAt,
      })
      return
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
      if (activeSessionId) cancelAllSubagents(activeSessionId, 'parent_abort')
      activeParentAbort?.abort()
      void currentSession?.abort().catch(() => {})
      return
    }
  })

  rl.on('close', () => {
    // stdin closed — exit cleanly
    process.exit(0)
  })
}

// Only run the worker loop when executed as the entry module (spawned via
// spawnSandboxedWorker → `electron agentWorker.js`). Under Node typeless ESM
// (selfchecks import this file for the pure grant helpers) `require` is absent,
// so the loop is skipped and no readline/self-test side effects fire.
if (typeof require !== 'undefined' && typeof module !== 'undefined' && require.main === module) {
  main()
}
