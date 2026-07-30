import { spawn, type ChildProcess } from 'child_process'
import { join } from 'path'
import { existsSync } from 'fs'
import { homedir } from 'os'
import { app } from 'electron'
import * as readline from 'readline'
import { resolveLlmConfig } from '../llmConfig'
import { invokeTool } from '../../tools/registry'
import { fromApiToolName, listBridgedToolNames } from '../piTools'
import { appendDiag } from '../agentDiag'
import type { AgentEvent } from '../types'
import type { HostToWorker } from './protocol'
import { encode, parseLine } from './protocol'
import { createKillOnCloseJob, assignPidToJob, closeJob } from './winJob'
import type { JobHandle } from './winJob'
import { spawnRestrictedWorker, type RestrictedChild } from './winToken'
import { mapSandboxError } from './sandboxErrors'

// ── SandboxChild: normalized child process interface ─────────────────────

interface SandboxChild {
  pid: number
  stdin: { write: (data: string) => boolean }
  stdout: NodeJS.ReadableStream
  stderr: NodeJS.ReadableStream | null
  kill: () => void
  onError: (cb: (err: Error) => void) => void
  onExit: (cb: (code: number | null, signal: string | null) => void) => void
  dispose: () => void
  /** Whether exit has been observed (for abort path). */
  exited: () => boolean
}

function adaptChildProcess(child: ChildProcess): SandboxChild {
  return {
    pid: child.pid!,
    stdin: { write: (data: string) => child.stdin!.write(data) },
    stdout: child.stdout!,
    stderr: child.stderr ?? null,
    kill: () => child.kill(),
    onError: (cb) => child.on('error', cb),
    onExit: (cb) => child.on('exit', cb),
    dispose: () => {},
    exited: () => child.exitCode !== null || child.killed,
  }
}

