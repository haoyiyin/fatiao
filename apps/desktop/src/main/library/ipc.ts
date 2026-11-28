/**
 * library/ipc.ts — issue #192 「资源库 / Library」页面的 IPC（lane L4）。
 *
 * 四条 spec 通道 + 一条只读小探针，全部照 `sessionIpc.ts` / `activityIpc.ts` 的既有
 * 约定：async handle + `{ok,value|message}` 信封 + `isTrustedSender` 发送方闸门 +
 * zod 入参校验 + `assertSafeArtifactId`（凡收 id 处必过）+ try/catch 兜底。
 *
 *   library:list      → `{ items: LibraryRow[], total }`，全会话、不裁条、不分页。
 *                       `exists` 走 `artifactDocExists`（sync existsSync，**绝不**逐行
 *                       `loadArtifact` —— 一个几千行的库会在主线程解析几 MB JSON，
 *                       这是 L1 在 store.ts 里写死的约束）。
 *                       `sessionTitle` 取会话索引；条目已被删除时这个字段**不出现**
 *                       （行本身留着 —— #192 §0.4「产物活得比会话久」）。
 *   library:fileInfo  → 单个 id 的「真文件名 + 它在不在 library/ 里」。这是 spec
 *                       点名的四条之外**多加**的一条，理由写在下面的注释里：删除确认
 *                       必须念出**真正会被删掉的那个文件**（§L4 / §4.4），而 list 不许
 *                       逐行解析 doc，所以这份信息改在用户点开确认框时按需提供。
 *   library:delete    → `{ ids }` 批删。删 index 行 + doc，并且**只**删落在
 *                       `library/` 里的真文件；`projectPath` 会话的文件（用户自己的
 *                       文件夹）一个字节都不动，返回里用 `fileKept:true` +
 *                       `fileKeptIds` 说明「文件保留了」。
 *   library:download  → `{ ids }` 批下：**一次**目录选择器，然后逐个写进那个目录。
 *                       `file` / `office` / 带 path 的 `image` = 字节复制
 *                       （`copyFileAtomicSync`，真名保留），dataUrl 的 `image` = 解码写盘，
 *                       其余（document/word/doc/sheet/deck/html/spreadsheet/pdf）走既有
 *                       导出路 `exportArtifactFile`，格式由 `resolveExportFormat` 决定 ——
 *                       与 `artifact:saveFile` 的分路逐条一致，不新建第二张路由表。
 *   library:rename    → `{ id, title }`：index 标题 + doc 标题，并且当这个 artifact
 *                       在 `library/` 里**拥有**那个文件时把它一起改名
 *                       （`exportFileName(title, ext)`，撞名 `_1`）+ 改写
 *                       `content.path` / `sourcePath`。落盘的部分全部由 L1 的
 *                       `renameArtifact` 做；本通道只负责信封、广播，和回给页面一行新数据。
 *
 * 事件：删除/改名都要在 `artifact:changed` 上广播，删除必须带 `deleted: true`
 * （#157 的口径：没有它渲染端把删除当成一次 meta 刷新，卡片活得好好的、重载还在）。
 * 渲染端只经由 `state/artifactEvents.ts` 那**一个**桥订阅（#162），本文件不新增通道、
 * 也不给每一行挂监听。
 *
 * `library:list` 的 `filePath` 故意留空：那一趟只有 meta，没有 doc。文件名要么来自
 * `library:fileInfo`（确认框），要么来自 `library:rename` 返回的那一行（它本来就解析过
 * doc，顺手带回零成本）。两个地方都给的是 **basename**，不是绝对路径 ——
 * `main/activity/artifacts.ts` 的同一口径：不给渲染端内部路径。
 */
import { dialog, ipcMain, type BrowserWindow } from 'electron'
import { basename, extname, join, normalize, sep } from 'path'
import { existsSync, statSync } from 'fs'
import { z } from 'zod'
import { FatiaoErrorCode } from '@fatiao/shared'
import { isTrustedSender } from '../ipcSender'
import {
  artifactDocExists,
  assertSafeArtifactId,
  deleteArtifact,
  listArtifactMetaAll,
  loadArtifact,
  renameArtifact,
  resolveArtifactPath,
  resolveArtifactPathForSession,
} from '../artifact/store'
import type { ArtifactDocumentType, ArtifactMetaType } from '../artifact/schema'
import { copyFileAtomicSync, writeFileAtomicSync } from '../artifact/writeAtomic'
import {
  exportArtifactFile,
  exportFileName,
  resolveExportFormat,
  resolveExportTimeoutMs,
  resolveExportTotalTimeoutMs,
  withExportTimeout,
} from '../artifact/export'
import { exportDialogTitle } from '../artifact/exportDialogTitle'
import { listIndexEntries, resolveSessionAbsolutePath, sessionBotIdOf } from '../session/store'
import { getArtifactChangeNotifier } from '../artifact/ipc'

