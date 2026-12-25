import { ipcMain, BrowserWindow } from 'electron'
import { z } from 'zod'
import { readFileSync } from 'fs'
import { dirname, join } from 'path'
import { FatiaoErrorCode, FatiaoErrorMessageZh, PermissionConfigSchema, buildReactionUiPatch, formatUserReactionPrompt, heldReplyIsSilent, isSilentReplyText, normalizeReactionEmoji } from '@fatiao/shared'
import type { PermissionConfig } from '@fatiao/shared'
import { MountsSchema, normalizeMounts } from './agent/mounts'
import { run } from './agent/host'
import type { AgentStepResult, AgentEvent, AgentEventKind } from './agent/types'
import { isTrustedSender } from './ipcSender'
import { runRegistry, type RunMode, MAX_SESSION_QUEUE } from './agent/runRegistry'
import { resolveLlmConfig, hasPiCredentials } from './agent/llmConfig'
import { hasConfiguredPiAuth, listRunnableChatOptions, providerHasPiAuth } from './agent/modelAuth'
import { getChatgptDowngradeBlock } from './agent/oauth/index'
import { pickRunModel, settingsPair, type RunModelPair } from './agent/runModelPick'
import { buildAttachmentContext, stripDisplayAttachmentSuffix, validateAttachmentRelPath } from './agent/attachmentContext'
import { getMainSettings, setMainSettings } from './settings/store'
import { sandboxSupported } from './agent/sandbox/darwin'

// Centralized OS-sandbox gate: win32 (restricted token + Job Object) or
// darwin-with-Seatbelt. Re-exported so tests can assert the platform result.
export { sandboxSupported }
import { appendDiag } from './agent/agentDiag'
// Run-start MCP readiness seam (see executeGoal). Acyclic: `mcp/runtime` reaches
// only node builtins, mcp/store|host and the tool registry.
import { whenMcpReady } from './mcp/runtime'
import { resolveLlmDataRoot } from './agent/llmConfig'
import { resolveSessionCwd, getSessionEntry, ensureSessionDir, sessionBotId, getSessionModelOverride } from './session/store'
import { resolveBotId } from './session/paths'
import { assertBotAcceptingRuns, BotDeletingError } from './bots/lifecycle'
import { A2A_CALLER_SLUG } from './bots/a2a'
import { sessionStateReplayable } from './session/sessionStateReplay'
import { LEGACY_SUBAGENT_STATE_FILE, SUBAGENT_STATE_FILE } from './session/sessionLayout'
import { broadcastSessionChanged } from './sessionIpc'
import { withAgentSessionId, withAgentRunId } from './agent/runContext'
import { clearRun } from './agent/toolCircuitBreaker'
import { rememberRunContext, forgetRun } from './agent/toolApproval'
import { pluginEvents } from './agent/pluginEvents'
import { isAllowedPluginEvent } from './agent/bridgePolicy'
import { answerAskUser, beginAskUserRunContext, endAskUserRunContext, setAskUserWindowGetter } from './agent/askUserUi'
import { beginApprovalRunContext, endApprovalRunContext, respondToApproval, setApprovalWindowGetter } from './agent/approvalUi'
import {
  beginVaultPromptRunContext,
  endVaultPromptRunContext,
  respondToVaultPrompt,
  setVaultPromptWindowGetter,
} from './bots/credentials/vaultPromptUi'
import {
  KICKOFF_DEADLINE_MS,
  shouldKeepWaitingKickoff,
  kickoffBackoffMs,
  classifyKickoffOutcome,
} from './agent/kickoffHold'
import { setAgentGoalRunner, announceUserTurn } from './agent/runAgentGoal'
import { clearHiddenRun, registerHiddenRun, withHiddenTurn } from './agent/hiddenTurnStamp'
import { createBackgroundNotifier, isBackgroundRun, type BackgroundNotifier } from './notify/backgroundNotice'
import type { EventAttachmentView } from './agent/types'
import { setResidentEventSink, getResident, followUpResident, promoteResident, clearResidentQueue, removeResidentQueued, editResidentQueued, initialTurnId } from './agent/residentSessions'
import {
  createChannelRunObserver,
  beginActiveChannelContext,
  endActiveChannelContext,
} from './bots/channels/agentBridge'
// Session-state snapshot names. The todo/subagent PACKS own and write these
// files (persistState on every change); the host only READS them to rehydrate
// the dock/panel on re-subscribe.
const TODO_STATE_FILE = 'todo-state.json'
const SUBAGENT_STATE_FILES = [SUBAGENT_STATE_FILE, LEGACY_SUBAGENT_STATE_FILE]
// Dynamic import: @earendil-works/pi-coding-agent is ESM-only (no CJS exports).
// Static require crashes Electron main load before the window opens.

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

function resolveSessionStateDir(sessionId: string): string | null {
  try {
    return resolveSessionCwd(sessionId, resolveLlmDataRoot())
  } catch {
    return null
  }
}

/** Reject attachment relPaths that are absolute, traverse with `..`, carry NUL,
 *  or resolve (via realpath when present) outside this session's own dir. */
export function attachmentsRelPathsValid(
  sessionId: string,
  attachments?: Array<{ relPath: string }>,
): boolean {
  if (!attachments || attachments.length === 0) return true
  const dir = resolveSessionStateDir(sessionId)
  return attachments.every((att) => validateAttachmentRelPath(dir, att.relPath))
}

function readSessionState<T>(sessionId: string, file: string | string[]): T | null {
  const dir = resolveSessionStateDir(sessionId)
  if (!dir) return null
  const candidates = Array.isArray(file) ? file : [file]
  for (const name of candidates) {
    try {
      return JSON.parse(readFileSync(join(dir, name), 'utf8')) as T
    } catch {
      // try the next candidate (legacy name of the same snapshot)
    }
  }
  return null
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
  editLastUser: z.boolean().optional(),
  /** Composer run permission: auto (reviewer gate) | skip (bypass the gate). */
  permissionMode: PermissionConfigSchema.default({ approvals: 'auto' }),
  /** #249 — owner bot; omitted = resolve from the session, else `default`. */
  botId: z.string().min(1).max(64).optional(),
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
  /** #284 Lane A — structured mention targets for single-chat A2A routing. */
  mentions: z
    .array(z.object({ botId: z.string().min(1).max(64), name: z.string().max(80).optional() }))
    .max(8)
    .optional(),
})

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

/** After Stop, leave the FIFO queued but do not auto-send until the user sends again. */
const skipDrain = new Set<string>()

/**
 * Single source of truth for "this session still has work in flight" as the
 * renderer sees it via `agent:subscribe`. Pure + exported for the plain-node
 * selfcheck (`agentIpc.busy.selfcheck.mjs`).
 *
 * A post-Stop HELD queue is NOT busy: Stop = hold the host FIFO until the next
 * send (AGENTS.md KEEP 「Stop 保留队列：不发，等下次发送」). Reporting the held
 * backlog as busy would pin the sidebar row/`running` flag + the composer Stop
 * button forever (H28a), because nothing will drain it.
 */
export function computeSessionBusy(v: {
  isRunning: boolean
  draining: boolean
  queueLength: number
  skipDrainHeld: boolean
}): boolean {
  return v.isRunning || v.draining || (v.queueLength > 0 && !v.skipDrainHeld)
}

/**
 * Cancel the active run for a session — the SINGLE cancel implementation,
 * shared by the agent:cancel IPC handler and the generic `agentCancel` host
 * service (any channel/automation pack). Aborts the current run and marks the
 * session so the pending FIFO drain does not auto-restart from the queue (the
 * native pi queue is preserved by abortKeepingQueue). Never throws for an
 * unknown/idle session.
 */
export function cancelAgentRun(
  sessionId: string,
): { ok: true; value?: { alreadyIdle: true } } {
  skipDrain.add(sessionId)
  const aborted = runRegistry.abortRun(sessionId)
  endApprovalRunContext(sessionId)
  endVaultPromptRunContext(sessionId)
  // Host-owned subagents (#117): cancel directly through the in-process seat's
  // registry (the worker seat cancels its own children on abort).
  void import('./agent/piSession')
    .then((m) => m.cancelDirectSubagents(sessionId, 'cancelled'))
    .catch(() => {})
  return aborted ? { ok: true } : { ok: true, value: { alreadyIdle: true } }
}

export { isTrustedSender }

