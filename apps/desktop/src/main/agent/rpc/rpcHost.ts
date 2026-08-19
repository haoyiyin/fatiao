// Phase 2b RPC switchover — official RpcClient host (D1=C: hand-written
// JSONL client → @earendil-works/pi-coding-agent@0.84.2 RpcClient).
// One RpcClient per agent:run (D3=A). start() spawns `node <cliPath> --mode
// rpc -ne`, get_state gates liveness, events stream until agent_settled /
// exit / abort, then stop(). Command map from 0.84.2 rpc-client.d.ts:
// prompt, get_state, set_model.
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
//
// RpcClient is ESM-only (exports map has no `require` condition) while this
// file ships as CJS main → must be a dynamic `await import()`. If the import
// fails (stale install), runViaRpcLegacy — the original hand-written JSONL
// client — takes over unchanged.
import { spawn, type ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import type { AgentSessionEvent, RpcClient } from '@earendil-works/pi-coding-agent'
// JsonAgentSessionEvent is ToJsonEvent<AgentSessionEvent>; pi 0.84.2 publish
// re-exports it via a `.ts` subpath that TS 5.9 bundler cannot resolve
// (dist/modes/index.d.ts → "./json-event.ts"). Use AgentSessionEvent as
// the structural alias until upstream fixes the declaration map.
type JsonAgentSessionEvent = AgentSessionEvent
import { resolvePiCliPath, resolvePiEntry } from './hostBridge'
import { resolveSessionCwd } from '../../session/store'
import { resolveLlmDataRoot } from '../llmConfig'
import { agentDir } from '../agentPaths'
import type { AgentEvent } from '../types'
import { encodeLine, parseLine, isResponse } from './protocol'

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
}

export type RpcRunResult = { ok: boolean; message?: string }

/** get_state liveness gate timeout. Probe measured ~5s cold start on 0.84.2. */
const STATE_PROBE_TIMEOUT_MS = 8000
/** Grace between SIGTERM and SIGKILL during teardown (win32: TerminateProcess). */
const KILL_GRACE_MS = 3000
/**
 * Upper bound on the wait for agent_settled. Plan said waitForIdle(60000) —
 * deviation: Fatiao agent runs routinely exceed 60s and the hand-written
 * client waited on `finished` unbounded, so 60min keeps parity while still
 * catching a wedged child. RpcClient.stop() uses a 1000ms SIGTERM→SIGKILL
 * grace internally (KILL_GRACE_MS above only applies to the legacy path).
 */
const IDLE_TIMEOUT_MS = 60 * 60_000

function withTimeout<T>(p: Promise<T>, ms: number, message: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(message)), ms)
    p.then(
      (v) => {
        clearTimeout(timer)
        resolve(v)
      },
      (e) => {
        clearTimeout(timer)
        reject(e instanceof Error ? e : new Error(String(e)))
      },
    )
  })
}

/**
 * Rejects when the child dies. RpcClient.waitForIdle never settles on exit
 * (its listener only fires on agent_settled), so without this a crash would
 * hang until IDLE_TIMEOUT_MS. One get_state poll in flight at a time; it
 * throws as soon as the child is gone (send() checks exitError / exitCode).
 */
function watchClientExit(client: RpcClient): { promise: Promise<never>; clear: () => void } {
  let clear: () => void = () => {}
  const promise = new Promise<never>((_, reject) => {
    let inFlight = false
    const timer = setInterval(() => {
      if (inFlight) return
      inFlight = true
      void client.getState().then(
        () => {
          inFlight = false
        },
        (err: unknown) => {
          clearInterval(timer)
          reject(err instanceof Error ? err : new Error(String(err)))
        },
      )
    }, 500)
    clear = () => clearInterval(timer)
  })
  return { promise, clear }
}

/**
 * Translate a pi JsonAgentSessionEvent into the Fatiao AgentEvent shape that
 * agentIpc.ts filters on (`kind` + sessionId + runId). Raw pi frames (type-
 * keyed) are forwarded too but agentIpc drops them. Mirrors piSession.ts
 * subscribe mapping. ponytail: toolName passes through un-mapped (piSession
 * uses fromApiToolName); TODO/D6-like polish — map names when the rpc slice
 * graduates past this entry-migration step.
 */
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
  if (evt.type === 'tool_execution_start') {
    return {
      sessionId,
      runId,
      kind: 'tool_start',
      ts: Date.now(),
      call: { name: evt.toolName, args: evt.args },
    }
  }
  if (evt.type === 'tool_execution_end') {
    return {
      sessionId,
      runId,
      kind: 'tool_end',
      ts: Date.now(),
      call: { name: evt.toolName },
      ok: !evt.isError,
      result: evt.result,
      message: evt.isError ? String(evt.result) : undefined,
    }
  }
  return null
}

