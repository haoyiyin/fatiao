import * as nodeModule from 'node:module'
import * as readline from 'readline'
import type { AgentSessionEvent, ModelRuntime } from '@earendil-works/pi-coding-agent'
import type { Model } from '@earendil-works/pi-ai/compat'
import { resolveModel } from '../resolveModel'
import { resolveLlmConfig } from '../llmConfig'
import { setSettingsDataRoot, getGlobalThinkingLevel } from '../../settings/store'
import { resolveThinkingRequest } from '../thinkingLevel'
import { ensureCustomProvidersRegistered, getCredentialStore } from '../modelAuth'
import { applyWorkerCredential } from '../credentials/workerCredential'
import { buildSystemPrompt } from '../systemPrompt'
import { detectShellRuntime } from '../shellDetect'
import { traceCategoryField, safeSystemPromptPreview } from '../traceEvents'
import { toolResultText } from '../toolResultText'
// #149 lane E (worker seat = the DEFAULT product path): pi's in-loop unknown-tool
// recovery hint. Shared with piSession.ts — this seat must not re-implement the
// parse, the wording or the rate limit, or the two seats drift apart.
import {
  NAMELESS_TOOL_CALL,
  NAMELESS_TOOL_GUARD_KEY,
  NudgeGuard,
  namelessToolNudge,
  parseNamelessToolCall,
  parseUnknownToolName,
  unknownToolNudge,
} from '../unknownToolNudge'
import type { AgentEvent } from '../types'
import { appendEstimateGapDiag, emitContextUsage, readContextUsage, compactBeforeWindowDrop, lastAssistantModelFromEntries } from '../contextUsage'
// issue #202 rung 1+2: the idle-compaction decision module (wave 1) — the worker
// seat only arms/cancels it; the decision lives in that shared module.
import { armIdleCompaction, cancelIdleCompaction, abortIdleCompactionAndWait } from '../idleCompaction'
import {
  classifyAgentError,
  modelRetryDiagRow,
  shouldWarnContextStuck,
  contextStuckWarnBucket,
  CONTEXT_STUCK_DIAG_PHASE,
} from '../agentErrors'
import {
  CONTEXT_OVERFLOW_RETRY_PHASE,
  CONTEXT_SLIM_ERROR_PHASE,
  CONTEXT_SLIM_PHASE,
  clearAggressiveSlim,
  createContextSlimExtension,
  liveModelFromContext,
  requestAggressiveSlim,
  toolDeclarationChars,
} from '../contextSlim'
import {
  MODEL_FALLBACK_PHASE,
  MODEL_SWITCHED_NOTICE_KEY,
  OUTPUT_TRUNCATED_NOTICE_KEY,
  collectModelWindowRows,
  minimalPayloadExceedsWindow,
  minimalPayloadTokens,
  pickLargerWindowModel,
} from '../modelFallback'
// issue #193 wave 2 (steps 2 + 3): the SAME summariser the in-process seat
// registers — one module, so the two seats cannot drift.
import {
  canonicalCompactorModels,
  createCompactionSummaryExtension,
  makeRuntimeAsk,
  modelKey,
  type CompactorModel,
} from '../compactionSummary'
import { createToolApprovalExtension, type ApprovalSource } from '../toolApproval'
import { createHostMemoryExtension } from '../../memory/index'
// Sandbox seat mirror of piSession.ts (§2.4): shared model-request timeout budget
// (idle budget install + SettingsManager retry.provider merge + end diag fields).
import {
  MODEL_IDLE_TIMEOUT_DIAG_PHASE,
  installModelStreamIdleTimeout,
  isTimeoutSuspected,
  modelRequestSettings,
} from '../modelRequestPolicy'
import type { HostToWorker, WorkerToHost } from './protocol'
import { encode, parseLine } from './protocol'
import { createBashWithHardTimeout } from '../bashGuard'
import { wrapFileToolDefinitions } from '../sandboxToolGuards'
// Slice 3.1: shared native-queue ops (no electron/runRegistry dep — worker is a separate build).
import { promoteQueue, removeAt, editInQueue, QUEUE_MAX, abortKeepingQueue } from '../queueOps'
// Slice 1b: mirror main-side attachment text (pure node — safe to bundle in the worker).
import { buildAttachmentContext, stripDisplayAttachmentSuffix } from '../attachmentContext'
import { reportSkillDiagnostics } from '../skillDiagnostics'
import { PendingToolBridge, createWorkerToolsExtension } from './workerPiTools'
import { openPiSessionManager, findLastUserEntryParentId, rederiveAgentContext } from '../piSessionStore'
import { createHash } from 'crypto'
import { mkdirSync, appendFileSync, existsSync } from 'fs'
import { join } from 'path'
import { homedir } from 'os'
import { agentDir as resolveAgentDir, authPath, modelsPath } from '../agentPaths'
import { registerOAuthProvidersInRuntime } from '../oauth/index'
import { withAgentRunId, withAgentSessionId } from '../runContext'
import { ASK_QUESTION_TOOL_NAME, createHostAskExtension } from '../hostAskTool'
import { TODO_TOOL_NAME, createHostTodoExtension } from '../todo/tool'
import {
  HostSubagentSessionRegistry,
  SUBAGENT_TOOL_NAMES,
  createHostSubagentExtension,
} from '../subagent/tools'

