import { execFile } from 'child_process'
import { createHash } from 'crypto'
import { dirname, join } from 'path'
import { mkdirSync, readFileSync, writeFileSync } from 'fs'
import { invokeTool } from '../../tools/registry'
import { fromApiToolName, listBridgedToolNames } from '../piTools'
import { checkCircuit, recordResult, argsKeyOf } from '../toolCircuitBreaker'
import { evaluateTool, riskForTool, resolveSessionCaptureFile, isPluginInstanceTool } from '../bridgePolicy'
import { requestApproval, getRunApproval } from '../approvalQueue'
import { FatiaoErrorMessageZh } from '@fatiao/shared'
import { runWithAskUserContext } from '../askUserUi'
import { ASK_USER_QUESTION_TOOL_NAME, executeAskUserQuestion } from '../askUserTool'
import {
  AGENT_TOOL_NAME,
  GET_SUBAGENT_RESULT_TOOL_NAME,
  STEER_SUBAGENT_TOOL_NAME,
} from '../subagent/types'
import { isHostExtToolName, executeHostExtTool } from '../rpc/rpcHostExt'
import { appendDiag } from '../agentDiag'
import type { AgentEvent } from '../types'
import { traceCategoryField } from '../traceEvents'
import { invokePluginTool } from '../../pluginRuntime'
import { withAgentSessionId, withAgentRunId } from '../runContext'
import { cancelImportJob as cancelImportJobById } from './importJobRegistry'

/**
 * P1: pay-once Low-IL labeling.
 *
 * workerHost previously ran applyLowIntegrityLabel serially over 9 dirs on
 * every cold spawn — paying icacls /T 9 times per cold start. This batches
 * the persistent dirs into one parallel Promise.all and writes a stamp file
 * (Content = sha256(version + dirs)). On a later cold start the stamp is
 * read first: if it matches, every icacls call is skipped (fast path).
 *
 * privateTmp is intentionally NOT part of the stamped set (it is per-run tmp,
 * see workerHost). Only the persistent dirs are cached here.
 *
 * Concurrent cold spawns share a single in-flight Promise per dataRoot to
 * avoid an icacls storm; late callers await it then hit the fast path.
 * Failures stay non-fatal (fail-open), matching applyLowIntegrityLabel.
 */
const LOWIL_VERSION = 1

// keyed by marker path so different dataRoots don't block each other
const inFlight = new Map<string, Promise<void>>()

function lowIlHash(dirs: string[]): string {
  const h = createHash('sha256')
  h.update(String(LOWIL_VERSION))
  h.update('\0')
  h.update(dirs.join('\0'))
  return h.digest('hex')
}

function markerValid(markerPath: string, hash: string): boolean {
  try {
    return readFileSync(markerPath, 'utf8').trim() === hash
  } catch {
    return false
  }
}

function writeMarker(markerPath: string, hash: string): void {
  try {
    mkdirSync(dirname(markerPath), { recursive: true })
    writeFileSync(markerPath, hash, 'utf8')
  } catch {
    // non-fatal: fail-open, labels still applied this run
  }
}

export async function ensureLowIlLabels(dirs: string[], dataRoot: string): Promise<void> {
  const markerPath = join(dataRoot, 'agent', '.lowil.stamp')
  const hash = lowIlHash(dirs)

  if (markerValid(markerPath, hash)) {
    appendDiag(dataRoot, { phase: 'sandbox.lowIl', cached: true, parallel: dirs.length })
    return
  }

  const existing = inFlight.get(markerPath)
  if (existing) {
    await existing
    return
  }

  const run = (async () => {
    const t0 = Date.now()
    const results = await Promise.all(
      dirs.map(async (d) => {
        const dt = Date.now()
        const ok = await applyLowIntegrityLabel(dataRoot, d)
        return { dir: d, ok, ms: Date.now() - dt }
      }),
    )
    const elapsed = Date.now() - t0
    const failed = results.filter((r) => !r.ok)
    appendDiag(dataRoot, {
      phase: 'sandbox.lowIl',
      cached: false,
      parallel: dirs.length,
      timingMs: elapsed,
      perDir: results,
      failedCount: failed.length,
      ...(failed.length > 0 ? { failedDirs: failed.map((f) => f.dir) } : {}),
    })
    // Only stamp when every icacls succeeded. applyLowIntegrityLabel is
    // fail-open (never rejects), so a flaky apply that resolves(false) would
    // otherwise be cached as success and skipped on the next cold start —
    // poisoning the cache. Skip the marker so the next cold start retries.
    if (failed.length === 0) {
      writeMarker(markerPath, hash)
    }
  })()

  inFlight.set(markerPath, run)
  try {
    await run
  } finally {
    inFlight.delete(markerPath)
  }
}

