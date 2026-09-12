import { ipcMain, BrowserWindow } from 'electron'
import { z } from 'zod'
import { readFileSync, writeFileSync } from 'fs'
import { join } from 'path'
import { FatiaoErrorCode, FatiaoErrorMessageZh, PermissionConfigSchema } from '@fatiao/shared'
import type { PermissionConfig } from '@fatiao/shared'
import { MountsSchema, normalizeMounts } from './agent/mounts'
import { run } from './agent/host'
import type { AgentStepResult, AgentEvent, AgentEventKind } from './agent/types'
import { runRegistry, type RunMode, MAX_SESSION_QUEUE } from './agent/runRegistry'
import { resolveLlmConfig, hasPiCredentials } from './agent/llmConfig'
import { hasConfiguredPiAuth, listRunnableChatOptions, providerHasPiAuth } from './agent/modelAuth'
import { buildAttachmentContext, stripDisplayAttachmentSuffix } from './agent/attachmentContext'
import { getMainSettings, setMainSettings } from './settings/store'
import { appendDiag } from './agent/agentDiag'
import { resolveLlmDataRoot } from './agent/llmConfig'
import { resolveSessionCwd, getSessionEntry, ensureSessionDir } from './session/store'
import { broadcastSessionChanged } from './sessionIpc'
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
import { setResidentEventSink, getResident, followUpResident, promoteResident, clearResidentQueue, removeResidentQueued, editResidentQueued, initialTurnId } from './agent/residentSessions'
import { setKnowledgeScope, clearKnowledgeScope } from './tools/knowledgeTools'
import { invokePluginService } from './plugins/hostBridge'
import { knowledgeWanted } from './pluginHost/knowledgePort'
import { PLUGIN_ERR, PLUGIN_ERR_ZH } from './pluginHost/pluginErrors'
// Dynamic import: @earendil-works/pi-coding-agent is ESM-only (no CJS exports).
// Static require crashes Electron main load before the window opens.

const TODO_STATE_FILE = 'todo-state.json'

/**
 * Slice 1A: pass-through for the pi tool-call id on the plugin bus.
 *
 * agentIpc never mints an id — it only forwards the one the producer already
 * attached to `event.call`, unchanged, so `tool:call` and `tool:result` for the
 * same invocation carry the same value and plugin subscribers can join them.
 * Conditional spread (not `toolCallId: event.call.toolCallId`) keeps the payload
 * byte-identical for id-less rows, so pre-1A plugins see no schema change.
 *
 * Only the id travels — never `args` beyond what the bus already published, and
 * never any secret-bearing field.
 */
function toolCallIdField(event: AgentEvent): { toolCallId?: string } | Record<string, never> {
  const id = typeof event.call?.toolCallId === 'string' ? event.call.toolCallId : ''
  return id ? { toolCallId: id } : {}
}

/** KB name lookup via the knowledge pack (S11). Returns null on pack-missing. */
async function safeKbGetNames(ids: string[]): Promise<Record<string, string> | null> {
  try {
    return (await invokePluginService('knowledge', 'kbGetNames', { ids })) as
      | Record<string, string>
      | null
  } catch {
    return null
  }
}

/** True iff every given KB exists and has at least one ingested (done) file. */
async function kbAllIngested(ids: string[]): Promise<boolean> {
  for (const id of ids) {
    try {
      const ok = await invokePluginService('knowledge', 'kbIsIngested', { kbId: id })
      if (!ok) return false
    } catch {
      return false
    }
  }
  return true
}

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
  mounts: MountsSchema,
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

export type ResolvedRunPath = 'inproc' | 'sandboxed-worker'

/**
 * Run-path policy. Pure + exported for the plain-node selfcheck.
 * - sandbox on → sandboxed worker; sandbox off → inproc (elevated never drives path).
 */