/** Official RpcClient path (Phase 2b). */
export async function runViaRpc(opts: RpcRunOpts): Promise<RpcRunResult> {
  let RpcClientCtor: typeof RpcClient
  try {
    // Dynamic import required: pi-coding-agent is ESM-only (no require
    // condition), this file is CJS main. vite keeps the package external,
    // so this resolves at runtime against node_modules.
    ;({ RpcClient: RpcClientCtor } = await import('@earendil-works/pi-coding-agent'))
  } catch (err) {
    // Rollback path: stale/missing install — hand-written client still works.
    return runViaRpcLegacy(opts)
  }

  // Prefer cli.js (RpcClient adds --mode rpc itself); rpc-entry.js already
  // injects --mode rpc and would duplicate the flag.
  const cliPath = resolvePiCliPath() ?? resolvePiEntry()
  if (!cliPath) {
    return {
      ok: false,
      message: 'pi rpc entry not found — is @earendil-works/pi-coding-agent installed? Run `pnpm install` and retry.',
    }
  }
  if (opts.signal.aborted) return { ok: false, message: 'aborted before spawn' }

  const dataRoot = resolveLlmDataRoot()
  const sessionCwd = resolveSessionCwd(opts.sessionId, dataRoot)

  // D5 host isolation: PI_CODING_AGENT_DIR → Fatiao agent dir (auth/models/
  // tools) instead of ~/.pi/agent; sessions dir derives from it. cwd pins the
  // encoded cwd so pi-sessions land under the right project bucket.
  // RpcClient merges process.env itself — only pass the override.
  const client = new RpcClientCtor({
    cliPath,
    cwd: sessionCwd,
    env: { PI_CODING_AGENT_DIR: agentDir(dataRoot) },
    args: ['-ne'],
  })

  const unsubscribe = client.onEvent((evt) => {
    try {
      opts.onEvent(evt)
    } catch {
      /* caller handler must not break the bridge */
    }
    const mapped = toAgentEvent(opts.sessionId, opts.runId, evt)
    if (mapped) {
      try {
        opts.onEvent(mapped)
      } catch {
        /* caller handler must not break the bridge */
      }
    }
  })

  let exitWatch: { promise: Promise<never>; clear: () => void } | null = null
  let abortListener: (() => void) | null = null
  const aborted = new Promise<never>((_, reject) => {
    abortListener = () => reject(new Error('aborted'))
    opts.signal.addEventListener('abort', abortListener, { once: true })
    if (opts.signal.aborted) abortListener()
  })
  // If abort fires before the race below attaches, silence the unhandled
  // rejection for that branch; the race still observes it.
  aborted.catch(() => {})

  let result: RpcRunResult
  try {
    await client.start()
    // Watch for child death AFTER start (a getState() poll before start
    // would instantly reject with "Client not started").
    exitWatch = watchClientExit(client)
    // Liveness gate (replaces ready handshake): get_state must answer with a
    // model. getState() already throws on success:false / child exit.
    const state = await withTimeout(
      client.getState(),
      STATE_PROBE_TIMEOUT_MS,
      `pi rpc get_state timed out after ${STATE_PROBE_TIMEOUT_MS}ms`,
    )
    if (!state || state.model === undefined) throw new Error('pi rpc get_state returned no model info')

    if (opts.modelOverride) {
      await client.setModel(opts.modelOverride.providerId, opts.modelOverride.modelId)
    }
    // Goal command: `prompt`. RpcClient.prompt() discards the response's
    // `success` flag, so go through the internal send() (public at runtime)
    // to keep the reviewer-R2 preflight: success:false → surface the pi
    // error instead of hanging until agent_settled. Response timeout is
    // RpcClient's internal 30s.
    // TODO(D6): permissionMode/editLastUser/kbs not forwarded yet — host
    // approval stays in main; wire through the agentIpc integration slice.
    const promptResponse = await (
      client as unknown as {
        send: (cmd: Record<string, unknown>) => Promise<{ success?: boolean; error?: string; data?: unknown }>
      }
    ).send({ type: 'prompt', message: opts.goal })
    if (promptResponse.success === false) throw new Error(promptResponse.error ?? 'pi rpc prompt failed')

    // Success → wait for agent_settled; abort → 'aborted'; child death →
    // exit watcher error (waitForIdle alone never settles on exit).
    await Promise.race([client.waitForIdle(IDLE_TIMEOUT_MS), exitWatch.promise, aborted])
    result = { ok: true }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    const tail = client.getStderr().slice(-2000).trim()
    result = { ok: false, message: tail && !msg.includes(tail) ? `${msg}: ${tail}` : msg }
  }

  exitWatch?.clear()
  if (abortListener) opts.signal.removeEventListener('abort', abortListener)
  unsubscribe()
  await client.stop()
  return result
}

