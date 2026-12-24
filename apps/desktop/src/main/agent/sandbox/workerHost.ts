import { join } from 'path'
import { cpus, homedir, tmpdir } from 'os'
import { createHash } from 'crypto'
import { existsSync, mkdirSync, readFileSync } from 'fs'
import { randomUUID } from 'crypto'
import * as readline from 'readline'
import { app } from 'electron'
import { resolveLlmConfig } from '../llmConfig'
import {
  ensureCustomProvidersRegistered,
  getCredentialStore,
  getModelAuthGeneration,
  getModelAuthRuntime,
} from '../modelAuth'
import { buildWorkerOAuthBridge } from '../oauth/index'
import { workerCredentialFor } from '../credentials/workerCredential'
import { azureRequestEnv, azureRuntimeSettings } from '../modelCatalog/azureEndpoint'
import { getTool } from '../../tools/registry'
import { fromApiToolName, listBridgedToolNames, toApiToolName } from '../piToolNames'
import { isPluginInstanceTool } from '../bridgePolicy'
import { isApiKeyProviderId, resolveApiKeyProviderSecret } from '../apiKeyProviders/index'
import { clearRun } from '../toolCircuitBreaker'
import { parametersForRegistry } from '../toolTypebox'
import { runRegistry } from '../runRegistry'
import type { RunHandle } from '../runRegistry'
import type { QueueSnapshot } from '../queueOps'
import { appendDiag } from '../agentDiag'
import type { AgentEvent } from '../types'
import { classifyAgentError, buildSandboxExitDiag } from '../agentErrors'
import type { HostToWorker } from './protocol'
import { encode, parseLine } from './protocol'
import { mapSandboxError } from './sandboxErrors'
import { spawnSandboxedWorker, resolveWorkerScriptPath, type SandboxChild } from './spawnSandboxedWorker'
import { stdinSupportsDrain } from './sandboxStdin'
import { applyLowIntegrityLabel, cancelHostToolCall, cancelHostToolCallsForRun, ensureLowIlLabels, ensureLowLabel, handleHostToolCall } from './hostRunner'
import { resolveSessionCwd, resolveSessionAbsolutePath, resolveSessionSandboxRoots, sessionBotId } from '../../session/store'
import { resolveBotBashCredentials } from '../../bots/credentials/store'
import { DEFAULT_BOT_ID } from '../../bots/types'
import { botMemoryDir } from '../../bots/store'
import { resolveBotId } from '../../session/paths'
import { getMainSettings } from '../../settings/store'
import { listEnabledPluginMetas, pluginsRoot } from '../../pluginsStore'
import { ensureTranscriptDir } from '../piSessionStore'
import {
  getSessionArtifactBase,
  readSessionArtifactRoot,
  relocateSessionArtifacts,
} from '../../session/sessionLayout'
import { resolveRunSkillPaths } from '../skillPaths'
import { getPluginToolDef, getPluginToolSchema, readPluginToolSpecs } from '../../pluginRuntime'
import { callHostService } from '../../plugins/hostBridge'
import { raiseAskUser, runWithAskUserContext } from '../askUserUi'
import { HOST_CALL_ASK_TIMEOUT_MS } from './workerPackPi'
import { readSubagentConfig } from '../subagent/presets'

/**
 * PORT B: writes a generic frame back to the worker (no backpressure retry —
 * host_call replies are best-effort; a dropped reply makes the worker-side
 * promise resolve to an error, which the never-throw extension loader tolerates).
 * Returns false when stdin is gone so the caller can stop trying.
 */
function writeWorkerFrame(entry: PoolEntry, frame: unknown): boolean {
  try {
    const stdin = entry.child.stdin as unknown as {
      write?: (d: string) => boolean
      writable?: boolean
      destroyed?: boolean
    }
    if (!stdin || !stdin.write || stdin.destroyed || stdin.writable === false) return false
    stdin.write(encode(frame as never))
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

/**
 * The per-bot memory directory a sandboxed worker may write, or null for the
 * default bot (whose memory lives under <dataRoot>/agent/plugins/memory/data,
 * already covered by the agent/plugins root). Never returns the bot folder or
 * <dataRoot>/bots itself: the bot folder holds credentials.enc (#120) and must
 * stay outside worker write roots.
 */
export function resolveBotMemorySandboxDir(dataRoot: string, botId: string | undefined): string | null {
  const resolved = resolveBotId(botId, undefined, undefined)
  if (resolved === DEFAULT_BOT_ID) return null
  return botMemoryDir(dataRoot, resolved)
}

/**
 * Worker script resolution with a test seam: the pool selfcheck drives the REAL
 * pool with real child processes using a tiny stand-in worker instead of the
 * 15MB agentWorker bundle. Production never sets the env var, so this is
 * identical to resolveWorkerScriptPath('agentWorker.js').
 */
function resolveSandboxWorkerPath(): string {
  const override = process.env['FATIAO_SANDBOX_WORKER_SCRIPT']
  if (override && existsSync(override)) return override
  return resolveWorkerScriptPath('agentWorker.js')
}

/**
 * Test seam (same style as FATIAO_SANDBOX_WORKER_SCRIPT): the pool selfcheck
 * needs the window between `spawnFreshWorker()` and `runOnEntry()` to be LONGER
 * than the worker's boot so the 'ready' frame provably lands first — the exact
 * lost-wakeup race that hung every signed-in OAuth provider at
 * `chat.phase.preparing`. Only a positive finite number enables it; unset /
 * '0' / junk is disabled, so production never sleeps here.
 */
function testOAuthBridgeDelayMs(): number {
  const raw = process.env['FATIAO_TEST_OAUTH_BRIDGE_DELAY_MS']
  if (!raw) return 0
  const ms = Number(raw)
  return Number.isFinite(ms) && ms > 0 ? ms : 0
}

// ── Worker pool (15a): one live agentWorker per sessionId ────────────────────
// Sequential agent:run on the same sessionId reuses the OS process when the
// identity below matches; every start still creates a fresh AgentSession inside
// the worker (session reuse is 15b). Idle workers die after POOL_IDLE_MS.

export type RunSandboxedWorkerOpts = {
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
   * #183: this run's trigger turn is hidden. The worker reports the pi entry id
   * of the run's first user message and the HOST writes the durable ui-event
   * (the worker has no ui-events writer of its own).
   */
  hiddenUserTurn?: boolean
  /** #286 — owner bot this run belongs to (drives memory/skills/model resolution). */
  botId?: string
  /** External IM channel adapter's prompt appendix (omitted for desktop runs). */
  channelAppendix?: string
}

interface RunContext {
  sessionId: string
  runId: string
  dr: string
  /** Owner bot resolved host-side for this run (never supplied by the worker). */
  botId: string
  signal: AbortSignal
  onEvent: (e: AgentEvent) => void
  settled: boolean
  /** Start message written (immediately on reuse; on 'ready' for fresh spawns). */
  started: boolean
  /**
   * A frame scoped to THIS run has been received (any worker frame other than
   * the boot `ready` and the resident `userMessage`/`queueUpdate` forwarders).
   * Stays false when the worker dies before producing anything for the run —
   * the evidence `classifyAgentError` uses to report E_SANDBOX_UNAVAILABLE
   * instead of the generic model-error copy (issue #89).
   */
  gotFirstFrame: boolean
  sendStart: () => void
  finalize: (ok: boolean, message: string, fatiaoCode?: string) => void
  abortTimer: ReturnType<typeof setTimeout> | null
  /**
   * One-shot fallback armed by the stdout `close` handler when a run is still
   * in flight (issue #89 shape: on Windows the child can close stdout and never
   * deliver the process-exit event). Cleared in `origFinalize`.
   */
  stdoutCloseTimer: ReturnType<typeof setTimeout> | null
  resolve: (r: { ok: boolean; message: string; fatiaoCode?: string }) => void
}

interface PoolEntry {
  sessionId: string
  dr: string
  child: SandboxChild
  rl: readline.Interface
  spawnCleanup: () => void
  privateTmp: string
  identity: string
  inUse: boolean
  idleTimer: ReturnType<typeof setTimeout> | null
  run: RunContext | null
  lastStderr: string[]
  lastStderrBytes: number
  /** Resolves once the worker emits its boot 'ready' (consumed by warmup pool). */
  ready: Promise<void>
  /**
   * The worker's one-shot boot 'ready' frame has been received. 'ready' is
   * emitted exactly once per process, so a cold spawn whose frame lands while
   * the host is still awaiting async pre-run setup (buildWorkerOAuthBridge())
   * must start the run immediately instead of waiting for a second 'ready'
   * that will never come (the OAuth cold-spawn lost-wakeup deadlock).
   */
  readyReceived: boolean
  resolveReady: (() => void) | null
  /** Rejects ready if the worker dies/closes before emitting 'ready'. */
  rejectReady: ((err: Error) => void) | null
  /** Slice 3.1: pending op resolvers keyed by requestId (steer + queue ops). */
  pending: Map<string, (r: any) => void>
  /** Slice 3.1.x: queue salvaged from a killed worker (re-queued on next run). */
  salvagedQueue?: QueueSnapshot
  /**
   * A pool-affecting settings change asked for this worker to be retired while a
   * run was in flight: it is disposed the moment that run settles, never during.
   */
  flushPending?: boolean
}

const workerPool = new Map<string, PoolEntry>()

// Salvaged native queues, keyed by sessionId — survive a pooled worker's death
// (disposeEntry) so the next run on the same sessionId can re-queue them.
const salvagedQueues = new Map<string, QueueSnapshot>()

// Warmup pool (P0): pre-spawn idle workers so the first real Send reuses a
// pooled process instead of paying the cold spawn cost. Capped at 3 LRU by
// sessionId — dispose oldest warm (idle) entry past the cap.
const MAX_WARMUP_POOL = 3
const warmupPromises = new Map<string, Promise<PoolEntry>>()
const warmupQueue: string[] = []

// Race a promise against a timeout (timer unref'd so it never keeps the
// process alive). Rejects with `message` on timeout; propagates the source
// rejection otherwise.
function withTimeout<T>(p: Promise<T>, ms: number, message: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(message)), ms)
    if (typeof timer.unref === 'function') timer.unref()
    p.then(
      (v) => {
        clearTimeout(timer)
        resolve(v)
      },
      (e) => {
        clearTimeout(timer)
        reject(e)
      },
    )
  })
}

// Best-effort: pull the live worker's native queue back (clearQueue frame) before
// it is killed, so it can be re-queued into the next session. 300ms grace — a dead
// worker yields nothing and we give up (no worse than today's unconditional loss).
async function salvageQueue(entry: PoolEntry): Promise<void> {
  if (entry.child.exited()) return
  try {
    const r = await withTimeout(sendSandboxOp(entry, 'clearQueue', {}), 300, 'clearQueue salvage timeout')
    if (r && r.ok && Array.isArray(r.steering) && Array.isArray(r.followUp)) {
      const snap: QueueSnapshot = { steering: [...r.steering], followUp: [...r.followUp] }
      entry.salvagedQueue = snap
      salvagedQueues.set(entry.sessionId, snap)
    }
  } catch {
    /* best-effort: dead worker → nothing to recover */
  }
}

// Re-queue a salvaged native queue into the freshly started worker session
// (steering → steer, followUp → followUp). Best-effort; failures are dropped.
async function applySalvagedQueue(entry: PoolEntry): Promise<void> {
  const sal = entry.salvagedQueue
  if (!sal) return
  entry.salvagedQueue = undefined
  salvagedQueues.delete(entry.sessionId)
  if (entry.child.exited()) return
  for (const s of sal.steering) {
    try {
      await sendSandboxOp(entry, 'steer', { text: s })
    } catch {
      /* best-effort */
    }
  }
  for (const f of sal.followUp) {
    try {
      await sendSandboxOp(entry, 'followUp', { text: f })
    } catch {
      /* best-effort */
    }
  }
}

