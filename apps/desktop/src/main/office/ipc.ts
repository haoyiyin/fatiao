import { ipcMain, dialog, type BrowserWindow } from 'electron'
import { z } from 'zod'
import { FatiaoErrorCode } from '@fatiao/shared'
import { copyFileSync, existsSync, statSync } from 'fs'
import { basename, extname, join } from 'path'
import { assertSafeArtifactId, loadArtifact, tryUnlinkOfficeFiles } from '../artifact/store'
import { getArtifactChangeNotifier } from '../artifact/ipc'
import { importSessionCwdFile, FILE_IMPORT_MAX } from '../artifact/tools'
import type { ArtifactMetaType } from '../artifact/schema'
import { assertSafeSessionId } from '../session/paths'
import { resolveSessionCwd } from '../session/store'
import { OfficecliBinaryMissingError, runOfficecli, withFileLock } from './officecli'
import { ensureOfficeHtmlGenerated, officeSourceAbs, OfficePreviewError } from './preview'

const PROPS_TOTAL_MAX = 4096
const BATCH_MAX_COMMANDS = 200
const BATCH_JSON_MAX = 24_000

const PropsSchema = z
  .record(z.string(), z.string())
  .refine(
    (props) =>
      Object.entries(props).reduce((n, [k, v]) => n + k.length + v.length, 0) <= PROPS_TOTAL_MAX,
    { message: `props 总大小超过 ${PROPS_TOTAL_MAX} 字符` },
  )

type Ok<T> = { ok: true; value: T }
type Err = { ok: false; message: string; fatiaoCode?: string }
type Result<T> = Ok<T> | Err

function success<T>(value: T): Ok<T> {
  return { ok: true, value }
}
function failure(message: string, fatiaoCode?: string): Err {
  return fatiaoCode ? { ok: false, message, fatiaoCode } : { ok: false, message }
}

function formatZodError(err: z.ZodError): string {
  return (err.issues as { path: PropertyKey[]; message: string }[])
    .map((e) => `${e.path.join('.')}: ${e.message}`)
    .join('; ')
}

function stdoutExcerpt(out: string): string {
  const trimmed = out.trim()
  if (!trimmed) return '(无输出)'
  return trimmed.length > 500 ? `${trimmed.slice(0, 500)}...` : trimmed
}

