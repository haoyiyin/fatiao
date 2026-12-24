import type { AgentSession, AgentSessionEvent, SessionManager } from '@earendil-works/pi-coding-agent'
import type { Model } from '@earendil-works/pi-ai/compat'
import { resolveModel } from './resolveModel'
import { resolveLlmConfig } from './llmConfig'
import { resolveThinkingRequest } from './thinkingLevel'
import { getGlobalThinkingLevel } from '../settings/store'
import {
  createRunModelRuntime,
  getModelAuthGeneration,
  onModelAuthRuntimeInvalidated,
  resolveLegacyRunOverride,
  syncCustomModelsToModelsJson,
} from './modelAuth'
import { buildSystemPrompt } from './systemPrompt'
import { detectShellRuntime } from './shellDetect'
import { traceCategoryField, safeSystemPromptPreview } from './traceEvents'
import { toolResultText } from './toolResultText'
import {
  NAMELESS_TOOL_CALL,
  NAMELESS_TOOL_GUARD_KEY,
  NudgeGuard,
  namelessToolNudge,
  parseNamelessToolCall,
  parseUnknownToolName,
  unknownToolNudge,
} from './unknownToolNudge'
import { reportSkillDiagnostics } from './skillDiagnostics'
import { resolveRunSkillPaths } from './skillPaths'
import { fatiaoToolsExtension, fromApiToolName, isMcpToolName, listBridgedToolNames } from './piTools'
import { getTool } from '../tools/registry'
import { parametersForRegistry } from './toolTypebox'
import { createBashWithHardTimeout } from './bashGuard'
import { wrapFileToolDefinitions } from './sandboxToolGuards'
import { loadPackPiExtensions, resolvePiFactories } from '../pluginHost/packPiExtensions'
import { callHostService, listPackAgentHooks, requireHostModule } from '../plugins/hostBridge'
import { listAgentSeatSilentApiNames } from '../pluginRuntime'
import { beginAgentToolRunContext, endAgentToolRunContext, getAgentToolRunContext } from './agentToolRunContext'
import { appendDiag } from './agentDiag'
import { appendEstimateGapDiag, emitContextUsage, readContextUsage, compactBeforeWindowDrop, lastAssistantModelFromEntries } from './contextUsage'
import type { AgentEvent } from './types'
import {
  classifyAgentError,
  shouldWarnContextStuck,
  contextStuckWarnBucket,
  CONTEXT_STUCK_DIAG_PHASE,
} from './agentErrors'
import {
  CONTEXT_OVERFLOW_RETRY_PHASE,
  CONTEXT_SLIM_ERROR_PHASE,
  CONTEXT_SLIM_PHASE,
  clearAggressiveSlim,
  createContextSlimExtension,
  liveModelFromContext,
  requestAggressiveSlim,
  toolDeclarationChars,
} from './contextSlim'
import {
  MODEL_FALLBACK_PHASE,
  MODEL_SWITCHED_NOTICE_KEY,
  OUTPUT_TRUNCATED_NOTICE_KEY,
  collectModelWindowRows,
  minimalPayloadExceedsWindow,
  minimalPayloadTokens,
  pickLargerWindowModel,
} from './modelFallback'
// issue #193 wave 2 (steps 2 + 3): ONE chunked, model-aware summariser for pi's
// `session_before_compact`, shared with the sandbox seat (same module, no copy).
import {
  canonicalCompactorModels,
  createCompactionSummaryExtension,
  makeRuntimeAsk,
  modelKey,
  type CompactorModel,
} from './compactionSummary'
import { runWithAskUserContext } from './askUserUi'
// issue #202 rung 1+2: the idle-compaction decision module (wave 1). The seat only
// arms/cancels it here; every decision lives in that module.
import { armIdleCompaction, cancelIdleCompaction, abortIdleCompactionAndWait } from './idleCompaction'
import { createToolApprovalExtension, decideToolCall } from './toolApproval'
import { createHostMemoryExtension } from '../memory/index'
import { getCurrentAgentSessionId, getCurrentAgentRunId } from './runContext'
import { ASK_QUESTION_TOOL_NAME, createHostAskExtension } from './hostAskTool'
import { TODO_TOOL_NAME, createHostTodoExtension } from './todo/tool'
import {
  HostSubagentSessionRegistry,
  SUBAGENT_TOOL_NAMES,
  createHostSubagentExtension,
} from './subagent/tools'
import { readSubagentConfig } from './subagent/presets'
import { MEMORY_TOOL_NAMES } from './piToolNames'
import { mkdirSync } from 'fs'
import { join } from 'path'
import { homedir } from 'os'
import { agentDir as resolveAgentDir } from './agentPaths'
import { resolveSessionCwd, resolveSessionAbsolutePath, getSessionEntry } from '../session/store'
import { resolveBotId } from '../session/paths'
import { resolveBotBashCredentials } from '../bots/credentials/store'
import { openPiSessionManager, findLastUserEntryParentId, resolveTranscriptDir, rederiveAgentContext } from './piSessionStore'
import { setBridgeDataRoot } from './bridgePolicy'
import { clearRun } from './toolCircuitBreaker'
import { runRegistry } from './runRegistry'
import { buildAttachmentContext } from './attachmentContext'
import { abortKeepingQueue, type QueueSnapshot } from './queueOps'
import {
  MODEL_IDLE_TIMEOUT_DIAG_PHASE,
  installModelStreamIdleTimeout,
  isTimeoutSuspected,
  modelRequestSettings,
} from './modelRequestPolicy'
import { modelRetryDiagRow } from './agentErrors'
import {
  attachResidentForwarder,
  computePromptInputsFingerprint,
  getResident,
  setResident,
  disposeResidentSession,
  currentTurnId,
} from './residentSessions'
// Resident pi session cache (Phase 1 / Slice 1.1) + always-on queue forwarder
// (Phase 2 / Slice 2.1) moved to ./residentSessions. The Map, reaper, and the
// session-create attached forwarder all live there; this module routes through
// getResident/setResident/deleteResident.

function resolveDataRoot(dataRoot?: string): string {
  if (dataRoot) return dataRoot
  if (process.env['FATIAO_DATA_ROOT']) return process.env['FATIAO_DATA_ROOT']
  if (process.platform === 'win32') {
    return join(process.env['APPDATA'] || join(homedir(), 'AppData', 'Roaming'), 'Fatiao')
  }
  return join(homedir(), '.fatiao')
}

// Host-level subagent registry for the in-process seat (issue #117). The
// per-run child factory and emitter ride the agent tool run context; the
// registry itself stays process-wide so cancellation helpers work without any
// pack service indirection.
const directSubagentRegistry = new HostSubagentSessionRegistry()
let directSubagentDataRoot = resolveDataRoot()
directSubagentRegistry.deps = {
  getConfig: (_sessionId, botId) => readSubagentConfig(directSubagentDataRoot, botId),
  requireActiveRun: true,
}

/** Cancel directly-running subagent children for one session or every session. */
export async function cancelDirectSubagents(
  sessionId?: string,
  reason = 'cancelled',
): Promise<void> {
  if (sessionId) {
    await directSubagentRegistry.cancelSession(sessionId, reason)
    return
  }
  await directSubagentRegistry.cancelAll(reason)
}

/** Clear a deleted session's subagent work (best-effort). */
export function clearDirectSubagentSession(sessionId: string): void {
  void directSubagentRegistry.clearSession(sessionId)
}

/**
 * Slice 1A: pi-side tool-call identity, copied verbatim — never fabricated.
 *
 * `@earendil-works/pi-agent-core` declares `toolCallId: string` (required) on
 * `tool_execution_start` / `tool_execution_update` / `tool_execution_end`
 * (`dist/types.d.ts`), so in practice every frame carries one. The guard below
 * still exists for three reasons: (1) the field is read off a widened local
 * shape rather than a fresh pi re-export, (2) an empty-string id is treated as
 * absent so a degenerate producer never stamps a shared '' key that would
 * collide across rows, and (3) no-id must degrade to the legacy markerless
 * path, never to a synthesized id — correlating a row by name/args/order is
 * exactly the fragility Slice 1A removes.
 *
 * Invariant: the value returned for a start frame is byte-identical to the one
 * returned for its matching end frame, because both read the same pi field.
 */
function toolCallIdField(
  event: { toolCallId?: unknown },
): { toolCallId?: string } | Record<string, never> {
  const id = typeof event.toolCallId === 'string' ? event.toolCallId : ''
  return id ? { toolCallId: id } : {}
}

// Issue #13 ③: last "context stuck above the window, nothing compacted"
// percentile BUCKET already recorded per session. The signal is deliberately not
// per-run noise: one diag row per 50% band, and the entry is dropped when the
// context falls back under 100% so a later stuck state is recorded again.
// Module-level (not per-run) so it survives across the runs of a resident
// session. User-visible copy: NONE (diag only).
const contextStuckWarnedBucket = new Map<string, number>()