function adaptRestrictedChild(rc: RestrictedChild): SandboxChild {
  let _exited = false
  return {
    pid: rc.pid,
    stdin: { write: (data: string) => { rc.writeStdin(data); return true } },
    stdout: rc.stdout,
    stderr: rc.stderr,
    kill: () => rc.kill(),
    onError: (_cb) => { /* spawnRestrictedWorker catches spawn failures */ },
    onExit: (cb) => rc.onExit((code, signal) => { _exited = true; cb(code, signal) }),
    dispose: () => rc.dispose(),
    exited: () => _exited,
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

function resolveWorkerPath(): string {
  const candidates: string[] = []

  // Packaged: ONLY real filesystem under app.asar.unpacked — never app.asar paths
  try {
    if (app?.isPackaged) {
      const resources = process.resourcesPath
      candidates.push(
        join(resources, 'app.asar.unpacked', 'out', 'main', 'agentWorker.js'),
        join(resources, 'app.asar.unpacked', 'agentWorker.js'),
      )
    }
  } catch { /* ignore */ }

  // Dev / unpackaged: __dirname may be out/main or out/main/chunks
  candidates.push(
    join(__dirname, 'agentWorker.js'),
    join(__dirname, '..', 'agentWorker.js'),
  )

  for (const p of candidates) {
    // Skip any path that still contains '.asar' but NOT 'app.asar.unpacked'
    if (p.includes('.asar') && !p.includes('app.asar.unpacked')) continue
    if (existsSync(p)) return p
  }
  throw new Error(`agentWorker not found. Tried: ${candidates.join(', ')}`)
}

// ── Env allowlist: only pass safe vars to worker ─────────────────────────

function buildWorkerEnv(extra: Record<string, string>): NodeJS.ProcessEnv {
  const pass = [
    'PATH', 'Path', 'SYSTEMROOT', 'SystemRoot', 'WINDIR', 'windir',
    'TEMP', 'TMP', 'TEMPDIR',
    'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH', 'HOME',
    'APPDATA', 'LOCALAPPDATA',
    'COMPUTERNAME', 'USERNAME', 'USERDOMAIN',
    'NUMBER_OF_PROCESSORS', 'PROCESSOR_ARCHITECTURE',
    'OS', 'ComSpec', 'PATHEXT',
  ]
  const env: NodeJS.ProcessEnv = {}
  for (const k of pass) {
    if (process.env[k] !== undefined) env[k] = process.env[k]
  }
  Object.assign(env, extra)
  return env
}

export async function runPiGoalSandboxed(
  goal: string,
  opts: {
    sessionId: string
    runId: string
    signal: AbortSignal
    onEvent: (e: AgentEvent) => void
    dataRoot?: string
  },
): Promise<{ ok: boolean; message: string }> {
  const { sessionId, runId, signal, onEvent, dataRoot } = opts

  const dr = resolveDataRoot(dataRoot)
  const llm = resolveLlmConfig({ dataRoot: dr })

  let workerPath: string
  try {
    workerPath = resolveWorkerPath()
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

  const childEnv = buildWorkerEnv({
    ELECTRON_RUN_AS_NODE: '1',
    ...(llm.apiKey ? { FATIAO_LLM_API_KEY: llm.apiKey } : {}),
    FATIAO_LLM_PROVIDER: llm.provider,
    FATIAO_LLM_MODEL: llm.model,
    FATIAO_DATA_ROOT: dr,
  })

  // ── Spawn: win32 restricted-token path, or normal spawn ────────────────
  let child: SandboxChild

  if (process.platform === 'win32') {
    const spawned = spawnRestrictedWorker({
      execPath: process.execPath,
      workerPath,
      env: childEnv,
      cwd: process.cwd(),
    })
    appendDiag(dr, {
      phase: 'sandbox.spawn',
      ok: spawned.ok,
      platform: 'win32',
      failRank: spawned.ok ? undefined : 2,
      message: spawned.ok ? undefined : spawned.message,
      pid: spawned.ok ? spawned.child.pid : undefined,
    })
    if (!spawned.ok) {
      const zh = mapSandboxError(spawned.message)
      onEvent({ sessionId, runId, kind: 'error', ts: Date.now(), message: zh })
      return { ok: false, message: zh }
    }
    child = adaptRestrictedChild(spawned.child)
  } else {
    const cp = spawn(process.execPath, [workerPath], {
      env: childEnv,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    })
    child = adaptChildProcess(cp)
    appendDiag(dr, {
      phase: 'sandbox.spawn',
      ok: true,
      platform: process.platform,
      pid: child.pid,
    })
  }

  // Defensive: pid check (restricted child always has pid, normal spawn should too)
  if (child.pid === undefined) {
    child.kill()
    const msg = 'agentWorker spawn produced no pid'
    appendDiag(dr, {
      phase: 'sandbox.spawn',
      ok: false,
      failRank: 3,
      platform: process.platform,
      message: msg,
    })
    const zh = mapSandboxError(msg)
    onEvent({ sessionId, runId, kind: 'error', ts: Date.now(), message: zh })
    return { ok: false, message: zh }
  }

  // ── Windows sandbox: Job Object with KILL_ON_JOB_CLOSE ─────────────────
  let job: JobHandle = { kind: 'noop' }
  if (process.platform === 'win32') {
    try {
      job = createKillOnCloseJob(`fatiao-agent-${runId}`)
    } catch (err) {
      child.kill()
      child.dispose()
      const raw = `Job object creation failed: ${err instanceof Error ? err.message : String(err)}`
      appendDiag(dr, {
        phase: 'sandbox.job',
        ok: false,
        failRank: 4,
        message: raw,
      })
      const zh = mapSandboxError(raw)
      onEvent({ sessionId, runId, kind: 'error', ts: Date.now(), message: zh })
      return { ok: false, message: zh }
    }

    const assigned = assignPidToJob(job, child.pid)
    if (!assigned.ok) {
      child.kill()
      child.dispose()
      closeJob(job)
      appendDiag(dr, {
        phase: 'sandbox.job',
        ok: false,
        failRank: 5,
        message: assigned.message,
      })
      const zh = mapSandboxError(assigned.message)
      onEvent({ sessionId, runId, kind: 'error', ts: Date.now(), message: zh })
      return { ok: false, message: zh }
    }
    appendDiag(dr, {
      phase: 'sandbox.job',
      ok: true,
      runId,
    })
  }

  // stderr passthrough — swallow EBADF/EPIPE when worker dies before dispose
  if (child.stderr) {
    child.stderr.on('error', () => {
      /* pipe already closed */
    })
    child.stderr.on('data', (chunk: Buffer) => {
      process.stderr.write(`[agentWorker] ${chunk.toString('utf8')}`)
    })
  }
  child.stdout.on('error', () => {
    /* pipe already closed */
  })

  const rl = readline.createInterface({
    input: child.stdout,
    crlfDelay: Infinity,
  })
  rl.on('error', () => {
    /* closed during cleanup */
  })

  return new Promise<{ ok: boolean; message: string }>((resolve) => {
    let settled = false
    let started = false
    let abortTimer: ReturnType<typeof setTimeout> | null = null

    const cleanup = (): void => {
      if (abortTimer) {
        clearTimeout(abortTimer)
        abortTimer = null
      }
      try {
        rl.close()
      } catch {
        /* ignore */
      }
      try {
        if (!child.exited()) {
          child.kill()
        }
      } catch {
        /* ignore */
      }
      try {
        child.dispose()
      } catch {
        /* ignore */
      }
      try {
        closeJob(job)
      } catch {
        /* ignore */
      }
    }

    const finalize = (ok: boolean, message: string): void => {
      if (settled) return
      settled = true
      signal.removeEventListener('abort', onAbort)
      cleanup()
      resolve({ ok, message })
    }

    const onAbort = (): void => {
      const wrote = child.stdin.write(encode({ type: 'abort' }))
      appendDiag(dr, {
        phase: 'sandbox.abort',
        wrote,
        alreadyExited: child.exited(),
      })
      abortTimer = setTimeout(() => {
        if (!child.exited()) {
          child.kill()
        }
      }, 2000)
    }

    if (signal.aborted) {
      onAbort()
      onEvent({ sessionId, runId, kind: 'cancelled', ts: Date.now() })
      finalize(false, 'cancelled')
      return
    }

    signal.addEventListener('abort', onAbort, { once: true })

    // Child process error (spawn failure, etc.)
    child.onError((err) => {
      appendDiag(dr, {
        phase: 'sandbox.error',
        failRank: 6,
        message: err.message,
        settled,
      })
      if (settled) return
      const raw = `agentWorker spawn error: ${err.message}`
      const zh = mapSandboxError(raw)
      onEvent({ sessionId, runId, kind: 'error', ts: Date.now(), message: zh })
      finalize(false, zh)
    })

    // Child exit without settled = worker died unexpectedly
    child.onExit((code, sig) => {
      appendDiag(dr, {
        phase: 'sandbox.exit',
        code,
        signal: sig ?? null,
        settled,
        aborted: signal.aborted,
      })
      if (settled) return
      if (signal.aborted) {
        onEvent({ sessionId, runId, kind: 'cancelled', ts: Date.now() })
        finalize(false, 'cancelled')
      } else if (code !== 0) {
        const raw = `agentWorker exited with code ${code}${sig ? ` (${sig})` : ''}`
        const zh = mapSandboxError(raw)
        onEvent({ sessionId, runId, kind: 'error', ts: Date.now(), message: zh })
        finalize(false, zh)
      } else {
        const raw = 'agentWorker exited without done event'
        const zh = mapSandboxError(raw)
        onEvent({ sessionId, runId, kind: 'error', ts: Date.now(), message: zh })
        finalize(false, zh)
      }
    })

    // ── Line protocol ──────────────────────────────────────────────────────

    rl.on('line', (line: string) => {
      if (settled) return

      const msg = parseLine(line)
      if (!msg) return

      if (msg.type === 'ready') {
        if (started) return
        started = true

        const startMsg: HostToWorker = {
          type: 'start',
          goal,
          sessionId,
          runId,
          toolNames: listBridgedToolNames(),
          provider: llm.provider,
          model: llm.model,
        }
        child.stdin.write(encode(startMsg))
        return
      }

      if (msg.type === 'event') {
        const e = {
          ...msg.event,
          sessionId,
          runId,
        }
        // Host synthesizes tool_start/tool_end — strip any from worker
        if (e.kind === 'tool_start' || e.kind === 'tool_end') return
        onEvent(e)
        if (e.kind === 'done') {
          finalize(true, 'done')
        } else if (e.kind === 'error' || e.kind === 'cancelled') {
          finalize(false, e.message || e.kind)
        }
        return
      }

      if (msg.type === 'tool_call') {
        const { callId, name, args } = msg
        // Worker sends API-safe names (mouse_moveTo); registry uses dotted ids.
        const registryName = fromApiToolName(name)

        // Tool name allowlist (API-safe set from listBridgedToolNames)
        const allowed = new Set(listBridgedToolNames())
        if (!allowed.has(name)) {
          onEvent({
            sessionId,
            runId,
            kind: 'tool_end',
            ts: Date.now(),
            call: { name: registryName },
            ok: false,
            message: `unknown tool: ${name}`,
          })
          if (!settled) {
            child.stdin.write(
              encode({ type: 'tool_result', callId, ok: false, message: `unknown tool: ${name}` }),
            )
          }
          return
        }

        // Host synthesizes tool_start/end with product/registry id
        onEvent({
          sessionId,
          runId,
          kind: 'tool_start',
          ts: Date.now(),
          call: { name: registryName, args },
        })

        invokeTool(registryName, args)
          .then((result) => {
            if (settled) return
            onEvent({
              sessionId,
              runId,
              kind: 'tool_end',
              ts: Date.now(),
              call: { name: registryName },
              ok: result.ok,
              result: result.ok ? result.value : undefined,
              message: result.ok ? undefined : result.message,
            })

            child.stdin.write(
                encode(
                  result.ok
                    ? { type: 'tool_result', callId, ok: true, value: result.value }
                    : { type: 'tool_result', callId, ok: false, message: result.message },
                ),
              )
          })
          .catch((err) => {
            if (settled) return
            const errMsg = err instanceof Error ? err.message : String(err)
            onEvent({
              sessionId,
              runId,
              kind: 'tool_end',
              ts: Date.now(),
              call: { name: registryName },
              ok: false,
              message: errMsg,
            })

            child.stdin.write(
                encode({ type: 'tool_result', callId, ok: false, message: errMsg }),
              )
          })
        return
      }

      if (msg.type === 'fatal') {
        onEvent({
          sessionId,
          runId,
          kind: 'error',
          ts: Date.now(),
          message: msg.message,
        })
        child.kill()
        finalize(false, msg.message)
        return
      }
    })
  })
}
