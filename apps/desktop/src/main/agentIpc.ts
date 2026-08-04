import { ipcMain, BrowserWindow } from 'electron'
import { z } from 'zod'
import { run } from './agent/host'
import type { AgentStepResult, AgentEvent, AgentEventKind } from './agent/types'
import { runRegistry, type RunMode } from './agent/runRegistry'
import { resolveLlmConfig, hasPiCredentials } from './agent/llmConfig'
import { hasConfiguredPiAuth, migrateLegacyLlmJsonIfNeeded, providerHasPiAuth } from './agent/modelAuth'
import { getMainSettings } from './settings/store'
import { appendDiag } from './agent/agentDiag'
import { resolveLlmDataRoot } from './agent/llmConfig'
import { withAgentSessionId } from './agent/runContext'
import { answerAskUser, setAskUserWindowGetter } from './agent/askUserUi'
// Dynamic import: @earendil-works/pi-coding-agent is ESM-only (no CJS exports).
// Static require crashes Electron main load before the window opens.

const RunSchema = z.object({
  sessionId: z.string().min(1),
  goal: z.string().optional(),
  steps: z
    .array(
      z.object({
        name: z.string().min(1),
        args: z.unknown().optional(),
      }),
    )
    .optional(),
  modelOverride: z
    .object({
      providerId: z.string().min(1),
      modelId: z.string().min(1),
    })
    .optional(),
})

async function pickMode(steps: unknown[] | undefined, modelOverride?: { providerId: string; modelId: string }): Promise<RunMode> {
  if (steps && steps.length > 0) return 'steps'
  const modeEnv = (process.env['FATIAO_AGENT_MODE'] || '').trim()
  if (modeEnv === 'mock') return 'mock'

  if (modelOverride) {
    await migrateLegacyLlmJsonIfNeeded().catch(() => {})
    if (await providerHasPiAuth(modelOverride.providerId)) return 'pi'
    return 'mock'
  }

  // legacy env/file key
  const llm = resolveLlmConfig()
  if (modeEnv === 'pi' || hasPiCredentials(llm)) return 'pi'
  try {
    await migrateLegacyLlmJsonIfNeeded()
    if (await hasConfiguredPiAuth()) return 'pi'
  } catch {
    // modelAuth dataRoot not ready
  }
  return 'mock'
}