// LRU bookkeeping shared by warm + cold spawns: cap the worker pool at
// MAX_WARMUP_POOL by disposing the oldest idle (not-in-use) entry when over.
function trackWarmupWorker(sessionId: string): void {
  const qi = warmupQueue.indexOf(sessionId)
  if (qi !== -1) warmupQueue.splice(qi, 1)
  warmupQueue.unshift(sessionId)
  while (warmupQueue.length > MAX_WARMUP_POOL) {
    const old = warmupQueue.pop()
    if (!old || old === sessionId) continue
    const oe = workerPool.get(old)
    if (!oe) continue
    if (oe.inUse) {
      // Don't evict an active run; push it back to the front and stop
      // reducing this cycle (avoids queue/pool divergence).
      warmupQueue.unshift(old)
      break
    }
    disposeEntry(old, true, 'lru-evict', oe)
  }
}

// 8 minutes. Env override exists so the pool selfcheck can exercise idle
// retirement without waiting eight minutes; production leaves it unset.
const POOL_IDLE_MS = (() => {
  const raw = Number(process.env['FATIAO_SANDBOX_POOL_IDLE_MS'])
  return Number.isFinite(raw) && raw > 0 ? raw : 8 * 60 * 1000
})()

/**
 * H28a / issue #89: stdout-close grace period (ms). On Windows a sandboxed child
 * can close its stdout stream WITHOUT the process-exit event ever arriving. The
 * `close` handler already records the evidence, but a run in flight would
 * otherwise NEVER settle — the `agent:run` promise stays pending, so the
 * renderer's kickoff/localBusy state sticks on `running` with a dead Stop
 * button. After this grace (long enough for a real exit to land and settle the
 * run first) a still-unsettled run is settled with the SAME classification the
 * exit path uses. Exported so `workerExit.selfcheck.mjs` can pin it.
 */
export const STDOUT_CLOSE_SETTLE_MS = 3000

// ── Warmup ready budget ──────────────────────────────────────────────────────
// Worker boot ('ready') time tracks machine speed: measured 18.3s on a
// 1-vCPU / 2 GB Windows Server box vs. a few hundred ms on a dev machine. A
// hardcoded 15s therefore reported healthy workers as "timed out" (the boot
// arrived at 18.3s, the worker was reused, the run succeeded). Derive a soft
// budget from the last measured boot (×3 headroom, floor 15s) and keep a hard
// ceiling (floor 120s) that only a genuinely dead worker can hit. A late boot
// is NOT a failure — it is logged and fed back into the next derivation.
export const E_AGENT_WORKER_NOT_READY = 'E_AGENT_WORKER_NOT_READY'
const WARMUP_READY_ENV = 'FATIAO_WARMUP_READY_MS'
// Debug-only companion to the hook above: lets a harness pin the hard ceiling
// independently so late-but-alive and never-ready can both be exercised fast.
const WARMUP_HARD_ENV = 'FATIAO_WARMUP_HARD_MS'
/** Last measured worker boot time (ms), fed back into the next budget. */
let lastWarmupBootMs: number | null = null

/**
 * Pure budget derivation (unit-selfchecked).
 *  - envMs = finite positive integer N → softMs = hardMs = N (test/debug hook;
 *    it deliberately tightens the hard ceiling too).
 *  - otherwise → softMs = max(15000, ceil(prevBootMs * 3)),
 *    hardMs = max(120000, softMs).
 */
export function computeWarmupBudget(
  prevBootMs: number | null | undefined,
  envMs?: string | number | null,
): { softMs: number; hardMs: number } {
  const env = Number(envMs)
  if (envMs !== undefined && envMs !== null && envMs !== '' && Number.isFinite(env) && Number.isInteger(env) && env > 0) {
    return { softMs: env, hardMs: env }
  }
  const prev = Number(prevBootMs)
  const base = Number.isFinite(prev) && prev > 0 ? prev : 0
  const softMs = Math.max(15000, Math.ceil(base * 3))
  const hardMs = Math.max(120000, softMs)
  return { softMs, hardMs }
}

function parsePositiveIntEnv(raw: string | undefined): number | null {
  if (raw === undefined) return null
  const n = Number(raw)
  return Number.isFinite(n) && Number.isInteger(n) && n > 0 ? n : null
}

function warmupNotReadyError(elapsedMs: number, hardMs: number): Error {
  const err = new Error(
    `agentWorker not ready after ${elapsedMs}ms (hard ceiling ${hardMs}ms)`,
  ) as Error & { fatiaoCode?: string }
  err.fatiaoCode = E_AGENT_WORKER_NOT_READY
  return err
}

/**
 * Wait for the worker's boot 'ready' with a soft budget (diagnostic only) and a
 * hard ceiling (real failure). A boot after the soft budget is NOT an error:
 * log it via `onLate`, keep waiting, and return the measured ms so the next
 * budget adapts. Only the hard ceiling rejects (E_AGENT_WORKER_NOT_READY); a
 * worker that dies before boot rejects with its own error, untouched.
 */
function waitForWarmupReady(
  ready: Promise<void>,
  softMs: number,
  hardMs: number,
  onLate: (ms: number) => void,
): Promise<{ ms: number; late: boolean }> {
  const t0 = Date.now()
  return new Promise((resolve, reject) => {
    let softFired = false
    let softTimer: ReturnType<typeof setTimeout>
    let hardTimer: ReturnType<typeof setTimeout>
    const cleanup = (): void => {
      clearTimeout(softTimer)
      clearTimeout(hardTimer)
    }
    softTimer = setTimeout(() => {
      softFired = true
      // No late window when the hard ceiling equals the soft budget (env-pinned
      // debug case): the hard timer rejects on this same tick, so a `late` line
      // would be a lie about a worker that never booted.
      if (hardMs > softMs) onLate(Date.now() - t0)
    }, softMs)
    hardTimer = setTimeout(() => {
      cleanup()
      reject(warmupNotReadyError(Date.now() - t0, hardMs))
    }, hardMs)
    if (typeof softTimer.unref === 'function') softTimer.unref()
    if (typeof hardTimer.unref === 'function') hardTimer.unref()
    ready.then(
      () => {
        cleanup()
        resolve({ ms: Date.now() - t0, late: softFired })
      },
      (e) => {
        cleanup()
        reject(e)
      },
    )
  })
}

// Pool identity: any per-run input that shapes the system prompt must be in
// here, otherwise a pooled worker with a stale prompt would be reused. The
// warmup path has no skillPaths → the global enabled set (host-level default).
export async function computeWorkerIdentity(
  dr: string,
  opts: {
    kbs?: Array<{ id: string; name: string }>
    skillPaths?: string[]
    botId?: string
    channelAppendix?: string
  },
): Promise<string> {
  let enabledSkillPaths: string[] = []
  if (opts.skillPaths !== undefined) {
    // Already validated/resolved by the caller (explicit [] = no skills).
    enabledSkillPaths = opts.skillPaths
  } else {
    try {
      const { resolveEnabledSkillPaths } = await import('../../skillsStore')
      enabledSkillPaths = resolveEnabledSkillPaths(dr, opts.botId ?? DEFAULT_BOT_ID)
    } catch {
      // skills store unavailable — treat as no enabled skills
    }
  }
  // Host memory is always-on (the legacy memory pack is retired); keep the
  // field in the pool identity so older identities cannot collide.
  const agentMemory = true
  // #316: a pooled worker's AgentSession closes over the `_modelRuntime` it was
  // created with. Signing in/out of an OAuth provider rotates the host runtime
  // and the gateway bearer token (oauth/ipc.ts invalidates BEFORE broadcasting),
  // so an identity match must ALSO require the same auth generation — otherwise
  // the next run reuses a worker that answers `No API key for <provider>/<model>`.
  // Deliberately a SYNCHRONOUS read: adding an await inside the identity hash
  // would widen the pre-spawn window and race the warmup pool (locked by
  // agent/sandbox/workerPoolBehaviour.selfcheck.mjs §4).
  const authGeneration = getModelAuthGeneration()
  return JSON.stringify({
    kbs: opts.kbs ?? [],
    enabledSkillPaths: enabledSkillPaths.join('\n'),
    agentMemory,
    botId: opts.botId ?? DEFAULT_BOT_ID,
    ...(opts.channelAppendix ? { channelAppendix: opts.channelAppendix } : {}),
    authGeneration,
    agentTools: collectAgentSeatTools(dr).map((tool) => {
      const backendPath = join(pluginsRoot(dr), tool.slug, 'backend.js')
      let backendHash = ''
      try { backendHash = createHash('sha256').update(readFileSync(backendPath)).digest('hex') } catch {}
      return { ...tool, backendHash }
    }),
  })
}

function disposeEntry(sessionId: string, salvage = true, reason = 'unknown', ownEntry?: PoolEntry): void {
  const e = workerPool.get(sessionId)
  if (!e) {
    if (!salvage) salvagedQueues.delete(sessionId)
    return
  }
  // The pool is keyed by sessionId, but the SAME session can REPLACE its entry
  // (identity change: skill set / @KB mounts). A replaced worker dies
  // asynchronously, and its late onExit/onError handler used to look up "its"
  // sessionId and destroy the worker that REPLACED it — killing the run that had
  // just started (the reported 处理失败(cancelled) right after onboarding turned
  // 复用全局技能 off, which is exactly an identity change). Callers that speak
  // for one specific entry pass it here: a newer worker is never theirs to retire.
  if (ownEntry && e !== ownEntry) {
    appendDiag(e.dr, {
      phase: 'sandbox.dispose.skipped',
      sessionId,
      reason,
      ownedPid: ownEntry.child.pid,
      currentPid: e.child.pid,
    })
    return
  }
  // A dispose while a run is in flight kills that run: record it (with the
  // reason) so the next occurrence is diagnosable instead of a mystery
  // "处理失败" on a channel.
  if (e.inUse || e.run) {
    let site = ''
    try {
      site = String(new Error().stack || '').split('\n')[2] || ''
    } catch {
      /* no stack */
    }
    appendDiag(e.dr, {
      phase: 'sandbox.dispose',
      sessionId,
      pid: e.child.pid,
      reason,
      inUse: e.inUse,
      hadRun: Boolean(e.run),
      site: site.trim().slice(-120),
    })
  }
  workerPool.delete(sessionId)
  // Persist any salvaged queue across the pool teardown so the next run on this
  // sessionId can re-queue it. Session deletion (salvage=false) discards it.
  if (salvage && e.salvagedQueue) {
    salvagedQueues.set(sessionId, e.salvagedQueue)
  } else {
    salvagedQueues.delete(sessionId)
  }
  // Flush any in-flight op waiters (steer / queue ops) so a dead worker can't hang
  // the caller (replaces the old 30s steer timeout).
  e.pending.forEach((r) => r({ ok: false, reason: 'no-active-run' }))
  e.pending.clear()
  const qi = warmupQueue.indexOf(sessionId)
  if (qi !== -1) warmupQueue.splice(qi, 1)
  // Drop any in-flight warmup for this session so a later warmup re-spawns
  // instead of awaiting a promise whose worker is now gone.
  warmupPromises.delete(sessionId)
  const c = e.run
  e.run = null
  if (c && !c.settled) {
    // Forced teardown (settings change, session delete, concurrent reuse) —
    // settle the pending run as cancelled instead of hanging its Promise.
    c.onEvent({ sessionId: c.sessionId, runId: c.runId, kind: 'cancelled', ts: Date.now() })
    c.finalize(false, 'cancelled')
  }
  // finalize may have installed the idle timer — clear it after.
  if (e.idleTimer) {
    clearTimeout(e.idleTimer)
    e.idleTimer = null
  }
  try {
    e.rl.close()
  } catch {
    /* ignore */
  }
  e.spawnCleanup()
  if (!e.child.exited()) e.child.kill()
}


