import { ipcMain, BrowserWindow } from 'electron'
import { z } from 'zod'
import { readFileSync, writeFileSync } from 'fs'
import { join } from 'path'
import { FatiaoErrorCode, PermissionConfigSchema } from '@fatiao/shared'
import type { PermissionConfig } from '@fatiao/shared'
import { run } from './agent/host'
import type { AgentStepResult, AgentEvent, AgentEventKind } from './agent/types'
import { runRegistry, type RunMode } from './agent/runRegistry'
import { resolveLlmConfig, hasPiCredentials } from './agent/llmConfig'
import { hasConfiguredPiAuth, listRunnableChatOptions, providerHasPiAuth, resolveAutoModelOverride } from './agent/modelAuth'
import { buildAttachmentContext } from './agent/attachmentContext'
import { getMainSettings } from './settings/store'
import { appendDiag } from './agent/agentDiag'
import { resolveLlmDataRoot } from './agent/llmConfig'
import { resolveSessionCwd, ensureSessionDir } from './session/store'
import { withAgentSessionId, withAgentRunId } from './agent/runContext'
import { clearRun } from './agent/toolCircuitBreaker'
import { cancelAllSubagents } from './agent/subagent/subagentStore'
import { SUBAGENT_STATE_FILE } from './agent/subagent/subagentPaths'
import { pluginEvents } from './agent/pluginEvents'
import { isAllowedPluginEvent } from './agent/bridgePolicy'
import { answerAskUser, beginAskUserRunContext, endAskUserRunContext, setAskUserWindowGetter } from './agent/askUserUi'
import {
  beginApprovalRunContext,
  endApprovalRunContext,
  resolveApproval,
  resolveAllForRun,
  setApprovalWindowGetter,
} from './agent/approvalQueue'
import { beginTodoRunContext, endTodoRunContext } from './agent/todo/todoStore'
import { setAgentGoalRunner } from './agent/runAgentGoal'
import { setKnowledgeScope, clearKnowledgeScope } from './tools/knowledgeTools'
import { getNames, isIngested } from './knowledge/kbStore'
// Dynamic import: @earendil-works/pi-coding-agent is ESM-only (no CJS exports).
// Static require crashes Electron main load before the window opens.

const TODO_STATE_FILE = 'todo-state.json'

function resolveSessionStateDir(sessionId: string): string | null {
  try {
    return resolveSessionCwd(sessionId, resolveLlmDataRoot())
  } catch {
    return null
  }
}

function writeSessionState(sessionId: string, file: string, data: unknown): void {
  const dir = resolveSessionStateDir(sessionId)
  if (!dir) return
  try {
    writeFileSync(join(dir, file), JSON.stringify(data))
  } catch {
    // best-effort persistence — never crash a run over a snapshot write
  }
}

function readSessionState<T>(sessionId: string, file: string): T | null {
  const dir = resolveSessionStateDir(sessionId)
  if (!dir) return null
  try {
    return JSON.parse(readFileSync(join(dir, file), 'utf8')) as T
  } catch {
    return null
  }
}

export const RunSchema = z.object({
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
  permissionMode: z
    .union([PermissionConfigSchema, z.enum(['default', 'full'])])
    .default({ approval: 'ask' }),
  editLastUser: z.boolean().optional(),
  knowledgeBaseIds: z.array(z.string().min(1)).max(8).optional(),
  attachments: z
    .array(
      z.object({
        name: z.string().min(1),
        relPath: z.string().min(1),
        size: z.number().optional(),
      }),
    )
    .max(20)
    .default([]),
})

export const WarmupSchema = z.object({
  sessionId: z.string().min(1),
})

/**
 * Rollback-window shim: accept legacy 'default'|'full' strings and the new
 * PermissionConfig object, always returning PermissionConfig.
 * 'default' → ask (approval required).
 * 'full'    → never (auto-approve).
 */
export function normalizePermissionConfig(
  input: PermissionConfig | 'default' | 'full',
): PermissionConfig {
  if (typeof input !== 'string') return input
  if (input === 'full') return { approval: 'never' }
  return { approval: 'ask' }
}

