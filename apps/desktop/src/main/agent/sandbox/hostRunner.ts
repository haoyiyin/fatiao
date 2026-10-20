import { execFile } from 'child_process'
import { createHash } from 'crypto'
import { dirname, join } from 'path'
import { mkdirSync, readFileSync, writeFileSync } from 'fs'
import { invokeTool } from '../../tools/registry'
import { fromApiToolName, listBridgedToolNames } from '../piTools'
import { checkCircuit, recordResult, argsKeyOf } from '../toolCircuitBreaker'
import { evaluateTool, resolveSessionCaptureFile, isPluginInstanceTool } from '../bridgePolicy'
import { FatiaoErrorMessageZh } from '@fatiao/shared'
import { appendDiag } from '../agentDiag'
import type { AgentEvent } from '../types'
import { traceCategoryField } from '../traceEvents'
import { invokePluginTool } from '../../pluginRuntime'
import { withAgentSessionId, withAgentRunId } from '../runContext'
import {
  abortable,
  cancelHostToolCall,
  cancelHostToolCallsForRun,
  isHostToolCancelEnabled,
  trackHostToolController,
  untrackHostToolController,
} from './hostToolCancel'

// Re-exported so workerHost (and the toolCancel selfcheck) keep importing the
// cancel surface from the sandbox host module.
export { cancelHostToolCall, cancelHostToolCallsForRun }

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
        const ok = (await ensureLowLabel(dataRoot, d)).ok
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
  return isHostToolCancelEnabled()
}

/**
 * How many entries `icacls /T /C` reported as failed. Locale-tolerant (en + zh
 * Windows wording); a clean run reports 0 and exits 0, which is exactly the case
 * that used to be mistaken for success.
 */
export function icaclsFailedCount(output: string): number {
  const m =
    /Failed processing\s+([0-9]+)/i.exec(output) ?? /处理\s*([0-9]+)\s*个文件时失败/.exec(output)
  return m ? Number(m[1]) : 0
}

/**
 * Does this `icacls <dir>` read-back prove the Low mandatory label is in effect?
 *
 * The label can arrive by INHERITANCE from a parent that was labelled once (e.g. the
 * data root), in which case re-labelling the child fails with `Access is denied`
 * (WRITE_OWNER is only on the owner) while the child is ALREADY Low-labelled and the
 * Low-integrity worker can write there. Judging usability by "did my icacls succeed"
 * therefore reported a working sandbox as broken. Judge by the effective label instead.
 *
 * Locale-tolerant: en `Mandatory Label\Low Mandatory Level`, zh `强制标签\低强制级别`.
 */
export function hasLowMandatoryLabel(icaclsOutput: string): boolean {
  return (
    /Mandatory Label\\+Low Mandatory Level/i.test(icaclsOutput) ||
    /(?:强制标签|完整性标签)[^\r\n]*低(?:强制|完整性)/.test(icaclsOutput)
  )
}

/**
 * Read the effective mandatory label of `dir` (never applies one).
 * `unknown` = icacls itself failed; the caller must treat that as not usable.
 */
export function readLowIntegrityLabel(dir: string): Promise<'low' | 'other' | 'unknown'> {
  return new Promise((resolve) => {
    try {
      execFile('icacls', [dir], { windowsHide: true }, (err, stdout, stderr) => {
        if (err) {
          resolve('unknown')
          return
        }
        const out = String(stdout ?? '') + String(stderr ?? '')
        resolve(hasLowMandatoryLabel(out) ? 'low' : 'other')
      })
    } catch {
      resolve('unknown')
    }
  })
}

/**
 * Make `dir` usable by the Low-integrity worker, judged by the EFFECTIVE label.
 *
 * Two-step on purpose: apply the label, then — if applying was denied — read back
 * what the directory actually carries. A child of an already-labelled parent
 * inherits `(OI)(CI)L`, so re-labelling it fails with `Access is denied` while the
 * worker can write there perfectly well. Only a read-back that does NOT show the
 * Low label is a real failure (and then the run must stop; see workerHost).
 */