function makeEntry(
  sessionId: string,
  dr: string,
  identity: string,
  child: SandboxChild,
  spawnCleanup: () => void,
  privateTmp: string,
): PoolEntry {
  let resolveReady: (() => void) | null = null
  let rejectReady: ((err: Error) => void) | null = null
  const ready = new Promise<void>((resolve, reject) => {
    resolveReady = resolve
    rejectReady = reject
  })
  // A worker that dies before boot rejects this promise. Real awaiters (the
  // warmup pool, spawnFreshWorker) still see that rejection, but if none of them
  // is attached at the instant the worker closes, Node/Electron report an
  // unhandled rejection — a process-level error (seen in the wild as
  // "agentWorker stdout closed before ready"). This no-op consumer marks the
  // promise handled without swallowing anything from the real awaiters.
  void ready.catch(() => {})
  const entry: PoolEntry = {
    sessionId,
    dr,
    child,
    rl: readline.createInterface({ input: child.stdout, crlfDelay: Infinity }),
    spawnCleanup,
    privateTmp,
    identity,
    inUse: false,
    idleTimer: null,
    run: null,
    lastStderr: [],
    lastStderrBytes: 0,
    ready,
    readyReceived: false,
    resolveReady,
    rejectReady,
    pending: new Map(),
  }
  // Reject `ready` at most once — if the worker dies/closes before booting it
  // would otherwise hang forever (warmupPool awaits it without a timeout).
  const rejectReadyOnce = (err: Error): void => {
    if (!entry.resolveReady) return
    entry.resolveReady = null
    entry.rejectReady?.(err)
    entry.rejectReady = null
  }

  entry.rl.on('error', (err) => {
    rejectReadyOnce(err instanceof Error ? err : new Error(String(err)))
  })
  entry.rl.on('close', () => {
    // Stream-death evidence: on Windows ARM64 the restricted child can close
    // stdout without the process-exit event arriving, so the exit diag alone
    // used to leave a live run with no record at all (issue #89). Record the
    // close on the same agent-diag chain while a run is still in flight.
    if (entry.run && !entry.run.settled) {
      appendDiag(dr, buildSandboxExitDiag(
        { pid: child.pid, code: null, signal: null, source: 'stdout-close', stderrTail: entry.lastStderr.slice() },
        { settled: false, aborted: entry.run.signal.aborted, gotFirstFrame: entry.run.gotFirstFrame },
      ))
      // ...and now ALSO settle it. Evidence alone was not enough: when the exit
      // event never comes (the #89 shape), the run stayed in flight, the
      // `agent:run` promise hung, and the renderer kept `running` + Stop up
      // indefinitely (H28a). One-shot fallback, cleared by `origFinalize`, so a
      // real exit that arrives first settles exactly as before.
      const closingRun = entry.run
      if (!closingRun.stdoutCloseTimer) {
        closingRun.stdoutCloseTimer = setTimeout(() => {
          closingRun.stdoutCloseTimer = null
          if (closingRun.settled) return
          const stderrTail = entry.lastStderr.slice()
          const tail = stderrTail.length ? '\n' + stderrTail.slice(-3).join('\n') : ''
          const raw = `agentWorker stdout closed without exit${tail}`
          if (closingRun.signal.aborted) {
            // Abort already in flight → cancelled (mirrors the exit path).
            appendDiag(closingRun.dr, {
              phase: 'sandbox.stdout-close-fallback',
              outcome: 'cancelled',
              code: null,
              pid: entry.child.pid,
            })
            closingRun.onEvent({
              sessionId: closingRun.sessionId,
              runId: closingRun.runId,
              kind: 'cancelled',
              ts: Date.now(),
            })
            closingRun.finalize(false, 'cancelled')
          } else {
            // Same evidence-based classification as `child.onExit`: a worker
            // that produced no frame for this run is a SANDBOX failure, never a
            // model error (issue #89).
            const earlyDeath = !closingRun.gotFirstFrame
            const cc = classifyAgentError(
              raw,
              earlyDeath
                ? {
                    sandboxDiedBeforeFirstFrame: true,
                    sandboxExit: { pid: entry.child.pid, code: null, signal: null, stderrTail },
                  }
                : undefined,
            )
            const zh = earlyDeath ? cc.message : mapSandboxError(raw)
            appendDiag(closingRun.dr, {
              phase: 'sandbox.stdout-close-fallback',
              outcome: 'error',
              earlyDeath,
              code: cc.code,
              pid: entry.child.pid,
            })
            closingRun.onEvent({
              sessionId: closingRun.sessionId,
              runId: closingRun.runId,
              kind: 'error',
              ts: Date.now(),
              message: zh,
              ...(earlyDeath ? { fatiaoCode: cc.code } : {}),
            })
            closingRun.finalize(false, zh, earlyDeath ? cc.code : undefined)
          }
          disposeEntry(sessionId, true, 'stdout-close-fallback', entry)
        }, STDOUT_CLOSE_SETTLE_MS)
        closingRun.stdoutCloseTimer.unref()
      }
    }
    rejectReadyOnce(new Error('agentWorker stdout closed before ready'))
  })
  child.stdout.on('error', () => {
    /* pipe already closed */
  })

  // stderr passthrough + crash tail ring (swallow EPIPE when worker dies).
  if (child.stderr) {
    child.stderr.on('error', () => {
      /* pipe already closed */
    })
    child.stderr.on('data', (chunk: Buffer) => {
      const text = chunk.toString('utf8')
      process.stderr.write(`[agentWorker] ${text}`)
      for (const line of text.split('\n')) {
        entry.lastStderr.push(line)
        entry.lastStderrBytes += line.length
        while (entry.lastStderr.length > 20 || entry.lastStderrBytes > 4096) {
          const dropped = entry.lastStderr.shift()
          if (dropped !== undefined) entry.lastStderrBytes -= dropped.length
        }
      }
    })
  }

  // Persistent JSONL loop — dispatches every line to the CURRENT run (entry.run).
  child.onError((err) => {
    appendDiag(dr, {
      phase: 'sandbox.error',
      failRank: 6,
      message: err.message,
      settled: entry.run?.settled ?? false,
    })
    const c = entry.run
    if (c && !c.settled) {
      const zh = mapSandboxError(`agentWorker spawn error: ${err.message}`)
      c.onEvent({ sessionId: c.sessionId, runId: c.runId, kind: 'error', ts: Date.now(), message: zh })
      c.finalize(false, zh)
    }
    rejectReadyOnce(err)
    disposeEntry(sessionId, true, 'child-error', entry)
  })

  child.onExit((code, sig) => {
    const c = entry.run
    const stderrTail = entry.lastStderr.slice()
    appendDiag(dr, buildSandboxExitDiag(
      { pid: entry.child.pid, code, signal: sig ?? null, source: 'exit', stderrTail },
      {
        settled: c?.settled ?? false,
        aborted: c?.signal.aborted ?? false,
        gotFirstFrame: c?.gotFirstFrame ?? false,
      },
    ))
    if (c && !c.settled) {
      if (c.signal.aborted) {
        c.onEvent({ sessionId: c.sessionId, runId: c.runId, kind: 'cancelled', ts: Date.now() })
        c.finalize(false, 'cancelled')
      } else {
        const tail = stderrTail.length ? '\n' + stderrTail.slice(-3).join('\n') : ''
        const raw =
          code !== 0
            ? `agentWorker exited with code ${code}${sig ? ` (${sig})` : ''}${tail}`
            : `agentWorker exited without done event${tail}`
        // Evidence-based classification (issue #89): a worker that dies before
        // its first frame for this run is a sandbox failure, never a model
        // error — decided by exit evidence, not by the message text.
        const earlyDeath = !c.gotFirstFrame
        const cc = classifyAgentError(
          raw,
          earlyDeath
            ? {
                sandboxDiedBeforeFirstFrame: true,
                sandboxExit: { pid: entry.child.pid, code, signal: sig ?? null, stderrTail },
              }
            : undefined,
        )
        const zh = earlyDeath ? cc.message : mapSandboxError(raw)
        c.onEvent({
          sessionId: c.sessionId,
          runId: c.runId,
          kind: 'error',
          ts: Date.now(),
          message: zh,
          ...(earlyDeath ? { fatiaoCode: cc.code } : {}),
        })
        c.finalize(false, zh, earlyDeath ? cc.code : undefined)
      }
    }
    rejectReadyOnce(new Error(`agentWorker exited before ready (code ${code ?? 'unknown'}${sig ? `, signal ${sig}` : ''})`))
    disposeEntry(sessionId, true, 'child-exit', entry)
  })

  entry.rl.on('line', (line: string) => {
    const c = entry.run
    const msg = parseLine(line)
    if (!msg) return

    // First run-scoped frame: anything but the boot `ready` and the resident
    // queue forwarders (which fire from pre-existing session state, not from
    // this run's progress). See RunContext.gotFirstFrame.
    if (c && !c.settled && msg.type !== 'ready' && msg.type !== 'userMessage' && msg.type !== 'queueUpdate') {
      c.gotFirstFrame = true
    }

    if (msg.type === 'ready') {
      // Record the frame BEFORE unblocking anything: a run that is wired up
      // right after this point (cold spawn still awaiting the OAuth bridge)
      // reads this flag and writes its start frame instead of deadlocking on a
      // 'ready' that has already been and gone.
      entry.readyReceived = true
      // warmup waiters unblock the moment the worker is booted (no run yet).
      if (entry.resolveReady) {
        entry.resolveReady()
        entry.resolveReady = null
      }
      // 'ready' fires once at process boot — start the run waiting on it.
      if (!c || c.started || c.settled) return
      c.sendStart()
      return
    }

    if (msg.type === 'steer_result') {
      // Slice 3.1: resolve the matching pending op waiter; stale requestId → ignore.
      const resolver = entry.pending.get(msg.requestId)
      if (resolver) {
        entry.pending.delete(msg.requestId)
        resolver({ ok: msg.ok, reason: msg.reason })
      }
      return
    }

    // Slice 3.1: responses to sandbox queue ops (followUp/promote/clearQueue/remove/edit).
    if (msg.type === 'followUp_ack' || msg.type === 'promote_ack' || msg.type === 'clearQueue_ack' || msg.type === 'remove_ack' || msg.type === 'edit_ack') {
      const resolver = entry.pending.get(msg.requestId)
      if (resolver) {
        entry.pending.delete(msg.requestId)
        resolver(msg)
      }
      return
    }

    // Slice 3.1: resident forwarder frames — must reach the renderer even between
    // runs (idle followUp/clearQueue), so they bypass the run guard below.
    // runId: use the live run's id when one exists, else a queue-stable marker —
    // the renderer gate accepts these kinds without a runId, but a non-empty,
    // non-run id keeps downstream run-keyed dedupe paths from colliding.
    if (msg.type === 'queueUpdate' || msg.type === 'userMessage') {
      const runId = entry.run?.runId ?? `queue:${entry.sessionId}`
      const event: AgentEvent =
        msg.type === 'queueUpdate'
          ? { sessionId: entry.sessionId, runId, kind: 'queue_update', ts: Date.now(), steering: [...msg.steering], followUp: [...msg.followUp] }
          : {
              sessionId: entry.sessionId,
              runId,
              kind: 'user_message',
              ts: Date.now(),
              text: msg.text,
              // Slice 2: preserve the worker's turn marker (parity with the
              // in-process resident forwarder). The queue marker above stays
              // only as the idle-routing runId fallback.
              ...(msg.turnId !== undefined ? { turnId: msg.turnId, turnSeq: msg.turnSeq } : {}),
            }
      if (!sandboxEventSink) {
        appendDiag(entry.dr, { phase: 'sandbox.sinkMissing', kind: msg.type, sessionId: entry.sessionId })
      } else {
        appendDiag(entry.dr, { phase: 'sandbox.sinkEvent', kind: msg.type, sessionId: entry.sessionId })
        sandboxEventSink(event)
      }
      return
    }

    // issue #202 rung 1: the worker's idle pre-emptive compaction pass emits its
    // gauge refresh AFTER the run settled (that is what "idle" means), so the frame
    // necessarily arrives with no live run and `runId: ''`. It must bypass the run
    // guard below for exactly the same reason `queueUpdate` / `userMessage` and
    // `hiddenTurn` do, and it must keep `runId: ''` — rewriting it to `c.runId` is
    // both impossible here (no run) and wrong there (the renderer's live-run guard
    // would treat it as a superseded-run snapshot and drop it).
    // SESSION-scoped: compaction belongs to the session, so route it through the
    // same renderer sink the resident forwarder frames use.
    if (msg.type === 'event' && msg.event?.kind === 'context_usage' && msg.event.runId === '') {
      const event: AgentEvent = { ...msg.event, sessionId: entry.sessionId, runId: '' }
      if (!sandboxEventSink) {
        appendDiag(entry.dr, { phase: 'sandbox.sinkMissing', kind: 'context_usage', sessionId: entry.sessionId })
      } else {
        appendDiag(entry.dr, { phase: 'sandbox.sinkEvent', kind: 'context_usage', sessionId: entry.sessionId })
        sandboxEventSink(event)
      }
      return
    }

    if (msg.type === 'resolve_bash_credentials') {
      // Channel B: resolve vault credentials host-side. The worker never sends a
      // bot id; it is derived from this host run/session. The env/secrets travel
      // only in the in-memory pipe reply and are NEVER logged to appendDiag.
      void (async () => {
        const requestId = msg.requestId
        try {
          if (!c || c.settled) {
            writeWorkerFrame(entry, {
              type: 'resolve_bash_credentials_result',
              requestId,
              ok: false,
              error: 'no active run for credential resolution',
            })
            return
          }
          const credentialIds = Array.isArray(msg.credentialIds)
            ? msg.credentialIds.filter((id): id is string => typeof id === 'string')
            : []
          const botId = c.botId || resolveBotId(undefined, sessionBotId(c.sessionId), c.sessionId)
          const resolved = resolveBotBashCredentials(c.dr, botId, credentialIds)
          if (resolved.ok) {
            writeWorkerFrame(entry, {
              type: 'resolve_bash_credentials_result',
              requestId,
              ok: true,
              env: resolved.env,
              secrets: resolved.secrets,
            })
          } else {
            writeWorkerFrame(entry, {
              type: 'resolve_bash_credentials_result',
              requestId,
              ok: false,
              error: resolved.error,
            })
          }
        } catch (err) {
          writeWorkerFrame(entry, {
            type: 'resolve_bash_credentials_result',
            requestId,
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          })
        }
      })()
      return
    }

    // #183: durable hidden trigger turn. The worker only reports the pi entry id;
    // the ui-events writer (jail + seq) is HOST-owned, so no second copy of that
    // file format exists. Above the run guard: the frame can land after a terminal
    // frame and must still be honoured.
    if (msg.type === 'hiddenTurn') {
      const sessionId = entry.sessionId
      void import('../../session/uiEvents')
        .then(({ appendUiEvent }) =>
          appendUiEvent(sessionId, 'msg', msg.entryId, { __entryId: msg.entryId, hidden: true }),
        )
        .catch((err) =>
          appendDiag(entry.dr, { phase: 'sandbox.hiddenTurn', sessionId, error: String(err) }),
        )
      return
    }

    if (!c || c.settled) return

    // API-safe bridged set — worker-emitted events for these are stripped
    // (host synthesizes tool_start/end); builtins pass through.
    const allowed = new Set(listBridgedToolNames())

    if (msg.type === 'event') {
      const e = { ...msg.event, sessionId: c.sessionId, runId: c.runId } as AgentEvent
      // Bridged tool_start/tool_end are synthesized by the host — strip
      // worker-emitted ones. Builtin read/bash/edit/write pass through.
      if (e.kind === 'tool_start' || e.kind === 'tool_end') {
        const n = (e as { call?: { name?: string } }).call?.name
        if (n && !allowed.has(n)) c.onEvent(e)
        return
      }
      c.onEvent(e)
      if (e.kind === 'done') {
        c.finalize(true, 'done')
        return
      }
      if (e.kind === 'error' || e.kind === 'cancelled') {
        c.finalize(false, e.message || e.kind, e.fatiaoCode)
        return
      }
      return
    }

    if (msg.type === 'host_call') {
      // PORT B: a worker-side pack pi extension is calling a host service.
      // Dispatch through the SAME allowlisted host-service table the in-process
      // bridge uses, binding the pack's slug as the caller so slug-scoped
      // services (setPluginConfig/getPluginConfig) cannot be spoofed. A denied
      // / unknown name or a throwing service becomes { ok:false, error } — it
      // must never crash the run (fail-closed, never throw).
      //
      // FIX 3: host services that resolve a session from the ask-user run
      // context need the frame bound to this pool entry's session (a worker
      // frame carries no session identity of its own).
      void (async () => {
        try {
          const value = await runWithAskUserContext(c.sessionId, () =>
            callHostService(msg.name, msg.args, msg.slug),
          )
          writeWorkerFrame(entry, {
            type: 'host_call_result',
            requestId: msg.requestId,
            slug: msg.slug,
            ok: true,
            value,
          })
        } catch (err) {
          const error = err instanceof Error ? err.message : String(err)
          appendDiag(c.dr, { phase: 'sandbox.host_call_failed', slug: msg.slug, name: msg.name, error })
          writeWorkerFrame(entry, {
            type: 'host_call_result',
            requestId: msg.requestId,
            slug: msg.slug,
            ok: false,
            error,
          })
        }
      })()
      return
    }

    if (msg.type === 'ask_user_raise') {
      // #117: native ask_question in the worker asks the human through the
      // host's shared askUserUi registry; reply with the internal HITL frame.
      void (async () => {
        try {
          const { answer } = await raiseAskUser(msg.payload, c.sessionId)
          writeWorkerFrame(entry, {
            type: 'ask_user_raise_result',
            requestId: msg.requestId,
            ok: true,
            answer,
          })
        } catch (err) {
          const error = err instanceof Error ? err.message : String(err)
          appendDiag(c.dr, { phase: 'sandbox.ask_user_raise_failed', sessionId: c.sessionId, error })
          writeWorkerFrame(entry, {
            type: 'ask_user_raise_result',
            requestId: msg.requestId,
            ok: false,
            error,
          })
        }
      })()
      return
    }

    if (msg.type === 'tool_cancel') {
      const enabled = process.env['FATIAO_TOOL_CANCEL'] !== '0'
      if (enabled) {
        cancelHostToolCall(msg.callId)
      } else {
        appendDiag(c.dr, { phase: 'sandbox.tool_cancel_ignored', callId: msg.callId.slice(0, 8), reason: msg.reason })
      }
      return
    }

    if (msg.type === 'tool_call') {
      // JSONL 'line' callbacks lose ALS — handleHostToolCall re-enters
      // withAgentSessionId/withAgentRunId itself; call it directly.
      // Slice 2: stamp the worker's turn marker onto EVERY event the host
      // synthesizes for this bridged call (tool_start/tool_end, deny/circuit/
      // reject tool_end) so host rows stay distinct across same-runId
      // multi-turn follow-ups. The marker is worker-generated (turn_start
      // state); sessionId/runId are overridden by the host's own run context.
      // Old frames without a marker fall through unchanged (markerless rows).
      const onEvent: (e: AgentEvent) => void =
        msg.turnId !== undefined
          ? (e) => c.onEvent({ ...e, turnId: msg.turnId, turnSeq: msg.turnSeq })
          : c.onEvent
      handleHostToolCall({
        callId: msg.callId,
        name: msg.name,
        args: msg.args,
        sessionId: c.sessionId,
        runId: c.runId,
        dataRoot: c.dr,
        allowAskUser: true, // ask_user stub bridges to host HITL
        settled: () => c.settled,
        onEvent,
        reply: (replyMsg) => {
          if (c.settled) {
            try {
              const dr2 = c.dr || process.env['FATIAO_DATA_ROOT'] || ''
              if (dr2) appendDiag(dr2, { phase: 'sandbox.tool_result_dropped_settled', callId: (replyMsg as { callId?: string }).callId?.slice(0, 8), ok: (replyMsg as { ok?: boolean }).ok })
              else process.stderr.write(`[diag sandbox.tool_result_dropped_settled] callId=${(replyMsg as { callId?: string }).callId?.slice(0, 8)} ok=${(replyMsg as { ok?: boolean }).ok}\n`)
            } catch {}
            return
          }
          const encoded = encode(replyMsg)
          const callIdShort = (replyMsg as { callId?: string }).callId?.slice(0, 8)
          const okVal = (replyMsg as { ok?: boolean }).ok
          const toolName = (replyMsg as { value?: unknown }).value && typeof (replyMsg as { value: { tool?: string } }).value === 'object' ? undefined : undefined
          // ponytail: 3 retries max + drain backpressure + error diag; upgrade to queue if loss persists
          const diagWrite = (phase: string, extra: Record<string, unknown>): void => {
            try {
              const dr2 = c.dr || process.env['FATIAO_DATA_ROOT'] || ''
              if (dr2) appendDiag(dr2, { phase, callId: callIdShort, ok: okVal, ...extra })
              else process.stderr.write(`[diag ${phase}] callId=${callIdShort} ${JSON.stringify(extra)}\n`)
            } catch {}
          }
          let written = false
          let writeOk: boolean | undefined
          let writeBytes = encoded.length
          const tryWrite = (attempt: number): void => {
            if (c.settled) {
              diagWrite('sandbox.tool_result_dropped_settled', { attempt })
              return
            }
            const stdin = entry.child.stdin
            if (!stdin || stdin.destroyed === true || stdin.writable === false) {
              diagWrite('sandbox.tool_result_write_failed', { error: 'stdin not writable', attempt })
              try {
                if ((replyMsg as { ok?: boolean }).ok && (replyMsg as { value?: unknown }).value && typeof (replyMsg as { value: { id?: string } }).value === 'object') {
                  const v = (replyMsg as { value: { id?: string; artifactId?: string } }).value
                  const artifactId = v.id ?? v.artifactId
                  if (artifactId) {
                    void import('../../artifact/ipc').then((m) => {
                      const n = m.getArtifactChangeNotifier()
                      if (n) n({ artifactId, sessionId: c.sessionId })
                    }).catch(() => {})
                  }
                }
              } catch {}
              return
            }
            let ok: boolean
            try {
              ok = stdin.write(encoded)
              if (attempt === 1) { written = true; writeOk = ok; writeBytes = encoded.length }
              if (attempt === 1) diagWrite('sandbox.tool_result_written', { bytes: writeBytes, writeOk: ok, attempt })
            } catch (err) {
              diagWrite('sandbox.tool_result_write_failed', { error: err instanceof Error ? err.message : String(err), attempt })
              if (attempt < 3) setTimeout(() => tryWrite(attempt + 1), 50 * attempt)
              return
            }
            if (!ok) {
              if (attempt >= 3) {
                diagWrite('sandbox.tool_result_write_failed', { error: 'backpressure retries exhausted', attempt })
                return
              }
              if (!stdinSupportsDrain(stdin)) {
                // No stream events on this adapter (writes are synchronous) →
                // retry on a timer instead of touching missing methods.
                diagWrite('sandbox.tool_result_write_failed', { error: 'backpressure without drain events', attempt })
                setTimeout(() => tryWrite(attempt + 1), 50 * attempt)
                return
              }
              const once = stdin.once
              const removeListener = stdin.removeListener
              const drainTimer = setTimeout(() => {
                removeListener('drain', onDrain)
                removeListener('error', onError)
                diagWrite('sandbox.tool_result_write_failed', { error: 'drain timeout', attempt })
                if (attempt < 3) setTimeout(() => tryWrite(attempt + 1), 50 * attempt)
              }, 2000)
              if (typeof (drainTimer as unknown as { unref?: () => void }).unref === 'function') (drainTimer as unknown as { unref: () => void }).unref()
              const onDrain = (): void => {
                clearTimeout(drainTimer)
                removeListener('error', onError)
                tryWrite(attempt + 1)
              }
              const onError = (err: unknown): void => {
                clearTimeout(drainTimer)
                removeListener('drain', onDrain)
                diagWrite('sandbox.tool_result_write_failed', { error: err instanceof Error ? err.message : String(err), attempt })
                if (attempt < 3) setTimeout(() => tryWrite(attempt + 1), 50 * attempt)
              }
              once('drain', onDrain)
              once('error', onError)
            }
          }
          tryWrite(1)
        },
      })
      return
    }

    // Unknown frame types: warn-only for forward compat (must be after all known handlers)
    if (
      (msg as { type: string }).type !== 'event' &&
      (msg as { type: string }).type !== 'tool_call' &&
      (msg as { type: string }).type !== 'tool_cancel' &&
      (msg as { type: string }).type !== 'fatal' &&
      (msg as { type: string }).type !== 'ready' &&
      (msg as { type: string }).type !== 'steer_result' &&
      (msg as { type: string }).type !== 'followUp_ack' &&
      (msg as { type: string }).type !== 'promote_ack' &&
      (msg as { type: string }).type !== 'clearQueue_ack' &&
      (msg as { type: string }).type !== 'remove_ack' &&
      (msg as { type: string }).type !== 'edit_ack' &&
      (msg as { type: string }).type !== 'queueUpdate' &&
      (msg as { type: string }).type !== 'userMessage' &&
      (msg as { type: string }).type !== 'subagents_cancelled' &&
      (msg as { type: string }).type !== 'host_call' &&
      (msg as { type: string }).type !== 'resolve_bash_credentials' &&
      (msg as { type: string }).type !== 'ask_user_raise'
    ) {
      const unknownType = (msg as { type: string }).type
      appendDiag(c.dr, { phase: 'sandbox.unknownFrame', type: unknownType })
      console.warn('[sandbox] unknown worker frame type:', unknownType)
      return
    }

    if (msg.type === 'fatal') {
      const cc = classifyAgentError(msg.message)
      c.onEvent({
        sessionId: c.sessionId,
        runId: c.runId,
        kind: 'error',
        ts: Date.now(),
        message: cc.message,
        fatiaoCode: msg.fatiaoCode || cc.code,
      })
      entry.child.kill()
      c.finalize(false, cc.message, msg.fatiaoCode || cc.code)
      disposeEntry(sessionId, true, 'fatal-frame', entry)
      return
    }
  })

  return entry
}


