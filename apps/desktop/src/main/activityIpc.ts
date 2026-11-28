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
 *                         #177：先用模板句 + 磁盘缓存覆盖，然后**后台**让 LLM 改写
 *                         一次，成功就写缓存并在 `activity:events-updated` 上推
 *                         `{ items: [{ id, title, subtitle, emoji }] }`（见 activity/eventCopy.ts）。
 *                         `stale` 不在这条通道上：渲染端已经有整页行了。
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
import { buildEventPage, type ActivityEventRow, type EventFact } from './activity/events'
import { buildArtifactRows, type ActivityArtifactRow } from './activity/artifacts'
import { approvalCopy, type ApprovalCopy } from './activity/approvalCopy'
import { groupApprovalRows, type ApprovalGroupRow } from './activity/approvalGroups'
import { rewriteEventCopies, type EventCompleteSimple } from './activity/eventCopy'
import { appendDiag } from './agent/agentDiag'
import { listIndexEntries, sessionBotIdOf } from './session/store'
import {
  eventCopyFingerprint,
  findEventCopy,
  readEventCopyCache,
  upsertEventCopyCache,
} from './activity/eventCopyCache'
import { createRegenerationQueue } from './ideas/cache'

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
  /** #249 — 只看某个 Bot 的会话。省略 = 全部 Bot（老调用方一字不改）。 */
  botId: z.string().min(1).max(64).optional(),
})

/**
 * #249 — 一个 Bot 拥有的 sessionId 集合（`null` = 不过滤）。
 * 归属规则只有一条（`sessionBotIdOf`：行上的 botId → id 形状 → default），所以搜索、
 * 活动、资源库三个面永远不会各算一套。索引读不出来时返回空集（而不是“全部”）：
 * 指定了 Bot 却什么都归不到，就不该给别的 Bot 的数据。
 */
function sessionsOfBot(botId: string | undefined): Set<string> | null {
  if (!botId) return null
  const owned = new Set<string>()
  try {
    for (const entry of listIndexEntries()) {
      if (sessionBotIdOf(entry) === botId) owned.add(entry.sessionId)
    }
  } catch {
    /* no dataRoot/index → nothing attributEs to this bot */
  }
  return owned
}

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
      // #249 — Bot 过滤在拼文案之后、分组之前：分组是按 run 的，先过滤再分组才
      // 不会把两个 Bot 的审批拼成一组。没有 sessionId 的老行归不到任何 Bot。
      const owned = sessionsOfBot(parsed.data.botId)
      const scoped = owned ? rows.filter((row) => Boolean(row.sessionId && owned.has(row.sessionId))) : rows
      // QA-174 §3c：聚合在**主进程**（渲染端不许重算文案）。runId 优先，没有就
      // sessionId + 10 分钟窗口；只读、纯函数、绝不抛，输入已经是「最新在前」。
      // `grouped: false` ⇒ 旧的逐条行，信封一字不改。
      if (parsed.data.grouped === false) return success({ items: scoped as ApprovalItem[] })
      return success({ items: groupApprovalRows(scoped, { locale }) as ApprovalItem[] })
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
  //
  // #177 的取数顺序（spec「IPC flow」+ hide-until-ready addendum）：
  //   1. buildEventPage(...) —— 模板句 summary + subtitle:'' + emoji:'' + copyReady:false，
  //      外加只在主进程用的 facts；
  //   2. 用磁盘缓存覆盖命中的行（summary/subtitle/emoji + copyReady → true）；
  //   3. **立刻**返回覆盖后的整页（未命中的行留在 payload 里但渲染端不画）；
  //   4. 只要有行没命中缓存，就在后台排**一次**当前页的改写（单飞，两次连打合并）；
  //   5. 成功 ⇒ 写缓存 + `activity:events-updated` 推 `{ items: [{id,title,subtitle,emoji}] }`
  //      （渲染端收到后把那一行 merge 成 `copyReady: true`，行才出现；emoji 为空则不画）；
  //      失败 ⇒ 不推不写，行继续 hidden，下次打开重试。
  ipcMain.handle('activity:usage', async (e, params: unknown): Promise<Result<{ items: ActivityEventRow[] }>> => {
    try {
      if (!guard(e)) return guardFailure()
      const parsed = UsageParamsSchema.safeParse(params ?? {})
      if (!parsed.success) return invalidParams(parsed.error.issues[0])
      const dataRoot = currentDataRoot()
      if (!dataRoot) return failure('活动数据根目录不可用', 'E_NO_DATAROOT')
      const locale = copyLocale(parsed.data.locale)
      const page = buildEventPage(dataRoot, parsed.data.limit, locale)
      const owned = sessionsOfBot(parsed.data.botId)
      if (owned) page.rows = page.rows.filter((row) => owned.has(row.sessionId))
      const cache = readEventCopyCache(dataRoot)
      const { rows, missed } = overlayEventCopy(page.rows, page.facts, cache, locale)
      // 有行没命中 ⇒ 后台改写**这一页**（返回给渲染端的那一批）。失败不动缓存。
      if (missed.length > 0) scheduleEventRewrite(dataRoot, locale, rows, missed)
      return success({ items: rows })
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
      const owned = sessionsOfBot(parsed.data.botId)
      const items = await buildArtifactRows(dataRoot, parsed.data.limit)
      return success({ items: owned ? items.filter((row) => owned.has(row.sessionId)) : items })
    } catch (err) {
      return failure(err instanceof Error ? err.message : String(err), 'E_ACTIVITY_READ_FAILED')
    }
  })
}

