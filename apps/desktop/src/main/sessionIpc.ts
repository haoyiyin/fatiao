import { loadPiSessionManager } from './agent/piSessionLoader'
import { ipcMain, dialog, BrowserWindow } from 'electron'
import { z } from 'zod'
import { basename, join, resolve } from 'node:path'
import { existsSync, statSync, copyFileSync, realpathSync, rmSync } from 'node:fs'
import { computeSessionPrune } from '@fatiao/shared'
import { isTrustedSender, isTrustedSenderForEvent, setMainWindowGetter } from './ipcSender'
import { deleteArtifact, deleteSessionAssets } from './artifact/store'
import {
  ensureSessionDir,
  deleteSessionDir,
  getSessionEntry,
  resolveSessionAbsolutePath,
  listExistingSessionIds,
  listIndexEntries,
  listDeletedIds,
  dropStagedUpload,
  pruneStagedUploads,
  sweepDraftSessions,
  historyExtraFor,
  isDraftSession,
  scheduleSessionDirCleanup,
  isProtectedSessionRelativeDir,
  setSessionTitle,
  setSessionModelOverride,
  renameProject,
  removeProject,
  projectPathKey,

} from './session/store'
import { resolveUploadsTarget } from './session/uploadTarget'
import { isMainChatId } from './session/paths'
import { collectSupersededTexts } from './session/supersededTexts'
import { clearSession as clearPackSession } from './pluginHost/packHooks'
import { runRegistry } from './agent/runRegistry'
import { endAskUserRunContext } from './agent/askUserUi'
import { endApprovalRunContext } from './agent/approvalUi'
import { endVaultPromptRunContext } from './bots/credentials/vaultPromptUi'
import { resolveTranscriptDir } from './agent/piSessionStore'
import {
  ingestSessionFiles,
  resolveUploadName,
  isUploadPathError,
  pathFreeUploadReason,
  MAX_UPLOAD_BYTES,
  emptyFileWarning,
  renamedNameWarning,
  skippedNamesWarning,
  duplicateFileWarning,
  type UploadValue,
} from './session/ingest'
import {
  uploadFailure,
  formatUploadLimit,
  resolveUploadLocale,
  uploadDialogFilter,
  clipUploadName,
  UPLOAD_NAME_REASON_WRITE_FAILED,
  UPLOAD_ERR_OVERSIZE,
  UPLOAD_ERR_NAME_UNUSABLE,
  UPLOAD_ERR_FAILED,
  type UploadWarning,
} from './session/uploadErrorText'
import { stripDisplayAttachmentSuffix } from './agent/attachmentContext'
import { estimateContextTokens } from './agent/contextUsage'
import { removeSessionsFromIndex } from './search/index'

// ── Result types ──
// `warnings` is the upload composer's non-fatal channel: coded envelopes so the
// renderer can localize them (see uploadErrorText.ts), with plain strings still
// allowed for the artifact importer's degradation reasons.
type Ok<T> = { ok: true; value: T; warnings?: UploadWarning[] }
type Err = { ok: false; message: string; fatiaoCode?: string; vars?: Record<string, string | number> }
type Result<T> = Ok<T> | Err

function success<T>(value: T, warnings?: UploadWarning[]): Ok<T> {
  return { ok: true, value, ...(warnings && warnings.length ? { warnings } : {}) }
}
function failure(message: string, fatiaoCode?: string, vars?: Record<string, string | number>): Err {
  return { ok: false, message, ...(fatiaoCode ? { fatiaoCode } : {}), ...(vars ? { vars } : {}) }
}

// ── Transcript message shape (main-side, never imports renderer types) ──
interface TranscriptMessage {
  id: string
  role: 'user' | 'assistant' | 'tool-call' | 'tool-result'
  content: string
  createdAt: number
  /**
   * #183 — pi session ENTRY id this row came from (fail-soft: absent when the
   * entry expansion could not be matched 1:1 to the context messages). The
   * durable hidden-turn ui-event is keyed by it (`__entryId`).
   */
  entryId?: string
  thinking?: string
  thinkingCollapsed?: boolean
  /** U5 — measured wall-clock duration of this row. For rehydrated tool rows the
   * transcript merger stamps `toolResult.ts - toolCall.ts` here, so the turn
   * process rail can show real elapsed time instead of only the few steps a
   * live producer happened to measure. */
  durationMs?: number
  toolName?: string
  toolArgs?: unknown
  toolOk?: boolean
  toolValue?: unknown
  toolQuestion?: string
  toolRunning?: boolean
  toolCallId?: string
  toolRequestId?: string
}

function joinTextBlocks(blocks: unknown[]): string {
  if (!Array.isArray(blocks)) return ''
  return blocks
    .filter((b) => (b as Record<string, unknown>).type === 'text')
    .map((b) => (typeof (b as Record<string, unknown>).text === 'string' ? String((b as Record<string, unknown>).text) : ''))
    .join('')
}
function joinThinkingBlocks(blocks: unknown[]): string | undefined {
  if (!Array.isArray(blocks)) return undefined
  const parts = blocks
    .filter((b) => (b as Record<string, unknown>).type === 'thinking')
    .map((b) => (typeof (b as Record<string, unknown>).thinking === 'string' ? String((b as Record<string, unknown>).thinking) : ''))
  return parts.length ? parts.join('') : undefined
}
function toolValueFromToolResult(m: Record<string, unknown>): unknown {
  // pi ToolResultMessage: content is (Text|Image)[] + optional details + isError
  if (Array.isArray(m.content)) {
    const text = joinTextBlocks(m.content as unknown[])
    if (text) return text
  }
  if (m.details !== undefined) {
    if (typeof m.details === 'string') return m.details
    try {
      return JSON.stringify(m.details)
    } catch {
      return String(m.details)
    }
  }
  if (typeof m.content === 'string') return m.content
  return ''
}