async function pickMode(steps: unknown[] | undefined, modelOverride?: { providerId: string; modelId: string }): Promise<RunMode> {
  if (steps && steps.length > 0) return 'steps'
  const modeEnv = (process.env['FATIAO_AGENT_MODE'] || '').trim()
  if (modeEnv === 'mock') return 'mock'

  if (modelOverride) {
    if (await providerHasPiAuth(modelOverride.providerId)) return 'agent'
    return 'mock'
  }

  // legacy env/file key; 'pi' stays accepted as the pre-rename env value
  const llm = resolveLlmConfig()
  if (modeEnv === 'agent' || modeEnv === 'pi' || hasPiCredentials(llm)) return 'agent'
  try {
    if (await hasConfiguredPiAuth()) return 'agent'
  } catch {
    // modelAuth dataRoot not ready
  }
  return 'mock'
}

/**
 * QA-1026 §6: who may talk to the OS notification centre.
 *
 * `notifier` — index.ts normally lets registerAgentIpc build it from the same
 * window getter (so there is exactly one deps source); a caller may inject one
 * (tests / a future tray-owned notifier). `locale` — a getter for the mirrored
 * UI locale (`tray#getTrayLocale`), because this module must not statically
 * import electron's graph; absent ⇒ the notifier's zh default.
 */
export interface AgentNoticeWiring {
  notifier?: BackgroundNotifier
  locale?: () => string
}

/**
 * The notification title for a finished run: the session's own title (automation
 * jobs write the job title as `firstMessage`, so it names the job), falling back
 * to the goal text when the index has no row yet. Cosmetic only — never throws.
 */
function runNoticeTitle(sessionId: string, fallbackGoal: string): string {
  try {
    const title = getSessionEntry(sessionId)?.title?.trim()
    if (title) return title
  } catch {
    /* session index not ready — the goal is still a usable name */
  }
  const goal = String(fallbackGoal ?? '').trim()
  return goal.length > 60 ? `${goal.slice(0, 59)}…` : goal
}

/**
 * #183 — silent-reply sentinel. The literal lives in ONE place
 * (`@fatiao/shared` → `SILENT_REPLY_MARKER`) and the predicate in ONE place
 * (`isSilentReplyText`), because TWO paths must agree: the projection drops such a
 * row on reload, and the live event path (below) must drop it before the renderer
 * ever sees it. Callers opt in through the generic `allowSilentReply` flag.
 */
/**
 * #8 — the user tapped a reaction on an agent message. The trigger turn is
 * hidden, the run is unattended, and a conversation-closing tapback is allowed
 * to answer `SILENT` without painting either the sentinel or its thinking.
 */
const REACTION_CALLER_SLUG = 'chat-reaction'

/** True when this run produced nothing worth painting or notifying about. */
function isSilentRunReply(text: string | undefined): boolean {
  return isSilentReplyText(text)
}

/** Last assistant text of THIS run (ring buffer is per session, hence runId). */
function lastAssistantText(sessionId: string, runId: string): string {
  let last = ''
  for (const e of runRegistry.getEvents(sessionId)) {
    if (e.kind === 'assistant_text' && e.runId === runId && typeof e.text === 'string') last = e.text
  }
  return last
}