// ── Result types ──
// 照 sessionIpc.ts:56-68 的形状。那两个（sessionIpc、artifact/ipc）都是文件私有的，
// activityIpc.ts 同理自带一份；这里也自带一份，不去改别人的私有帮助函数。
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

// ── Schemas ──

/** 一次批操作最多 500 条：与 L1 的 `artifact:deleteMany` 同一个上限，两边不许分叉。 */
export const LIBRARY_MAX_BATCH_IDS = 500
const IdsSchema = z.object({ ids: z.array(z.string().min(1)).min(1).max(LIBRARY_MAX_BATCH_IDS) })
const IdSchema = z.object({ id: z.string().min(1) })
const RenameSchema = z.object({ id: z.string().min(1), title: z.string().min(1).max(200) })
/** #249 — `library:list` 的可选 Bot 过滤；`{}`/undefined = 全部 Bot。 */
const ListParamsSchema = z.object({ botId: z.string().min(1).max(64).optional() })

// ── Row / info shapes（渲染端 `library/libraryRows.ts` 的同构镜像）──

export interface LibraryRow {
  id: string
  title: string
  /** `ArtifactFormat` 原样透传（document|word|spreadsheet|app|image|html|pdf|file|office|doc|sheet|deck）。 */
  format: string
  status: string
  updatedAt: number
  sessionId: string
  /** 会话还在索引里才有。会话被删了这行仍然出现，只是没有标题（§4.1）。 */
  sessionTitle?: string
  /** doc 还在盘上吗（`artifactDocExists`，sync、不解析 JSON）。false ⇒ 行禁用，只给 Delete。 */
  exists: boolean
  sizeHint: number
  /**
   * 拥有的真文件名（basename）。`library:list` **不填**（不解析 doc）；
   * `library:rename` 返回的行里填。确认框要名字走 `library:fileInfo`。
   */
  filePath?: string
  /** true ⇒ 拥有的文件在 `library/` **外面**（projectPath 会话自己的文件夹）：删除只注销行，文件保留。 */
  fileKept?: boolean
}

export interface LibraryFileInfo {
  /** 真文件的 basename；纯文档类产物没有拥有的文件 ⇒ null（确认文案退回标题）。 */
  fileName: string | null
  /** 那个文件在 `library/` 外面（= 删除时会被保留）。没有文件时 false。 */
  fileKept: boolean
  /** 文件此刻还在盘上。 */
  fileExists: boolean
}

// ── Helpers ──

/**
 * 一个绝对路径是否落在**这份产物的会话自己的存储树**里（`dataRoot/sessions/<relativeDir>`）。
 * §4.4 / §L4 的唯一判据：里面的 ⇒ 归库管（可删、可改名），外面的 ⇒ 用户自己的文件夹
 * （projectPath 会话的项目目录），永不碰。
 */
export function isInsideSessionTree(absPath: string, sessionId: string): boolean {
  let root: string | null = null
  try {
    root = resolveSessionAbsolutePath(sessionId)
  } catch {
    root = null
  }
  if (!root) return false
  return normalize(absPath).startsWith(normalize(root) + sep)
}

/**
 * 一个 doc 拥有的真文件（`file` / `office` / 带 path 的 `image`）的绝对路径；
 * 解析不出或盘上没有 ⇒ null。**绝不抛**：一条坏数据不许拖垮整批（列表/批删/批下共用）。
 */
function ownedFileAbsOf(doc: ArtifactDocumentType): string | null {
  try {
    const c = doc.content as { format: string; path?: unknown }
    const raw = typeof c.path === 'string' ? c.path : ''
    if (!raw || raw.includes('\0') || raw.startsWith('\\\\') || raw.startsWith('//')) return null
    // office 的 content.path 是 dataRoot 相对；file / image 的是会话 cwd 相对（jail 解析）。
    const abs = c.format === 'office' ? resolveArtifactPath(raw) : resolveArtifactPathForSession(raw, doc.sessionId)
    return existsSync(abs) ? abs : null
  } catch {
    return null
  }
}