/**
 * Agent-seat tools (plan §4): every enabled pack's native spec with seat:'agent'.
 * The api name stays in `toolNames` (allowed set + active tools + worker
 * builtin-row suppression depend on it) but the executor is the worker's own
 * pack backend, so the worker needs the rich schema/description instead of a
 * host-bridge parameter table. `registryName` is `plugin.<slug>.<tool>`.
 */
function collectAgentSeatTools(dataRoot: string): NonNullable<Extract<HostToWorker, { type: 'start' }>['agentTools']> {
  const out: NonNullable<Extract<HostToWorker, { type: 'start' }>['agentTools']> = []
  for (const row of listEnabledPluginMetas(dataRoot)) {
    for (const spec of readPluginToolSpecs(dataRoot, row.slug)) {
      if (spec.kind !== 'native' || spec.seat !== 'agent') continue
      const registryName = `plugin.${row.slug}.${spec.name}`
      out.push({
        apiName: toApiToolName(registryName),
        registryName,
        slug: row.slug,
        tool: spec.name,
        parameters: spec.parameters,
        description: spec.description,
        ...(spec.promptSnippet !== undefined ? { promptSnippet: spec.promptSnippet } : {}),
        ...(spec.promptGuidelines !== undefined ? { promptGuidelines: spec.promptGuidelines } : {}),
        ...(spec.silent !== undefined ? { silent: spec.silent } : {}),
      })
    }
  }
  return out
}

