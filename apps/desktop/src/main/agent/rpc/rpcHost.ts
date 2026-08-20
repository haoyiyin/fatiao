// Slice 3 — Fatiao spawns the pi RPC child itself; official RpcClient.start()
// is unused (hardcoded `spawn("node")` cannot take the restricted token, and
// ELECTRON_RUN_AS_NODE pins our process.execPath as the node runtime).
// JSONL framing (encodeLine/parseLine/isResponse) is first-class here, not a
// legacy fallback. get_state gates liveness, events stream until
// agent_settled / exit / abort.
//
// Slice 4a — every parent run pools one live child per sessionId
// (parentRpcPool), sandboxed and unsandboxed alike: a healthy same-identity
// child is reused on the next run, skipping spawn + tool bridge +
// get_state cold start; abort or child death disposes instead of releasing.
// Spawn (cli.js --mode rpc) lives in parentRpcPool spawnFresh; still no
// RpcClient.start / createAgentSession.
// Command map from 0.84.2 rpc-client.d.ts: prompt, get_state, set_model.
//
// Slice 4 — sandbox:true wraps the same child with Fatiao OS isolation:
// rpcSandboxHook preload (fail-closed), egress proxy allowlist, low-IL labels
// on win32, restricted-token spawn + job object. Both child shapes share one
// run loop (attachAndRun) over the RpcChildIo adapter. Spawn/bridge/egress
// policy lives in rpcSpawn.ts; this file owns the run loop only.
//
// Probe findings baked in (0.80.10 AND 0.84.2 — see __probe__/README.md):
// - No ready/negotiate_protocol/maxFrameBytes handshake — the get_state
//   round-trip IS the liveness gate. PROBE: re-run the probe before assuming
//   a handshake after any pi upgrade.
// - -ne (--no-extensions) required: broken user-profile extensions exit(1)
//   before rpc mode starts.
// - cwd = sessionCwd so pi-sessions land under the project bucket.
// - PI_CODING_AGENT_DIR = dataRoot/agent (D5) isolates auth/models/tools
//   from the host profile.
import { randomUUID } from 'node:crypto'
import type { AgentSessionEvent } from '@earendil-works/pi-coding-agent'
// JsonAgentSessionEvent is ToJsonEvent<AgentSessionEvent>; pi 0.84.2 publish
// re-exports it via a `.ts` subpath that TS 5.9 bundler cannot resolve
// (dist/modes/index.d.ts → "./json-event.ts"). Use AgentSessionEvent as
// the structural alias until upstream fixes the declaration map.
type JsonAgentSessionEvent = AgentSessionEvent
import { resolveSessionCwd } from '../../session/store'
import { resolveLlmDataRoot } from '../llmConfig'
import { appendDiag } from '../agentDiag'
import type { AgentEvent } from '../types'
import { encodeLine, parseLine, isResponse } from './protocol'
import type { RpcChildIo } from './rpcSpawn'
import { get, release, dispose } from './parentRpcPool'
import { createRpcMemoryLearn } from './rpcMemoryLearn'
import { createRpcHostCards } from './rpcHostCards'
import { fromApiToolName, listBridgedToolNames, toApiToolName } from '../piTools'
import { ASK_USER_QUESTION_TOOL_NAME } from '../askUserTool'
import { isSubagentToolName } from '../subagent/types'
import { isHostExtToolName } from './rpcHostExt'

export type RpcRunOpts = {
  sessionId: string
  runId: string
  goal: string
  signal: AbortSignal
  /** AgentEvent-like frames forwarded as-is (events, extension_ui_request, …). */
  onEvent: (event: unknown) => void
  modelOverride?: { providerId: string; modelId: string }
  permissionMode?: unknown
  editLastUser?: boolean
  kbs?: Array<{ id: string; name: string }>
  /** Wrap the child in Fatiao OS isolation (restricted token + egress + hook). */
  sandbox?: boolean
}

export type RpcRunResult = {
  ok: boolean
  message?: string
  stopReason?: string
  errorMessage?: string
}

/** get_state liveness gate timeout. Sandboxed jiti + restricted-token cold start can exceed 30s. */
const STATE_PROBE_TIMEOUT_MS = 60000

// Translate pi frames to Fatiao AgentEvent: skip host-bridged + HITL/host-ext
// frames (hostRunner already synthesizes them or they early-return); map
// leftover builtin names (read/bash/edit/write/grep/find/ls) via fromApiToolName.
function shouldSkipPiToolFrame(name: string): boolean {
  if (!name) return false
  if (name === ASK_USER_QUESTION_TOOL_NAME) return true
  if (isSubagentToolName(name)) return true
  if (isHostExtToolName(name)) return true
  const bridged = listBridgedToolNames()
  if (bridged.includes(name)) return true
  const dotted = fromApiToolName(name)
  if (bridged.includes(dotted) || bridged.includes(toApiToolName(dotted))) return true
  return false
}

