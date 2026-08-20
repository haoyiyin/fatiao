/**
 * Slice 6 — reusable live RPC child session.
 *
 * Stands up a single pi RPC child (spawnRpcChild) that stays alive across
 * steer/abort/done. Unlike the parent one-shot run loop in rpcHost.ts, the
 * JSONL loop does NOT finish/kill on `agent_settled`: the child keeps running until the caller
 * calls abort/dispose or the done teardown path runs. Product `runChildSession`
 * (no extensionFactories) uses this as the subagent transport.
 *
 * cycle-safety: this file must not import childSession as a value. The handle
 * type is duplicated locally to keep runtime graph acyclic (type-only import
 * would also be erased, but duplication keeps the boundary explicit).
 */
import { randomUUID } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'

import { encodeLine, parseLine, isResponse } from './protocol'
import { spawnRpcChild, terminateIo } from './rpcSpawn'
import { appendDiag } from '../agentDiag'

export type RpcSessionHandle = {
  abort: () => Promise<void>
  dispose: () => void
  steer: (message: string) => Promise<void>
  done: Promise<{ ok: boolean; text: string; error?: string }>
}

export type RpcSessionOpts = {
  agentId: string
  prompt: string
  name: string
  sessionCwd: string
  parentSessionId: string
  parentRunId: string
  dataRoot: string
  sandbox: boolean
  modelOverride?: { providerId: string; modelId: string }
  signal: AbortSignal
  onTextDelta: (delta: string) => void
  onToolActivity: (toolName: string | undefined) => void
}

/** get_state liveness gate timeout (same as rpcHost). Sandboxed jiti + restricted-token cold start can exceed 30s. */
const STATE_PROBE_TIMEOUT_MS = 60000
/** Grace between SIGTERM and SIGKILL during teardown (same as rpcHost). */
const KILL_GRACE_MS = 3000

type DoneResult = { ok: boolean; text: string; error?: string }