// ── Legacy hand-written JSONL client (rollback fallback) ────────────────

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

/** SIGTERM, then SIGKILL after grace. On win32 SIGTERM is TerminateProcess. */
async function terminate(child: ChildProcess, graceMs: number): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return
  child.kill('SIGTERM')
  const deadline = Date.now() + graceMs
  while (Date.now() < deadline && child.exitCode === null && child.signalCode === null) {
    await new Promise((r) => setTimeout(r, 50))
  }
  if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
}

async function runViaRpcLegacy(opts: RpcRunOpts): Promise<RpcRunResult> {
  const piEntry = resolvePiEntry()
  if (!piEntry) {
    return {
      ok: false,
      message: 'pi rpc entry not found — is @earendil-works/pi-coding-agent installed? Run `pnpm install` and retry.',
    }
  }
  if (opts.signal.aborted) return { ok: false, message: 'aborted before spawn' }

  const dataRoot = resolveLlmDataRoot()
  const sessionCwd = resolveSessionCwd(opts.sessionId, dataRoot)

  const child = spawn(process.execPath, [piEntry, '--mode', 'rpc', '-ne'], {
    cwd: sessionCwd,
    env: { ...process.env, PI_CODING_AGENT_DIR: agentDir(dataRoot) },
    stdio: ['pipe', 'pipe', 'pipe'],
  })

  // response router: id → waiter; unmatched responses forwarded like events
  const pending = new Map<string, { resolve: (data: unknown) => void; reject: (err: Error) => void }>()
  let stderrTail = ''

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
    if (!child.stdin.writable) return false
    child.stdin.write(encodeLine(obj))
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
    try {
      opts.onEvent(frame)
    } catch {
      /* caller handler must not break the bridge */
    }
    if ((frame as { type?: unknown } | null)?.type === 'agent_settled') finish({ ok: true })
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

  let stdoutBuf = ''
  child.stdout.on('data', (chunk: Buffer) => {
    stdoutBuf += chunk.toString('utf8')
    let nl: number
    while ((nl = stdoutBuf.indexOf('\n')) !== -1) {
      let line = stdoutBuf.slice(0, nl)
      if (line.endsWith('\r')) line = line.slice(0, -1)
      stdoutBuf = stdoutBuf.slice(nl + 1)
      routeLine(line)
    }
  })
  child.stderr.on('data', (chunk: Buffer) => {
    stderrTail = (stderrTail + chunk.toString()).slice(-2000)
  })
  child.stdin.on('error', () => {}) // EPIPE after child death — exit handler owns outcome
  child.on('error', (err) => finish({ ok: false, message: `spawn failed: ${err.message}` }))
  child.on('exit', (code, signal) => {
    if (finishedLocked) return
    const tail = stderrTail.trim()
    finish({
      ok: false,
      message: `pi rpc exited code=${code} signal=${signal ?? 'none'}${tail ? `: ${tail}` : ''}`,
    })
  })

  const onAbort = (): void => finish({ ok: false, message: 'aborted' })
  opts.signal.addEventListener('abort', onAbort, { once: true })
  let result: RpcRunResult
  try {
    await waitForGetState(send, waitResponse)
    if (opts.signal.aborted) throw new Error('aborted')
    if (opts.modelOverride) {
      send({ type: 'set_model', provider: opts.modelOverride.providerId, modelId: opts.modelOverride.modelId })
    }
    // Goal command: `prompt`. Wait for its response to catch preflight
    // failures (bad model / validation) instead of hanging on agent_settled
    // forever. Success → wait for agent_settled; failure → terminate with
    // the pi error. See reviewer R2.
    const promptId = opts.runId
    if (!send({ type: 'prompt', id: promptId, message: opts.goal })) {
      throw new Error('pi rpc child stdin closed before prompt')
    }
    // Race prompt response vs finished vs abort: prompt success:false must
    // not hang until agent_settled.
    let promptFailed: Error | null = null
    const promptWait = waitResponse(promptId, 10000).then(
      () => {},
      (err: Error) => {
        promptFailed = err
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
    result = await finished
  } catch (err) {
    result = { ok: false, message: err instanceof Error ? err.message : String(err) }
  }

  await terminate(child, KILL_GRACE_MS)
  opts.signal.removeEventListener('abort', onAbort)
  child.stdin.end()
  child.stdout.destroy()
  child.stderr.destroy()
  return result
}