import { Type } from 'typebox'
import { randomUUID } from 'crypto'
import { MEMORY_TOOL_NAMES } from '../piToolNames'
import { installFsJail } from './fsJail'
import { verifyTokenHardening } from './winToken'
import { mirrorDiagLine, shouldMirrorDiagToStderr } from './workerDiag'
import { loadPackPiExtensions, listLoadedPackPiModules, resolvePiFactories } from '../../pluginHost/packPiExtensions'
import {
  HOST_CALL_ASK_TIMEOUT_MS,
  makeWorkerHostCall,
  workerPackRequire,
  resolveWorkerHostCall,
  rejectAllWorkerHostCalls,
  setWorkerHostCallSender,
  askUserRaiseOnHost,
  resolveWorkerAskUserRaise,
} from './workerPackPi'
import {
  ensureWorkerAgentBackends,
  setWorkerAgentBackendDeps,
  patchWorkerAgentBackendDeps,
  getWorkerAgentTool,
  listWorkerAgentHooks,
  type WorkerAgentToolCtx,
} from './workerAgentBackends'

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
// Issue #89: once a diag file append is denied (Low-integrity sandbox token),
// stop retrying it and route every later diag line to stderr.
let diagStderrMirrorActive = false
function workerAppendDiag(entry: Record<string, unknown>): void {
  const line = mirrorDiagLine(entry)
  const dr = process.env['FATIAO_DATA_ROOT'] ?? ''
  // No dataRoot, or a previous append already failed under the Low-integrity
  // sandbox token (issue #89): every diag line goes straight to stderr — the
  // host relays worker stderr into dev.log, so the run is still diagnosable.
  if (!dr || diagStderrMirrorActive) {
    try { process.stderr.write(line + '\n') } catch {}
    return
  }
  let failed = false
  try {
    const dir = join(dr, 'logs')
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
    appendFileSync(join(dir, 'agent-diag.jsonl'), JSON.stringify(entry) + '\n', 'utf8')
  } catch {
    failed = true
  }
  if (shouldMirrorDiagToStderr(failed, diagStderrMirrorActive)) {
    diagStderrMirrorActive = true
    try { process.stderr.write(line + '\n') } catch {}
  }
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

type BashCredentialResolution =
  | { ok: true; env: Record<string, string>; secrets: string[] }
  | { ok: false; error: string }

type PendingBashCredentialRequest = {
  resolve: (result: BashCredentialResolution) => void
  timer: ReturnType<typeof setTimeout>
}

const pendingBashCredentialRequests = new Map<string, PendingBashCredentialRequest>()
const BASH_CREDENTIAL_RESOLVE_TIMEOUT_MS = 60_000

/** Ask the HOST to resolve bash-env credential ids (host owns the vault + bot id). */
function requestWorkerBashCredentials(credentialIds: readonly string[]): Promise<BashCredentialResolution> {
  if (!Array.isArray(credentialIds) || credentialIds.length === 0) {
    return Promise.resolve({ ok: false, error: 'credentialIds must be a non-empty array' })
  }
  const requestId = randomUUID()
  return new Promise<BashCredentialResolution>((resolve) => {
    const timer = setTimeout(() => {
      pendingBashCredentialRequests.delete(requestId)
      resolve({ ok: false, error: 'credential resolution timed out' })
    }, BASH_CREDENTIAL_RESOLVE_TIMEOUT_MS)
    timer.unref?.()
    pendingBashCredentialRequests.set(requestId, { resolve, timer })
    try {
      send({
        type: 'resolve_bash_credentials',
        requestId,
        credentialIds: [...credentialIds],
      })
    } catch (err) {
      clearTimeout(timer)
      pendingBashCredentialRequests.delete(requestId)
      resolve({ ok: false, error: err instanceof Error ? err.message : String(err) })
    }
  })
}

function rejectAllBashCredentialRequests(reason: string): void {
  for (const [, p] of pendingBashCredentialRequests) {
    clearTimeout(p.timer)
    p.resolve({ ok: false, error: reason })
  }
  pendingBashCredentialRequests.clear()
}

/**
 * Pack return value → pi tool result text (mirrors invokePluginTool's agent-seat
 * wrapper): string verbatim, undefined → 'ok', anything else JSON.
 */
function wrapWorkerAgentToolResult(value: unknown): string {
  if (typeof value === 'string') return value
  if (value === undefined) return 'ok'
  return JSON.stringify(value)
}

// ── Slice 3.1: resident forwarder (session lives across runs) ────────────────
type AnyMessage = { role?: string; content?: unknown }

// Join only text parts of a user message; skip empty so image-only injections emit nothing.
// Must strip trailing attachment suffix — UI shows typed text only; model still
// sees the note via steer/followUp concatenation (do not stop concatenating).
function extractUserText(message: AnyMessage): string {
  const content = message.content
  if (typeof content === 'string') return stripDisplayAttachmentSuffix(content)
  if (!Array.isArray(content)) return ''
  return stripDisplayAttachmentSuffix(
    content
      .filter((p: any) => p && p.type === 'text')
      .map((p: any) => (typeof p.text === 'string' ? p.text : ''))
      .join(''),
  )
}

// ── Slice 2: per-(sessionId,runId) ordered turn counter ───────────────
// Mirrors residentSessions (Slice 1) so the sandboxed worker produces the SAME
// turnId shape as the in-process path: first pi turn_start → #1 (matching the
// host's canonical initial user_message), later turn_start increments, follow-ups
// with identical text get distinct markers. Keyed by sessionId; runId embedded so
// a new run resets to #1 (worker session is resident across runs). Never derived
// from text/hash/time.
interface WorkerTurnState {
  runId: string
  seq: number
}
const workerTurnStates = new Map<string, WorkerTurnState>()

function workerTurnState(sessionId: string, runId: string): WorkerTurnState {
  let s = workerTurnStates.get(sessionId)
  if (!s || s.runId !== runId) {
    s = { runId, seq: 0 }
    workerTurnStates.set(sessionId, s)
  }
  return s
}
function workerResetTurn(sessionId: string, runId: string): void {
  workerTurnStates.set(sessionId, { runId, seq: 0 })
}
function workerBumpTurn(sessionId: string, runId: string): void {
  const s = workerTurnState(sessionId, runId)
  s.seq = s.seq === 0 ? 1 : s.seq + 1
}
function workerCurrentTurnId(sessionId: string, runId: string): { turnId: string; turnSeq: number } | null {
  const s = workerTurnStates.get(sessionId)
  if (!s || s.runId !== runId || s.seq === 0) return null
  return { turnId: `${sessionId}:${runId}#${s.seq}`, turnSeq: s.seq }
}
function workerStampEvent(sessionId: string, runId: string, ev: AgentEvent): AgentEvent {
  const m = workerCurrentTurnId(sessionId, runId)
  return m ? { ...ev, turnId: ev.turnId ?? m.turnId, turnSeq: ev.turnSeq ?? m.turnSeq } : ev
}

/**
 * Slice 1A (worker half): carry pi's own tool-call identity into `call.toolCallId`
 * for BUILT-IN tools (read/bash/edit/write — the ones that execute inside this
 * worker and whose tool_execution_* events we forward as tool_start/tool_end).
 *
 * Copied VERBATIM from the pi event (`toolCallId`), never synthesized and never
 * derived from name/args/order, so the host-synthesized row and the worker-
 * forwarded row for the same call share one identity. An empty/non-string id
 * yields NO field at all (legacy markerless path) rather than a fabricated id —
 * a degenerate producer must never be able to stamp one shared '' key across
 * unrelated rows.
 *
 * Bridged tools (PendingToolBridge) are deliberately NOT touched: they already
 * send their id over the wire as `callId` and the host stamps it in hostRunner.
 */
function builtinToolCallIdField(toolCallId: unknown): { toolCallId?: string } | Record<string, never> {
  const id = typeof toolCallId === 'string' ? toolCallId : ''
  return id ? { toolCallId: id } : {}
}

// Attached ONCE at session creation (not per-run) so queue_update + user_message
// from the resident session reach the renderer even between runs.
function attachResidentForwarder(session: PiSessionHandle): void {
  session.subscribe((e: AgentSessionEvent) => {
    // Slice 2: bump the shared (sessionId,runId) turn counter on pi turn_start
    // HERE. This forwarder is attached once at session creation — BEFORE the
    // per-run subscriber in runGoal — so the marker update precedes both the
    // forwarder's own user_message_end read below AND the run subscriber's
    // assistant/tool delta stamping, regardless of subscription order. Single
    // bump site → no double-increment. workerResetTurn at run start sets seq=0,
    // so the first turn_start of a run → #1 (matches the host's canonical
    // initial user_message); follow-up turn_start → #2, #3, …. Idle turn_start
    // (actives cleared in finally) is skipped — the next run start re-resets.
    if (e.type === 'turn_start') {
      if (activeSessionId && activeRunId) workerBumpTurn(activeSessionId, activeRunId)
      return
    }
    if (e.type === 'queue_update') {
      send({ type: 'queueUpdate', steering: [...e.steering], followUp: [...e.followUp] })
      return
    }
    if (e.type === 'message_end' && e.message && (e.message as AnyMessage).role === 'user') {
      const text = extractUserText(e.message as AnyMessage)
      if (!text) return
      // Slice 2: stamp with the current turn marker (mirrors residentSessions'
      // attachResidentForwarder). Fires after the first pi turn_start so the
      // initial message_end reuses turn #1 and collapses with the host's
      // canonical initial user_message (same runId → identical turnId string).
      const m = activeSessionId && activeRunId ? workerCurrentTurnId(activeSessionId, activeRunId) : null
      send({ type: 'userMessage', text, ...(m ? { turnId: m.turnId, turnSeq: m.turnSeq } : {}) })
    }
  })
}

// ─── globals for the running session ──────────────────────────────────────────

// Singleton PendingToolBridge — survives resident session reuse so pi-resident
// extension closures never close over a stale instance (artifact.import #2-N
// must hit the same pending Map that requestTool populated).
const bridge: PendingToolBridge = new PendingToolBridge()
// Host-owned subagent registry for the worker seat (#117). Re-used by the
// resident session; per-run deps (config/child factory/emitter) are updated at
// the top of each run.
const workerSubagentRegistry = new HostSubagentSessionRegistry()
const HOST_PARENT_TOOL_NAMES = new Set<string>([
  ASK_QUESTION_TOOL_NAME,
  TODO_TOOL_NAME,
  ...SUBAGENT_TOOL_NAMES,
])
// Phase 1 peel: pi is ESM-only — type-only reference to the dynamically imported module.
type PiSessionHandle = Awaited<
  ReturnType<typeof import('@earendil-works/pi-coding-agent')['createAgentSession']>
>['session']
// Slice 1b: live session instance (id lives separately in activeSessionId below).
let activeSession: PiSessionHandle | null = null
// Desktop-BUG-6: a resident AgentSession keeps the ModelRuntime it was created
// with (`_modelRuntime`), and `session.setModel()` checks auth against THAT
// instance. Bind the runtime to the resident session's lifetime so every reused
// run applies custom providers, OAuth bridges and start-frame credentials to the
// same runtime the session validates against (cleared wherever activeSession is
// cleared).
let activeModelRuntime: ModelRuntime | null = null
let activeSessionCwd = ''
let activeSessionToolsHash: string | null = null
let aborted = false
let activeSessionId: string | null = null
let activeRunId: string | null = null
let activeParentAbort: AbortController | null = null
// Stable resident identity stays available while run identity is cleared between runs.
let residentSessionId: string | null = null

// Serialize native queue mutations per resident session. Keep queue checks and
// clear→restore salvage inside same critical section so overlapping requests
// cannot observe or rebuild queue from stale snapshots.
const workerQueueLocks = new Map<string, Promise<void>>()

async function withWorkerQueueLock<T>(sessionId: string, fn: () => Promise<T>): Promise<T> {
  const prev = workerQueueLocks.get(sessionId) ?? Promise.resolve()
  let release!: () => void
  const curr = new Promise<void>((resolve) => { release = resolve })
  const queued = prev.then(() => curr)
  workerQueueLocks.set(sessionId, queued)
  try {
    await prev
    return await fn()
  } finally {
    release()
    if (workerQueueLocks.get(sessionId) === queued) workerQueueLocks.delete(sessionId)
  }
}

// ─── P2 preload: eagerly import the heavy agent-runtime module off the first-start path ──
// Started at boot in main() so the dynamic import overlaps with host-side spawn
// overhead (process wiring, message routing) while the worker is idle waiting for
// the first 'start'. The module is kept in memory; first 'start' awaits it.
type PiModule = typeof import('@earendil-works/pi-coding-agent')
let runtimeImportPromise: Promise<PiModule> | null = null
let runtimeImportStartedAt = 0

// Issue #13 ③ (sandbox seat): last "context stuck above the window, nothing
// compacted" percentile BUCKET warned per session — mirrors piSession.ts so both
// seats throttle the notice identically (one per 50% band; <100% clears it).
const contextStuckWarnedBucket = new Map<string, number>()

function startRuntimeImport(): Promise<PiModule> {
  if (runtimeImportPromise) return runtimeImportPromise
  runtimeImportStartedAt = Date.now()
  sandboxDebug('runtimeImport:start')
  runtimeImportPromise = import('@earendil-works/pi-coding-agent').then(
    (mod) => {
      const dur = Date.now() - runtimeImportStartedAt
      sandboxDebug(`runtimeImport:cached dur=${dur}`)
      log(`[sandbox.worker] runtime import cached (${dur}ms)`)
      return mod
    },
    (err) => {
      sandboxDebug('runtimeImport:fail')
      log('[sandbox.worker] runtime import FAILED:', err instanceof Error ? err.message : String(err))
      // Reset so the next start re-arms a fresh attempt (retry on next start).
      runtimeImportPromise = null
      throw err
    },
  )
  return runtimeImportPromise
}

// ─── run pi goal ──────────────────────────────────────────────────────────────

async function runGoal(start: HostToWorker & { type: 'start' }): Promise<AgentEvent | void> {
  const { goal, sessionId, runId, toolNames, toolParameters, toolDescriptions, provider, model: modelId, botId } = start
  // Agent-seat tools (plan §4): their api names stay in `toolNames` (allowed
  // set / active tools / builtin-row suppression) but they register from
  // start.agentTools and execute the worker-loaded pack backend locally, so
  // they are excluded from the host-bridge extension below.
  const agentTools = start.agentTools ?? []
  const agentToolNames = new Set(agentTools.map((t) => t.apiName))
  const loudAgentToolNames = new Set(agentTools.filter((t) => t.silent === false).map((t) => t.apiName))
  // Bridged (host-executed) tools, i.e. everything NOT agent-seat. Agent-seat
  // names stay in the active/allowed set but never cross the host bridge.
  const bridgedToolNames = toolNames.filter((n) => !agentToolNames.has(n))
  // Queue lock identity survives run teardown because session remains resident.
  residentSessionId = sessionId
  // issue #202 rung 1: a new turn supersedes any pending idle pre-compaction for
  // this session — cancel it (and forget the anti-thrash memo, the context is
  // about to change) before any session work starts.
  cancelIdleCompaction(sessionId, { forgetMemo: true })
  // Per-run: an abort of a previous run must not leak into a reused worker's next run.
  aborted = false
  // Slice 2: reset the resident turn counter for this run (the worker session is
  // resident across runs, so a new runId must restart turns at #1).
  activeRunId = runId
  workerResetTurn(sessionId, runId)
  rejectAllBashCredentialRequests('run superseded')

  const dataRoot = resolveDataRoot()
  const llm = resolveLlmConfig({ dataRoot, botId: start.botId })

  // P2 preload: reuse the eagerly-started pi import (kicked off at boot in main(),
  // overlapping host-side spawn overhead). The module is kept in memory; awaiting
  // it is ~free if it already resolved, or waits if the host sent 'start' first.
  // If the boot import rejected earlier, startRuntimeImport() re-arms a fresh attempt
  // (retry on next start — see the reset in the rejection handler).
  const { createAgentSession, DefaultResourceLoader, SettingsManager, ModelRuntime, defineTool } =
    await (runtimeImportPromise ?? startRuntimeImport())

  // Slow/ARM machines: pi's 5-minute HTTP *idle* budget (undici bodyTimeout /
  // headersTimeout) trips mid-stream and surfaces as「模型调用失败」. Raise it
  // process-globally ONCE per run, before any session is created, and record the
  // result as a single diag line (exact mirror of piSession.ts). Never throws
  // (best-effort; see modelRequestPolicy.ts). In the single-file worker bundle
  // undici may be unreachable → install returns {ok:false}; the settings merge and
  // the diag line below are unaffected.
  const idleTimeout = await installModelStreamIdleTimeout()
  workerAppendDiag({
    phase: MODEL_IDLE_TIMEOUT_DIAG_PHASE,
    sessionId,
    runId,
    ts: Date.now(),
    ok: idleTimeout.ok,
    budgetMs: idleTimeout.budgetMs,
    source: idleTimeout.source,
    message: idleTimeout.message,
  })

  const sessionCwd = start.sessionCwd || (() => {
    // legacy: sandbox worker started without sessionCwd (shouldn't happen after protocol update)
    const legacy = join(dataRoot, 'workspace')
    mkdirSync(legacy, { recursive: true })
    return legacy
  })()
  activeSessionCwd = sessionCwd

  // ── Startup dataRoot writes/reads — BEFORE fs jail (dataRoot is NOT a write root) ──
  sandboxDebug('runGoal:mkdirs:before')
  const agentDir = resolveAgentDir(dataRoot)
  mkdirSync(agentDir, { recursive: true })
  const skillsPath = join(dataRoot, 'agent', 'skills')
  mkdirSync(skillsPath, { recursive: true })
  sandboxDebug('runGoal:mkdirs:after')
  // Per-run skill set (agent-bot port): the host validates + jails the paths
  // before sending; absent (older host) → the global enabled set.
  const { resolveEnabledSkillPaths } = await import('../../skillsStore')
  const enabledSkillPaths = start.skillPaths ?? resolveEnabledSkillPaths(dataRoot, botId)
  process.env['PI_CODING_AGENT_DIR'] = agentDir


  // #166: the worker is bare node — it has NO Electron safeStorage, so it must
  // never be handed a `credentials` store and can never open credentials.enc.
  // authPath stays purely as pi's legacy fallback for non-secret `$…`/`!…`
  // references (migrate.ts leaves those in place for exactly this reason).
  // The durable credential for THIS run arrives in the start frame below.
  const createFreshModelRuntime = async (): Promise<ModelRuntime> => {
    const modelRuntime = await ModelRuntime.create({
      authPath: authPath(dataRoot),
      modelsPath: modelsPath(dataRoot),
      allowModelNetwork: false, // worker startup critical path: pi's refresh cost 11-15s
    })
    return modelRuntime
  }
  // Reuse the resident session's runtime when both exist: otherwise Turn 2
  // credential/provider changes land on a throwaway instance while
  // `activeSession.setModel()` validates against the stale one and fails with
  // `No API key for <provider>/<model>`.
  const modelRuntime =
    activeSession && activeModelRuntime ? activeModelRuntime : await createFreshModelRuntime()
  sandboxDebug('runGoal:modelRuntime:after')

  // ── FS jail: install AFTER startup writes, BEFORE pi session so builtin tools are jailed ──
  const sandboxRoots = start.roots ?? [sessionCwd, start.transcriptDir]
  if (start.sandboxHardening !== false) {
    // Reads of auth.json/models.json (dataRoot/agent/) are required at runtime
    // for model resolution (ensureCustomProvidersRegistered, setRuntimeApiKey,
    // hasConfiguredAuth, resolveModel) but those files are OUTSIDE the sandbox
    // write roots. Allow reads via readExtra; writes stay denied (credentials
    // must never be writable by the agent).
    installFsJail(sandboxRoots, { dataRoot })
    sandboxDebug('runGoal:fsJail:after')
    log('[fsJail] installed for roots:', ...sandboxRoots)
  }

  // ── Agent-seat pack backends (plan §4): load the owning pack's backend.js
  // for every start.agentTools entry, once per worker process per slug. Deps are
  // armed first (call-time ports), then the (idempotent) load runs AFTER the fs
  // jail so a backend that reads its own files is subject to the same jail as
  // everything else. Fail-closed per pack: a bad backend only loses its tools.
  setWorkerAgentBackendDeps({
    dataRoot,
    cwd: sessionCwd,
    require: (id, slug) => workerPackRequire(slug)(id),
    hostCall: (name, args, slug) => makeWorkerHostCall(slug)(name, args),
    // Floor on send (module-level) instead of the run-scoped emit closure, which
    // is declared later in runGoal; workerStampEvent keeps turn-marker parity.
    // Identity fields applied AFTER the pack event so a pack cannot spoof
    // another session/run by supplying its own sessionId/runId/ts.
    emitEvent: (event) =>
      send({
        type: 'event',
        event: workerStampEvent(sessionId, runId, {
          ...(event as object),
          sessionId,
          runId,
          ts: Date.now(),
        } as AgentEvent),
      }),
    // Filled in below once workerCreateChildSession exists (setWorkerAgentBackendDeps
    // is re-invoked there with the run's child factory).
    log: (...a) => log('[workerAgentBackends]', ...a),
  })
  await ensureWorkerAgentBackends(agentTools)

  // Register custom model providers so custom_* ids + FATIAO_LLM_* env override work in sandbox
  setSettingsDataRoot(dataRoot)
  try {
    // Validate plugin-provider host resolution in the worker too.
    await ensureCustomProvidersRegistered(modelRuntime, dataRoot)
  } catch {
    // settings not initialized; custom models unavailable in sandbox
  }

  // OAuth provider registration for signed-in providers (worker seat):
  // If the main process sent an oauthBridge frame, register those providers
  // so they appear in listModels/runnable options. This is the SAME code path
  // as main's ensureCustomProvidersRegistered — one module, no drift.
  if (start.oauthBridge) {
    try {
      await registerOAuthProvidersInRuntime(modelRuntime, start.oauthBridge, { sessionId: start.sessionId })
    } catch (err) {
      console.warn('[sandbox.worker] oauth provider registration skipped:', err instanceof Error ? err.message : String(err))
    }
  }

  // #166: the durable credential for THIS run arrives in the start frame (the
  // host resolved it once; memory only — the worker has no safeStorage and was
  // deliberately NOT given a `credentials` store). Applied here, after provider
  // registration and before any auth/model resolution, so `hasConfiguredAuth`
  // and the request itself see it. Absent → unchanged `No credentials` path.
  const appliedCredential = await applyWorkerCredential(start.credential, modelRuntime)
  if (appliedCredential) sandboxDebug(`runGoal:credential:${appliedCredential.providerId}`)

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

  // #84 — worker mirror of the in-process seat: the single global level is read
  // from the same `settings.json` (`setSettingsDataRoot` above invalidates the
  // cache; `getMainSettings()` also re-reads on mtime change). `minimal..max`
  // walk DOWN from the target, `ultra` takes the model's highest positive rung;
  // `null` = no positive rung, send no reasoning override. No product label ever
  // reaches pi.
  const requestedThinking = getGlobalThinkingLevel()
  const thinkingLevel = resolveThinkingRequest(model, requestedThinking)?.reasoning
  workerAppendDiag({
    phase: 'thinking.level',
    sessionId,
    runId,
    ts: Date.now(),
    ok: true,
    message: `${model.provider}/${model.id} requested=${requestedThinking} → ${thinkingLevel ?? 'no override'}`,
  })

  const shellRuntime = detectShellRuntime()
  // Slow/ARM machines: pi's 5-minute HTTP *idle* budget trips mid-stream and
  // surfaces as「模型调用失败」. Retry stays as configured; `modelRequestSettings`
  // only ADDS `retry.provider.timeoutMs` (the per-request TOTAL timeout pi hands
  // the openai client) and passes every other settings key (compaction /
  // shellPath) through untouched. Mirror of piSession.ts. See modelRequestPolicy.ts.
  const settingsManager = SettingsManager.inMemory(
    modelRequestSettings({
      compaction: { enabled: true },
      retry: { enabled: true, maxRetries: 2 },
      ...(shellRuntime.shellPath && !/(?:^|[\\/])cmd\.exe$/i.test(shellRuntime.shellPath)
        ? { shellPath: shellRuntime.shellPath }
        : {}),
    }),
  )

  // Reuse singleton bridge — only refresh sender / turn resolver each run.
  // Clear any leftover pending from a prior run that ended via rejectAll race
  // (rejectAll already did, but clear maps to be explicit) then re-arm sender.
  bridge.rejectAll('run superseded')
  bridge.setSender(send)
  try {
    workerAppendDiag({ phase: 'sandbox.bridge_created', bridgeId: bridge.bridgeId, sessionId, runId })
  } catch {}
  // Slice 2: attach the worker's live turn resolver so every bridged tool_call
  // frame carries the current turn marker (worker-generated from turn_start
  // state — never trusted from inbound). Host synthesizes tool_start/tool_end
  // with this marker so same-runId multi-turn tool calls stay distinct.
  bridge.setTurnResolver(() =>
    activeSessionId && activeRunId ? workerCurrentTurnId(activeSessionId, activeRunId) : null,
  )

  const childFactories: Array<(pi: any) => void> = [
    createWorkerToolsExtension(bridgedToolNames, bridge, toolParameters, toolDescriptions, (start as { toolTimeouts?: Record<string, number> }).toolTimeouts),
    (pi: any) =>
      pi.registerTool(
        createBashWithHardTimeout(
          sessionCwd,
          shellRuntime.shellPath ?? undefined,
          undefined,
          undefined,
          (credentialIds) => requestWorkerBashCredentials(credentialIds),
        ),
      ),
  ]
  const childActiveTools = ['read', 'bash', 'edit', 'write', ...bridgedToolNames]

  // Auto-approval gate (2026-09-27): every worker-side tool call — builtins,
  // bridged host tools and agent-seat tools — asks the HOST for a verdict (the
  // host owns the approval memory + the audit log and runs the three-layer gate:
  // rules → local head → human card).
  //
  // MUST EXCEED the host's card deadline (`APPROVAL_ASK_TIMEOUT_MS`, 2 min =
  // 120_000): the host may raise a confirmation card for THIS call and wait the
  // full card period, so a shorter bridge timeout would reject the call (12_000 →
  // the card was cut off after 12 s) before the host's Layer-2 policy — human
  // answer, or the unanswered-card decision — could run. 150_000 leaves headroom
  // for the host to decide (and answer the bridge) after the card period elapses;
  // the worker still fails closed if the host never replies at all.
  const WORKER_APPROVAL_HOST_TIMEOUT_MS = 3_660_000
  const workerToolApprovalFactory = createToolApprovalExtension(async ({ toolName, args }) => {
    const sid = activeSessionId ?? residentSessionId
    const rid = activeRunId
    const res = (await makeWorkerHostCall('host')('toolApproval', {
      sessionId: sid,
      ...(rid ? { runId: rid } : {}),
      toolName,
      args,
    }, WORKER_APPROVAL_HOST_TIMEOUT_MS)) as {
      allow?: unknown
      reason?: unknown
      source?: unknown
      terminate?: unknown
    } | null
    if (!res || typeof res.allow !== 'boolean') {
      throw new Error('host returned no approval verdict')
    }
    const source = typeof res.source === 'string' && res.source.trim() ? res.source : 'rules'
    return {
      allow: res.allow,
      reason: typeof res.reason === 'string' ? res.reason : '',
      source: source as ApprovalSource,
      ...(res.terminate === true ? { terminate: true } : {}),
    }
  })
  // Children of this worker are gated too (all tools).
  childFactories.push(workerToolApprovalFactory)

  // Sandbox token is constant full-access (Step 2); file tools pass through raw.
  const fileTools = wrapFileToolDefinitions({ sandboxMode: 'danger-full-access', cwd: sessionCwd })

  // Agent-seat tools execute the worker-loaded pack backend locally (never the
  // host bridge). One pi tool per start.agentTools entry; the rich schema /
  // description / prompt fields come from the frame. A missing local impl (the
  // pack backend failed to load) throws the documented fail-closed error.
  const workerAgentToolsFactory = (pi: any): void => {
    for (const t of agentTools) {
      pi.registerTool(
        defineTool({
          name: t.apiName,
          label: t.registryName,
          description: t.description,
          ...(t.promptSnippet !== undefined ? { promptSnippet: t.promptSnippet } : {}),
          ...(t.promptGuidelines !== undefined ? { promptGuidelines: t.promptGuidelines } : {}),
          parameters: t.parameters as any,
          async execute(_toolCallId: string, params: any, signal?: AbortSignal) {
            const impl = getWorkerAgentTool(t.slug, t.tool)
            if (!impl) {
              throw new Error(`agent tool unavailable in sandbox worker: ${t.registryName}`)
            }
            const toolCtx: WorkerAgentToolCtx = {
              sessionId: activeSessionId,
              runId: activeRunId,
              seat: 'worker',
              ...(signal ? { signal } : {}),
              ...(activeSessionCwd ? { cwd: activeSessionCwd } : {}),
            }
            const value = await impl.fn(params, toolCtx)
            return {
              content: [{ type: 'text' as const, text: wrapWorkerAgentToolResult(value) }],
              details: value,
            }
          },
        }),
      )
    }
  }

  // Agent-seat pack hooks (plan §4): one factory fanning out before_agent_start
  // (chain systemPrompt, in slug load order) and agent_settled. The hook list is
  // resolved at CALL time so a backend loaded on a later run is still observed
  // by the resident session's factory; identity comes from the live run globals.
  const workerAgentHooksFactory = (pi: any): void => {
    pi.on('before_agent_start', async (event: { systemPrompt?: string }) => {
      const before = listWorkerAgentHooks().filter((h) => h.beforeAgentStart.length > 0)
      if (before.length === 0) return undefined
      const base = typeof event?.systemPrompt === 'string' ? event.systemPrompt : ''
      let systemPrompt = base
      const sid = activeSessionId ?? residentSessionId ?? sessionId
      for (const { slug, beforeAgentStart } of before) {
        for (const fn of beforeAgentStart) {
          try {
            const res = await fn({ sessionId: sid, runId: activeRunId ?? undefined, systemPrompt })
            if (res && typeof res.systemPrompt === 'string') systemPrompt = res.systemPrompt
          } catch (err) {
            log(`[sandbox.worker] pack '${slug}' before_agent_start failed:`, err instanceof Error ? err.message : String(err))
          }
        }
      }
      return systemPrompt === base ? undefined : { systemPrompt }
    })
    pi.on('agent_settled', async () => {
      const settled = listWorkerAgentHooks().filter((h) => h.settled.length > 0)
      const sid = activeSessionId ?? residentSessionId ?? sessionId
      for (const { slug, settled: hooks } of settled) {
        for (const fn of hooks) {
          try {
            await fn({ sessionId: sid, runId: activeRunId ?? undefined })
          } catch (err) {
            log(`[sandbox.worker] pack '${slug}' agent_settled failed:`, err instanceof Error ? err.message : String(err))
          }
        }
      }
    })
  }

  // ask_user_question is parent-only — NOT in childFactories / childActiveTools
  const factories: Array<(pi: any) => void> = [
    ...childFactories,
    // workerToolApprovalFactory is already inherited via ...childFactories
    // (registered once for both parent and child sessions).
    workerAgentToolsFactory,
    workerAgentHooksFactory,
    (pi: any) => pi.registerTool(fileTools.read),
    (pi: any) => pi.registerTool(fileTools.write),
    (pi: any) => pi.registerTool(fileTools.edit),
  ]
  // PORT C: pack-owned pi extensions may create child sessions. The worker owns
  // the sandbox-appropriate wiring (bridged tool factories + tool names), so a
  // pack child gets the SAME depth-1 surface a subagent child gets here — no koffi
  // host tools, no askUser, no nested subagents. The child is tied to the worker
  // parent run's abort signal (available at call time, not load time).
  const workerCreateChildSession = async (opts: unknown): Promise<unknown> => {
    const o = (opts && typeof opts === 'object' ? opts : {}) as Record<string, unknown>
    const str = (v: unknown, d = ''): string => (typeof v === 'string' ? v : d)
    const agentId = str(o.agentId, `pack_${runId.slice(0, 8)}`)
    if (str(o.prompt) === '') throw new Error('createChildSession requires a prompt')
    const { runChildSession } = await import('../childSession')
    return await runChildSession({
      agentId,
      prompt: str(o.prompt),
      name: str(o.name, 'Pack child'),
      description: str(o.description, 'pack-created session'),
      sessionCwd,
      parentRunId: runId,
      dataRoot,
      sandbox: true,
      model,
      modelRuntime,
      shellPath: shellRuntime.shellPath ?? undefined,
      signal: activeParentAbort?.signal ?? new AbortController().signal,
      parentSessionId: sessionId,
      onTextDelta: () => {},
      onToolActivity: () => {},
      // worker-appropriate wiring: bridged tools, not host-only factories
      extensionFactories: childFactories,
      activeToolNames: childActiveTools,
    })
  }
  // Publish the run's child factory to the agent-seat backends (the port did
  // not exist when deps were armed above).
  patchWorkerAgentBackendDeps({ createChildSession: workerCreateChildSession })
  // #117: host-owned parent-only tools (ask_question / todo / subagent_*).
  // They are never added to childFactories / childActiveTools (depth 1).
  const hostParentEmit = (event: unknown): void => {
    const sid = activeSessionId ?? sessionId
    const rid = activeRunId ?? runId
    send({
      type: 'event',
      event: workerStampEvent(sid, rid, {
        ...(event as object),
        sessionId: sid,
        runId: rid,
        ts: Date.now(),
      } as AgentEvent),
    })
  }
  workerSubagentRegistry.deps = {
    dataRoot,
    botId: start.botId,
    config: start.subagentConfig ?? { maxConcurrent: 10, presets: [] },
    sessionCwd,
    emitEvent: hostParentEmit,
    createChildSession: workerCreateChildSession,
    requireActiveRun: true,
  }
  factories.push(
    createHostAskExtension({
      sessionId,
      askQuestion: (payload) => askUserRaiseOnHost(payload, HOST_CALL_ASK_TIMEOUT_MS),
    }),
  )
  const hostTodoExtension = createHostTodoExtension({
    sessionId,
    dataRoot,
    emitAgentEvent: hostParentEmit,
  })
  if (hostTodoExtension) factories.push(hostTodoExtension)
  factories.push(
    createHostSubagentExtension({
      registry: workerSubagentRegistry,
      dataRoot,
      botId,
      sessionCwd,
      emitEvent: hostParentEmit,
      createChildSession: workerCreateChildSession,
    }),
  )
  // PORT B: pack-owned pi extensions, api built from the worker runtime. The
  // SAME loader runs in Electron main (piSession.ts); a pack's extension.js
  // is therefore active in BOTH the in-process and sandboxed paths. require is
  // the worker shim (bundle-relative, allowlist mirror); hostCall is the generic
  // JSONL frame whose replies the main() loop routes back here. Fail-closed: a
  // bad pack is skipped and the capability-gated host builtin is used instead.
  const loadedPackPi = await loadPackPiExtensions(dataRoot, {
    dataRoot,
    agentDir,
    cwd: sessionCwd,
    sessionId,
    botId,
    seat: 'worker',
    require: (id, slug) => workerPackRequire(slug)(id),
    hostCall: (name, args, slug) => makeWorkerHostCall(slug)(name, args),
    // Floor on send (module-level) instead of the run-scoped emit closure, which
    // is declared later in runGoal; workerStampEvent keeps turn-marker parity.
    // Identity fields applied AFTER the pack event so a pack cannot spoof
    // another session/run by supplying its own sessionId/runId/ts.
    emitEvent: (event) =>
      send({
        type: 'event',
        event: workerStampEvent(sessionId, runId, {
          ...(event as object),
          sessionId,
          runId,
          ts: Date.now(),
        } as AgentEvent),
      }),
    createChildSession: workerCreateChildSession,
  })
  // Capability gates drive the active-tool list the host composes. Each
  // capability's tools + prompt contribution are pack-owned (`extension.js`);
  // a pack that ships no extension contributes nothing (fail-closed).
  const memoryHostCall = makeWorkerHostCall('memory')
  factories.push(
    await createHostMemoryExtension({
      dataRoot,
      botId: start.botId,
      sessionId,
      completeOnce: async (args) =>
        (await memoryHostCall('completeOnce', { ...args, botId: args.botId ?? start.botId })) as {
          ok?: boolean
          value?: string
          text?: string
          message?: string
        },
      log: (...args) => log('[memory]', ...args),
    }),
  )
  // Generic hook key: no capability gate — no shipped agentHooks yields [] (no-op).
  factories.push(...resolvePiFactories(loadedPackPi, 'agentHooks'))
  // todo / ask / subagent no longer go through PORT B here: their tools are
  // agent-seat tools registered by the pack backend, and the worker-side wiring
  // is the next stage. Only the hook-heavy packs remain on this path.

  // Slice 2A: single source of truth for the composed system prompt (mirrors
  // piSession). Declared after every input above is assigned; consumed by
  // systemPromptOverride and once by the bounded preview event.
  const channelAppendix =
    typeof start.channelAppendix === 'string' && start.channelAppendix.trim()
      ? start.channelAppendix
      : ''
  const composeSystemPrompt = (): string => {
    const base = buildSystemPrompt(shellRuntime, start.kbs, dataRoot, {}, start.botId)
    if (!channelAppendix) return base
    return base ? `${base}\n${channelAppendix}` : channelAppendix
  }

  // ── pre-send context slimming (mirror of piSession; same host-owned module) ─
  // The sandbox seat needs it for the same reason the in-process seat does: a
  // model switch to a smaller window (or an optimistic window in a custom model)
  // must not end in pi's "switch to a larger-context model" wording. Only the
  // message array of the request being sent is slimmed; the worker's transcript,
  // the host's UI transcript and pi's own state are untouched. Registered LAST
  // (after the pack `context` hooks) and every input resolved at HOOK time —
  // this factory list is reused by the resident worker session across runs.
  //
  // Memo key for the composed prompt: the worker reuses its session too, and
  // `buildSystemPrompt` reads the plugin manifests/templates from disk, so the
  // hook must not re-compose it before every provider request.
  const contextPromptKey = (): string =>
    `${sessionCwd}\u0000${enabledSkillPaths.join('|')}\u0000${JSON.stringify(start.kbs ?? null)}${
      channelAppendix ? `\u0000${channelAppendix}` : ''
    }`
  factories.push(
    createContextSlimExtension({
      model: (ctx) => liveModelFromContext(ctx) ?? { id: model.id, contextWindow: model.contextWindow },
      sessionId: () => sessionId,
      session: () => session,
      systemPrompt: composeSystemPrompt,
      promptKey: contextPromptKey,
      compaction: () => settingsManager.getCompactionSettings(),
      // issue #193 step 1 (mirror of piSession): feed the window-clamped
      // keepRecentTokens back into pi's live settings so its cut point can
      // actually drop history on a small window. See contextSlim.ts.
      applyCompactionBudget: ({ keepRecentTokens }) =>
        settingsManager.applyOverrides({ compaction: { keepRecentTokens } }),
      onSlim: (diag) => workerAppendDiag({ ...diag, phase: CONTEXT_SLIM_PHASE, sessionId, runId, ts: Date.now() }),
      onError: (err) =>
        workerAppendDiag({
          phase: CONTEXT_SLIM_ERROR_PHASE,
          sessionId,
          runId,
          ts: Date.now(),
          error: err instanceof Error ? err.message : String(err),
        }),
    }),
  )

  // ── model choice inputs for the compaction summariser (issue #193 wave 2) ──
  // `pendingCompactorExclude` is the model the session is about to switch TO, set
  // only while pi compacts for that switch: the summariser must never be the
  // model that is about to fail. Mirrors piSession.ts.
  let pendingCompactorExclude: string | null = null
  /** Host-supplied ordered candidates: live model → last transcript model →
   *  largest configured window. Resolved at HOOK time (a resident worker
   *  reuses this factory list across runs and model switches). */
  const compactorCandidates = (): CompactorModel[] => {
    const raw: unknown[] = []
    try {
      if (activeSession?.model) raw.push(activeSession.model)
    } catch {
      /* not constructed yet */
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

  // ── issue #193 wave 2 (steps 2 + 3): same handler, same module ──────────
  // Mirror of piSession.ts: pi's three compaction paths all summarise ALL
  // discarded history in ONE request with the currently selected model, which
  // overflows on a long session and dies — and on the overflow path the
  // summariser is the model that just failed. This handler replaces that
  // summarisation (returning `{compaction}`) with a model that HOLDS the input
  // plus chunked requests, and returns `undefined` on every incomplete/failed
  // path so pi's own behaviour stays the fallback.
  //
  // The worker CANNOT import the host's one-shot completion helper (it is a
  // separate bundle with no host settings/credential store), so the `ask` is built on
  // the runtime THIS seat already resolves the run's model from —
  // `modelRuntime.completeSimple` + the shared `resolveModel`. That is the same
  // one-shot call shape `makeRefineCompleteSimple` uses, with the model passed
  // explicitly instead of re-resolved, i.e. one code path and no second
  // resolver. Both seats therefore behave identically for the user.
  factories.push(
    createCompactionSummaryExtension({
      ask: makeRuntimeAsk(modelRuntime, (providerId, modelId) =>
        resolveModel(modelRuntime, providerId, modelId),
      ),
      candidates: () => compactorCandidates(),
      exclude: () => pendingCompactorExclude,
      reserveTokens: () => settingsManager.getCompactionSettings().reserveTokens,
      sessionId,
      runId,
      onDiag: (row) => workerAppendDiag({ ...row, ts: Date.now() }),
    }),
  )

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
    // Slice 2A: same composition for pi and for the preview event.
    systemPromptOverride: () => composeSystemPrompt(),
  })
  await resourceLoader.reload()
  reportSkillDiagnostics(resourceLoader)

  const sessionManager = await openPiSessionManager(sessionCwd, start.transcriptDir)
  // edit-last-user: the leaf move alone does not drop the abandoned turn from a
  // RESIDENT worker session — the model context is agent.state.messages, so
  // re-derive it (rederiveAgentContext). See piSessionStore for the full note.
  let editLeafMoved = false
  if (start.editLastUser) {
    const lastUser = findLastUserEntryParentId(sessionManager)
    if (lastUser.kind === 'root') {
      sessionManager.resetLeaf()
    } else if (lastUser.kind === 'branch') {
      sessionManager.branch(lastUser.parentId)
    }
    editLeafMoved = lastUser.kind !== 'none'
  }

  // Slice-2: toolParameters fingerprint — detect stale bridged-tool schemas
  // (e.g. preferFile added to artifact.import). Stable hash so cross-run
  // value changes are comparable.
  const incomingToolsHash = (() => {
    const h = createHash('sha256')
    const keys = Object.keys(toolParameters).sort()
    h.update(JSON.stringify(keys))
    for (const k of keys) h.update(JSON.stringify(toolParameters[k]))
    return h.digest('hex').slice(0, 16)
  })()
  const mode = (process.env['FATIAO_SESSION_TOOLS_REFRESH'] ?? 'observe').toLowerCase()
  const toolsRefreshDisabled = mode === '0' || mode === 'off' || mode === 'disable'
  const toolsRefreshObserve = !toolsRefreshDisabled && (mode === 'observe' || mode === '')
  const incomingHashForCompare = (start as { toolParametersHash?: string }).toolParametersHash ?? incomingToolsHash
  const toolsStale =
    !!activeSession &&
    !!activeSessionToolsHash &&
    activeSessionToolsHash !== incomingHashForCompare
  // Observe mode: only diag, no dispose — lets us measure hash stability before enabling rebuild
  if (toolsStale) {
    workerAppendDiag({
      phase: 'sandbox.tools_hash_mismatch',
      sessionId,
      runId,
      incomingHash: incomingHashForCompare,
      activeHash: activeSessionToolsHash,
      mode: toolsRefreshDisabled ? 'disabled' : toolsRefreshObserve ? 'observe' : 'dispose',
      willDispose: !toolsRefreshDisabled && !toolsRefreshObserve,
    })
    if (!toolsRefreshDisabled && !toolsRefreshObserve) {
      try {
        activeSession!.dispose()
      } catch {}
      activeSession = null
      activeModelRuntime = null
      activeSessionToolsHash = null
      // keep resident forwarder attachment per-new-session below
    }
  } else if (activeSession && activeSessionToolsHash) {
    workerAppendDiag({
      phase: 'sandbox.tools_hash_match',
      sessionId,
      runId,
      hash: incomingHashForCompare,
      mode: toolsRefreshDisabled ? 'disabled' : toolsRefreshObserve ? 'observe' : 'dispose',
    })
  }

  let session: PiSessionHandle

  // Slice 2: stamp the current turn marker onto every forwarded event so the host
  // conversion (workerHost) preserves parity with the in-process AgentEvent shape.
  // Hoisted above the session-reuse block so it is in scope for the per-run
  // subscriber and the pre-switch compaction guard (issue #202 rung 4: the guard no
  // longer reports a compacting state — the gauge is silent on that path).
  const emit = (event: AgentEvent): void => {
    send({ type: 'event', event: workerStampEvent(sessionId, runId, event) })
  }

  /**
   * Shrinking-window guard (mirror of runPiGoal): pi's overflow recovery
   * summarizes with `session.model`, so compacting BEFORE switching to a smaller
   * window is the difference between recovery and `Context overflow recovery
   * failed…`. Candidates are resolved here (only this layer has the registry).
   */
  const compactBeforeSwitch = async (target: Model<any>): Promise<void> => {
    const candidates: Model<any>[] = []
    const current = session.model as Model<any> | undefined
    if (current) candidates.push(current)
    const prev = lastAssistantModelFromEntries(sessionManager.getBranch())
    if (prev && (!current || current.id !== prev.modelId || current.provider !== prev.providerId)) {
      try {
        candidates.push(resolveModel(modelRuntime, prev.providerId, prev.modelId))
      } catch {
        // previous model no longer resolvable — the live one is all we have
      }
    }
    // issue #193 wave 2: never summarise with the model this switch heads TO.
    pendingCompactorExclude = modelKey(target)
    try {
      await compactBeforeWindowDrop(session, target, candidates)
    } finally {
      pendingCompactorExclude = null
    }
  }

  if (activeSession) {
    // Slice 3.1: reuse the resident session across runs (no dispose between runs).
    session = activeSession
    // Model diff-apply: re-apply if the requested model identity (provider+id)
    // differs.
    const cur = session.model
    if (!cur || cur.provider !== model.provider || cur.id !== model.id) {
      try {
        await compactBeforeSwitch(model)
        if (session.model !== model) await session.setModel(model)
      } catch (err) {
        const c = classifyAgentError(err instanceof Error ? err.message : String(err))
        return workerStampEvent(sessionId, runId, { sessionId, runId, kind: 'error', ts: Date.now(), message: c.message, fatiaoCode: c.code })
      }
    }
    // #238: diff-apply this run's resolved level onto the resident session.
    // `setModel` above already re-clamped pi's own level for the new model; a
    // `null` resolution sends nothing and leaves that clamped level alone.
    if (thinkingLevel && session.thinkingLevel !== thinkingLevel) {
      session.setThinkingLevel(thinkingLevel)
    }
  } else {
    const created = await createAgentSession({
      cwd: sessionCwd,
      model,
      modelRuntime,
      resourceLoader,
      sessionManager,
      settingsManager,
      // #238: only a resolved patch is an override; absent → pi's own default
      // (clamped to `off` on a model with no thinking knob).
      ...(thinkingLevel ? { thinkingLevel } : {}),
    })
    session = created.session
    // Attach the resident forwarder once; it survives the run (session is resident).
    attachResidentForwarder(session)
    activeSession = session
    activeModelRuntime = modelRuntime
    // Cold start still rehydrates the transcript from disk; a context that no
    // longer fits the requested window must be compacted while a model that CAN
    // hold it (the one recorded in the transcript) is selected.
    await compactBeforeSwitch(model)
  }
  // edit-and-rerun: the leaf move above is not enough on the REUSE path — the
  // live session's model context is agent.state.messages, so re-derive it on
  // whichever session serves this run (pi's navigateTree does the same).
  if (editLeafMoved) rederiveAgentContext(session, sessionManager)

  // Track the hash that built the current session's extensionFactories/defineTool
  // bindings so the next run can detect schema drift. Stored even when reuse is
  // disabled so the kill-switch (FATIAO_SESSION_TOOLS_REFRESH=0) can be toggled
  // without losing the baseline.
  activeSessionToolsHash = incomingHashForCompare

  // Agent-first: pi coding tools + Fatiao desktop extensions + harness
  session.setActiveToolsByName([
    'read',
    'bash',
    'edit',
    'write',
    ...toolNames,
    ASK_QUESTION_TOOL_NAME,
    TODO_TOOL_NAME,
    ...SUBAGENT_TOOL_NAMES,
    ...MEMORY_TOOL_NAMES,
  ])
  activeSession = session

  // Slice 2A: exactly ONE bounded prompt row per run, emitted here (emit now
  // exists; still well before session.prompt at the bottom, so no retry can
  // double it). Built-ins-only mirror of piSession: bridged tool rows are
  // synthesized host-side and stay host-authoritative, so no category is
  // attached to them here.
  emit({
    sessionId,
    runId,
    kind: 'prompt',
    ts: Date.now(),
    prompt: { ...safeSystemPromptPreview(composeSystemPrompt), promptType: 'system' },
  })

  // Abort signal for parent run (worker receives abort message → abort session)
  const parentAbort = new AbortController()
  activeSessionId = sessionId
  activeParentAbort = parentAbort

  // Subscribe: forward assistant_text; capture stopReason for terminal classification.
  // Host synthesizes tool_start/tool_end around invokeTool, so worker MUST
  // NOT emit tool_execution_* events — that would double-emit.
  let toolStartCount = 0
  let assistantTextChars = 0
  // Slice 1b: per-turn assistant delta sequence (mirrors runPiGoal). 1-based,
  // monotonic within turn, common across thinking + text; reset on turn_start.
  let deltaSeq = 0
  let lastStopReason: string | undefined
  let lastErrorMessage: string | undefined
  // §2.3 (worker seat): the two fields that go into EVERY `phase:'end'` diag row —
  // the RAW (unclassified) failure string for 排障, and whether it looks like a
  // client/transport idle timeout. NEVER emitted to the renderer. `raw` defaults to
  // the run's last captured error; the throw path passes the exception message
  // explicitly so a throw before any `message_end` is not lost (mirror of runPiGoal).
  const workerEndTimeoutFields = (raw: string | null | undefined = lastErrorMessage) => ({
    lastErrorMessageRaw: raw ?? null,
    timeoutSuspected: isTimeoutSuspected(raw),
  })
  // Issue #13 ③ (mirrors runPiGoal): did THIS run actually compact? Stays false
  // when the cut point finds nothing to drop (one huge message).
  let compactedThisRun = false
  // #149 lane E: per-run state, deliberately NOT module-level. The worker session
  // is resident across runs (`activeSession`, reused whenever the tools hash and
  // model match), so a module-global guard would keep refusing to nudge a name that
  // was already corrected during an earlier run of this process. One instance per
  // runGoal() call, next to the other per-run accumulators, where `runId` is in
  // scope — same placement rule as the guard in piSession.ts.
  const unknownToolNudgeGuard = new NudgeGuard()
  // #183: at most ONE durable hidden-turn marker per run (the trigger prompt is
  // the run's first user message_end; a follow-up/steer inside the same run is
  // genuinely part of the run and stays visible). Run-scoped, never module-level
  // — the worker session (and this process) outlives the run.
  let hiddenTurnMarked = false

  const unsubscribe = session.subscribe((e: AgentSessionEvent) => {
    // Slice 2: pi's documented turn_start is the turn boundary, but the counter
    // is bumped ONCE in attachResidentForwarder (subscribed before this per-run
    // subscriber) so the marker update precedes the resident forwarder's
    // user_message read and these delta stamps regardless of subscription order.
    // This per-run subscriber must NOT re-bump (single bump site). It only
    // resets its own per-turn delta sequence here.
    if (e.type === 'turn_start') {
      deltaSeq = 0
      return
    }
    if (e.type === 'message_update') {
      const ame = e.assistantMessageEvent
      if (ame.type === 'text_delta') {
        assistantTextChars += ame.delta.length
        deltaSeq++
        emit({ sessionId, runId, kind: 'assistant_text', ts: Date.now(), text: ame.delta, deltaSeq })
      }
      if (ame.type === 'thinking_delta') {
        deltaSeq++
        emit({ sessionId, runId, kind: 'assistant_thinking', ts: Date.now(), text: ame.delta, deltaSeq })
      }
    }
    if (e.type === 'message_end') {
      const msg = e.message
      if (msg && msg.role === 'assistant') {
        const am = msg as import('@earendil-works/pi-ai').AssistantMessage
        if (am.stopReason) lastStopReason = am.stopReason
        if (am.errorMessage) lastErrorMessage = am.errorMessage
        // Context gauge: every assistant turn carries fresh provider usage.
        emitContextUsage(emit, sessionId, runId, session)
      }
      // #183 — durable hidden trigger turn. Same contract as
      // piSession.runPiGoal: anchor on the pi session ENTRY id, never on the
      // prompt text. The worker only reports the id; the HOST owns the
      // ui-events writer (jail + seq), so no second implementation of that file
      // format exists.
      //
      // ORDERING (verified in pi's AgentSession._handleAgentEvent): for
      // `message_end` it emits to subscribers FIRST (synchronously) and only
      // then calls `sessionManager.appendMessage(...)`; `_appendEntry` sets
      // `this.leafId = entry.id`. So one microtask later `getLeafId()` is exactly
      // this user entry.
      if (start.hiddenUserTurn === true && !hiddenTurnMarked && msg && msg.role === 'user') {
        hiddenTurnMarked = true
        queueMicrotask(() => {
          const entryId = sessionManager.getLeafId()
          if (entryId) send({ type: 'hiddenTurn', entryId })
        })
      }
    }
    if (e.type === 'auto_retry_start') {
      workerAppendDiag(modelRetryDiagRow(e, { sessionId, runId }))
      deltaSeq = 0
      assistantTextChars = 0
      emit({ sessionId, runId, kind: 'retry_reset', ts: Date.now() })
    }
    if (e.type === 'auto_retry_end') {
      if (!e.success) {
        workerAppendDiag({
          phase: 'model.retry.end', sessionId, runId, ts: Date.now(),
          attempt: e.attempt, attempts: e.attempt, success: false,
          errorCode: e.finalError ? classifyAgentError(e.finalError).code : null,
          errorMessageRaw: e.finalError ?? null,
        })
      }
      if (!e.success && e.finalError) {
        lastStopReason = 'error'
        lastErrorMessage = e.finalError
      }
    }
    // Context gauge: compaction is silent (issue #202 rung 4) — no compacting state
    // reaches the renderer; the gauge simply refreshes when the pass lands.
    if (e.type === 'compaction_start') {
      compactedThisRun = true
      return
    }
    if (e.type === 'compaction_end') {
      // Issue #13 ② (mirrors the host): a FAILED compaction carries pi's
      // actionable guidance in `errorMessage` (result undefined; an abort or a
      // successful end carries none). Record it as the run's error text so the
      // terminal classification surfaces pi's wording — never a user abort, and
      // lastStopReason is left alone so a successful run is not failed here.
      if (!e.aborted && typeof e.errorMessage === 'string' && e.errorMessage.trim()) {
        lastErrorMessage = e.errorMessage.trim()
      }
      if (e.result) compactedThisRun = true
      emitContextUsage(emit, sessionId, runId, session)
      return
    }
    // Builtin tools (read/bash/edit/write) execute inside the worker; bridged
    // tools execute on the host which synthesizes their tool_start/tool_end.
    // Forward builtin tool events only so the UI/e2e can observe them without
    // double-emitting bridged ones. Agent-seat tools (todo/ask/subagent) are in
    // toolNames and stay silent here.
    if (e.type === 'tool_execution_start') {
      toolStartCount++
      if ((!toolNames.includes(e.toolName) && !HOST_PARENT_TOOL_NAMES.has(e.toolName)) || loudAgentToolNames.has(e.toolName)) {
        emit({
          sessionId,
          runId,
          kind: 'tool_start',
          ts: Date.now(),
          call: {
            name: e.toolName,
            args: e.args,
            ...builtinToolCallIdField(e.toolCallId),
            // Slice 2A: worker built-ins only (read/bash/edit/write). bash →
            // 'terminal' on THIS row; no separate terminal event is emitted,
            // so bridged/host rows cannot double-count.
            ...traceCategoryField(e.toolName),
          },
        })
      }
    }
    if (e.type === 'tool_execution_end') {
      // #149 lane E (worker seat — the DEFAULT product path: `resolveRunPath` in
      // agentIpc.ts returns 'sandboxed-worker' as soon as `agentSandbox` is true,
      // and DEFAULT_SETTINGS.agentSandbox is true, so wiring only piSession.ts left
      // the symptom live on a stock install). pi refuses an invented tool name
      // inside pi-agent-core (`prepareToolCall` → 'Tool <name> not found') BEFORE
      // beforeToolCall and before tools/registry.ts ever sees the name, so the
      // registry's suggestion-bearing not-found text cannot reach the model here
      // either — same gap, same fix, same pure module as piSession.ts. Steer the
      // corrective line once per (runId, name). Additive only: it never throws, never
      // awaits, never aborts, and does not change the emit below.
      if (e.isError) {
        // QA-1029b: an empty `function.name` yields pi's `Tool  not found`, which
        // parseUnknownToolName refuses by design — so before this lane this seat
        // (the DEFAULT product path) emitted no steer at all for it and the model
        // retried the dead call until the budget died. The two predicates are
        // disjoint, so exactly one of the two lines fire; still ONE sandbox-gated
        // diag line, never a file append (issue #89).
        const nameless = parseNamelessToolCall(toolResultText(e.result))
        const ghostName = parseUnknownToolName(toolResultText(e.result))
        const nudgeKey = nameless ? NAMELESS_TOOL_GUARD_KEY : ghostName
        if (nudgeKey !== null && unknownToolNudgeGuard.shouldFire(runId, nudgeKey)) {
          try {
            const nudgeText = ghostName === null ? namelessToolNudge() : unknownToolNudge(ghostName)
            // The worker's diag seam is the sandbox-gated stderr helper, NOT the
            // host's `appendDiag(dataRoot, …)`: the file that append writes is the
            // one the Low-integrity token denies (issue #89), and adding another
            // append site here would be a new file write from inside the jail. At
            // most one line, and only when the sandbox allows it.
            sandboxDebug(
              `tool.unknown_name.nudge${nameless ? ' nameless=true' : ''} run=${runId} session=${sessionId} apiTool=${e.toolName} parsed=${ghostName ?? NAMELESS_TOOL_CALL} nudge=${nudgeText}`,
            )
            void session.steer(nudgeText).catch(() => {})
          } catch {
            // a recovery hint must never be the reason a run fails
          }
        }
      }
      if ((!toolNames.includes(e.toolName) && !HOST_PARENT_TOOL_NAMES.has(e.toolName)) || loudAgentToolNames.has(e.toolName)) {
        emit({
          sessionId,
          runId,
          kind: 'tool_end',
          ts: Date.now(),
          call: {
            name: e.toolName,
            ...builtinToolCallIdField(e.toolCallId),
            ...traceCategoryField(e.toolName),
          },
          ok: !e.isError,
          result: e.result,
          // N2: pi error results are `{content:[{type:'text',text}]}` — String() would
          // ship "[object Object]" to the renderer's failed tool row.
          message: e.isError ? toolResultText(e.result) : undefined,
        })
      }
    }
  })

  try {
    // Context gauge: seed the ring for this run (mirrors runPiGoal).
    emitContextUsage(emit, sessionId, runId, session)

    // A fresh run is budgeted by the NORMAL pass: the aggressive pass below is a
    // one-shot retry, never a leftover from an earlier failed run.
    clearAggressiveSlim(sessionId)
    // ── overflow → ONE silent deep-slim retry (mirror of runPiGoal) ──────────
    // Same product decision and same trigger: pi's own overflow wording,
    // classified by the untouched `classifyAgentError` regex. The retry sends the
    // SAME goal with the aggressive budget, after branching the failed attempt
    // away (the edit-and-rerun machinery) so it cannot ride along in the model
    // context. Only if that fails too does the run end — with a neutral sentence.
    //
    // ── THIRD step: one silent MODEL FALLBACK (same provider, larger window) ──
    // Mirror of runPiGoal: after the aggressive retry ALSO overflows, the user's
    // model cannot hold even the smallest request that can be sent — nothing is
    // slimmable any more. Run the turn on a larger-window model of the SAME
    // provider (once per run, silent) and leave ONE neutral sentence behind: the
    // event carries the i18n KEY and the host renderer resolves it, so no model
    // name, window or other term reaches the user. The selected model itself is
    // never written — the worker session is re-pointed for this attempt only and
    // the next run re-applies the selected model (see the diff-apply above).
    let modelSwitched = false
    const switchToLargerWindowModel = async (): Promise<boolean> => {
      if (modelSwitched) return false // at most ONE switch per run
      const current = session.model as Model<any> | undefined
      const providerId = typeof current?.provider === 'string' ? current.provider : ''
      const modelId = typeof current?.id === 'string' ? current.id : ''
      const window = current?.contextWindow
      if (!providerId || !modelId || !(typeof window === 'number' && window > 0)) return false
      // Smallest request that can possibly be sent (mirror of runPiGoal): system
      // prompt + tool declarations + the last user message; a lower bound, so we
      // only switch when the turn is provably impossible.
      const messages = session.messages ?? []
      const systemPromptChars = composeSystemPrompt().length + toolDeclarationChars(session)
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
        return false
      }
      try {
        await session.setModel(next)
      } catch {
        return false
      }
      modelSwitched = true
      // Records the model that REALLY runs this turn.
      workerAppendDiag({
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
      await withAgentSessionId(sessionId, () => withAgentRunId(runId, () => session.prompt(goal)))
      if (aborted || lastStopReason === 'aborted') break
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
      workerAppendDiag({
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

    // Defer terminal emit until after busy=false so a back-to-back start
    // cannot race into 'worker busy'. Host finalizes on the event.
    if (aborted || lastStopReason === 'aborted') {
      workerAppendDiag({ phase: 'end', sessionId, runId, ts: Date.now(), kind: 'cancelled', ...workerEndTimeoutFields() })
      return workerStampEvent(sessionId, runId, { sessionId, runId, kind: 'cancelled', ts: Date.now() })
    }
    if (lastStopReason === 'error') {
      workerAppendDiag({ phase: 'end', sessionId, runId, ts: Date.now(), kind: 'error', ...workerEndTimeoutFields() })
      const c = classifyAgentError(lastErrorMessage || '模型调用失败')
      return workerStampEvent(sessionId, runId, { sessionId, runId, kind: 'error', ts: Date.now(), message: c.message, fatiaoCode: c.code })
    }
    // Output budget, not a user stop and not a failure: the provider truncated the
    // reply mid-stream (`stopReason === 'length'`). Mirror of runPiGoal — the run is
    // still ok, but a cut answer must not read as a finished one, so say it on the
    // same neutral channel the silent-model-switch notice uses (an i18n KEY resolved
    // by the renderer; the worker does not know the UI language).
    if (lastStopReason === 'length') {
      emit({
        sessionId,
        runId,
        kind: 'assistant_text',
        ts: Date.now(),
        text: '',
        noticeKey: OUTPUT_TRUNCATED_NOTICE_KEY,
      })
      workerAppendDiag({ phase: 'end', sessionId, runId, ts: Date.now(), kind: 'done', truncated: true, ...workerEndTimeoutFields() })
    }
    if (toolStartCount === 0 && assistantTextChars === 0) {
      workerAppendDiag({ phase: 'end', sessionId, runId, ts: Date.now(), kind: 'error', ...workerEndTimeoutFields() })
      const c = classifyAgentError('模型无响应，请检查网络与模型配置')
      return workerStampEvent(sessionId, runId, { sessionId, runId, kind: 'error', ts: Date.now(), message: c.message, fatiaoCode: c.code })
    }
    // Issue #13 ③ (mirrors runPiGoal): context stuck above the model window with
    // NO compaction this run — DIAG ONLY (排障). The pre-send slim handles the
    // user-facing side silently; the old "start a new task / switch to a
    // larger-context model" copy is gone on purpose. One row per 50% band; <100%
    // clears the record so a later stuck state is recorded again.
    const stuckUsage = readContextUsage(session)
    const stuckBucket = contextStuckWarnBucket(stuckUsage)
    if (shouldWarnContextStuck(stuckUsage, compactedThisRun, contextStuckWarnedBucket.get(sessionId))) {
      workerAppendDiag({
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
      contextStuckWarnedBucket.delete(sessionId)
    }

    // Context gauge: final snapshot before the terminal emit.
    emitContextUsage(emit, sessionId, runId, session)
    // issue #193 step 0 (mirror of piSession): one estimate-vs-provider row.
    appendEstimateGapDiag((entry) => workerAppendDiag(entry), session, { sessionId, runId })
    workerAppendDiag({ phase: 'end', sessionId, runId, ts: Date.now(), kind: 'done', ...workerEndTimeoutFields() })
    return workerStampEvent(sessionId, runId, { sessionId, runId, kind: 'done', ts: Date.now(), ok: true })
  } catch (err) {
    if (aborted) {
      workerAppendDiag({ phase: 'end', sessionId, runId, ts: Date.now(), kind: 'cancelled', ...workerEndTimeoutFields() })
      return workerStampEvent(sessionId, runId, { sessionId, runId, kind: 'cancelled', ts: Date.now() })
    }
    const raw = err instanceof Error ? err.message : String(err)
    const c = classifyAgentError(raw)
    workerAppendDiag({ phase: 'end', sessionId, runId, ts: Date.now(), kind: 'error', ...workerEndTimeoutFields(lastErrorMessage ?? raw) })
    return workerStampEvent(sessionId, runId, { sessionId, runId, kind: 'error', ts: Date.now(), message: c.message, fatiaoCode: c.code })
  } finally {
    unsubscribe()
    // Subagent draining is pack-owned: the pack's extension.js handles
    // `agent_settled` (cancel + drain children) inside this same process.
    parentAbort.abort()
    // Slice 3.1: session residency — do NOT dispose; process exit / pool eviction recycles it.
    bridge.rejectAll('session ended')
    // PORT B: fail-closed any in-flight pack host call so a pack awaiting a
    // host reply cannot leak a promise across runs.
    rejectAllWorkerHostCalls('session ended')
    rejectAllBashCredentialRequests('session ended')
    // Do NOT null the singleton — keep instance for next run's closure validity.
    // Clear sender so stray late tool_result before next setSender is dropped.
    bridge.clearSender()
    setWorkerAgentBackendDeps(null)
    activeParentAbort = null
    // Slice 2: drop active run ownership TOGETHER so the resident forwarder
    // (attached once, alive across runs) cannot stamp a later idle/queued
    // user_message_end with this run's stale (runId,turnId). The resident
    // session and the per-run turn states survive teardown; only the
    // "currently owned" identity clears. Current-run stamping uses the runGoal
    // params via workerStampEvent, never these globals, so it is unaffected.
    activeSessionId = null
    activeRunId = null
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
  if (process.platform === 'win32') {
    sandboxDebug('main:self-test:before')
    const result = verifyTokenHardening()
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

  if (process.env['FATIAO_DISABLE_COMPILE_CACHE'] !== '1') {
    try {
      const cacheDir =
        process.env['NODE_COMPILE_CACHE'] ||
        (process.env['FATIAO_DATA_ROOT'] ? join(process.env['FATIAO_DATA_ROOT'], 'cache', 'v8-compile-cache') : undefined)
      const enableCache = (nodeModule as unknown as { enableCompileCache?: (dir?: string) => unknown }).enableCompileCache
      if (typeof enableCache === 'function' && cacheDir) enableCache(cacheDir)
      const flushCache = (nodeModule as unknown as { flushCompileCache?: () => void }).flushCompileCache
      if (typeof flushCache === 'function') {
        const t = setTimeout(() => { try { flushCache() } catch { /* ignore */ } }, 3000)
        if (typeof t.unref === 'function') t.unref()
      }
    } catch {
      /* fail-open on read-only/sandboxed paths */
    }
  }

  // ── P2 preload: start the heavy pi import NOW, before ready ──
  // Tradeoff: we start the runtime import eagerly here and send 'ready' immediately
  // after (NOT awaiting the import). This lets the host send 'start' as soon as
  // it can, while the dynamic import runs concurrently with host-side spawn
  // overhead. The 'start' handler awaits the shared promise, so by the time
  // runGoal reaches it the module is usually already cached. Awaiting here
  // instead would delay 'ready' and remove the overlap, so eager + early-ready
  // is the faster choice for first-start latency. (FS jail roots stay per-start
  // because they depend on the 'start' message, so they are intentionally NOT
  // moved to boot.)
  // PORT B: install the worker→host frame sender + reply router for pack
  // pack-extension hostCall frames. The host answers with host_call_result.
  setWorkerHostCallSender(send as (msg: unknown) => void)

  sandboxDebug('main:ready:before')
  send({ type: 'ready' })
  sandboxDebug('main:ready:after')

  const rl = readline.createInterface({
    input: process.stdin,
    crlfDelay: Infinity,
  })

  // Overlap pi runtime preload on next tick after ready is flushed.
  setImmediate(() => {
    startRuntimeImport()
  })

  let busy = false

  /**
   * issue #202 rung 1: arm the idle pre-emptive compaction after a run settles.
   *
   * Armed on BOTH settle paths (done and throw): a failed run also leaves a
   * near-full context behind. Nothing is decided here — `armIdleCompaction` only
   * schedules a timer, and when it fires the shared module re-reads
   * `activeSession` / `busy` / a fresh usage count before compacting.
   *
   * `onDone` refreshes the composer gauge. It MUST be run-less (`runId: ''`): an
   * idle session has no live run, and a `context_usage` carrying the settled run's
   * id would be dropped by the renderer's live-run guard. The frame is emitted
   * through the same `{type:'event', event}` mechanism this handler already uses;
   * `workerStampEvent(sessionId, '', …)` deliberately stamps no turn marker (the
   * turn registry has no entry for the empty runId). `workerHost.ts` carries this
   * one frame past its settled-run guard (session-scoped exemption, issue #202), so
   * the gauge really does refresh while nothing is running.
   */
  const armIdleCompactionForSettledRun = (sessionId: string): void => {
    armIdleCompaction(sessionId, {
      getSession: () => activeSession,
      isRunning: () => busy,
      onDiag: (row) => workerAppendDiag({ ...row, sessionId, runId: '', ts: Date.now() }),
      onDone: () => {
        const settled = activeSession
        if (!settled) return
        emitContextUsage(
          (event) => send({ type: 'event', event: workerStampEvent(sessionId, '', event) }),
          sessionId,
          '',
          settled,
        )
      },
    })
  }

  rl.on('line', async (line: string) => {
    const msg = parseLine(line)
    if (!msg) return

    // tool_result — route to bridge
    if (!busy && msg.type !== 'start' && msg.type !== 'tool_result') {
      // ignore; maybe a stray tool_result from a prior session
    }

    if (msg.type === 'resolve_bash_credentials_result') {
      const pendingReq = pendingBashCredentialRequests.get(msg.requestId)
      if (pendingReq) {
        clearTimeout(pendingReq.timer)
        pendingBashCredentialRequests.delete(msg.requestId)
        if (msg.ok && msg.env && typeof msg.env === 'object') {
          const secrets = Array.isArray(msg.secrets)
            ? msg.secrets.filter((s): s is string => typeof s === 'string')
            : []
          pendingReq.resolve({ ok: true, env: msg.env, secrets })
        } else {
          pendingReq.resolve({ ok: false, error: msg.error || 'credential resolution denied' })
        }
      }
      return
    }

    if (msg.type === 'host_call_result') {
      // PORT B: reply to a worker-side pack extension hostCall.
      resolveWorkerHostCall(msg)
      return
    }

    if (msg.type === 'ask_user_raise_result') {
      // #117: reply to a native worker-side ask_question HITL raise.
      resolveWorkerAskUserRaise(msg)
      return
    }

    if (msg.type === 'tool_result') {
      // unconditional diag — must not be gated by dataRoot presence (previous if(dr) caused false-negative evidence)
      try {
        workerAppendDiag({
          phase: 'sandbox.tool_result_received',
          callId: msg.callId?.slice(0, 8),
          ok: msg.ok,
          hasValue: msg.value !== undefined,
          hasBridge: !!bridge,
        })
      } catch {}
      bridge?.resolveResult(msg.callId, {
        ok: msg.ok,
        value: msg.value,
        message: msg.message,
      })
      return
    }

    if (msg.type === 'start') {
      if (busy) {
        send({ type: 'fatal', message: 'worker busy' })
        return
      }
      // issue #202 rung 2 — a send is NEVER blocked by an in-flight compaction.
      // `abortIdleCompactionAndWait` owns the whole contract (see its doc comment in
      // `idleCompaction.ts`): a bare `abortCompaction()` is a no-op in pi's
      // pre-controller window, where `isCompacting` is still false but pi has
      // already detached its own agent subscription — a start landing there runs
      // against a disconnected session and persists nothing. `busy` stays false
      // across the await on purpose: the worker has not taken run ownership yet, so
      // an abort frame still lands.
      await abortIdleCompactionAndWait(msg.sessionId, activeSession)
      busy = true
      runGoal(msg)
        .then((terminal) => {
          busy = false
          if (terminal) send({ type: 'event', event: terminal })
          // issue #202 rung 1: the run settled — arm the idle pre-emptive pass.
          // A failed run also leaves a near-full context, so arm on BOTH paths;
          // the decision function (wave 1) decides whether a pass is worth it.
          // `onDone` refreshes the gauge with a RUN-LESS emit: the host stamps
          // the live runId onto every `event` frame, so the refresh is built
          // here and wrapped by `workerStampEvent` at send time.
          armIdleCompactionForSettledRun(msg.sessionId)
        })
        .catch((err) => {
          busy = false
          const raw = err instanceof Error ? err.message : String(err)
          log('FATAL:', raw)
          const c = classifyAgentError(raw)
          send({ type: 'fatal', message: c.message, fatiaoCode: c.code })
          // No process.exit — 15a keeps the process alive for the next start.
          armIdleCompactionForSettledRun(msg.sessionId)
        })
      return
    }

    if (msg.type === 'abort') {
      aborted = true
      // Child draining is pack-owned: the abort settles this pi session, which
      // fires the subagent pack's `agent_settled` hook in the same process.
      activeParentAbort?.abort()
      // Hold the queue across the abort so pi's post-run auto-continue can't send it.
      if (activeSession) void abortKeepingQueue(activeSession).catch(() => {})
      return
    }

    if (msg.type === 'cancel_subagents') {
      // main → worker broadcast: kill subagents running inside this worker
      // (contexts live on the worker side, so main's own loop sees nothing).
      // Slug-free: walk the modules THIS process already loaded, so whichever
      // pack owns run-scoped children tears them down. FIX 5: never re-import
      // by path — uninstall deletes the pack dir, and a disk scan then finds
      // nothing while the live module still holds the children.
      const runId = msg.runId
      void (async () => {
        try {
          for (const { mod } of listLoadedPackPiModules()) {
            try {
              const fn = (mod as { cancelAndDrainAll?: (reason: string) => Promise<void> } | null)
                ?.cancelAndDrainAll
              if (typeof fn === 'function') {
                // Use the host-provided reason so uninstall and disable are not
                // both logged as 'plugin_disabled'.
                await fn.call(mod, msg.reason ?? 'plugin_disabled')
              }
            } catch {
              /* one bad pack must not block the others */
            }
          }
          // Host-owned subagents (#117): cancel directly through the worker
          // registry — no pack backend service indirection.
          await workerSubagentRegistry.cancelAll(msg.reason ?? 'plugin_disabled')
        } catch (err) {
          log('[sandbox.worker] cancel_subagents failed:', err instanceof Error ? err.message : String(err))
        } finally {
          try {
            send({ type: 'subagents_cancelled', runId })
          } catch {
            /* stdout closed — best effort */
          }
        }
      })()
      return
    }

    if (msg.type === 'steer') {
      // Slice 1b: inject into the live streaming session (mirrors main-side inproc steer).
      if (!activeSession || !activeSession.isStreaming) {
        send({
          type: 'steer_result',
          requestId: msg.requestId,
          ok: false,
          reason: activeSession ? 'not-streaming' : 'no-active-run',
        })
        return
      }
      try {
        let steerText = msg.text
        if (msg.attachments?.length) {
          // Mirror agentIpc.ts:308 / inproc runPiGoal: attachments prefix the text.
          steerText = buildAttachmentContext(activeSessionCwd, msg.attachments) + '\n\n' + msg.text
        }
        await activeSession.steer(steerText)
        send({ type: 'steer_result', requestId: msg.requestId, ok: true })
      } catch (e) {
        send({
          type: 'steer_result',
          requestId: msg.requestId,
          ok: false,
          reason: String((e as { message?: string })?.message ?? e),
        })
      }
      return
    }

    if (msg.type === 'followUp') {
      const sessionId = residentSessionId
      if (!sessionId) {
        send({ type: 'followUp_ack', requestId: msg.requestId, ok: false, reason: 'no-session' })
        return
      }
      try {
        await withWorkerQueueLock(sessionId, async () => {
          const session = activeSession
          if (!session) {
            send({ type: 'followUp_ack', requestId: msg.requestId, ok: false, reason: 'no-session' })
            return
          }
          // Streaming and capacity checks must share lock with queue mutation.
          if (!session.isStreaming) {
            send({ type: 'followUp_ack', requestId: msg.requestId, ok: false, reason: 'idle' })
            return
          }
          if (session.pendingMessageCount >= QUEUE_MAX) {
            send({ type: 'followUp_ack', requestId: msg.requestId, ok: false, reason: 'full' })
            return
          }
          try {
            let ftext = msg.text
            if (msg.attachments?.length) {
              ftext = buildAttachmentContext(activeSessionCwd, msg.attachments) + '\n\n' + msg.text
            }
            await session.followUp(ftext)
            send({ type: 'followUp_ack', requestId: msg.requestId, ok: true, pending: session.pendingMessageCount })
          } catch (e) {
            send({
              type: 'followUp_ack',
              requestId: msg.requestId,
              ok: false,
              reason: 'full',
              message: String((e as { message?: string })?.message ?? e),
            })
          }
        })
      } catch (e) {
        send({
          type: 'followUp_ack',
          requestId: msg.requestId,
          ok: false,
          reason: 'full',
          message: String((e as { message?: string })?.message ?? e),
        })
      }
      return
    }

    if (msg.type === 'promote') {
      const sessionId = residentSessionId
      if (!sessionId) {
        send({ type: 'promote_ack', requestId: msg.requestId, ok: false, reason: 'no-session' })
        return
      }
      try {
        await withWorkerQueueLock(sessionId, async () => {
          if (!activeSession) {
            send({ type: 'promote_ack', requestId: msg.requestId, ok: false, reason: 'no-session' })
            return
          }
          const r = await promoteQueue(activeSession, msg.text)
          const reason = r.ok ? '' : r.reason
          console.log(`[sandbox.worker] promote ack ok=${r.ok} reason=${reason}`)
          if (r.ok) {
            send({ type: 'promote_ack', requestId: msg.requestId, ok: true })
          } else {
            send({ type: 'promote_ack', requestId: msg.requestId, ok: false, reason: r.reason, message: r.message })
          }
        })
      } catch (e) {
        send({
          type: 'promote_ack',
          requestId: msg.requestId,
          ok: false,
          reason: 'steer-failed',
          message: String((e as { message?: string })?.message ?? e),
        })
      }
      return
    }

    if (msg.type === 'clearQueue') {
      const sessionId = residentSessionId
      if (!sessionId) {
        send({ type: 'clearQueue_ack', requestId: msg.requestId, steering: [], followUp: [] })
        return
      }
      try {
        await withWorkerQueueLock(sessionId, async () => {
          const cleared = activeSession ? activeSession.clearQueue() : { steering: [], followUp: [] }
          send({
            type: 'clearQueue_ack',
            requestId: msg.requestId,
            steering: [...cleared.steering],
            followUp: [...cleared.followUp],
          })
        })
      } catch (e) {
        log('[sandbox.worker] clearQueue failed:', e instanceof Error ? e.message : String(e))
        send({ type: 'clearQueue_ack', requestId: msg.requestId, steering: [], followUp: [] })
      }
      return
    }

    if (msg.type === 'remove') {
      const sessionId = residentSessionId
      if (!sessionId) {
        send({ type: 'remove_ack', requestId: msg.requestId, ok: false, reason: 'no-session' })
        return
      }
      try {
        await withWorkerQueueLock(sessionId, async () => {
          if (!activeSession) {
            send({ type: 'remove_ack', requestId: msg.requestId, ok: false, reason: 'no-session' })
            return
          }
          const r = await removeAt(activeSession, { layer: msg.layer, index: msg.index, expectedText: msg.expectedText })
          if (r.ok) {
            send({ type: 'remove_ack', requestId: msg.requestId, ok: true })
          } else {
            send({ type: 'remove_ack', requestId: msg.requestId, ok: false, reason: r.reason })
          }
        })
      } catch (e) {
        // reason is a narrow union ('no-session' | 'not-found'); runtime errors
        // must not widen it — carry the detail in the host log instead.
        console.error('[sandbox.worker] remove failed:', e instanceof Error ? e.message : String(e))
        send({ type: 'remove_ack', requestId: msg.requestId, ok: false, reason: 'not-found' })
      }
      return
    }

    if (msg.type === 'edit') {
      const sessionId = residentSessionId
      if (!sessionId) {
        send({ type: 'edit_ack', requestId: msg.requestId, ok: false, reason: 'no-session' })
        return
      }
      try {
        await withWorkerQueueLock(sessionId, async () => {
          if (!activeSession) {
            send({ type: 'edit_ack', requestId: msg.requestId, ok: false, reason: 'no-session' })
            return
          }
          const r = await editInQueue(activeSession, { layer: msg.layer, index: msg.index, expectedText: msg.expectedText }, msg.newText)
          if (r.ok) {
            send({ type: 'edit_ack', requestId: msg.requestId, ok: true })
          } else {
            send({ type: 'edit_ack', requestId: msg.requestId, ok: false, reason: r.reason })
          }
        })
      } catch (e) {
        console.error('[sandbox.worker] edit failed:', e instanceof Error ? e.message : String(e))
        send({ type: 'edit_ack', requestId: msg.requestId, ok: false, reason: 'not-found' })
      }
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
// `require` is absent, so the loop is skipped and no readline/self-test side
// effects fire.
if (typeof require !== 'undefined' && typeof module !== 'undefined' && require.main === module) {
  main()
}