export function resolveRunPath(
  agentSandbox: boolean,
  _elevated: boolean | null,
): ResolvedRunPath {
  return agentSandbox ? 'sandboxed-worker' : 'inproc'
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
  // Phase 2 / Slice 2.1: forward resident session queue_update + user_message
  // events to the renderer over the existing agent:log channel (no new IPC).
  setResidentEventSink((e) => {
    getMainWindow()?.webContents.send('agent:log', e)
  })
  // Phase 3 / Slice 3.1: same channel for sandboxed-worker resident forwarder frames.
  // Dynamic import keeps workerHost (and its electron/modelAuth transitive deps)
  // out of agentIpc's static graph so the schema selfcheck (which stubs electron)
  // still loads.
  import('./agent/sandbox/workerHost')
    .then((m) => m.setSandboxEventSink((e) => getMainWindow()?.webContents.send('agent:log', e)))
    .catch(() => {})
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
    // answerAskUser() emits a complete ask_user_answered event through the active
    // ask context (runId + title + text); the renderer idempotently handles it by
    // requestId (dismisses the modal + appends the trace row with question + answer).
    // A second raw send here was redundant and incomplete (runId: ''), so it is
    // removed — both events share the same agent:log transport, so the complete
    // event cannot fail where the raw send would succeed.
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
    onRunBegun?: () => void,
  ): Promise<{ ok: boolean; message?: string; value?: unknown; fatiaoCode?: string }> {
    // Self-heal ghost sessions: callers that hold a stale sessionId (e.g. the
    // connect-qq plugin cache after the user deleted the session) must not run
    // invisibly into the legacy workspace. If the id is tombstoned (deleted),
    // ensureSessionDir allocates a FRESH session id — we rebind `sessionId` to
    // it so the run stays visible AND the deleted session stays deleted.
    try {
      if (!getSessionEntry(sessionId)) {
        const ensured = ensureSessionDir(sessionId)
        if (ensured.recreated) {
          console.warn(
            `[agent:run] session ${sessionId} was deleted — running under fresh session ${ensured.sessionId}`,
          )
          sessionId = ensured.sessionId
        }
      }
      // Always broadcast: the renderer session list treats this as an
      // idempotent create (dedupes ids it already has) — heals stale list
      // state for plugin/automation sessions. A tombstoned id is never
      // broadcast again; the fresh id is broadcast instead.
      broadcastSessionChanged(sessionId)
    } catch {
      // never block the run on index recovery
    }
    // KB scope: validate ids + build id+name pairs before beginRun so a bad
    // id rejects early (E_KB_NOT_FOUND); the per-session jail attaches only
    // after beginRun succeeds so the early E_SESSION_RUNNING return never
    // leaks a stale scope onto an already-running session.
    let kbs: Array<{ id: string; name: string }> | undefined
    if (knowledgeBaseIds && knowledgeBaseIds.length > 0) {
      if (!knowledgeWanted(resolveLlmDataRoot())) {
        return {
          ok: false,
          message: PLUGIN_ERR_ZH.E_PLUGIN_DISABLED,
          fatiaoCode: PLUGIN_ERR.DISABLED,
        }
      }
      const names = (await safeKbGetNames(knowledgeBaseIds)) ?? {}
      const missing = knowledgeBaseIds.find((id) => !names[id])
      if (missing) {
        return { ok: false, message: '知识库不存在', fatiaoCode: 'E_KB_NOT_FOUND' }
      }
      const ingestedOk = await kbAllIngested(knowledgeBaseIds)
      if (!ingestedOk) {
        return {
          ok: false,
          message: '知识库尚未入库文档，请先上传文件',
          fatiaoCode: FatiaoErrorCode.KB_NOT_INGESTED,
        }
      }
      kbs = knowledgeBaseIds.map((id) => ({ id, name: names[id] ?? id }))
    }

    const displayGoal = goalStr
    if (attachments && attachments.length > 0) {
      goalStr = goalStr + buildAttachmentContext(resolveSessionStateDir(sessionId), attachments)
    }

    let effectiveOverride = modelOverride
    if (effectiveOverride && !(await providerHasPiAuth(effectiveOverride.providerId))) {
      effectiveOverride = undefined
    }
    const envLocked = !!(process.env['FATIAO_LLM_PROVIDER']?.trim() && process.env['FATIAO_LLM_MODEL']?.trim())
    if (!effectiveOverride && !envLocked) {
      // Auto-resolve: persisted last-run model first (validated still runnable),
      // then the legacy single-option/first-option fallback.
      const runnable = await listRunnableChatOptions()
      const last = getMainSettings().lastModel
      if (last && runnable.some((o) => o.providerId === last.providerId && o.modelId === last.modelId)) {
        effectiveOverride = last
      } else if (runnable.length > 0) {
        effectiveOverride = runnable[0]
      }
    }
    if (effectiveOverride) {
      setMainSettings({ lastModel: effectiveOverride })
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
      const _agentSandboxDiag = getMainSettings().agentSandbox && process.platform === 'win32'
      let _elevatedDiag: boolean | null = null
      if (process.platform === 'win32') {
        try {
          const { queryProcessElevation } = await import('./agent/sandbox/winToken')
          _elevatedDiag = queryProcessElevation()
        } catch {}
      }
      const _pathDiag = resolveRunPath(_agentSandboxDiag, _elevatedDiag)
      appendDiag(diagDataRoot, {
        phase: 'beginRun',
        sessionId,
        runId: handle.runId,
        mode,
        sandboxWanted,
        path: _pathDiag,
        elevated: _elevatedDiag,
        platform: process.platform,
        ts: Date.now(),
      })
      if (_elevatedDiag === true && !_agentSandboxDiag) {
        appendDiag(diagDataRoot, {
          phase: 'sandbox.elevatedIgnored',
          sessionId,
          runId: handle.runId,
          elevated: true,
          path: _pathDiag,
          warn: 'elevated but sandbox off — running inproc',
          ts: Date.now(),
        })
      }
    }
    if (onRunBegun) onRunBegun()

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
        // Slice 1A: forward the pi call id verbatim when present. Conditional
        // spread keeps the payload byte-identical for id-less rows — no
        // `toolCallId: undefined` key added to the bus envelope.
        pluginEvents.emit('tool:call', {
          sessionId,
          runId: event.runId,
          name: event.call.name,
          args: event.call.args,
          ...toolCallIdField(event),
          ts: event.ts,
        })
      } else if (event.kind === 'tool_end' && event.call) {
        pluginEvents.emit('tool:result', {
          sessionId,
          runId: event.runId,
          name: event.call.name,
          ok: event.ok,
          result: event.result,
          ...toolCallIdField(event),
          ts: event.ts,
        })
        // Fake artifact.create tool_end (piSession emitFakeCreateCard / hostRunner) = artifact created.
        if (event.ok === true && (event.call.name === 'artifact.create' || event.call.name === 'artifact.import')) {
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

    // Slice 1: the DIRECT initial user_message is the canonical turn #1 of the run.
    // The resident forwarder's echo of the same message_end(role=user) reuses #1
    // (counter already at seq 1 after the first pi turn_start), so they collapse
    // into one logical turn — preserves the renderer's text-dedupe until Slice 3.
    const initTurn = initialTurnId(sessionId, handle.runId)
    emit({ sessionId, runId: handle.runId, kind: 'user_message', text: stripDisplayAttachmentSuffix(displayGoal), ts: Date.now(), turnId: initTurn.turnId, turnSeq: initTurn.turnSeq })

    try {
      return await withAgentSessionId(sessionId, () =>
        withAgentRunId(handle.runId, async () => {
        if (mode === 'pi') {
          const agentSandbox = getMainSettings().agentSandbox && process.platform === 'win32'
          let elevated: boolean | null = null
          if (process.platform === 'win32') {
            const { queryProcessElevation } = await import('./agent/sandbox/winToken')
            elevated = queryProcessElevation()
          }
          const path = resolveRunPath(agentSandbox, elevated)

          // Approval/ask contexts are kept for the queue hook and ask_user HITL (independent); plugin instance tools are 免批.
          beginApprovalRunContext(sessionId, handle.runId, emit, permissionMode)
          beginAskUserRunContext(sessionId, handle.runId, emit)
          // todo dock refresh needs the host context on BOTH paths: sandboxed
          // runs execute the plugin todo tool in MAIN (hostRunner invokePluginTool).
          beginTodoRunContext(sessionId, handle.runId, emit) // ponytail: no endTodoRunContext here — main-side cleanup is next-run overwrite via beginTodoRunContext + clearTodoSession.
          const inproc = path === 'inproc'
          try {
            if (inproc) {
              // Subagent context must be live BEFORE runPiGoal so in-proc pi
              // tool calls can resolve the host-side SubagentManager. Dynamic
              // import keeps the selfcheck stubs working (they only stub
              // cancelAllSubagents).
              const { beginSubagentRunContext } = await import(
                './agent/subagent/subagentStore'
              )
              beginSubagentRunContext(sessionId, handle.runId, emit, handle.controller.signal, {
                sessionCwd: resolveSessionCwd(sessionId, resolveLlmDataRoot()),
                dataRoot: resolveLlmDataRoot(),
                sandbox: false,
                modelOverride: effectiveOverride ?? undefined,
                // SubagentRunDeps.permissionMode is the dead 'default'|'full' shim.
                permissionMode: permissionMode.approval === 'never' ? 'full' : 'default',
              })
            }

            // sandboxed-worker forwards worker terminal events via onEvent;
            // inproc runPiGoal emits done/error/cancelled itself. Both already
            // attach sessionId + runId, so pass emit straight through.
            let result: { ok: boolean; message: string; fatiaoCode?: string }
            if (path === 'sandboxed-worker') {
              const { runSandboxedWorker } = await import('./agent/sandbox/workerHost')
              result = await runSandboxedWorker(goalStr, {
                sessionId,
                runId: handle.runId,
                signal: handle.controller.signal,
                onEvent: emit,
                modelOverride: effectiveOverride ?? undefined,
                permissionMode,
                editLastUser,
                kbs,
              })
            } else {
              const { runPiGoal } = await import('./agent/piSession')
              result = await runPiGoal(goalStr, {
                sessionId,
                runId: handle.runId,
                signal: handle.controller.signal,
                onEvent: emit,
                modelOverride: effectiveOverride ?? undefined,
                permissionMode,
                editLastUser,
                kbs,
              })
            }

            const kind: AgentEventKind = handle.controller.signal.aborted
              ? 'cancelled'
              : result.ok
                ? 'done'
                : result.message === 'cancelled'
                  ? 'cancelled'
                  : 'error'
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
            // so gated child tools can still park while aborting. On
            // sandboxed-worker this drain is a no-op on the host (the worker
            // drains its own children).
            const { cancelAndDrainSubagents, endSubagentRunContext } = await import(
              './agent/subagent/subagentStore'
            )
            await cancelAndDrainSubagents(sessionId, 'parent_end')
            if (inproc) {
              endSubagentRunContext(sessionId)
              endTodoRunContext(sessionId)
            }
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
          const result = await run(goalStr, { steps: steps as { name: string; args?: unknown }[] | undefined, runId: handle.runId, onLog, signal: handle.controller.signal, kbs })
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
  const submitChains = new Map<string, Promise<void>>()
  // Last sessionId seen by agent:subscribe (reattach) — diff = session switch.
  let lastPluginSessionId: string | null = null
  async function tryDrainQueue(sessionId: string): Promise<void> {
    if (drainingSessions.has(sessionId)) return
    if (submitChains.has(sessionId)) return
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
  ): Promise<{ ok: boolean; message?: string; value?: unknown; fatiaoCode?: string; queued?: boolean }> {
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

    // Bake attachment prefix (mirror executeGoal) into the queued text once; both
    // the inproc resident and the sandboxed worker consume it below. Native queue is
    // string-only: no KB mounts travel here; the live run's KB scope is unchanged
    // (streaming path ignores knowledgeBaseIds).
    let text = goalStr
    if (attachments && attachments.length > 0) {
      text = text + buildAttachmentContext(resolveSessionStateDir(sessionId), attachments)
    }

    // Per-session submit gate: FCFS ordering for concurrent idle submissions.
    // First submit to arrive owns the beginRun decision; later submits wait
    // until it has registered the run (onRunBegun), then see isRunning→enqueue.
    const prev = submitChains.get(sessionId)
    if (prev) await prev
    let releaseChain!: () => void
    let released = false
    const release = () => {
      if (released) return
      released = true
      releaseChain()
    }
    const chain: Promise<void> = new Promise<void>((resolve) => {
      releaseChain = resolve
    })
    submitChains.set(sessionId, chain)
    try {
    // Phase 2 / Slice 2.2: streaming inproc resident session → native follow-up.
    const resident = getResident(sessionId)
    if (resident?.session.isStreaming) {
      const r = await followUpResident(sessionId, text)
      if (r.ok) return r
      if (r.fatiaoCode === 'E_SESSION_IDLE') {
        // Session settled between the isStreaming check and here → fall through
        // to executeGoal (idle → fresh run; mirror queue still backs sandboxed).
      } else {
        return r // 满员等
      }
    }

    // Phase 3 / Slice 3.1: sandboxed-worker resident session follow-up.
    // Sandbox sessions have no main-side resident, so route a streaming sandbox
    // session's follow-up to its resident worker (which now owns a native queue).
    if (getMainSettings().agentSandbox && process.platform === 'win32') {
      const { sandboxFollowUp } = await import('./agent/sandbox/workerHost')
      let sb = await sandboxFollowUp(sessionId, text)
      // Kickoff window: the submit gate released at beginRun, but the worker's
      // session.prompt has not started yet, so the first follow-up frame can
      // beat the start frame and get 'no-session'. Retry briefly so the send
      // lands in the NATIVE queue (visible in QueueStrip + consumed inside the
      // live run) instead of falling through to the outer FIFO.
      if (!sb.ok && sb.reason === 'no-session' && runRegistry.isRunning(sessionId)) {
        for (let attempt = 0; attempt < 12; attempt++) {
          await new Promise((r) => setTimeout(r, 250))
          const again = await sandboxFollowUp(sessionId, text)
          if (again.ok) {
            sb = again
            break
          }
          if (again.reason !== 'no-session' && again.reason !== 'no-worker') {
            sb = again
            break
          }
          sb = again
        }
      }
      if (sb.ok) return { ok: true, queued: true }
      if (sb.reason === 'full') {
        return { ok: false, message: `会话排队已满（最多 ${MAX_SESSION_QUEUE} 条）` }
      }
      // 'idle' | 'no-worker' | 'no-session' → fall through to mirror queue / executeGoal.
    }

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

    const result = await executeGoal(sessionId, goalStr, steps, modelOverride, permissionMode, editLastUser, knowledgeBaseIds, attachments, release)
    if (!result.ok && result.fatiaoCode === 'E_SESSION_RUNNING') {
      return enqueueAwait()
    }
    return result
    } finally {
      release()
      if (submitChains.get(sessionId) === chain) submitChains.delete(sessionId)
      await tryDrainQueue(sessionId)
    }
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

    const { sessionId, goal, steps, modelOverride, permissionMode, editLastUser, knowledgeBaseIds, attachments, mounts } = parsed.data
    const norm = normalizeMounts(mounts, knowledgeBaseIds, resolveLlmDataRoot())
    if (!norm.ok) {
      return { ok: false, message: FatiaoErrorMessageZh[FatiaoErrorCode.MOUNT_UNKNOWN], fatiaoCode: FatiaoErrorCode.MOUNT_UNKNOWN }
    }
    return submitGoal(
      sessionId,
      goal ?? '',
      steps,
      modelOverride,
      normalizePermissionConfig(permissionMode),
      editLastUser ?? false,
      norm.kbIds,
      attachments,
    )
  })

  // ── Steer (Slice 1a): inject text into a live inproc run ──
  ipcMain.handle('agent:steer', async (e, params: unknown) => {
    if (!isTrustedSender(e.senderFrame ?? e.sender, getMainWindow()?.webContents)) {
      return { ok: false, message: '拒绝：IPC 发送方不是主窗口', fatiaoCode: FatiaoErrorCode.IPC_SENDER }
    }
    const parsed = z
      .object({
        sessionId: z.string().min(1),
        text: z.string().min(1).max(200000),
        attachments: z
          .array(
            z.object({
              name: z.string().min(1),
              relPath: z.string().min(1),
              size: z.number().optional(),
            }),
          )
          .max(20)
          .optional(),
      })
      .safeParse(params)
    if (!parsed.success) {
      return { ok: false, reason: 'invalid-params' }
    }
    const { sessionId, text, attachments } = parsed.data
    const run = runRegistry.getRun(sessionId)
    if (!run || run.status !== 'running') {
      return { ok: false, reason: 'no-active-run' }
    }
    if (!run.steer) {
      return { ok: false, reason: 'not-streaming' }
    }
    return run.steer(text, attachments)
  })

  // ── Queue promote (Slice 2.2): bump a queued item to the front of the run ──
  ipcMain.handle('agent:queuePromote', async (e, params: unknown) => {
    if (!isTrustedSender(e.senderFrame ?? e.sender, getMainWindow()?.webContents)) {
      return { ok: false, message: '拒绝：IPC 发送方不是主窗口', fatiaoCode: FatiaoErrorCode.IPC_SENDER }
    }
    const parsed = z
      .object({
        sessionId: z.string().min(1),
        text: z.string().min(1).max(200000),
      })
      .safeParse(params)
    if (!parsed.success) {
      return { ok: false, reason: 'invalid-params' }
    }
    const { sessionId, text } = parsed.data
    appendDiag(resolveLlmDataRoot(), { phase: 'queuePromote', sessionId, textLen: text.length })
    const r = await promoteResident(sessionId, text)
    appendDiag(resolveLlmDataRoot(), {
      phase: 'queuePromote.residentMiss',
      message: r.message,
      fatiaoCode: r.fatiaoCode,
    })
    if (r.ok) return r
    // Idle promote (QueueStrip ↑ on an idle session) → try the sandboxed worker;
    // a non-streaming worker session falls through to a fresh goal.
    if (r.fatiaoCode === 'E_SESSION_IDLE' || r.message === 'no-resident') {
      if (getMainSettings().agentSandbox && process.platform === 'win32') {
        const { sandboxPromote } = await import('./agent/sandbox/workerHost')
        const sb = await sandboxPromote(sessionId, text)
        appendDiag(resolveLlmDataRoot(), { phase: 'queuePromote.sandbox', ok: sb.ok, reason: sb.reason })
        if (sb.ok) return { ok: true }
        if (sb.reason === 'idle') {
          return submitGoal(sessionId, text, undefined, undefined, normalizePermissionConfig('default'))
        }
        if (sb.reason === 'not-found') return { ok: false, message: '队列中无此条' }
        // 以下分支之前会落到 resident 的 r（no-resident 失败），消息误导 —— 改回具体原因。
        if (sb.reason === 'steer-failed') {
          return { ok: false, message: '立即发送失败：worker 会话注入失败' + (sb.message ? `（${sb.message}）` : '') }
        }
        if (sb.reason === 'no-worker') return { ok: false, message: '立即发送失败：worker 进程不可用' }
        if (sb.reason === 'no-session') return { ok: false, message: '立即发送失败：worker 会话不存在' }
      }
    }
    return r
  })

  // ── Queue clear (Slice 2.2): drop all queued steering/follow-up items ──
  ipcMain.handle('agent:queueClear', async (e, params: unknown) => {
    if (!isTrustedSender(e.senderFrame ?? e.sender, getMainWindow()?.webContents)) {
      return { ok: false, message: '拒绝：IPC 发送方不是主窗口', fatiaoCode: FatiaoErrorCode.IPC_SENDER }
    }
    const parsed = z.object({ sessionId: z.string().min(1) }).safeParse(params)
    if (!parsed.success) {
      return { ok: false, message: parsed.error.issues.map((i) => i.message).join('; ') }
    }
    const { sessionId } = parsed.data
    const r = await clearResidentQueue(sessionId) // idempotent, no-op if no resident
    // Also clear the sandboxed worker's native queue (idempotent, no-op if no worker).
    if (getMainSettings().agentSandbox && process.platform === 'win32') {
      const { sandboxClearQueue } = await import('./agent/sandbox/workerHost')
      await sandboxClearQueue(sessionId)
    }
    return r
  })

  // ── Queue remove (single entry): drop one queued steering/followUp item ──
  ipcMain.handle('agent:queueRemove', async (e, params: unknown) => {
    if (!isTrustedSender(e.senderFrame ?? e.sender, getMainWindow()?.webContents)) {
      return { ok: false, message: '拒绝：IPC 发送方不是主窗口', fatiaoCode: FatiaoErrorCode.IPC_SENDER }
    }
    const parsed = z
      .object({
        sessionId: z.string().min(1),
        layer: z.enum(['steering', 'followUp']),
        index: z.number().int().min(0).max(8), // QUEUE_MAX
        expectedText: z.string().min(1).max(200000),
      })
      .safeParse(params)
    if (!parsed.success) {
      return { ok: false, reason: 'invalid-params' }
    }
    const { sessionId, layer, index, expectedText } = parsed.data
    const loc = { layer, index, expectedText } as const
    const r = await removeResidentQueued(sessionId, loc)
    if (r.ok) return r
    // Resident miss → sandbox; locator miss is fail-closed (inproc already restored).
    if (r.message === 'no-resident') {
      if (getMainSettings().agentSandbox && process.platform === 'win32') {
        const { sandboxRemoveQueued } = await import('./agent/sandbox/workerHost')
        const sb = await sandboxRemoveQueued(sessionId, loc)
        if (sb.ok) return { ok: true }
      }
    }
    return { ok: false }
  })

  ipcMain.handle('agent:queueEdit', async (e, params: unknown) => {
    if (!isTrustedSender(e.senderFrame ?? e.sender, getMainWindow()?.webContents)) {
      return { ok: false, message: '拒绝：IPC 发送方不是主窗口', fatiaoCode: FatiaoErrorCode.IPC_SENDER }
    }
    const parsed = z
      .object({
        sessionId: z.string().min(1),
        layer: z.enum(['steering', 'followUp']),
        index: z.number().int().min(0).max(8), // QUEUE_MAX
        expectedText: z.string().min(1).max(200000),
        newText: z.string().min(1).max(200000),
      })
      .safeParse(params)
    if (!parsed.success) {
      return { ok: false, reason: 'invalid-params' }
    }
    const { sessionId, layer, index, expectedText, newText } = parsed.data
    const r = await editResidentQueued(sessionId, { layer, index, expectedText }, newText)
    if (r.ok) return r
    // Resident miss → sandbox; locator miss is fail-closed (inproc already restored).
    if (r.message === 'no-resident') {
      if (getMainSettings().agentSandbox && process.platform === 'win32') {
        const { sandboxEditQueued } = await import('./agent/sandbox/workerHost')
        const sb = await sandboxEditQueued(sessionId, { layer, index, expectedText }, newText)
        if (sb.ok) return { ok: true }
        if (sb.reason) return { ok: false, reason: sb.reason, message: sb.message }
      }
    }
    return r
  })

  // ── Warmup pool (P0): pre-spawn an idle worker so the next Send reuses it ──
  ipcMain.handle('agent:warmup', async (e, params: unknown) => {
    if (!isTrustedSender(e.senderFrame ?? e.sender, getMainWindow()?.webContents)) {
      return { ok: false, message: '拒绝：IPC 发送方不是主窗口', fatiaoCode: FatiaoErrorCode.IPC_SENDER }
    }
    if (!(getMainSettings().agentSandbox && process.platform === 'win32')) {
      return { ok: true, ready: true, skipped: true }
    }
    const Schema = z.object({
      sessionId: z.string().min(1),
      modelOverride: z
        .object({ providerId: z.string().min(1), modelId: z.string().min(1) })
        .optional(),
      knowledgeBaseIds: z.array(z.string().min(1)).max(8).optional(),
      mounts: MountsSchema,
    })
    const parsed = Schema.safeParse(params)
    if (!parsed.success) {
      return { ok: false, message: parsed.error.issues.map((i) => i.message).join('; ') }
    }
    const { sessionId, modelOverride, knowledgeBaseIds, mounts } = parsed.data
    const dr = resolveLlmDataRoot()
    const norm = normalizeMounts(mounts, knowledgeBaseIds, dr)
    if (!norm.ok) {
      return { ok: false, message: FatiaoErrorMessageZh[FatiaoErrorCode.MOUNT_UNKNOWN], fatiaoCode: FatiaoErrorCode.MOUNT_UNKNOWN }
    }
    // Mirror agent:run's KB resolution so the warm identity matches a real run.
    let kbs: Array<{ id: string; name: string }> | undefined
    if (norm.kbIds && norm.kbIds.length > 0 && knowledgeWanted(dr)) {
      const names = (await safeKbGetNames(norm.kbIds)) ?? {}
      kbs = norm.kbIds.map((id) => ({ id, name: names[id] ?? id }))
    }
    const { warmupPool, getWarmupPromise } = await import('./agent/sandbox/workerHost')
    // Idempotent: skip if a warmup is already in flight for this sessionId.
    const inflight = getWarmupPromise(sessionId)
    if (inflight) {
      // Wait for the in-flight warmup to reach ready so a racing Send can reuse
      // the pooled worker instead of cold-spawning. Fail-open on error.
      try {
        await inflight
      } catch {
        /* non-fatal */
      }
      return { ok: true, ready: true }
    }
    // Await ready so callers (Send path) can rely on a pooled worker existing
    // when agent:run arrives. Failure falls back to cold spawn (non-fatal).
    try {
      const entry = await warmupPool({ sessionId, dataRoot: dr, modelOverride, kbs })
      return { ok: true, ready: true, pid: entry.child.pid }
    } catch {
      return { ok: true, ready: false }
    }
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
    // Align with pi session.abort() semantics: abort interrupts the current run but
    // PRESERVES the queue (steering/followUp). Do NOT clear the per-session FIFO here
    // — queued goals stay enqueued for the next drain (Phase 2 native queue).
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
