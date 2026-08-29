import type { AgentSession, AgentSessionEvent, SessionManager } from '@earendil-works/pi-coding-agent'
import type { Model } from '@earendil-works/pi-ai/compat'
import { resolveModel } from './resolveModel'
import { resolveLlmConfig } from './llmConfig'
import { createRunModelRuntime, resolveLegacyRunOverride, syncCustomModelsToModelsJson } from './modelAuth'
import { buildSystemPrompt, resolvePromptTemplate } from './systemPrompt'
import { detectShellRuntime } from './shellDetect'
import { fatiaoToolsExtension, fromApiToolName, listBridgedToolNames } from './piTools'
import { createBashWithHardTimeout } from './bashGuard'
import { wrapFileToolDefinitions } from './sandboxToolGuards'
import { getMainSettings } from '../settings/store'
import { capabilityEnabled } from '../pluginHost/capabilityRegistry'
import { memoryExtension, MEMORY_TOOL_NAMES } from './memory/memoryTools'
import { harnessExtension, HARNESS_TOOL_NAMES } from './harness/harnessTools'
import { loadHarnessState, formatPromptNotesForPrompt, formatEvolutionSubagentsForPrompt } from './harness/harnessStore'
import { formatPluginSubagentPresetsForPrompt } from './subagent/subagentPolicy'
import { buildMemoryPolicyAppendix } from './memory/memoryPolicy'
import {
  onUserMessage,
  onAssistantTurnEnd,
  runEndLearn,
  resetMemoryLearn,
  createMemoryOpsExecutor,
  type MemoryLearnDeps,
} from './memory/memoryLearn'
import { appendDiag } from './agentDiag'
import type { AgentEvent } from './types'
import { classifyAgentError } from './agentErrors'
import { runWithAskUserContext } from './askUserUi'
import type { PermissionConfig } from '@fatiao/shared'
import { askUserQuestionExtension, ASK_USER_QUESTION_TOOL_NAME } from './askUserTool'
import { todoExtension, TODO_TOOL_NAME, runWithTodoContext } from './todo/todoTool'
import {
  subagentExtension,
  AGENT_TOOL_NAME,
  GET_SUBAGENT_RESULT_TOOL_NAME,
  STEER_SUBAGENT_TOOL_NAME,
  isSubagentToolName,
  runWithSubagentContext,
  cancelAllSubagents,
  cancelAndDrainSubagents,
} from './subagent/subagentTool'
import { mkdirSync } from 'fs'
import { join } from 'path'
import { homedir } from 'os'
import { agentDir as resolveAgentDir } from './agentPaths'
import { resolveSessionCwd } from '../session/store'
import { openPiSessionManager, findLastUserEntryParentId, resolvePiSessionDir } from './piSessionStore'
import { setBridgeDataRoot } from './bridgePolicy'
import { clearRun } from './toolCircuitBreaker'
import { createSessionCards } from './sessionCards'
import { assistantMessageText } from './followUps'
import { runRegistry } from './runRegistry'
import { buildAttachmentContext } from './attachmentContext'
// ── resident pi session cache (Phase 1 / Slice 1.1) ──────────────
// One long-lived AgentSession per sessionId, kept open across runs.
//
// Why not dispose between runs: AgentSession.dispose() tears down the agent,
// bash guard, extension runner, event listeners and session resources in full
// (see agent-session dispose). Re-running would re-allocate all of it every
// time. Instead each run prompts the resident session and only aborts the
// in-flight prompt on completion; the session stays open so Phase 2 queue
// semantics (enqueue a queued run → resubscribe the same session) can reuse it
// without rebuild. This cache is the single source of truth that Phase 2's
// queue will read from.
//
// Resident session cache keyed by sessionId. Rebuild is triggered ONLY by a
// change in the enabled-skill set (skillFingerprint). A model/thinkingLevel
// change does NOT rebuild: it is hot-swapped on the resident session via
// setModel/setThinkingLevel diff-apply in the cache-hit branch below.
interface ResidentPiSession {
  session: AgentSession
  manager: SessionManager
  lastUsedAt: number
  // Enabled-skill set join — the sole rebuild trigger. Model/thinkingLevel
  // live on the session and are diff-applied, never part of this key.
  skillFingerprint: string
}

