import { ipcMain, dialog, type BrowserWindow } from 'electron'
import { z } from 'zod'
import { basename, join } from 'node:path'
import { existsSync, statSync, copyFileSync, mkdirSync } from 'node:fs'
import { computeSessionPrune } from '@fatiao/shared'
import { isTrustedSender } from './ipcSender'
import { importSessionCwdFile } from './artifact/tools'
import {
  ensureSessionDir,
  deleteSessionDir,
  getSessionEntry,
  resolveSessionAbsolutePath,
  listExistingSessionIds,
  listIndexEntries,
  listDeletedIds,
} from './session/store'
import { clearTodoSession } from './agent/todo/todoStore'
import { clearSubagentSession } from './agent/subagent/subagentStore'
import { runRegistry } from './agent/runRegistry'
import { endAskUserRunContext } from './agent/askUserUi'
import { resolvePiSessionDir } from './agent/piSessionStore'
import {
  ingestSessionFiles,
  WINDOWS_RESERVED_NAME,
  MAX_UPLOAD_BYTES,
  type UploadValue,
} from './session/ingest'
import { stripDisplayAttachmentSuffix } from './agent/attachmentContext'

// ── Result types ──
type Ok<T> = { ok: true; value: T }
type Err = { ok: false; message: string; fatiaoCode?: string }
type Result<T> = Ok<T> | Err

function success<T>(value: T): Ok<T> {
  return { ok: true, value }
}
function failure(message: string, fatiaoCode?: string): Err {
  return { ok: false, message, ...(fatiaoCode ? { fatiaoCode } : {}) }
}

// ── Transcript message shape (main-side, never imports renderer types) ──
interface TranscriptMessage {
  id: string
  role: 'user' | 'assistant'
  content: string
  createdAt: number
  thinking?: string
  thinkingCollapsed?: boolean
}

function mapAgentMessages(messages: unknown[]): TranscriptMessage[] {
  const out: TranscriptMessage[] = []
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i] as Record<string, unknown>
    const role = m.role as string | undefined
    if (role !== 'user' && role !== 'assistant') continue

    const ts = typeof m.timestamp === 'number' ? m.timestamp : Date.now()
    const id =
      typeof m.id === 'string'
        ? m.id
        : `hist-${i}-${ts}`

    // Flatten content: if string use it; if array join text blocks.
    // Strip trailing attachment suffix — transcript shows typed text only.
    let content = ''
    if (typeof m.content === 'string') {
      content = m.content
    } else if (Array.isArray(m.content)) {
      content = m.content
        .filter((b: Record<string, unknown>) => b.type === 'text')
        .map((b: Record<string, unknown>) => (typeof b.text === 'string' ? b.text : ''))
        .join('')
    }
    if (role === 'user') content = stripDisplayAttachmentSuffix(content)

    // Assistant thinking — join thinking blocks
    let thinking: string | undefined
    if (role === 'assistant' && Array.isArray(m.content)) {
      const parts = m.content
        .filter((b: Record<string, unknown>) => b.type === 'thinking')
        .map((b: Record<string, unknown>) => (typeof b.thinking === 'string' ? b.thinking : ''))
      if (parts.length > 0) thinking = parts.join('')
    }

    out.push({
      id,
      role: role as 'user' | 'assistant',
      content,
      createdAt: ts,
      ...(thinking !== undefined ? { thinking } : {}),
      thinkingCollapsed: thinking !== undefined ? true : undefined,
    })
  }
  return out
}

function formatZodError(err: z.ZodError): string {
  return err.issues.map((i) => i.message).join('; ')
}

// ── Schemas ──
const EnsureDirSchema = z.object({
  sessionId: z.string().min(1),
  firstMessage: z.string().optional(),
})

const SessionIdSchema = z.object({
  sessionId: z.string().min(1),
})

const ReconcileSchema = z.object({
  sessionIds: z.array(z.string().min(1)).max(2000),
})