export function mapAgentMessages(
  messages: unknown[],
  /** Per-message pi entry id, index-aligned with `messages` (see #183). */
  entryIds?: Array<string | undefined>,
): TranscriptMessage[] {
  const out: TranscriptMessage[] = []
  // toolCallId -> index in out for merge of toolResult into tool-call row
  const toolIndexByCallId = new Map<string, number>()
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i] as Record<string, unknown>
    const role = m.role as string | undefined
    const ts = typeof m.timestamp === 'number' ? (m.timestamp as number) : Date.now()
    const synthId = `hist-${i}-${ts}`
    // Attached as a spread so a missing id never adds an `entryId: undefined` key.
    const entry = entryIds?.[i]
    const withEntry: { entryId?: string } = entry ? { entryId: entry } : {}
    if (role === 'user') {
      const id = typeof m.id === 'string' ? (m.id as string) : synthId
      let content = ''
      if (typeof m.content === 'string') content = m.content as string
      else if (Array.isArray(m.content)) content = joinTextBlocks(m.content as unknown[])
      content = stripDisplayAttachmentSuffix(content)
      out.push({ id, role: 'user', content, createdAt: ts, ...withEntry })
      continue
    }
    if (role === 'assistant') {
      const id = typeof m.id === 'string' ? (m.id as string) : synthId
      const contentArr = Array.isArray(m.content) ? (m.content as unknown[]) : []
      const text = Array.isArray(m.content) ? joinTextBlocks(contentArr) : (typeof m.content === 'string' ? String(m.content) : '')
      const thinking = Array.isArray(m.content) ? joinThinkingBlocks(contentArr) : undefined
      // Emit assistant row if it has visible text/thinking (avoid blank bubble when only toolCalls)
      const hasVisible = (text && text.trim().length > 0) || (thinking && thinking.length > 0)
      // If assistant has no visible text/thinking (tool-call-only, or a turn that died
      // before any block arrived), skip the bubble — tool rows carry the turn.
      // Emit ONLY when the turn has something to show. The old `|| !hasToolCalls`
      // arm also emitted a content-less assistant row for a turn that died before
      // any block arrived (stopReason 'error', content []), which rehydrated as a
      // bare avatar + empty bubble with no explanation (MAC-C5-01).
      if (hasVisible) {
        out.push({
          id,
          role: 'assistant',
          content: text || '',
          createdAt: ts,
          ...withEntry,
          ...(thinking !== undefined ? { thinking } : {}),
          thinkingCollapsed: thinking !== undefined ? true : undefined,
        })
      }
      // Each toolCall block becomes a tool-call row (running until toolResult merges)
      if (Array.isArray(m.content)) {
        for (const b of m.content as Record<string, unknown>[]) {
          if (b.type !== 'toolCall') continue
          const tcId = typeof b.id === 'string' ? (b.id as string) : `${id}-tc-${out.length}`
          const rawName = typeof b.name === 'string' ? (b.name as string) : 'unknown'
          const toolName = rawName.replace(/_/g, '.')
          const toolArgs = (b.arguments as unknown) ?? undefined
          const row: TranscriptMessage = {
            id: tcId,
            role: 'tool-call',
            content: '',
            createdAt: ts,
            ...withEntry,
            toolName,
            toolArgs,
            toolCallId: tcId,
            toolRunning: true,
          }
          // ask_question (host) + legacy pack ask names: surface question for UI
          if (
            rawName === 'ask_question' ||
            rawName === 'plugin_ask_question' ||
            toolName === 'ask.question' ||
            toolName === 'plugin.ask.question' ||
            toolName === 'ask.user.question' ||
            toolName === 'ask_user_question'
          ) {
            const args = toolArgs as Record<string, unknown> | null
            const direct = args?.question
            const questions = args?.questions
            const first = Array.isArray(questions) ? questions[0] as Record<string, unknown> | undefined : undefined
            const q = typeof direct === 'string' ? direct : first?.question
            if (typeof q === 'string') (row as TranscriptMessage).toolQuestion = q
          }
          toolIndexByCallId.set(tcId, out.length)
          out.push(row)
        }
      }
      continue
    }
    if (role === 'toolResult') {
      const toolCallId = typeof m.toolCallId === 'string' ? (m.toolCallId as string) : ''
      const rawName = typeof m.toolName === 'string' ? (m.toolName as string) : 'unknown'
      const toolName = rawName.replace(/_/g, '.')
      const isError = m.isError === true
      const value = toolValueFromToolResult(m)
      const idx = toolCallId ? toolIndexByCallId.get(toolCallId) : undefined
      if (idx !== undefined) {
        // Merge into existing tool-call row (live finalization semantics)
        const row = out[idx]
        row.toolOk = !isError
        row.toolValue = value
        row.toolRunning = false
        // N2: failed rows keep the reason in `content` so the collapsed row can
        // show it (live path does the same in message/toolFinalize).
        if (isError && typeof value === 'string' && value) row.content = value
        // preserve original toolName/args; ensure toolCallId present
        if (!row.toolName) row.toolName = toolName
        if (!row.toolCallId) row.toolCallId = toolCallId
        // U5 — a rehydrated tool row has no measured duration, so the rail's step
        // sum only covered the handful of steps the live producer reported and a
        // 4m 38s run rendered as 8.8s. Stamp the toolResult→toolCall delta here
        // (never overwriting a duration the row already carries).
        if (
          row.durationMs == null &&
          typeof row.createdAt === 'number' &&
          typeof ts === 'number' &&
          ts >= row.createdAt
        ) {
          row.durationMs = Math.max(0, ts - row.createdAt)
        }
        // ask answer passthrough: store answer in toolValue already, also keep toolQuestion if present
        continue
      }
      // Orphan toolResult (no preceding toolCall, e.g. compacted) — emit standalone row
      const id = toolCallId || (typeof m.toolCallId === 'string' ? String(m.toolCallId) : synthId)
      const row: TranscriptMessage = {
        id,
        role: 'tool-call',
        content: isError && typeof value === 'string' ? value : '',
        createdAt: ts,
        ...withEntry,
        toolName,
        toolCallId: toolCallId || undefined,
        toolOk: !isError,
        toolValue: value,
        toolRunning: false,
      }
      if (toolCallId) toolIndexByCallId.set(toolCallId, out.length)
      out.push(row)
      continue
    }
    // ignore other roles (e.g. custom) for transcript
  }
  // Any remaining running tool rows that never got a result → mark failed closed (no infinite spinner)
  for (const row of out) {
    if (row.role === 'tool-call' && row.toolRunning === true && row.toolOk === undefined) {
      row.toolRunning = false
      row.toolOk = false
    }
  }
  return out
}

function formatZodError(err: z.ZodError): string {
  return err.issues.map((i) => i.message).join('; ')
}

// ── Schemas ──
/** Same safe-id rule as session/store assertSafeSessionId, as a predicate. */
function isSafeSessionId(id: string): boolean {
  return typeof id === 'string' && !!id && id.length <= 128 && !id.includes('..') && !/[/\\]/.test(id)
}
const EnsureDirSchema = z.object({
  sessionId: z.string().min(1),
  firstMessage: z.string().optional(),
  // Project-bound session: an absolute folder the session is bound to. First
  // write wins in the store (a later call cannot re-bind or promote an entry).
  projectPath: z.string().min(1).max(1024).optional(),
  /** #249 — owner bot for a NEW row. Omitted = derive from the id / default. */
  botId: z.string().min(1).max(64).optional(),
})

const SessionIdSchema = z.object({
  sessionId: z.string().min(1),
})

/** #249 — `session:listIndex` optional owner filter. `{}`/undefined = every bot. */
const ListIndexSchema = z.object({ botId: z.string().min(1).max(64).optional() })