// MCP tools reach pi only through `fatiaoToolsExtension` while a session is
// BUILT, so a resident session keeps its tool set: a later connect/disable or a
// same-name schema change must rebuild it on the NEXT run (never mid-run).
const residentMcpToolset = new WeakMap<AgentSession, string>()

// ── #316: auth-runtime generation of a resident session ─────────────────────
// A resident AgentSession closes over the `modelRuntime` it was created with.
// OAuth login/logout bumps `getModelAuthGeneration()` and drops the singleton,
// but a reused resident session would keep the PRE-login runtime — the user
// signs in to a new provider and the already-open chat still answers
// `No API key for <provider>/<model>`. Recording the generation beside the
// session turns that into a rebuild on the next turn (the rebuilt path creates
// a fresh run runtime from disk credentials).
const residentAuthGeneration = new WeakMap<AgentSession, number>()

/** Diag phase: a cached resident session was rebuilt for a rotated auth runtime. */
const AUTH_RUNTIME_REBUILD_PHASE = 'auth.runtime.rebuild'

/**
 * Idle resident sessions are disposed eagerly when the auth runtime rotates, so
 * a signed-out provider's runtime does not linger. BUSY sessions are left alone
 * (dispose would kill an in-flight prompt); their next turn rebuilds through
 * the generation check in runPiGoal. Best-effort: never throws.
 */
const authTrackedResidentIds = new Set<string>()
onModelAuthRuntimeInvalidated(() => {
  for (const trackedId of [...authTrackedResidentIds]) {
    const resident = getResident(trackedId)
    if (!resident) {
      authTrackedResidentIds.delete(trackedId)
      continue
    }
    if (resident.session.isStreaming || resident.session.pendingMessageCount > 0 || resident.session.isCompacting) {
      continue
    }
    try {
      disposeResidentSession(trackedId)
      authTrackedResidentIds.delete(trackedId)
    } catch {
      /* dispose should not throw; keep the id so the next turn rebuilds */
    }
  }
})

/** Diag phase: a cached resident session was rebuilt for a changed MCP toolset. */
const MCP_TOOLSET_REBUILD_PHASE = 'mcp.toolset.rebuild'