export async function spawnRpcSession(opts: RpcSessionOpts): Promise<RpcSessionHandle> {
  const cwd = join(opts.sessionCwd, 'pi-subagents', opts.agentId)
  mkdirSync(cwd, { recursive: true })

  // Bridge sink: surface tool activity, DROP every AgentEvent so nothing hits
  // the parent chat stream. Approval HITL uses beginApprovalRunContext emit,
  // not this sink.
  const sink = (e: unknown): void => {
    const evt = e as { kind?: string; call?: { name?: string } }
    if (evt.kind === 'tool_start') {
      try {
        opts.onToolActivity(evt.call?.name)
      } catch {
        /* caller handler must not break the bridge */
      }
      return
    }
    if (evt.kind === 'tool_end') {
      try {
        opts.onToolActivity(undefined)
      } catch {
        /* caller handler must not break the bridge */
      }
    }
    // all other AgentEvents dropped by design
  }

  const spawned = await spawnRpcChild({
    catalog: 'child',
    cwd,
    runId: opts.parentRunId,
    wrapRunId: opts.agentId,
    sandbox: opts.sandbox,
    sessionId: opts.parentSessionId,
    dataRoot: opts.dataRoot,
    modelOverride: opts.modelOverride,
    signal: opts.signal,
    onEvent: sink,
  })
  if (!spawned.ok) {
    throw new Error(spawned.message)
  }

  const child = spawned.child
  const io = child.io

  // response router: id → waiter
  const pending = new Map<string, { resolve: (data: unknown) => void; reject: (err: Error) => void }>()
  let stderrTail = ''
  let fullText = ''
  let settled = false
  let lastStopReason: string | undefined
  let lastErrorMessage: string | undefined
  let stdinOpen = true
  let aborting = false
  let preflightError: string | null = null

  let resolveDone!: (r: DoneResult) => void
  const done: Promise<DoneResult> = new Promise((r) => {
    resolveDone = r
  })
  const finishDone = (r: DoneResult): void => {
    if (settled) return
    settled = true
    for (const w of pending.values()) w.reject(new Error(r.error ?? 'pi rpc session terminated'))
    pending.clear()
    resolveDone(r)
  }

  const send = (obj: Record<string, unknown>): boolean => {
    if (!io.isStdinWritable()) {
      stdinOpen = false
      return false
    }
    const wrote = io.writeStdin(encodeLine(obj))
    if (!wrote) stdinOpen = false
    return wrote
  }

  const waitResponse = (id: string, timeoutMs: number): Promise<unknown> =>
    new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id)
        reject(new Error(`pi rpc: no response for ${id} within ${timeoutMs}ms`))
      }, timeoutMs)
      pending.set(id, {
        resolve: (v) => {
          clearTimeout(timer)
          resolve(v)
        },
        reject: (e) => {
          clearTimeout(timer)
          reject(e)
        },
      })
    })

  const fail = (error: string): void => {
    finishDone({ ok: false, text: fullText, error })
  }

  const routeLine = (line: string): void => {
    const frame = parseLine(line)
    if (!frame || typeof frame !== 'object') return
    const f = frame as { type?: unknown; id?: unknown; success?: unknown; error?: unknown }
    if (isResponse(frame) && typeof f.id === 'string') {
      const waiter = pending.get(f.id)
      if (waiter) {
        pending.delete(f.id)
        if (f.success === true) waiter.resolve((f as { data?: unknown }).data)
        else waiter.reject(new Error(String(f.error ?? 'pi rpc command failed')))
        return
      }
    }
    // Event frame (not a matched response). Map text/tool activity only.
    if (f.type === 'message_update') {
      const ame = (f as { assistantMessageEvent?: { type?: string; delta?: string } }).assistantMessageEvent
      if (ame?.type === 'text_delta' && typeof ame.delta === 'string') {
        fullText += ame.delta
        try {
          opts.onTextDelta(ame.delta)
        } catch {
          /* caller handler must not break the bridge */
        }
      }
      return
    }
    if (f.type === 'thinking_delta') {
      return
    }
    if (f.type === 'tool_execution_start') {
      try {
        opts.onToolActivity((f as { toolName?: string }).toolName)
      } catch {
        /* caller handler must not break the bridge */
      }
      return
    }
    if (f.type === 'tool_execution_end') {
      try {
        opts.onToolActivity(undefined)
      } catch {
        /* caller handler must not break the bridge */
      }
      return
    }
    const raw = f as {
      type?: unknown
      message?: { role?: string; stopReason?: string; errorMessage?: string }
    }
    if (raw.type === 'message_end' && raw.message?.role === 'assistant') {
      if (raw.message.stopReason) lastStopReason = raw.message.stopReason
      if (raw.message.errorMessage) lastErrorMessage = raw.message.errorMessage
      return
    }
    if (f.type === 'agent_settled') {
      // Do NOT kill here: the child stays alive for steer/abort/dispose.
      if (aborting || lastStopReason === 'aborted') {
        finishDone({ ok: false, text: fullText, error: 'cancelled' })
      } else if (lastStopReason === 'error') {
        finishDone({ ok: false, text: fullText, error: lastErrorMessage || 'model error' })
      } else {
        finishDone({ ok: true, text: fullText })
      }
    }
  }

  // LF-only manual scan — do NOT use node:readline (U+2028/U+2029 split risk).
  let stdoutBuf = ''
  io.onStdout((chunk: Buffer) => {
    stdoutBuf += chunk.toString('utf8')
    let nl: number
    while ((nl = stdoutBuf.indexOf('\n')) !== -1) {
      let line = stdoutBuf.slice(0, nl)
      if (line.endsWith('\r')) line = line.slice(0, -1)
      stdoutBuf = stdoutBuf.slice(nl + 1)
      routeLine(line)
    }
  })
  io.onStderr((chunk: Buffer) => {
    stderrTail = (stderrTail + chunk.toString()).slice(-2000)
  })
  io.onError((err) => {
    if (aborting) {
      finishDone({ ok: false, text: fullText, error: preflightError ?? 'cancelled' })
      return
    }
    fail(`spawn failed: ${err.message}`)
  })
  io.onExit((code, signal) => {
    if (settled) return
    if (aborting) {
      finishDone({ ok: false, text: fullText, error: preflightError ?? 'cancelled' })
      return
    }
    const tail = stderrTail.trim()
    fail(`pi rpc exited code=${code} signal=${signal ?? 'none'}${tail ? `: ${tail}` : ''}`)
  })

  const abortChild = async (): Promise<void> => {
    aborting = true
    if (io.isStdinWritable()) {
      const id = `abort-${randomUUID()}`
      if (send({ type: 'abort', id })) {
        try {
          await waitResponse(id, 3000)
        } catch {
          /* best-effort */
        }
      }
    }
    await terminateIo(io, KILL_GRACE_MS, child.isExited, child.killFinal)
  }

  const abort = async (): Promise<void> => {
    await abortChild()
    finishDone({ ok: false, text: fullText, error: preflightError ?? 'cancelled' })
  }

  const onAbort = (): void => {
    void abort()
  }
  if (opts.signal.aborted) {
    onAbort()
  } else {
    opts.signal.addEventListener('abort', onAbort, { once: true })
  }

  // Startup sequence: liveness gate → tools ready → optional set_model → prompt.
  void (async (): Promise<void> => {
    try {
      const probeId = `probe-${randomUUID()}`
      if (!send({ type: 'get_state', id: probeId })) {
        throw new Error('pi rpc child exited before accepting get_state')
      }
      const data = await waitResponse(probeId, STATE_PROBE_TIMEOUT_MS)
      if (!data || typeof data !== 'object' || (data as { model?: unknown }).model === undefined) {
        throw new Error('pi rpc get_state returned no model info')
      }

      if (opts.signal.aborted) throw new Error('aborted')

      if (child.waitToolsReady) await child.waitToolsReady(20000)
      if (opts.signal.aborted) throw new Error('aborted')

      if (opts.modelOverride) {
        const setId = `setmodel-${opts.agentId}`
        if (!send({
          type: 'set_model',
          id: setId,
          provider: opts.modelOverride.providerId,
          modelId: opts.modelOverride.modelId,
        })) {
          throw new Error('pi rpc child stdin closed before set_model')
        }
        await waitResponse(setId, 8000)
      }

      const promptMessage = `Working directory: ${cwd}
Parent workspace (read via relative paths if needed): ${opts.sessionCwd}

${opts.prompt}`
      const promptId = `prompt-${opts.agentId}`
      if (!send({ type: 'prompt', id: promptId, message: promptMessage })) {
        throw new Error('pi rpc child stdin closed before prompt')
      }

      // Race prompt response vs settled vs abort (prompt success:false must
      // not hang until agent_settled). pi 0.84.2 ACKs prompt only after the
      // first LLM round-trip, so a slow model can miss the 10s window — that
      // is NOT a failure; keep waiting on done. Only success:false aborts.
      const promptStart = Date.now()
      let promptFailed: Error | null = null
      const promptWait = waitResponse(promptId, 10000).then(
        () => {
          appendDiag(opts.dataRoot, {
            phase: 'prompt_ack',
            sessionId: opts.parentSessionId,
            runId: opts.parentRunId,
            durationMs: Date.now() - promptStart,
          })
        },
        (err: Error) => {
          if (/pi rpc: no response for/.test(err.message)) {
            appendDiag(opts.dataRoot, {
              phase: 'prompt_ack_timeout',
              sessionId: opts.parentSessionId,
              runId: opts.parentRunId,
              durationMs: Date.now() - promptStart,
            })
            // Swallow: ACK just arrived late, run continues via done.
          } else {
            promptFailed = err
          }
        },
      )
      await Promise.race([
        promptWait,
        done.then(() => {
          promptFailed = null
        }),
      ])
      await new Promise((r) => setTimeout(r, 0))
      if (promptFailed) throw promptFailed
    } catch (err) {
      // set_model / prompt preflight failure aborts THIS child only — do not
      // re-prompt. Abort the child process, then surface the error on done.
      preflightError = err instanceof Error ? err.message : String(err)
      await abortChild()
      finishDone({ ok: false, text: fullText, error: preflightError })
    }
  })()

  const dispose = (): void => {
    if (!settled) {
      void abort()
    } else {
      void terminateIo(io, KILL_GRACE_MS, child.isExited, child.killFinal)
    }
    child.disposeSpawn()
  }

  const steer = async (message: string): Promise<void> => {
    if (settled) throw new Error('pi rpc session already settled')
    if (!stdinOpen || !io.isStdinWritable()) {
      throw new Error('pi rpc child stdin closed')
    }
    const id = `steer-${randomUUID()}`
    if (!send({ type: 'steer', id, message })) {
      throw new Error('pi rpc child stdin closed')
    }
    await waitResponse(id, 8000)
  }

  return {
    abort,
    dispose,
    steer,
    done,
  }
}