// ── #177 事件文案：缓存覆盖 + 后台改写（单飞） ────────────────────────────

/** 一行事件的指纹（缓存命中判定与写缓存共用同一份，永远不会漂移）。 */
function fingerprintOf(row: ActivityEventRow, fact: EventFact | undefined, locale: 'zh' | 'en'): string {
  return eventCopyFingerprint({
    id: row.id,
    messageCount: row.messageCount,
    artifactCount: row.artifactCount,
    locale,
    messages: Array.isArray(fact?.messages) ? fact.messages : [],
  })
}

/**
 * 用磁盘缓存覆盖模板行。
 *
 * 返回 `{ rows, missed }`：`rows` 是立刻回给渲染端的整页（缓存命中的行换成 LLM 文案 +
 * emoji + `copyReady: true`；未命中的行保持模板文字 + `emoji: ''` + `copyReady: false`，
 * 渲染端不画），`missed` 是**这一页**里没命中缓存的行 + 它们的 facts（后台改写只需要这些）。
 *
 * 指纹对不上 = 内容变了 ⇒ 那一行**不算命中**（旧 LLM 文案不盖新内容，`copyReady` 回到 false）。
 * `findEventCopy` 已经要求「指纹对得上**且** emoji 非空」—— 没有 emoji 的老缓存行画不出来，
 * 也算不命中。
 * 绝不抛：缓存形状坏（`readEventCopyCache` 已经兜了）或行缺 fact 都只是不命中。
 */
function overlayEventCopy(
  rows: ActivityEventRow[],
  facts: EventFact[],
  cache: ReturnType<typeof readEventCopyCache>,
  locale: 'zh' | 'en',
): { rows: ActivityEventRow[]; missed: EventFact[] } {
  const factById = new Map<string, EventFact>()
  for (const f of facts) if (f && typeof f.id === 'string') factById.set(f.id, f)
  const out: ActivityEventRow[] = []
  const missed: EventFact[] = []
  for (const row of rows) {
    const fact = factById.get(row.id)
    if (!fact) {
      // 没有事实就没法算指纹 ⇒ 当成「没命中」，但也不送模型（没有素材可写）。
      out.push({ ...row, emoji: '', copyReady: false })
      continue
    }
    const fp = fingerprintOf(row, fact, locale)
    const hit = findEventCopy(cache, row.id, fp)
    if (!hit) {
      // 没命中 ⇒ 行留在 payload 里但 **copyReady: false** + 无 emoji（渲染端不画）；
      // 模板文字留在行上但不上屏（模板句只是内部占位）。
      out.push({ ...row, emoji: '', copyReady: false })
      missed.push(fact)
      continue
    }
    // 命中 ⇒ 立刻可画：LLM 文案 + LLM 的 emoji + copyReady: true。
    out.push({ ...row, summary: hit.title, subtitle: hit.subtitle, emoji: hit.emoji, copyReady: true })
  }
  return { rows: out, missed }
}

/** 生产用的一次性 completion：复用 refineOnce 那条既有链路（拿不到就 null）。 */
async function realEventCompleteSimple(): Promise<EventCompleteSimple | null> {
  try {
    const mod = await import('./agent/refineOnceLlm')
    return (await mod.makeRefineCompleteSimple()) as EventCompleteSimple | null
  } catch {
    return null
  }
}