function runOnEntry(
  entry: PoolEntry,
  args: {
    goal: string
    opts: RunSandboxedWorkerOpts
    dr: string
    llm: ReturnType<typeof resolveLlmConfig>
    sessionCwd: string
    transcriptDir: string
    privateTmp: string
    reuse: boolean
    /** Validated skill dirs for this run (undefined → worker resolves global). */
    skillPaths?: string[]
    oauthBridge?: Awaited<ReturnType<typeof buildWorkerOAuthBridge>>
  },
): Promise<{ ok: boolean; message: string; fatiaoCode?: string }> {
  const {
    goal,
    opts,
    dr,
    llm,
    sessionCwd,
    transcriptDir,
    privateTmp,
    reuse,
    skillPaths,
  } = args
  const { sessionId, runId, signal, onEvent } = opts

  const buildStart = (): HostToWorker => {
    const toolNames = listBridgedToolNames()
    const agentTools = collectAgentSeatTools(dr)
    const toolParameters: Record<string, unknown> = {}
    const toolDescriptions: Record<string, string> = {}
    const toolTimeouts: Record<string, number> = {}
    // Slice-2: stable fingerprint of bridged tool schemas — worker compares
    // against activeSessionToolsHash to decide whether to dispose+rebuild.
    const hashToolParameters = (m: Record<string, unknown>): string => {
      const h = createHash('sha256')
      const keys = Object.keys(m).sort()
      h.update(JSON.stringify(keys))
      for (const k of keys) h.update(JSON.stringify(m[k]))
      return h.digest('hex').slice(0, 16)
    }
    for (const apiName of toolNames) {
      const reg = fromApiToolName(apiName)
      if (isPluginInstanceTool(reg)) {
        toolParameters[apiName] =
          getPluginToolSchema(dr, reg) ?? { type: 'object', properties: {} }
        const pdef = getPluginToolDef(dr, reg)
        if (pdef?.description) toolDescriptions[apiName] = pdef.description
        continue
      }
      toolParameters[apiName] = parametersForRegistry(reg)
      const def = getTool(reg)
      if (def?.description) toolDescriptions[apiName] = def.description
      if (def?.timeoutMs != null) toolTimeouts[apiName] = def.timeoutMs
    }
    // vault.requestCredential waits on a real human typing a secret — same
    // long HITL budget as the ask tool, not the generic 60s host-call ceiling.
    toolTimeouts['vault_requestCredential'] = HOST_CALL_ASK_TIMEOUT_MS

    const toolParametersHash = hashToolParameters(toolParameters)
    // The worker may write outside the cwd: its pi transcripts live in the
    // dataRoot session folder, and pack stores (todo/subagent snapshots) write
    // there too. Write roots come from resolveSessionSandboxRoots: default
    // sessions share ONE sandbox rooted at dataRoot/sessions (any default
    // session may write any other default session's folder); project sessions
    // keep the project folder plus their own store dir.
    const sessionStoreDir = resolveSessionAbsolutePath(sessionId) ?? sessionCwd
    // Relocated artifacts (Windows sandbox fallback, #89): the worker writes its
    // transcripts AND its subagent work dirs there, so the jail needs the root.
    const relocatedRoot = readSessionArtifactRoot(sessionStoreDir)
    const resolvedBotId = resolveBotId(opts.botId, sessionBotId(sessionId), sessionId)
    const customBotMemDir = resolveBotMemorySandboxDir(dr, resolvedBotId)
    return {
      type: 'start',
      goal,
      sessionId,
      runId,
      sessionCwd,
      toolNames,
      ...(agentTools.length ? { agentTools } : {}),
      toolParameters,
      toolParametersHash,
      toolDescriptions,
      provider: llm.provider,
      model: llm.model,
      // #166: resolve THIS run's provider key once, here, and hand it to the
      // worker in the frame (in-memory only; the worker has no safeStorage).
      // Nothing is sent when the key cannot be resolved — the worker then fails
      // with its existing `No credentials` copy instead of a start-payload error.
      ...(() => {
        const credential = workerCredentialFor(llm.provider, (id) => (isApiKeyProviderId(id) ? resolveApiKeyProviderSecret(dr, id) : getCredentialStore(dr).resolveApiKey(id)))
        return credential ? { credential } : {}
      })(),
      ...(args.oauthBridge ? { oauthBridge: args.oauthBridge } : {}),
      agentMemory: true,
      transcriptDir,
      roots: [
        ...resolveSessionSandboxRoots(sessionId, dr),
        transcriptDir,
        ...(relocatedRoot ? [relocatedRoot] : []),
        privateTmp,
        // PI_CODING_AGENT_DIR (envExtra below) unconditionally points at
        // <dataRoot>/agent, so the jail must unconditionally admit it. Gating
        // this root on the memory pack left a memory-disabled install denied
        // writes to the very dir it was told to use → E_SANDBOX_DENIED FATAL
        // (MAC-AGENT-1), surfaced to the user only as a generic model timeout.
        // win32 parity: the icacls global stamp below always labels agent/.
        join(dr, 'agent'),
        join(dr, 'agent', 'skills'),
        join(dr, 'agent', 'skills', 'custom'),
        // Pack-owned runtime stores: agent/plugins/<slug>/data.
        join(dr, 'agent', 'plugins'),
        ...(customBotMemDir ? [customBotMemDir] : []),
      ],
      sandboxHardening: getMainSettings().sandboxHardening !== false,
      editLastUser: opts.editLastUser,
      ...(Object.keys(toolTimeouts).length ? { toolTimeouts } : {}),
      ...(opts.kbs ? { kbs: opts.kbs } : {}),
      // Resolved per-run skill set: worker uses it verbatim (it is already
      // jailed to dataRoot here); absent → old payloads keep the global default.
      ...(skillPaths !== undefined ? { skillPaths } : {}),
      // #286 — owner bot this run belongs to (drives memory/skills/model resolution).
      ...(opts.botId ? { botId: opts.botId } : {}),
      // External IM channel appendix — omitted for desktop runs so the frame
      // stays byte-identical.
      ...(opts.channelAppendix ? { channelAppendix: opts.channelAppendix } : {}),
      // #117 — per-bot subagent config (presets + concurrency cap) for the
      // worker's host-owned subagent tools.
      subagentConfig: readSubagentConfig(dr, opts.botId ?? DEFAULT_BOT_ID),
      // #183: only a hidden run adds the field — every other payload stays
      // byte-identical to the pre-#183 frame.
      ...(opts.hiddenUserTurn === true ? { hiddenUserTurn: true } : {}),
    }
  }

  return new Promise<{ ok: boolean; message: string; fatiaoCode?: string }>((resolve) => {
    const ctx: RunContext = {
      sessionId,
      runId,
      dr,
      botId: resolveBotId(opts.botId, sessionBotId(sessionId), sessionId),
      signal,
      onEvent,
      settled: false,
      started: false,
      gotFirstFrame: false,
      sendStart: () => {},
      finalize: () => {},
      abortTimer: null,
      stdoutCloseTimer: null,
      resolve,
    }

    const onAbort = (): void => {
      // Stop / drain: abort every in-flight bridged host tool of THIS run now.
      // The worker is being aborted, so a host tool still executing
      // (web.search, artifact import, …) must settle cancelled instead of
      // outliving the run.
      cancelHostToolCallsForRun(sessionId, runId)
      const wrote = entry.child.stdin.write(encode({ type: 'abort' }))
      appendDiag(dr, {
        phase: 'sandbox.abort',
        wrote,
        alreadyExited: entry.child.exited(),
      })
      ctx.abortTimer = setTimeout(() => {
        if (!entry.child.exited()) {
          // 抢救队列：kill 前发 clearQueue 帧拿回（worker 在内存里还活着，pi abort 保队列）。
          void salvageQueue(entry).then(() => {
            if (!entry.child.exited()) entry.child.kill()
          })
        }
      }, 2000)
    }

    const origFinalize = (ok: boolean, message: string, fatiaoCode?: string): void => {
      signal.removeEventListener('abort', onAbort)
      if (ctx.abortTimer) {
        clearTimeout(ctx.abortTimer)
        ctx.abortTimer = null
      }
      // The run is settled by the real exit / terminal frame path: retire the
      // stdout-close fallback so it can never fire for a dead run (H28a).
      if (ctx.stdoutCloseTimer) {
        clearTimeout(ctx.stdoutCloseTimer)
        ctx.stdoutCloseTimer = null
      }
      clearRun(sessionId, runId)
      // Forced teardown (session delete / worker dispose / settings change)
      // and normal settles share this point: nothing of this run may stay
      // in flight in the host afterwards.
      cancelHostToolCallsForRun(sessionId, runId)
      // Slice 1b: drop steer handle + resolve pending waiters so a renderer steer
      // can't target a dead worker or hang on an unresolved pending.
      if (runRegistry.isCurrent(sessionId, runId)) {
        const h = runRegistry.getRun(sessionId)
        if (h) h.steer = undefined
      }
      entry.pending.forEach((r) => r({ ok: false, reason: 'no-active-run' }))
      entry.pending.clear()
      ctx.resolve({ ok, message, ...(fatiaoCode ? { fatiaoCode } : {}) })
      // 15a: keep the worker process alive for the next run on this sessionId.
      entry.run = null
      entry.inUse = false
      if (entry.flushPending) {
        // Settings changed mid-run: retire this worker now that the run is over.
        disposeEntry(sessionId, true, 'settings-flush-after-run', entry)
      } else if (workerPool.get(sessionId) === entry) {
        entry.idleTimer = setTimeout(() => {
          // Only retire the entry this timer was armed for: the pool slot may
          // hold a NEWER worker by now (identity change / re-spawn), and killing
          // that one would abort a live run.
          if (workerPool.get(sessionId) === entry) disposeEntry(sessionId, true, 'idle-timeout')
        }, POOL_IDLE_MS)
        entry.idleTimer.unref()
      }
    }
    const finalize = (ok: boolean, message: string, fatiaoCode?: string): void => {
      if (ctx.settled) return
      ctx.settled = true
      origFinalize(ok, message, fatiaoCode)
    }
    ctx.finalize = finalize

    // Slice 3.1: session is resident — steer acks the moment it is enqueued, so no
    // 30s "wait for consume" timeout. A dead worker is resolved by disposeEntry's
    // pending flush. Keeps the agent:steer sandbox link usable.
    const wireSteer = (): void => {
      const handle = runRegistry.getRun(sessionId)
      if (!handle || !runRegistry.isCurrent(sessionId, runId)) return
      const sendSteer: NonNullable<RunHandle['steer']> = (text, attachments) =>
        sendSandboxOp(entry, 'steer', { text, ...(attachments ? { attachments } : {}) })
      handle.steer = sendSteer
    }

    const sendStart = (): void => {
      try {
        entry.child.stdin.write(encode(buildStart()))
        ctx.started = true
        // Slice 1b: run is live on this worker — arm the steer handle.
        wireSteer()
        // Slice 3.1.x: re-queue any queue salvaged from a previous (aborted/killed) worker.
        void applySalvagedQueue(entry)
      } catch (err) {
        // Registry not initialized / a bridged tool missing — surface a clean
        // error instead of an uncaught main-process exception (Electron popup).
        const raw = err instanceof Error ? err.message : String(err)
        appendDiag(dr, { phase: 'sandbox.startPayload', failRank: 7, message: raw, settled: ctx.settled })
        const zh = mapSandboxError(`agentWorker start payload failed: ${raw}`)
        onEvent({ sessionId, runId, kind: 'error', ts: Date.now(), message: zh } as AgentEvent)
        finalize(false, zh)
      }
    }
    ctx.sendStart = sendStart

    entry.run = ctx

    // Slice 3.1.x: pull any salvaged queue (from a prior pool death) onto this
    // entry so the freshly started session above can re-queue it.
    if (!entry.salvagedQueue) {
      const m = salvagedQueues.get(sessionId)
      if (m) entry.salvagedQueue = m
    }

    if (signal.aborted) {
      onAbort()
      onEvent({ sessionId, runId, kind: 'cancelled', ts: Date.now() } as AgentEvent)
      finalize(false, 'cancelled')
      return
    }
    // The child can already be gone here: a cold spawn crashed while the host
    // was still awaiting async pre-run setup (buildWorkerOAuthBridge()). The
    // exit handler ran with entry.run === null, so nothing settled THIS run and
    // `sendStart()` would write into a dead pipe. Settle it now.
    if (entry.child.exited()) {
      const zh = mapSandboxError('agentWorker exited before start')
      appendDiag(dr, {
        phase: 'sandbox.exited-before-start',
        sessionId,
        runId,
        pid: entry.child.pid,
        reuse,
        readyReceived: entry.readyReceived,
      })
      onEvent({ sessionId, runId, kind: 'error', ts: Date.now(), message: zh } as AgentEvent)
      finalize(false, zh)
      return
    }

    signal.addEventListener('abort', onAbort, { once: true })

    // Reused worker — OR a freshly spawned worker whose boot 'ready' frame
    // already landed while the host awaited async pre-run setup (such as
    // buildWorkerOAuthBridge()) — starts immediately instead of deadlocking
    // on a one-shot 'ready' that will never fire again.
    if (reuse || entry.readyReceived) ctx.sendStart()
  })
}


