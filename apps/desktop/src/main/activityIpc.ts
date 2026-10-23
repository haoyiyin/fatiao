/**
 * activityIpc.ts — 活动页取数的只读 IPC（lane B1，spec §4 B1.3）。
 *
 * 两个通道，都是「只读、无副作用」：
 *   activity:approvals  → 审批审计（<dataRoot>/logs/approvals.jsonl，见 activity/approvals.ts）
 *   activity:automation → 自动化运行（<dataRoot>/pluginJobs.json，见 activity/automationRuns.ts）
 *
 * 照 sessionIpc.ts 的既有约定：async handle + `Result` 信封 + `isTrustedSender`
 * 闸门 + zod 校参 + try/catch 兜底。读取本身不抛（那两个模块已经吞掉了 IO 错误），
 * 这里再包一层是防 dataRoot 取不到 / 参数不对，渲染端永远拿到一个可判定的信封。
 *
 * 本 lane **不加** `activity:sessions`：会话在渲染端 store 里，lane B2 直接读
 * store，不需要绕一圈 IPC（spec §4 B1.3 括注）。
 */
import { ipcMain, type BrowserWindow } from 'electron'
import { z } from 'zod'
import { isTrustedSender } from './ipcSender'
import { readRecentApprovals, type ApprovalAuditRow } from './activity/approvals'
import { readAutomationRuns, type AutomationRow } from './activity/automationRuns'

// ── Result types ──
// 照 sessionIpc.ts:56-68 的形状（那边是文件私有、没有导出，所以这里同样自带一份，
// 不去动它的 35 处用法）。活动页两路都不带 warnings/vars，所以是更窄的 6 行。
type Ok<T> = { ok: true; value: T }
type Err = { ok: false; message: string; fatiaoCode?: string }
type Result<T> = Ok<T> | Err

function success<T>(value: T): Ok<T> {
  return { ok: true, value }
}
function failure(message: string, fatiaoCode?: string): Err {
  return { ok: false, message, ...(fatiaoCode ? { fatiaoCode } : {}) }
}

/** 两条通道共用的入参：limit 可选，且不许超过后端上限（200）。 */
const ActivityParamsSchema = z.object({
  limit: z.number().int().min(1).max(200).optional(),
})

let getMainWindowFn: (() => BrowserWindow | null) | undefined
let getDataRootFn: (() => string) | undefined

/**
 * 注册活动页的两个只读 handle。由 main/index.ts 在 whenReady 里挨着
 * `registerSessionIpc(() => mainWindow)` 调用：
 *   registerActivityIpc(() => mainWindow, () => dataRoot)
 */
export function registerActivityIpc(getMainWindow: () => BrowserWindow | null, getDataRoot: () => string): void {
  getMainWindowFn = getMainWindow
  getDataRootFn = getDataRoot

  ipcMain.handle('activity:approvals', async (e, params: unknown): Promise<Result<{ items: ApprovalAuditRow[] }>> => {
    try {
      if (!guard(e)) return guardFailure()
      const parsed = ActivityParamsSchema.safeParse(params ?? {})
      if (!parsed.success) return invalidParams(parsed.error.issues[0])
      const dataRoot = currentDataRoot()
      if (!dataRoot) return failure('活动数据根目录不可用', 'E_NO_DATAROOT')
      return success({ items: readRecentApprovals(dataRoot, parsed.data.limit) })
    } catch (err) {
      return failure(err instanceof Error ? err.message : String(err), 'E_ACTIVITY_READ_FAILED')
    }
  })

  ipcMain.handle('activity:automation', async (e, params: unknown): Promise<Result<{ items: AutomationRow[] }>> => {
    try {
      if (!guard(e)) return guardFailure()
      const parsed = ActivityParamsSchema.safeParse(params ?? {})
      if (!parsed.success) return invalidParams(parsed.error.issues[0])
      const dataRoot = currentDataRoot()
      if (!dataRoot) return failure('活动数据根目录不可用', 'E_NO_DATAROOT')
      return success({ items: readAutomationRuns(dataRoot, parsed.data.limit) })
    } catch (err) {
      return failure(err instanceof Error ? err.message : String(err), 'E_ACTIVITY_READ_FAILED')
    }
  })
}

// ── 内部小件（都在 selfcheck 里被真实调用路径覆盖）──────────────────────────

/** 发送方是不是主窗口（同 sessionIpc.ts:431 的写法）。 */
function guard(e: { senderFrame?: unknown; sender?: unknown }): boolean {
  return isTrustedSender(e.senderFrame ?? e.sender, getMainWindowFn?.()?.webContents)
}

function guardFailure(): Err {
  return failure('拒绝：IPC 发送方不是主窗口', 'E_UNTRUSTED_SENDER')
}

function invalidParams(issue: { path: readonly PropertyKey[] } | undefined): Err {
  const first = issue?.path?.[0]
  // zod 的 path 元素是 PropertyKey（含 symbol）；symbol 直接 String() 会抛，取描述。
  const where =
    typeof first === 'symbol' ? String(first.description ?? 'params') : first === undefined ? 'params' : String(first)
  return failure(`拒绝：${where} 参数不合法（limit 必须是 1..200 的整数）`, 'E_INVALID_PARAMS')
}

/** dataRoot 取不到（没注册 / 取的时候抛）⇒ 空串，调用侧回 E_NO_DATAROOT。 */
function currentDataRoot(): string {
  try {
    return getDataRootFn?.() ?? ''
  } catch {
    return ''
  }
}
