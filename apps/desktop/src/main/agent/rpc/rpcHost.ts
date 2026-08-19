// Phase 2 RPC switchover — per-run pi child host (D3=A: one child per agent:run).
// Spawns `node <rpc-entry> --mode rpc -ne`, gates on get_state liveness,
// streams events until agent_settled / exit / abort, then kills. Command map
// from 0.80.10 rpc-types.d.ts: prompt, get_state, set_model.
//
// Phase 0 probe findings baked in (see __probe__/README.md):
// - No ready/negotiate handshake in pi 0.80.10 — the get_state round-trip IS
//   the liveness gate. Future pi upgrade may add a ready frame: re-run the
//   probe and extend protocol.ts before assuming a handshake here.
// - -ne (--no-extensions) is required: broken user-profile extensions
//   exit(1) before rpc mode starts.
// - cwd = sessionCwd so pi-sessions land under the project bucket.
// - PI_CODING_AGENT_DIR = dataRoot/agent (D5) isolates auth/models/tools
//   from the host profile.
import { spawn, type ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { resolvePiEntry } from './hostBridge'
import { resolveSessionCwd } from '../../session/store'
import { resolveLlmDataRoot } from '../llmConfig'
import { agentDir } from '../agentPaths'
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

/** get_state liveness gate timeout. Probe measured ~5s cold start on 0.80.10. */
const STATE_PROBE_TIMEOUT_MS = 8000
/** Grace between SIGTERM and SIGKILL during teardown (win32: TerminateProcess). */
const KILL_GRACE_MS = 3000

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

export async function runViaRpc(opts: RpcRunOpts): Promise<RpcRunResult> {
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

  // D5 host isolation: PI_CODING_AGENT_DIR → Fatiao agent dir (auth/models/tools)
  // instead of ~/.pi/agent; sessions dir derives from it. cwd pins the encoded
  // cwd so pi-sessions land under the right project bucket.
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
  const finished = new Promise<RpcRunResult>((r) => { resolveFinished = r })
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
    try { opts.onEvent(frame) } catch { /* caller handler must not break the bridge */ }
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
  child.stderr.on('data', (chunk: Buffer) => { stderrTail = (stderrTail + chunk.toString()).slice(-2000) })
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
    // Goal command: `prompt` (confirmed in 0.80.10 rpc-types). Wait for its
    // response to catch preflight failures (bad model / validation) instead
    // of hanging on `agent_settled` forever. Success → wait for
    // agent_settled; failure → terminate with the pi error. See reviewer R2.
    // TODO(D6): permissionMode/editLastUser/kbs not forwarded yet — host
    // approval stays in main; wire through the agentIpc integration slice.
    // ponytail: run heartbeat timeout also lands there.
    const promptId = opts.runId
    if (!send({ type: 'prompt', id: promptId, message: opts.goal })) {
      throw new Error('pi rpc child stdin closed before prompt')
    }
    // Race prompt response vs finished vs abort: prompt success:false must
    // not hang until agent_settled.
    let promptFailed: Error | null = null
    const promptWait = waitResponse(promptId, 10000).then(
      () => {},
      (err: Error) => { promptFailed = err },
    )
    await Promise.race([promptWait, finished.then(() => { promptFailed = null })])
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
