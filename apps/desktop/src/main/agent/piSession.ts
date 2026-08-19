import type { AgentSessionEvent } from '@earendil-works/pi-coding-agent'
import type { Model } from '@earendil-works/pi-ai/compat'
import { resolveModel } from './resolveModel'
import { resolveLlmConfig } from './llmConfig'
import { createRunModelRuntime, resolveLegacyRunOverride } from './modelAuth'
import { buildSystemPrompt } from './systemPrompt'
import { detectShellRuntime } from './shellDetect'
import { fatiaoToolsExtension, fromApiToolName, listBridgedToolNames } from './piTools'
import { createBashWithHardTimeout } from './bashGuard'
import { wrapFileToolDefinitions } from './sandboxToolGuards'
import { getMainSettings } from '../settings/store'
import { memoryExtension, MEMORY_TOOL_NAMES } from './memory/memoryTools'
import { harnessExtension, HARNESS_TOOL_NAMES } from './harness/harnessTools'
import { loadHarnessState, formatPromptNotesForPrompt, formatEvolutionSubagentsForPrompt } from './harness/harnessStore'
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
import { beginAskUserRunContext, endAskUserRunContext, runWithAskUserContext } from './askUserUi'
import { beginApprovalRunContext, endApprovalRunContext } from './approvalQueue'
import type { PermissionConfig } from '@fatiao/shared'
import { askUserQuestionExtension, ASK_USER_QUESTION_TOOL_NAME } from './askUserTool'
import {
  todoExtension,
  TODO_TOOL_NAME,
  beginTodoRunContext,
  endTodoRunContext,
  runWithTodoContext,
} from './todo/todoTool'
import {
  subagentExtension,
  AGENT_TOOL_NAME,
  GET_SUBAGENT_RESULT_TOOL_NAME,
  STEER_SUBAGENT_TOOL_NAME,
  isSubagentToolName,
  beginSubagentRunContext,
  endSubagentRunContext,
  runWithSubagentContext,
  cancelAllSubagents,
  cancelAndDrainSubagents,
} from './subagent/subagentTool'
import { mkdirSync, readdirSync, statSync } from 'fs'
import { join, resolve, sep, relative, extname } from 'path'
import { homedir } from 'os'
import { agentDir as resolveAgentDir } from './agentPaths'
import { resolveSessionCwd } from '../session/store'
import { openPiSessionManager, findLastUserEntryParentId, resolvePiSessionDir } from './piSessionStore'
import { clearRun } from './toolCircuitBreaker'
import { AUTO_CARD_EXT, importSessionCwdFile } from '../artifact/tools'
import { assistantMessageText } from './followUps'

const SNAP_SKIP_DIRS = new Set(['pi-sessions', 'pi-subagents', 'node_modules', '.git'])

// 交付物 = 会话目录**顶层**文件；子目录 = 中间产物，不出卡。
function isTopLevelFile(sessionCwd: string, abs: string): boolean {
  const rel = relative(sessionCwd, abs).replace(/\\/g, '/')
  return rel.length > 0 && !rel.includes('/')
}

function emitFakeCreateCard(
  emit: (e: AgentEvent) => void,
  sessionId: string,
  runId: string,
  meta: { id: string; format: string; title: string; status: string },
): void {
  emit({
    sessionId,
    runId,
    kind: 'tool_end',
    ts: Date.now(),
    call: { name: 'artifact.create', args: {} },
    ok: true,
    result: { id: meta.id, format: meta.format, title: meta.title, status: meta.status },
  })
}

function snapshotSessionCwd(sessionCwd: string): Map<string, { mtimeMs: number; size: number }> {
  const out = new Map<string, { mtimeMs: number; size: number }>()
  let ents
  try {
    ents = readdirSync(sessionCwd, { withFileTypes: true })
  } catch {
    return out
  }
  for (const e of ents) {
    if (e.name.startsWith('.') || SNAP_SKIP_DIRS.has(e.name)) continue
    if (!e.isFile()) continue
    const ext = extname(e.name).toLowerCase()
    if (!AUTO_CARD_EXT.has(ext)) continue
    try {
      const st = statSync(join(sessionCwd, e.name))
      out.set(e.name, { mtimeMs: st.mtimeMs, size: st.size })
    } catch {
      /* skip */
    }
  }
  return out
}