/**
 * 一次性 completion 的注入点。生产环境不设 ⇒ refineOnce 链路（真实模型）。
 *
 * 为什么要有这个缝：`activityIpc.selfcheck` 必须在**裸 node** 里跑完整条后台改写链路
 * （覆盖 → 改写 → 写缓存 → 推送），绝不能碰真实模型、也不该读真机的 settings。
 * 与 `registerIdeasIpc` 的 dataRoot 注入是同一个理由。
 */
let eventCompleteFactory: () => Promise<EventCompleteSimple | null> = realEventCompleteSimple

/** 设/清注入点（`null` = 恢复生产实现）。selfcheck 专用。 */
export function setEventCompleteFactoryForTests(
  factory: (() => Promise<EventCompleteSimple | null>) | null,
): void {
  eventCompleteFactory = factory ?? realEventCompleteSimple
}

/** 单飞：同一时刻最多一次后台改写；连打的调用合并成一次（`ideas/cache.ts` 的队列）。 */
// 队列自己会吞掉 run() 的异常（「重算失败：旧缓存原样保留」）。#197 要求失败可观测，
// 所以在这里再包一层：任何**意外**异常也留一行诊断，不会只剩一个静默没有行。
const eventRewriteQueue = createRegenerationQueue(async () => {
  const dataRoot = pendingEventRewrite?.dataRoot
  try {
    await runEventRewrite()
  } catch (err) {
    if (typeof dataRoot === 'string' && dataRoot.trim() !== '') {
      appendDiag(dataRoot, {
        phase: 'activity.event_copy',
        missed: 0,
        included: 0,
        items: 0,
        reason: `threw: ${err instanceof Error ? err.message : String(err)}`,
      })
    }
  }
})

/** 待改写的那一页（每次排队的调用覆盖它：永远只改**最后一次**请求的那一页）。 */
let pendingEventRewrite: { dataRoot: string; locale: 'zh' | 'en'; rows: ActivityEventRow[]; facts: EventFact[] } | null =
  null

/** 等后台改写队列彻底空闲（selfcheck / 退出前排空用）。 */
export function drainEventRewriteQueue(): Promise<void> {
  return eventRewriteQueue.drain()
}

/**
 * 排一次后台改写。失败被队列吞掉（缓存原样保留，下一次打开再试）。
 * 绝不抛：调度器本身抛也只是放弃这一轮。
 */
function scheduleEventRewrite(
  dataRoot: string,
  locale: 'zh' | 'en',
  rows: ActivityEventRow[],
  facts: EventFact[],
): void {
  // 只改「没命中缓存」的那些行（命中的已经在 rows 里换好文案了，facts 也只带了漏的）。
  pendingEventRewrite = { dataRoot, locale, rows, facts }
  try {
    void eventRewriteQueue.request().catch(() => undefined)
  } catch {
    /* 调度器本身抛（极端情况）⇒ 放弃这一轮，下次调用再排。 */
    appendDiag(dataRoot, { phase: 'activity.event_copy', missed: rows.length, included: 0, items: 0, reason: 'schedule-failed' })
  }
}

/**
 * 真正跑一次：首次 + 最多一次重试（`eventCopy.ts`），成功才写缓存 + 推给渲染端。
 *
 * 写缓存的 items = **这次真的改写成功的那几条**（`result.items`），指纹用同一份
 * `fingerprintOf` 重算 —— 所以下一次读盘能原样命中。
 *
 * QA-1029c #197（**让失败可观测**）：本函数以前每一条失败路径都是**静默 return**
 * （拿不到 job / 没有模型 / 一条都没写成 / 异常被队列吞掉），真机上只能看到
 * 「行永远不出现」。现在**每条**路径都写一行 `agent/agentDiag.ts#appendDiag`，
 * phase = `activity.event_copy`，字段固定为 `{ missed, included, items, reason }`：
 *   - `missed`   = 这一页没被改写的行数；
 *   - `included` = 最后一次真正送进模型的事件条数（重试会拿更短的输入）；
 *   - `items`    = 本次改写成、并准备落缓存/推送的条数；
 *   - `reason`   = 没写成的机器可读原因（`no-rows` / `no-model` / `no-input` /
 *                  `model-threw` / `empty-response` / `unparseable`；成功为 `null`）。
 * 诊断行只是证据，**不影响**缓存与推送（appendDiag 自己已经绝不抛）。
 */