export async function ensureLowLabel(
  dr: string,
  dir: string,
  opts: { recursive?: boolean } = {},
): Promise<{ dir: string; ok: boolean }> {
  if (await applyLowIntegrityLabel(dr, dir, opts)) return { dir, ok: true }
  const effective = await readLowIntegrityLabel(dir)
  if (effective === 'low') {
    appendDiag(dr, { phase: 'sandbox.lowIl.inherited', path: dir, ok: true })
    return { dir, ok: true }
  }
  appendDiag(dr, { phase: 'sandbox.lowIl.missing', path: dir, readBack: effective })
  return { dir, ok: false }
}

/**
 * Apply the Low mandatory label to a directory tree.
 *
 * Success is NOT the icacls exit code: `icacls /C` keeps going after an access
 * error and still exits 0 — on a data root the host token has no WRITE_OWNER /
 * SeRelabelPrivilege for, it prints `Access is denied` and reports
 * `Successfully processed 0 files; Failed processing 2 files`, exit code 0.
 * Trusting that wrote `.lowil.stamp` for unlabelled dirs, so every later spawn
 * skipped the relabel and the Low-integrity worker died on EPERM while pi
 * flushed the transcript (#89). Treat a non-empty stderr or `Failed processing N`
 * (N > 0) as failure so the stamp is never poisoned by a lied-about success.
 */
export function applyLowIntegrityLabel(
  dr: string,
  dir: string,
  opts: { recursive?: boolean } = {},
): Promise<boolean> {
  return new Promise((resolve) => {
    try {
      // Recursive by default (a whole tree). Non-recursive is for roots whose
      // inheritance ((OI)(CI)L) already covers everything created later — the
      // shared sessions root — where a recursive pass over GB-scale user data
      // would be slow and fragile (one locked file fails the pass).
      execFile(
        'icacls',
        [dir, ...(opts.recursive === false ? [] : ['/T']), '/C', '/setintegritylevel', '(OI)(CI)L'],
        { windowsHide: true },
        (err, stdout, stderr) => {
          const out = String(stdout ?? '')
          const errOut = String(stderr ?? '')
          const failedCount = icaclsFailedCount(out + errOut)
          const dirty = errOut.trim().length > 0 || failedCount > 0
          if (err || dirty) {
            appendDiag(dr, {
              phase: 'sandbox.lowIl',
              ok: false,
              path: dir,
              ...(err ? { message: err.message, code: (err as NodeJS.ErrnoException).code } : {}),
              ...(dirty
                ? { failedCount, stderr: errOut.trim().slice(0, 400), stdoutTail: out.trim().slice(-200) }
                : {}),
            })
            resolve(false)
            return
          }
          resolve(true)
        },
      )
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
 * bridge gate, circuit breaker, invocation, vision.capture rewrite,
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
  /** HITL ask_user. Default true (parent + e2e worker). Child RPC sets false. */
  allowAskUser?: boolean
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
    trackHostToolController(callId, sessionId, runId, abortController)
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
      // Unknown bridged tools fail closed.
      const gate = evaluateTool(registryName)
      if (gate === 'deny') {
        if (opts.settled()) return
        const denyMsg = FatiaoErrorMessageZh.E_SANDBOX_DENIED_RO
        onEvent({ sessionId, runId, kind: 'tool_end', ts: Date.now(), call: { name: registryName, ...idField, ...catField }, ok: false, message: denyMsg })
        safeReply({ ok: false, message: denyMsg })
        return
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
      const result = await abortable(
        isPluginInstanceTool(registryName)
          ? invokePluginTool(dataRoot, registryName, args, { id: sessionId, runId, signal: toolSignal })
          : invokeTool(registryName, args, { runId, callId, signal: toolSignal }),
        toolSignal,
      )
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
      untrackHostToolController(callId)
    }
  })
}
