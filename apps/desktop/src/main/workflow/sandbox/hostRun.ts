import { join } from 'path'
import { homedir } from 'os'
import { app } from 'electron'
import * as readline from 'readline'
import { invokeTool } from '../../tools/registry'
import { appendDiag } from '../../agent/agentDiag'
import { workflowRunRegistry } from '../runner'
import type { RunHandle } from '../runner'
import type { WorkflowEvent } from '../events'
import type { WorkflowDocument } from '../schema'
import type { HostToWorker } from '../protocol'
import { encode, parseLine } from '../protocol'
import { mapSandboxError } from '../../agent/sandbox/sandboxErrors'
import { spawnSandboxedWorker, resolveWorkerScriptPath } from '../../agent/sandbox/spawnSandboxedWorker'
import { execCodeNode } from '../codeNode/codeNodeHost'

function resolveDataRoot(dataRoot?: string): string {
  if (dataRoot) return dataRoot
  if (process.env['FATIAO_DATA_ROOT']) return process.env['FATIAO_DATA_ROOT']
  if (process.platform === 'win32') {
    return join(process.env['APPDATA'] || join(homedir(), 'AppData', 'Roaming'), 'Fatiao')
  }
  return join(homedir(), '.fatiao')
}

export async function runWorkflowSandboxed(opts: {
  doc: WorkflowDocument
  runKey: string
  handle: RunHandle
  emit: (event: WorkflowEvent) => boolean
  dataRoot?: string
  initialVars?: Record<string, unknown>
}): Promise<void> {
  const { doc, runKey, handle, emit, dataRoot, initialVars } = opts
  const dr = resolveDataRoot(dataRoot)
  const runId = handle.runId
  const { signal } = handle.controller

  // ── Resolve worker path ──────────────────────────────────────────────
  let workerPath: string
  try {
    workerPath = resolveWorkerScriptPath('workflowWorker.js')
    appendDiag(dr, {
      phase: 'sandbox.workflow.workerPath',
      ok: true,
      path: workerPath,
      isPackaged: app?.isPackaged ?? false,
      __dirname,
    })
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    appendDiag(dr, {
      phase: 'sandbox.workflow.workerPath',
      ok: false,
      failRank: 1,
      isPackaged: app?.isPackaged ?? false,
      __dirname,
      message: msg,
    })
    const zh = mapSandboxError(msg)
    emit({
      sessionId: doc.sessionId,
      workflowId: doc.id,
      runId,
      kind: 'workflow_error',
      ts: Date.now(),
      message: zh,
    })
    workflowRunRegistry.finishRun(runKey, 'error', runId)
    return
  }

  // ── Spawn sandboxed worker ───────────────────────────────────────────
  const spawned = spawnSandboxedWorker({
    workerPath,
    envExtra: {
      ELECTRON_RUN_AS_NODE: '1',
      FATIAO_DATA_ROOT: dr,
    },
    runId,
  })

  appendDiag(dr, {
    phase: spawned.ok ? 'sandbox.workflow.spawn' : 'sandbox.workflow.spawn',
    ok: spawned.ok,
    platform: process.platform,
    failRank: spawned.ok ? undefined : spawned.failRank,
    message: spawned.ok ? undefined : spawned.message,
    pid: spawned.ok ? spawned.child.pid : undefined,
  })

  if (!spawned.ok) {
    const zh = mapSandboxError(spawned.message)
    emit({
      sessionId: doc.sessionId,
      workflowId: doc.id,
      runId,
      kind: 'workflow_error',
      ts: Date.now(),
      message: zh,
    })
    workflowRunRegistry.finishRun(runKey, 'error', runId)
    return
  }

  const { child, job, cleanup: spawnCleanup } = spawned

  // stderr passthrough
  if (child.stderr) {
    child.stderr.on('error', () => {})
    child.stderr.on('data', (chunk: Buffer) => {
      process.stderr.write(`[workflowWorker] ${chunk.toString('utf8')}`)
    })
  }
  child.stdout.on('error', () => {})

  // ── Build tool allowlist from document nodes ─────────────────────────
  // Only tool nodes present in the doc may be invoked.
  // Canonical shape: node.type === 'tool' with data.toolId.
  const allowedToolIds = new Set<string>()
  for (const node of doc.nodes) {
    if (node.type === 'tool' && node.data?.toolId) {
      allowedToolIds.add(node.data.toolId)
    }
  }

  const rl = readline.createInterface({
    input: child.stdout,
    crlfDelay: Infinity,
  })
  rl.on('error', () => {})

  return new Promise<void>((resolve) => {
    let settled = false
    let started = false
    let abortTimer: ReturnType<typeof setTimeout> | null = null

    // Track in-flight code calls so we can abort them on worker exit/fatal
    const pendingCodeCallSignals = new Map<string, AbortController>()

    const cleanup = (): void => {
      if (abortTimer) {
        clearTimeout(abortTimer)
        abortTimer = null
      }
      try { rl.close() } catch { /* ignore */ }
      spawnCleanup()
    }

    const finalize = (status: 'done' | 'error' | 'cancelled'): void => {
      if (settled) return
      settled = true
      signal.removeEventListener('abort', onAbort)
      // Abort in-flight code calls so codeNodeWorker children are killed promptly
      for (const [, ac] of pendingCodeCallSignals) {
        try { ac.abort() } catch { /* ignore */ }
      }
      pendingCodeCallSignals.clear()
      cleanup()
      workflowRunRegistry.finishRun(runKey, status, runId)
      resolve()
    }

    const onAbort = (): void => {
      const wrote = child.stdin.write(encode({ type: 'abort' }))
      appendDiag(dr, {
        phase: 'sandbox.workflow.abort',
        wrote,
        alreadyExited: child.exited(),
      })
      abortTimer = setTimeout(() => {
        if (!child.exited()) child.kill()
      }, 2000)
    }

    if (signal.aborted) {
      onAbort()
      emit({
        sessionId: doc.sessionId,
        workflowId: doc.id,
        runId,
        kind: 'workflow_cancelled',
        ts: Date.now(),
      })
      finalize('cancelled')
      return
    }

    signal.addEventListener('abort', onAbort, { once: true })

    // ── Child error ────────────────────────────────────────────────────
    child.onError((err) => {
      appendDiag(dr, {
        phase: 'sandbox.workflow.error',
        failRank: 6,
        message: err.message,
        settled,
      })
      if (settled) return
      const raw = `workflowWorker spawn error: ${err.message}`
      const zh = mapSandboxError(raw)
      emit({
        sessionId: doc.sessionId,
        workflowId: doc.id,
        runId,
        kind: 'workflow_error',
        ts: Date.now(),
        message: zh,
      })
      finalize('error')
    })

    // ── Child exit ─────────────────────────────────────────────────────
    // Only reached if worker exits WITHOUT sending a terminal event.
    // Normal path: terminal event → finalize → cleanup kills child.
    child.onExit((code, sig) => {
      appendDiag(dr, {
        phase: 'sandbox.workflow.exit',
        code,
        signal: sig ?? null,
        settled,
        aborted: signal.aborted,
      })
      if (settled) return
      // Worker exited without terminal event — treat as error regardless of exit code
      const raw = `workflowWorker exited with code ${code}${sig ? ` (${sig})` : ''} without terminal event`
      const zh = mapSandboxError(raw)
      emit({
        sessionId: doc.sessionId,
        workflowId: doc.id,
        runId,
        kind: 'workflow_error',
        ts: Date.now(),
        message: zh,
      })
      finalize('error')
    })

    // ── Line protocol ──────────────────────────────────────────────────
    rl.on('line', (line: string) => {
      if (settled) return

      const msg = parseLine(line)
      if (!msg) return

      if (msg.type === 'ready') {
        if (started) return
        started = true

        const startMsg: HostToWorker = {
          type: 'start',
          runId,
          doc,
          mode: 'real', // worker always invokes tools for real
          initialVars,
        }
        child.stdin.write(encode(startMsg))
        return
      }

      if (msg.type === 'workflow_event') {
        // Stamp runId/workflowId if worker didn't
        const e = msg.event
        if (!e.runId) e.runId = runId
        if (!e.workflowId) e.workflowId = doc.id
        emit(e)

        // Terminal event → finalize now; worker exits on its own
        if (
          e.kind === 'workflow_done' ||
          e.kind === 'workflow_error' ||
          e.kind === 'workflow_cancelled'
        ) {
          const status: 'done' | 'error' | 'cancelled' =
            e.kind === 'workflow_done' ? 'done'
            : e.kind === 'workflow_error' ? 'error'
            : 'cancelled'
          finalize(status)
        }
        return
      }

      if (msg.type === 'tool_call') {
        const { id, toolId, args } = msg

        if (!allowedToolIds.has(toolId)) {
          child.stdin.write(
            encode({ type: 'tool_result', callId: id, ok: false, message: `Tool "${toolId}" not in workflow allowlist` }),
          )
          return
        }

        invokeTool(toolId, args)
          .then((result) => {
            if (settled) return
            child.stdin.write(
              encode(
                result.ok
                  ? { type: 'tool_result', callId: id, ok: true, value: result.value }
                  : { type: 'tool_result', callId: id, ok: false, message: result.message },
              ),
            )
          })
          .catch((err) => {
            if (settled) return
            const errMsg = err instanceof Error ? err.message : String(err)
            child.stdin.write(
              encode({ type: 'tool_result', callId: id, ok: false, message: errMsg }),
            )
          })
        return
      }

      if (msg.type === 'code_call') {
        const { id, code, params } = msg

        // Validate required fields
        if (typeof id !== 'string' || typeof code !== 'string') {
          child.stdin.write(
            encode({ type: 'code_result', callId: id ?? '', ok: false, message: 'Invalid code_call: id and code are required' }),
          )
          return
        }

        appendDiag(dr, {
          phase: 'sandbox.workflow.codeCall',
          callId: id,
          codeLen: code.length,
        })

        // Combine handle signal with a local controller so we can abort on worker exit
        const codeAc = new AbortController()
        pendingCodeCallSignals.set(id, codeAc)

        const onHandleAbort = (): void => codeAc.abort()
        signal.addEventListener('abort', onHandleAbort, { once: true })

        // Use AbortSignal.any if available, else fall back to codeAc.signal
        const codeSignal: AbortSignal =
          AbortSignal.any !== undefined
            ? AbortSignal.any([signal, codeAc.signal])
            : codeAc.signal

        execCodeNode(code, params, codeSignal)
          .then((result) => {
            signal.removeEventListener('abort', onHandleAbort)
            pendingCodeCallSignals.delete(id)
            if (settled) return
            child.stdin.write(
              encode(
                result.ok
                  ? { type: 'code_result', callId: id, ok: true, value: result.value }
                  : { type: 'code_result', callId: id, ok: false, message: result.message },
              ),
            )
          })
          .catch((err) => {
            signal.removeEventListener('abort', onHandleAbort)
            pendingCodeCallSignals.delete(id)
            if (settled) return
            const errMsg = err instanceof Error ? err.message : String(err)
            child.stdin.write(
              encode({ type: 'code_result', callId: id, ok: false, message: errMsg }),
            )
          })
        return
      }

      if (msg.type === 'fatal') {
        emit({
          sessionId: doc.sessionId,
          workflowId: doc.id,
          runId,
          kind: 'workflow_error',
          ts: Date.now(),
          message: msg.message,
        })
        child.kill()
        finalize('error')
        return
      }
    })
  })
}
