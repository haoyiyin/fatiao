import type { ExtensionAPI } from '@earendil-works/pi-coding-agent'
import { randomUUID } from 'crypto'
// Static import, NOT a runtime require(): the worker is its own bundle
// (electron.vite.worker.config.ts, noExternal), so a source-relative
// `require('../agentDiag')` survives into out/main/agentWorker.js as a dangling
// reference and breaks packaged boot. appendDiag is stateless + fail-open, so
// inlining it into the worker bundle is behavior-preserving.
import { appendDiag } from '../agentDiag'

type DefineTool = typeof import("@earendil-works/pi-coding-agent")["defineTool"];

// Phase 1 peel: pi is ESM-only (require() throws ERR_REQUIRE_ESM). Preload at
// module init so createWorkerToolsExtension stays sync — extension factories
// must remain sync for pi's extensionFactories contract.
let defineToolImpl: DefineTool | null = null;
void import("@earendil-works/pi-coding-agent").then((m) => {
  defineToolImpl = m.defineTool;
});

function getDefineTool(): DefineTool {
  if (!defineToolImpl) {
    throw new Error(
      "pi-coding-agent not loaded yet — createWorkerToolsExtension ran before module init",
    );
  }
  return defineToolImpl;
}
import type { WorkerToHost } from './protocol'

function isToolCancelEnabled(): boolean {
  return process.env['FATIAO_TOOL_CANCEL'] !== '0'
}

let nextBridgeId = 1

export class PendingToolBridge {
  private pending = new Map<
    string,
    {
      resolve: (result: { ok: boolean; value?: unknown; message?: string }) => void
      reject: (err: Error) => void
      timer: ReturnType<typeof setTimeout>
      startedAt: number
    }
  >()

  private _send: ((msg: WorkerToHost) => void) | null = null
  /**
   * Resolver for the CURRENT turn marker (worker-generated from session event
   * state — bumped on pi turn_start, never read from any inbound message).
   * Set by the worker once; attached to every bridged tool_call frame so the
   * host can correlate its synthesized tool_start/tool_end to the right turn.
   * Returns null before the first turn_start (no marker yet).
   */
  private _turnResolver: (() => { turnId: string; turnSeq: number } | null) | null = null
  private pendingToolName = new Map<string, string>()
  readonly bridgeId: number = nextBridgeId++
  /** callId → bridgeId at call time, for mismatch diag on result */
  private callBridgeId = new Map<string, number>()
  private earlyResults = new Map<string, { ok: boolean; value?: unknown; message?: string }>()

  setSender(send: (msg: WorkerToHost) => void): void {
    this._send = send
  }

  clearSender(): void {
    this._send = null
  }

  /** Attach the worker's live turn-identity resolver (see _turnResolver). */
  setTurnResolver(fn: () => { turnId: string; turnSeq: number } | null): void {
    this._turnResolver = fn
  }

  async requestTool(
    name: string,
    args: unknown,
    callId: string,
    signal?: AbortSignal,
    timeoutMs = 120_000,
  ): Promise<{ ok: boolean; value?: unknown; message?: string }> {
    if (!this._send) throw new Error('Bridge sender not set')
    const m = this._turnResolver?.() ?? null
    this.pendingToolName.set(callId, name)
    this.callBridgeId.set(callId, this.bridgeId)
    // Register waiter BEFORE _send so a host result arriving synchronously is not dropped.
    const waiter = this.waitResult(callId, signal, timeoutMs)
    // Stamp the worker's turn marker (no inbound trust — derived from session
    // event state). Old host frames without the marker stay compatible.
    this._send({
      type: 'tool_call',
      callId,
      name,
      args,
      ...(m ? { turnId: m.turnId, turnSeq: m.turnSeq } : {}),
    } as WorkerToHost & { bridgeId?: number } & Record<string, unknown>)
    // Attach bridgeId as extra field — host forwards it back via tool_result for mismatch check
    // (protocol has no bridgeId field, so we piggyback via extra property; parseLine preserves it)
    try {
      const dr0 = process.env['FATIAO_DATA_ROOT'] ?? ''
      const diag = { phase: 'sandbox.bridge_call', callId: callId.slice(0, 8), tool: name, bridgeId: this.bridgeId } as Record<string, unknown>
      if (dr0) { appendDiag(dr0, diag) }
      else { try { process.stderr.write(`[diag sandbox.bridge_call] ${JSON.stringify(diag)}\n`) } catch {} }
    } catch {}
    // Also send bridgeId inside the wire message by re-sending with bridgeId if host supports it
    // Minimal: publish diag only; wire-level mismatch uses callBridgeId map on resolve side
    try {
      return await waiter
    } finally {
      this.pendingToolName.delete(callId)
    }
  }