export function registerAgentIpc(getMainWindow: () => BrowserWindow | null): void {
  setAskUserWindowGetter(getMainWindow)

  ipcMain.handle('agent:answer', async (_e, params: unknown) => {
    const Schema = z.object({
      requestId: z.string().min(1),
      // string | boolean | null (cancel)
      value: z.union([z.string(), z.boolean(), z.null()]).optional(),
    })
    const parsed = Schema.safeParse(params)
    if (!parsed.success) {
      return { ok: false, message: parsed.error.issues.map((i) => i.message).join('; ') }
    }
    const { requestId, value } = parsed.data
    return answerAskUser(requestId, value === undefined ? null : value)
  })

  ipcMain.handle('agent:run', async (_e, params: unknown) => {
    const parsed = RunSchema.safeParse(params)
    if (!parsed.success) {
      return { ok: false, message: parsed.error.issues.map((i) => i.message).join('; ') }
    }

    const { sessionId, goal, steps, modelOverride } = parsed.data
    const goalStr = goal ?? ''
    const mode = await pickMode(steps, modelOverride)

    // Serialize same-session runs: abort previous, await its jsonl writer to settle
    if (runRegistry.getRun(sessionId)?.status === 'running') {
      runRegistry.abortRun(sessionId)
      await runRegistry.waitUntilIdle(sessionId)
    }

    const handle = runRegistry.beginRun(sessionId, mode)
    if (!handle) {
      return { ok: false, message: '并发智能体运行数已达上限（最多 3 个）' }
    }

    // ── diag: beginRun ───────────────────────────────────────────
    {
      const sandboxWanted = mode === 'pi' && getMainSettings().agentSandbox && process.platform === 'win32'
      const diagDataRoot = resolveLlmDataRoot()
      appendDiag(diagDataRoot, {
        phase: 'beginRun',
        sessionId,
        runId: handle.runId,
        mode,
        sandboxWanted,
        platform: process.platform,
        ts: Date.now(),
      })
    }

    const win = getMainWindow()
    // Only buffer + push live events for this runId (stale async no-ops)
    const emit = (event: AgentEvent) => {
      if (!runRegistry.pushEvent(sessionId, event)) return
      win?.webContents.send('agent:log', event)
    }

    try {
      return await withAgentSessionId(sessionId, async () => {
        if (mode === 'pi') {
          const sandboxWanted = getMainSettings().agentSandbox && process.platform === 'win32'
          if (sandboxWanted) {
            const { runPiGoalSandboxed } = await import('./agent/sandbox/hostRunner')
            const result = await runPiGoalSandboxed(goalStr, {
              sessionId,
              runId: handle.runId,
              signal: handle.controller.signal,
              onEvent: emit,
              modelOverride: modelOverride ?? undefined,
            })
            const kind: AgentEventKind = handle.controller.signal.aborted
              ? 'cancelled'
              : result.ok
                ? 'done'
                : 'error'
            runRegistry.finishRun(sessionId, kind, handle.runId)
            return result.ok ? { ok: true, value: result } : { ok: false, message: result.message }
          }
          const { runPiGoal } = await import('./agent/piSession')
          const result = await runPiGoal(goalStr, {
            sessionId,
            runId: handle.runId,
            signal: handle.controller.signal,
            onEvent: emit,
            modelOverride: modelOverride ?? undefined,
          })
          const kind: AgentEventKind = handle.controller.signal.aborted
            ? 'cancelled'
            : result.ok
              ? 'done'
              : 'error'
          runRegistry.finishRun(sessionId, kind, handle.runId)
          return result.ok ? { ok: true, value: result } : { ok: false, message: result.message }
        }

        // steps | mock — sequential host + MockPlanner
        const onLog = (s: AgentStepResult) => {
          const now = Date.now()
          emit({
            sessionId,
            runId: handle.runId,
            kind: 'tool_start',
            ts: now,
            call: s.call,
          })
          emit({
            sessionId,
            runId: handle.runId,
            kind: 'tool_end',
            ts: now,
            call: s.call,
            ok: s.ok,
            result: s.value,
            message: s.message,
          })
        }

        const result = await run(goalStr, { steps, onLog, signal: handle.controller.signal })
        const kind: AgentEventKind = handle.controller.signal.aborted
          ? 'cancelled'
          : result.ok
            ? 'done'
            : 'error'
        emit({
          sessionId,
          runId: handle.runId,
          kind,
          ts: Date.now(),
          ok: result.ok,
          message: result.message,
        })
        runRegistry.finishRun(sessionId, kind, handle.runId)
        if (handle.controller.signal.aborted) {
          return { ok: false, message: result.message || 'cancelled' }
        }
        return result.ok
          ? { ok: true, value: result }
          : { ok: false, message: result.message || 'failed', value: result }
      })
    } catch (err) {
      const kind: AgentEventKind = handle.controller.signal.aborted ? 'cancelled' : 'error'
      const raw = err instanceof Error ? err.message : String(err)
      const { classifyAgentError } = await import('./agent/agentErrors')
      const c = kind === 'cancelled' ? classifyAgentError('cancelled') : classifyAgentError(raw)
      emit({
        sessionId,
        runId: handle.runId,
        kind,
        ts: Date.now(),
        message: c.message,
        fatiaoCode: c.code,
      })
      runRegistry.finishRun(sessionId, kind, handle.runId)
      return { ok: false, message: c.message, fatiaoCode: c.code }
    }
  })

  ipcMain.handle('agent:cancel', async (_e, params: unknown) => {
    const CancelSchema = z.object({ sessionId: z.string().min(1) })
    const parsed = CancelSchema.safeParse(params)
    if (!parsed.success) {
      return { ok: false, message: parsed.error.issues.map((i) => i.message).join('; ') }
    }

    const { sessionId } = parsed.data
    const aborted = runRegistry.abortRun(sessionId)
    return aborted
      ? { ok: true }
      : { ok: true, value: { alreadyIdle: true } }
  })

  /** Replay ring buffer + status for reattach after reload / session switch. */
  ipcMain.handle('agent:subscribe', async (_e, params: unknown) => {
    const Schema = z.object({ sessionId: z.string().min(1) })
    const parsed = Schema.safeParse(params)
    if (!parsed.success) {
      return { ok: false, message: parsed.error.issues.map((i) => i.message).join('; ') }
    }
    const { sessionId } = parsed.data
    const run = runRegistry.getRun(sessionId)
    return {
      ok: true,
      value: {
        sessionId,
        status: runRegistry.getStatus(sessionId),
        runId: run?.runId,
        mode: run?.mode,
        events: runRegistry.getEvents(sessionId),
      },
    }
  })
}
