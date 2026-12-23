import { randomUUID } from 'crypto'
import { z } from 'zod'
import { resolve, relative, isAbsolute } from 'path'
import { statSync } from 'fs'
import { FatiaoErrorCode } from '@fatiao/shared'
import type { Observation, ToolDef } from './types'
import { register } from './registry'
import { getCurrentAgentSessionId } from '../agent/runContext'
import { resolveSessionCwd } from '../session/store'
import { appendDiag } from '../agent/agentDiag'
// ponytail: lazy import ../artifact/tools to avoid pulling exceljs at module load; upgrade if selfcheck hook needs node_modules guard

/** B1 preheat: warm ../artifact/tools chunk off the hot path. Idempotent, never throws. */
let _preheatDone = false
let _preheatInFlight: Promise<void> | null = null
export function preheatArtifactTools(): Promise<void> {
  if (_preheatDone) return Promise.resolve()
  if (_preheatInFlight) return _preheatInFlight
  const t0 = performance.now()
  _preheatInFlight = import('../artifact/tools')
    .then(() => {
      _preheatDone = true
      const ms = Math.round(performance.now() - t0)
      try {
        const dr = process.env['FATIAO_DATA_ROOT'] ?? ''
        if (dr) appendDiag(dr, { phase: 'artifact.import', event: 'artifact_tools_preheat', ok: true, ms })
      } catch {}
    })
    .catch((e) => {
      const ms = Math.round(performance.now() - t0)
      try {
        const dr = process.env['FATIAO_DATA_ROOT'] ?? ''
        if (dr) appendDiag(dr, { phase: 'artifact.import', event: 'artifact_tools_preheat', ok: false, ms, error: e instanceof Error ? e.message.slice(0, 200) : String(e).slice(0, 200) })
      } catch {}
    })
    .finally(() => { _preheatInFlight = null })
  return _preheatInFlight
}

export function __resetPreheatForTest(): void { _preheatDone = false; _preheatInFlight = null }

export const IMPORT_ASYNC_AUTO_THRESHOLD = 10 * 1024 * 1024

export const ImportSchema = z.object({
  path: z.string().min(1).max(1024),
  preferFile: z.boolean().optional().describe('true when user explicitly asked to send file to chat (发文件给我/发送到聊天); agent sets this when intent is file delivery'),
  asyncMode: z.boolean().optional().describe('true to import in background: host returns {accepted:true,jobId} immediately and pushes card when done. Auto-enabled for files >10MB.'),
  // deprecated alias: keep for compat so old LLM prompts / cached toolCalls using `async` still parse
  async: z.boolean().optional().describe('deprecated alias for asyncMode; prefer asyncMode'),
})