export type ResolvedRunPath = 'rpc' | 'sandboxed-rpc'

/**
 * Run-path policy. Pure + exported for the plain-node selfcheck.
 * - elevated or sandbox → sandboxed rpc spawn (restricted token + egress + hook).
 * - otherwise → unsandboxed rpc child.
 */
export function resolveRunPath(
  agentSandbox: boolean,
  elevated: boolean | null,
): ResolvedRunPath {
  return agentSandbox || elevated === true ? 'sandboxed-rpc' : 'rpc'
}

/**
 * Pure sender check (exported for plain-node selfcheck).
 * Accepts a WebContents (event.sender) or a WebFrameMain (event.senderFrame).
 * - WebContents: trusted iff its id equals the main window's webContents id.
 * - WebFrameMain: trusted iff its top frame is the main window's main frame
 *   (same frameTreeNodeId, falling back to processId+routingId).
 */
export function isTrustedSender(sender: unknown, mainWebContents: unknown): boolean {
  if (!sender || !mainWebContents) return false
  const s = sender as { id?: unknown; top?: unknown }
  const main = mainWebContents as { id?: unknown; mainFrame?: unknown }

  const mainId = main.id
  if (typeof s.id === 'number' && typeof mainId === 'number') {
    return s.id === mainId
  }

  const top = s.top
  const mainFrame = main.mainFrame
  if (top && mainFrame) return frameIdsEqual(top, mainFrame)
  return false
}

function frameIdsEqual(a: unknown, b: unknown): boolean {
  const fa = a as { frameTreeNodeId?: unknown; processId?: unknown; routingId?: unknown }
  const fb = b as { frameTreeNodeId?: unknown; processId?: unknown; routingId?: unknown }
  if (typeof fa.frameTreeNodeId === 'number' && typeof fb.frameTreeNodeId === 'number') {
    return fa.frameTreeNodeId === fb.frameTreeNodeId
  }
  if (
    typeof fa.processId === 'number' &&
    typeof fa.routingId === 'number' &&
    typeof fb.processId === 'number' &&
    typeof fb.routingId === 'number'
  ) {
    return fa.processId === fb.processId && fa.routingId === fb.routingId
  }
  return false
}

async function pickMode(steps: unknown[] | undefined, modelOverride?: { providerId: string; modelId: string }): Promise<RunMode> {
  if (steps && steps.length > 0) return 'steps'
  const modeEnv = (process.env['FATIAO_AGENT_MODE'] || '').trim()
  if (modeEnv === 'mock') return 'mock'

  if (modelOverride) {
    if (await providerHasPiAuth(modelOverride.providerId)) return 'pi'
    return 'mock'
  }

  // legacy env/file key
  const llm = resolveLlmConfig()
  if (modeEnv === 'pi' || hasPiCredentials(llm)) return 'pi'
  try {
    if (await hasConfiguredPiAuth()) return 'pi'
  } catch {
    // modelAuth dataRoot not ready
  }
  return 'mock'
}