const residentSessions = new Map<string, ResidentPiSession>()

// ── resident session reaper (Phase 1.3) ──
// LRU past RESIDENT_SESSION_MAX or idle > RESIDENT_SESSION_IDLE_MS.
// Skips streaming / pendingMessageCount>0 (would lose queued work).
const RESIDENT_SESSION_IDLE_MS = 30 * 60_000
const RESIDENT_SESSION_MAX = 8
const RESIDENT_REAPER_INTERVAL_MS = 5 * 60_000

// Skill set is the ONLY rebuild trigger. Model/thinkingLevel changes are
// hot-swapped on the resident session via setModel/setThinkingLevel diff-apply
// (see cache-hit branch), so they no longer belong in the fingerprint.
function computeSkillFingerprint(enabledSkillPaths: string[]): string {
  return enabledSkillPaths.join('|')
}

function resolveDataRoot(dataRoot?: string): string {
  if (dataRoot) return dataRoot
  if (process.env['FATIAO_DATA_ROOT']) return process.env['FATIAO_DATA_ROOT']
  if (process.platform === 'win32') {
    return join(process.env['APPDATA'] || join(homedir(), 'AppData', 'Roaming'), 'Fatiao')
  }
  return join(homedir(), '.fatiao')
}



export async function runPiGoal(
  goal: string,
  opts: {
    sessionId: string
    runId: string
    signal: AbortSignal
    onEvent: (e: AgentEvent) => void
    dataRoot?: string
    modelOverride?: { providerId: string; modelId: string }
    permissionMode?: PermissionConfig | 'default' | 'full'
    editLastUser?: boolean
    kbs?: Array<{ id: string; name: string }>
  },
): Promise<{ ok: boolean; message: string; fatiaoCode?: string }> {
  const emit = (e: AgentEvent) => opts.onEvent(e)
  const { sessionId, runId, signal } = opts

  const llm = resolveLlmConfig({ dataRoot: opts.dataRoot, override: opts.modelOverride })
  const dataRoot = resolveDataRoot(opts.dataRoot)
  // Run-start wiring: toolCapability/riskForTool read the module-level dataRoot.
  // Set before any tool def is built or invoked, so family risk/gates are correct.
  setBridgeDataRoot(dataRoot)
  const bridgedToolNames = listBridgedToolNames()

  const modelRuntime = await createRunModelRuntime(dataRoot)

  // ── diag: compute pre-flight fields ───────────────────────────
  const hasConfiguredAuthVal = modelRuntime.hasConfiguredAuth(llm.provider)
  let modelResolveMsg = ''
  try {
    resolveModel(modelRuntime, llm.provider, llm.model)
    modelResolveMsg = 'ok'
  } catch (e) {
    modelResolveMsg = `fail: ${e instanceof Error ? e.message : String(e)}`
  }

  if (signal.aborted) {
    emit({ sessionId, runId, kind: 'cancelled', ts: Date.now() })
    return { ok: false, message: 'cancelled' }
  }

  // ── session cwd & agent dir (use session-indexed folder, fallback to shared workspace) ──
  const sessionCwd = resolveSessionCwd(sessionId, dataRoot)
  const agentDir = resolveAgentDir(dataRoot)
  mkdirSync(agentDir, { recursive: true })
  const skillsPath = join(dataRoot, 'agent', 'skills')
  mkdirSync(skillsPath, { recursive: true })
  const { resolveEnabledSkillPaths } = await import('../skillsStore')
  const enabledSkillPaths = resolveEnabledSkillPaths(dataRoot)
  process.env['PI_CODING_AGENT_DIR'] = agentDir

  // Shell before factories (bash guard needs path)
  const shellRuntime = detectShellRuntime()

  // ── gate: native memory (tools + policy appendix + learn hooks) ──
  const agentMemoryWanted = capabilityEnabled(dataRoot, 'memory')
  const factories: any[] = [
    fatiaoToolsExtension,
    (pi: any) => pi.registerTool(fileTools.read),
    (pi: any) => pi.registerTool(fileTools.write),
    (pi: any) => pi.registerTool(fileTools.edit),
    (pi: any) =>
      pi.registerTool(createBashWithHardTimeout(sessionCwd, shellRuntime.shellPath ?? undefined)),
  ]
  let memoryOn = false
  if (agentMemoryWanted) {
    factories.push(memoryExtension)
    memoryOn = true
  }
  const selfImproveWanted = capabilityEnabled(dataRoot, 'selfImprove')
  if (selfImproveWanted) {
    factories.push((pi: any) => harnessExtension(pi, createMemoryOpsExecutor(dataRoot)))
  }
  if (capabilityEnabled(dataRoot, 'askUser')) factories.push(askUserQuestionExtension)
  if (capabilityEnabled(dataRoot, 'todo')) factories.push(todoExtension)
  if (capabilityEnabled(dataRoot, 'subagent')) factories.push(subagentExtension)
  const harnessNotes = selfImproveWanted
    ? formatPromptNotesForPrompt(await loadHarnessState(dataRoot))
    : ''
  const evolutionSubagents = selfImproveWanted
    ? await formatEvolutionSubagentsForPrompt(dataRoot)
    : ''
  const pluginSubagentPresets = capabilityEnabled(dataRoot, 'subagent')
    ? formatPluginSubagentPresetsForPrompt(dataRoot)
    : ''

  // ── diag: start (after paths set → logs real Fatiao dirs) ─────
  appendDiag(dataRoot, {
    phase: 'start',
    sessionId,
    runId,
    ts: Date.now(),
    FATIAO_DATA_ROOT: process.env['FATIAO_DATA_ROOT'] ?? '(unset)',
    cwd: process.cwd(),
    sessionCwd,
    agentDir,
    dataRoot,
    piSessionDir: resolvePiSessionDir(sessionCwd),
    provider: llm.provider,
    model: llm.model,
    bridgedToolCount: bridgedToolNames.length,
    bridgedToolNames,
    agentMemory: agentMemoryWanted,
    memoryOn,
    agentSelfImprove: selfImproveWanted,
    selfImproveOn: selfImproveWanted,
    hasConfiguredAuth: hasConfiguredAuthVal,
    modelResolve: modelResolveMsg,
  })

  if (llm.apiKey) {
    await modelRuntime.setRuntimeApiKey(llm.provider, llm.apiKey)
  } else if (!modelRuntime.hasConfiguredAuth(llm.provider)) {
    const legacyKey = resolveLegacyRunOverride(dataRoot, llm.provider)
    if (legacyKey) await modelRuntime.setRuntimeApiKey(llm.provider, legacyKey)
  }
  if (!modelRuntime.hasConfiguredAuth(llm.provider)) {
    const raw = `No credentials for ${llm.provider}. Configure in Settings → Model or set ${llm.apiKeyEnv}.`
    const c = classifyAgentError(raw)
    emit({ sessionId, runId, kind: 'error', ts: Date.now(), message: c.message, fatiaoCode: c.code })
    return { ok: false, message: c.message, fatiaoCode: c.code }
  }

  let model: Model<any>
  try {
    model = resolveModel(modelRuntime, llm.provider, llm.model)
  } catch (e) {
    const raw = e instanceof Error ? e.message : String(e)
    const c = classifyAgentError(raw)
    emit({ sessionId, runId, kind: 'error', ts: Date.now(), message: c.message, fatiaoCode: c.code })
    return { ok: false, message: c.message, fatiaoCode: c.code }
  }

  // Phase 1 peel: pi packages are externalized (ESM-only) — load via dynamic
  // import; native import() works from CJS main, require() would fail.
  const { createAgentSession, DefaultResourceLoader, SettingsManager } = await import(
    '@earendil-works/pi-coding-agent'
  )

  // File tools must be constructed AFTER the dynamic import so the ESM
  // preload (sandboxToolGuards side-effect) has settled. Creating them
  // before the await import races the `void import(...).then(m=>impl=m)`
  // bootstrap and throws "wrapFileToolDefinitions ran before module init"
  // on cold start (first run <50ms after main loads). See reviewer R1.
  // P5.1: mode-aware read/write/edit. In-process runs are always
  // danger-full-access (P4.3).
  const fileTools = wrapFileToolDefinitions({
    // ponytail: sandbox mode is token-constant; PermissionConfig no longer
    // carries it, so pin danger-full-access here (in-proc = full access).
    // VERIFIED INVARIANT (2026-08-27): PermissionConfig only carries
    // approval:'ask'|'never' (packages/shared/src/permissionSchemas.ts); it has
    // NO sandbox/read-only field, so no read-only PermissionConfig can ever be
    // routed here. inproc-vs-sandboxed-worker routing lives in agentIpc.ts
    // resolveRunPath() and is driven purely by the global agentSandbox setting
    // + OS elevation (queryProcessElevation), never by the per-request
    // permissionMode. The sandboxed worker path likewise hardcodes
    // danger-full-access (spawnSandboxedWorker.ts FATIAO_TOKEN_MODE).
    sandboxMode: 'danger-full-access',
    cwd: sessionCwd,
  })

  // Auto-compact when context near window; silent — no AgentEvent kind for UI.
  const settingsManager = SettingsManager.inMemory({
    compaction: { enabled: true },
    retry: { enabled: true, maxRetries: 2 },
    ...(shellRuntime.shellPath ? { shellPath: shellRuntime.shellPath } : {}),
  })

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
      const base = buildSystemPrompt(shellRuntime, selfImproveWanted, opts.kbs, dataRoot)
      return (memoryOn ? base + buildMemoryPolicyAppendix() : base) + harnessNotes + evolutionSubagents + pluginSubagentPresets
    },
  })
  await resourceLoader.reload()

  // Resident session cache: reuse the open AgentSession for this sessionId
  // instead of disposing + recreating every run (Phase 1 / Slice 1.1). Skill
  // set is the only rebuild trigger; model/thinkingLevel are hot-swapped.
  const skillFingerprint = computeSkillFingerprint(enabledSkillPaths)
  const cached = residentSessions.get(sessionId)
  let session: AgentSession
  let sessionManager: SessionManager

  if (cached && cached.skillFingerprint === skillFingerprint) {
    // Defense-in-depth: runRegistry.beginRun already gates concurrent runs on
    // the same sessionId, so a streaming resident session should never be
    // re-entered. If it somehow is (registry race), refuse rather than prompt
    // a busy session a second time.
    if (cached.session.isStreaming) {
      emit({ sessionId, runId, kind: 'error', ts: Date.now(), message: '会话忙碌', fatiaoCode: 'SESSION_BUSY' })
      return { ok: false, message: '会话忙碌', fatiaoCode: 'SESSION_BUSY' }
    }
    // Diff-apply model change on the resident session (no rebuild). The cached
    // model may be undefined before the first prompt, or differ from this run's
    // target — hot-swap it so a user's model switch takes effect without
    // disposing the open session (setModel records the change in the transcript).
    const cur = cached.session.model
    if (!cur || cur.provider !== llm.provider || cur.id !== llm.model) {
      try {
        await cached.session.setModel(model)
      } catch (e) {
        const raw = e instanceof Error ? e.message : String(e)
        const c = classifyAgentError(raw || '模型切换失败')
        emit({ sessionId, runId, kind: 'error', ts: Date.now(), message: c.message, fatiaoCode: c.code })
        return { ok: false, message: c.message, fatiaoCode: c.code }
      }
    }
    // thinkingLevel: runPiGoal has no per-run thinkingLevel target source yet,
    // so it follows the model (setModel) and is never independently re-applied
    // here. Add a setThinkingLevel diff once a target (e.g. an opts field) exists.
    session = cached.session
    sessionManager = cached.manager
    cached.lastUsedAt = Date.now()
  } else {
    // Cold start, or the enabled-skill set changed → rebuild the resident
    // session. Model/thinkingLevel changes no longer rebuild: they are
    // hot-swapped via setModel/setThinkingLevel in the cache-hit branch above.
    if (cached) {
      cached.session.dispose()
      residentSessions.delete(sessionId)
    }
    sessionManager = await openPiSessionManager(sessionCwd)

    try {
      syncCustomModelsToModelsJson(dataRoot)
    } catch {
      // fail-open: model json sync is cosmetic; never block a run
    }

    const created = await createAgentSession({
      cwd: sessionCwd,
      model,
      modelRuntime,
      resourceLoader,
      sessionManager,
      settingsManager,
    })
    session = created.session
    residentSessions.set(sessionId, {
      session,
      manager: sessionManager,
      lastUsedAt: Date.now(),
      skillFingerprint,
    })
  }

  // edit-last-user: abandon the stale original user turn by moving the leaf to
  // its parent, so the edited goal below becomes the original's sibling (the
  // stale turn + its assistant reply are excluded from replay context).
  // Runs on both cached and rebuilt paths: the resident SessionManager state is
  // the file leaf pointer, so resetLeaf/branch here is identical to the original.
  if (opts.editLastUser) {
    const lastUser = findLastUserEntryParentId(sessionManager)
    if (lastUser.kind === 'root') {
      sessionManager.resetLeaf()
    } else if (lastUser.kind === 'branch') {
      sessionManager.branch(lastUser.parentId)
    }
  }

  // Register steer handle on the current run so the host can inject text into the
  // live stream. Cleared in the finally-block (handle.steer = undefined) after
  // the run settles; the resident session itself stays open across runs.
  const handle = runRegistry.getRun(sessionId)
  if (handle) {
    const steer = async (
      text: string,
      attachments?: { name: string; relPath: string; size?: number }[],
    ): Promise<{ ok: boolean; reason?: string }> => {
      if (!session.isStreaming) return { ok: false, reason: 'not-streaming' }
      try {
        let steerText = text
        if (attachments?.length) {
          // Mirror agentIpc.ts:308 — attachments land in session dir + prefix text.
          steerText = buildAttachmentContext(sessionCwd, attachments) + '\n\n' + text
        }
        // sessionCwd ≡ resolveSessionStateDir(sessionId) — executeGoal 不传 dataRoot，两条链同源自默认 dataRoot
        await session.steer(steerText)
        return { ok: true }
      } catch (e) {
        return { ok: false, reason: String((e as { message?: string })?.message ?? e) }
      }
    }
    handle.steer = steer
  }

  const cards = createSessionCards({ sessionId, runId, cwd: sessionCwd, onEvent: emit })

  // Log session file for debugging
  const sessionFile = sessionManager.getSessionFile()
  if (sessionFile) {
    appendDiag(dataRoot, {
      phase: 'start',
      sessionId,
      piSessionFile: sessionFile,
    })
  }

  // Agent-first: pi coding tools + ask_user_question + subagents + harness
  session.setActiveToolsByName([
    'read',
    'bash',
    'edit',
    'write',
    ...listBridgedToolNames(),
    ...(capabilityEnabled(dataRoot, 'askUser') ? [ASK_USER_QUESTION_TOOL_NAME] : []),
    ...(capabilityEnabled(dataRoot, 'todo') ? [TODO_TOOL_NAME] : []),
    ...(capabilityEnabled(dataRoot, 'subagent')
      ? [AGENT_TOOL_NAME, GET_SUBAGENT_RESULT_TOOL_NAME, STEER_SUBAGENT_TOOL_NAME]
      : []),
    ...(memoryOn ? [...MEMORY_TOOL_NAMES] : []),
    ...(selfImproveWanted ? [...HARNESS_TOOL_NAMES] : []),
  ])

  // ── memory learn deps (built once model + runtime are ready) ──
  const learnAbort = new AbortController()
  const memoryDeps: MemoryLearnDeps | null = memoryOn
    ? {
        sessionId,
        dataRoot,
        completeSimple: async (prompt: string) => {
          try {
            const msg = await modelRuntime.completeSimple(
              model,
              { messages: [{ role: 'user' as const, content: prompt, timestamp: Date.now() }] },
              { signal: learnAbort.signal, maxTokens: 1024, temperature: 0.2 },
            )
            return assistantMessageText(msg)
          } catch {
            return ''
          }
        },
        signal: learnAbort.signal,
      }
    : null
  let assistantTextAccum = ''
  let learnDone = false

  async function finishLearn(): Promise<void> {
    if (!memoryDeps || learnDone) return
    try {
      await runEndLearn(memoryDeps, goal + '\n' + assistantTextAccum)
    } catch {
      // soft-fail
    } finally {
      learnDone = true
    }
  }

  // ── diag: run accumulator ─────────────────────────────────────
  let toolStartCount = 0
  let assistantTextChars = 0
  const eventTypeCounts: Record<string, number> = {}
  let lastStopReason: string | undefined
  let lastErrorMessage: string | undefined

  const unsubscribe = session.subscribe((event: AgentSessionEvent) => {
    eventTypeCounts[event.type] = (eventTypeCounts[event.type] || 0) + 1
    cards.onFrame(event)

    // Capture stopReason / errorMessage from the AssistantMessage on message_end.
    // pi-agent-core AgentEvent.message_end carries { message: AgentMessage }.
    if (event.type === 'message_end') {
      const msg = event.message
      if (msg && msg.role === 'assistant') {
        const am = msg as import('@earendil-works/pi-ai').AssistantMessage
        if (am.stopReason) lastStopReason = am.stopReason
        if (am.errorMessage) lastErrorMessage = am.errorMessage
        // Memory learn: review assistant turn content
        if (memoryDeps && assistantTextAccum) {
          onAssistantTurnEnd(memoryDeps, assistantTextAccum)
        }
      }
    }

    // Capture auto-retry failure.
    if (event.type === 'auto_retry_end') {
      if (!event.success && event.finalError) {
        lastStopReason = 'error'
        lastErrorMessage = event.finalError
      }
    }

    if (event.type === 'message_update') {
      const ame = event.assistantMessageEvent
      if (ame.type === 'text_delta') {
        assistantTextChars += ame.delta.length
        assistantTextAccum += ame.delta
        emit({ sessionId, runId, kind: 'assistant_text', ts: Date.now(), text: ame.delta })
      }
      if (ame.type === 'thinking_delta') {
        emit({ sessionId, runId, kind: 'assistant_thinking', ts: Date.now(), text: ame.delta })
      }
      return
    }
    if (event.type === 'tool_execution_start') {
      toolStartCount++
      const name = fromApiToolName(event.toolName)
      if (
        name === TODO_TOOL_NAME ||
        name === ASK_USER_QUESTION_TOOL_NAME ||
        isSubagentToolName(event.toolName) ||
        isSubagentToolName(name)
      ) return
      emit({
        sessionId,
        runId,
        kind: 'tool_start',
        ts: Date.now(),
        call: { name, args: event.args },
      })
      return
    }
    if (event.type === 'tool_execution_end') {
      const name = fromApiToolName(event.toolName)
      if (
        name === TODO_TOOL_NAME ||
        name === ASK_USER_QUESTION_TOOL_NAME ||
        isSubagentToolName(event.toolName) ||
        isSubagentToolName(name)
      ) return
      emit({
        sessionId,
        runId,
        kind: 'tool_end',
        ts: Date.now(),
        call: { name },
        ok: !event.isError,
        result: event.result,
        message: event.isError ? String(event.result) : undefined,
      })
      return
    }
  })

  const startTs = Date.now()

  const onAbort = () => {
    // Best-effort abort; session may already be settling.
    cancelAllSubagents(sessionId, 'parent_abort')
    void session.abort().catch(() => {})
  }

  if (signal.aborted) {
    unsubscribe()
    await cancelAndDrainSubagents(sessionId, 'parent_abort')
    void session.abort().catch(() => {})
    try {
      await finishLearn()
    } finally {
      // Do NOT dispose(): the resident session stays open across runs
      // (see residentSessions cache / computeSkillFingerprint).
      learnAbort.abort()
      const c = residentSessions.get(sessionId)
      if (c) c.lastUsedAt = Date.now()
    }
    await cards.flush()
    emit({ sessionId, runId, kind: 'cancelled', ts: Date.now() })
    return { ok: false, message: 'cancelled' }
  }

  signal.addEventListener('abort', onAbort, { once: true })

  // Memory learn: reset + record user goal
  if (memoryOn) {
    resetMemoryLearn(sessionId)
    onUserMessage(sessionId, goal)
  }

  try {
    await runWithAskUserContext(sessionId, () =>
      runWithTodoContext(sessionId, () =>
        runWithSubagentContext(sessionId, () => session.prompt(goal)),
      ),
    )
    const durationMs = Date.now() - startTs

    // User stop: session.abort() resolves prompt with stopReason 'aborted' (no throw).
    // Must emit cancelled — never E_MODEL_ERROR ("模型调用失败").
    if (signal.aborted || lastStopReason === 'aborted') {
      await finishLearn()
      await cards.flush()
      emit({ sessionId, runId, kind: 'cancelled', ts: Date.now() })
      appendDiag(dataRoot, {
        phase: 'end',
        sessionId,
        runId,
        ts: Date.now(),
        terminal: 'cancelled',
        durationMs,
        toolStartCount,
        assistantTextChars,
        lastStopReason: lastStopReason ?? null,
        lastErrorMessage: lastErrorMessage ?? null,
        eventTypeCounts,
      })
      return { ok: false, message: 'cancelled' }
    }

    // Real model failure stopReason → error.
    if (lastStopReason === 'error') {
      const c = classifyAgentError(lastErrorMessage || '模型调用失败')
      await finishLearn()
      await cards.flush()
      emit({ sessionId, runId, kind: 'error', ts: Date.now(), message: c.message, fatiaoCode: c.code })
      appendDiag(dataRoot, {
        phase: 'end',
        sessionId,
        runId,
        ts: Date.now(),
        terminal: 'error',
        durationMs,
        toolStartCount,
        assistantTextChars,
        lastStopReason: lastStopReason ?? null,
        lastErrorMessage: lastErrorMessage ?? null,
        fatiaoCode: c.code,
        eventTypeCounts,
      })
      return { ok: false, message: c.message, fatiaoCode: c.code }
    }

    if (toolStartCount === 0 && assistantTextChars === 0) {
      const c = classifyAgentError('模型无响应，请检查网络与模型配置')
      await finishLearn()
      await cards.flush()
      emit({ sessionId, runId, kind: 'error', ts: Date.now(), message: c.message, fatiaoCode: c.code })
      appendDiag(dataRoot, {
        phase: 'end',
        sessionId,
        runId,
        ts: Date.now(),
        terminal: 'error',
        durationMs,
        toolStartCount,
        assistantTextChars,
        lastStopReason: lastStopReason ?? null,
        lastErrorMessage: lastErrorMessage ?? null,
        fatiaoCode: c.code,
        eventTypeCounts,
      })
      return { ok: false, message: c.message, fatiaoCode: c.code }
    }

    await finishLearn()
    await cards.flush()
    emit({ sessionId, runId, kind: 'done', ts: Date.now(), ok: true })
    // Follow-ups scheduled by agentIpc (host) after return — keeps done instant + one code path.
    appendDiag(dataRoot, {
      phase: 'end',
      sessionId,
      runId,
      ts: Date.now(),
      terminal: 'done',
      durationMs,
      toolStartCount,
      assistantTextChars,
      lastStopReason: lastStopReason ?? null,
      lastErrorMessage: lastErrorMessage ?? null,
      eventTypeCounts,
    })
    return { ok: true, message: 'done' }
  } catch (err) {
    // User stop always wins — even if prompt threw a model-looking error.
    if (signal.aborted) {
      const durationMs = Date.now() - startTs
      await finishLearn()
      await cards.flush()
      emit({ sessionId, runId, kind: 'cancelled', ts: Date.now() })
      appendDiag(dataRoot, {
        phase: 'end',
        sessionId,
        runId,
        ts: Date.now(),
        terminal: 'cancelled',
        durationMs,
        toolStartCount,
        assistantTextChars,
        lastStopReason: lastStopReason ?? null,
        lastErrorMessage: lastErrorMessage ?? null,
        eventTypeCounts,
      })
      return { ok: false, message: 'cancelled' }
    }
    const raw = err instanceof Error ? err.message : String(err)
    const c = classifyAgentError(raw)
    const durationMs = Date.now() - startTs
    await finishLearn()
    await cards.flush()
    emit({ sessionId, runId, kind: 'error', ts: Date.now(), message: c.message, fatiaoCode: c.code })
    appendDiag(dataRoot, {
      phase: 'end',
      sessionId,
      runId,
      ts: Date.now(),
      terminal: 'error',
      durationMs,
      errorMessage: raw,
      fatiaoCode: c.code,
      toolStartCount,
      assistantTextChars,
      lastStopReason: lastStopReason ?? null,
      lastErrorMessage: lastErrorMessage ?? null,
      eventTypeCounts,
    })
    return { ok: false, message: c.message, fatiaoCode: c.code }
  } finally {
    signal.removeEventListener('abort', onAbort)
    unsubscribe()
    await cancelAndDrainSubagents(sessionId, 'parent_end')
    try {
      await finishLearn()          // no-op if already done
    } finally {
      learnAbort.abort()           // AFTER learn
      if (handle) handle.steer = undefined
      // Do NOT dispose(): the resident session stays open across runs
      // (see residentSessions cache / computeSkillFingerprint). The cache entry's
      // lastUsedAt is bumped so a future reaper (Phase 1.3) keeps it warm.
      clearRun(sessionId, runId)
      const c = residentSessions.get(sessionId)
      if (c) c.lastUsedAt = Date.now()
    }
  }
}