/**
 * Slice 1A: host-side tool-call identity for the sandboxed-worker path.
 *
 * The worker sends its own pi `toolCallId` as `callId` (agentWorker /
 * workerPiTools: `const callId = _toolCallId || randomUUID()`), so every
 * host-synthesized row can carry the SAME id the pi stream already used for
 * that call. Copied verbatim — never regenerated, never derived from
 * name/args/order. An empty/invalid `callId` degrades to the legacy
 * markerless row (no field) rather than to a fabricated id, so a degenerate
 * producer can never stamp a shared '' key across unrelated rows.
 *
 * `call.id` (if a caller ever populated one) is left untouched: this only ever
 * ADDS `toolCallId` to the call payload. No queue / ordering changes.
 */
function toolCallIdField(callId: unknown): { toolCallId?: string } | Record<string, never> {
  const id = typeof callId === 'string' ? callId : ''
  return id ? { toolCallId: id } : {}
}

function isToolCancelEnabled(): boolean {
  return process.env['FATIAO_TOOL_CANCEL'] !== '0'
}

// AbortController registry for in-flight bridged tool calls (cancel semantics)
const hostToolControllers = new Map<string, AbortController>()

export function cancelHostToolCall(callId: string): boolean {
  try {
    if (cancelImportJobById(callId)) return true
  } catch { /* fail-open */ }
  const drForDiag = (() => { try { return (process.env['FATIAO_DATA_ROOT'] ?? '') || '' } catch { return '' } })()
  if (!isToolCancelEnabled()) {
    try { if (drForDiag) appendDiag(drForDiag, { phase: 'sandbox.tool_cancel', event: 'tool_cancel', callId: callId.slice(0, 8), ok: false, reason: 'disabled' }) } catch { /* fail-open */ }
    return false
  }
  const c = hostToolControllers.get(callId)
  if (!c) {
    try { if (drForDiag) appendDiag(drForDiag, { phase: 'sandbox.tool_cancel', event: 'tool_cancel', callId: callId.slice(0, 8), ok: false, reason: 'not_found' }) } catch { /* fail-open */ }
    return false
  }
  try {
    c.abort()
  } catch {
    /* ignore */
  }
  try { if (drForDiag) appendDiag(drForDiag, { phase: 'sandbox.tool_cancel', event: 'tool_cancel', callId: callId.slice(0, 8), ok: true }) } catch { /* fail-open */ }
  return true
}

export function applyLowIntegrityLabel(dr: string, dir: string): Promise<boolean> {
  return new Promise((resolve) => {
    try {
      execFile('icacls', [dir, '/T', '/C', '/setintegritylevel', '(OI)(CI)L'], { windowsHide: true }, (err) => {
        if (err) {
          appendDiag(dr, {
            phase: 'sandbox.lowIl',
            ok: false,
            path: dir,
            message: err.message,
          })
          resolve(false)
          return
        }
        resolve(true)
      })
    } catch (err) {
      appendDiag(dr, {
        phase: 'sandbox.lowIl',
        ok: false,
        path: dir,
        message: err instanceof Error ? err.message : String(err),
      })
      resolve(false)
    }
  })
}