const UploadFilesSchema = z.object({
  sessionId: z.string().min(1),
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

export function broadcastSessionChanged(sessionId: string, deleted = false): void {
  getMainWindowFn?.()?.webContents.send('session:changed', { sessionId, ...(deleted ? { deleted: true } : {}) })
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
  getMainWindowFn = getMainWindow
  ipcMain.handle('session:create', async (_e, params: unknown): Promise<Result<EnsureDirValue>> => {
    try {
      const parsed = EnsureDirSchema.safeParse(params)
      if (!parsed.success) return failure(formatZodError(parsed.error))

      const { sessionId, firstMessage } = parsed.data
      const result = ensureSessionDir(sessionId, firstMessage)
      broadcastSessionChanged(result.sessionId)
      return success(result)
    } catch (err) {
      return failure(err instanceof Error ? err.message : String(err))
    }
  })

  ipcMain.handle('session:ensureDir', async (_e, params: unknown): Promise<Result<EnsureDirValue>> => {
    try {
      const parsed = EnsureDirSchema.safeParse(params)
      if (!parsed.success) return failure(formatZodError(parsed.error))

      const { sessionId, firstMessage } = parsed.data
      const result = ensureSessionDir(sessionId, firstMessage)
      return success(result)
    } catch (err) {
      return failure(err instanceof Error ? err.message : String(err))
    }
  })

  ipcMain.handle('session:deleteDir', async (_e, params: unknown): Promise<Result<{ removed: boolean; relativeDir?: string }>> => {
    try {
      const parsed = SessionIdSchema.safeParse(params)
      if (!parsed.success) return failure(formatZodError(parsed.error))

      const { sessionId } = parsed.data
      // 双挡：运行中或队列非空 → 拒绝删除（renderer 已挡，此处防竞态/绕过）
      if (runRegistry.isRunning(sessionId) || runRegistry.queueLength(sessionId) > 0) {
        return failure('会话仍在运行，请先停止后再删除', 'E_SESSION_RUNNING')
      }
      clearTodoSession(sessionId)
      clearSubagentSession(sessionId)
      runRegistry.abortRun(sessionId)          // no-op if not running
      endAskUserRunContext(sessionId)          // reject leftover prompts + contexts.delete
      try {
        await import('./agent/sandbox/workerHost').then((m) => m.dispose(sessionId))
      } catch {
        // pool miss / teardown error — never block session delete
      }
      // Re-check after the await: a run may have started during dispose (e.g. automation goal).
      if (runRegistry.isRunning(sessionId) || runRegistry.queueLength(sessionId) > 0) {
        return failure('会话仍在运行，请先停止后再删除', 'E_SESSION_RUNNING')
      }
      const result = deleteSessionDir(sessionId)
      if (result.removed) {
        broadcastSessionChanged(sessionId, true)
        // Drop the resident pi session (if any) so a same-id orphan can't respawn
        // on the deleted directory. Safe no-op when no resident session exists.
        // Dynamic import: keeps the heavy piSession graph (llmConfig → pluginsStore →
        // pluginsIpc) out of the static selfcheck load graph.
        const { disposeResidentSession } = await import('./agent/residentSessions')
        disposeResidentSession(sessionId)
      }
      return success(result)
    } catch (err) {
      return failure(err instanceof Error ? err.message : String(err))
    }
  })

  ipcMain.handle('session:getDir', async (_e, params: unknown): Promise<Result<GetDirValue | null>> => {
    try {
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

  // Adopt: index entries the renderer is missing. Read-only, never adopts orphans.
  ipcMain.handle('session:listIndex', async (e): Promise<Result<{ entries: unknown[]; deleted: string[] }>> => {
    try {
      if (!isTrustedSender(e.senderFrame ?? e.sender, getMainWindowFn?.()?.webContents)) {
        return failure('拒绝：IPC 发送方不是主窗口', 'E_UNTRUSTED_SENDER')
      }
      return success({ entries: listIndexEntries(), deleted: [...listDeletedIds()] })
    } catch (err) {
      return failure(err instanceof Error ? err.message : String(err))
    }
  })

  ipcMain.handle('session:uploadFiles', async (_e, params: unknown): Promise<Result<UploadValue[]>> => {
    try {
      const parsed = UploadFilesSchema.safeParse(params)
      if (!parsed.success) return failure(formatZodError(parsed.error))

      const { sessionId } = parsed.data
      const { absolutePath: abs } = ensureSessionDir(sessionId)
      const uploadsDir = join(abs, 'uploads')
      mkdirSync(uploadsDir, { recursive: true })

      const r = await dialog.showOpenDialog({
        properties: ['openFile', 'multiSelections'],
        filters: [{ name: '所有文件', extensions: ['*'] }],
      })
      if (r.canceled || !r.filePaths.length) return success([])

      const out: UploadValue[] = []
      for (const p of r.filePaths) {
        const name = basename(p).replace(/[\u0000-\u001f\u007f]/g, '')
        if (!name || name === '.' || name === '..') continue

        const dot = name.lastIndexOf('.')
        const stem = dot > 0 ? name.slice(0, dot) : name
        if (process.platform === 'win32' && WINDOWS_RESERVED_NAME.test(stem)) {
          return failure(`文件上传失败：「${name}」是 Windows 保留名称`)
        }
        const size = statSync(p).size
        if (size > MAX_UPLOAD_BYTES) {
          return failure(`文件上传失败：「${name}」超过 50MB 大小限制`)
        }
        const ext = dot > 0 ? name.slice(dot) : ''
        let finalName = name
        let n = 1
        while (existsSync(join(uploadsDir, finalName))) {
          finalName = `${stem}_${n}${ext}`
          n++
        }

        const dest = join(uploadsDir, finalName)
        copyFileSync(p, dest)
        let artifactId: string | undefined
        try {
          const meta = await importSessionCwdFile({ absPath: dest, sessionCwd: abs, sessionId })
          if (meta?.id) artifactId = meta.id
        } catch {
          // preview artifact is best-effort; upload still succeeds
        }
        out.push({
          name: finalName,
          relPath: `uploads/${finalName}`,
          size,
          ...(artifactId ? { artifactId } : {}),
        })
      }
      return success(out)
    } catch (err) {
      return failure(`文件上传失败：${err instanceof Error ? err.message : String(err)}`)
    }
  })

  ipcMain.handle('session:ingestFiles', async (_e, params: unknown): Promise<Result<unknown[]>> => {
    try {
      const parsed = IngestFilesSchema.safeParse(params)
      if (!parsed.success) return failure(formatZodError(parsed.error))

      const { sessionId, files } = parsed.data
      const result = await ingestSessionFiles(sessionId, files)
      if (!result.ok) return failure(result.message)
      return success(result.value)
    } catch (err) {
      return failure(err instanceof Error ? err.message : String(err))
    }
  })

  ipcMain.handle('session:loadTranscript', async (_e, params: unknown): Promise<Result<{ messages: TranscriptMessage[] }>> => {
    try {
      const parsed = SessionIdSchema.safeParse(params)
      if (!parsed.success) return failure(formatZodError(parsed.error))

      const { sessionId } = parsed.data
      const abs = resolveSessionAbsolutePath(sessionId)
      if (!abs) return success({ messages: [] })

      const piDir = resolvePiSessionDir(abs)
      // Phase 1 peel: pi is ESM-only — dynamic import; require() would throw ERR_REQUIRE_ESM.
      const { SessionManager, buildSessionContext } = await import('@earendil-works/pi-coding-agent')
      const infos = await SessionManager.list(abs, piDir)
      if (!infos.length) return success({ messages: [] })

      infos.sort((a, b) => b.modified.getTime() - a.modified.getTime())
      const sm = SessionManager.open(infos[0].path, piDir, abs)
      const ctx = buildSessionContext(sm.getEntries())
      const messages = mapAgentMessages(ctx.messages)
      return success({ messages })
    } catch (err) {
      console.warn('[session:loadTranscript] failed:', err)
      return success({ messages: [] })
    }
  })
}