function toAgentEvent(sessionId: string, runId: string, evt: JsonAgentSessionEvent): AgentEvent | null {
  if (evt.type === 'message_update') {
    const ame = evt.assistantMessageEvent as { type?: string; delta?: string } | undefined
    if (ame?.type === 'text_delta' && typeof ame.delta === 'string' && ame.delta) {
      return { sessionId, runId, kind: 'assistant_text', ts: Date.now(), text: ame.delta }
    }
    if (ame?.type === 'thinking_delta' && typeof ame.delta === 'string' && ame.delta) {
      return { sessionId, runId, kind: 'assistant_thinking', ts: Date.now(), text: ame.delta }
    }
    return null
  }
  if (evt.type === 'tool_execution_start' || evt.type === 'tool_execution_end') {
    if (shouldSkipPiToolFrame(evt.toolName)) return null
    if (evt.type === 'tool_execution_start') {
      return {
        sessionId,
        runId,
        kind: 'tool_start',
        ts: Date.now(),
        call: { name: fromApiToolName(evt.toolName), args: evt.args },
      }
    }
    return {
      sessionId,
      runId,
      kind: 'tool_end',
      ts: Date.now(),
      call: { name: fromApiToolName(evt.toolName) },
      ok: !evt.isError,
      result: evt.result,
      message: evt.isError ? String(evt.result) : undefined,
    }
  }
  return null
}

/**
 * Run one pi RPC turn over first-class JSONL. All runs go through
 * parentRpcPool: a live healthy child with the same identity (sandbox flag
 * included) is reused, skipping spawn + tool bridge + get_state cold start;
 * abort or child death disposes instead of releasing.
 */
export async function runViaRpc(opts: RpcRunOpts): Promise<RpcRunResult> {
  const dataRoot = resolveLlmDataRoot()
  const cwd = resolveSessionCwd(opts.sessionId, dataRoot)

  const got = await get({
    sessionId: opts.sessionId,
    runId: opts.runId,
    cwd,
    sandbox: opts.sandbox === true,
    dataRoot,
    kbs: opts.kbs,
    modelOverride: opts.modelOverride,
    onEvent: opts.onEvent,
    signal: opts.signal,
  })
  if (!got.ok) return { ok: false, message: got.message }

  const child = got.child
  // Rebind the bridge to this run even on first attach — one code path for
  // spawn-time and pooled reuse.
  child.bindRun?.({
    runId: opts.runId,
    onEvent: opts.onEvent,
    signal: opts.signal,
  })
  try {
    const result = await attachAndRun(child.io, opts, child.waitToolsReady)
    const dead = child.isExited() || !child.io.isStdinWritable()
    const abortish =
      opts.signal.aborted || result.stopReason === 'aborted' || result.stopReason === 'aborting'
    // Abort / handshake miss leave a bad child. Settled model error (stopReason
    // error after agent_settled) is a healthy child — release like success.
    const handshakeMiss = result.ok === false && result.stopReason !== 'error'
    if (dead || abortish || handshakeMiss) await dispose(opts.sessionId)
    else release(opts.sessionId)
    return result
  } catch (e) {
    await dispose(opts.sessionId)
    throw e
  }
}

/**
 * Shared run loop for both child shapes: get_state gate → optional set_model
 * → prompt → events until agent_settled / exit / abort.
 */