/** JSON with sorted keys — the fingerprint must not depend on object key order. */
function stableJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null'
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`
  const row = value as Record<string, unknown>
  const keys = Object.keys(row).sort()
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableJson(row[k])}`).join(',')}}`
}

/**
 * Fingerprint of the MODEL-FACING shape of every bridged MCP tool right now:
 * name + description + parameters. Names alone are not enough — a server can
 * change a tool's schema/description without renaming it, and the cached
 * session would keep sending the old schema to the model. Sorted, so a re-sync
 * that reconnects identical defs never looks like a change.
 */
export function mcpToolsetSignature(names: readonly string[] = listBridgedToolNames()): string {
  const rows = [...new Set(names.filter(isMcpToolName))].sort().map((apiName) => {
    const registryName = fromApiToolName(apiName)
    const def = getTool(registryName)
    let parameters: unknown
    try {
      parameters = parametersForRegistry(registryName)
    } catch {
      // No resolvable schema ⇒ the tool cannot be called anyway; its NAME still
      // has to count so registering/unregistering it moves the fingerprint.
      parameters = null
    }
    return [apiName, def?.description ?? '', parameters]
  })
  return stableJson(rows)
}

/**
 * `true` when a cached resident session was built with a different MCP toolset
 * than this run would register (`undefined` = not provably current ⇒ rebuild;
 * the rebuild records the value, so that cannot loop).
 */
export function mcpToolsetNeedsRebuild(previous: string | undefined, current: string): boolean {
  return previous !== current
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
    editLastUser?: boolean
    kbs?: Array<{ id: string; name: string }>
    /** Per-run skill override; omitted = global enabled set, [] = no skills. */
    skillPaths?: string[]
    /**
     * #183 — this run's TRIGGER prompt must stay out of the chat surface. The
     * live half is emitted by agentIpc; the durable half is the one `__entryId`
     * ui-event written below (see the message_end(user) branch).
     */
    hiddenUserTurn?: boolean
    /** #286 — owner bot this run belongs to (drives memory/skills/model resolution). */
    botId?: string
    /** Channel adapter prompt appendix (external IM sessions only; absent for desktop runs). */
    channelAppendix?: string
  },
): Promise<{ ok: boolean; message: string; fatiaoCode?: string }> {
  const emitRaw = (e: AgentEvent) => opts.onEvent(e)
  // Slice 1: stamp every in-process producer event with the current turn marker
  // (no-op when no turn has started — legacy tolerance). The initial user_message
  // is stamped by executeGoal; resident-forwarded user_message by the forwarder.
  const emit = (e: AgentEvent) => {
    const m = currentTurnId(sessionId, runId)
    emitRaw({ ...e, turnId: e.turnId ?? m?.turnId, turnSeq: e.turnSeq ?? m?.turnSeq })
  }
  const { sessionId, runId, signal } = opts

  // issue #202 rung 1: a new user turn supersedes any pending idle pre-compaction
  // for this session — cancel it (and forget the anti-thrash memo, because the
  // context really is about to change) BEFORE the resident lookup, so a timer
  // armed by the previous settle can never fire into this run.
  cancelIdleCompaction(sessionId, { forgetMemo: true })

  const llm = resolveLlmConfig({ dataRoot: opts.dataRoot, override: opts.modelOverride, botId: opts.botId })
  const dataRoot = resolveDataRoot(opts.dataRoot)
  // Run-start wiring: toolCapability reads the module-level dataRoot.
  // Set before any tool def is built or invoked, so family risk/gates are correct.
  setBridgeDataRoot(dataRoot)
  // Complete only because the run-start seam (agentIpc.executeGoal) waited for
  // the MCP host's background sync before either seat snapshots its tools.
  const bridgedToolNames = listBridgedToolNames()

  // #316: snapshot the auth generation BEFORE composing this run's runtime. A
  // rotation that lands later (between this line and the resident-session build)
  // then leaves the recorded generation stale, so the next turn rebuilds instead
  // of silently reusing a runtime composed mid-login.
  const runAuthGeneration = getModelAuthGeneration()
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
  // Per-run skill set (agent-bot port): validated + jailed inside dataRoot.
  // undefined → global enabled set (today's behaviour). Fail closed before any
  // session/prompt work on a bad path.
  const runSkillResolution = resolveRunSkillPaths({ dataRoot, requested: opts.skillPaths })
  if (!runSkillResolution.ok) {
    const msg = runSkillResolution.error ?? 'invalid skillPaths'
    // Raw message (no classifyAgentError): the offending path must survive to
    // the UI, never be flattened into "模型调用失败".
    emit({ sessionId, runId, kind: 'error', ts: Date.now(), message: msg })
    endAgentToolRunContext(sessionId, runId)
    return { ok: false, message: msg }
  }
  const runSkillPaths = runSkillResolution.paths
  process.env['PI_CODING_AGENT_DIR'] = agentDir

  // Shell before factories (bash guard needs path)
  const shellRuntime = detectShellRuntime()
  // PORT C: pack extensions may create child pi sessions (pack owns policy and
  // tools). Implemented inside runPiGoal (not imported) because it needs the
  // per-run model runtime + resolved model — `model` is assigned later, but this
  // closure only runs when a pack actually calls it, after setup completes.
  const packCreateChildSession = async (opts: unknown): Promise<unknown> => {
    const o = (opts && typeof opts === 'object' ? opts : {}) as Record<string, unknown>
    const str = (v: unknown, d = ''): string => (typeof v === 'string' ? v : d)
    const agentId = str(o.agentId, `pack_${runId.slice(0, 8)}`)
    if (str(o.prompt) === '') throw new Error('createChildSession requires a prompt')
    const { runChildSession } = await import('./childSession')
    // Tie the child to the parent run's own signal so it can never outlive the
    // run. Pass it directly: runChildSession installs a one-shot abort listener
    // and removes it when the child settles, so no extra wrapper/cleanup is
    // needed here (an earlier wrapper detached at handle-return, which let a
    // child survive a later parent abort).
    return await runChildSession({
      agentId,
      prompt: str(o.prompt),
      name: str(o.name, 'Pack child'),
      description: str(o.description, 'pack-created session'),
      sessionCwd,
      parentRunId: runId,
      dataRoot,
      sandbox: false,
      model,
      modelRuntime,
      shellPath: shellRuntime.shellPath ?? undefined,
      signal,
      parentSessionId: sessionId,
      onTextDelta: () => {},
      onToolActivity: () => {},
    })
  }

  // Agent-seat run context: agent-seat pack tools execute in THIS seat, so the
  // host publishes the run's identity + emitter + child factory for them. A
  // sandbox run has no main-side context on purpose (its tools run in the
  // worker); ask/subagent then fail closed rather than act on the wrong seat.
  // PORT B: pack-owned extensions. A pack may ship extension.js (legacy pi-extension.js); when it
  // does, its factories REPLACE the host builtin for that capability. The api is
  // built here (in-process host) — the SAME module is loaded in the sandbox
  // worker via workerPackPi.ts with a worker-shaped api. Fail-closed: the loader
  // never throws, so a bad pack degrades to the host builtin, and the capability
  // gate below still decides whether the factory runs at all.
  const loadedPackPi = await loadPackPiExtensions(dataRoot, {
    dataRoot,
    agentDir,
    cwd: sessionCwd,
    sessionId,
    botId: opts.botId,
    seat: 'inproc',
    require: (id, slug) => requireHostModule(id, slug),
    hostCall: (name, args, slug) => callHostService(name, args, slug),
    // Pack progress events reach the renderer through the SAME emit closure the
    // agent run uses (sessionId/runId stamping + turn marker applied there).
    // Identity fields are applied AFTER the pack event so a pack cannot spoof
    // another session/run by supplying its own sessionId/runId/ts.
    emitEvent: (event) => {
      emit({ ...(event as object), sessionId, runId, ts: Date.now() } as AgentEvent)
    },
    createChildSession: packCreateChildSession,
  })
  const factories: any[] = [
    fatiaoToolsExtension,
    // Auto-approval gate (2026-09-27): every tool call gets a verdict — read-only
    // tools by code, everything else by one cached LLM call. Fail-closed on
    // timeout/error. Identity comes from the run's AsyncLocalStorage.
    createToolApprovalExtension(async ({ toolName, args }) => {
      const sid = getCurrentAgentSessionId()
      const rid = getCurrentAgentRunId()
      return decideToolCall({
        ...(sid ? { sessionId: sid } : {}),
        ...(rid ? { runId: rid } : {}),
        toolName,
        args,
      })
    }),
    (pi: any) => pi.registerTool(fileTools.read),
    (pi: any) => pi.registerTool(fileTools.write),
    (pi: any) => pi.registerTool(fileTools.edit),
    (pi: any) =>
      pi.registerTool(
        createBashWithHardTimeout(
          sessionCwd,
          shellRuntime.shellPath ?? undefined,
          undefined,
          undefined,
          async (credentialIds) => {
            try {
              let botId = 'default'
              try {
                botId = resolveBotId(opts.botId, getSessionEntry(sessionId)?.botId, sessionId)
              } catch {
                botId = opts.botId ?? 'default'
              }
              const resolved = resolveBotBashCredentials(dataRoot, botId, credentialIds)
              if (!resolved.ok) return { ok: false, error: resolved.error }
              return { ok: true, env: resolved.env, secrets: resolved.secrets }
            } catch (err) {
              return { ok: false, error: err instanceof Error ? err.message : String(err) }
            }
          },
        ),
      ),
  ]
  // Capability gates drive the active-tool list the host composes. Each
  // capability's tools + prompt contribution are pack-owned (`extension.js`);
  // a pack that ships no extension contributes nothing (fail-closed).
  factories.push(
    await createHostMemoryExtension({
      dataRoot,
      botId: opts.botId,
      sessionId,
      completeOnce: async (args) =>
        callHostService('completeOnce', { ...args, botId: args.botId ?? opts.botId }, 'memory'),
      log: (...args) => console.warn('[memory]', ...args),
    }),
  )
  // Generic hook key: no capability gate — a pack that ships no agentHooks
  // contributes nothing (resolvePiFactories returns []), zero cost.
  factories.push(...resolvePiFactories(loadedPackPi, 'agentHooks'))
  // Host-owned parent-only tools (issue #117): ask_question, todo helper and the
  // subagent spawn/result/steer surface. Child sessions never receive these.
  directSubagentDataRoot = dataRoot
  directSubagentRegistry.deps = {
    getConfig: (_sessionId, botId) => readSubagentConfig(dataRoot, botId),
    requireActiveRun: true,
  }
  factories.push(
    createHostAskExtension({
      sessionId,
      askQuestion: async (payload) => {
        const { raiseAskUser } = await import('./askUserUi')
        const { answer } = await raiseAskUser(payload, sessionId)
        return answer
      },
    }),
  )
  const hostTodoExtension = createHostTodoExtension({
    sessionId,
    dataRoot,
    emitAgentEvent: (event) =>
      emit({ ...(event as object), sessionId, runId, ts: Date.now() } as AgentEvent),
  })
  if (hostTodoExtension) factories.push(hostTodoExtension)
  factories.push(
    createHostSubagentExtension({
      registry: directSubagentRegistry,
      dataRoot,
      botId: opts.botId,
      sessionCwd,
      emitEvent: (event) =>
        emit({ ...(event as object), sessionId, runId, ts: Date.now() } as AgentEvent),
      createChildSession: packCreateChildSession,
    }),
  )
  //
  // Resident sessions reuse the FIRST run's extension factories, so the runId is
  // resolved at hook time (via the per-run agentToolRunContext keyed by the
  // stable sessionId) instead of captured in the closure. sessionId is stable
  // for a resident session, so capturing it is fine.
  const currentRunId = (): string | undefined => getAgentToolRunContext(sessionId)?.runId
  const packAgentHooks = listPackAgentHooks()
  const packAgentHooksFactory = (pi: any): void => {
    const before = packAgentHooks.filter((h) => h.beforeAgentStart.length > 0)
    const settled = packAgentHooks.filter((h) => h.settled.length > 0)
    if (before.length === 0 && settled.length === 0) return
    if (before.length > 0) {
      pi.on('before_agent_start', async (event: { systemPrompt?: string }) => {
        const base = typeof event?.systemPrompt === 'string' ? event.systemPrompt : ''
        let systemPrompt = base
        for (const { slug, beforeAgentStart } of before) {
          for (const fn of beforeAgentStart) {
            try {
              const res = await fn({ sessionId, runId: currentRunId(), systemPrompt })
              if (res && typeof res.systemPrompt === 'string') systemPrompt = res.systemPrompt
            } catch (err) {
              console.error(`[agentSession] pack '${slug}' before_agent_start failed:`, err)
            }
          }
        }
        return systemPrompt === base ? undefined : { systemPrompt }
      })
    }
    if (settled.length > 0) {
      pi.on('agent_settled', async () => {
        for (const { slug, settled: hooks } of settled) {
          for (const fn of hooks) {
            try {
              await fn({ sessionId, runId: currentRunId() })
            } catch (err) {
              console.error(`[agentSession] pack '${slug}' agent_settled failed:`, err)
            }
          }
        }
      })
    }
  }
  factories.push(packAgentHooksFactory)

  // Slice 2A: single source of truth for the composed system prompt. Consumed by
  // systemPromptOverride (per session reload) and once by the prompt preview
  // event. Pack extensions contribute their own prompt text via
  // `pi.on('before_agent_start')`; the host adds nothing per capability.
  const channelAppendix =
    typeof opts.channelAppendix === 'string' && opts.channelAppendix.trim()
      ? opts.channelAppendix
      : ''
  const composeSystemPrompt = (): string => {
    const base = buildSystemPrompt(shellRuntime, opts.kbs, dataRoot, {}, opts.botId)
    if (!channelAppendix) return base
    return base ? `${base}\n${channelAppendix}` : channelAppendix
  }

  // Per-run system-prompt INPUTS (enabled skills + @-KB list). Declared here —
  // before the extension factories — because the pre-send slim hook below keys
  // its composed-prompt memo on it; a resident session reuses the FIRST run's
  // factories, so the fingerprint (not the string) is what identifies a prompt
  // composition. Rebuild-on-change is enforced by the resident cache lookup.
  const basePromptInputsFingerprint = computePromptInputsFingerprint({
    skillPaths: runSkillPaths,
    kbs: opts.kbs,
    botId: opts.botId,
  })
  const promptInputsFingerprint = channelAppendix
    ? `${basePromptInputsFingerprint}\u0000${channelAppendix}`
    : basePromptInputsFingerprint

  // ── pre-send context slimming (product decision: silent, no jargon) ──────
  // Before each provider request, if the request would not fit the window of
  // the model it targets, the MESSAGE ARRAY OF THAT REQUEST is slimmed to a
  // budget (contextBudget.ts). Only the request is touched — the UI transcript,
  // the on-disk session and pi's own agent state are byte-identical after this
  // hook (pi applies it through `emitContext` → `structuredClone` →
  // `transformContext`, i.e. into the agent loop's local variable).
  //
  // Registered LAST so it sees the final context (pack `context` hooks have
  // already run) and budgets exactly what pi is about to send. Every input is a
  // getter resolved at hook time — never a captured value: a resident session
  // reuses this factory list across runs and model switches.
  factories.push(
    createContextSlimExtension({
      model: (ctx) => liveModelFromContext(ctx) ?? { id: model.id, contextWindow: model.contextWindow },
      sessionId: () => sessionId,
      session: () => session,
      systemPrompt: composeSystemPrompt,
      promptKey: () => promptInputsFingerprint,
      compaction: () => settingsManager.getCompactionSettings(),
      // issue #193 step 1: pi's own cut point reads this setting, so the
      // window-clamped value must reach pi's live settings — not just this
      // hook's budget. `applyOverrides` deep-merges into the object
      // `getCompactionSettings()` reads (settings-manager.js:300), so the next
      // `_checkCompaction` sees it. Re-applied per request by design: `save()`
      // can re-merge from globals. (settingsManager is declared below; the
      // callback only runs at hook time, after it exists.)
      applyCompactionBudget: ({ keepRecentTokens }) =>
        settingsManager.applyOverrides({ compaction: { keepRecentTokens } }),
      onSlim: (diag) =>
        appendDiag(dataRoot, { ...diag, phase: CONTEXT_SLIM_PHASE, sessionId, runId, ts: Date.now() }),
      onError: (err) =>
        appendDiag(dataRoot, {
          phase: CONTEXT_SLIM_ERROR_PHASE,
          sessionId,
          runId,
          ts: Date.now(),
          error: err instanceof Error ? err.message : String(err),
        }),
    }),
  )

  // ── model choice inputs for the compaction summariser (issue #193 wave 2) ──
  // `pendingCompactorExclude` is the model the session is about to switch TO;
  // `compactBeforeSwitch` sets it while pi is compacting for that switch, so the
  // summariser can never be the model that is about to fail. Cleared for every
  // other compaction (threshold / overflow without a switch) — there the live
  // model is a legitimate summariser as long as it can hold the request.
  let pendingCompactorExclude: string | null = null
  /** Host-supplied ordered candidates: live model → last transcript model →
   *  largest configured window. Resolved at HOOK time (resident sessions reuse
   *  this factory list across runs and model switches). */
  const compactorCandidates = (): CompactorModel[] => {
    const raw: unknown[] = []
    try {
      if (session?.model) raw.push(session.model)
    } catch {
      /* session not constructed yet — the registry list below still applies */
    }
    try {
      // The transcript only records `{providerId, modelId}` — resolve it to the
      // registry entry so it carries a contextWindow (an unresolved id would be
      // a candidate that can never "hold" the input).
      const prev = lastAssistantModelFromEntries(sessionManager.getBranch())
      if (prev) raw.push(resolveModel(modelRuntime, prev.providerId, prev.modelId))
    } catch {
      /* no branch yet, or the model is no longer resolvable */
    }
    // Largest configured window last: only reached when neither of the two
    // models above can hold the request.
    let widest: Model<any> | undefined
    try {
      const rows = collectModelWindowRows(modelRuntime)
      let best = 0
      for (const row of rows) {
        const window = typeof row.contextWindow === 'number' ? row.contextWindow : 0
        if (window > best) {
          best = window
          widest = resolveModel(modelRuntime, row.providerId, row.modelId)
        }
      }
    } catch {
      /* registry unavailable — the two models above are all we have */
    }
    if (widest) raw.push(widest)
    return canonicalCompactorModels(raw)
  }

  // ── issue #193 wave 2 (steps 2 + 3): pi's summarisation is REPLACED here ──
  // pi's three compaction paths (`manual` / `threshold` / `overflow`) all call
  // `compact(preparation, session.model, …)` and `generateSummary` then puts ALL
  // discarded history into ONE request (no total cap). On a long session that
  // request overflows, `_overflowRecoveryAttempted` is already spent and the run
  // dies — and on the overflow path the summariser IS the model that just
  // failed. This handler returns `{compaction}` (pi then skips its own
  // summarisation for all three reasons) with a model that can HOLD the input
  // and chunked requests when none can. It returns `undefined` on every
  // incomplete/failed path, so pi's own behaviour is the fallback and a run is
  // never aborted. Registered AFTER the slim extension: the slim hook decides
  // what reaches the provider, this hook only replaces the summary text.
  //
  // Everything is a getter: a resident session reuses this factory list across
  // runs and model switches, so a captured model/window would go stale.
  factories.push(
    createCompactionSummaryExtension({
      // Same shared model-resolution stack the rest of this seat uses
      // (`resolveModel`) and the same one-shot `completeSimple` call
      // `makeRefineCompleteSimple` makes — no second resolver.
      ask: makeRuntimeAsk(modelRuntime, (providerId, modelId) =>
        resolveModel(modelRuntime, providerId, modelId),
      ),
      // Host-supplied ORDER (never guessed in the pure module): the live session
      // model, the last assistant model from the transcript, then the largest
      // configured window.
      candidates: () => compactorCandidates(),
      // Never summarise with the model the session is about to switch TO.
      exclude: () => pendingCompactorExclude,
      reserveTokens: () => settingsManager.getCompactionSettings().reserveTokens,
      sessionId,
      runId,
      onDiag: (row) => appendDiag(dataRoot, { ...row, ts: Date.now() }),
    }),
  )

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
    transcriptDir: resolveTranscriptDir(resolveSessionAbsolutePath(sessionId) ?? sessionCwd),
    provider: llm.provider,
    model: llm.model,
    bridgedToolCount: bridgedToolNames.length,
    bridgedToolNames,
    agentMemory: true,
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
    endAgentToolRunContext(sessionId, runId)
    return { ok: false, message: c.message, fatiaoCode: c.code }
  }

  let model: Model<any>
  try {
    model = resolveModel(modelRuntime, llm.provider, llm.model)
  } catch (e) {
    const raw = e instanceof Error ? e.message : String(e)
    const c = classifyAgentError(raw)
    emit({ sessionId, runId, kind: 'error', ts: Date.now(), message: c.message, fatiaoCode: c.code })
    endAgentToolRunContext(sessionId, runId)
    return { ok: false, message: c.message, fatiaoCode: c.code }
  }

  // #84 — the run's thinking level is decided HERE, once, from the single global
  // preference (`minimal|low|medium|high|xhigh|max|ultra`, default `medium`).
  // `resolveThinkingRequest` turns it into the pi vocabulary (`SimpleStreamOptions
  // .reasoning`) for what this model actually declares in `thinkingLevelMap`:
  // `minimal..max` walk DOWN from the target (up-clamp to the floor only when the
  // model has nothing at/below it), `ultra` takes the model's HIGHEST positive
  // rung. `null` happens only for a model with no positive rung at all and means
  // "send no reasoning override". A product label can never reach pi or a wire field.
  const requestedThinking = getGlobalThinkingLevel()
  const thinkingLevel = resolveThinkingRequest(model, requestedThinking)?.reasoning
  appendDiag(dataRoot, {
    phase: 'thinking.level',
    sessionId,
    runId,
    ts: Date.now(),
    ok: true,
    message: `${model.provider}/${model.id} requested=${requestedThinking} → ${thinkingLevel ?? 'no override'}`,
  })

  // Phase 1 peel: pi packages are externalized (ESM-only) — load via dynamic
  // import; native import() works from CJS main, require() would fail.
  const { createAgentSession, DefaultResourceLoader, SettingsManager } = await import(
    '@earendil-works/pi-coding-agent'
  )

  // Slow/ARM machines: pi's 5-minute HTTP *idle* budget (undici bodyTimeout /
  // headersTimeout) trips mid-stream and surfaces as「模型调用失败」. Raise it
  // process-globally ONCE, before any session is created, and record the result
  // as a single diag line. Never throws (best-effort; see modelRequestPolicy.ts).
  const idleTimeout = await installModelStreamIdleTimeout()
  appendDiag(dataRoot, {
    phase: MODEL_IDLE_TIMEOUT_DIAG_PHASE,
    sessionId,
    runId,
    ts: Date.now(),
    ok: idleTimeout.ok,
    budgetMs: idleTimeout.budgetMs,
    source: idleTimeout.source,
    message: idleTimeout.message,
  })

  // File tools must be constructed AFTER the dynamic import so the ESM
  // preload (sandboxToolGuards side-effect) has settled. Creating them
  // before the await import races the `void import(...).then(m=>impl=m)`
  // bootstrap and throws "wrapFileToolDefinitions ran before module init"
  // on cold start (first run <50ms after main loads). See reviewer R1.
  // P5.1: mode-aware read/write/edit. In-process runs are always
  // danger-full-access (P4.3).
  const fileTools = wrapFileToolDefinitions({
    // In-process runs use full access; sandbox restrictions are enforced by worker token.
    sandboxMode: 'danger-full-access',
    cwd: sessionCwd,
  })

  // Auto-compact when context near window; silent — no AgentEvent kind for UI.
  // Slow/ARM machines: pi's 5-minute HTTP *idle* budget (undici bodyTimeout /
  // headersTimeout) trips mid-stream and surfaces as「模型调用失败」. Retry stays
  // as configured; `modelRequestSettings` only ADDS `retry.provider.timeoutMs`
  // (the per-request TOTAL timeout pi hands the openai client) and passes every
  // other settings key (compaction / shellPath) through untouched.
  // See modelRequestPolicy.ts.
  const settingsManager = SettingsManager.inMemory(
    modelRequestSettings({
      compaction: { enabled: true },
      retry: { enabled: true, maxRetries: 2 },
      ...(shellRuntime.shellPath ? { shellPath: shellRuntime.shellPath } : {}),
    }),
  )

  const resourceLoader = new DefaultResourceLoader({
    cwd: sessionCwd,
    agentDir,
    extensionFactories: factories,
    noExtensions: true,
    noSkills: true,
    // Never fall back to skills root — empty means load none (disable must stick).
    additionalSkillPaths: runSkillPaths,
    noContextFiles: true,
    noPromptTemplates: true,
    noThemes: true,
    // Slice 2A: hoisted out of the closure so the SAME composition feeds both
    // pi's system prompt and the bounded preview event — the two can never
    // drift apart.
    systemPromptOverride: () => composeSystemPrompt(),
  })
  await resourceLoader.reload()
  reportSkillDiagnostics(resourceLoader)

  // Slice 2A: exactly ONE prompt row per run, emitted here at setup (after
  // composition vars exist, before any session.prompt call). Safe by
  // construction: the preview is redacted + byte-capped inside
  // safeSystemPromptPreview, and the FULL composed prompt is never stored,
  // returned, or logged. model retries are internal to session.prompt, so this
  // cannot fire twice for one runId.
  const promptPreview = safeSystemPromptPreview(composeSystemPrompt)
  emit({
    sessionId,
    runId,
    kind: 'prompt',
    ts: Date.now(),
    prompt: { ...promptPreview, promptType: 'system' },
  })

  // Resident session cache: reuse the open AgentSession for this sessionId
  // instead of disposing + recreating every run (Phase 1 / Slice 1.1). Rebuild
  // is triggered when a PER-RUN SYSTEM-PROMPT INPUT changes (enabled skills,
  // @-attached KB list); model/thinkingLevel are hot-swapped.
  // pi's DefaultResourceLoader caches this.systemPrompt at load() time, so a
  // resident session created under different prompt inputs must be rebuilt with
  // a fresh loader — otherwise the model-facing prompt keeps the FIRST run's
  // skills/KBs while the preview row shows the current one.
  // `promptInputsFingerprint` itself is computed above, beside the extension
  // factories that memoize on it.
  const cached = getResident(sessionId)
  // Second cache input beside `promptInputsFingerprint`: the MCP toolset this
  // run's session would register, built from the run's own bridged list.
  const mcpToolset = mcpToolsetSignature(bridgedToolNames)
  const mcpToolsChanged =
    cached !== undefined && mcpToolsetNeedsRebuild(residentMcpToolset.get(cached.session), mcpToolset)
  // Third cache input (#316): the auth-runtime generation snapshotted before
  // `modelRuntime` was composed. A mismatch means the resident session predates
  // an OAuth login/logout and must be rebuilt.
  const authRuntimeChanged =
    cached !== undefined && residentAuthGeneration.get(cached.session) !== runAuthGeneration
  if (authRuntimeChanged) {
    appendDiag(dataRoot, {
      phase: AUTH_RUNTIME_REBUILD_PHASE,
      sessionId,
      runId,
      ts: Date.now(),
      message: 'resident session rebuilt: model auth runtime changed',
      authGeneration: runAuthGeneration,
    })
  }
  if (mcpToolsChanged) {
    appendDiag(dataRoot, {
      phase: MCP_TOOLSET_REBUILD_PHASE,
      sessionId,
      runId,
      ts: Date.now(),
      message: 'resident session rebuilt: MCP toolset changed',
      mcpTools: bridgedToolNames.filter(isMcpToolName).length,
    })
  }
  let session: AgentSession
  let sessionManager: SessionManager

  /**
   * Shrinking-window guard, called before every model switch.
   *
   * pi's own overflow recovery summarizes with `session.model` — i.e. AFTER the
   * switch that would be the small model, and since the summarization request
   * carries the whole discarded history in one call it overflows again and the
   * run dies. Compacting while the outgoing (larger) model is still selected is
   * the difference between recovery and a hard failure. Candidates are resolved
   * here because only this layer knows the model registry + the transcript.
   */
  const compactBeforeSwitch = async (
    target: Model<any>,
    live: AgentSession,
    manager: SessionManager,
  ): Promise<void> => {
    const candidates: Model<any>[] = []
    const current = live.model as Model<any> | undefined
    if (current) candidates.push(current)
    const prev = lastAssistantModelFromEntries(manager.getBranch())
    if (prev && (!current || current.id !== prev.modelId || current.provider !== prev.providerId)) {
      try {
        candidates.push(resolveModel(modelRuntime, prev.providerId, prev.modelId))
      } catch {
        // previous model no longer resolvable — the live one is all we have
      }
    }
    // issue #193 wave 2: the summariser must never be the model this switch is
    // heading TO — that is exactly the model that would fail the request.
    pendingCompactorExclude = modelKey(target)
    try {
      await compactBeforeWindowDrop(live, target, candidates)
    } finally {
      pendingCompactorExclude = null
    }
  }

  if (cached && cached.promptInputsFingerprint === promptInputsFingerprint && !mcpToolsChanged && !authRuntimeChanged) {
    // Defense-in-depth: runRegistry.beginRun already gates concurrent runs on
    // the same sessionId, so a streaming resident session should never be
    // re-entered. If it somehow is (registry race), refuse rather than prompt
    // a busy session a second time.
    if (cached.session.isStreaming) {
      emit({ sessionId, runId, kind: 'error', ts: Date.now(), message: '会话忙碌', fatiaoCode: 'SESSION_BUSY' })
      endAgentToolRunContext(sessionId, runId)
      return { ok: false, message: '会话忙碌', fatiaoCode: 'SESSION_BUSY' }
    }
    // Diff-apply model change on the resident session (no rebuild). The cached
    // model may be undefined before the first prompt, or differ from this run's
    // target — hot-swap it so a user's model switch takes effect without
    // disposing the open session (setModel records the change in the transcript).
    const cur = cached.session.model
    if (!cur || cur.provider !== llm.provider || cur.id !== llm.model) {
      try {
        await compactBeforeSwitch(model, cached.session, cached.manager)
        if (cached.session.model !== model) await cached.session.setModel(model)
      } catch (e) {
        const raw = e instanceof Error ? e.message : String(e)
        const c = classifyAgentError(raw || '模型切换失败')
        emit({ sessionId, runId, kind: 'error', ts: Date.now(), message: c.message, fatiaoCode: c.code })
        endAgentToolRunContext(sessionId, runId)
        return { ok: false, message: c.message, fatiaoCode: c.code }
      }
    }
    session = cached.session
    sessionManager = cached.manager
    cached.lastUsedAt = Date.now()
    // #238: hot-swap the level of the RESIDENT session to this run's resolved
    // level. `setModel` above already re-clamped pi's own level for the new
    // model, so this diff-applies the user's per-model choice on top. A `null`
    // resolution sends nothing: the session keeps pi's (already model-clamped)
    // level instead of being handed an override the model did not declare.
    if (thinkingLevel && session.thinkingLevel !== thinkingLevel) {
      session.setThinkingLevel(thinkingLevel)
    }
    // Resident forwarder attached once at session creation; on cache-hit reuse
    // it only if not already attached (don't double-subscribe).
    if (!cached.unsubForwarder) attachResidentForwarder(sessionId, session)
  } else {
    // Cold start, or the system-prompt inputs changed → rebuild the resident
    // session with the new resource loader (whose systemPromptOverride closes
    // over this run's skills + opts.kbs). Model/thinkingLevel changes do not
    // rebuild: they are hot-swapped in the cache-hit branch above.
    // Stop keeps the native queue (abortKeepingQueue, KEEP 2026-09-14) but
    // session.dispose() would silently drop it — pull it back first and
    // re-enqueue on the fresh session below (the sandbox seat salvages the same
    // way before an identity-mismatch dispose).
    let salvagedQueue: QueueSnapshot | null = null
    if (cached) {
      try {
        salvagedQueue = cached.session.clearQueue()
      } catch {
        salvagedQueue = null
      }
      disposeResidentSession(sessionId)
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
      // #238: only a resolved patch is an override. Absent (null) → pi's own
      // default, which pi clamps to `off` on a model with no thinking knob.
      ...(thinkingLevel ? { thinkingLevel } : {}),
    })
    session = created.session
    // Re-queue what the old session held (steering first, then followUp).
    // Enqueued before prompt() so pi drains them after this run, matching the
    // pre-rebuild "next run end drains them" semantics; failures are dropped
    // only if the freshly created session refuses a queue op (best-effort).
    if (salvagedQueue) {
      for (const s of salvagedQueue.steering) {
        try { await session.steer(s) } catch { /* best-effort */ }
      }
      for (const f of salvagedQueue.followUp) {
        try { await session.followUp(f) } catch { /* best-effort */ }
      }
    }
    setResident(sessionId, {
      session,
      manager: sessionManager,
      lastUsedAt: Date.now(),
      promptInputsFingerprint,
    })
    residentMcpToolset.set(session, mcpToolset)
    residentAuthGeneration.set(session, runAuthGeneration)
    authTrackedResidentIds.add(sessionId)
    // Cold start still loads the existing transcript from disk: a context that no
    // longer fits the requested model's window must be compacted while a model
    // that CAN hold it (the one recorded in the transcript) is selected.
    await compactBeforeSwitch(model, session, sessionManager)
    // Attach the always-on forwarder at session creation (Phase 2 / Slice 2.1).
    attachResidentForwarder(sessionId, session)
  }

  // edit-last-user: abandon the stale original user turn by moving the leaf to
  // its parent, so the edited goal below becomes the original's sibling (the
  // stale turn + its assistant reply are excluded from replay context).
  // Runs on both cached and rebuilt paths: the resident SessionManager state is
  // the file leaf pointer, so resetLeaf/branch here is identical to the original.
  // The leaf move alone is NOT enough on the resident path: the model context
  // lives in agent.state.messages, so re-derive it or the edited-away turn keeps
  // leaking into every later prompt (rederiveAgentContext).
  if (opts.editLastUser) {
    const lastUser = findLastUserEntryParentId(sessionManager)
    if (lastUser.kind === 'root') {
      sessionManager.resetLeaf()
    } else if (lastUser.kind === 'branch') {
      sessionManager.branch(lastUser.parentId)
    }
    if (lastUser.kind !== 'none') rederiveAgentContext(session, sessionManager)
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

  // Log session file for debugging
  const sessionFile = sessionManager.getSessionFile()
  if (sessionFile) {
    appendDiag(dataRoot, {
      phase: 'start',
      sessionId,
      transcriptFile: sessionFile,
    })
  }

  // Agent-first: pi coding tools + bridged tools + host parent-only tools
  // (ask/todo/subagent) + memory/harness.
  const silentAgentToolNames = new Set([
    ...listAgentSeatSilentApiNames(dataRoot),
    ASK_QUESTION_TOOL_NAME,
    TODO_TOOL_NAME,
    ...SUBAGENT_TOOL_NAMES,
  ])
  session.setActiveToolsByName([
    'read',
    'bash',
    'edit',
    'write',
    ...listBridgedToolNames(),
    ASK_QUESTION_TOOL_NAME,
    TODO_TOOL_NAME,
    ...SUBAGENT_TOOL_NAMES,
    ...MEMORY_TOOL_NAMES,
  ])

  // Slice 1b: per-turn assistant delta sequence. 1-based, monotonic within
  // (sessionId, runId, turnId); common across thinking + text events. Reset on
  // each turn_start so the renderer can dedupe legitimate repeated deltas.
  let deltaSeq = 0

  // Issue #13 ③: did THIS run actually compact? pi's cut point (keepRecentTokens)
  // finds nothing to drop when one huge message fills the window, so a stuck
  // context never emits compaction_start/result and this stays false.
  let compactedThisRun = false

  // ── diag: run accumulator ─────────────────────────────────────
  let toolStartCount = 0
  let assistantTextChars = 0
  const eventTypeCounts: Record<string, number> = {}
  let lastStopReason: string | undefined
  let lastErrorMessage: string | undefined
  // The two fields below go into EVERY `phase:'end'` diag record (§2.3): the
  // raw (unclassified) failure string for排障, and whether it looks like a
  // client/transport idle timeout. NEVER emitted to the renderer.
  // `raw` defaults to the run's last captured error; the throw path passes the
  // exception message explicitly so a throw before any `message_end` is not lost.
  const endTimeoutFields = (raw: string | null | undefined = lastErrorMessage) => ({
    lastErrorMessageRaw: raw ?? null,
    timeoutSuspected: isTimeoutSuspected(raw),
  })

  // #149 lane D: per-run rate limit for the unknown-tool steer. Declared here
  // (in runPiGoal scope, next to the other per-run accumulators) rather than at
  // module level so a resident session that survives many runs starts clean on
  // every runId instead of carrying the mute forward.
  const unknownToolNudgeGuard = new NudgeGuard()

  // #183: at most ONE durable hidden-turn marker per run (the trigger prompt is
  // the run's first user message_end; a follow-up/steer inside the same run is
  // genuinely part of the run and stays visible).
  let hiddenTurnMarked = false

  const unsubscribe = session.subscribe((event: AgentSessionEvent) => {
    eventTypeCounts[event.type] = (eventTypeCounts[event.type] || 0) + 1

    // Slice 1.1: turn advancement moved to the resident forwarder, which bumps the
    // shared (sessionId,runId) counter on each user message_end(role=user) — that
    // subscriber is attached before this one, so the follow-up marker is fresh
    // regardless of order. If runPiGoal bumped here too it would double-count that
    // advance. runPiGoal only READS the current marker (via emit) and resets the
    // per-turn delta sequence on turn_start.
    if (event.type === 'turn_start') {
      deltaSeq = 0
      return
    }

    // Capture stopReason / errorMessage from the AssistantMessage on message_end.
    // pi-agent-core AgentEvent.message_end carries { message: AgentMessage }.
    if (event.type === 'message_end') {
      const msg = event.message
      if (msg && msg.role === 'assistant') {
        const am = msg as import('@earendil-works/pi-ai').AssistantMessage
        if (am.stopReason) lastStopReason = am.stopReason
        if (am.errorMessage) lastErrorMessage = am.errorMessage
        // Context gauge: every assistant turn carries fresh provider usage.
        emitContextUsage(emit, sessionId, runId, session)
      }
      // #183 — durable hidden trigger turn, anchored on the pi session ENTRY id
      // (never on goal text: pi's context user line has no id, so any prefix
      // match dies the moment the prompt wording changes).
      //
      // ORDERING (verified in pi's AgentSession._handleAgentEvent): for
      // `message_end` it emits the event to our subscriber FIRST (synchronously)
      // and only then calls `sessionManager.appendMessage(...)`; `_appendEntry`
      // sets `this.leafId = entry.id`. So one microtask later `getLeafId()` is
      // exactly the user entry this event is about.
      if (opts.hiddenUserTurn === true && !hiddenTurnMarked && msg && msg.role === 'user') {
        hiddenTurnMarked = true
        queueMicrotask(() => {
          const entryId = sessionManager.getLeafId()
          if (!entryId) return
          void import('../session/uiEvents')
            .then(({ appendUiEvent }) => {
              const res = appendUiEvent(sessionId, 'msg', entryId, { __entryId: entryId, hidden: true })
              // Fail-soft: a missing/unwritable session dir must never fail the run.
              if (res && typeof res === 'object' && res.ok === false) {
                console.warn('[agent:run] hidden turn ui-event not written:', res.message)
              }
            })
            .catch((err) => {
              console.warn('[agent:run] hidden turn ui-event failed:', err instanceof Error ? err.message : String(err))
            })
        })
      }
    }

    if (event.type === 'auto_retry_start') {
      appendDiag(dataRoot, modelRetryDiagRow(event, { sessionId, runId }))
      // Mid-stream disconnect: pi discards the partial attempt and restarts it.
      // Reset our counters and tell the renderer to drop the partial text, else
      // the retried attempt appends a second copy (3x duplicate partial text).
      deltaSeq = 0
      assistantTextChars = 0
      emit({ sessionId, runId, kind: 'retry_reset', ts: Date.now() })
    }

    // Capture auto-retry failure.
    if (event.type === 'auto_retry_end') {
      if (!event.success) {
        appendDiag(dataRoot, {
          phase: 'model.retry.end', sessionId, runId, ts: Date.now(),
          attempt: event.attempt, attempts: event.attempt, success: false,
          errorCode: event.finalError ? classifyAgentError(event.finalError).code : null,
          errorMessageRaw: event.finalError ?? null,
        })
      }
      if (!event.success && event.finalError) {
        lastStopReason = 'error'
        lastErrorMessage = event.finalError
      }
    }

    // Context gauge: compaction is silent (issue #202 rung 4) — no compacting state
    // reaches the renderer. `compactedThisRun` still records it for the diag rows.
    if (event.type === 'compaction_start') {
      compactedThisRun = true
      return
    }
    if (event.type === 'compaction_end') {
      // Issue #13 ②: pi reports a FAILED compaction through `errorMessage`
      // (result stays undefined; a user abort carries none and a successful
      // end carries result). Overflow-recovery failure is the terminal case the
      // assistant message already marks stopReason 'error' for — record pi's
      // actionable guidance as the run's error so the terminal classification
      // (and the diag `lastErrorMessage`) surfaces it instead of a generic
      // 模型调用失败. lastStopReason is deliberately NOT touched: an aborted or
      // otherwise successful run must never be reported as failed here.
      if (!event.aborted && typeof event.errorMessage === 'string' && event.errorMessage.trim()) {
        lastErrorMessage = event.errorMessage.trim()
      }
      if (event.result) compactedThisRun = true
      emitContextUsage(emit, sessionId, runId, session)
      return
    }

    if (event.type === 'message_update') {
      const ame = event.assistantMessageEvent
      if (ame.type === 'text_delta') {
        assistantTextChars += ame.delta.length
        deltaSeq++
        emit({ sessionId, runId, kind: 'assistant_text', ts: Date.now(), text: ame.delta, deltaSeq })
      }
      if (ame.type === 'thinking_delta') {
        deltaSeq++
        emit({ sessionId, runId, kind: 'assistant_thinking', ts: Date.now(), text: ame.delta, deltaSeq })
      }
      return
    }
    if (event.type === 'tool_execution_start') {
      toolStartCount++
      const name = fromApiToolName(event.toolName)
      if (silentAgentToolNames.has(event.toolName) || silentAgentToolNames.has(name)) return
      emit({
        sessionId,
        runId,
        kind: 'tool_start',
        ts: Date.now(),
        // Slice 2A: category from the RAW pi name (event.toolName) so bash is
        // 'terminal' and plugin_<slug>_<tool> is 'plugin' before registry
        // mapping; `name` is only the fallback. toolCallId untouched.
        call: {
          name,
          args: event.args,
          ...toolCallIdField(event),
          ...traceCategoryField(event.toolName, name),
        },
      })
      return
    }
    if (event.type === 'tool_execution_end') {
      // #149 lane D (T1): pi refuses an invented tool name inside pi-agent-core
      // (`dist/agent-loop.js:393-401` prepareToolCall → 'Tool <name> not found'),
      // BEFORE beforeToolCall and before tools/registry.ts ever see it — so the
      // registry's suggestion-bearing `Unknown tool: …` text cannot reach the
      // model and it gets a bare sentence with no candidates. That is what made
      // #149's run declare the tools placeholders. Steer the corrective line into
      // the live stream (the same `session.steer` seam the runRegistry handle uses
      // above), once per (runId, name). Best-effort only: it never throws, never
      // aborts, and does not change any other event or this branch's emit.
      if (event.isError) {
        // QA-1029b: a call whose `function.name` arrived EMPTY makes pi answer
        // `Tool  not found` — which `parseUnknownToolName` refuses by design (there
        // is no name to correct), so before this lane NO steer was emitted for it
        // and the model repeated the dead call until the turn's budget died. The
        // two predicates are disjoint, so exactly one of the two lines fire.
        const nameless = parseNamelessToolCall(toolResultText(event.result))
        const ghostName = parseUnknownToolName(toolResultText(event.result))
        const nudgeKey = nameless ? NAMELESS_TOOL_GUARD_KEY : ghostName
        if (nudgeKey !== null && unknownToolNudgeGuard.shouldFire(runId, nudgeKey)) {
          try {
            const nudgeText = ghostName === null ? namelessToolNudge() : unknownToolNudge(ghostName)
            appendDiag(dataRoot, {
              phase: 'tool.unknown_name.nudge',
              ...(nameless ? { nameless: true } : {}),
              sessionId,
              runId,
              ts: Date.now(),
              apiToolName: event.toolName,
              parsedToolName: ghostName ?? NAMELESS_TOOL_CALL,
              nudge: nudgeText,
              ...toolCallIdField(event),
            })
            void session.steer(nudgeText).catch(() => {})
          } catch {
            // a recovery hint must never be the reason a run fails
          }
        }
      }
      const name = fromApiToolName(event.toolName)
      if (silentAgentToolNames.has(event.toolName) || silentAgentToolNames.has(name)) return
      emit({
        sessionId,
        runId,
        kind: 'tool_end',
        ts: Date.now(),
        call: { name, ...toolCallIdField(event), ...traceCategoryField(event.toolName, name) },
        ok: !event.isError,
        result: event.result,
        // N2: pi error results are `{content:[{type:'text',text}]}` — String() would
        // ship "[object Object]" to the renderer's failed tool row.
        message: event.isError ? toolResultText(event.result) : undefined,
      })
      return
    }
  })

  const startTs = Date.now()

  const onAbort = () => {
    // Child draining is pack-owned: the abort settles this pi session, which
    // fires the subagent pack's `agent_settled` hook in the same process.
    // Hold the queue across the abort so pi's post-run auto-continue can't send it.
    void abortKeepingQueue(session).catch(() => {})
  }

  if (signal.aborted) {
    endAgentToolRunContext(sessionId, runId)
    unsubscribe()
    void abortKeepingQueue(session).catch(() => {})
    // Do NOT dispose(): the resident session stays open across runs
    // (see residentSessions cache / computePromptInputsFingerprint).
    const c = getResident(sessionId)
    if (c) c.lastUsedAt = Date.now()
    emit({ sessionId, runId, kind: 'cancelled', ts: Date.now() })
    return { ok: false, message: 'cancelled' }
  }

  signal.addEventListener('abort', onAbort, { once: true })

  // Publish agent-seat context only after setup completes. Keep publication
  // and all remaining run work inside the cleanup scope.
  try {
    beginAgentToolRunContext({
      sessionId,
      runId,
      emit,
      createChildSession: packCreateChildSession,
      cwd: sessionCwd,
      signal,
    })

    // Context gauge: seed the ring for this run (post edit-last-user reset, so a
    // branched/shrunk context reports the post-branch size).
    emitContextUsage(emit, sessionId, runId, session)
    // A fresh run is budgeted by the NORMAL pass: the aggressive pass below is a
    // one-shot retry, never a leftover from an earlier failed run.
    clearAggressiveSlim(sessionId)
    // ── overflow → ONE silent deep-slim retry (no user-facing jargon) ────────
    // pi compacts-and-retries once by itself; when even that fails it hands the
    // run a "switch to a larger-context model" sentence. The product decision:
    // slim harder (contextSlim's aggressive budget) and send the SAME goal once
    // more, so a non-technical user never sees a word about context windows. The
    // trigger is pi's own overflow wording — classified by the untouched
    // `classifyAgentError` regex, never by string surgery here. The failed
    // attempt is branched away first (the edit-last-user machinery) so it cannot
    // ride along in the retry's model context.
    //
    // ── THIRD step: one silent MODEL FALLBACK (same provider, larger window) ──
    // Reached only when the aggressive retry above ALSO came back as an overflow,
    // i.e. the user's model cannot hold even the smallest request that can be
    // sent. Nothing can be slimmed further, so the approved answer is to run the
    // turn on a larger-window model of the SAME provider — silently, once per
    // run, leaving ONE neutral sentence in the conversation
    // (`MODEL_SWITCHED_NOTICE_KEY`; the renderer resolves it through i18n, so the
    // user never reads a model name, a window or any other term for this).
    // The user's selection is NOT touched: `session.setModel` re-points pi's
    // session for this attempt only, and the next run re-applies the selected
    // model through the resident-session diff-apply above. When no larger model
    // of that provider exists the loop ends exactly as before — with the neutral
    // "already retried, still failed" sentence.
    let modelSwitched = false
    const switchToLargerWindowModel = async (): Promise<boolean> => {
      if (modelSwitched) return false // at most ONE switch per run
      const current = session.model as Model<any> | undefined
      const providerId = typeof current?.provider === 'string' ? current.provider : ''
      const modelId = typeof current?.id === 'string' ? current.id : ''
      const window = current?.contextWindow
      if (!providerId || !modelId || !(typeof window === 'number' && window > 0)) return false
      // The smallest request that can possibly be sent: composed system prompt +
      // active tool declarations (chars/4) + the last user message (never
      // dropped). pi's own effective system prompt can only add to this → it is
      // a lower bound, so we only switch when the turn is provably impossible.
      const messages = session.messages ?? []
      const systemPromptChars = composeSystemPrompt().length + toolDeclarationChars(session)
      // "Even the smallest request does not fit" — the shared pure predicate is
      // the single definition of that state (`minimalPayloadTokens` is its
      // numeric side, and the number the selector needs).
      if (!minimalPayloadExceedsWindow(messages, { window, systemPromptChars })) return false
      const requiredTokens = minimalPayloadTokens(messages, { systemPromptChars })
      const rows = collectModelWindowRows(modelRuntime, { keep: { providerId, modelId } })
      const picked = pickLargerWindowModel(rows, {
        providerId,
        modelId,
        requiredTokens,
        currentWindow: window,
      })
      if (!picked) return false
      let next: Model<any>
      try {
        next = resolveModel(modelRuntime, picked.providerId, picked.modelId)
      } catch {
        return false // no longer resolvable — keep the honest failure
      }
      try {
        await session.setModel(next)
      } catch {
        return false
      }
      modelSwitched = true
      // The diag records the model that REALLY runs this turn.
      appendDiag(dataRoot, {
        phase: MODEL_FALLBACK_PHASE,
        sessionId,
        runId,
        ts: Date.now(),
        from: { providerId, modelId, contextWindow: window },
        to: {
          providerId: picked.providerId,
          modelId: picked.modelId,
          contextWindow: picked.contextWindow ?? null,
        },
        requiredTokens,
        candidates: rows.length,
        notice: MODEL_SWITCHED_NOTICE_KEY,
      })
      // ONE neutral user-visible line, on the existing assistant_text channel.
      // The text travels as an i18n KEY (the seats do not know the UI language);
      // the renderer resolves it, so no jargon can leak from main.
      emit({
        sessionId,
        runId,
        kind: 'assistant_text',
        ts: Date.now(),
        text: '',
        noticeKey: MODEL_SWITCHED_NOTICE_KEY,
      })
      return true
    }
    let overflowRetried = false
    for (;;) {
      lastStopReason = undefined
      lastErrorMessage = undefined
      // issue #202 rung 2 — a send is NEVER blocked by an in-flight compaction.
      // `abortIdleCompactionAndWait` owns the whole contract; see its doc comment
      // in `idleCompaction.ts` for why a bare `abortCompaction()` is not enough
      // (it is a no-op in pi's pre-controller window, where `isCompacting` is still
      // false but pi has already detached its own agent subscription, so a prompt
      // there produces no events and no transcript write).
      await abortIdleCompactionAndWait(sessionId, session)
      await runWithAskUserContext(sessionId, () => session.prompt(goal))
      if (signal.aborted || lastStopReason === 'aborted') break
      if (lastStopReason !== 'error') break
      const verdict = classifyAgentError(lastErrorMessage || '模型调用失败')
      if (verdict.code !== 'E_CONTEXT_OVERFLOW') break
      // The aggressive retry already ran and this model still overflowed →
      // before giving up, try the larger-window model once (see above).
      if (overflowRetried) {
        if (!(await switchToLargerWindowModel())) break
        continue
      }
      overflowRetried = true
      requestAggressiveSlim(sessionId)
      appendDiag(dataRoot, {
        phase: CONTEXT_OVERFLOW_RETRY_PHASE,
        sessionId,
        runId,
        ts: Date.now(),
        attempt: 1,
        window: session.model?.contextWindow ?? null,
        errorMessage: lastErrorMessage ?? null,
      })
      const lastUser = findLastUserEntryParentId(sessionManager)
      if (lastUser.kind === 'root') sessionManager.resetLeaf()
      else if (lastUser.kind === 'branch') sessionManager.branch(lastUser.parentId)
      if (lastUser.kind !== 'none') rederiveAgentContext(session, sessionManager)
    }
    const durationMs = Date.now() - startTs

    // User stop: session.abort() resolves prompt with stopReason 'aborted' (no throw).
    // Must emit cancelled — never E_MODEL_ERROR ("模型调用失败").
    if (signal.aborted || lastStopReason === 'aborted') {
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
        ...endTimeoutFields(),
        eventTypeCounts,
      })
      return { ok: false, message: 'cancelled' }
    }

    // Real model failure stopReason → error.
    if (lastStopReason === 'error') {
      const c = classifyAgentError(lastErrorMessage || '模型调用失败')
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
        ...endTimeoutFields(),
        fatiaoCode: c.code,
        eventTypeCounts,
      })
      return { ok: false, message: c.message, fatiaoCode: c.code }
    }

    // Output budget, not a user stop and not a failure: the provider truncated the
    // reply mid-stream (`stopReason === 'length'`). The run is still ok — but a cut
    // answer must not read as a finished one, so say it on the same neutral channel
    // the silent-model-switch notice uses (an i18n KEY resolved by the renderer).
    if (lastStopReason === 'length') {
      emit({
        sessionId,
        runId,
        kind: 'assistant_text',
        ts: Date.now(),
        text: '',
        noticeKey: OUTPUT_TRUNCATED_NOTICE_KEY,
      })
      appendDiag(dataRoot, {
        phase: 'end',
        sessionId,
        runId,
        ts: Date.now(),
        terminal: 'done',
        truncated: true,
        durationMs,
        toolStartCount,
        assistantTextChars,
        lastStopReason: lastStopReason ?? null,
        lastErrorMessage: lastErrorMessage ?? null,
        ...endTimeoutFields(),
        eventTypeCounts,
      })
    }

    if (toolStartCount === 0 && assistantTextChars === 0) {
      const c = classifyAgentError('模型无响应，请检查网络与模型配置')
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
        ...endTimeoutFields(),
        fatiaoCode: c.code,
        eventTypeCounts,
      })
      return { ok: false, message: c.message, fatiaoCode: c.code }
    }

    // Issue #13 ③: context stuck above the model window with NO compaction this
    // run — pi's cut point found nothing to drop (typically one huge message), so
    // the gauge has been pinned over 100%. The pre-send slim absorbs this case
    // silently now, so this is a DIAG-ONLY signal (排障), never user copy: the
    // old text told the user to "start a new task or switch to a larger-context
    // model", which is exactly the sentence this product must not show.
    const stuckUsage = readContextUsage(session)
    const stuckBucket = contextStuckWarnBucket(stuckUsage)
    if (shouldWarnContextStuck(stuckUsage, compactedThisRun, contextStuckWarnedBucket.get(sessionId))) {
      appendDiag(dataRoot, {
        phase: CONTEXT_STUCK_DIAG_PHASE,
        sessionId,
        runId,
        ts: Date.now(),
        bucket: stuckBucket,
        percent: stuckUsage?.percent ?? null,
        tokens: stuckUsage?.tokens ?? null,
        contextWindow: stuckUsage?.contextWindow ?? null,
        compactedThisRun,
      })
      contextStuckWarnedBucket.set(sessionId, stuckBucket as number)
    } else if (stuckBucket === null) {
      // Recovered (or never stuck) → let a future stuck state be recorded again.
      contextStuckWarnedBucket.delete(sessionId)
    }

    // Context gauge: final snapshot before the terminal emit.
    emitContextUsage(emit, sessionId, runId, session)
    // issue #193 step 0: ONE row per run — provider prompt count vs our own
    // estimate on the same prefix, plus the wide-char share. Diag-only.
    appendEstimateGapDiag((entry) => appendDiag(dataRoot, entry), session, { sessionId, runId })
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
      ...endTimeoutFields(),
      eventTypeCounts,
    })
    return { ok: true, message: 'done' }
  } catch (err) {
    // User stop always wins — even if prompt threw a model-looking error.
    if (signal.aborted) {
      const durationMs = Date.now() - startTs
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
        ...endTimeoutFields(),
        eventTypeCounts,
      })
      return { ok: false, message: 'cancelled' }
    }
    const raw = err instanceof Error ? err.message : String(err)
    const c = classifyAgentError(raw)
    const durationMs = Date.now() - startTs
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
      ...endTimeoutFields(lastErrorMessage ?? raw),
      eventTypeCounts,
    })
    return { ok: false, message: c.message, fatiaoCode: c.code }
  } finally {
    signal.removeEventListener('abort', onAbort)
    unsubscribe()
    endAgentToolRunContext(sessionId, runId)
    if (handle) handle.steer = undefined
    // Do NOT dispose(): the resident session stays open across runs
    // (see residentSessions cache / computePromptInputsFingerprint). The cache entry's
    // lastUsedAt is bumped so a future reaper (Phase 1.3) keeps it warm.
    clearRun(sessionId, runId)
    const c = getResident(sessionId)
    if (c) c.lastUsedAt = Date.now()
    // issue #202 rung 1: the session is now idle — schedule the pre-emptive
    // compaction decision. `armIdleCompaction` only sets a timer; when it fires it
    // re-reads the session + the run registry + a fresh usage count, so a run that
    // starts in between is never stepped on.
    //
    // The diag rows go straight to the diag file, so they always land. The `onDone`
    // gauge refresh is a RUN-LESS emit (`runId: ''`) — the id an idle session has.
    // `agentIpc.pushEvent` carries that kind straight to the renderer
    // (session-scoped exemption, issue #202), so the composer gauge updates the
    // moment the pass lands instead of waiting for the next run's seed emit.
    armIdleCompaction(sessionId, {
      getSession: () => getResident(sessionId)?.session ?? null,
      isRunning: () => runRegistry.isRunning(sessionId),
      onDiag: (row) => appendDiag(dataRoot, { ...row, sessionId, runId: '', ts: Date.now() }),
      onDone: () => emitContextUsage(emit, sessionId, '', session),
    })
  }
}