/**
 * Host side of one bridged desktop tool_call. Shared by the sandboxed
 * worker JSONL loop (workerHost) so the policy — allowlist, ask_user_question HITL,
 * approval gate, circuit breaker, invocation, vision.capture rewrite,
 * tool_start/tool_end synthesis — exists exactly once.
 */
export function handleHostToolCall(opts: {
  callId: string
  /** api-safe name (mouse_moveTo); converted to registry id via fromApiToolName */
  name: string
  args: unknown
  sessionId: string
  runId: string
  dataRoot: string
  /** true when this host tool bridge can execute subagent tools. Child bridge
   * catalogs stay depth-1: the Agent trio fails closed when false. */
  allowSubagentTools?: boolean
  /** HITL ask_user. Default true (parent + e2e worker). Child RPC sets false. */
  allowAskUser?: boolean
  /** todo / memory / harness. Default true (undefined → execute). Child sets false. */
  allowHostExt?: boolean
  /** true once the run has settled — late replies must be dropped */
  settled: () => boolean
  onEvent: (e: AgentEvent) => void
  reply: (msg: {
    type: 'tool_result'
    callId: string
    ok: boolean
    value?: unknown
    message?: string
  }) => void
}): void {
  const { callId, name, args, sessionId, runId, dataRoot, onEvent, reply } = opts
  // Slice 1A: one identity object, reused by EVERY synthesized start/end below
  // so a row pair can never drift apart. Empty callId → {} (legacy markerless).
  const idField = toolCallIdField(callId)

  // Socket 'data' callbacks lose executeGoal's ALS store — re-enter per call.
  const runBound = <T>(fn: () => Promise<T>): Promise<T> =>
    withAgentSessionId(sessionId, () => withAgentRunId(runId, fn))

  // ── ask_user_question: host-only HITL, not in bridged list ──
  if (name === ASK_USER_QUESTION_TOOL_NAME) {
    if (opts.allowAskUser === false) {
      const msg = `unknown tool: ${name}`
      if (!opts.settled()) {
        reply({ type: 'tool_result', callId, ok: false, message: msg })
      }
      return
    }
    void runBound(async () => {
      try {
        const result = await runWithAskUserContext(sessionId, () =>
          executeAskUserQuestion(args, sessionId),
        )
        const text = result.content?.[0]?.text ?? JSON.stringify(result)
        if (opts.settled()) return
        reply({ type: 'tool_result', callId, ok: true, value: text })
      } catch (err) {
        if (opts.settled()) return
        const errMsg = err instanceof Error ? err.message : String(err)
        reply({ type: 'tool_result', callId, ok: false, message: errMsg })
      }
    })
    return
  }

  // ── Agent trio: parent-only subagent tools (depth-1 guard) ──
  if (
    name === AGENT_TOOL_NAME ||
    name === GET_SUBAGENT_RESULT_TOOL_NAME ||
    name === STEER_SUBAGENT_TOOL_NAME
  ) {
    if (opts.allowSubagentTools !== true) {
      const msg = `unknown tool: ${name}`
      if (!opts.settled()) {
        reply({ type: 'tool_result', callId, ok: false, message: msg })
      }
      return
    }
    void runBound(async () => {
      try {
        const { executeAgent, executeGetResult, executeSteer } = await import(
          '../subagent/subagentTool'
        )
        const exec =
          name === AGENT_TOOL_NAME
            ? executeAgent
            : name === GET_SUBAGENT_RESULT_TOOL_NAME
              ? executeGetResult
              : executeSteer
        const result = await exec(args, sessionId)
        const text = result.content?.[0]?.text ?? JSON.stringify(result)
        if (opts.settled()) return
        reply({ type: 'tool_result', callId, ok: true, value: text })
      } catch (err) {
        if (opts.settled()) return
        const errMsg = err instanceof Error ? err.message : String(err)
        reply({ type: 'tool_result', callId, ok: false, message: errMsg })
      }
    })
    return
  }

  // ── todo / memory / harness: parent-only host-ext (depth-1 guard) ──
  if (isHostExtToolName(name)) {
    if (opts.allowHostExt === false) {
      const msg = `unknown tool: ${name}`
      if (!opts.settled()) {
        reply({ type: 'tool_result', callId, ok: false, message: msg })
      }
      return
    }
    void runBound(async () => {
      try {
        const result = await executeHostExtTool(name, args, { sessionId, dataRoot })
        if (opts.settled()) return
        if (result.ok) {
          reply({ type: 'tool_result', callId, ok: true, value: result.value })
        } else {
          reply({ type: 'tool_result', callId, ok: false, message: result.message })
        }
      } catch (err) {
        if (opts.settled()) return
        const errMsg = err instanceof Error ? err.message : String(err)
        reply({ type: 'tool_result', callId, ok: false, message: errMsg })
      }
    })
    return
  }

  // API-safe names (mouse_moveTo) map to dotted registry ids.
  const registryName = fromApiToolName(name)
  // Slice 2A: host is AUTHORITATIVE for bridged-call categories — one field
  // object reused by every synthesized row below (including the unknown-tool
  // and every error path), so no bridged row can render unclassified.
  // Classified from the RAW bridged name with the registry name as fallback,
  // matching piSession's precedence.
  const catField = traceCategoryField(name, registryName)
  const allowed = new Set(listBridgedToolNames())

  if (!allowed.has(name)) {
    onEvent({
      sessionId,
      runId,
      kind: 'tool_end',
      ts: Date.now(),
      call: { name: registryName, ...idField, ...catField },
      ok: false,
      message: `unknown tool: ${name}`,
    })
    if (!opts.settled()) {
      reply({ type: 'tool_result', callId, ok: false, message: `unknown tool: ${name}` })
    }
    return
  }

  // Host synthesizes tool_start/end with product/registry id
  appendDiag(dataRoot, {
    phase: 'sandbox.hostToolStart',
    sessionId,
    runId,
    tool: registryName,
    callId: callId.slice(0, 8),
  })
  onEvent({
    sessionId,
    runId,
    kind: 'tool_start',
    ts: Date.now(),
    call: { name: registryName, args, ...idField, ...catField },
  })

  // P0.2 circuit breaker: check before invoking.
  const cbCheck = checkCircuit(sessionId, runId, registryName, argsKeyOf(args))
  if (!cbCheck.allowed) {
    if (opts.settled()) return
    onEvent({
      sessionId,
      runId,
      kind: 'tool_end',
      ts: Date.now(),
      call: { name: registryName, ...idField, ...catField },
      ok: false,
      message: cbCheck.message,
    })
    reply({ type: 'tool_result', callId, ok: false, message: cbCheck.message })
    return
  }

  // Register AbortController for cancel semantics (tool execution will check signal)
  const abortController = new AbortController()
  if (isToolCancelEnabled()) {
    hostToolControllers.set(callId, abortController)
  }
  const toolSignal = abortController.signal
  let replied = false
  let pendingResult: { ok: boolean; value?: unknown; message?: string } | null = null
  const safeReply = (r: { ok: boolean; value?: unknown; message?: string }): void => {
    if (replied || opts.settled()) return
    replied = true
    pendingResult = r
    if (r.ok) reply({ type: 'tool_result', callId, ok: true, value: r.value })
    else reply({ type: 'tool_result', callId, ok: false, message: r.message })
  }

  void runBound(async () => {
    try {
      if (toolSignal.aborted) {
        if (opts.settled()) return
        const abortMsg = 'tool cancelled'
        onEvent({
          sessionId,
          runId,
          kind: 'tool_end',
          ts: Date.now(),
          call: { name: registryName, ...idField, ...catField },
          ok: false,
          message: abortMsg,
        })
        safeReply({ ok: false, message: abortMsg })
        return
      }
      // Phase 2: mode-aware gate — denyList already excluded from allowlist.
      const gate = evaluateTool(registryName, getRunApproval(runId) ?? 'ask')
      if (gate === 'deny') {
        if (opts.settled()) return
        const denyMsg = FatiaoErrorMessageZh.E_SANDBOX_DENIED_RO
        onEvent({
          sessionId,
          runId,
          kind: 'tool_end',
          ts: Date.now(),
          call: { name: registryName, ...idField, ...catField },
          ok: false,
          message: denyMsg,
        })
        safeReply({ ok: false, message: denyMsg })
        return
      }
      if (gate === 'ask') {
        const decision = await requestApproval(runId, {
          toolName: registryName,
          args,
          risk: riskForTool(registryName),
        })
        if (decision !== 'approved') {
          if (opts.settled()) return
          onEvent({
            sessionId,
            runId,
            kind: 'tool_end',
            ts: Date.now(),
            call: { name: registryName, ...idField, ...catField },
            ok: false,
            message: `tool approval rejected: ${registryName}`,
          })
          safeReply({ ok: false, message: `tool approval rejected: ${registryName}` })
          return
        }
      }

      // vision.capture writes under dataRoot; rewrite relative file to the
      // session cwd BEFORE invoke (same contract as piTools.ts).
      if (
        registryName === 'vision.capture' &&
        args &&
        typeof (args as { file?: unknown }).file === 'string'
      ) {
        const args2 = args as { file: string }
        args2.file = resolveSessionCaptureFile(args2.file, sessionId, dataRoot)
      }
      toolSignal.throwIfAborted?.()
      const result = isPluginInstanceTool(registryName)
        ? await invokePluginTool(dataRoot, registryName, args, { id: sessionId, runId, signal: toolSignal })
        : await invokeTool(registryName, args, { runId, callId, signal: toolSignal })
      const failMsg = result.ok ? undefined : result.message
      recordResult(sessionId, runId, registryName, result.ok, failMsg, argsKeyOf(args))

      if (opts.settled()) return
      onEvent({
        sessionId,
        runId,
        kind: 'tool_end',
        ts: Date.now(),
        call: { name: registryName, ...idField, ...catField },
        ok: result.ok,
        result: result.ok ? result.value : undefined,
        message: result.ok ? undefined : result.message,
      })

      safeReply(result.ok ? { ok: true, value: result.value } : { ok: false, message: result.message })
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') {
        if (opts.settled()) return
        const abortMsg = 'tool cancelled'
        onEvent({
          sessionId,
          runId,
          kind: 'tool_end',
          ts: Date.now(),
          call: { name: registryName, ...idField, ...catField },
          ok: false,
          message: abortMsg,
        })
        reply({ type: 'tool_result', callId, ok: false, message: abortMsg })
        return
      }
      if ((err as Error)?.message === 'tool cancelled' || toolSignal.aborted) {
        if (opts.settled()) return
        const abortMsg = 'tool cancelled'
        // Avoid double tool_end if already emitted via aborted check above — but safe to emit once
        onEvent({
          sessionId,
          runId,
          kind: 'tool_end',
          ts: Date.now(),
          call: { name: registryName, ...idField, ...catField },
          ok: false,
          message: abortMsg,
        })
        safeReply({ ok: false, message: abortMsg })
        return
      }
      if (opts.settled()) return
      const errMsg = err instanceof Error ? err.message : String(err)
      recordResult(sessionId, runId, registryName, false, errMsg, argsKeyOf(args))
      onEvent({
        sessionId,
        runId,
        kind: 'tool_end',
        ts: Date.now(),
        call: { name: registryName, ...idField, ...catField },
        ok: false,
        message: errMsg,
      })

      safeReply({ ok: false, message: errMsg })
    } finally {
      if (!replied && pendingResult && !opts.settled()) safeReply(pendingResult)
      if (isToolCancelEnabled()) hostToolControllers.delete(callId)
    }
  })
}