export function registerAgentIpc(getMainWindow: () => BrowserWindow | null): void {
  setAskUserWindowGetter(getMainWindow)
  setApprovalWindowGetter(getMainWindow)

  ipcMain.handle('agent:answer', async (e, params: unknown) => {
    if (!isTrustedSender(e.senderFrame ?? e.sender, getMainWindow()?.webContents)) {
      return { ok: false, message: '拒绝：IPC 发送方不是主窗口', fatiaoCode: FatiaoErrorCode.IPC_SENDER }
    }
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

  // ── Core execution: run a single goal (beginRun → execute → finishRun) ──
  // Caller must ensure session is idle before calling.
  async function executeGoal(
    sessionId: string,
    goalStr: string,
    steps: unknown[] | undefined,
    modelOverride: { providerId: string; modelId: string } | undefined,
    permissionMode: PermissionConfig = { approval: 'ask' },
    editLastUser = false,
    knowledgeBaseIds?: string[],
    attachments?: Array<{ name: string; relPath: string; size?: number }>,
  ): Promise<{ ok: boolean; message?: string; value?: unknown; fatiaoCode?: string }> {
    // KB scope: validate ids + build id+name pairs before beginRun so a bad
    // id rejects early (E_KB_NOT_FOUND); the per-session jail attaches only
    // after beginRun succeeds so the early E_SESSION_RUNNING return never
    // leaks a stale scope onto an already-running session.
    let kbs: Array<{ id: string; name: string }> | undefined
    if (knowledgeBaseIds && knowledgeBaseIds.length > 0) {
      const names = getNames(knowledgeBaseIds)
      const missing = knowledgeBaseIds.find((id) => !names[id])
      if (missing) {
        return { ok: false, message: '知识库不存在', fatiaoCode: 'E_KB_NOT_FOUND' }
      }
      const notIngested = knowledgeBaseIds.find((id) => !isIngested(id))
      if (notIngested) {
        return {
          ok: false,
          message: '知识库尚未入库文档，请先上传文件',
          fatiaoCode: FatiaoErrorCode.KB_NOT_INGESTED,
        }
      }
      kbs = knowledgeBaseIds.map((id) => ({ id, name: names[id] }))
    }

    if (attachments && attachments.length > 0) {
      goalStr = goalStr + buildAttachmentContext(resolveSessionStateDir(sessionId), attachments)
    }

    let effectiveOverride = modelOverride
    if (effectiveOverride && !(await providerHasPiAuth(effectiveOverride.providerId))) {
      effectiveOverride = undefined
    }
    const envLocked = !!(process.env['FATIAO_LLM_PROVIDER']?.trim() && process.env['FATIAO_LLM_MODEL']?.trim())
    if (!effectiveOverride && !envLocked) {
      const auto = await resolveAutoModelOverride()
      if (auto) effectiveOverride = auto
      else {
        const runnable = await listRunnableChatOptions()
        if (runnable.length > 0) effectiveOverride = runnable[0]
      }
    }
    const mode = await pickMode(steps, effectiveOverride)
    const handle = runRegistry.beginRun(sessionId, mode)
    if (!handle) {
      return { ok: false, message: '内部错误：会话仍在运行', fatiaoCode: 'E_SESSION_RUNNING' }
    }

    if (knowledgeBaseIds && knowledgeBaseIds.length > 0) {
      setKnowledgeScope(sessionId, knowledgeBaseIds)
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
      if (event.kind === 'todo' && Array.isArray(event.tasks)) {
        writeSessionState(sessionId, TODO_STATE_FILE, {
          tasks: event.tasks,
          nextId: event.nextId ?? 0,
          ts: event.ts,
          runId: handle.runId,
        })
      } else if (
        event.kind === 'subagent' &&
        Array.isArray(event.agents) &&
        event.agents.length === 0
      ) {
        writeSessionState(sessionId, SUBAGENT_STATE_FILE, {
          agents: event.agents,
          ts: event.ts,
          runId: event.runId,
        })
      } else if (event.kind === 'done' || event.kind === 'error' || event.kind === 'cancelled') {
        // Terminal: wipe stale todo state so a restart never replays an old run's tasks
        writeSessionState(sessionId, TODO_STATE_FILE, {
          tasks: [],
          nextId: 0,
          ts: event.ts,
          runId: handle.runId,
        })
      }
      win?.webContents.send('agent:log', event)
      // ── Plugin bus mirrors — reuse event fields, bus filters by payload.sessionId ──
      if (event.kind === 'done') {
        pluginEvents.emit('agent:done', {
          sessionId,
          runId: event.runId,
          ok: event.ok === true,
          ts: event.ts,
          kind: 'done',
          isSubagent: false,
        })
      } else if (event.kind === 'error') {
        pluginEvents.emit('agent:error', {
          sessionId,
          runId: event.runId,
          message: event.message,
          ts: event.ts,
          kind: 'error',
          isSubagent: false,
        })
      } else if (event.kind === 'todo' && Array.isArray(event.tasks)) {
        pluginEvents.emit('todo:updated', {
          sessionId,
          runId: event.runId,
          tasks: event.tasks,
          nextId: event.nextId,
          ts: event.ts,
        })
      } else if (event.kind === 'tool_start' && event.call) {
        pluginEvents.emit('tool:call', {
          sessionId,
          runId: event.runId,
          name: event.call.name,
          args: event.call.args,
          ts: event.ts,
        })
      } else if (event.kind === 'tool_end' && event.call) {
        pluginEvents.emit('tool:result', {
          sessionId,
          runId: event.runId,
          name: event.call.name,
          ok: event.ok,
          result: event.result,
          ts: event.ts,
        })
        // Fake artifact.create tool_end (piSession emitFakeCreateCard / hostRunner) = artifact created.
        if (event.ok === true && event.call.name === 'artifact.create') {
          const meta = event.result as { id?: unknown; format?: unknown; title?: unknown } | undefined
          pluginEvents.emit('artifact:created', {
            sessionId,
            runId: event.runId,
            artifactId: meta?.id,
            format: meta?.format,
            title: meta?.title,
            ts: event.ts,
          })
        }
      }
    }

    try {
      return await withAgentSessionId(sessionId, () =>
        withAgentRunId(handle.runId, async () => {
        if (mode === 'pi') {
          // One runViaRpc call for both arms. sandboxed-rpc wraps the RPC
          // child in the restricted token + egress proxy + rpcSandboxHook.
          const agentSandbox = getMainSettings().agentSandbox && process.platform === 'win32'
          let elevated: boolean | null = null
          if (process.platform === 'win32') {
            const { queryProcessElevation } = await import('./agent/sandbox/winToken')
            elevated = queryProcessElevation()
          }
          // Product pi path must advertise both HITL contexts too — Stage-2
          // tools (approval queue / ask-user questionnaire) reject runs
          // without them. steps/mock below begin their own contexts.
          beginApprovalRunContext(sessionId, handle.runId, emit, permissionMode)
          beginAskUserRunContext(sessionId, handle.runId, emit)
          beginTodoRunContext(sessionId, handle.runId, emit)
          try {
            // Subagent context must be live BEFORE runViaRpc so parent RPC
            // child Agent/get_subagent_result/steer_subagent tool calls can
            // resolve the host-side SubagentManager. Dynamic import keeps the
            // selfcheck stubs working (they only stub cancelAllSubagents).
            const { beginSubagentRunContext } = await import(
              './agent/subagent/subagentStore'
            )
            beginSubagentRunContext(sessionId, handle.runId, emit, handle.controller.signal, {
              sessionCwd: resolveSessionCwd(sessionId, resolveLlmDataRoot()),
              dataRoot: resolveLlmDataRoot(),
              sandbox: resolveRunPath(agentSandbox, elevated) === 'sandboxed-rpc',
              modelOverride: effectiveOverride ?? undefined,
              // SubagentRunDeps.permissionMode is the dead 'default'|'full' shim.
              permissionMode: permissionMode.approval === 'never' ? 'full' : 'default',
            })
            const { runViaRpc } = await import('./agent/rpc/rpcHost')
            const result = await runViaRpc({
              sessionId,
              runId: handle.runId,
              goal: goalStr,
              signal: handle.controller.signal,
              modelOverride: effectiveOverride ?? undefined,
              permissionMode,
              editLastUser,
              kbs,
              sandbox: resolveRunPath(agentSandbox, elevated) === 'sandboxed-rpc',
              onEvent: (frame) => {
                // rpcHost already maps pi frames into AgentEvent shape
                // (`kind` + sessionId + runId); raw pi frames are dropped.
                const f = frame as { kind?: unknown; sessionId?: unknown; runId?: unknown } | null
                if (
                  f &&
                  typeof f === 'object' &&
                  typeof f.kind === 'string' &&
                  f.sessionId === sessionId &&
                  f.runId === handle.runId
                ) {
                  emit(frame as AgentEvent)
                }
              },
            })
            const kind: AgentEventKind =
              handle.controller.signal.aborted || result.stopReason === 'aborted'
                ? 'cancelled'
                : result.stopReason === 'error'
                  ? 'error'
                  : result.ok
                    ? 'done'
                    : 'error'
            let emitMessage = result.message
            let fatiaoCode: string | undefined
            if (kind === 'error') {
              const { classifyAgentError } = await import('./agent/agentErrors')
              const c = classifyAgentError(result.errorMessage || result.message)
              emitMessage = c.message
              fatiaoCode = c.code
            }
            emit({
              sessionId,
              runId: handle.runId,
              kind,
              ts: Date.now(),
              ok: result.ok,
              message: emitMessage,
              fatiaoCode,
            })
            runRegistry.finishRun(sessionId, kind, handle.runId)
            if (result.ok && !handle.controller.signal.aborted) {
              const { scheduleHostFollowUps } = await import('./agent/followUps')
              scheduleHostFollowUps({
                sessionId,
                runId: handle.runId,
                goal: goalStr,
                events: runRegistry.getEvents(sessionId),
                signal: handle.controller.signal,
                modelOverride: effectiveOverride ?? undefined,
                emit,
              })
            }
            return result.ok ? { ok: true, value: result } : { ok: false, message: result.message }
          } finally {
            // Order matters: drain children BEFORE approval context is dropped
            // so gated child tools can still park while aborting.
            const { cancelAndDrainSubagents, endSubagentRunContext } = await import(
              './agent/subagent/subagentStore'
            )
            await cancelAndDrainSubagents(sessionId, 'parent_end')
            endSubagentRunContext(sessionId)
            endTodoRunContext(sessionId)
            endApprovalRunContext(handle.runId)
            endAskUserRunContext(sessionId)
          }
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

        beginApprovalRunContext(sessionId, handle.runId, emit, permissionMode)
        try {
          const result = await run(goalStr, { steps, runId: handle.runId, onLog, signal: handle.controller.signal, kbs })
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
        } finally {
          endApprovalRunContext(handle.runId)
        }
        }),
      )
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
    } finally {
      clearRun(sessionId, handle.runId);
      clearKnowledgeScope(sessionId);
    }
  }

  // ── Drain queued goals for session after terminal ──
  // drainingSessions: marks a session whose drain loop is between dequeue and
  // the next run's beginRun (isRunning=false + queueLength=0 momentarily).
  // subscribe.busy includes it so the renderer never sees a false idle and
  // wrongly clears running (Stop button) while the next queued goal is about
  // to start.
  const drainingSessions = new Set<string>()
  // Last sessionId seen by agent:subscribe (reattach) — diff = session switch.
  let lastPluginSessionId: string | null = null
  async function tryDrainQueue(sessionId: string): Promise<void> {
    if (drainingSessions.has(sessionId)) return
    drainingSessions.add(sessionId)
    try {
      while (!runRegistry.isRunning(sessionId)) {
        const item = runRegistry.peekQueue(sessionId)
        if (!item) return
        try {
          const result = await executeGoal(sessionId, item.goal, item.steps, item.modelOverride, item.permissionMode, item.editLastUser, item.knowledgeBaseIds, item.attachments)
          // If beginRun failed (session still running), don't pop — retry next drain
          if (!result.ok && result.fatiaoCode === 'E_SESSION_RUNNING') {
            return
          }
          runRegistry.dequeue(sessionId)
          item.resolve(result)
        } catch (err) {
          runRegistry.dequeue(sessionId)
          item.reject(err instanceof Error ? err : new Error(String(err)))
        }
        // Loop: if executeGoal left session idle (terminal) and queue has more, continue
      }
    } finally {
      drainingSessions.delete(sessionId)
    }
  }

  async function submitGoal(
    sessionId: string,
    goalStr: string,
    steps: unknown[] | undefined,
    modelOverride: { providerId: string; modelId: string } | undefined,
    permissionMode: PermissionConfig,
    editLastUser = false,
    knowledgeBaseIds?: string[],
    attachments?: Array<{ name: string; relPath: string; size?: number }>,
  ): Promise<{ ok: boolean; message?: string; value?: unknown; fatiaoCode?: string }> {
    const enqueueAwait = (): Promise<{ ok: boolean; message?: string; value?: unknown; fatiaoCode?: string }> =>
      new Promise((resolve) => {
        const enqResult = runRegistry.enqueue(sessionId, {
          goal: goalStr,
          steps: steps as { name: string; args?: unknown }[] | undefined,
          modelOverride,
          permissionMode,
          editLastUser,
          knowledgeBaseIds,
          attachments,
          enqueuedAt: Date.now(),
          resolve,
          reject: (err: Error) => {
            resolve({ ok: false, message: err.message })
          },
        })
        if (!enqResult.ok) {
          resolve({ ok: false, message: enqResult.message })
        }
        // Otherwise pending until tryDrainQueue resolves this item
      })

    // Busy or non-empty queue → enqueue (FIFO). Kick drain if idle-but-queued
    // (orphan queue) so items are not stuck without an active run.
    // Race: two idle agent:run both pass isRunning → second beginRun null
    // (E_SESSION_RUNNING) → enqueue, not surface as internal error.
    if (runRegistry.isRunning(sessionId) || runRegistry.queueLength(sessionId) > 0) {
      const pending = enqueueAwait()
      if (!runRegistry.isRunning(sessionId)) {
        void tryDrainQueue(sessionId)
      }
      return pending
    }

    const result = await executeGoal(sessionId, goalStr, steps, modelOverride, permissionMode, editLastUser, knowledgeBaseIds, attachments)
    if (!result.ok && result.fatiaoCode === 'E_SESSION_RUNNING') {
      return enqueueAwait()
    }
    await tryDrainQueue(sessionId)
    return result
  }

  setAgentGoalRunner(async ({ sessionId, goal, permissionMode, modelOverride }) => {
    return submitGoal(
      sessionId,
      goal,
      undefined,
      modelOverride,
      normalizePermissionConfig(permissionMode ?? 'default'),
    )
  })

  ipcMain.handle('agent:run', async (e, params: unknown) => {
    if (!isTrustedSender(e.senderFrame ?? e.sender, getMainWindow()?.webContents)) {
      return { ok: false, message: '拒绝：IPC 发送方不是主窗口', fatiaoCode: FatiaoErrorCode.IPC_SENDER }
    }
    const parsed = RunSchema.safeParse(params)
    if (!parsed.success) {
      return { ok: false, message: parsed.error.issues.map((i) => i.message).join('; ') }
    }

    const { sessionId, goal, steps, modelOverride, permissionMode, editLastUser, knowledgeBaseIds, attachments } = parsed.data
    return submitGoal(
      sessionId,
      goal ?? '',
      steps,
      modelOverride,
      normalizePermissionConfig(permissionMode),
      editLastUser ?? false,
      knowledgeBaseIds,
      attachments,
    )
  })

  ipcMain.handle('agent:warmup', async (e, params: unknown) => {
    if (!isTrustedSender(e.senderFrame ?? e.sender, getMainWindow()?.webContents)) {
      return { ok: false, message: '拒绝：IPC 发送方不是主窗口', fatiaoCode: FatiaoErrorCode.IPC_SENDER }
    }
    const parsed = WarmupSchema.safeParse(params)
    if (!parsed.success) {
      return { ok: false, message: parsed.error.issues.map((i) => i.message).join('; ') }
    }

    // Fail-open by design: warmup is best-effort and must never throw to the
    // renderer, so a racing agent:run is never blocked or errored by it.
    const { sessionId } = parsed.data
    const dataRoot = resolveLlmDataRoot()
    try {
      // FIRST: real session folder must exist so cwd is a session dir, not workspace.
      ensureSessionDir(sessionId)
    } catch (err) {
      appendDiag(dataRoot, {
        scope: 'agentWarmup',
        level: 'warn',
        message: `ensureSessionDir failed: ${err instanceof Error ? err.message : String(err)}`,
      })
      return { ok: true }
    }
    // Same sandbox formula as runViaRpc so the warmed child's identity matches.
    const agentSandbox = getMainSettings().agentSandbox && process.platform === 'win32'
    let elevated: boolean | null = null
    if (process.platform === 'win32') {
      const { queryProcessElevation } = await import('./agent/sandbox/winToken')
      elevated = queryProcessElevation()
    }
    const { warmup } = await import('./agent/rpc/parentRpcPool')
    const result = await warmup({
      sessionId,
      runId: `warm-${sessionId}`,
      cwd: resolveSessionCwd(sessionId, dataRoot),
      sandbox: resolveRunPath(agentSandbox, elevated) === 'sandboxed-rpc',
      dataRoot,
      onEvent: () => {},
      signal: new AbortController().signal,
    })
    if (!result.ok) {
      appendDiag(dataRoot, {
        scope: 'agentWarmup',
        level: 'warn',
        message: result.message ?? 'warmup failed',
      })
    }
    return { ok: true }
  })

  // ── Approval ──
  ipcMain.handle('agent:approve', async (e, params: unknown) => {
    if (!isTrustedSender(e.senderFrame ?? e.sender, getMainWindow()?.webContents)) {
      return { ok: false, message: '拒绝：IPC 发送方不是主窗口', fatiaoCode: FatiaoErrorCode.IPC_SENDER }
    }
    const SingleSchema = z.object({
      requestId: z.string().min(1),
      approved: z.boolean(),
    })
    const BulkSchema = z.object({
      sessionId: z.string().min(1),
      runId: z.string().min(1),
      approved: z.boolean(),
      all: z.literal(true),
    })

    const bulk = BulkSchema.safeParse(params)
    if (bulk.success) {
      const { sessionId, runId, approved } = bulk.data
      const count = resolveAllForRun(sessionId, runId, approved)
      return { ok: true, value: { resolved: count } }
    }

    const single = SingleSchema.safeParse(params)
    if (!single.success) {
      return { ok: false, message: single.error.issues.map((i) => i.message).join('; ') }
    }
    const { requestId, approved } = single.data
    return resolveApproval(requestId, approved)
  })

  /** Cancel current run AND clear the per-session FIFO queue. */
  ipcMain.handle('agent:cancel', async (e, params: unknown) => {
    if (!isTrustedSender(e.senderFrame ?? e.sender, getMainWindow()?.webContents)) {
      return { ok: false, message: '拒绝：IPC 发送方不是主窗口', fatiaoCode: FatiaoErrorCode.IPC_SENDER }
    }
    const CancelSchema = z.object({ sessionId: z.string().min(1) })
    const parsed = CancelSchema.safeParse(params)
    if (!parsed.success) {
      return { ok: false, message: parsed.error.issues.map((i) => i.message).join('; ') }
    }

    const { sessionId } = parsed.data
    const aborted = runRegistry.abortRun(sessionId)
    // Belt-and-suspenders: cancel children even if parent signal listener is late/missing
    // (sandbox race, end-context order). Per-session manager only.
    cancelAllSubagents(sessionId, 'parent_abort')
    const cleared = runRegistry.clearQueue(sessionId)
    for (const item of cleared) {
      item.resolve({ ok: false, message: '队列已清空', fatiaoCode: 'E_QUEUE_CLEARED' })
    }
    return aborted
      ? { ok: true }
      : { ok: true, value: { alreadyIdle: true } }
  })

  /** Replay ring buffer + status for reattach after reload / session switch. */
  ipcMain.handle('agent:subscribe', async (e, params: unknown) => {
    if (!isTrustedSender(e.senderFrame ?? e.sender, getMainWindow()?.webContents)) {
      return { ok: false, message: '拒绝：IPC 发送方不是主窗口', fatiaoCode: FatiaoErrorCode.IPC_SENDER }
    }
    const Schema = z.object({ sessionId: z.string().min(1) })
    const parsed = Schema.safeParse(params)
    if (!parsed.success) {
      return { ok: false, message: parsed.error.issues.map((i) => i.message).join('; ') }
    }
    const { sessionId } = parsed.data
    // Renderer reattaches (agent:subscribe) on every active-session change, so
    // the subscribe is the main-side session switch signal — sessionIpc has no
    // switch hook. Reload re-subscribes the same id → no spurious emit.
    if (lastPluginSessionId !== null && lastPluginSessionId !== sessionId) {
      pluginEvents.emit('session:switched', {
        from: lastPluginSessionId,
        to: sessionId,
        ts: Date.now(),
        sessionId,
      })
    }
    lastPluginSessionId = sessionId
    const run = runRegistry.getRun(sessionId)
    const rehydrated: AgentEvent[] = []
    const subState = readSessionState<{ agents?: unknown; ts?: number; runId?: string }>(
      sessionId,
      SUBAGENT_STATE_FILE,
    )
    // Persisted snapshots are only valid for the run the registry currently
    // tracks: a stale snapshot from an older run must never replay on
    // re-subscribe / session switch.
    if (
      subState &&
      Array.isArray(subState.agents) &&
      !(subState.runId && subState.runId !== run?.runId)
    ) {
      rehydrated.push({
        sessionId,
        runId: subState.runId ?? run?.runId ?? '',
        kind: 'subagent',
        ts: subState.ts ?? 0,
        agents: subState.agents as AgentEvent['agents'],
      })
    }
    const todoState = readSessionState<{ tasks?: unknown; nextId?: number; ts?: number; runId?: string }>(
      sessionId,
      TODO_STATE_FILE,
    )
    if (
      todoState &&
      Array.isArray(todoState.tasks) &&
      !(todoState.runId && todoState.runId !== run?.runId)
    ) {
      rehydrated.push({
        sessionId,
        runId: todoState.runId ?? run?.runId ?? '',
        kind: 'todo',
        ts: todoState.ts ?? 0,
        tasks: todoState.tasks as AgentEvent['tasks'],
        nextId: todoState.nextId ?? 0,
      })
    }
    return {
      ok: true,
      value: {
        sessionId,
        status: runRegistry.getStatus(sessionId),
        runId: run?.runId,
        mode: run?.mode,
        events: [...rehydrated, ...runRegistry.getEvents(sessionId)],
        // busy = active run OR pending queue OR mid-drain (renderer keeps Stop/running chrome)
        queueLength: runRegistry.queueLength(sessionId),
        busy:
          runRegistry.isRunning(sessionId) ||
          runRegistry.queueLength(sessionId) > 0 ||
          drainingSessions.has(sessionId),
      },
    }
  })

  // ── Plugin event bus subscriptions ──
  const PluginEventSubSchema = z.object({
    sessionId: z.string().min(1),
    events: z.array(z.string().min(1)).min(1).max(20),
    excludeSubagent: z.boolean().optional(),
  })

  ipcMain.handle('plugin:subscribe', async (e, params: unknown) => {
    if (!isTrustedSender(e.senderFrame ?? e.sender, getMainWindow()?.webContents)) {
      return { ok: false, message: '拒绝：IPC 发送方不是主窗口', fatiaoCode: FatiaoErrorCode.IPC_SENDER }
    }
    const parsed = PluginEventSubSchema.safeParse(params)
    if (!parsed.success) {
      return { ok: false, message: parsed.error.issues.map((i) => i.message).join('; ') }
    }
    const { sessionId, events, excludeSubagent } = parsed.data
    const denied = events.find((name) => !isAllowedPluginEvent(name))
    if (denied) {
      return { ok: false, message: `未授权的插件事件：${denied}`, fatiaoCode: 'E_DENIED' }
    }
    pluginEvents.subscribe(sessionId, e.sender, events, excludeSubagent === true)
    return { ok: true, value: { subscribed: events } }
  })

  ipcMain.handle('plugin:unsubscribe', async (e, params: unknown) => {
    if (!isTrustedSender(e.senderFrame ?? e.sender, getMainWindow()?.webContents)) {
      return { ok: false, message: '拒绝：IPC 发送方不是主窗口', fatiaoCode: FatiaoErrorCode.IPC_SENDER }
    }
    const parsed = PluginEventSubSchema.safeParse(params)
    if (!parsed.success) {
      return { ok: false, message: parsed.error.issues.map((i) => i.message).join('; ') }
    }
    const { sessionId, events } = parsed.data
    const denied = events.find((name) => !isAllowedPluginEvent(name))
    if (denied) {
      return { ok: false, message: `未授权的插件事件：${denied}`, fatiaoCode: 'E_DENIED' }
    }
    pluginEvents.unsubscribe(sessionId, e.sender, events)
    return { ok: true }
  })
}