export function registerAgentIpc(
  getMainWindow: () => BrowserWindow | null,
  notice: AgentNoticeWiring = {},
): void {
  // QA-1026 §6: background run-completion notices. Built here — not in index.ts —
  // so the window getter and the focus test can never drift apart.
  const runNotifier =
    notice.notifier ??
    createBackgroundNotifier({
      isWindowFocused: () => {
        try {
          return getMainWindow()?.isFocused() === true
        } catch {
          return false
        }
      },
      getWindow: () => getMainWindow(),
      locale: () => (typeof notice.locale === 'function' ? notice.locale() : ''),
      // QA-1028 §6: darwin 上「show() 返回」不代表送达（ad-hoc 包会被系统静默丢
      // 弃）。把真实平台交给 notifier，让结果带 degraded:true + 一次进程级 warn，
      // 下一次真机跑才能区分「系统丢了」与「我们没调」。其它平台行为不变。
      platform: process.platform,
    })
  // Phase 2 / Slice 2.1: forward resident session queue_update + user_message
  // events to the renderer over the existing agent:log channel (no new IPC).
  setResidentEventSink((e) => {
    getMainWindow()?.webContents.send('agent:log', withHiddenTurn(e))
  })
  // Phase 3 / Slice 3.1: same channel for sandboxed-worker resident forwarder frames.
  // Dynamic import keeps workerHost (and its electron/modelAuth transitive deps)
  // out of agentIpc's static graph so the schema selfcheck (which stubs electron)
  // still loads.
  import('./agent/sandbox/workerHost')
    .then((m) => m.setSandboxEventSink((e) => getMainWindow()?.webContents.send('agent:log', withHiddenTurn(e))))
    .catch(() => {})
  setAskUserWindowGetter(getMainWindow)
  setApprovalWindowGetter(getMainWindow)
  setVaultPromptWindowGetter(getMainWindow)

  ipcMain.handle('agent:answer', async (e, params: unknown) => {
    if (!isTrustedSender(e.senderFrame ?? e.sender, getMainWindow()?.webContents)) {
      return { ok: false, message: '拒绝：IPC 发送方不是主窗口', fatiaoCode: FatiaoErrorCode.IPC_SENDER }
    }
    const Schema = z.object({
      requestId: z.string().min(1),
      // string | boolean | null (cancel)
      value: z.union([z.string(), z.array(z.string()), z.boolean(), z.null()]).optional(),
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

  ipcMain.handle('agent:approve', async (e, params: unknown) => {
    if (!isTrustedSender(e.senderFrame ?? e.sender, getMainWindow()?.webContents)) {
      return { ok: false, message: '拒绝：IPC 发送方不是主窗口', fatiaoCode: FatiaoErrorCode.IPC_SENDER }
    }
    const Schema = z.object({
      requestId: z.string().min(1),
      choice: z.enum(['once', 'session', 'always', 'deny']),
      reason: z.string().max(500).optional(),
    })
    const parsed = Schema.safeParse(params)
    if (!parsed.success) {
      return { ok: false, message: parsed.error.issues.map((i) => i.message).join('; ') }
    }
    return respondToApproval(parsed.data)
  })

  ipcMain.handle('agent:vaultPromptRespond', async (e, params: unknown) => {
    if (!isTrustedSender(e.senderFrame ?? e.sender, getMainWindow()?.webContents)) {
      return { ok: false, message: '拒绝：IPC 发送方不是主窗口', fatiaoCode: FatiaoErrorCode.IPC_SENDER }
    }
    const Schema = z.union([
      z
        .object({
          requestId: z.string().min(1),
          action: z.literal('save'),
          input: z.record(z.string(), z.unknown()),
        })
        .strict(),
      z
        .object({
          requestId: z.string().min(1),
          action: z.literal('cancel'),
        })
        .strict(),
    ])
    const parsed = Schema.safeParse(params)
    if (!parsed.success) {
      return { ok: false, message: parsed.error.issues.map((i) => i.message).join('; ') }
    }
    return respondToVaultPrompt(parsed.data as Parameters<typeof respondToVaultPrompt>[0])
  })

  // ── Core execution: run a single goal (beginRun → execute → finishRun) ──
  // Caller must ensure session is idle before calling.
  async function executeGoal(
    sessionId: string,
    goalStr: string,
    steps: unknown[] | undefined,
    modelOverride: { providerId: string; modelId: string } | undefined,
    permissionMode: PermissionConfig = { approvals: 'auto' },
    editLastUser = false,
    attachments?: Array<{ name: string; relPath: string; size?: number }>,
    skillPaths?: string[],
    onRunBegun?: () => void,
    /** Pack that started this run; the approval gate treats its own tools as self-config. */
    callerSlug?: string,
    /** Composer-started run (only the renderer's agent:run sets this); drives the approval terminal. */
    attended?: boolean,
    /** #183 — hide this run's triggering user turn (see RunAgentGoalOpts). */
    hiddenUserTurn?: boolean,
    /** #249 — owner bot (already resolved by the caller; fallback resolution below). */
    botId?: string,
    /** #284 — structured mentions from composer (@bot routing). */
    mentions?: Array<{ botId: string; name?: string }>,
    /** Generic opt-in for silent-reply handling (e.g. proactive, reaction). */
    allowSilentReply?: boolean,
    /** Run-scoped channel context (channel-originated runs only). */
    channelContext?: Record<string, unknown>,
  ): Promise<{ ok: boolean; message?: string; value?: unknown; fatiaoCode?: string; runId?: string; warnings?: string[] }> {
    // #249 — the run's bot, resolved once here: explicit → session index → id shape
    // → `default`. Everything below (session materialization, beginRun, the cascade)
    // then speaks about one bot, never a guess.
    const effectiveChannelContext =
      channelContext && typeof channelContext === 'object'
        ? channelContext
        : pendingSubmitChannelContexts.get(sessionId)
    const runBotId = resolveBotId(botId, sessionBotId(sessionId), sessionId)
    if (!attachmentsRelPathsValid(sessionId, attachments)) {
      return { ok: false, message: 'Invalid attachment path', fatiaoCode: 'E_INVALID_ATTACHMENT_PATH' }
    }
    // Self-heal ghost sessions: callers that hold a stale sessionId (e.g. the
    // connect-qq plugin cache after the user deleted the session) must not run
    // invisibly into the legacy workspace. If the id is tombstoned (deleted),
    // ensureSessionDir allocates a FRESH session id — we rebind `sessionId` to
    // it so the run stays visible AND the deleted session stays deleted.
    try {
      if (!getSessionEntry(sessionId)) {
        const ensured = ensureSessionDir(sessionId, undefined, undefined, runBotId)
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
    // Channel runs (QQ, Telegram, WeChat) need their
    // adapter hooks to observe this run and deliver the final reply/progress/
    // files. Resolve the owning runtime once per run; non-channel sessions get
    // an inert observer. The cwd is best-effort so a missing session dir never
    // blocks the run.
    let channelCwd: string | undefined
    try {
      channelCwd = resolveSessionCwd(sessionId, resolveLlmDataRoot())
    } catch {
      channelCwd = undefined
    }
    const channelCtxToken = effectiveChannelContext
      ? beginActiveChannelContext(sessionId, effectiveChannelContext)
      : null
    try {
    const channelRun = createChannelRunObserver({
      sessionId,
      botId: runBotId,
      ...(channelCwd ? { cwd: channelCwd } : {}),
      ...(effectiveChannelContext ? { channelContext: effectiveChannelContext } : {}),
    })
    // KB scope: none. A conversation's KBs are carried by the conversation
    // itself (history) — there is no mount state to resolve, and the knowledge
    // pack's `ask` only requires the requested KB to exist.
    const displayGoal = goalStr
    // #284 Lane A2: prepare container for mention validation warnings.
    let mentionWarnings: string[] = []
    // #253 — single-chat `@bot` delegation. An ATTENDED (composer) turn that
    // names another bot asks that bot FIRST, in its own context, and hands the
    // reply to this bot's run as context. `displayGoal` was captured above, so
    // the user's own bubble keeps exactly the text they typed; unattended runs
    // (automation, channels, packs) are never re-routed by an '@' in their goal.
    if (attended === true && (goalStr.trim() !== '' || (mentions && mentions.length > 0))) {
      try {
        const { singleChatDelegation } = await import('./bots/a2a')
        const delegation = await singleChatDelegation({
          dataRoot: resolveLlmDataRoot(),
          callerBotId: runBotId,
          text: goalStr,
          parentSessionId: sessionId,
          ...(mentions !== undefined ? { mentions } : {}),
        })
        if (delegation?.note) goalStr = `${goalStr}\n\n${delegation.note}`
        mentionWarnings = delegation?.warnings?.map((w) => w.message) ?? []
      } catch (error) {
        // A refused/failed delegation must never swallow the user's own turn.
        console.error('[a2a] single-chat delegation failed:', error instanceof Error ? error.message : error)
      }
    }
    if (attachments && attachments.length > 0) {
      goalStr = goalStr + buildAttachmentContext(resolveSessionStateDir(sessionId), attachments)
    }

    let effectiveOverride = modelOverride
    if (effectiveOverride && !(await providerHasPiAuth(effectiveOverride.providerId))) {
      effectiveOverride = undefined
    }
    const explicitOverride = !!effectiveOverride
    const envLocked = !!(process.env['FATIAO_LLM_PROVIDER']?.trim() && process.env['FATIAO_LLM_MODEL']?.trim())
    // The catalog head is what a caller-less run falls back to. It is an
    // INVENTION (nothing the user chose) — never a remembered choice.
    let inventedHead: RunModelPair | undefined
    let inventedByUs = false
    if (!effectiveOverride && !envLocked) {
      // Auto-resolve, in order: target bot's defaultModel (when no override),
      // then the last model this seat really ran, then the user's explicit default
      // (settings.llmModel — previously skipped, so a fresh install silently ran
      // the catalog head named 'auto' and froze it), then the first runnable option.
      // See agent/runModelPick.ts.
      const runnable = await listRunnableChatOptions()
      const s = getMainSettings()

      // Check target bot's defaultModel first (when no override exists)
      let botDefaultModel: { providerId: string; modelId: string } | undefined
      try {
        const { getBot } = await import('./bots/store')
        const bot = getBot(resolveLlmDataRoot(), runBotId)
        if (bot?.defaultModel !== undefined && bot.defaultModel !== null) {
          botDefaultModel = bot.defaultModel
        }
      } catch {
        // bot store unavailable — fall through to settings/env
      }

      // Mirror the desktop composer precedence exactly:
      // session override → bot default → global lastModel → settings default.
      let sessionModelOverride: { providerId: string; modelId: string } | null = null
      try {
        sessionModelOverride = getSessionModelOverride(sessionId)
      } catch {
        // session store unavailable — fall through to bot/settings defaults
      }

      inventedHead = runnable.length > 0 ? runnable[0] : undefined
      const explicitCandidates = [sessionModelOverride, botDefaultModel]
      const pickedOverride = pickRunModel(
        [...explicitCandidates, s.lastModel, settingsPair(s)],
        runnable,
        {
          invented: inventedHead ?? null,
          explicitCount: explicitCandidates.length,
        },
      )
      effectiveOverride = pickedOverride ?? inventedHead
      let explicitChosen = false
      if (pickedOverride) {
        const picked = pickedOverride
        explicitChosen = explicitCandidates.some(
          (c) => !!c && c.providerId === picked.providerId && c.modelId === picked.modelId,
        )
      }
      inventedByUs = !!effectiveOverride && effectiveOverride === inventedHead && !explicitChosen
      if (inventedByUs && effectiveOverride?.providerId === 'chatgpt-api' && getChatgptDowngradeBlock()) {
        const healthyFallback = runnable.find((r) => r.providerId !== 'chatgpt-api')
        if (healthyFallback) {
          effectiveOverride = healthyFallback
        }
      }
    }
    const effectiveProviderId =
      effectiveOverride?.providerId ?? (envLocked ? process.env['FATIAO_LLM_PROVIDER']?.trim() : undefined)
    if (effectiveProviderId === 'chatgpt-api' && getChatgptDowngradeBlock()) {
      const { classifyAgentError } = await import('./agent/agentErrors')
      const c = classifyAgentError('E_CHATGPT_DOWNGRADED')
      return { ok: false, message: c.message, fatiaoCode: c.code }
    }
    // Only remember a choice the user actually holds. Persisting the invented
    // catalog head is what pinned installs to `auto` (see runModelPick.ts).
    if (effectiveOverride && (explicitOverride || !inventedByUs)) {
      // A2A target runs and external channel turns running a bot's custom
      // defaultModel must not mutate the user's global lastModel.
      if (callerSlug !== A2A_CALLER_SLUG && !effectiveChannelContext) {
        setMainSettings({ lastModel: effectiveOverride })
      }
    }
    const mode = await pickMode(steps, effectiveOverride)
    const handle = runRegistry.beginRun(sessionId, mode, runBotId)
    if (!handle) {
      return { ok: false, message: '内部错误：会话仍在运行', fatiaoCode: 'E_SESSION_RUNNING' }
    }
    // Auto-approval context: the objective + the run's own model override, so the
    // gate's prompt carries what the agent is actually trying to do.
    let approvalCwd: string | undefined
    try {
      approvalCwd = resolveSessionCwd(sessionId, resolveLlmDataRoot())
    } catch {
      /* no session dir yet — the reviewer prompt just omits the boundary */
    }
    // Wave 4 高-1 — the app's own READ range for the Layer-0 containment check.
    // Reads of installed skills/plugins (dataRoot/agent/{skills,plugins}) and of
    // the factory resources dir are routine and may be auto-allowed; every other
    // read (`.npmrc`, a Keychain db, `~/Documents/...`) is left to the routine
    // allowlist / human card. Wrapped so a non-Electron caller just omits it.
    let approvalReadRoots: string[] | undefined
    try {
      const dataRoot = resolveLlmDataRoot()
      const roots = [join(dataRoot, 'agent', 'skills'), join(dataRoot, 'agent', 'plugins')]
      const { findPluginSeedRoot } = await import('./seedPlugins')
      const seed = findPluginSeedRoot()
      if (seed) roots.push(dirname(seed))
      approvalReadRoots = roots
    } catch {
      /* non-Electron / no seed root — no readRoots, which fails closed */
    }
    rememberRunContext(sessionId, handle.runId, {
      goal: displayGoal,
      ...(effectiveOverride ? { model: effectiveOverride } : {}),
      ...(approvalCwd ? { cwd: approvalCwd } : {}),
      ...(approvalReadRoots ? { readRoots: approvalReadRoots } : {}),
      ...(callerSlug ? { callerSlug } : {}),
      ...(attended ? { attended } : {}),
      ...(effectiveChannelContext ? { approvalInteractive: true } : {}),
      approvals: permissionMode.approvals,
    })

    // ── diag: beginRun ───────────────────────────────────────────
    {
      const sandboxWanted = mode === 'agent' && getMainSettings().agentSandbox && sandboxSupported()
      const diagDataRoot = resolveLlmDataRoot()
      const _agentSandboxDiag = getMainSettings().agentSandbox && sandboxSupported()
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
    /**
     * QA-1028 #4 — the LIVE half of the silent drop.
     *
     * A proactive run answers exactly `SILENT` when it decided not to disturb the
     * user. The projection drops that row on reload (`sessionProjection`), but the
     * live path used to send it anyway, so the row stayed on screen until the
     * session was re-projected — the user's 「SILENT 直接输出到主会话里」.
     *
     * The decision is only knowable once the WHOLE text exists, and holding just
     * the final delta would still flash the earlier `SIL|ENT` chunks. So for the
     * proactive caller the assistant text is buffered and judged ONCE at the
     * terminal event: silent ⇒ not one event is emitted (and the ring buffer the
     * reattach/reload path reads stays empty too, so live and reload agree);
     * otherwise the buffered events are replayed verbatim, deltaSeq and all.
     *
     * ponytail: a proactive message therefore arrives in one burst instead of
     * streaming. It is 1-3 sentences and it interrupts nobody, so that trade is
     * free; upgrade to a "first token decides" heuristic only if a longer
     * proactive message ever needs to type itself out.
     *
     * Scoped to the proactive caller: an ordinary run that ends with no assistant
     * text keeps its behaviour (the notice below still fires).
     */
    const holdSilentReply = allowSilentReply === true || callerSlug === REACTION_CALLER_SLUG
    const heldReply: AgentEvent[] = []
    // A reaction run may still produce thinking before it decides to stay
    // silent. Hold it next to the text so a `SILENT` answer emits NEITHER.
    const heldThinking: AgentEvent[] = []
    const flushHeldReply = () => {
      const thinking = heldThinking.splice(0, heldThinking.length)
      if (heldReply.length === 0) return
      const events = heldReply.splice(0, heldReply.length)
      // The decision itself lives in @fatiao/shared (`heldReplyIsSilent`) so this
      // path and the reload projection cannot disagree about what "said nothing"
      // means — and so a plain-node gate can drive it.
      if (heldReplyIsSilent(events)) return
      for (const e of thinking) pushEvent(e)
      for (const e of events) pushEvent(e)
    }
    // Only buffer + push live events for this runId (stale async no-ops)
    const pushEvent = (event: AgentEvent) => {
      // issue #202: the rung-1 idle compaction pass finishes while the session is
      // IDLE, then refreshes the composer gauge with a RUN-LESS `context_usage`
      // (`runId: ''`) — there is no run to attribute it to. `runRegistry.pushEvent`
      // keys strictly by the live handle's runId, so it would reject that event and
      // the gauge refresh never reached the renderer. This kind is SESSION-scoped
      // (compaction is a property of the session, not of a run), so it goes
      // straight to the renderer: no ring-buffer copy, and no plugin bus mirror —
      // a run-less event has no run for a mirror payload to name. Every other
      // event keeps the registry gate and the mirrors below untouched.
      if (event.runId === '' && event.kind === 'context_usage') {
        win?.webContents.send('agent:log', event)
        return
      }
      if (!runRegistry.pushEvent(sessionId, event)) return
      // Channel adapters observe the same live event stream (synchronously
      // enqueued onto the run's serialized hook chain).
      channelRun.onEvent(event)
      // Terminal events deliberately do NOT touch todo-state.json: the todo pack
      // owns that file (writes it on every tool call, re-reads it with its own
      // ts/mtime freshness rule). The old host-owned "wipe at run end" here
      // erased what the pack had just persisted, so todos vanished on session
      // switch / after a run ended.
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
      // ── QA-1026 §6: run completion outside the user's face ⇒ native notice ──
      // Fires on the SAME terminal events every producer already emits (inproc,
      // sandboxed worker, steps/mock, catch-path error), so there is no second
      // completion path to keep in sync. `isWindowFocused` is evaluated per event
      // — a run that ends after the user came back stays silent — and the notifier
      // itself re-tests focus + dedupes session+turn within 5 s, so a double
      // terminal emit (worker forward + host) still yields one notification.
      // Never awaited and never allowed to throw: a notice must never fail a run.
      if (event.kind === 'done' || event.kind === 'error') {
        let windowFocused = false
        try {
          windowFocused = getMainWindow()?.isFocused() === true
        } catch {
          /* window already gone ⇒ treat as background */
        }
        if (isBackgroundRun({ callerSlug, windowFocused })) {
          const ok = event.kind === 'done' && event.ok !== false
          // #8 — a reaction run that stays silent (conversation-closing tapback)
          // has nothing to announce. Every other background run keeps its notice.
          const reactionStayedSilent =
            callerSlug === REACTION_CALLER_SLUG && isSilentRunReply(lastAssistantText(sessionId, handle.runId))
          if (!reactionStayedSilent) {
            void runNotifier
              .notifyRunDone({
                sessionId,
                title: runNoticeTitle(sessionId, displayGoal),
                ok,
                turnId: handle.runId,
                // #183: proactive answers `SILENT` (or nothing) when it decided not
                // to bother the user — no notice for a message that was never sent.
                // SCOPED TO proactive: every other background run (automation jobs,
                // channel packs) keeps its notice exactly as before, so a job that
                // legitimately ends with no assistant text still tells the user.
                // Only on a SUCCESSFUL run: a failed run with no assistant text is
                // still the user's only signal that the job died.
                silent: ok && allowSilentReply === true && isSilentRunReply(lastAssistantText(sessionId, handle.runId)),
              })
              .then((r) => {
                // QA-1028 #6: surface the notifier's verdict — `delivered:false` /
                // `degraded:true` is exactly what "后台跑完没通知" looks like in a log.
                if (r && (r.notified === false || r.degraded === true || r.delivered === false)) {
                  console.warn('[notice] run done notice', JSON.stringify(r))
                }
              })
              .catch(() => {})
          }
        }
      }
    }

    /**
     * The single LIVE emission gate for this run (every producer — inproc, the
     * sandboxed worker forwarder, steps/mock — funnels through here, which is why
     * the silent hold lives here and not in each producer).
     */
    const emit = (event: AgentEvent) => {
      if (holdSilentReply) {
        if (event.kind === 'assistant_text') {
          heldReply.push(event)
          return
        }
        if (holdSilentReply && event.kind === 'assistant_thinking') {
          heldThinking.push(event)
          return
        }
        if (event.kind === 'done' || event.kind === 'error' || event.kind === 'cancelled') {
          if (heldReply.length === 0 && heldThinking.length > 0) heldThinking.length = 0
          flushHeldReply()
        }
      }
      pushEvent(event)
    }

    // Slice 1: the DIRECT initial user_message is the canonical turn #1 of the run.
    // The resident forwarder's echo of the same message_end(role=user) reuses #1
    // (counter already at seq 1 after the first pi turn_start), so they collapse
    // into one logical turn — preserves the renderer's text-dedupe until Slice 3.
    // Plugin/automation runs carry attachments the renderer never saw (no
    // composer row), so build the preview artifacts the chat card needs and ship
    // them on the user turn. Best-effort: a failed import just means no card.
    // Issue #287 — send-time phase returns {rows, warnings} shape; warnings surface
    // in the UI via the composer's warning channel.
    let eventAttachments: EventAttachmentView[] | undefined
    const ingestWarnings: string[] = []
    if (attachments && attachments.length > 0) {
      try {
        const { ingestExistingSessionFiles } = await import('./session/ingest')
        const { rows } = await ingestExistingSessionFiles(sessionId, attachments, (w) => ingestWarnings.push(...w))
        if (rows.length > 0) {
          const stamp = Date.now().toString(36)
          eventAttachments = rows.map((r, i) => ({
            id: `sess_att_${stamp}_${i}`,
            name: r.name,
            relPath: r.relPath,
            size: r.size,
            ...(r.artifactId ? { artifactId: r.artifactId } : {}),
          }))
        }
      } catch {
        /* cards are cosmetic */
      }
    }
    const initTurn = initialTurnId(sessionId, handle.runId)
    // #183: a hidden trigger turn emits `hidden:true`; the DURABLE half is one
    // ui-event keyed by the run's first user entry id, written inside
    // piSession.runPiGoal (the only place that sees the pi session manager).
    if (hiddenUserTurn === true) registerHiddenRun(sessionId, handle.runId)
    announceUserTurn({
      hiddenUserTurn,
      emit,
      event: {
        sessionId,
        runId: handle.runId,
        kind: 'user_message',
        text: stripDisplayAttachmentSuffix(displayGoal),
        ts: Date.now(),
        turnId: initTurn.turnId,
        turnSeq: initTurn.turnSeq,
        ...(eventAttachments ? { attachments: eventAttachments } : {}),
        ...(ingestWarnings.length > 0 ? { warnings: ingestWarnings } : {}),
      },
    })

    try {
      return await withAgentSessionId(sessionId, () =>
        withAgentRunId(handle.runId, async () => {
        if (mode === 'agent') {
          const agentSandbox = getMainSettings().agentSandbox && sandboxSupported()
          let elevated: boolean | null = null
          if (process.platform === 'win32') {
            const { queryProcessElevation } = await import('./agent/sandbox/winToken')
            elevated = queryProcessElevation()
          }
          const path = resolveRunPath(agentSandbox, elevated)

          // #250 — skills are per bot, so the enabled set is resolved for THIS
          // run's bot (never the `default` bot's). A caller that passed its own
          // list keeps it untouched (an explicit [] still means "no skills").
          const { resolveEnabledSkillPaths } = await import('./skillsStore')
          const botSkillPaths = skillPaths ?? resolveEnabledSkillPaths(resolveLlmDataRoot(), runBotId)

          beginAskUserRunContext(sessionId, handle.runId, emit)
          beginApprovalRunContext(sessionId, handle.runId, emit)
          beginVaultPromptRunContext(sessionId, handle.runId, emit)
          try {
            // Configured MCP tools are registered asynchronously (boot / save /
            // refresh). Both seats snapshot the registry inside the dispatch
            // below (inproc: piSession's extension load; sandbox: buildStart), so
            // wait here — bounded and never rejecting — before either does.
            await whenMcpReady()
            // Channel run start hook (beforeAgentStart) must precede the seat
            // invocation so the adapter's per-run state is fresh. Inert no-op
            // for desktop sessions.
            await channelRun.onBeforeStart()
            // Sandboxed-worker forwards worker terminal events via onEvent;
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
                editLastUser,
                skillPaths: botSkillPaths,
                // #183: the worker reports the trigger turn's pi entry id and
                // workerHost writes the durable ui-event (the worker has no
                // ui-events writer of its own).
                ...(hiddenUserTurn === true ? { hiddenUserTurn } : {}),
                // #286 — owner bot this run belongs to.
                ...(runBotId ? { botId: runBotId } : {}),
                ...(channelRun.promptAppendix ? { channelAppendix: channelRun.promptAppendix } : {}),
              })
            } else {
              const { runPiGoal } = await import('./agent/piSession')
              result = await runPiGoal(goalStr, {
                sessionId,
                runId: handle.runId,
                signal: handle.controller.signal,
                onEvent: emit,
                modelOverride: effectiveOverride ?? undefined,
                editLastUser,
                skillPaths: botSkillPaths,
                // #183: piSession writes the durable hidden-turn ui-event.
                ...(hiddenUserTurn === true ? { hiddenUserTurn } : {}),
                // #286 — owner bot this run belongs to.
                ...(runBotId ? { botId: runBotId } : {}),
                ...(channelRun.promptAppendix ? { channelAppendix: channelRun.promptAppendix } : {}),
              })
            }

            // Flush the channel's final reply / files as soon as the seat
            // returns (the finally block repeats this idempotently for error
            // paths).
            await channelRun.onSettled()

            const kind: AgentEventKind = handle.controller.signal.aborted
              ? 'cancelled'
              : result.ok
                ? 'done'
                : result.message === 'cancelled'
                  ? 'cancelled'
                  : 'error'
            if (kind === 'cancelled') skipDrain.add(sessionId)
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
            // wave3 #228 B2: the SUCCESS result echoes the live run id (`agentRun`'s
            // host service hands it back to the pack, which records it on the
            // `dispatched` decision row — proposal → row → this run's audit rows is
            // one join). Only on success: a failed/aborted run has nothing to join,
            // and the queued path ({ok:true, queued:true}) has no run id yet.
            return result.ok
              ? { ok: true, value: result, runId: handle.runId, ...(mentionWarnings.length ? { warnings: mentionWarnings } : {}) }
              : { ok: false, message: result.message, ...(result.fatiaoCode ? { fatiaoCode: result.fatiaoCode } : {}), ...(mentionWarnings.length ? { warnings: mentionWarnings } : {}) }
          } finally {
            // Subagent drain is pack-owned: each pack extension cancels +
            // drains its children in its `agent_settled` hook (normal, error
            // and abort all settle), and the sandboxed worker drains inside
            endAskUserRunContext(sessionId)
            endApprovalRunContext(sessionId)
            endVaultPromptRunContext(sessionId)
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

        const result = await run(goalStr, { steps: steps as { name: string; args?: unknown }[] | undefined, runId: handle.runId, onLog, signal: handle.controller.signal })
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
          if (kind === 'cancelled') skipDrain.add(sessionId)
          runRegistry.finishRun(sessionId, kind, handle.runId)
          if (handle.controller.signal.aborted) {
            return { ok: false, message: result.message || 'cancelled' }
          }
          return result.ok
            ? { ok: true, value: result, runId: handle.runId }
            : { ok: false, message: result.message || 'failed', value: result }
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
      if (kind === 'cancelled') skipDrain.add(sessionId)
      runRegistry.finishRun(sessionId, kind, handle.runId)
      return { ok: false, message: c.message, fatiaoCode: c.code }
    } finally {
      // Idempotent: normal completion already settled above; this covers
      // thrown errors / cancelled paths so a channel never loses its reply.
      await channelRun.onSettled()
      if (channelCtxToken) endActiveChannelContext(sessionId, channelCtxToken)
      clearRun(sessionId, handle.runId);
      clearHiddenRun(sessionId, handle.runId)
      // No KB cleanup here: the pack-owned mount set has to outlive the run that
      // created it (the whole entry is dropped on session deletion instead).
      forgetRun(handle.runId);
    }
    } finally {
      if (channelCtxToken) endActiveChannelContext(sessionId, channelCtxToken)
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
  // Synchronous handoff for submitGoal's direct executeGoal call (keeps the
  // pinned verbatim call signature while still scoping channelContext).
  const pendingSubmitChannelContexts = new Map<string, Record<string, unknown>>()
  // Last sessionId seen by agent:subscribe (reattach) — diff = session switch.
  let lastPluginSessionId: string | null = null
  async function tryDrainQueue(sessionId: string): Promise<void> {
    if (skipDrain.has(sessionId)) return
    if (drainingSessions.has(sessionId)) return
    if (submitChains.has(sessionId)) return
    drainingSessions.add(sessionId)
    try {
      while (!runRegistry.isRunning(sessionId)) {
        // Re-check the Stop hold INSIDE the loop: a Stop that lands while an
        // item is settling must keep the REMAINING FIFO held, not fire it as
        // fresh runs (KEEP 「Stop 保留队列：不发，等下次发送」; H28a).
        if (skipDrain.has(sessionId)) return
        const item = runRegistry.peekQueue(sessionId)
        if (!item) return
        try {
          const queuedChannelContext = (item as { channelContext?: Record<string, unknown> })
            .channelContext
          const result = await executeGoal(sessionId, item.goal, item.steps, item.modelOverride, item.permissionMode, item.editLastUser, item.attachments, item.skillPaths, undefined, item.callerSlug, item.attended, item.hiddenUserTurn, item.botId, item.mentions, item.allowSilentReply, queuedChannelContext)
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
    permissionMode: PermissionConfig = { approvals: 'auto' },
    editLastUser = false,
    attachments?: Array<{ name: string; relPath: string; size?: number }>,
    skillPaths?: string[],
    /** Pack that started this run (host service agentRun); see RunAgentGoalOpts. */
    callerSlug?: string,
    /** Composer-started run; see ApprovalRunContext.attended. */
    attended?: boolean,
    /** #183 — hide this run's triggering user turn; queued with the item. */
    hiddenUserTurn?: boolean,
    /** #249 — owner bot; omitted = resolve from the session, else `default`. */
    botId?: string,
    /** #284 Lane A — structured mention targets for single-chat A2A routing. */
    mentions?: Array<{ botId: string; name?: string }>,
    /** Generic opt-in for silent-reply handling. */
    allowSilentReply?: boolean,
    /** Run-scoped channel context (channel-originated runs only). */
    channelContext?: Record<string, unknown>,
  ): Promise<{ ok: boolean; message?: string; value?: unknown; fatiaoCode?: string; runId?: string; queued?: boolean }> {
    // #249 — a bot mid-cascade refuses NEW work before anything is queued or run.
    // `assertBotAcceptingRuns` is the same guard the cascade raises for the whole
    // delete, so a run created during it cannot resurrect the bot's sessions.
    const runBotId = resolveBotId(botId, sessionBotId(sessionId), sessionId)
    try {
      assertBotAcceptingRuns(runBotId)
    } catch (err) {
      if (err instanceof BotDeletingError) {
        return { ok: false, message: err.message, fatiaoCode: err.fatiaoCode }
      }
      throw err
    }
    skipDrain.delete(sessionId)
    // The queued path deliberately has NO run id at hand-off time: `pending`
    // resolves when the drain loop actually runs the item, so whatever run id
    // comes back rides on executeGoal's own result (see tryDrainQueue). This
    // declared shape therefore leaves `runId` optional and never invents one.
    const enqueueAwait = (): Promise<{
      ok: boolean
      message?: string
      value?: unknown
      fatiaoCode?: string
      runId?: string
    }> =>
      new Promise((resolve) => {
        const queued: Parameters<typeof runRegistry.enqueue>[1] & {
          channelContext?: Record<string, unknown>
        } = {
          goal: goalStr,
          steps: steps as { name: string; args?: unknown }[] | undefined,
          modelOverride,
          permissionMode,
          editLastUser,
          attachments,
          skillPaths,
          callerSlug,
          ...(attended ? { attended } : {}),
          ...(hiddenUserTurn === true ? { hiddenUserTurn } : {}),
          botId: runBotId,
          ...(mentions !== undefined ? { mentions } : {}),
          ...(allowSilentReply === true ? { allowSilentReply } : {}),
          ...(channelContext && typeof channelContext === 'object' ? { channelContext } : {}),
          enqueuedAt: Date.now(),
          resolve,
          reject: (err: Error) => {
            resolve({ ok: false, message: err.message })
          },
        }
        const enqResult = runRegistry.enqueue(sessionId, queued)
        if (!enqResult.ok) {
          // Forward the code, not only the zh message: without this the mirror-queue
          // cap notice (runRegistry E_QUEUE_FULL) reaches the renderer as a bare
          // system string and renders untranslated in non-zh UIs.
          resolve({ ok: false, message: enqResult.message, fatiaoCode: enqResult.fatiaoCode })
        }
        // Otherwise pending until tryDrainQueue resolves this item
      })

    // Bake attachment prefix (mirror executeGoal) into the queued text once; both
    // the inproc resident and the sandboxed worker consume it below. Native queue
    // is string-only: no mounts travel here, and a conversation's KBs come from
    // its own history, so the live run's KB inputs are unchanged.
    let text = goalStr
    if (attachments && attachments.length > 0) {
      text = text + buildAttachmentContext(resolveSessionStateDir(sessionId), attachments)
    }

    // Per-session submit gate: FCFS ordering for concurrent idle submissions.
    // First submit to arrive owns the beginRun decision; later submits wait
    // until it has registered the run (onRunBegun), then see isRunning→enqueue.
    let prev = submitChains.get(sessionId)
    while (prev) {
      await prev
      prev = submitChains.get(sessionId)
    }
    let releaseChain!: () => void
    let released = false
    let chain!: Promise<void>
    const release = () => {
      if (released) return
      released = true
      releaseChain()
      if (submitChains.get(sessionId) === chain) submitChains.delete(sessionId)
    }
    chain = new Promise<void>((resolve) => {
      releaseChain = resolve
    })
    submitChains.set(sessionId, chain)
    // A FIFO enqueue returns a pending promise that only resolves when the
    // drain loop runs the item. It must be awaited AFTER the submit-chain lock
    // is released (outside try/finally), otherwise the holder stays in
    // submitChains and tryDrainQueue refuses to drain the very item it waits on.
    let deferredPending: Promise<{
      ok: boolean
      message?: string
      value?: unknown
      fatiaoCode?: string
      runId?: string
    }> | null = null
    try {
    // Phase 2 / Slice 2.2: inproc resident session → native follow-up.
    // Kickoff window: `beginRun` registers the run BEFORE runPiGoal creates the
    // resident and calls `session.prompt`, and on a slow box that gap is
    // seconds. A follow-up sent in the gap found no resident at all (or an idle
    // one) and fell through to the host FIFO, so it executed as a SEPARATE run
    // after the live one while its neighbours joined the native queue and ran
    // inside it — the first follow-up ended up LAST (measured on Windows:
    // send M0,M1,M2 → run order M1,M2,M0). Hold the send with the same
    // wall-clock policy as the sandbox path below, so every follow-up of one
    // live inproc run lands in the same queue in send order.
    const hasMentions = Boolean(mentions && mentions.length > 0)
    const inprocLive =
      runRegistry.modeOf(sessionId) === 'agent' &&
      !(getMainSettings().agentSandbox && sandboxSupported())
    if (!hasMentions && (getResident(sessionId) || inprocLive)) {
      const residentStart = Date.now()
      const residentDeadlineMs = residentStart + KICKOFF_DEADLINE_MS
      let residentAttempt = 0
      let r: { ok: boolean; fatiaoCode?: string; message?: string } = {
        ok: false,
        fatiaoCode: 'E_SESSION_IDLE',
      }
      for (;;) {
        const resident = getResident(sessionId)
        if (resident?.session.isStreaming) {
          r = await followUpResident(sessionId, text)
          if (r.ok || r.fatiaoCode !== 'E_SESSION_IDLE') break
        } else if (!resident && !inprocLive) {
          break
        }
        if (
          !shouldKeepWaitingKickoff({
            now: Date.now(),
            deadlineMs: residentDeadlineMs,
            attempt: residentAttempt,
            lastReason: 'idle',
            isRunning: runRegistry.isRunning(sessionId),
          })
        ) {
          break
        }
        await new Promise((res) => setTimeout(res, kickoffBackoffMs(residentAttempt)))
        residentAttempt++
      }
      if (r.ok) {
        appendDiag(resolveLlmDataRoot(), {
          phase: 'submit.route',
          sessionId,
          route: 'resident.native',
          attempts: residentAttempt,
          textLen: text.length,
          ts: Date.now(),
        })
        return r
      }
      if (r.fatiaoCode === 'E_SESSION_IDLE') {
        // Run settled (or the budget expired) → fall through to executeGoal
        const waitedMs = Date.now() - residentStart
        if (waitedMs > 0 && runRegistry.isRunning(sessionId)) {
          console.warn('[agentIpc] resident follow-up kickoff fallback', { sessionId, waitedMs })
        }
        appendDiag(resolveLlmDataRoot(), {
          phase: 'submit.route',
          sessionId,
          route: 'resident.idleFallback',
          waitedMs,
          attempts: residentAttempt,
          running: runRegistry.isRunning(sessionId),
          queueLen: runRegistry.queueLength(sessionId),
          textLen: text.length,
          ts: Date.now(),
        })
      } else {
        return r // 满员等
      }
    }

    // Phase 3 / Slice 3.1: sandboxed-worker resident session follow-up.
    // Sandbox sessions have no main-side resident, so route a streaming sandbox
    // session's follow-up to its resident worker (which now owns a native queue).
    if (!hasMentions && getMainSettings().agentSandbox && sandboxSupported()) {
      const { sandboxFollowUp } = await import('./agent/sandbox/workerHost')
      let sb = await sandboxFollowUp(sessionId, text)
      // Kickoff window: the submit gate releases at beginRun, but the worker's
      // session.prompt starts seconds later on slow boxes, so a follow-up frame
      // can beat the start frame and be rejected with 'no-session' (no
      // activeSession yet) or 'idle' (session exists but session.isStreaming is
      // still false — agentWorker.ts ~1532). Hold the send and keep polling
      // until the worker can take it, so it lands in the NATIVE queue (visible
      // in QueueStrip + consumed inside the live run) instead of falling
      // through to the outer FIFO, where it executed as a SEPARATE follow-up
      // run. Budget is wall-clock (not a fixed tick count); the moment the run
      // is gone the FIFO is the correct path again, and on expiry we still fall
      // through — a send must never hang forever.
      const kickoffStart = Date.now()
      const kickoffDeadlineMs = kickoffStart + KICKOFF_DEADLINE_MS
      let kickoffAttempt = 0
      while (
        !sb.ok &&
        shouldKeepWaitingKickoff({
          now: Date.now(),
          deadlineMs: kickoffDeadlineMs,
          attempt: kickoffAttempt,
          lastReason: sb.reason ?? 'unknown',
          isRunning: runRegistry.isRunning(sessionId),
        })
      ) {
        await new Promise((r) => setTimeout(r, kickoffBackoffMs(kickoffAttempt)))
        kickoffAttempt++
        sb = await sandboxFollowUp(sessionId, text)
      }
      const kickoffWaitedMs = Date.now() - kickoffStart
      if (sb.ok) {
        return { ok: true, queued: true }
      }
      if (sb.reason === 'full') {
        // Localizable notice: the raw zh `message` stays for log/non-UI consumers,
        // the code is what the renderer maps through its own locale table
        // (`chat.err.E_QUEUE_FULL`), so an EN UI never prints this zh string.
        return { ok: false, message: `会话排队已满（最多 ${MAX_SESSION_QUEUE} 条）`, fatiaoCode: 'E_QUEUE_FULL' }
      }
      // 'idle' | 'no-worker' | 'no-session' → fall through to mirror queue / executeGoal.
      // The fall-through used to be silent. If we gave up while the run was
      // still live and the worker only ever said "not reachable yet", this send
      // is about to execute as a separate follow-up run — say so loudly.
      const kickoffOutcome = classifyKickoffOutcome({
        waitedMs: kickoffWaitedMs,
        lastReason: sb.reason ?? 'unknown',
        runEnded: !runRegistry.isRunning(sessionId),
      })
      if (kickoffOutcome === 'fallback-timeout') {
        console.warn('[agentIpc] sandbox follow-up kickoff fallback', {
          sessionId,
          waitedMs: kickoffWaitedMs,
          lastReason: sb.reason ?? 'unknown',
        })
      }
    }

    // Busy or non-empty queue → enqueue (FIFO). Kick drain if idle-but-queued
    // (orphan queue) so items are not stuck without an active run.
    // Race: two idle agent:run both pass isRunning → second beginRun null
    // (E_SESSION_RUNNING) → enqueue, not surface as internal error.
    if (runRegistry.isRunning(sessionId) || runRegistry.queueLength(sessionId) > 0) {
      deferredPending = enqueueAwait()
      appendDiag(resolveLlmDataRoot(), {
        phase: 'submit.route',
        sessionId,
        route: 'fifo',
        running: runRegistry.isRunning(sessionId),
        queueLen: runRegistry.queueLength(sessionId),
        textLen: text.length,
        ts: Date.now(),
      })
    } else {
      let result
      if (channelContext && typeof channelContext === 'object') {
        pendingSubmitChannelContexts.set(sessionId, channelContext)
        try {
          result = await executeGoal(sessionId, goalStr, steps, modelOverride, permissionMode, editLastUser, attachments, skillPaths, release, callerSlug, attended, hiddenUserTurn, runBotId, mentions, allowSilentReply)
        } finally {
          pendingSubmitChannelContexts.delete(sessionId)
        }
      } else {
        result = await executeGoal(sessionId, goalStr, steps, modelOverride, permissionMode, editLastUser, attachments, skillPaths, release, callerSlug, attended, hiddenUserTurn, runBotId, mentions, allowSilentReply)
      }
      if (!result.ok && result.fatiaoCode === 'E_SESSION_RUNNING') {
        deferredPending = enqueueAwait()
      } else {
        return result
      }
    }
    } finally {
      release()
      if (submitChains.get(sessionId) === chain) submitChains.delete(sessionId)
      if (deferredPending === null) {
        await tryDrainQueue(sessionId)
      } else {
        // Release first, then kick the drain without awaiting the pending FIFO
        // item here; the return below awaits it once the lock is gone.
        void tryDrainQueue(sessionId)
      }
    }
    if (deferredPending !== null) return deferredPending
    return { ok: false, message: 'submit did not produce a result' }
  }

  setAgentGoalRunner(async ({ sessionId, goal, modelOverride, permissionMode, attachments, skillPaths, callerSlug, hiddenUserTurn, botId, allowSilentReply, channelContext }) => {
    return submitGoal(
      sessionId,
      goal,
      undefined,
      modelOverride,
      // Scheduler / plugin callers pick their own mode (automation sends 跳过);
      // anything else keeps the default reviewer gate.
      permissionMode ?? { approvals: 'auto' },
      false,
      attachments,
      skillPaths,
      callerSlug,
      undefined,
      // #183: automation's fire path + the proactive pack hide their trigger turn.
      hiddenUserTurn,
      // #249: pack-started runs carry the bot they run for.
      botId,
      undefined,
      allowSilentReply,
      channelContext,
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

    const { sessionId, goal, steps, modelOverride, permissionMode, editLastUser, attachments, mounts, botId, mentions } = parsed.data
    if ((goal ?? '').length > 100_000) {
      return { ok: false, message: 'Message too long (limit 100,000 characters) — please split it.', fatiaoCode: 'E_MESSAGE_TOO_LONG' }
    }
    // mounts: only the unknown-mount-type gate concerns the host — the `kb` mount
    // is pack-owned (and stateless since 2026-09-29), see agent/mounts.ts.
    if (!attachmentsRelPathsValid(sessionId, attachments)) {
      return { ok: false, message: 'Invalid attachment path', fatiaoCode: 'E_INVALID_ATTACHMENT_PATH' }
    }
    const norm = normalizeMounts(mounts, resolveLlmDataRoot())
    if (!norm.ok) {
      return { ok: false, message: FatiaoErrorMessageZh[FatiaoErrorCode.MOUNT_UNKNOWN], fatiaoCode: FatiaoErrorCode.MOUNT_UNKNOWN }
    }
    return submitGoal(
      sessionId,
      goal ?? '',
      steps,
      modelOverride,
      permissionMode,
      editLastUser ?? false,
      attachments,
      undefined,
      undefined,
      // Only the composer (this handler) starts an ATTENDED run; automation and
      // plugin/scheduler entry points leave it unset (unattended).
      true,
      undefined,
      // #249 — the renderer sends with its active bot; omitted = derive.
      botId,
      mentions,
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
    if (!attachmentsRelPathsValid(sessionId, attachments)) {
      return { ok: false, reason: 'invalid-attachment-path' }
    }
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
      if (getMainSettings().agentSandbox && sandboxSupported()) {
        const { sandboxPromote } = await import('./agent/sandbox/workerHost')
        const sb = await sandboxPromote(sessionId, text)
        appendDiag(resolveLlmDataRoot(), { phase: 'queuePromote.sandbox', ok: sb.ok, reason: sb.reason })
        if (sb.ok) return { ok: true }
        if (sb.reason === 'idle') {
          // The raise gesture is the user acting in the composer's queue strip,
          // exactly like a normal send: the promoted turn is ATTENDED (its user
          // bubble is shown, approval context marks it composer-started). Passing
          // `undefined` here made an idle promote behave like a scheduler run.
          return submitGoal(
            sessionId,
            text,
            undefined,
            undefined,
            undefined,
            false,
            undefined,
            undefined,
            undefined,
            true,
          )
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
    if (getMainSettings().agentSandbox && sandboxSupported()) {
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
      if (getMainSettings().agentSandbox && sandboxSupported()) {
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
      if (getMainSettings().agentSandbox && sandboxSupported()) {
        const { sandboxEditQueued } = await import('./agent/sandbox/workerHost')
        const sb = await sandboxEditQueued(sessionId, { layer, index, expectedText }, newText)
        if (sb.ok) return { ok: true }
        if (sb.reason) return { ok: false, reason: sb.reason, message: sb.message }
      }
    }
    return r
  })

  // Renderer ack for the generic message-annotation service: the host waits for
  // this before answering a pack's `annotateMessage` call, so a dropped
  // annotation (unknown session / no target row) is reported as `applied:false`
  // instead of a fake success. Low-risk cosmetic data; still sender-gated.
  ipcMain.handle('message:annotation:ack', async (e, payload: unknown) => {
    if (!isTrustedSender(e.senderFrame ?? e.sender, getMainWindow()?.webContents)) {
      return { ok: false, message: '拒绝：IPC 发送方不是主窗口', fatiaoCode: FatiaoErrorCode.IPC_SENDER }
    }
    const p = (payload && typeof payload === 'object' ? payload : {}) as {
      id?: unknown
      applied?: unknown
      reason?: unknown
    }
    const { resolveMessageAnnotationAck } = await import('./agent/messageAnnotations')
    return { ok: resolveMessageAnnotationAck(p.id, p) }
  })

  // Renderer ack for the agent → user reaction service. The host waits for this
  // before answering `chat.react`, so "no live window" / "unknown target" is
  // reported as applied:false instead of a fake success. Cosmetic data only;
  // the channel is still sender-gated.
  ipcMain.handle('message:reaction:ack', async (e, payload: unknown) => {
    if (!isTrustedSender(e.senderFrame ?? e.sender, getMainWindow()?.webContents)) {
      return { ok: false, message: '拒绝：IPC 发送方不是主窗口', fatiaoCode: FatiaoErrorCode.IPC_SENDER }
    }
    const p = (payload && typeof payload === 'object' ? payload : {}) as {
      id?: unknown
      applied?: unknown
      messageId?: unknown
      reason?: unknown
    }
    const { resolveMessageReactionAck } = await import('./agent/messageReactions')
    return { ok: resolveMessageReactionAck(p.id, p) }
  })

  // #8 — the user tapped a reaction on an agent message. A non-empty reaction
  // starts an unattended, hidden-trigger run carrying the `chat-reaction` caller
  // slug, so a closing tapback can answer SILENT and emit nothing. A retraction
  // (`emoji: ''`) is persisted and stops there: it never starts a run.
  ipcMain.handle('agent:reactToMessage', async (e, params: unknown) => {
    if (!isTrustedSender(e.senderFrame ?? e.sender, getMainWindow()?.webContents)) {
      return { ok: false, message: '拒绝：IPC 发送方不是主窗口', fatiaoCode: FatiaoErrorCode.IPC_SENDER }
    }
    const Schema = z.object({
      sessionId: z.string().min(1).max(128),
      messageId: z.string().min(1).max(256),
      entryId: z.string().min(1).max(256).optional(),
      emoji: z.string().max(32),
      messagePreview: z.string().max(2000).optional(),
      // The renderer already wrote the durable user slot itself (it shows the
      // tapback optimistically); `true` skips the host-side duplicate append.
      alreadyPersisted: z.boolean().optional(),
      modelOverride: z
        .object({ providerId: z.string().min(1), modelId: z.string().min(1) })
        .optional(),
      permissionMode: PermissionConfigSchema.optional(),
      botId: z.string().min(1).max(128).optional(),
    })
    const parsed = Schema.safeParse(params)
    if (!parsed.success) {
      return { ok: false, message: parsed.error.issues.map((i) => i.message).join('; ') }
    }
    // Same rule as `messageReactions.ts#isSafeSessionId`: a session id is a single
    // directory name, never a path.
    if (parsed.data.sessionId.includes('..') || /[/\\]/.test(parsed.data.sessionId)) {
      return { ok: false, message: 'Invalid session id' }
    }
    const {
      sessionId,
      messageId,
      entryId,
      emoji,
      messagePreview,
      alreadyPersisted,
      modelOverride,
      permissionMode,
      botId,
    } = parsed.data
    const normalized = normalizeReactionEmoji(emoji)
    if (normalized === null) {
      return { ok: false, message: 'Invalid reaction emoji' }
    }
    // Best-effort durable half: the renderer already showed the tapback, so a
    // failed transcript write must not fail the gesture. Retraction is an
    // explicit per-actor null so the sibling (agent) slot survives.
    if (entryId && alreadyPersisted !== true) {
      try {
        const { appendUiEvent } = await import('./session/uiEvents')
        appendUiEvent(sessionId, 'msg', entryId, {
          __entryId: entryId,
          reactions: buildReactionUiPatch(
            normalized
              ? { user: { actor: 'user', emoji: normalized, ts: Date.now() } }
              : undefined,
            'user',
          ),
        })
      } catch {
        /* cosmetic persistence is best-effort */
      }
    }
    if (normalized === '') {
      return { ok: true, triggered: false, retracted: true }
    }
    const hasAuth =
      (modelOverride ? await providerHasPiAuth(modelOverride.providerId) : false) ||
      (await hasConfiguredPiAuth())
    if (!hasAuth) {
      return { ok: true, triggered: false, reason: 'no-credentials' }
    }
    const reactionGoal = formatUserReactionPrompt({ emoji: normalized, messagePreview, messageId })
    const res = await submitGoal(
      sessionId,
      reactionGoal,
      undefined,
      modelOverride,
      permissionMode ?? { approvals: 'auto' },
      false,
      undefined,
      undefined,
      REACTION_CALLER_SLUG,
      true,
      true,
      botId,
    )
    return { ...res, triggered: res.ok === true }
  })

  // ── Warmup pool (P0): pre-spawn an idle worker so the next Send reuses it ──
  ipcMain.handle('agent:warmup', async (e, params: unknown) => {
    if (!isTrustedSender(e.senderFrame ?? e.sender, getMainWindow()?.webContents)) {
      return { ok: false, message: '拒绝：IPC 发送方不是主窗口', fatiaoCode: FatiaoErrorCode.IPC_SENDER }
    }
    if (!(getMainSettings().agentSandbox && sandboxSupported())) {
      return { ok: true, ready: true, skipped: true }
    }
    const Schema = z.object({
      sessionId: z.string().min(1),
      modelOverride: z
        .object({ providerId: z.string().min(1), modelId: z.string().min(1) })
        .optional(),
      mounts: MountsSchema,
    })
    const parsed = Schema.safeParse(params)
    if (!parsed.success) {
      return { ok: false, message: parsed.error.issues.map((i) => i.message).join('; ') }
    }
    const { sessionId, modelOverride, mounts } = parsed.data
    const dr = resolveLlmDataRoot()
    const norm = normalizeMounts(mounts, dr)
    if (!norm.ok) {
      return { ok: false, message: FatiaoErrorMessageZh[FatiaoErrorCode.MOUNT_UNKNOWN], fatiaoCode: FatiaoErrorCode.MOUNT_UNKNOWN }
    }
    // KB list: none — a conversation's KBs live in the conversation itself (no
    // mount state since 2026-09-29). The pooled-worker identity is therefore
    // keyed on skills only.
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
      const warmupBotId = resolveBotId(undefined, sessionBotId(sessionId), sessionId)
      const entry = await warmupPool({ sessionId, dataRoot: dr, modelOverride, kbs: [], botId: warmupBotId })
      return { ok: true, ready: true, pid: entry.child.pid }
    } catch {
      return { ok: true, ready: false }
    }
  })

  /** Cancel the current run; the per-session FIFO queue is preserved (skip-drain). */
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
    // Single implementation: also serves the `agentCancel` host service. Aligns
    // with pi session.abort() semantics — abort interrupts the current run but
    // PRESERVES the queue (steering/followUp); the per-session FIFO stays
    // enqueued for the next drain (Phase 2 native queue).
    return cancelAgentRun(sessionId)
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
      SUBAGENT_STATE_FILES,
    )
    // Persisted snapshots are only replayed when they belong to the current run
    // (or carry no runId — pack-written, always replayable). A stale snapshot
    // from an older run must never replay on re-subscribe / session switch.
    if (subState && Array.isArray(subState.agents) && sessionStateReplayable(subState, run?.runId)) {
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
      sessionStateReplayable(todoState, run?.runId)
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
        // busy = active run OR mid-drain OR a queue that WILL still drain.
        // A post-Stop held queue (skipDrain) is NOT busy — Stop means "hold
        // until the next send", so the renderer must be allowed to read idle
        // (computeSessionBusy; H28a).
        queueLength: runRegistry.queueLength(sessionId),
        busy: computeSessionBusy({
          isRunning: runRegistry.isRunning(sessionId),
          draining: drainingSessions.has(sessionId),
          queueLength: runRegistry.queueLength(sessionId),
          skipDrainHeld: skipDrain.has(sessionId),
        }),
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