/** Delete: optional relativeDir fallback so folder cleanup also works when the
 * index no longer holds the entry (legacy rows deleted before index-delete). */
const DeleteDirSchema = SessionIdSchema.extend({
  relativeDir: z.string().max(200).optional(),
})

const ReconcileSchema = z.object({
  sessionIds: z.array(z.string().min(1)).max(2000),
})

const UploadFilesSchema = z.object({
  sessionId: z.string().min(1),
  // Renderer UI locale, threaded through so the picker filter row renders in
  // the active language. Optional for backwards compat (old renderer omits
  // it → fall back to the OS locale the way tray.ts does).
  locale: z.string().min(1).max(16).optional(),
})

/** Deleting a chip drops its staged copy (main refuses once the session has a folder). */
const DropStagedSchema = z.object({
  sessionId: z.string().min(1).max(200),
  relPath: z.string().min(1).max(512),
  /** Preview artifact created by the upload — dropped with the chip it belonged to. */
  artifactId: z.string().min(1).max(200).optional(),
})

const PruneStagedSchema = z.object({
  sessionId: z.string().min(1).max(200),
  keep: z.array(z.string().min(1).max(512)).max(40),
})

/** Payload for project rename/remove operations. */
const RenameProjectSchema = z.object({
  projectPath: z.string().min(1).max(1024),
  name: z.string().min(1).max(200),
})

const RemoveProjectSchema = z.object({
  projectPath: z.string().min(1).max(1024),
})

const IngestFilesSchema = z.object({
  sessionId: z.string().min(1),
  files: z.array(z.object({ name: z.string().min(1), bytes: z.instanceof(Uint8Array) })),
})

// ── Shared result type ──
interface EnsureDirValue {
  sessionId: string
  relativeDir: string
  createdDate: string
  folderName: string
  absolutePath: string
  recreated: boolean
}

interface GetDirValue {
  sessionId: string
  relativeDir: string
  createdDate: string
  folderName: string
  absolutePath: string
}

let getMainWindowFn: (() => BrowserWindow | null) | null = null
const uploadedSources = new Map<string, Map<string, UploadValue>>()

/**
 * History-shaped fields a `session:changed` broadcast may carry (QA-1026 §1).
 * The DRAFT decision itself lives in `session/store.ts#historyExtraFor` (pure,
 * unit-tested in plain node); this is only the transport shape.
 */
export type SessionChangedExtra = import('./session/store').SessionChangedExtra

export function broadcastSessionChanged(
  sessionId: string,
  deleted = false,
  extra?: SessionChangedExtra,
): void {
  // A draft entry is "materialized for tooling", not user history (QA-1026 §1).
  // pluginRuntime's ensureSessionDir service broadcasts {relativeDir, title} so
  // pack runs are visible live — for a draft that is exactly the bug. Decide at
  // this single choke point so no caller can mint a `New chat` row from a folder
  // that a pack asked for on mount.
  const effective = extra && !deleted ? historyExtraFor(isDraftSession(sessionId), false, extra) : extra
  getMainWindowFn?.()?.webContents.send('session:changed', {
    sessionId,
    ...(deleted ? { deleted: true } : {}),
    ...(effective?.relativeDir ? { relativeDir: effective.relativeDir } : {}),
    ...(effective?.title ? { title: effective.title } : {}),
    ...(effective?.permissionMode ? { permissionMode: effective.permissionMode } : {}),
    ...(effective?.transcriptUpdated ? { transcriptUpdated: true } : {}),
  })
}

/**
 * Broadcast startup-reconcile ghost drops to the renderer: each dropped id is
 * sent once as `session:changed { sessionId, deleted: true }` so the renderer's
 * localStorage list stops showing deleted-then-reappeared sessions.
 * Idempotent on the renderer side (session/delete filters by id); the caller is
 * responsible for scheduling this after the window can receive (did-finish-load).
 */
export function broadcastReconciledDeletions(sessionIds: string[]): void {
  for (const id of sessionIds) broadcastSessionChanged(id, true)
}