async function runEventRewrite(): Promise<void> {
  const job = pendingEventRewrite
  pendingEventRewrite = null

  /** 一条诊断（phase 固定，四个字段固定；appendDiag 永不抛）。 */
  const diag = (dataRoot: string | undefined, fields: { missed: number; included: number; items: number; reason: string | null }): void => {
    if (typeof dataRoot !== 'string' || dataRoot.trim() === '') return
    appendDiag(dataRoot, { phase: 'activity.event_copy', ...fields })
  }

  if (!job || job.rows.length === 0 || job.facts.length === 0) {
    diag(job?.dataRoot, { missed: job?.rows.length ?? 0, included: 0, items: 0, reason: 'no-rows' })
    return
  }

  let complete: EventCompleteSimple | null = null
  try {
    complete = await eventCompleteFactory()
  } catch {
    complete = null
  }
  if (typeof complete !== 'function') {
    // 真机上 #197 最可能的断点之一：没有任何一行日志说明「模型没拿到」。
    diag(job.dataRoot, { missed: job.rows.length, included: 0, items: 0, reason: 'no-model' })
    return
  }

  let result: Awaited<ReturnType<typeof rewriteEventCopies>>
  try {
    result = await rewriteEventCopies(job.rows, job.facts, complete, { locale: job.locale })
  } catch (err) {
    // `rewriteEventCopies` 自己声称绝不抛；万一抛了（回归），也不能凭空消失。
    diag(job.dataRoot, {
      missed: job.rows.length,
      included: 0,
      items: 0,
      reason: `threw: ${err instanceof Error ? err.message : String(err)}`,
    })
    return
  }
  if (result.items.length === 0) {
    diag(job.dataRoot, {
      missed: job.rows.length,
      included: result.included,
      items: 0,
      reason: result.reason ?? 'unparseable',
    })
    return
  }

  // 指纹按**原始事实**算（不是改写结果），下一次读盘才会命中同一行。
  const factById = new Map<string, EventFact>()
  for (const f of job.facts) factById.set(f.id, f)
  const rowById = new Map<string, ActivityEventRow>()
  for (const r of job.rows) rowById.set(r.id, r)
  const items = result.items
    .map((it) => {
      const row = rowById.get(it.id)
      const fact = factById.get(it.id)
      if (!row || !fact) return null
      return {
        id: it.id,
        title: it.title,
        subtitle: it.subtitle,
        emoji: it.emoji,
        fingerprint: fingerprintOf(row, fact, job.locale),
      }
    })
    .filter(
      (it): it is { id: string; title: string; subtitle: string; emoji: string; fingerprint: string } => it !== null,
    )
  if (items.length === 0) {
    // 模型写了东西，但一条都对不上这一页的行（id 漂了）。
    diag(job.dataRoot, { missed: job.rows.length, included: result.included, items: 0, reason: 'no-row-match' })
    return
  }

  // 写缓存抛（磁盘满 / 权限）不影响推送：缓存是旁路，下一次会再算一遍。
  try {
    upsertEventCopyCache(job.dataRoot, { version: 2, at: Date.now(), locale: job.locale, items })
  } catch {
    /* 缓存写失败：保留旧缓存，推送照发。 */
  }

  // 推送与窗口解耦（spec：push 不该依赖 live window）：窗口不在 = 不推，
  // 但**缓存已经落盘**，下次 mount 的 `activityUsage` 直接命中 ⇒ `copyReady: true`。
  // 这一条**不写 reason**：它不是失败，只是「这次没人接」。
  let pushed = false
  try {
    const win = getMainWindowFn?.()
    if (win && !win.isDestroyed?.()) {
      win.webContents.send('activity:events-updated', {
        items: result.items.map((it) => ({ id: it.id, title: it.title, subtitle: it.subtitle, emoji: it.emoji })),
      })
      pushed = true
    }
  } catch {
    /* 推送失败（窗口已关）不影响缓存：下一次打开读盘就是新的。 */
  }

  // 成功也留一行证据（真机上「到底调了几次、送了几条」全靠它）。
  diag(job.dataRoot, {
    missed: job.rows.length - items.length,
    included: result.included,
    items: items.length,
    reason: null,
  })
  if (!pushed) {
    // 单独一行（reason 非 null 的另一半语义：行不会**立刻**上屏，但缓存已写）。
    diag(job.dataRoot, { missed: 0, included: result.included, items: items.length, reason: 'push-skipped-no-window' })
  }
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
