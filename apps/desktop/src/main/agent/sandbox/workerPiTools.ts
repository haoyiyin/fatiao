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

export class PendingToolBridge {
  private pending = new Map<
    string,
    {
      resolve: (result: { ok: boolean; value?: unknown; message?: string }) => void
      reject: (err: Error) => void
      timer: ReturnType<typeof setTimeout>
    }
  >()

  private _send: ((msg: WorkerToHost) => void) | null = null

  setSender(send: (msg: WorkerToHost) => void): void {
    this._send = send
  }

  async requestTool(
    name: string,
    args: unknown,
    callId: string,
    signal?: AbortSignal,
    timeoutMs = 120_000,
  ): Promise<{ ok: boolean; value?: unknown; message?: string }> {
    if (!this._send) throw new Error('Bridge sender not set')
    this._send({ type: 'tool_call', callId, name, args })
    return this.waitResult(callId, signal, timeoutMs)
  }

  waitResult(
    callId: string,
    signal?: AbortSignal,
    timeoutMs = 120_000,
  ): Promise<{ ok: boolean; value?: unknown; message?: string }> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(callId)
        reject(new Error(`Tool call ${callId} timed out`))
      }, timeoutMs)

      const onAbort = () => {
        clearTimeout(timer)
        this.pending.delete(callId)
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
      })
    })
  }

  resolveResult(callId: string, result: { ok: boolean; value?: unknown; message?: string }): void {
    const entry = this.pending.get(callId)
    if (!entry) return
    this.pending.delete(callId)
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
export function createWorkerToolsExtension(
  toolNames: string[],
  bridge: PendingToolBridge,
  toolParameters: Record<string, unknown>,
  toolDescriptions?: Record<string, string>,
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
            const result = await bridge.requestTool(name, params, callId, signal)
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