export function registerSessionIpc(getMainWindow: () => BrowserWindow | null): void {
  setMainWindowGetter(getMainWindow)
  getMainWindowFn = getMainWindow
  ipcMain.handle('session:create', async (e, params: unknown): Promise<Result<EnsureDirValue>> => {
    try {
      if (!isTrustedSenderForEvent(e, getMainWindowFn)) return failure('Untrusted sender', 'E_UNTRUSTED_SENDER')
      const parsed = EnsureDirSchema.safeParse(params)
      if (!parsed.success) return failure(formatZodError(parsed.error))

      const { sessionId, firstMessage, projectPath, botId } = parsed.data
      const result = ensureSessionDir(sessionId, firstMessage, projectPath, botId)
      broadcastSessionChanged(result.sessionId)
      return success(result)
    } catch (err) {
      return failure(err instanceof Error ? err.message : String(err))
    }
  })

  ipcMain.handle('session:ensureDir', async (e, params: unknown): Promise<Result<EnsureDirValue>> => {
    try {
      if (!isTrustedSenderForEvent(e, getMainWindowFn)) return failure('Untrusted sender', 'E_UNTRUSTED_SENDER')
      const parsed = EnsureDirSchema.safeParse(params)
      if (!parsed.success) return failure(formatZodError(parsed.error))

      const { sessionId, firstMessage, projectPath, botId } = parsed.data
      const result = ensureSessionDir(sessionId, firstMessage, projectPath, botId)
      return success(result)
    } catch (err) {
      return failure(err instanceof Error ? err.message : String(err))
    }
  })

  ipcMain.handle('session:deleteDir', async (e, params: unknown): Promise<Result<{ removed: boolean; relativeDir?: string; artifactsRemoved: number }>> => {
    try {
      if (!isTrustedSenderForEvent(e, getMainWindowFn)) return failure('Untrusted sender', 'E_UNTRUSTED_SENDER')
      const parsed = DeleteDirSchema.safeParse(params)
      if (!parsed.success) return failure(formatZodError(parsed.error))

      const { sessionId, relativeDir } = parsed.data
      if (!getSessionEntry(sessionId) && relativeDir && isProtectedSessionRelativeDir(relativeDir)) {
        return failure('Invalid relativeDir', 'E_INVALID_RELATIVE_DIR')
      }
      // #249 — a bot's main chat is its permanent context, not a list row: the
      // normal delete path must never remove it (only the bot cascade does).
      if (isMainChatId(sessionId)) {
        return failure('主会话不可删除', 'E_SESSION_MAIN_CHAT_IMMUTABLE')
      }
      // 双挡：运行中或队列非空 → 拒绝删除（renderer 已挡，此处防竞态/绕过）
      if (runRegistry.isRunning(sessionId) || runRegistry.queueLength(sessionId) > 0) {
        return failure('会话仍在运行，请先停止后再删除', 'E_SESSION_RUNNING')
      }
      // Pack-owned per-session run state (subagents). Fail-soft by design:
      // packHooks resolves when no enabled pack provides the service.
      await clearPackSession(sessionId)
      runRegistry.abortRun(sessionId)          // no-op if not running
      endAskUserRunContext(sessionId)          // reject leftover prompts + contexts.delete
      endApprovalRunContext(sessionId)
      endVaultPromptRunContext(sessionId)
      try {
        await import('./agent/sandbox/workerHost').then((m) => m.dispose(sessionId))
      } catch {
        // pool miss / teardown error — never block session delete
      }
      // Re-check after the await: a run may have started during dispose (e.g. automation goal).
      if (runRegistry.isRunning(sessionId) || runRegistry.queueLength(sessionId) > 0) {
        return failure('会话仍在运行，请先停止后再删除', 'E_SESSION_RUNNING')
      }
      // Drop the resident pi session BEFORE removing the folder: on Windows an
      // open transcript handle makes the final rmdir fail and leaves an empty
      // session folder behind (user-visible bug). Dynamic import keeps the heavy
      // piSession graph out of the static selfcheck load graph.
      try {
        const { disposeResidentSession } = await import('./agent/residentSessions')
        disposeResidentSession(sessionId)
      } catch {
        // resident cache miss — nothing to release
      }
      try {
        const { disposeOAuthSession } = await import('./agent/oauth/index')
        await disposeOAuthSession(sessionId)
      } catch {
        // OAuth host absent / pool miss — nothing to release
      }
      // Folder first, then its artifact cards: dropping only the folder left ghost cards in
      // `artifact:list` (a card that can neither open nor be deleted — QA14 M23). The cards half runs
      // even when the rmdir was blocked (`dirLeftBehind`), which leaves the identical ghost state.
      const result = await deleteSessionAssets(sessionId, deleteSessionDir(sessionId, relativeDir))
      if (result.removed) {
        uploadedSources.delete(sessionId)
        try {
          removeSessionsFromIndex([sessionId])
        } catch {
          // best-effort: an unopened/broken search index must never fail the delete
        }
        broadcastSessionChanged(sessionId, true)
        if (result.dirLeftBehind) {
          console.warn('[session:deleteDir] folder survived remove (external handle?):', result.relativeDir)
          // Defender / Steam Cloud / a child still exiting holds it for a beat.
          if (result.relativeDir) scheduleSessionDirCleanup(sessionId, result.relativeDir)
        }
      }
      return success({
        removed: result.removed,
        ...(result.relativeDir ? { relativeDir: result.relativeDir } : {}),
        artifactsRemoved: result.artifactsRemoved,
      })
    } catch (err) {
      return failure(err instanceof Error ? err.message : String(err))
    }
  })

  ipcMain.handle('session:pickDirectory', async (e, params: unknown): Promise<Result<string | null>> => {
    try {
      if (!isTrustedSender(e.senderFrame ?? e.sender, getMainWindowFn?.()?.webContents)) {
        return failure('拒绝：IPC 发送方不是主窗口', 'E_UNTRUSTED_SENDER')
      }
      const parsed = z.undefined().safeParse(params)
      if (!parsed.success) return failure(formatZodError(parsed.error))
      const win = getMainWindowFn?.() ?? BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0]
      if (!win) return failure('主窗口不可用')
      const options = { properties: ['openDirectory' as const] }
      const result = await dialog.showOpenDialog(win, options)
      return success(result.canceled || !result.filePaths[0] ? null : result.filePaths[0])
    } catch (err) {
      return failure(err instanceof Error ? err.message : String(err))
    }
  })

  ipcMain.handle('session:getDir', async (e, params: unknown): Promise<Result<GetDirValue | null>> => {
    try {
      if (!isTrustedSenderForEvent(e, getMainWindowFn)) return failure('Untrusted sender', 'E_UNTRUSTED_SENDER')
      const parsed = SessionIdSchema.safeParse(params)
      if (!parsed.success) return failure(formatZodError(parsed.error))

      const { sessionId } = parsed.data
      const entry = getSessionEntry(sessionId)
      if (!entry) return success(null)

      const absolutePath = resolveSessionAbsolutePath(sessionId)
      if (!absolutePath) return success(null) // poisoned relativeDir
      return success({
        sessionId: entry.sessionId,
        relativeDir: entry.relativeDir,
        createdDate: entry.createdDate,
        folderName: entry.folderName,
        absolutePath,
      })
    } catch (err) {
      return failure(err instanceof Error ? err.message : String(err))
    }
  })

  // Mount-time pull reconcile: the renderer sends its localStorage session id
  // list, main answers with the ids that NO LONGER have a folder on disk
  // (deleted, tombstoned, or ghost). The renderer prunes those from its list.
  // This is the deterministic complement to the push broadcast: it does not
  // depend on webContents.send arriving after the renderer subscribed, so a
  // slow mount / lost broadcast cannot leave a ghost session stuck in the UI.
  // Read-only — never touches disk. Trusted-sender gated + zod validated.
  ipcMain.handle('session:reconcile', async (e, params: unknown): Promise<Result<{ missingIds: string[] }>> => {
    try {
      if (!isTrustedSender(e.senderFrame ?? e.sender, getMainWindowFn?.()?.webContents)) {
        return failure('拒绝：IPC 发送方不是主窗口', 'E_UNTRUSTED_SENDER')
      }
      const parsed = ReconcileSchema.safeParse(params)
      if (!parsed.success) return failure(formatZodError(parsed.error))

      const { sessionIds } = parsed.data
      const existing = listExistingSessionIds()
      const { missingIds } = computeSessionPrune(sessionIds, null, existing)
      return success({ missingIds })
    } catch (err) {
      return failure(err instanceof Error ? err.message : String(err))
    }
  })

  // Rename: write the index row. A renderer-side rename used to only dispatch
  // into memory and append a `k:'title'` ui-event, so `sessions/index.json`
  // kept the first-message title and the next boot's adopt overwrote the user's
  // name with it (QA15 mac A3-1). The ui-event alone is not persistence.
  ipcMain.handle('session:setTitle', async (e, params: unknown): Promise<Result<{ changed: boolean; title: string }>> => {
    try {
      if (!isTrustedSender(e.senderFrame ?? e.sender, getMainWindowFn?.()?.webContents)) {
        return failure('拒绝：IPC 发送方不是主窗口', 'E_UNTRUSTED_SENDER')
      }
      const parsed = z
        .object({ sessionId: z.string().min(1), title: z.string().min(1).max(200) })
        .safeParse(params)
      if (!parsed.success) return failure(formatZodError(parsed.error), 'E_INVALID_PARAMS')
      const res = setSessionTitle(parsed.data.sessionId, parsed.data.title)
      if (res.changed) {
        broadcastSessionChanged(parsed.data.sessionId)
      }
      return success({ changed: res.changed, title: res.title })
    } catch (err) {
      return failure(err instanceof Error ? err.message : String(err))
    }
  })

  // Per-session model override persistence: the composer writes here so
  // external channel runs (which have no renderer localStorage) see the same model.
  ipcMain.handle(
    'session:setModelOverride',
    async (e, params: unknown): Promise<Result<{ changed: boolean; modelOverride: { providerId: string; modelId: string } | null }>> => {
      try {
        if (!isTrustedSender(e.senderFrame ?? e.sender, getMainWindowFn?.()?.webContents)) {
          return failure('拒绝：IPC 发送方不是主窗口', 'E_UNTRUSTED_SENDER')
        }
        const parsed = z
          .object({
            sessionId: z.string().min(1),
            modelOverride: z
              .object({ providerId: z.string().min(1), modelId: z.string().min(1) })
              .nullable(),
          })
          .safeParse(params)
        if (!parsed.success) return failure(formatZodError(parsed.error), 'E_INVALID_PARAMS')
        const res = setSessionModelOverride(parsed.data.sessionId, parsed.data.modelOverride)
        return success(res)
      } catch (err) {
        return failure(err instanceof Error ? err.message : String(err))
      }
    },
  )

  // Adopt: index entries the renderer is missing. Read-only, never adopts orphans.
  // The steady-state draft sweep rides here (QA-1026 §1.3): this handler already
  // runs once per renderer mount (and the boot pull-reconcile), it is idempotent,
  // and it is the cheapest place that sees the index anyway — so tooling-only
  // draft entries converge (folder + entry + tombstone) DURING a long session,
  // instead of only at the next restart (pruneEmptySessions used to be boot-only,
  // so an all-day run accumulated one empty "New chat" row per `+` forever).
  // The 10-minute grace window inside pruneEmptySessions still protects a draft
  // that is being typed in right now.
  ipcMain.handle('session:listIndex', async (e, params: unknown): Promise<Result<{ entries: unknown[]; deleted: string[] }>> => {
    try {
      if (!isTrustedSender(e.senderFrame ?? e.sender, getMainWindowFn?.()?.webContents)) {
        return failure('拒绝：IPC 发送方不是主窗口', 'E_UNTRUSTED_SENDER')
      }
      // #249 — optional bot filter; omitted keeps "every bot" (old callers).
      const parsed = ListIndexSchema.safeParse(params ?? {})
      if (!parsed.success) return failure(formatZodError(parsed.error))
      try {
        const swept = sweepDraftSessions().pruned
        if (swept.length > 0) console.log(`[session:listIndex] swept ${swept.length} draft session(s): ${swept.join(', ')}`)
      } catch (err) {
        // Hygiene must never fail the list call.
        console.warn('[session:listIndex] draft sweep failed:', err)
      }
      return success({ entries: listIndexEntries(parsed.data.botId), deleted: [...listDeletedIds()] })
    } catch (err) {
      return failure(err instanceof Error ? err.message : String(err))
    }
  })

  ipcMain.handle('session:uploadFiles', async (e, params: unknown): Promise<Result<UploadValue[]>> => {
    if (!isTrustedSenderForEvent(e, getMainWindowFn)) return failure('Untrusted sender', 'E_UNTRUSTED_SENDER')
    // Assigned once the batch state exists; the outer catch needs it too.
    let rollbackUploads: () => void = () => {}
    try {
      const parsed = UploadFilesSchema.safeParse(params)
      if (!parsed.success) return failure(formatZodError(parsed.error))

      const { sessionId, locale } = parsed.data
      // Main has no locale plumbing; the renderer threads its UI locale through
      // the payload (preferred) and the OS locale is the fallback (tray.ts rule).
      const uiLocale = resolveUploadLocale(locale ?? null)
      // Attach before send: a session without an index entry has no folder yet,
      // so uploads stage in `sessions/.staging/<id>/uploads/`. The first send (or
      // the first attach of a draft, which materialises it) moves them into the
      // real folder — same relative layout, so uploads/<name> stays valid and no
      // empty session is created.
      //
      // The destination is resolved AFTER the picker returns, not here: the modal
      // can stay open for seconds, and by then this session may have been
      // materialised — which deletes `.staging/<id>` out from under the copy
      // (issue #21: two attach clicks in flight, second one died with ENOENT).

      // Pass the window (sheet mode): an app-modal panel with no parent can stay
      // invisible while it blocks the whole app — attach looked like a hang and
      // Escape was the only way out. Every other dialog here already passes one.
      const win =
        getMainWindowFn?.() ??
        BrowserWindow.getFocusedWindow() ??
        BrowserWindow.getAllWindows()[0] ??
        undefined
      const openOpts = {
        properties: ['openFile' as const, 'multiSelections' as const],
        filters: [uploadDialogFilter(uiLocale)],
      }
      const r = win
        ? await dialog.showOpenDialog(win, openOpts)
        : await dialog.showOpenDialog(openOpts)
      if (r.canceled || !r.filePaths.length) return success([])

      const { cwdForUploads, uploadsDir } = resolveUploadsTarget(sessionId)

      const out: UploadValue[] = []
      const warnings: UploadWarning[] = []
      let skipped = 0
      const sourceMap = uploadedSources.get(sessionId) ?? new Map<string, UploadValue>()
      uploadedSources.set(sessionId, sourceMap)
      // Atomic batch (matches session/ingest.ts): a refusal on file N must not
      // leave files 1..N-1 on disk or their chips resolvable. Record every copy
      // and every sourceMap mutation we make so a rollback can undo exactly ours.
      const copiedFiles: string[] = []
      const sourceMapBefore = new Map<string, UploadValue | undefined>()
      rollbackUploads = (): void => {
        for (const file of copiedFiles) {
          try {
            rmSync(file, { force: true })
          } catch {
            // best-effort: the refusal is the error worth reporting
          }
        }
        for (const [key, prev] of sourceMapBefore) {
          if (prev === undefined) sourceMap.delete(key)
          else sourceMap.set(key, prev)
        }
      }
      for (const p of r.filePaths) {
        let sourcePath: string
        try { sourcePath = realpathSync(p) } catch { sourcePath = p }
        const sourceSize = statSync(p).size
        const sourceKey = `${basename(p)}\u0000${sourceSize}\u0000${sourcePath}`
        const existingSource = sourceMap.get(sourceKey)
        if (existingSource && existsSync(join(cwdForUploads, existingSource.relPath))) {
          warnings.push(duplicateFileWarning(basename(p)))
          continue
        }
        // #161: the SAME name gate the drag-drop path uses (session/ingest.ts) —
        // Windows-illegal chars, trailing dot/space, reserved names, path budget.
        // One shared function, two call sites: hardcoded rules here drifted before.
        const verdict = resolveUploadName(basename(p))
        if (verdict.kind === 'skip') {
          skipped++
          continue
        }
        if (verdict.kind === 'refuse') {
          rollbackUploads()
          const env = verdict.envelope
          return failure(env.message, env.fatiaoCode, env.vars as Record<string, string>)
        }
        const name = verdict.name
        if (verdict.renamed) warnings.push(renamedNameWarning(basename(p), name))

        const dot = name.lastIndexOf('.')
        const stem = dot > 0 ? name.slice(0, dot) : name
        const size = statSync(p).size
        if (size === 0) warnings.push(emptyFileWarning(name))
        if (size > MAX_UPLOAD_BYTES) {
          rollbackUploads()
          const env = uploadFailure(UPLOAD_ERR_OVERSIZE, { name, limit: formatUploadLimit(MAX_UPLOAD_BYTES) })
          return failure(env.message, env.fatiaoCode, env.vars as Record<string, string>)
        }
        const ext = dot > 0 ? name.slice(dot) : ''
        let finalName = name
        let n = 1
        while (existsSync(join(uploadsDir, finalName))) {
          finalName = `${stem}_${n}${ext}`
          n++
        }

        const dest = join(uploadsDir, finalName)
        try {
          copyFileSync(p, dest)
        } catch (err) {
          rollbackUploads()
          // #161: never let a raw errno (with the absolute data-root path in it) reach
          // the user. A name/path problem is the name's fault → rename + retry.
          const nameProblem = isUploadPathError(err)
          const env = uploadFailure(
            nameProblem ? UPLOAD_ERR_NAME_UNUSABLE : UPLOAD_ERR_FAILED,
            nameProblem
              ? { name: clipUploadName(finalName), reason: UPLOAD_NAME_REASON_WRITE_FAILED }
              : { reason: pathFreeUploadReason(err) },
          )
          return failure(env.message, env.fatiaoCode, env.vars as Record<string, string>)
        }
        copiedFiles.push(dest)
        // Selection phase: stage bytes ONLY, NO artifact import. Artifact import happens at send-time.
        const uploaded = {
          name: finalName,
          relPath: `uploads/${finalName}`,
          size,
        }
        sourceMapBefore.set(sourceKey, sourceMap.get(sourceKey))
        sourceMap.set(sourceKey, uploaded)
        out.push(uploaded)
      }
      if (skipped > 0) warnings.push(skippedNamesWarning(skipped))
      return success(out, warnings)
    } catch (err) {
      // #161: same rule as the per-file catch above — a path-shaped errno maps to the
      // name-unusable code, anything else keeps the generic code with a path-free reason.
      // The batch is all-or-nothing: an unexpected throw rolls back this loop's copies.
      try {
        rollbackUploads()
      } catch {
        // rollbackUploads already swallows per-entry failures
      }
      if (isUploadPathError(err)) {
        const env = uploadFailure(UPLOAD_ERR_NAME_UNUSABLE, { name: '', reason: UPLOAD_NAME_REASON_WRITE_FAILED })
        return failure(env.message, env.fatiaoCode, env.vars as Record<string, string>)
      }
      const env = uploadFailure(UPLOAD_ERR_FAILED, { reason: pathFreeUploadReason(err) })
      return failure(env.message, env.fatiaoCode, env.vars as Record<string, string>)
    }
  })

  // A chip removed from the composer must drop its staged copy too: the picker
  // already wrote it into `.staging/<id>/uploads/`, so re-attaching the same name
  // silently became `name_1.ext`. Refused once the session has a folder — files
  // that were already sent are never touched.
  ipcMain.handle('session:dropStagedUpload', async (e, params: unknown): Promise<Result<{ removed: boolean }>> => {
    try {
      if (!isTrustedSender(e.senderFrame ?? e.sender, getMainWindowFn?.()?.webContents)) {
        return failure('拒绝：IPC 发送方不是主窗口', 'E_UNTRUSTED_SENDER')
      }
      const parsed = DropStagedSchema.safeParse(params)
      if (!parsed.success) return failure(formatZodError(parsed.error))
      const r = dropStagedUpload(parsed.data.sessionId, parsed.data.relPath)
      if (r.removed) {
        const map = uploadedSources.get(parsed.data.sessionId)
        if (map) {
          for (const [k, v] of [...map.entries()]) if (v.relPath === parsed.data.relPath) map.delete(k)
        }
      }
      // Selection-only path: no preview artifact created at selection time. Artifact import happens at send-time only.
      console.log(
        `[session] dropStagedUpload ${parsed.data.relPath} -> ${r.removed ? 'removed' : 'no-op'}` +
          `${r.reason ? ' (' + r.reason + ')' : ''}`,
      )
      return success({ removed: r.removed })
    } catch (err) {
      return failure(err instanceof Error ? err.message : String(err))
    }
  })

  // Sweep draft-only staged copies right before the picker opens (see
  // pruneStagedUploads): the picker renames on collision, so a stale copy makes
  // the same file attach as name / name_1 forever.
  ipcMain.handle('session:pruneStagedUploads', async (e, params: unknown): Promise<Result<{ removed: string[] }>> => {
    try {
      if (!isTrustedSender(e.senderFrame ?? e.sender, getMainWindowFn?.()?.webContents)) {
        return failure('拒绝：IPC 发送方不是主窗口', 'E_UNTRUSTED_SENDER')
      }
      const parsed = PruneStagedSchema.safeParse(params)
      if (!parsed.success) return failure(formatZodError(parsed.error))
      const r = pruneStagedUploads(parsed.data.sessionId, parsed.data.keep)
      if (r.removed.length > 0) console.log(`[session] pruneStagedUploads ${r.removed.join(', ')}`)
      return success(r)
    } catch (err) {
      return failure(err instanceof Error ? err.message : String(err))
    }
  })

  ipcMain.handle('session:ingestFiles', async (e, params: unknown): Promise<Result<unknown[]>> => {
    try {
      if (!isTrustedSenderForEvent(e, getMainWindowFn)) return failure('Untrusted sender', 'E_UNTRUSTED_SENDER')
      const parsed = IngestFilesSchema.safeParse(params)
      if (!parsed.success) return failure(formatZodError(parsed.error))

      const { sessionId, files } = parsed.data
      const result = await ingestSessionFiles(sessionId, files)
      if (!result.ok) {
        // UploadErrVars is a closed interface (no index signature); widen at the
        // boundary so the renderer can interpolate vars generically.
        return failure(result.message, result.fatiaoCode, result.vars as Record<string, string | number> | undefined)
      }
      return success(result.value, result.warnings)
    } catch (err) {
      return failure(err instanceof Error ? err.message : String(err))
    }
  })

  // Contract C pagination
  const TranscriptPaginationSchema = z.object({
    limit: z.number().int().min(1).max(500).optional(),
    beforeOffset: z.number().int().min(0).optional(),
  }).passthrough()
  // Accept both legacy {sessionId} bare object and new {sessionId, limit, beforeOffset}
  const LoadTranscriptSchema = SessionIdSchema.merge(TranscriptPaginationSchema)
  function paginate<T>(all: T[], limit: number, beforeOffset?: number): { messages: T[]; hasMore: boolean; nextBeforeOffset: number | null } {
    const total = all.length
    if (total === 0) return { messages: [], hasMore: false, nextBeforeOffset: null }
    const lim = Math.min(Math.max(1, limit), 500)
    if (beforeOffset === undefined || beforeOffset === null) {
      if (total <= lim) return { messages: all.slice(), hasMore: false, nextBeforeOffset: null }
      const start = total - lim
      return { messages: all.slice(start), hasMore: true, nextBeforeOffset: start }
    }
    const upto = Math.min(Math.max(0, beforeOffset), total)
    if (upto <= 0) return { messages: [], hasMore: false, nextBeforeOffset: null }
    if (upto <= lim) return { messages: all.slice(0, upto), hasMore: false, nextBeforeOffset: null }
    const start = upto - lim
    return { messages: all.slice(start, upto), hasMore: true, nextBeforeOffset: start }
  }
  ipcMain.handle('session:loadTranscript', async (e, params: unknown): Promise<Result<{ messages: TranscriptMessage[]; hasMore: boolean; nextBeforeOffset: number | null }>> => {
    try {
      if (!isTrustedSenderForEvent(e, getMainWindowFn)) return failure('Untrusted sender', 'E_UNTRUSTED_SENDER')
      // Legacy callers send {sessionId}; new callers send {sessionId, limit, beforeOffset}. Single schema covers both.
      const parsed = LoadTranscriptSchema.safeParse(params)
      if (!parsed.success) return failure(formatZodError(parsed.error))
      const { sessionId, limit: reqLimit, beforeOffset } = parsed.data
      if (!isSafeSessionId(sessionId)) return failure('Invalid session id')
      const limit = reqLimit ?? 50
      const abs = resolveSessionAbsolutePath(sessionId)
      if (!abs) return success({ messages: [], hasMore: false, nextBeforeOffset: null })
      const transcriptDir = resolveTranscriptDir(abs)
      const { SessionManager, buildContextEntries, sessionEntryToContextMessages } =
        await loadPiSessionManager()
      let infos = await SessionManager.list(abs, transcriptDir)
      // Moved/copied data root (or macOS /tmp vs /private/tmp): `list` filters the
      // jsonl headers by `header.cwd === abs`, so a transcript that still records
      // its ORIGINAL cwd never matches and the session silently looks empty.
      // `transcriptDir` belongs to exactly one session, so its contents are ours
      // regardless of the cwd recorded inside them — fall back to it.
      if (infos.length === 0 && typeof SessionManager.listAll === 'function') {
        infos = await SessionManager.listAll(transcriptDir)
      }
      if (!infos.length) return success({ messages: [], hasMore: false, nextBeforeOffset: null })
      infos.sort((a, b) => b.modified.getTime() - a.modified.getTime())
      const sm = SessionManager.open(infos[0].path, transcriptDir, abs)
      // Leaf-path context: the instance method follows the current leaf pointer, so
      // the live branch is the single source of truth here (same rule as
      // piSessionStore.rederiveAgentContext on the live path).
      const ctx = sm.buildSessionContext()
      // #183 — each row carries the pi session ENTRY id it came from, the anchor
      // the durable hidden-turn ui-event is keyed by. `ctx.messages` stays the
      // content source of truth (pagination / superseded / contextUsage keep
      // reading it); the entry expansion only supplies the ids, and ONLY when it
      // lines up 1:1 — otherwise the whole batch goes without ids (fail-soft:
      // better a visible bubble than a wrongly hidden row).
      let entryIds: string[] | undefined
      try {
        const entries = sm.getEntries()
        const byId = new Map(entries.map((e) => [e.id, e]))
        const ids: string[] = []
        for (const entry of buildContextEntries(entries, sm.getLeafId(), byId)) {
          const n = sessionEntryToContextMessages(entry).length
          for (let i = 0; i < n; i++) ids.push(entry.id)
        }
        if (ids.length === ctx.messages.length) entryIds = ids
      } catch {
        entryIds = undefined
      }
      const all = mapAgentMessages(ctx.messages, entryIds)
      const { messages, hasMore, nextBeforeOffset } = paginate(all, limit, beforeOffset)
      // Abandoned-branch texts (#88): the projection needs these to tell a
      // synthesis-worthy send (pi never logged it) from an edited-away turn that
      // pi did log on a branch the leaf moved past. See collectSupersededTexts.
      const superseded = collectSupersededTexts(
        sm as unknown as { getEntries: () => unknown[]; getLeafId: () => string | null },
      )
      // Context gauge backfill: the tail page also carries how much context window
      // the session had consumed. `ctx.messages` is the post-compaction context,
      // so the same chars/4 estimator pi uses reproduces pi's number when the last
      // assistant carries usage (and an approximation when it does not).
      // Window is left to the renderer: it owns the currently selected model.
      const contextUsage =
        beforeOffset === undefined || beforeOffset === null
          ? (() => {
              const est = estimateContextTokens(ctx.messages as unknown[])
              return {
                tokens: est.tokens,
                contextWindow: 0,
                percent: null,
                ...(est.estimated ? { estimated: true } : {}),
              }
            })()
          : undefined
      return success({
        messages,
        hasMore,
        nextBeforeOffset,
        ...(contextUsage ? { contextUsage } : {}),
        ...(superseded.length ? { superseded } : {}),
      })
    } catch (err) {
      console.warn('[session:loadTranscript] failed:', err)
      return success({ messages: [], hasMore: false, nextBeforeOffset: null })
    }
  })

  // ── ui-events (F1) ──
  const UI_EVENT_KINDS = ['msg', 'ask', 'title', 'meta'] as const
  // Small, strict patch schema — each field optional; whole patch capped 64KB json.
  // msg: attachments/artifactIds/thinkingCollapsed/reactions; ask: question/answer;
  // title/meta: generic.
  const ReactionEntrySchema = z.object({
    actor: z.enum(['user', 'agent']).optional(),
    emoji: z.string().max(32),
    ts: z.number().finite().min(0).optional(),
  })
  const UiEventPatchSchema = z
    .object({
      reactions: z
        .union([
          z.null(),
          z.object({
            user: z.union([ReactionEntrySchema, z.null()]).optional(),
            agent: z.union([ReactionEntrySchema, z.null()]).optional(),
          }),
        ])
        .optional(),
      attachments: z
        .array(
          z.object({
            id: z.string().min(1).max(256),
            name: z.string().min(1).max(512),
            relPath: z.string().min(1).max(1024),
            size: z.number().min(0).max(1024 * 1024 * 1024),
            artifactId: z.string().min(1).max(256).optional(),
          }),
        )
        .max(20)
        .optional(),
      artifactIds: z.array(z.string().min(1).max(256)).max(100).optional(),
      thinkingCollapsed: z.boolean().optional(),
      question: z.string().max(4096).optional(),
      answer: z.union([z.string().max(4096), z.boolean(), z.null()]).optional(),
      title: z.string().min(1).max(500).optional(),
      meta: z.record(z.string().max(128), z.unknown()).optional(),
    })
    .passthrough()
  const AppendUiEventSchema = z.object({
    sessionId: z.string().min(1).max(128),
    kind: z.enum(UI_EVENT_KINDS),
    id: z.string().min(1).max(256),
    patch: UiEventPatchSchema,
  })
  ipcMain.handle('session:appendUiEvent', async (e, params: unknown) => {
    try {
      if (!isTrustedSender(e.senderFrame ?? e.sender, getMainWindowFn?.()?.webContents)) {
        return failure('拒绝：IPC 发送方不是主窗口', 'E_UNTRUSTED_SENDER')
      }
      const parsed = AppendUiEventSchema.safeParse(params)
      if (!parsed.success) return failure(formatZodError(parsed.error))
      const { sessionId, kind, id, patch } = parsed.data
      // 64KB gate (mirror uiEvents.ts limit) — cheap pre-check before disk.
      const patchJson = JSON.stringify(patch ?? {})
      if (Buffer.byteLength(patchJson, 'utf8') > 64 * 1024) {
        return failure('patch too large (64KB limit)')
      }
      const { appendUiEvent } = await import('./session/uiEvents')
      const res = appendUiEvent(sessionId, kind, id, patch as Record<string, unknown>)
      if (!res.ok) return failure(res.message ?? 'append failed')
      return success({ seq: res.seq })
    } catch (err) {
      console.warn('[session:appendUiEvent] failed:', err)
      return failure(err instanceof Error ? err.message : String(err))
    }
  })
  ipcMain.handle('session:readUiEvents', async (e, params: unknown) => {
    try {
      if (!isTrustedSender(e.senderFrame ?? e.sender, getMainWindowFn?.()?.webContents)) {
        return failure('拒绝：IPC 发送方不是主窗口', 'E_UNTRUSTED_SENDER')
      }
      const parsed = SessionIdSchema.safeParse(params)
      if (!parsed.success) return failure(formatZodError(parsed.error))
      const { sessionId } = parsed.data
      const { readUiEvents } = await import('./session/uiEvents')
      const { events, diagnostics } = readUiEvents(sessionId)
      return success({ events, diagnostics })
    } catch (err) {
      console.warn('[session:readUiEvents] failed:', err)
      return failure(err instanceof Error ? err.message : String(err))
    }
  })

  // Project rename/remove operations
  ipcMain.handle('session:renameProject', async (e, params: unknown): Promise<Result<{ path: string; sessionIds: string[] }>> => {
    try {
      if (!isTrustedSender(e.senderFrame ?? e.sender, getMainWindowFn?.()?.webContents)) {
        return failure('拒绝：IPC 发送方不是主窗口', 'E_UNTRUSTED_SENDER')
      }
      const parsed = RenameProjectSchema.safeParse(params)
      if (!parsed.success) return failure(formatZodError(parsed.error), 'E_INVALID_PARAMS')
      const normalizedPath = resolve(parsed.data.projectPath)
      for (const entry of listIndexEntries()) {
        if (entry.projectPath && projectPathKey(entry.projectPath) === projectPathKey(normalizedPath)) {
          if (runRegistry.isRunning(entry.sessionId) || runRegistry.queueLength(entry.sessionId) > 0) {
            return failure('项目操作失败', 'E_PROJECT_RUNNING')
          }
        }
      }
      const result = renameProject(parsed.data.projectPath, parsed.data.name)
      // Broadcast project change to all affected sessions
      for (const sid of result.sessionIds) {
        broadcastSessionChanged(sid)
      }
      return success(result)
    } catch (err) {
      const code = err instanceof Error ? err.message : undefined
      // Map all known E_PROJECT_* codes to path-free failure
      if (code === 'E_PROJECT_INVALID_NAME' || code === 'E_PROJECT_MISSING' || code === 'E_PROJECT_CONFLICT' || code === 'E_PROJECT_RUNNING' || code === 'E_PROJECT_RENAME_FAILED' || code === 'E_PROJECT_NOT_FOUND') {
        return failure('项目操作失败', code)
      }
      return failure('项目操作失败', 'E_PROJECT_RENAME_FAILED')
    }
  })

  ipcMain.handle('session:removeProject', async (e, params: unknown): Promise<Result<{ removed: true; sessionIds: string[] }>> => {
    try {
      if (!isTrustedSender(e.senderFrame ?? e.sender, getMainWindowFn?.()?.webContents)) {
        return failure('拒绝：IPC 发送方不是主窗口', 'E_UNTRUSTED_SENDER')
      }
      const parsed = RemoveProjectSchema.safeParse(params)
      if (!parsed.success) return failure(formatZodError(parsed.error), 'E_INVALID_PARAMS')
      const normalizedPath = resolve(parsed.data.projectPath)
      for (const entry of listIndexEntries()) {
        if (entry.projectPath && projectPathKey(entry.projectPath) === projectPathKey(normalizedPath)) {
          if (runRegistry.isRunning(entry.sessionId) || runRegistry.queueLength(entry.sessionId) > 0) {
            return failure('项目操作失败', 'E_PROJECT_RUNNING')
          }
        }
      }
      const result = removeProject(parsed.data.projectPath)
      // Removing a project only UNBINDS its sessions — they stay in the list.
      // Broadcasting `deleted=true` here made the renderer drop every one of them.
      for (const sid of result.sessionIds) {
        broadcastSessionChanged(sid)
      }
      return success(result)
    } catch (err) {
      const code = err instanceof Error ? err.message : undefined
      // Map all known E_PROJECT_* codes to path-free failure
      if (code === 'E_PROJECT_INVALID_NAME' || code === 'E_PROJECT_MISSING' || code === 'E_PROJECT_CONFLICT' || code === 'E_PROJECT_RUNNING' || code === 'E_PROJECT_RENAME_FAILED' || code === 'E_PROJECT_NOT_FOUND') {
        return failure('项目操作失败', code)
      }
      return failure('项目操作失败', 'E_PROJECT_RENAME_FAILED')
    }
  })
}