// write / bash 产物：会话目录内用户向文件 → 导入 artifact + 伪 tool_end。
// 沙箱 worker 路径由 hostRunner fs.watch 兜底。
async function maybeImportWriteArtifact(opts: {
  sessionId: string
  runId: string
  sessionCwd: string
  args: { path?: string } | undefined
  emit: (e: AgentEvent) => void
}): Promise<boolean> {
  const p = opts.args?.path
  if (typeof p !== 'string') return false
  try {
    const abs = resolve(opts.sessionCwd, p)
    if (abs !== opts.sessionCwd && !abs.startsWith(opts.sessionCwd + sep)) return false
    if (!isTopLevelFile(opts.sessionCwd, abs)) return false
    const meta = await importSessionCwdFile({
      absPath: abs,
      sessionCwd: opts.sessionCwd,
      sessionId: opts.sessionId,
    })
    if (!meta) return false
    emitFakeCreateCard(opts.emit, opts.sessionId, opts.runId, meta)
    return true
  } catch {
    return false
  }
}

function resolveDataRoot(dataRoot?: string): string {
  if (dataRoot) return dataRoot
  if (process.env['FATIAO_DATA_ROOT']) return process.env['FATIAO_DATA_ROOT']
  if (process.platform === 'win32') {
    return join(process.env['APPDATA'] || join(homedir(), 'AppData', 'Roaming'), 'Fatiao')
  }
  return join(homedir(), '.fatiao')
}