  waitResult(
    callId: string,
    signal?: AbortSignal,
    timeoutMs = 120_000,
  ): Promise<{ ok: boolean; value?: unknown; message?: string }> {
    if (this.earlyResults.has(callId)) {
      const buffered = this.earlyResults.get(callId)!
      this.earlyResults.delete(callId)
      return Promise.resolve(buffered)
    }
    return new Promise((resolve, reject) => {
      const startedAt = Date.now()
      const timer = setTimeout(() => {
        const elapsedMs = Date.now() - startedAt
        this.pending.delete(callId)
        // E: timeout diag (fail-open)
        try {
          const dr = process.env['FATIAO_DATA_ROOT'] ?? ''
          if (dr) {
            appendDiag(dr, { phase: 'sandbox.tool_timeout', event: 'tool_timeout', callId: callId.slice(0, 8), elapsedMs, timeoutMs })
          }
        } catch { /* fail-open */ }
        if (isToolCancelEnabled()) {
          try {
            this._send?.({ type: 'tool_cancel', callId, reason: 'timeout' })
          } catch {
            /* fire-and-forget */
          }
        }
        reject(new Error(`Tool call ${callId} timed out`))
      }, timeoutMs)

      const onAbort = () => {
        clearTimeout(timer)
        this.pending.delete(callId)
        // keep pendingToolName for late_tool_result diag (cleared there)
        if (isToolCancelEnabled()) {
          try {
            this._send?.({ type: 'tool_cancel', callId, reason: 'abort' })
          } catch {
            /* fire-and-forget */
          }
        }
        reject(new Error('Aborted'))
      }
      signal?.addEventListener('abort', onAbort, { once: true })

      this.pending.set(callId, {
        resolve: (result) => {
          clearTimeout(timer)
          signal?.removeEventListener('abort', onAbort)
          resolve(result)
        },
        reject: (err) => {
          clearTimeout(timer)
          signal?.removeEventListener('abort', onAbort)
          reject(err)
        },
        timer,
        startedAt,
      })
    })
  }

  resolveResult(callId: string, result: { ok: boolean; value?: unknown; message?: string }): void {
    // bridge mismatch check: if bridge was recreated since this call was issued, the result lands on wrong instance
    const expectedBridgeId = this.callBridgeId.get(callId)
    if (expectedBridgeId !== undefined && expectedBridgeId !== this.bridgeId) {
      try {
        const dr = process.env['FATIAO_DATA_ROOT'] ?? ''
        const diag = { phase: 'sandbox.bridge_mismatch', callId: callId.slice(0, 8), expectedBridgeId, currentBridgeId: this.bridgeId, ok: result.ok } as Record<string, unknown>
        if (dr) { appendDiag(dr, diag) }
        else { try { process.stderr.write(`[diag sandbox.bridge_mismatch] ${JSON.stringify(diag)}\n`) } catch {} }
      } catch {}
    }
    this.callBridgeId.delete(callId)
    const entry = this.pending.get(callId)
    if (entry) {
      this.pending.delete(callId)
      this.pendingToolName.delete(callId)
      this.callBridgeId.delete(callId)
      // E: fill elapsedMs from entry.startedAt for success path observability (not emitted, but available for future diag)
      entry.resolve(result)
      return
    }
    // No waiter — buffer for later waitResult and record late_tool_result diag (fail-open, must not throw).
    // Duplicate resolve for already-buffered id: overwrite, no throw.
    try {
      const dr = process.env['FATIAO_DATA_ROOT'] ?? ''
      const toolName = this.pendingToolName.get(callId)
      this.pendingToolName.delete(callId)
      const diag2 = {
        phase: 'sandbox.late_tool_result',
        event: 'late_tool_result',
        callId: callId.slice(0, 8),
        ...(toolName ? { tool: toolName } : {}),
        elapsedMs: 0,
        ok: result.ok,
      } as Record<string, unknown>
      if (dr) { appendDiag(dr, diag2) }
      else { try { process.stderr.write(`[diag sandbox.late_tool_result] ${JSON.stringify(diag2)}\n`) } catch {} }
    } catch {
      /* diag must not throw */
      try { this.pendingToolName.delete(callId) } catch {}
      try { this.callBridgeId.delete(callId) } catch {}
    }
    try {
      this.earlyResults.set(callId, result)
    } catch {}
  }

  rejectAll(reason: string): void {
    for (const [, entry] of this.pending) {
      clearTimeout(entry.timer)
      entry.reject(new Error(reason))
    }
    this.pending.clear()
    this.earlyResults.clear()
    this.pendingToolName.clear()
    this.callBridgeId.clear()
  }
}

/**
 * Create a pi extension factory that registers bridged tools.
 *
 * Each tool's execute sends a `tool_call` message to the host via the bridge
 * and waits for a `tool_result` response. Host synthesizes tool_start/tool_end
 * events — worker does NOT emit them from session.subscribe.
 */
export function resolvePerToolTimeout(name: string, toolTimeouts: Record<string, number> | undefined, fallbackMs = 120_000): number {
  const v = toolTimeouts?.[name]
  return typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : fallbackMs
}

export function createWorkerToolsExtension(
  toolNames: string[],
  bridge: PendingToolBridge,
  toolParameters: Record<string, unknown>,
  toolDescriptions?: Record<string, string>,
  toolTimeouts?: Record<string, number>,
): (pi: ExtensionAPI) => void {
  return (pi: ExtensionAPI): void => {
    for (const name of toolNames) {
      const params = toolParameters[name]
      if (!params) {
        throw new Error(`No toolParameters for tool: ${name}`)
      }
      const description = toolDescriptions?.[name] ?? `Fatiao tool: ${name}`

      pi.registerTool(
        getDefineTool()({
          name,
          label: name,
          description,
          parameters: params as any,
          async execute(_toolCallId, params, signal) {
            const callId = _toolCallId || randomUUID()
            const timeoutMs = resolvePerToolTimeout(name, toolTimeouts)
            const result = await bridge.requestTool(name, params, callId, signal, timeoutMs)
            if (!result.ok) {
              throw new Error(result.message || 'tool failed')
            }
            const text =
              result.value !== undefined ? JSON.stringify(result.value) : 'ok'
            return {
              content: [{ type: 'text' as const, text }],
              details: result.value,
            }
          },
        }),
      )
    }
  }
}