export function registerOfficeIpc(getWin: () => BrowserWindow | null): void {
  const PreviewParams = z.object({
    id: z.string().min(1),
  })

  const OFFICE_IMPORT_EXTS = new Set(['.docx', '.xlsx', '.pptx'])

  function uniqueImportName(sessionCwd: string, name: string): string {
    const ext = extname(name)
    const stem = name.slice(0, name.length - ext.length)
    let candidate = name
    let n = 1
    while (existsSync(join(sessionCwd, candidate))) {
      candidate = `${stem} (${n})${ext}`
      n += 1
    }
    return candidate
  }

  const ImportParams = z.object({
    sessionId: z.string().min(1),
    absPath: z.string().optional(),
    fileName: z.string().optional(),
  })

  ipcMain.handle(
    'office:importFile',
    async (_e, params: unknown): Promise<Result<ArtifactMetaType | { canceled: true }>> => {
      try {
        const parsed = ImportParams.safeParse(params)
        if (!parsed.success) return failure(formatZodError(parsed.error))

        const sessionId = assertSafeSessionId(parsed.data.sessionId)

        let absPath = parsed.data.absPath?.trim()
        if (!absPath) {
          const win = getWin()
          const opts = {
            title: '导入 Office 文档',
            filters: [{ name: 'Office 文档', extensions: ['docx', 'xlsx', 'pptx'] }],
            properties: ['openFile' as const],
          }
          const result = win
            ? await dialog.showOpenDialog(win, opts)
            : await dialog.showOpenDialog(opts)
          if (result.canceled || result.filePaths.length === 0) {
            return success({ canceled: true })
          }
          absPath = result.filePaths[0]
        }

        const ext = extname(absPath).toLowerCase()
        if (!OFFICE_IMPORT_EXTS.has(ext)) {
          return failure('不支持的 Office 文件。', FatiaoErrorCode.OFFICE_UNSUPPORTED)
        }

        let st
        try {
          st = statSync(absPath)
        } catch {
          return failure('源文件不存在。')
        }
        if (!st.isFile()) return failure('源文件不是文件。')
        if (st.size === 0 || st.size > FILE_IMPORT_MAX) {
          return failure('Office 文件过大，无法导入。')
        }

        const dataRoot = process.env['FATIAO_DATA_ROOT']
        if (!dataRoot) return failure('data root not initialized', FatiaoErrorCode.OFFICE_ENGINE)
        const sessionCwd = resolveSessionCwd(sessionId, dataRoot)

        let fileName = (parsed.data.fileName?.trim() || basename(absPath))
        fileName = basename(fileName)
        if (!fileName || fileName.startsWith('.') || fileName.startsWith('~$')) {
          fileName = basename(absPath)
        }
        const stem = basename(fileName, extname(fileName))
        const target = uniqueImportName(sessionCwd, `${stem}${ext}`)
        const targetAbs = join(sessionCwd, target)
        copyFileSync(absPath, targetAbs)

        const meta = await importSessionCwdFile({
          absPath: targetAbs,
          sessionCwd,
          sessionId,
        })
        if (!meta) return failure('Office 文件导入失败。', FatiaoErrorCode.OFFICE_ENGINE)

        return success(meta)
      } catch (err) {
        return failure(err instanceof Error ? err.message : String(err))
      }
    },
  )

  const ReadParams = z.object({
    id: z.string().min(1),
    path: z.string().min(1),
    depth: z.number().int().min(0).max(20).optional(),
  })

  ipcMain.handle(
    'office:read',
    async (_e, params: unknown): Promise<Result<{ node: unknown }>> => {
      try {
        const parsed = ReadParams.safeParse(params)
        if (!parsed.success) return failure(formatZodError(parsed.error))

        const id = assertSafeArtifactId(parsed.data.id)
        const doc = await loadArtifact(id)
        if (!doc) {
          return failure('产物不存在或已被删除。', FatiaoErrorCode.ARTIFACT_NOT_FOUND)
        }
        if (doc.content.format !== 'office') {
          return failure('Not an office artifact', FatiaoErrorCode.ARTIFACT_NOT_FOUND)
        }

        const path = parsed.data.path.trim()
        if (!path.startsWith('/')) {
          return failure('无效的节点路径。', FatiaoErrorCode.OFFICE_ENGINE)
        }

        const dataRoot = process.env['FATIAO_DATA_ROOT']
        if (!dataRoot) return failure('data root not initialized', FatiaoErrorCode.OFFICE_ENGINE)
        const sessionCwd = resolveSessionCwd(doc.sessionId, dataRoot)
        const abs = officeSourceAbs(doc, sessionCwd)

        const node = await withFileLock(abs, async () => {
          const { stdout } = await runOfficecli(
            ['get', abs, path, '--depth', String(parsed.data.depth ?? 2), '--json'],
            { cwd: sessionCwd },
          )

          let json: unknown
          try {
            json = JSON.parse(stdout)
          } catch {
            throw new OfficePreviewError(
              `OfficeCLI 未返回有效 JSON。${stdoutExcerpt(stdout)}`,
            )
          }
          return (json as { data?: unknown }).data
        })

        return success({ node })
      } catch (err) {
        if (err instanceof OfficecliBinaryMissingError) {
          return failure(err.message, FatiaoErrorCode.OFFICE_BINARY_MISSING)
        }
        const code =
          err instanceof OfficePreviewError ? err.fatiaoCode : FatiaoErrorCode.OFFICE_ENGINE
        return failure(err instanceof Error ? err.message : String(err), code)
      }
    },
  )

  const OfficeCommandSchema = z.object({
    op: z.enum(['set', 'add', 'remove']),
    path: z.string().min(1).optional(),
    parent: z.string().min(1).optional(),
    type: z.string().min(1).optional(),
    props: PropsSchema.optional(),
  })

  const BatchParams = z.object({
    id: z.string().min(1),
    commands: z
      .array(OfficeCommandSchema)
      .min(1)
      .max(BATCH_MAX_COMMANDS)
      .refine((cmds) => JSON.stringify(cmds).length <= BATCH_JSON_MAX, {
        message: `batch 命令总大小超过 ${BATCH_JSON_MAX} 字符`,
      }),
  })

  ipcMain.handle(
    'office:batch',
    async (_e, params: unknown): Promise<Result<{ summary: unknown }>> => {
      try {
        const parsed = BatchParams.safeParse(params)
        if (!parsed.success) return failure(formatZodError(parsed.error))

        const id = assertSafeArtifactId(parsed.data.id)
        const doc = await loadArtifact(id)
        if (!doc) {
          return failure('产物不存在或已被删除。', FatiaoErrorCode.ARTIFACT_NOT_FOUND)
        }
        if (doc.content.format !== 'office') {
          return failure('Not an office artifact', FatiaoErrorCode.ARTIFACT_NOT_FOUND)
        }

        for (const cmd of parsed.data.commands) {
          const target = cmd.path ?? cmd.parent
          if (!target || !target.startsWith('/')) {
            return failure('无效的节点路径。', FatiaoErrorCode.OFFICE_ENGINE)
          }
        }

        const dataRoot = process.env['FATIAO_DATA_ROOT']
        if (!dataRoot) return failure('data root not initialized', FatiaoErrorCode.OFFICE_ENGINE)
        const sessionCwd = resolveSessionCwd(doc.sessionId, dataRoot)
        const abs = officeSourceAbs(doc, sessionCwd)

        const commandsJson = JSON.stringify(
          parsed.data.commands.map((cmd) => ({
            command: cmd.op,
            path: cmd.path,
            parent: cmd.parent,
            type: cmd.type,
            ...(cmd.props ? { props: cmd.props } : {}),
          })),
        )

        const summary = await withFileLock(abs, async () => {
          const { stdout } = await runOfficecli(
            ['batch', abs, '--commands', commandsJson, '--json'],
            { cwd: sessionCwd },
          )
          let json: unknown
          try {
            json = JSON.parse(stdout)
          } catch {
            throw new OfficePreviewError(`OfficeCLI 未返回有效 JSON。${stdoutExcerpt(stdout)}`)
          }
          const env = json as { success?: boolean; data?: { summary?: unknown }; message?: string }
          if (!env.success) {
            throw new OfficePreviewError(env.message || 'OfficeCLI batch 执行失败。')
          }
          return env.data?.summary
        })

        // 写回源文件后失效预览缓存并广播，让其它视图（预览/列表）重新读取。
        tryUnlinkOfficeFiles(id)
        getArtifactChangeNotifier()?.({ artifactId: id, sessionId: doc.sessionId })

        return success({ summary })
      } catch (err) {
        if (err instanceof OfficecliBinaryMissingError) {
          return failure(err.message, FatiaoErrorCode.OFFICE_BINARY_MISSING)
        }
        const code =
          err instanceof OfficePreviewError ? err.fatiaoCode : FatiaoErrorCode.OFFICE_ENGINE
        return failure(err instanceof Error ? err.message : String(err), code)
      }
    },
  )

  const WriteParams = z.object({
    id: z.string().min(1),
    op: z.enum(['add', 'remove']),
    path: z.string().min(1),
    type: z.string().min(1).optional(),
    props: PropsSchema.optional(),
  })

  ipcMain.handle(
    'office:write',
    async (_e, params: unknown): Promise<Result<{ summary: unknown }>> => {
      try {
        const parsed = WriteParams.safeParse(params)
        if (!parsed.success) return failure(formatZodError(parsed.error))

        const id = assertSafeArtifactId(parsed.data.id)
        const doc = await loadArtifact(id)
        if (!doc) {
          return failure('产物不存在或已被删除。', FatiaoErrorCode.ARTIFACT_NOT_FOUND)
        }
        if (doc.content.format !== 'office') {
          return failure('Not an office artifact', FatiaoErrorCode.ARTIFACT_NOT_FOUND)
        }

        const { op, path } = parsed.data
        if (!path.startsWith('/')) {
          return failure('无效的节点路径。', FatiaoErrorCode.OFFICE_ENGINE)
        }

        const dataRoot = process.env['FATIAO_DATA_ROOT']
        if (!dataRoot) return failure('data root not initialized', FatiaoErrorCode.OFFICE_ENGINE)
        const sessionCwd = resolveSessionCwd(doc.sessionId, dataRoot)
        const abs = officeSourceAbs(doc, sessionCwd)

        const summary = await withFileLock(abs, async () => {
          const args: string[] = []
          if (op === 'add') {
            const type = parsed.data.type?.trim()
            if (!type) {
              throw new OfficePreviewError('add 需要 type 参数。')
            }
            // add <abs> <parent> --type <type> [--prop k=v ...] --json
            args.push('add', abs, path, '--type', type)
            for (const [k, v] of Object.entries(parsed.data.props ?? {})) {
              args.push('--prop', `${k}=${v}`)
            }
            args.push('--json')
          } else {
            // remove <abs> <path> --json
            args.push('remove', abs, path, '--json')
          }

          const { stdout } = await runOfficecli(args, { cwd: sessionCwd })
          let json: unknown
          try {
            json = JSON.parse(stdout)
          } catch {
            throw new OfficePreviewError(`OfficeCLI 未返回有效 JSON。${stdoutExcerpt(stdout)}`)
          }
          const env = json as { success?: boolean; data?: unknown; message?: string }
          if (!env.success) {
            throw new OfficePreviewError(env.message || 'OfficeCLI write 执行失败。')
          }
          return env.data ?? env.message
        })

        // 写回源文件后失效预览缓存并广播，与 office:batch 保持一致。
        tryUnlinkOfficeFiles(id)
        getArtifactChangeNotifier()?.({ artifactId: id, sessionId: doc.sessionId })

        return success({ summary })
      } catch (err) {
        if (err instanceof OfficecliBinaryMissingError) {
          return failure(err.message, FatiaoErrorCode.OFFICE_BINARY_MISSING)
        }
        const code =
          err instanceof OfficePreviewError ? err.fatiaoCode : FatiaoErrorCode.OFFICE_ENGINE
        return failure(err instanceof Error ? err.message : String(err), code)
      }
    },
  )

  ipcMain.handle(
    'office:preview',
    async (_e, params: unknown): Promise<Result<{ html: string; sub: 'docx' | 'xlsx' | 'pptx' }>> => {
      try {
        const parsed = PreviewParams.safeParse(params)
        if (!parsed.success) return failure(formatZodError(parsed.error))

        const id = assertSafeArtifactId(parsed.data.id)
        const doc = await loadArtifact(id)
        if (!doc) {
          return failure('产物不存在或已被删除。', FatiaoErrorCode.ARTIFACT_NOT_FOUND)
        }
        if (doc.content.format !== 'office') {
          return failure('Not an office artifact', FatiaoErrorCode.ARTIFACT_NOT_FOUND)
        }

        const dataRoot = process.env['FATIAO_DATA_ROOT']
        if (!dataRoot) return failure('data root not initialized', FatiaoErrorCode.OFFICE_ENGINE)
        const sessionCwd = resolveSessionCwd(doc.sessionId, dataRoot)

        // Jail + 存在性校验：缺失/逃逸在此抛 OfficePreviewError。
        officeSourceAbs(doc, sessionCwd)

        const html = await ensureOfficeHtmlGenerated(doc, sessionCwd)
        return success({ html, sub: doc.content.sub })
      } catch (err) {
        if (err instanceof OfficecliBinaryMissingError) {
          return failure(err.message, FatiaoErrorCode.OFFICE_BINARY_MISSING)
        }
        const code = err instanceof OfficePreviewError ? err.fatiaoCode : FatiaoErrorCode.OFFICE_ENGINE
        return failure(err instanceof Error ? err.message : String(err), code)
      }
    },
  )
}