function toPermissionConfig(
  input: PermissionConfig | 'default' | 'full' | undefined,
): PermissionConfig {
  if (typeof input === 'string') {
    return input === 'full' ? { approval: 'never' } : { approval: 'ask' }
  }
  return input ?? { approval: 'ask' }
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
  const agentMemoryWanted = getMainSettings().agentMemory !== false
  const factories: any[] = [
    fatiaoToolsExtension,
    (pi: any) => pi.registerTool(fileTools.read),
    (pi: any) => pi.registerTool(fileTools.write),
    (pi: any) => pi.registerTool(fileTools.edit),
    (pi: any) =>
      pi.registerTool(createBashWithHardTimeout(sessionCwd, shellRuntime.shellPath ?? undefined)),
    askUserQuestionExtension,
    todoExtension,
    subagentExtension,
  ]
  let memoryOn = false
  if (agentMemoryWanted) {
    factories.push(memoryExtension)
    memoryOn = true
  }
  const selfImproveWanted = getMainSettings().agentSelfImprove !== false
  if (selfImproveWanted) {
    factories.push((pi: any) => harnessExtension(pi, createMemoryOpsExecutor(dataRoot)))
  }
  const harnessNotes = selfImproveWanted
    ? formatPromptNotesForPrompt(await loadHarnessState(dataRoot))
    : ''
  const evolutionSubagents = selfImproveWanted
    ? await formatEvolutionSubagentsForPrompt(dataRoot)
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
      const base = buildSystemPrompt(shellRuntime, selfImproveWanted, opts.kbs)
      return (memoryOn ? base + buildMemoryPolicyAppendix() : base) + harnessNotes + evolutionSubagents
    },
  })
  await resourceLoader.reload()

  const sessionManager = await openPiSessionManager(sessionCwd)

  // edit-last-user: abandon the stale original user turn by moving the leaf to
  // its parent, so the edited goal below becomes the original's sibling (the
  // stale turn + its assistant reply are excluded from replay context).
  if (opts.editLastUser) {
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

  // Log session file for debugging
  const sessionFile = sessionManager.getSessionFile()
  if (sessionFile) {
    appendDiag(dataRoot, {
      phase: 'start',
      sessionId,
      piSessionFile: sessionFile,
    })
  }

  // HITL context for ask_user_question (Modal via agent:log / agent:answer)
  beginAskUserRunContext(sessionId, runId, emit)
  beginApprovalRunContext(sessionId, runId, emit, toPermissionConfig(opts.permissionMode))
  beginTodoRunContext(sessionId, runId, emit)
  beginSubagentRunContext(sessionId, runId, emit, signal, {
    sessionCwd,
    dataRoot,
    model,
    modelRuntime,
    // ponytail: SubagentRunDeps.permissionMode is a dead shim ('default'|'full')
    // with no read-only value, so a read-only parent sandbox cannot be expressed
    // here. Wire the parent's sandbox mode through when the shim is consumed.
    permissionMode: 'default',
    shellPath: shellRuntime.shellPath ?? undefined,
  })

  // Agent-first: pi coding tools + ask_user_question + subagents + harness
  session.setActiveToolsByName([
    'read',
    'bash',
    'edit',
    'write',
    ...listBridgedToolNames(),
    ASK_USER_QUESTION_TOOL_NAME,
    TODO_TOOL_NAME,
    AGENT_TOOL_NAME,
    GET_SUBAGENT_RESULT_TOOL_NAME,
    STEER_SUBAGENT_TOOL_NAME,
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
  // write 工具 args 缓存（tool_execution_end 无 args）
  const writeArgsByCallId = new Map<string, { path?: string }>()
  const bashSnapByCallId = new Map<string, Map<string, { mtimeMs: number; size: number }>>()

  const unsubscribe = session.subscribe((event: AgentSessionEvent) => {
    eventTypeCounts[event.type] = (eventTypeCounts[event.type] || 0) + 1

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
      if (name === 'write') writeArgsByCallId.set(event.toolCallId, event.args as { path?: string })
      if (name === 'bash') bashSnapByCallId.set(event.toolCallId, snapshotSessionCwd(sessionCwd))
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
      // write 产物兜底：写 .md 到会话目录 → 自动导入 artifact + 伪 tool_end，强制聊天卡预览
      if (name === 'write' && !event.isError) {
        void maybeImportWriteArtifact({
          sessionId,
          runId,
          sessionCwd,
          args: writeArgsByCallId.get(event.toolCallId),
          emit,
        })
      }
      if (name === 'bash' && !event.isError) {
        const before = bashSnapByCallId.get(event.toolCallId)
        if (before) {
          const after = snapshotSessionCwd(sessionCwd)
          void (async () => {
            for (const rel of after.keys()) {
              if (before.has(rel)) continue
              const meta = await importSessionCwdFile({
                absPath: resolve(sessionCwd, rel),
                sessionCwd,
                sessionId,
              })
              if (!meta) continue
              emitFakeCreateCard(emit, sessionId, runId, meta)
            }
          })()
        }
      }
      writeArgsByCallId.delete(event.toolCallId)
      bashSnapByCallId.delete(event.toolCallId)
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

  let done = false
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
    endSubagentRunContext(sessionId)
    endAskUserRunContext(sessionId)
    endApprovalRunContext(runId)
    endTodoRunContext(sessionId)
    try {
      await finishLearn()
    } finally {
      learnAbort.abort()
      session.dispose()
    }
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
    done = true
    const durationMs = Date.now() - startTs

    // User stop: session.abort() resolves prompt with stopReason 'aborted' (no throw).
    // Must emit cancelled — never E_MODEL_ERROR ("模型调用失败").
    if (signal.aborted || lastStopReason === 'aborted') {
      await finishLearn()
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
    // Drain children WHILE approval context still live (gated child tools on abort path).
    await cancelAndDrainSubagents(sessionId, 'parent_end')
    endSubagentRunContext(sessionId)
    endAskUserRunContext(sessionId)
    endApprovalRunContext(runId)
    endTodoRunContext(sessionId)
    try {
      await finishLearn()          // no-op if already done
    } finally {
      learnAbort.abort()           // AFTER learn
      session.dispose()
      clearRun(sessionId, runId)
    }
  }
}