/** 一次索引读 → `sessionId → 标题`。`getSessionEntry` 每调一次都要整份读盘，逐行用它就是把 O(rows) 变成 O(rows×sessions)。 */function sessionTitleMap(): Map<string, string> {
  const map = new Map<string, string>()
  try {
    for (const entry of listIndexEntries()) {
      const title = typeof entry.title === 'string' && entry.title ? entry.title : entry.folderName
      if (title) map.set(entry.sessionId, title)
    }
  } catch {
    // dataRoot 没就绪：只是没有标题，行照给。
  }
  return map
}

/**
 * #249 — 一个 Bot 拥有的 sessionId 集合（`null` = 不过滤）。归属只有一条规则
 * （`sessionBotIdOf`），与搜索、活动页共用，不在这里发明第二套。
 */
function ownedSessionsOfBot(botId: string | undefined): Set<string> | null {
  if (!botId) return null
  const owned = new Set<string>()
  try {
    for (const entry of listIndexEntries()) {
      if (sessionBotIdOf(entry) === botId) owned.add(entry.sessionId)
    }
  } catch {
    /* 索引读不出来：指定了 Bot 就不该回别的 Bot 的数据 */
  }
  return owned
}

/** meta → row（不解析 doc，所以 `filePath` 留空，见文件头）。 */function rowFromMeta(meta: ArtifactMetaType, titles: Map<string, string>): LibraryRow {
  const sessionTitle = titles.get(meta.sessionId)
  return {
    id: meta.id,
    title: meta.title,
    format: meta.format,
    status: meta.status,
    updatedAt: meta.updatedAt,
    sessionId: meta.sessionId,
    ...(sessionTitle ? { sessionTitle } : {}),
    exists: artifactDocExists(meta.id),
    sizeHint: meta.sizeHint,
  }
}

/**
 * 目标目录里不撞名的落点：`a.md` → `a_1.md` → `a_2.md` …
 * 批下载 = 一个目录 + 每份写进去，撞名绝不能覆盖用户已有的文件。
 */
export function uniqueTargetPath(dir: string, name: string, exists: (p: string) => boolean = existsSync): string {
  const leaf = basename(name)
  const ext = extname(leaf)
  const stem = leaf.slice(0, leaf.length - ext.length)
  let target = join(dir, leaf)
  let n = 1
  while (exists(target)) {
    target = join(dir, `${stem}_${n}${ext}`)
    n++
  }
  return target
}

/** `artifact:changed` 广播（#157：删除必须带 `deleted: true`）。失败绝不回滚已完成的改动。 */
function broadcast(win: BrowserWindow | null | undefined, payload: Record<string, unknown>): void {
  if (!win || win.isDestroyed()) return
  try {
    win.webContents.send('artifact:changed', payload)
  } catch {
    /* broadcast is best-effort */
  }
}

// ── Registration ──

