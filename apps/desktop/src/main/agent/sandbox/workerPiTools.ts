import type { ExtensionAPI } from '@earendil-works/pi-coding-agent'
import { randomUUID } from 'crypto'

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

  setSender(send: (msg: WorkerToHost) => void): void {
    this._send = send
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
    // Stamp the worker's turn marker (no inbound trust — derived from session
    // event state). Old host frames without the marker stay compatible.
    this._send({
      type: 'tool_call',
      callId,
      name,
      args,
      ...(m ? { turnId: m.turnId, turnSeq: m.turnSeq } : {}),
    })
    try {
      return await this.waitResult(callId, signal, timeoutMs)
    } finally {
      this.pendingToolName.delete(callId)
    }
  }

  waitResult(
    callId: string,
    signal?: AbortSignal,
    timeoutMs = 120_000,
  ): Promise<{ ok: boolean; value?: unknown; message?: string }> {
    return new Promise((resolve, reject) => {
      const startedAt = Date.now()
      const timer = setTimeout(() => {
        const elapsedMs = Date.now() - startedAt
        this.pending.delete(callId)
        // E: timeout diag (fail-open)
        try {
          const dr = process.env['FATIAO_DATA_ROOT'] ?? ''
          if (dr) {
            const { appendDiag: ad } = require('../agentDiag') as typeof import('../agentDiag')
            ad(dr, { phase: 'sandbox.tool_timeout', event: 'tool_timeout', callId: callId.slice(0, 8), elapsedMs, timeoutMs })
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
    const entry = this.pending.get(callId)
    if (!entry) {
      // Late result after timeout/abort — record diag for observability ("white run" frequency)
      try {
        const dr = process.env['FATIAO_DATA_ROOT'] ?? ''
        if (dr) {
          // eslint-disable-next-line @typescript-eslint/no-require-imports
          const { appendDiag: ad } = require('../agentDiag') as typeof import('../agentDiag')
          const toolName = this.pendingToolName.get(callId)
          this.pendingToolName.delete(callId)
          ad(dr, {
            phase: 'sandbox.late_tool_result',
            event: 'late_tool_result',
            callId: callId.slice(0, 8),
            ...(toolName ? { tool: toolName } : {}),
            elapsedMs: 0,
            ok: result.ok,
          })
        } else {
          this.pendingToolName.delete(callId)
        }
      } catch {
        /* diag must not throw */
        try { this.pendingToolName.delete(callId) } catch {}
      }
      return
    }
    this.pending.delete(callId)
    this.pendingToolName.delete(callId)
    // E: fill elapsedMs from entry.startedAt for success path observability (not emitted, but available for future diag)
    entry.resolve(result)
  }

  rejectAll(reason: string): void {
    for (const [, entry] of this.pending) {
      clearTimeout(entry.timer)
      entry.reject(new Error(reason))
    }
    this.pending.clear()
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