/**
 * Dispose the resident AgentSession for a sessionId and drop it from the cache.
 * Caller responsibility (Phase 1.3 reaper / session deletion) — not invoked
 * within this slice. Safe to call when no resident session exists.
 */
export function disposeResidentSession(sessionId: string): void {
  const c = residentSessions.get(sessionId)
  if (!c) return
  c.session.dispose()
  residentSessions.delete(sessionId)
}

/** Number of currently-cached resident sessions (for tests / reaper). */
export function getResidentSessionCount(): number {
  return residentSessions.size
}

let reaperTimer: ReturnType<typeof setInterval> | null = null

function reapResidentSessions(): void {
  const now = Date.now()
  const entries = [...residentSessions.entries()]
  // LRU pass: shrink past the cap, oldest first, skipping busy sessions.
  if (residentSessions.size > RESIDENT_SESSION_MAX) {
    const ordered = entries
      .filter(([, c]) => !c.session.isStreaming && c.session.pendingMessageCount === 0)
      .sort((a, b) => a[1].lastUsedAt - b[1].lastUsedAt)
    for (let i = 0; i < ordered.length && residentSessions.size > RESIDENT_SESSION_MAX; i++) {
      const [sessionId] = ordered[i]
      try {
        disposeResidentSession(sessionId)
        console.info(`[reaper] disposed resident session ${sessionId} (cap)`)
      } catch {
        // dispose should not throw
      }
    }
  }
  // Idle pass: dispose sessions untouched beyond the idle threshold.
  for (const [sessionId, c] of residentSessions.entries()) {
    if (c.session.isStreaming || c.session.pendingMessageCount > 0) continue
    if (now - c.lastUsedAt <= RESIDENT_SESSION_IDLE_MS) continue
    try {
      disposeResidentSession(sessionId)
      console.info(`[reaper] disposed resident session ${sessionId} (idle)`)
    } catch {
      // dispose should not throw
    }
  }
}

/** Start the reaper once at startup (idempotent). */
export function startResidentSessionReaper(): void {
  if (reaperTimer !== null) return
  reaperTimer = setInterval(reapResidentSessions, RESIDENT_REAPER_INTERVAL_MS)
  ;(reaperTimer as { unref?: () => void }).unref?.()
}