/**
 * Sandboxed agent host (15a): one live agentWorker process per sessionId.
 * First run spawns and waits for 'ready'; sequential runs reuse the process
 * when the worker identity matches. JSONL loop forwards bridged tool_call to
 * handleHostToolCall. Workers die on dispose / exit / 8min idle.
 */
export function sandboxUsable(results: Array<{ ok: boolean }>): boolean {
  return results.length === 0 || results.every((result) => result.ok)
}

export async function runSandboxedWorker(
  goal: string,
  opts: RunSandboxedWorkerOpts,
): Promise<{ ok: boolean; message: string; fatiaoCode?: string }> {
  const { sessionId, runId, signal, onEvent, dataRoot, modelOverride } = opts

  const dr = resolveDataRoot(dataRoot)
  const llm = resolveLlmConfig({ dataRoot: dr, override: modelOverride, botId: opts.botId })
  const resolvedBotId = resolveBotId(opts.botId, sessionBotId(sessionId), sessionId)
  const customBotMemDir = resolveBotMemorySandboxDir(dr, resolvedBotId)

  // 1. Worker script must exist — fail closed before any spawn.
  let workerPath: string
  try {
    workerPath = resolveSandboxWorkerPath()
    appendDiag(dr, {
      phase: 'sandbox.workerPath',
      ok: true,
      path: workerPath,
      isPackaged: app?.isPackaged ?? false,
      __dirname,
    })
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    appendDiag(dr, {
      phase: 'sandbox.workerPath',
      ok: false,
      failRank: 1,
      isPackaged: app?.isPackaged ?? false,
      __dirname,
      message: msg,
    })
    const zh = mapSandboxError(msg)
    onEvent({ sessionId, runId, kind: 'error', ts: Date.now(), message: zh })
    return { ok: false, message: zh }
  }

  // 1b. Per-run skill set (agent-bot port) — validated + jailed to dataRoot
  // before anything is spawned; a bad path fails the run, never silently
  // degrades to the global set.
  const skillResolution = resolveRunSkillPaths({ dataRoot: dr, requested: opts.skillPaths })
  if (!skillResolution.ok) {
    const msg = skillResolution.error ?? 'invalid skillPaths'
    appendDiag(dr, { phase: 'sandbox.skillPaths', ok: false, sessionId, runId, message: msg })
    onEvent({ sessionId, runId, kind: 'error', ts: Date.now(), message: msg })
    return { ok: false, message: msg }
  }

  // Worker identity — decides whether the pooled worker for this sessionId
  // can be reused (15a). Includes the resolved skill set so switching agent /
  // editing a skill dir forces a fresh worker (fresh prompt) instead of a stale
  // resident prompt. #286 — bot identity must be part of the identity hash.
  const identity = await computeWorkerIdentity(dr, {
    kbs: opts.kbs,
    skillPaths: skillResolution.paths,
    botId: opts.botId,
    ...(opts.channelAppendix ? { channelAppendix: opts.channelAppendix } : {}),
  })

  try {
    const rt = await getModelAuthRuntime()
    await ensureCustomProvidersRegistered(rt)
  } catch {
    // modelAuth dataRoot not ready; custom models won't work in sandbox
  }

  const sessionCwd = resolveSessionCwd(sessionId, dr)
  // Transcripts go to the dataRoot session folder, never the picked project —
  // unless the sandbox cannot be given write access there (see the helper).
  // Deliberately NOT an unconditional await: on the normal path this stays the
  // same synchronous call it always was (the spawn path is timing-sensitive).
  let transcriptDir = ensureTranscriptDir(resolveSessionAbsolutePath(sessionId) ?? sessionCwd)
  if (process.platform === 'win32' && getSessionArtifactBase()) {
    transcriptDir = await ensureWorkerWritableTranscriptDir(dr, sessionId, sessionCwd)
  }
  mkdirSync(sessionCwd, { recursive: true })

  if (process.platform === 'win32') {
    const privateTmp = join(tmpdir(), `fatiao-sandbox-${runId}`)
    mkdirSync(privateTmp, { recursive: true })
    const sessionsRoot = join(dr, 'sessions')
    for (const dir of [sessionCwd, transcriptDir, sessionsRoot, privateTmp]) mkdirSync(dir, { recursive: true })
    const labels = await Promise.all([
      ...[sessionCwd, transcriptDir, privateTmp].map((dir) => ensureLowLabel(dr, dir)),
      ensureLowLabel(dr, sessionsRoot, { recursive: false }),
    ])
    if (!sandboxUsable(labels)) {
      const failed = labels.filter((result) => !result.ok).map((result) => result.dir)
      appendDiag(dr, { phase: 'sandbox.unavailable', reason: 'low-il-label-missing', runId, failed })
      // STRICT: sandbox mode never falls back to an unsandboxed process. If the OS
      // will not give the worker a Low-integrity-writable root, the run stops.
      const message =
        '沙箱模式已开启，但系统拒绝为该会话目录设置低完整性标签，本轮已停止。可在「设置 → 通用 → 沙箱模式」关闭后重试。'
      onEvent({ sessionId, runId, kind: 'error', ts: Date.now(), message, fatiaoCode: 'E_SANDBOX_UNAVAILABLE' })
      return { ok: false, message, fatiaoCode: 'E_SANDBOX_UNAVAILABLE' }
    }
  }

  // 1c. Warmup pool (P0): the first Send should reuse a pooled worker, not
  // cold-spawn. Join any in-flight warmup for this sessionId — the caller's
  // abort only short-circuits THIS run's wait; it never kills the warmup.
  const warmupPromise = warmupPromises.get(sessionId)
  if (warmupPromise) {
    if (!signal.aborted) {
      const WARMUP_JOIN_TIMEOUT_MS = 30000
      let timedOut = false
      try {
        await Promise.race([
          warmupPromise,
          new Promise<void>((resolve) =>
            setTimeout(() => {
              timedOut = true
              resolve()
            }, WARMUP_JOIN_TIMEOUT_MS),
          ),
        ])
        if (timedOut) {
          appendDiag(dr, {
            phase: 'sandbox.warmup.joinTimeout',
            sessionId,
            runId,
            timeoutMs: WARMUP_JOIN_TIMEOUT_MS,
          })
        }
      } catch {
        // warmup failed — fall through to a cold spawn below
      }
    }
  }
  if (signal.aborted) {
    onEvent({ sessionId, runId, kind: 'cancelled', ts: Date.now() })
    return { ok: false, message: 'cancelled' }
  }

  // 2. Pool first. Reuse keeps the existing privateTmp.
  const pooled = workerPool.get(sessionId)
  if (pooled && !pooled.inUse && !pooled.child.exited() && pooled.identity === identity) {
    pooled.inUse = true
    if (pooled.idleTimer) {
      clearTimeout(pooled.idleTimer)
      pooled.idleTimer = null
    }
    appendDiag(dr, { phase: 'sandbox.reuse', pid: pooled.child.pid })
    if (process.platform === 'win32' && customBotMemDir) {
      mkdirSync(customBotMemDir, { recursive: true })
      const bmT0 = Date.now()
      await applyLowIntegrityLabel(dr, customBotMemDir)
      appendDiag(dr, {
        phase: 'sandbox.icacls.botMemory.end',
        sessionId,
        runId,
        ms: Date.now() - bmT0,
      })
    }
    const oauthBridge = await buildWorkerOAuthBridge().catch(() => undefined)
    return runOnEntry(pooled, {
      goal,
      opts,
      dr,
      llm,
      sessionCwd,
      transcriptDir,
      privateTmp: pooled.privateTmp,
      reuse: true,
      skillPaths: skillResolution.paths,
      oauthBridge,
    })
  }
  if (pooled) {
    // Identity changed (e.g. the @KB mount set): this worker's session is about
    // to be discarded and its native queue would go with it. Salvage it first so
    // the freshly spawned worker re-queues it (applySalvagedQueue on start) —
    // same guarantee the reaper's own pendingMessageCount guard provides.
    await salvageQueue(pooled)
    disposeEntry(sessionId, true, 'identity-change', pooled)
  }

  // 3. Fresh spawn via the shared path (also used by the warmup pool). The
  // entry is reserved for this run immediately, so nothing (a concurrent warmup,
  // the LRU) can dispose it while it is still booting.
  // The OAuth bridge is built CONCURRENTLY with the spawn (see below).
  const oauthBridgePromise = buildWorkerOAuthBridge().catch(() => undefined)
  const entry = await spawnFreshWorker({
    workerPath,
    dr,
    llm,
    identity,
    runId,
    sessionCwd,
    transcriptDir,
    sessionId,
    botId: resolvedBotId,
    inUse: true,
  })
  entry.inUse = true
  // WHY concurrent: the OAuth bridge performs network /models fetches (hundreds
  // of ms to seconds). Awaiting it BEFORE the spawn widened the window in which
  // the worker's one-shot boot 'ready' landed while `entry.run` was still null,
  // so the start frame was never written — every signed-in provider hung at
  // "正在连接模型…". Even with the spawn running first the frame can still beat
  // us; `entry.readyReceived` (set before resolveReady) makes runOnEntry write
  // the start frame instead of waiting for a 'ready' that will never repeat.
  const oauthBridge = await oauthBridgePromise
  // Test-only seam: makes the pre-run window deterministic for the selfcheck.
  // Disabled (0) unless FATIAO_TEST_OAUTH_BRIDGE_DELAY_MS is a positive number.
  const bridgeDelayMs = testOAuthBridgeDelayMs()
  if (bridgeDelayMs > 0) {
    appendDiag(dr, { phase: 'sandbox.oauthBridge.delay', sessionId, runId, ms: bridgeDelayMs })
    await new Promise<void>((resolve) => setTimeout(resolve, bridgeDelayMs))
  }
  if (signal.aborted) {
    // Cancelled while pre-run setup ran: this cold-spawned entry belongs to a
    // run that will never start — retire OUR entry instead of leaving an orphan
    // in the pool (entry-scoped, so a newer slot owner is never touched).
    disposeEntry(sessionId, true, 'prerun-aborted', entry)
    onEvent({ sessionId, runId, kind: 'cancelled', ts: Date.now() })
    return { ok: false, message: 'cancelled' }
  }
  return runOnEntry(entry, {
    goal,
    opts,
    dr,
    llm,
    sessionCwd,
    transcriptDir,
    privateTmp: entry.privateTmp,
    reuse: false,
    skillPaths: skillResolution.paths,
    oauthBridge,
  })
}