const artifactImportTool: ToolDef = {
  name: 'artifact.import',
  timeoutMs: 300_000,
  description:
    '把会话目录里已有文件发卡 / Use when a file already exists in the session cwd and the user asked for that file in chat. A successful call immediately delivers the card into the chat UI; status:"draft" is the normal editable artifact state and requires no extra publish step or GUI/desktop workaround. When user explicitly asks to "send file to chat" / "发文件给我" / "发送到聊天", set preferFile:true so the card is a file card (with preview when possible) instead of an html preview card. Set asyncMode:true (alias async for compat) for large/slow files: host returns {accepted:true,jobId} immediately and the card appears later; files >10MB auto-use async when FATIAO_IMPORT_ASYNC!=0.',
  schema: ImportSchema,
  fn: async (args, ctx?: { signal?: AbortSignal }): Promise<Observation> => {
    const { path, preferFile, asyncMode, async: asyncLegacy } = args as z.infer<typeof ImportSchema>
    const asyncFlag = asyncMode ?? asyncLegacy ?? false
    const sid = getCurrentAgentSessionId()
    const dataRoot = process.env['FATIAO_DATA_ROOT'] ?? ''
    if (!sid || !dataRoot) {
      return { ok: false, message: '无法发卡：没有会话上下文（E_SESSION_CONTEXT）', fatiaoCode: FatiaoErrorCode.ARTIFACT_UNAVAILABLE }
    }
    let cwd: string
    try {
      cwd = resolveSessionCwd(sid, dataRoot)
    } catch {
      return { ok: false, message: '无法发卡：会话工作目录不可用', fatiaoCode: FatiaoErrorCode.ARTIFACT_UNAVAILABLE }
    }
    const absPath = resolve(cwd, path)
    const relPath = relative(cwd, absPath).replace(/\\/g, '/')
    // Specific reasons on purpose. The old one-line message ("越狱、不存在、空文件或跳过名") made the agent
    // guess which case it hit: measured, a deck wrote its three previews into the SKILL directory, so all
    // three imports were jail misses, the agent burned its three identical errors and the circuit breaker
    // then blocked the CORRECT path too - the deck never reached the chat. Naming the reason and the cwd
    // lets the first retry be the right one.
    if (!relPath || relPath.startsWith('..') || isAbsolute(relPath)) {
      return {
        ok: false,
        fatiaoCode: FatiaoErrorCode.ACCESS_DENIED,
        message:
          `无法发卡：路径不在会话工作目录内（只能 import cwd 里的文件；先把文件写/拷到 cwd 再 import）。` +
          `cwd=${cwd} path=${path}`,
      }
    }
    let importSize = 0
    try {
      importSize = statSync(absPath).size
    } catch {
      return { ok: false, message: `无法发卡：文件不存在：${relPath}（cwd=${cwd}）`, fatiaoCode: FatiaoErrorCode.ARTIFACT_NOT_FOUND }
    }
    if (importSize === 0) {
      return { ok: false, message: `无法发卡：文件是空的：${relPath}`, fatiaoCode: FatiaoErrorCode.ARTIFACT_INVALID_CONTENT }
    }
    const asyncEnabled = process.env['FATIAO_IMPORT_ASYNC'] !== '0'
    let useAsync = asyncEnabled && !!asyncFlag
    if (asyncEnabled && !useAsync) {
      try {
        const { statSync } = await import('fs')
        const st = statSync(absPath)
        if (st.size > IMPORT_ASYNC_AUTO_THRESHOLD) useAsync = true
      } catch { /* file missing -> sync path will return skip */ }
    }
    if (useAsync) {
      // async-job: enqueue and return immediately; dedup via registry relPath
      const rawCallId = (ctx as { callId?: string; runId?: string } | undefined)?.callId
      const callIdForJob = (typeof rawCallId === 'string' && rawCallId.length > 0) ? rawCallId : randomUUID()
      const { createAndRunImportJob } = await import('../agent/sandbox/importJobRegistry')
      const jobId = createAndRunImportJob({ callId: callIdForJob, sessionId: sid, absPath, sessionCwd: cwd, preferFile: !!preferFile, dataRoot, relPath })
      return { ok: true, value: { accepted: true, jobId, message: '文件处理中，稍后出现在聊天区' } }
    }
    ctx?.signal?.throwIfAborted?.()
    const tChunk0 = performance.now()
    const { importSessionCwdFile } = await import('../artifact/tools')
    const chunkLoadMs = Math.round(performance.now() - tChunk0)
    // invoke context carries runId as AbortSignal dance; registry threads ctx.signal. Use it as callId-ish via runId if present.
    const callIdForDiag = (ctx as unknown as { runId?: string })?.runId ?? undefined
    // P0-B3: this path had NO deadline at all — a stalled parse/ingest hung the tool call with no
    // error, no card and no message. Same env switch as export (FATIAO_EXPORT_TIMEOUT_MS, default
    // 300s); there is no render queue on this path, so the bound measures the import work itself.
    // Non-cancellable, exactly like printToPDF: the parse may still finish after we stop waiting.
    const { withExportTimeout, resolveExportTimeoutMs, ExportTimeoutError } = await import('../artifact/export')
    let meta: Awaited<ReturnType<typeof importSessionCwdFile>> | null
    try {
      meta = await withExportTimeout(
        importSessionCwdFile({ absPath, sessionCwd: cwd, sessionId: sid, signal: ctx?.signal, chunkLoadMs, callId: callIdForDiag, preferFile: preferFile ?? false }),
        resolveExportTimeoutMs(),
      )
    } catch (err) {
      if (err instanceof ExportTimeoutError) {
        // Same code the export path uses for a deadline (E_ARTIFACT_TIMEOUT) — one timeout semantics.
        return { ok: false, message: `无法发卡：导入超时（${relPath}）。请重试。`, fatiaoCode: FatiaoErrorCode.ARTIFACT_TIMEOUT }
      }
      // Any other failure keeps the old behavior (the tool call surfaces it).
      throw err
    }
    if (!meta) {
      return {
        ok: false,
        message: `无法发卡：导入失败（格式无法识别/解析，或文件名被跳过）：${relPath}`,
        fatiaoCode: FatiaoErrorCode.ARTIFACT_UNSUPPORTED_FORMAT,
      }
    }
    // ArtifactMetaType carries no sourcePath; derive it the same way artifact/tools.ts
    // stores it on the document (relKey = relative(cwd, abs) with forward slashes).
    const sourcePath = relative(cwd, absPath).replace(/\\/g, '/')
    return {
      ok: true,
      value: {
        id: meta.id,
        format: meta.format,
        title: meta.title,
        status: meta.status,
        sourcePath,
        delivered: true,
      },
    }
  },
}

export const ARTIFACT_IMPORT_TOOLS: ToolDef[] = [artifactImportTool]

export const ARTIFACT_IMPORT_TOOL_NAMES = ARTIFACT_IMPORT_TOOLS.map((t) => t.name)

export function registerArtifactImportTools(): void {
  for (const def of ARTIFACT_IMPORT_TOOLS) register(def)
}
