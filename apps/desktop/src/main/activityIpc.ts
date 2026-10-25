/**
 * activityIpc.ts — 活动页取数的只读 IPC（lane B1，spec §4 B1.3）。
 *
 * 三个通道，都是「只读、无副作用」：
 *   activity:approvals  → 审批审计（<dataRoot>/logs/approvals.jsonl，见 activity/approvals.ts）
 *                         lane B2-b：返回里直接带 approvalCopy() 出的 title/detail/risk，
 *                         渲染端只负责排版，不重复实现一份文案逻辑。
 *   activity:automation → 自动化运行（<dataRoot>/pluginJobs.json，见 activity/automationRuns.ts）
 *                         lane B2-b：「动态」页的记录**不再**展示这一路（用户口径：
 *                         记录只放会话和产物），通道保留给别处消费，行为一行没改。
 *   activity:usage      → 记录行（lane D：**事件级**，一个事件一行，见 activity/events.ts）
 *   activity:artifacts  → 产物行（lane D：从记录里单独拆出来的一类，见 activity/artifacts.ts）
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
import { buildEventRows, type ActivityEventRow } from './activity/events'
import { buildArtifactRows, type ActivityArtifactRow } from './activity/artifacts'
import { approvalCopy, type ApprovalCopy } from './activity/approvalCopy'
import { groupApprovalRows, type ApprovalGroupRow } from './activity/approvalGroups'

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

/** 三条通道共用的入参：limit 可选，且不许超过后端上限（200）。 */
const ActivityParamsSchema = z.object({
  limit: z.number().int().min(1).max(200).optional(),
})

/**
 * 审批 / 记录两个通道额外收一个 locale（B2-b / lane D）：title/detail/summary 都是
 * 主进程出的成品句子，所以语言必须跟渲染端的 UI 语言一致。只收 zh/en（其余语言走
 * en —— 与 i18n.ts 的「非 zh 一律读 en 底表」同一条规则）。
 */
const ApprovalsParamsSchema = ActivityParamsSchema.extend({
  locale: z.string().max(16).optional(),
  /**
   * QA-174 §3c：默认 **true** ⇒ 同一次 run（或同会话 10 分钟窗口）的审批塌成一行。
   * `false` 保留旧的逐条形状，老调用方与排障路径一行不用改。
   */
  grouped: z.boolean().optional(),
})
/** 事件行也带成品句子（「让 Fatiao …（12 次请求）」），同样收 locale。 */
const UsageParamsSchema = ApprovalsParamsSchema

/** 一行审批审计 = 审计原字段 + 人话化的三段（title 一定有，detail 一定有）。 */
type ApprovalRowWithCopy = ApprovalAuditRow & ApprovalCopy

/**
 * activity:approvals 的返回行：默认是**组行**（QA-174 §3c「一个意图一行」），
 * 传 `{ grouped: false }` 时退回逐条审计行（旧形状，给老消费者/排障用）。
 * 两形状都带 title/detail，渲染端只排版。
 */
type ApprovalItem = ApprovalGroupRow | ApprovalRowWithCopy

/** zh*（zh、zh-CN、zh-hant…）读 zh，其余读 en（与 i18n.ts 的底表规则一致）。 */
function copyLocale(raw: unknown): 'zh' | 'en' {
  return typeof raw === 'string' && /^zh(?:-|$)/i.test(raw) ? 'zh' : 'en'
}

let getMainWindowFn: (() => BrowserWindow | null) | undefined
let getDataRootFn: (() => string) | undefined

/**
 * 注册活动页的三个只读 handle。由 main/index.ts 在 whenReady 里挨着
 * `registerSessionIpc(() => mainWindow)` 调用：
 *   registerActivityIpc(() => mainWindow, () => dataRoot)
 */
export function registerActivityIpc(getMainWindow: () => BrowserWindow | null, getDataRoot: () => string): void {
  getMainWindowFn = getMainWindow
  getDataRootFn = getDataRoot

  ipcMain.handle('activity:approvals', async (e, params: unknown): Promise<Result<{ items: ApprovalItem[] }>> => {
    try {
      if (!guard(e)) return guardFailure()
      const parsed = ApprovalsParamsSchema.safeParse(params ?? {})
      if (!parsed.success) return invalidParams(parsed.error.issues[0])
      const dataRoot = currentDataRoot()
      if (!dataRoot) return failure('活动数据根目录不可用', 'E_NO_DATAROOT')
      // 文案在主进程出（B2-b）：「run permission 跳过 (skip)」这类原始字符串对用户
      // 完全不可读，渲染端也不该有一份自己的实现。
      const locale = copyLocale(parsed.data.locale)
      // lane D：目标的派生与净化在 toolApproval.ts（写侧）+ approvals.ts#pick（读侧），
      // 这里只把它原样交给 approvalCopy 拼句子 —— 通道形状仍是「审计字段 + title/detail(/risk)」。
      const rows: ApprovalRowWithCopy[] = readRecentApprovals(dataRoot, parsed.data.limit).map((row) => ({
        ...row,
        ...approvalCopy(
          { toolName: row.toolName, allow: row.allow, source: row.source, reason: row.reason, ...(row.target ? { target: row.target } : {}) },
          locale,
        ),
      }))
      // QA-174 §3c：聚合在**主进程**（渲染端不许重算文案）。runId 优先，没有就
      // sessionId + 10 分钟窗口；只读、纯函数、绝不抛，输入已经是「最新在前」。
      // `grouped: false` ⇒ 旧的逐条行，信封一字不改。
      if (parsed.data.grouped === false) return success({ items: rows as ApprovalItem[] })
      return success({ items: groupApprovalRows(rows, { locale }) as ApprovalItem[] })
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

  // lane D：「记录」= **事件**行（一个事件一行，不再是「会话一行」）。产物不在这一路，
  // 它有自己的 activity:artifacts 通道；automation/审批也都不在这里。
  ipcMain.handle('activity:usage', async (e, params: unknown): Promise<Result<{ items: ActivityEventRow[] }>> => {
    try {
      if (!guard(e)) return guardFailure()
      const parsed = UsageParamsSchema.safeParse(params ?? {})
      if (!parsed.success) return invalidParams(parsed.error.issues[0])
      const dataRoot = currentDataRoot()
      if (!dataRoot) return failure('活动数据根目录不可用', 'E_NO_DATAROOT')
      return success({ items: buildEventRows(dataRoot, parsed.data.limit, copyLocale(parsed.data.locale)) })
    } catch (err) {
      return failure(err instanceof Error ? err.message : String(err), 'E_ACTIVITY_READ_FAILED')
    }
  })

  // lane D：产物单独一类。`exists` 由主进程判（meta 可加载 + 会话未删），渲染端只认它。
  ipcMain.handle('activity:artifacts', async (e, params: unknown): Promise<Result<{ items: ActivityArtifactRow[] }>> => {
    try {
      if (!guard(e)) return guardFailure()
      const parsed = ActivityParamsSchema.safeParse(params ?? {})
      if (!parsed.success) return invalidParams(parsed.error.issues[0])
      const dataRoot = currentDataRoot()
      if (!dataRoot) return failure('活动数据根目录不可用', 'E_NO_DATAROOT')
      return success({ items: await buildArtifactRows(dataRoot, parsed.data.limit) })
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