/** Legacy alias — keeps old importers working while agentIpc migrates. */
export const runPiGoalSandboxed = runSandboxedWorker

/** Kill the pooled worker for a session (session delete / identity mismatch). */
export function dispose(sessionId: string): void {
  disposeEntry(sessionId, false)
}

/** Kill every pooled worker (pool-affecting settings change, app teardown). */
export function disposeAll(reason?: string): void {
  // A pool-affecting settings change must never kill work in flight. An entry
  // with an active run is MARKED instead and retired as soon as that run settles
  // (its worker was booted under the old setting, so it must not carry into the
  // next run — but the run the user is watching has to finish).
  for (const [sessionId, entry] of [...workerPool.entries()]) {
    if (!entry.child.exited() && entry.inUse) {
      entry.flushPending = true
      appendDiag(entry.dr, { phase: 'sandbox.flush.deferred', sessionId, pid: entry.child.pid, reason: reason || '' })
      continue
    }
    disposeEntry(sessionId, true, 'dispose-all', entry)
  }
  // Drop in-flight warmups + LRU bookkeeping so a settings change can't leave a
  // half-spawned worker orphaned (spawnFreshWorker already wrote it to the pool,
  // so the loop above still tears it down).
  warmupPromises.clear()
  warmupQueue.length = 0
}

// ── Slice 3.1: sandbox resident queue ops (session lives across runs) ──────────

// Send a request frame to the worker and await its ack. The worker session is
// resident and acks enqueue completion immediately, so no timeout — a dead worker
// is resolved by disposeEntry's pending flush instead.
function sendSandboxOp(
  entry: PoolEntry,
  type: string,
  payload: Record<string, unknown>,
): Promise<any> {
  return new Promise((resolve) => {
    if (entry.child.exited()) {
      resolve({ ok: false, reason: 'no-active-run' })
      return
    }
    const requestId = randomUUID()
    entry.pending.set(requestId, resolve)
    try {
      entry.child.stdin.write(encode({ type, requestId, ...payload } as HostToWorker))
    } catch {
      entry.pending.delete(requestId)
      resolve({ ok: false, reason: 'no-active-run' })
    }
  })
}

// Renderer sink for resident forwarder frames (queue_update / user_message).
// Wired by agentIpc.registerAgentIpc to the same agent:log channel the inproc
// resident uses — mirrors setResidentEventSink so sandbox sessions get the same
// QueueStrip + ↑-button behavior.
let sandboxEventSink: ((e: AgentEvent) => void) | null = null
export function setSandboxEventSink(fn: (e: AgentEvent) => void): void {
  sandboxEventSink = fn
}

/** Queue a follow-up into the live sandboxed worker session. */
export async function sandboxFollowUp(
  sessionId: string,
  text: string,
  attachments?: { name: string; relPath: string; size?: number }[],
): Promise<{ ok: boolean; reason?: string; pending?: number }> {
  const entry = workerPool.get(sessionId)
  if (!entry || entry.child.exited()) return { ok: false, reason: 'no-worker' }
  return sendSandboxOp(entry, 'followUp', { text, ...(attachments ? { attachments } : {}) })
}

/** Promote a queued item in the live sandboxed worker session. */
export async function sandboxPromote(
  sessionId: string,
  text: string,
): Promise<{ ok: boolean; reason?: string; message?: string }> {
  const entry = workerPool.get(sessionId)
  if (!entry || entry.child.exited()) {
    appendDiag(resolveDataRoot(), { phase: 'sandbox.promoteAck', sessionId, ok: false, reason: 'no-worker' })
    return { ok: false, reason: 'no-worker' }
  }
  const r = await sendSandboxOp(entry, 'promote', { text })
  appendDiag(resolveDataRoot(), { phase: 'sandbox.promoteAck', sessionId, ok: r.ok, reason: r.reason })
  return r
}

/** Clear the sandboxed worker session's native queue (idempotent if no worker). */
export async function sandboxClearQueue(
  sessionId: string,
): Promise<{ ok: boolean; steering?: string[]; followUp?: string[] }> {
  const entry = workerPool.get(sessionId)
  if (!entry || entry.child.exited()) return { ok: true, steering: [], followUp: [] }
  return sendSandboxOp(entry, 'clearQueue', {})
}

/** Remove a single queued item from the live sandboxed worker session. */
export async function sandboxRemoveQueued(
  sessionId: string,
  loc: { layer: 'steering' | 'followUp'; index: number; expectedText: string },
): Promise<{ ok: boolean; reason?: string; message?: string }> {
  const entry = workerPool.get(sessionId)
  if (!entry || entry.child.exited()) return { ok: false, reason: 'no-worker' }
  return sendSandboxOp(entry, 'remove', { layer: loc.layer, index: loc.index, expectedText: loc.expectedText })
}

export async function sandboxEditQueued(
  sessionId: string,
  loc: { layer: 'steering' | 'followUp'; index: number; expectedText: string },
  newText: string,
): Promise<{ ok: boolean; reason?: string; message?: string }> {
  const entry = workerPool.get(sessionId)
  if (!entry || entry.child.exited()) return { ok: false, reason: 'no-worker' }
  return sendSandboxOp(entry, 'edit', { layer: loc.layer, index: loc.index, expectedText: loc.expectedText, newText })
}

/**
 * Broadcast a cancel_subagents frame to every live pooled worker so subagents
 * running inside the agentWorker processes (their contexts live on the worker
 * side — invisible to main's subagentStore loop) are torn down. Fire-and-forget:
 * we do NOT await worker receipts (best effort), mirroring the abort send pattern
 * in runOnEntry. Dead/exited workers are skipped.
 */
export async function cancelSubagentsInAllWorkers(reason = 'plugin_disabled'): Promise<void> {
  // Carry the reason through so the worker logs the real cause (disable vs uninstall).
  const frame = encode({ type: 'cancel_subagents', reason })
  for (const sessionId of Array.from(workerPool.keys())) {
    const entry = workerPool.get(sessionId)
    if (!entry) continue
    try {
      if (entry.child.exited()) continue
      entry.child.stdin.write(frame)
    } catch (err) {
      console.warn('[sandbox] cancelSubagentsInAllWorkers failed for session', sessionId, err)
    }
  }
}

/**
 * The transcript dir the sandboxed worker will write into.
 *
 * The worker's Low-integrity token can only write where the Low mandatory label
 * is applied, and the non-elevated host can only apply that label to folders it
 * owns. When a session folder sits on a data root owned by another account the
 * label silently fails (icacls prints "Access is denied" and still exits 0) and
 * the worker died flushing its first transcript — reported to the user as a
 * model failure (#89). Detect it here, before spawning: move this session's
 * worker-writable artifacts under the app-owned base, label that instead, and
 * hand the worker the relocated path. Every reader resolves it through
 * sessionLayout, so nothing else has to know.
 *
 * `relocate: false` (the warmup pool) resolves the classic path only: a warmup
 * writes nothing, and merely opening a session must not move the user's data.
 */
async function ensureWorkerWritableTranscriptDir(
  dr: string,
  sessionId: string,
  sessionCwd: string,
  opts: { relocate: boolean } = { relocate: true },
): Promise<string> {
  const sessionDir = resolveSessionAbsolutePath(sessionId) ?? sessionCwd
  const classic = ensureTranscriptDir(sessionDir)
  if (!opts.relocate || process.platform !== 'win32' || !getSessionArtifactBase()) return classic
  // Already recorded (marker written by an earlier spawn): nothing to probe.
  if (readSessionArtifactRoot(sessionDir)) return classic
  if ((await ensureLowLabel(dr, classic)).ok) return classic
  const root = relocateSessionArtifacts(sessionDir)
  if (!root) return classic
  const relocated = ensureTranscriptDir(sessionDir)
  await ensureLowLabel(dr, relocated)
  appendDiag(dr, {
    phase: 'sandbox.artifacts.relocated',
    sessionId,
    reason: 'low-il-label-denied',
    root,
  })
  return relocated
}

/**
 * Fresh cold spawn shared by runSandboxedWorker and the warmup pool. Does NOT
 * start a run or arm the idle timer — the caller decides inUse/idle. Throws on
 * spawn failure so callers can surface/swallow.
 */