function attachAndRun(
  io: RpcChildIo,
  opts: RpcRunOpts,
  waitToolsReady?: (ms?: number) => Promise<void>,
): Promise<RpcRunResult> {
  // response router: id → waiter; unmatched responses forwarded like events
  const pending = new Map<string, { resolve: (data: unknown) => void; reject: (err: Error) => void }>()
  let stderrTail = ''
  const learn = createRpcMemoryLearn({
    sessionId: opts.sessionId,
    goal: opts.goal,
    signal: opts.signal,
  })
  // Slice 5 — fake artifact.create cards for session-cwd files written by
  // write/bash. Parent attach only; child RPC not wired (see rpcHostCards.ts).
  const dataRoot = resolveLlmDataRoot()
  const cwd = resolveSessionCwd(opts.sessionId, dataRoot)
  const cards = createRpcHostCards({
    sessionId: opts.sessionId,
    runId: opts.runId,
    cwd,
    onEvent: (e) => { try { opts.onEvent(e) } catch { /* */ } },
  })
  let lastStopReason: string | undefined
  let lastErrorMessage: string | undefined

  let resolveFinished!: (result: RpcRunResult) => void
  let finishedLocked = false
  const finished = new Promise<RpcRunResult>((r) => {
    resolveFinished = r
  })
  const finish = (result: RpcRunResult): void => {
    if (finishedLocked) return
    finishedLocked = true
    for (const w of pending.values()) w.reject(new Error(result.message ?? 'pi rpc terminated'))
    pending.clear()
    resolveFinished(result)
  }

  const send = (obj: Record<string, unknown>): boolean => {
    if (!io.isStdinWritable()) return false
    io.writeStdin(encodeLine(obj))
    return true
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

  const forward = (frame: unknown): void => {
    learn?.onFrame(frame)
    try {
      opts.onEvent(frame)
    } catch {
      /* caller handler must not break the bridge */
    }
    const mapped = toAgentEvent(opts.sessionId, opts.runId, frame as JsonAgentSessionEvent)
    if (mapped) {
      try {
        opts.onEvent(mapped)
      } catch {
        /* caller handler must not break the bridge */
      }
    }
    cards.onFrame(frame)
    const raw = frame as {
      type?: unknown
      message?: { role?: string; stopReason?: string; errorMessage?: string }
    } | null
    if (raw?.type === 'message_end' && raw.message?.role === 'assistant') {
      if (raw.message.stopReason) lastStopReason = raw.message.stopReason
      if (raw.message.errorMessage) lastErrorMessage = raw.message.errorMessage
    }
    if (raw?.type === 'agent_settled') {
      // Cards must land before done: renderer seals the run and drops late tool_end.
      void cards.flush().finally(() => {
        if (opts.signal.aborted || lastStopReason === 'aborted' || lastStopReason === 'aborting') {
          finish({ ok: false, message: 'cancelled', stopReason: lastStopReason ?? 'aborted' })
        } else if (lastStopReason === 'error') {
          finish({
            ok: false,
            message: lastErrorMessage || 'model error',
            stopReason: 'error',
            errorMessage: lastErrorMessage,
          })
        } else {
          finish({ ok: true, stopReason: lastStopReason, errorMessage: lastErrorMessage })
        }
      })
    }
  }

  const routeLine = (line: string): void => {
    const frame = parseLine(line)
    if (!frame || typeof frame !== 'object') return
    const f = frame as { type?: unknown; id?: unknown; success?: unknown; error?: unknown; data?: unknown }
    if (isResponse(frame) && typeof f.id === 'string') {
      const waiter = pending.get(f.id)
      if (waiter) {
        pending.delete(f.id)
        if (f.success === true) waiter.resolve(f.data)
        else waiter.reject(new Error(String(f.error ?? 'pi rpc command failed')))
        return
      }
    }
    forward(frame)
  }

  // LF-only manual scan — do NOT use node:readline (U+2028/U+2029 split risk).
  let stdoutBuf = ''
  const onStdout = (chunk: Buffer): void => {
    stdoutBuf += chunk.toString('utf8')
    let nl: number
    while ((nl = stdoutBuf.indexOf('\n')) !== -1) {
      let line = stdoutBuf.slice(0, nl)
      if (line.endsWith('\r')) line = line.slice(0, -1)
      stdoutBuf = stdoutBuf.slice(nl + 1)
      routeLine(line)
    }
  }
  const onStderr = (chunk: Buffer): void => {
    stderrTail = (stderrTail + chunk.toString()).slice(-2000)
  }
  const onError = (err: Error): void => finish({ ok: false, message: `spawn failed: ${err.message}` })
  const onExit = (code: number | null, signal: string | null): void => {
    if (finishedLocked) return
    const tail = stderrTail.trim()
    finish({
      ok: false,
      message: `pi rpc exited code=${code} signal=${signal ?? 'none'}${tail ? `: ${tail}` : ''}`,
    })
  }
  io.onStdout(onStdout)
  io.onStderr(onStderr)
  io.onError(onError)
  io.onExit(onExit)

  const onAbort = (): void => finish({ ok: false, message: 'aborted', stopReason: 'aborted' })
  opts.signal.addEventListener('abort', onAbort, { once: true })

  return (async () => {
    try {
      const tState = Date.now()
      await waitForGetState(send, waitResponse)
      appendDiag(dataRoot, {
        phase: 'get_state_ok',
        sessionId: opts.sessionId,
        runId: opts.runId,
        durationMs: Date.now() - tState,
      })
      if (opts.signal.aborted) throw new Error('aborted')
      // Extension load is fail-soft inside pi; wait for tools_ready so the
      // first prompt sees Fatiao desktop tools (and ask_user_question).
      if (waitToolsReady) {
        const tTools = Date.now()
        await waitToolsReady(20000)
        appendDiag(dataRoot, {
          phase: 'tools_ready_ok',
          sessionId: opts.sessionId,
          runId: opts.runId,
          durationMs: Date.now() - tTools,
        })
      }
      if (opts.signal.aborted) throw new Error('aborted')
      if (opts.editLastUser) {
        // RPC child's SessionManager owns the leaf. fork(entryId) defaults to
        // position=before (parent of that user turn) — same as piSession branch.
        const forkId = `fork-${opts.runId}`
        if (send({ type: 'get_fork_messages', id: forkId })) {
          try {
            const data = (await waitResponse(forkId, 8000)) as { messages?: Array<{ entryId?: string }> }
            const msgs = data?.messages ?? []
            const last = msgs[msgs.length - 1]
            if (last?.entryId) {
              const doForkId = `dofork-${opts.runId}`
              send({ type: 'fork', id: doForkId, entryId: last.entryId })
              await waitResponse(doForkId, 8000).catch((err) => {
                console.warn(`[rpcHost] fork failed runId=${opts.runId}:`, err)
              })
            }
          } catch (err) {
            console.warn(`[rpcHost] editLastUser fork skipped runId=${opts.runId}:`, err)
          }
        }
      }
      learn?.beforePrompt()
      if (opts.modelOverride) {
        const setId = `setmodel-${opts.runId}`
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
      // Goal command: `prompt`. Wait for its response to catch preflight
      // failures (bad model / validation) instead of hanging on agent_settled
      // forever. Success → wait for agent_settled; failure → terminate with
      // the pi error. See reviewer R2.
      const promptId = opts.runId
      const promptMessage = opts.goal
      if (!send({ type: 'prompt', id: promptId, message: promptMessage })) {
        throw new Error('pi rpc child stdin closed before prompt')
      }
      // Race prompt response vs finished vs abort: prompt success:false must
      // not hang until agent_settled. pi 0.84.2 ACKs prompt only after the
      // first LLM round-trip (preflight), so a slow model can miss the 10s
      // window — that is NOT a failure; keep waiting on finished.
      const promptStart = Date.now()
      let promptFailed: Error | null = null
      const promptWait = waitResponse(promptId, 10000).then(
        () => {
          appendDiag(dataRoot, {
            phase: 'prompt_ack',
            sessionId: opts.sessionId,
            runId: opts.runId,
            durationMs: Date.now() - promptStart,
          })
        },
        (err: Error) => {
          if (/pi rpc: no response for/.test(err.message)) {
            appendDiag(dataRoot, {
              phase: 'prompt_ack_timeout',
              sessionId: opts.sessionId,
              runId: opts.runId,
              durationMs: Date.now() - promptStart,
            })
            // Swallow: ACK just arrived late, run continues via finished.
          } else {
            promptFailed = err
          }
        },
      )
      await Promise.race([
        promptWait,
        finished.then(() => {
          promptFailed = null
        }),
      ])
      // Give the rejection handler a microtask to set promptFailed if it raced.
      await new Promise((r) => setTimeout(r, 0))
      if (promptFailed) throw promptFailed
      return await finished
    } catch (err) {
      const tail = stderrTail.trim()
      const msg = err instanceof Error ? err.message : String(err)
      return { ok: false, message: tail ? `${msg}: ${tail.slice(-800)}` : msg }
    } finally {
      opts.signal.removeEventListener('abort', onAbort)
      // Detach so a later run on this child does not stack handlers (pool reuse).
      io.offStdout(onStdout)
      io.offStderr(onStderr)
      io.offError(onError)
      io.offExit(onExit)
      if (learn) await learn.finish()
    }
  })()
}

/** Liveness gate (replaces ready handshake): get_state must answer success + data.model. */
async function waitForGetState(
  send: (obj: Record<string, unknown>) => boolean,
  waitResponse: (id: string, timeoutMs: number) => Promise<unknown>,
  timeoutMs = STATE_PROBE_TIMEOUT_MS,
): Promise<unknown> {
  const id = `probe-${randomUUID()}`
  if (!send({ type: 'get_state', id })) {
    throw new Error('pi rpc child exited before accepting get_state')
  }
  const data = await waitResponse(id, timeoutMs)
  if (!data || typeof data !== 'object' || (data as { model?: unknown }).model === undefined) {
    throw new Error('pi rpc get_state returned no model info')
  }
  return data
}