export function registerLibraryIpc(getWin: () => BrowserWindow | null): void {
  // ── library:list ──
  ipcMain.handle('library:list', async (e, params: unknown): Promise<Result<{ items: LibraryRow[]; total: number }>> => {
    if (!isTrustedSender(e.senderFrame ?? e.sender, getWin()?.webContents)) {
      return failure('拒绝：IPC 发送方不是主窗口', 'E_IPC_SENDER')
    }
    try {
      // #249 — `{}` / undefined = 全部 Bot（老调用方 `z.undefined()` 一字不改）。
      const parsed = ListParamsSchema.safeParse(params ?? {})
      if (!parsed.success) return failure(formatZodError(parsed.error))
      const titles = sessionTitleMap()
      // 归属只有一条规则（`sessionBotIdOf`），与搜索 / 活动同一份。
      const owned = ownedSessionsOfBot(parsed.data.botId)
      const items = listArtifactMetaAll()
        .filter((meta) => !owned || owned.has(meta.sessionId))
        .map((meta) => rowFromMeta(meta, titles))
      return success({ items, total: items.length })
    } catch (err) {
      return failure(err instanceof Error ? err.message : String(err))
    }
  })

  // ── library:fileInfo ──（确认框按需一次；list 仍然 O(meta)）
  ipcMain.handle('library:fileInfo', async (e, params: unknown): Promise<Result<LibraryFileInfo>> => {
    if (!isTrustedSender(e.senderFrame ?? e.sender, getWin()?.webContents)) {
      return failure('拒绝：IPC 发送方不是主窗口', 'E_IPC_SENDER')
    }
    try {
      const parsed = IdSchema.safeParse(params)
      if (!parsed.success) return failure(formatZodError(parsed.error))
      const id = assertSafeArtifactId(parsed.data.id)
      const doc = await loadArtifact(id)
      const empty: LibraryFileInfo = { fileName: null, fileKept: false, fileExists: false }
      if (!doc) return success(empty)
      const abs = ownedFileAbsOf(doc)
      if (!abs) return success(empty)
      return success({ fileName: basename(abs), fileKept: !isInsideSessionTree(abs, doc.sessionId), fileExists: true })
    } catch (err) {
      return failure(err instanceof Error ? err.message : String(err))
    }
  })

  // ── library:delete ──
  ipcMain.handle(
    'library:delete',
    async (
      e,
      params: unknown,
    ): Promise<Result<{ deleted: number; failed: { id: string; message: string }[]; fileKept: boolean; fileKeptIds: string[] }>> => {
      if (!isTrustedSender(e.senderFrame ?? e.sender, getWin()?.webContents)) {
        return failure('拒绝：IPC 发送方不是主窗口', 'E_IPC_SENDER')
      }
      try {
        const parsed = IdsSchema.safeParse(params)
        if (!parsed.success) return failure(formatZodError(parsed.error))
        const win = getWin()
        const ids = parsed.data.ids.map((raw) => assertSafeArtifactId(raw))
        const failed: { id: string; message: string }[] = []
        const fileKeptIds: string[] = []
        let deleted = 0
        for (const id of ids) {
          try {
            const doc = await loadArtifact(id)
            // §4.4：只有落在**该会话自己的存储树**里的真文件才跟着删。树外（projectPath 会话
            // 自己的文件夹）不动一个字节 —— 行注销、文件保留，并在返回里说清楚。
            if (doc) {
              const abs = ownedFileAbsOf(doc)
              if (abs && !isInsideSessionTree(abs, doc.sessionId)) fileKeptIds.push(id)
            }
            const removed = await deleteArtifact(id)
            if (!removed) {
              failed.push({ id, message: '产物不存在或已被删除。' })
              continue
            }
            deleted++
            broadcast(win, {
              id,
              artifactId: id,
              sessionId: doc?.sessionId ?? '',
              deleted: true,
              meta: {
                id,
                sessionId: doc?.sessionId ?? '',
                format: doc?.format ?? 'file',
                title: doc?.title ?? '',
                status: doc?.status ?? 'draft',
                updatedAt: doc?.updatedAt ?? Date.now(),
                sizeHint: 0,
              },
            })
          } catch (err) {
            failed.push({ id, message: err instanceof Error ? err.message : String(err) })
          }
        }
        return success({ deleted, failed, fileKept: fileKeptIds.length > 0, fileKeptIds })
      } catch (err) {
        return failure(err instanceof Error ? err.message : String(err))
      }
    },
  )

  // ── library:download ──（一次目录选择器 → 逐个写进去）
  ipcMain.handle(
    'library:download',
    async (
      e,
      params: unknown,
    ): Promise<Result<{ saved: number; failed: { id: string; message: string }[]; canceled?: true; dir?: string }>> => {
      if (!isTrustedSender(e.senderFrame ?? e.sender, getWin()?.webContents)) {
        return failure('拒绝：IPC 发送方不是主窗口', 'E_IPC_SENDER')
      }
      try {
        const parsed = IdsSchema.safeParse(params)
        if (!parsed.success) return failure(formatZodError(parsed.error))
        const ids = parsed.data.ids.map((raw) => assertSafeArtifactId(raw))
        const win = getWin()
        if (!win) return failure('主窗口不可用', FatiaoErrorCode.ARTIFACT_EXPORT_FAILED)
        const picked = await dialog.showOpenDialog(win, {
          // 目录选择器只有这一个本地化标题可用（`exportDialogTitle` 的种类表是 FROZEN 的，
          // 且不属于本 lane）：「导出产物 / Export file」正是这个框要说的事。
          title: exportDialogTitle('export'),
          properties: ['openDirectory', 'createDirectory'],
        })
        const dir = picked.canceled ? '' : (picked.filePaths[0] ?? '')
        if (!dir) return success({ saved: 0, failed: [], canceled: true })

        const binary = process.env.FATIAO_OFFICE_EXPORT_BINARY === '0' ? false : true
        const failed: { id: string; message: string }[] = []
        let saved = 0
        for (const id of ids) {
          try {
            const doc = await loadArtifact(id)
            if (!doc) {
              failed.push({ id, message: '产物不存在或已被删除。' })
              continue
            }
            const c = doc.content as { format: string; path?: unknown; dataUrl?: unknown }
            const hasPath = typeof c.path === 'string' && c.path.length > 0
            if ((c.format === 'file' || c.format === 'office' || c.format === 'image') && hasPath) {
              // 字节复制：真文件、真名字（与 `artifact:saveFile` 的 copyFileAtomicSync 同一条路）。
              const abs = ownedFileAbsOf(doc)
              if (!abs) {
                failed.push({ id, message: '源文件不存在。' })
                continue
              }
              if (statSync(abs).isDirectory()) {
                // 目录卡片（agent 导入了一整个工程目录）没有「一份文件」可复制。
                failed.push({ id, message: '目录条目不能下载。' })
                continue
              }
              copyFileAtomicSync(abs, uniqueTargetPath(dir, basename(abs)))
              saved++
              continue
            }
            if (c.format === 'image' && typeof c.dataUrl === 'string' && c.dataUrl) {
              const comma = c.dataUrl.indexOf(',')
              if (comma === -1) {
                failed.push({ id, message: '图片产物没有源。' })
                continue
              }
              const fmt = resolveExportFormat(doc, binary)
              writeFileAtomicSync(
                uniqueTargetPath(dir, exportFileName(doc.title, fmt.ext)),
                Buffer.from(c.dataUrl.slice(comma + 1), 'base64'),
              )
              saved++
              continue
            }
            const fmt = resolveExportFormat(doc, binary)
            // 与 `artifact:export` 同一套上限：PDF 走渲染队列（队列自己施 run-deadline + 总上限），
            // 其它格式继续用单项 deadline。
            const boundMs = fmt.ext === 'pdf' ? resolveExportTotalTimeoutMs() : resolveExportTimeoutMs()
            const result = await withExportTimeout(exportArtifactFile(doc, { binary }), boundMs)
            writeFileAtomicSync(
              uniqueTargetPath(dir, result.filename || exportFileName(doc.title, fmt.ext)),
              result.buffer,
            )
            saved++
          } catch (err) {
            failed.push({ id, message: err instanceof Error ? err.message : String(err) })
          }
        }
        return success({ saved, failed, dir })
      } catch (err) {
        return failure(err instanceof Error ? err.message : String(err))
      }
    },
  )

  // ── library:rename ──
  ipcMain.handle(
    'library:rename',
    async (
      e,
      params: unknown,
    ): Promise<Result<{ row: LibraryRow; fileRenamed: boolean; fileKept: boolean }>> => {
      if (!isTrustedSender(e.senderFrame ?? e.sender, getWin()?.webContents)) {
        return failure('拒绝：IPC 发送方不是主窗口', 'E_IPC_SENDER')
      }
      try {
        const parsed = RenameSchema.safeParse(params)
        if (!parsed.success) return failure(formatZodError(parsed.error))
        const id = assertSafeArtifactId(parsed.data.id)
        const r = await renameArtifact(id, parsed.data.title)
        const row = rowFromMeta(r.meta, sessionTitleMap())
        // 改名之后把新的真文件名带回页面（这一条本来就解析过 doc，成本为 0）。
        const doc = await loadArtifact(id)
        const abs = doc ? ownedFileAbsOf(doc) : null
        if (abs) {
          row.filePath = basename(abs)
          row.fileKept = !isInsideSessionTree(abs, doc!.sessionId)
        }
        // 卡片与编辑器跟着刷新：meta 从存好的 doc 再推一遍，走 agent 工具写入用的同一个通知器。
        try {
          getArtifactChangeNotifier()?.({ artifactId: id, sessionId: r.meta.sessionId })
        } catch {
          /* best-effort */
        }
        return success({ row, fileRenamed: r.fileRenamed, fileKept: row.fileKept === true })
      } catch (err) {
        return failure(err instanceof Error ? err.message : String(err))
      }
    },
  )
}