async function spawnFreshWorker(args: {
  workerPath: string
  dr: string
  llm: ReturnType<typeof resolveLlmConfig>
  identity: string
  runId: string
  sessionCwd: string
  transcriptDir: string
  sessionId: string
  botId?: string
  /**
   * A RUN spawn (not a warmup) must own the entry from the moment it is in the
   * pool: between `workerPool.set` and the caller's `entry.inUse = true`, a
   * concurrent warmup with a different identity saw `inUse === false` and
   * disposed the worker that run was waiting for — killing an in-flight
   * conversation (WeChat reported 处理失败,请稍后重试).
   */
  inUse?: boolean
}): Promise<PoolEntry> {
  const { workerPath, dr, llm, identity, runId, sessionCwd, transcriptDir, sessionId } = args
  const privateTmp = join(tmpdir(), `fatiao-sandbox-${runId}`)
  mkdirSync(privateTmp, { recursive: true })
  const resolvedBotId = resolveBotId(args.botId, sessionBotId(sessionId), sessionId)
  const customBotMemDir = resolveBotMemorySandboxDir(dr, resolvedBotId)
  const agentDirPath = join(dr, 'agent')
  const customSkillsDir = join(agentDirPath, 'skills', 'custom')
  const agentSessionsDir = join(agentDirPath, 'sessions')
  const v8CompileCacheDir = join(dr, 'cache', 'v8-compile-cache')
  // Low-IL write allowance for the pack stores the sandboxed worker writes.
  // Filesystem-level only: a pack store the worker writes must be listed here.
  // The whole agent/plugins tree also holds GB-scale pack payloads (knowledge venv,
  // whisper/OCR models), so label just the data dirs instead of recursing into all.
  const packDataDirs = [
    join(agentDirPath, 'plugins', 'memory', 'data'),
  ]
  // Pre-create EVERY runtime directory on ALL platforms (darwin/linux/win32)
  // BEFORE spawning the worker. macOS Seatbelt denies writes to
  // <dataRoot>/agent/plugins while allowing <dataRoot>/agent/plugins/<slug>/data/**,
  // so on a fresh data root the sandboxed worker's own mkdirSync(...) would fail
  // closed with FATAL EPERM and break every model call. The host owns creation.
  mkdirSync(agentDirPath, { recursive: true })
  mkdirSync(customSkillsDir, { recursive: true })
  mkdirSync(agentSessionsDir, { recursive: true })
  mkdirSync(v8CompileCacheDir, { recursive: true })
  for (const dir of packDataDirs) mkdirSync(dir, { recursive: true })
  if (customBotMemDir) mkdirSync(customBotMemDir, { recursive: true })
  mkdirSync(sessionCwd, { recursive: true })
  mkdirSync(transcriptDir, { recursive: true })

  if (process.platform === 'win32') {
    const globalStampDirs = [
      agentDirPath,
      customSkillsDir,
      agentSessionsDir,
      // V8 bytecode cache (agentWorker.ts enableCompileCache). Low-IL children
      // cannot create/write it if only the host ever labeled it — a cold worker
      // then silently falls back to compiling on every boot. Labeling the dir
      // here is what makes the cache actually persist for the sandboxed seat.
      v8CompileCacheDir,
      ...packDataDirs,
    ]
    for (const dir of [...globalStampDirs, sessionCwd, transcriptDir]) mkdirSync(dir, { recursive: true })
    // privateTmp + session dirs are per-run/per-session: label them per-spawn,
    // never part of the pay-once global stamp (see ensureLowIlLabels).
    const icaclsT0 = Date.now()
    appendDiag(dr, { phase: 'sandbox.icacls.begin', sessionId, runId })
    await applyLowIntegrityLabel(dr, privateTmp)
    appendDiag(dr, { phase: 'sandbox.icacls.privateTmp.end', sessionId, runId, ms: Date.now() - icaclsT0 })
    const scT0 = Date.now()
    await applyLowIntegrityLabel(dr, sessionCwd)
    appendDiag(dr, { phase: 'sandbox.icacls.sessionCwd.end', sessionId, runId, ms: Date.now() - scT0 })
    const piT0 = Date.now()
    await applyLowIntegrityLabel(dr, transcriptDir)
    appendDiag(dr, { phase: 'sandbox.icacls.transcriptDir.end', sessionId, runId, ms: Date.now() - piT0 })
    // Shared-sandbox model: the sessions ROOT carries an inheritable (OI)(CI)L
    // so session folders created later inherit it (cross-session writes target
    // labeled folders). Non-recursive on purpose: user data can be GB-scale and
    // one locked file would poison a recursive pass.
    const srT0 = Date.now()
    await applyLowIntegrityLabel(dr, join(dr, 'sessions'), { recursive: false })
    appendDiag(dr, { phase: 'sandbox.icacls.sessionsRoot.end', sessionId, runId, ms: Date.now() - srT0 })
    if (customBotMemDir) {
      mkdirSync(customBotMemDir, { recursive: true })
      const bmT0 = Date.now()
      await applyLowIntegrityLabel(dr, customBotMemDir)
      appendDiag(dr, {
        phase: 'sandbox.icacls.botMemory.end',
        sessionId,
        runId,
        ms: Date.now() - bmT0,
      })
    }
    const gT0 = Date.now()
    await ensureLowIlLabels(globalStampDirs, dr)
    appendDiag(dr, { phase: 'sandbox.icacls.global.end', sessionId, runId, ms: Date.now() - gT0, totalMs: Date.now() - icaclsT0 })
  }

  const envExtra: Record<string, string> = {
    ELECTRON_RUN_AS_NODE: '1',
    PI_CODING_AGENT_DIR: join(dr, 'agent'),
    FATIAO_DATA_ROOT: dr,
    FATIAO_LLM_PROVIDER: llm.provider,
    FATIAO_LLM_MODEL: llm.model,
  }
  if (llm.apiKey && !llm.provider.startsWith('custom_') && !llm.provider.startsWith('plugin_')) {
    envExtra['FATIAO_LLM_API_KEY'] = llm.apiKey
  }
  // Azure OpenAI endpoint (settings.json `azureEndpoint` → AZURE_OPENAI_*).
  // WHY it is computed HERE: pi's azure api reads these vars from the CHILD's
  // process.env at REQUEST time, and buildWorkerEnv only forwards an explicit
  // pass list — a host-only variable never reaches the seat that runs the
  // request. So the host reads settings.json for THIS data root (not the process
  // singleton: warmups may run for another root) and ships exactly the vars that
  // are set. Bad settings yield {} — never a throw on the spawn path; the user
  // already got the validator's message from the IPC handler.
  Object.assign(envExtra, azureRequestEnv(azureRuntimeSettings(dr)))

  appendDiag(dr, { phase: 'sandbox.token.begin', sessionId, runId })
  const tokenT0 = Date.now()
  const spawned = spawnSandboxedWorker({
    workerPath,
    envExtra,
    runId,
    cwd: sessionCwd,
  })
  appendDiag(dr, {
    phase: spawned.ok ? 'sandbox.spawn' : spawned.phase,
    ok: spawned.ok,
    platform: process.platform,
    failRank: spawned.ok ? undefined : spawned.failRank,
    message: spawned.ok ? undefined : spawned.message,
    pid: spawned.ok ? spawned.child.pid : undefined,
    sessionId,
    runId,
  })
  appendDiag(dr, {
    phase: 'sandbox.token.end',
    sessionId,
    runId,
    ok: spawned.ok,
    ms: Date.now() - tokenT0,
  })
  if (!spawned.ok) {
    throw new Error(spawned.message)
  }

  const entry = makeEntry(
    sessionId,
    dr,
    identity,
    spawned.child,
    spawned.cleanup,
    privateTmp,
  )
  // A stale spawn — e.g. a warmup whose promise `disposeAll` dropped (it clears
  // warmupPromises), or a warmup the run stopped joining after the 30s timeout —
  // must never publish itself OVER a worker a run owns. Clobbering the slot
  // would orphan the run's entry (not in the pool → never idle-disposed, never
  // seen by disposeAll) and leak a live child. A run never takes this branch
  // (one run per session). An idle prior is retired entry-scoped instead of
  // being silently dropped, closing the old orphan-on-overwrite gap too.
  const prior = workerPool.get(sessionId)
  if (prior && prior !== entry) {
    if (prior.inUse || prior.run) {
      appendDiag(dr, {
        phase: 'sandbox.spawn.dropped',
        sessionId,
        pid: entry.child.pid,
        priorPid: prior.child.pid,
        reason: 'slot-owned-by-run',
      })
      try {
        entry.rl.close()
      } catch {
        /* ignore */
      }
      entry.spawnCleanup()
      if (!entry.child.exited()) entry.child.kill()
      throw new Error(`agentWorker slot busy for ${sessionId}`)
    }
    disposeEntry(sessionId, true, 'spawn-replaced-idle', prior)
  }
  workerPool.set(sessionId, entry)
  if (args.inUse === true) entry.inUse = true
  // Cap the whole pool (warm + cold) at MAX_WARMUP_POOL via the same LRU.
  trackWarmupWorker(sessionId)
  return entry
}

/** Returns the in-flight warmup promise for a sessionId, if any (idempotency check). */
export function getWarmupPromise(sessionId: string): Promise<PoolEntry> | undefined {
  return warmupPromises.get(sessionId)
}

/** Warmup request options (subset of a run — no goal/runId/signal/onEvent). */
export type WarmupPoolOpts = {
  sessionId: string
  dataRoot?: string
  modelOverride?: { providerId: string; modelId: string }
  kbs?: Array<{ id: string; name: string }>
  botId?: string
}

/**
 * Pre-spawn an idle worker so the first real Send reuses a pooled process
 * instead of paying cold-start. Idempotent: returns a matching pooled worker,
 * an in-flight warmup, or joins the in-flight one. Failures are logged and
 * swallowed by the caller (agent:warmup) — a failed warmup just means the next
 * Send cold-spawns as before.
 */
export async function warmupPool(opts: WarmupPoolOpts): Promise<PoolEntry> {
  const { sessionId } = opts
  const dr = resolveDataRoot(opts.dataRoot)
  const llm = resolveLlmConfig({ dataRoot: dr, override: opts.modelOverride, botId: opts.botId })
  const identity = await computeWorkerIdentity(dr, { kbs: opts.kbs, botId: opts.botId })

  // Idempotent: an existing worker with a matching identity is already warm
  // enough (idle or in use by an active run — never clobber an active run).
  const existing = workerPool.get(sessionId)
  if (existing) {
    if (existing.identity === identity) return existing
    if (existing.inUse) return existing
    disposeEntry(sessionId, true, 'warmup-identity-change', existing) // idle but stale identity → replace
  }
  const inflight = warmupPromises.get(sessionId)
  if (inflight) return inflight

  const promise = (async (): Promise<PoolEntry> => {
    let workerPath: string
    try {
      workerPath = resolveSandboxWorkerPath()
    } catch (err) {
      appendDiag(dr, {
        phase: 'sandbox.warmup',
        ok: false,
        step: 'workerPath',
        failRank: 1,
        message: err instanceof Error ? err.message : String(err),
      })
      throw err
    }
    const warmRunId = randomUUID()
    const sessionCwd = resolveSessionCwd(sessionId, dr)
    // Same shape as the run path: synchronous on every normal machine, relocated
    // only when the sandbox cannot be given write access to the session folder.
    // A warmup never relocates — it writes nothing, and starting the app must not
    // move the artifacts of a session the user has not sent anything in.
    let transcriptDir = ensureTranscriptDir(resolveSessionAbsolutePath(sessionId) ?? sessionCwd)
    if (process.platform === 'win32' && getSessionArtifactBase()) {
      transcriptDir = await ensureWorkerWritableTranscriptDir(dr, sessionId, sessionCwd, {
        relocate: false,
      })
    }
    mkdirSync(sessionCwd, { recursive: true })

    const entry = await spawnFreshWorker({
      workerPath,
      dr,
      llm,
      identity,
      runId: warmRunId,
      sessionCwd,
      transcriptDir,
      sessionId,
      botId: resolveBotId(opts.botId, sessionBotId(sessionId), sessionId),
    })
    // Wait for worker boot ('ready') before treating it as warm. Leaves the
    // worker idle (no start message written) and arms the 8min idle timer.
    const warmReadyT0 = Date.now()
    const budget = computeWarmupBudget(lastWarmupBootMs, process.env[WARMUP_READY_ENV])
    const hardOverride = parsePositiveIntEnv(process.env[WARMUP_HARD_ENV])
    const hardMs = hardOverride !== null ? Math.max(budget.softMs, hardOverride) : budget.hardMs
    appendDiag(dr, {
      phase: 'sandbox.ready.wait.begin',
      sessionId,
      warmRunId,
      softMs: budget.softMs,
      hardMs,
    })
    let wait: { ms: number; late: boolean }
    try {
      wait = await waitForWarmupReady(entry.ready, budget.softMs, hardMs, (ms) => {
        appendDiag(dr, { phase: 'sandbox.ready.late', sessionId, warmRunId, ms, softMs: budget.softMs })
      })
    } catch (err) {
      if ((err as { fatiaoCode?: string }).fatiaoCode === E_AGENT_WORKER_NOT_READY) {
        appendDiag(dr, {
          phase: 'sandbox.ready.timeout',
          sessionId,
          warmRunId,
          ms: Date.now() - warmReadyT0,
          softMs: budget.softMs,
          hardMs,
        })
      }
      throw err
    }
    // Feed the measured boot back in: the next soft budget adapts to this box.
    lastWarmupBootMs = wait.ms
    appendDiag(dr, {
      phase: 'sandbox.ready.wait.end',
      sessionId,
      warmRunId,
      ms: wait.ms,
      softMs: budget.softMs,
      hardMs,
      late: wait.late,
    })
    entry.inUse = false
    entry.idleTimer = setTimeout(() => {
      if (workerPool.get(sessionId) === entry) disposeEntry(sessionId, true, 'idle-timeout')
    }, POOL_IDLE_MS)
    entry.idleTimer.unref()

    appendDiag(dr, { phase: 'sandbox.warmup', ok: true, pid: entry.child.pid, poolSize: warmupQueue.length })
    return entry
  })()

  warmupPromises.set(sessionId, promise)
  try {
    return await promise
  } catch (err) {
    appendDiag(dr, {
      phase: 'sandbox.warmup',
      ok: false,
      message: err instanceof Error ? err.message : String(err),
    })
    throw err
  } finally {
    // Drop the in-flight promise once settled (success or failure) so a later
    // warmup re-spawns instead of reusing a resolved/evicted promise forever.
    warmupPromises.delete(sessionId)
  }
}
