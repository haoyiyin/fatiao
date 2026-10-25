/**
 * tick.ts — #165 主动消息的**一次节拍**：开关 → 节流 → digest → 裁判 → 投递。
 *
 * 这是 plan §3.6 的全部逻辑，顺序不能变（每一步都是下一道闸）：
 *
 *   1. `proactiveEnabled === false` ⇒ 立刻返回 `{status:'disabled'}`，**一个字节都不发**，
 *      也**不调用模型**（用户关开关就不能再花他的 token）。
 *   2. `state.canSend(...)` 拒绝（离上次裁判不到 `MIN_JUDGE_GAP_MS` = 60 分钟）⇒ 返回
 *      `{status:'throttled'}`，同样不问模型。QA-1026 §5：**每日上限已删除**，现在
 *      唯一的时间砸闸就是这个 60 分钟间隔。
 *   3. 从既有 SoR 收一圈本地事实（会话索引 / 产物索引 / 自动化运行 / 审批 / 记忆摘要），
 *      交给 `buildDigest` 压成有界文本。
 *   4. **多轮**工具循环裁判（`judge`：只有 `proactive_decide` 是终点，`web_search`
 *      / `web_extract` 可查外部事实，fail-closed + 工程护栏）。
 *   5. `send:true` ⇒ `deliverProactive`（主 chat 落盘 + renderer 推送 + 系统通知）并
 *      记 `withSent`；`send:false`（模型没调决定工具 / 调了 `send:false` / 参数坏了 /
 *      撞护栏）⇒ 只记 `withJudgeAt`。**不发也必须更新 `lastJudgeAt`**，否则 15 秒一次
 *      的调度会每 15 秒问一遍模型。
 *
 * 全程 try/catch：**任何异常只 `console.warn`**，绝不冒到 pack 的 `hostCall` 里
 * （那会让 automation 的调度 tick 看起来失败了）。返回结构化报告，方便父侧/自检
 * 断言「静默路径没有副作用」。
 *
 * 纯逻辑 + 注入：本文件不静态 import electron（§0 规则 5），SoR 读取与 LLM 都走
 * `ProactiveTickDeps`。`createProactiveTick(deps)` 由父侧接线（见文件末尾注释）。
 */
import { buildDigest, pickEvidence, type DigestInputs } from './digest'
import {
  judge,
  type JudgeNoSendWhy,
  type JudgeResult,
  type JudgeWebTools,
} from './judge'
// 只是类型：`import type` 不进产物，tick 仍然不依赖模型运行时。
import type { Converse } from '../refineOnceLlm'
import {
  canSend,
  emptyState,
  readState,
  sentCountToday,
  withJudgeAt,
  withSent,
  writeState,
  type ProactiveState,
} from './state'
import {
  buildProactiveMessage,
  deliverProactive,
  toProactiveEvidence,
  type DeliverDeps,
  type DeliverReport,
} from './deliver'

/** plan §3.6：两次裁判的最小间隔 = 60 分钟。 */
export const MIN_JUDGE_GAP_MS = 60 * 60 * 1000

/** 一次 tick 的结局。`status` 只有这五种，没有第六种（异常也折成 'error'）。 */
export type ProactiveTickStatus = 'disabled' | 'throttled' | 'silent' | 'sent' | 'error'

export interface ProactiveTickReport {
  status: ProactiveTickStatus
  /** 拒绝原因 / 错误信息（诊断用，不直接给用户看）。 */
  detail?: string
  /** digest 字符数（模型看到的输入规模）。 */
  digestChars?: number
  /** 不发时的具体原因（诊断用；'no-tool-call' 是模型没调工具）。 */
  judgeWhy?: JudgeNoSendWhy
  /** 发送/静默判定后落盘的 state（便于自检看 lastJudgeAt 有没有推进）。 */
  state?: ProactiveState
  deliver?: DeliverReport
  messageId?: string
}

/** 环境事实：设置 + dataRoot。注入是为了自检不碰 settings store。 */
export interface ProactiveSettings {
  proactiveEnabled: boolean
  /**
   * #165 用户对主动消息的额外要求（自由文本，≤500）。由 Agent 工具
   * `proactive.prefs` 写进 settings，这里只读它并原样注入裁判 prompt。
   * 空串 = 用户没提额外要求。
   */
  proactiveGuidance: string
}

export interface ProactiveTickDeps {
  /** 当前设置（`settings/store.ts#getMainSettings` 的投影）。 */
  getSettings: () => ProactiveSettings
  /** 数据根（state.json 与各 SoR 都在这下面）。 */
  getDataRoot: () => string
  /**
   * 裁判用的**多轮**模型端口（#165：判决前可以先联网查证）。
   * null = 没有可用模型（视同不发）。
   */
  getConverse: () => Promise<Converse | null>
  /**
   * 搜索执行端口（#165）。**不传 = 纯本地判断**（模型看不到搜索工具）。
   * 生产由 `pluginRuntime.ts` 注入 ddgs 包的真实实现；失败也只会变成一条
   * `isError` 的 toolResult，**不会**让 tick 抛。
   */
  getWebTools?: () => Promise<JudgeWebTools | null> | JudgeWebTools | null
  /** 投递依赖（ui-event / renderer send / notification）。 */
  getDeliverDeps?: () => Promise<DeliverDeps> | DeliverDeps
  /** 覆盖 SoR 读取（自检注入固定事实；生产走默认实现）。 */
  collectDigestInputs?: (dataRoot: string) => Promise<DigestInputs> | DigestInputs
  /** 覆盖 state 读写（自检用内存 state；生产走文件）。 */
  readState?: (dataRoot: string) => ProactiveState
  writeState?: (dataRoot: string, state: ProactiveState) => void
  /** 时钟（自检注入固定值）。 */
  now?: () => number
  /** 诊断日志（默认 console.warn）。 */
  warn?: (message: string, detail?: unknown) => void
  /** 生成消息 id（默认 crypto.randomUUID，退到时间戳随机串）。 */
  newId?: () => string
}

/** 默认消息 id：`crypto.randomUUID()`（Electron ≥ 22 的 node 都有）。 */
export function defaultProactiveId(): string {
  const c = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto
  if (c && typeof c.randomUUID === 'function') return c.randomUUID()
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
}

/**
 * 生产环境的 SoR 收集：**只读**，每块独立 try/catch，缺一块就是空数组
 * （plan §3.1 的四个来源 + memory 摘要）。任何一块读不到都不许拖垮整次裁判 ——
 * 少一块事实顶多让裁判更倾向静默，这是安全方向。
 */
export async function collectLocalDigestInputs(dataRoot: string): Promise<DigestInputs> {
  const inputs: DigestInputs = {}
  try {
    const { listIndexEntries } = await import('../../session/store')
    inputs.sessions = listIndexEntries().slice(0, 20).map((entry) => ({
      id: entry.sessionId,
      title: entry.title ?? '',
      at: entry.firstMessageAt ?? entry.createdAt,
    }))
  } catch (err) {
    console.warn('[proactive] sessions unavailable:', err instanceof Error ? err.message : String(err))
  }
  try {
    const { listArtifactMeta } = await import('../../artifact/store')
    inputs.artifacts = listArtifactMeta().slice(0, 20).map((meta) => ({
      id: meta.id,
      title: meta.title,
      at: meta.updatedAt,
      format: meta.format,
      status: meta.status,
    }))
  } catch (err) {
    console.warn('[proactive] artifacts unavailable:', err instanceof Error ? err.message : String(err))
  }
  try {
    const { readAutomationRuns } = await import('../../activity/automationRuns')
    inputs.runs = readAutomationRuns(dataRoot, 20).map((row) => ({
      jobId: row.jobId,
      status: row.status,
      at: row.ts,
      tool: row.tool,
      message: row.message,
    }))
  } catch (err) {
    console.warn('[proactive] automation runs unavailable:', err instanceof Error ? err.message : String(err))
  }
  try {
    const { readRecentApprovals } = await import('../../activity/approvals')
    inputs.approvals = readRecentApprovals(dataRoot, 20).map((row) => ({
      toolName: row.toolName,
      allow: row.allow,
      at: row.ts,
      reason: row.reason,
      sessionId: row.sessionId,
    }))
  } catch (err) {
    console.warn('[proactive] approvals unavailable:', err instanceof Error ? err.message : String(err))
  }
  inputs.memorySummary = await readMemorySummary()
  return inputs
}

/**
 * memory 插件服务的摘要；拿不到 ⇒ `''`（plan §3.1 原话）。
 * 走宿主已有的跨 pack 服务面（`memoryOps` → `list`），**不直接读 pack 的文件**。
 */
export async function readMemorySummary(limit = 5): Promise<string> {
  try {
    const { invokeServiceByName } = await import('../../plugins/hostBridge')
    const res = (await invokeServiceByName('list', {})) as {
      entries?: Array<{ content?: unknown; preview?: unknown }>
    }
    const entries = Array.isArray(res?.entries) ? res.entries : []
    const lines: string[] = []
    for (const entry of entries.slice(0, limit)) {
      const text = typeof entry?.preview === 'string' ? entry.preview : typeof entry?.content === 'string' ? entry.content : ''
      const one = text.replace(/\s+/g, ' ').trim()
      if (one) lines.push(one.slice(0, 200))
    }
    return lines.join('\n')
  } catch {
    return ''
  }
}

/**
 * 一次 proactive 节拍。**永不抛**（所有异常折成 `{status:'error'}` + warn）。
 *
 * 这就是 plan §3.6 的 `proactiveTick(deps)`；父侧用 `createProactiveTick` 包一层
 * 拿到零参的 `hostCall('proactiveTick', {})` 实现。
 */
export async function proactiveTick(deps: ProactiveTickDeps): Promise<ProactiveTickReport> {
  const warn = deps.warn ?? ((m: string, d?: unknown) => console.warn(m, d ?? ''))
  const now = typeof deps.now === 'function' ? deps.now() : Date.now()
  let dataRoot = ''
  try {
    dataRoot = deps.getDataRoot()
  } catch (err) {
    warn('[proactive] dataRoot unavailable:', describe(err))
    return { status: 'error', detail: 'dataRoot unavailable' }
  }

  // ── 1. master switch. 关着就不花用户 token，也不碰 state。 ──
  let settings: ProactiveSettings
  try {
    settings = deps.getSettings()
  } catch (err) {
    warn('[proactive] settings unavailable:', describe(err))
    return { status: 'error', detail: 'settings unavailable' }
  }
  if (settings?.proactiveEnabled !== true) return { status: 'disabled' }

  const readStateFn = deps.readState ?? readState
  const writeStateFn = deps.writeState ?? writeState
  let state: ProactiveState
  try {
    state = readStateFn(dataRoot) ?? emptyState()
  } catch (err) {
    warn('[proactive] state read failed:', describe(err))
    state = emptyState()
  }

  // ── 2. 节流闸（最小间隔），**在调模型之前**。QA-1026 §5：没有每日上限了。 ──
  const verdict = canSend(state, now, MIN_JUDGE_GAP_MS)
  if (!verdict.ok) return { status: 'throttled', detail: verdict.reason, state }

  const report: ProactiveTickReport = { status: 'silent' }

  // ── 3. digest ──
  let digest = ''
  let inputs: DigestInputs = {}
  try {
    const collect = deps.collectDigestInputs ?? collectLocalDigestInputs
    inputs = (await collect(dataRoot)) ?? {}
    digest = buildDigest(inputs, { now })
    report.digestChars = digest.length
  } catch (err) {
    warn('[proactive] digest failed:', describe(err))
    return { status: 'error', detail: 'digest failed', state }
  }

  // ── 4. 裁判（多轮工具循环：可以联网查证，但只认 proactive_decide）。
  //       模型不可用 = 不发，但仍推进 lastJudgeAt（见下）。 ──
  let result: Awaited<ReturnType<typeof judge>> = { send: false, why: 'no-model' }
  try {
    const converse = await deps.getConverse()
    // 搜索端口取不到（没装 ddgs / 插件被禁）⇒ 降级成纯本地判断，绝不让 tick 失败。
    let webTools: JudgeWebTools | null = null
    try {
      webTools = deps.getWebTools ? ((await deps.getWebTools()) ?? null) : null
    } catch (err) {
      warn('[proactive] web tools unavailable, judging locally:', describe(err))
      webTools = null
    }
    result = await judge(digest, converse, {
      sentToday: sentCountToday(state, now),
      // 用户自己的话（settings.proactiveGuidance）压过默认规则。空串无损。
      guidance: typeof settings.proactiveGuidance === 'string' ? settings.proactiveGuidance : '',
      webTools,
      warn,
    })
  } catch (err) {
    warn('[proactive] judge failed:', describe(err))
    result = { send: false, why: 'no-model' }
  }

  // ── 5. 投递 / 不发，两条路都要落 state。 ──
  if (!result.send) {
    // 不发（模型没调工具 / send:false / 参数坏了）：**照样**推进 lastJudgeAt，
    // 免得 15s 一跳每跳都问一次模型。
    const next = withJudgeAt(state, now)
    try {
      writeStateFn(dataRoot, next)
    } catch (err) {
      warn('[proactive] state write failed (silent):', describe(err))
    }
    report.status = 'silent'
    // why 只进诊断报告，不写 state、不给用户看。
    report.judgeWhy = result.why
    report.state = next
    return report
  }

  const id = typeof deps.newId === 'function' ? deps.newId() : defaultProactiveId()
  const message = buildProactiveMessage({
    id,
    title: result.title,
    body: result.body,
    reason: result.reason,
    // 证据优先用裁判在 `evidence` 字段里点名的 digest 行（那是它真正在说的东西）；
    // 模型没给才退回「本次 digest 里最新/正文点名的几行」。
    evidence: toProactiveEvidence(mergeEvidence(result, inputs)),
    at: now,
  })

  try {
    const deliverDeps = deps.getDeliverDeps ? await deps.getDeliverDeps() : {}
    report.deliver = deliverProactive(message, deliverDeps)
  } catch (err) {
    // deliverProactive 自己不抛；这里兜的是「取依赖」那一步。
    warn('[proactive] deliver deps failed:', describe(err))
  }

  const next = withSent(state, id, now)
  try {
    writeStateFn(dataRoot, next)
  } catch (err) {
    // 落盘失败 = 下一次可能重复发送。记 warn 但仍报告 sent（消息已经出去了）。
    warn('[proactive] state write failed (sent):', describe(err))
  }
  report.status = 'sent'
  report.messageId = id
  report.state = next
  return report
}

function describe(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

/**
 * 证据合成：裁判在工具参数里点名的行优先（把 digest 里同 kind/id 的 label 补回来），
 * 不够 3 条时用 `pickEvidence`（正文点名 + 新鲜度）补。**永不抛**。
 */
function mergeEvidence(
  result: Extract<JudgeResult, { send: true }>,
  inputs: DigestInputs,
): Array<{ kind: string; id: string; label: string }> {
  const merged: Array<{ kind: string; id: string; label: string }> = result.evidence.map((row) => ({
    kind: row.kind,
    id: row.id,
    label: labelFor(inputs, row.kind, row.id),
  }))
  // run/session/artifact 才有 label；kb/plugin 不属于本地 digest，label 退到 id。
  merged.push(...pickEvidence(inputs, `${result.title}\n${result.body}`))
  const seen = new Set<string>()
  const out: Array<{ kind: string; id: string; label: string }> = []
  for (const row of merged) {
    const key = `${row.kind}:${row.id}`
    if (seen.has(key)) continue
    seen.add(key)
    out.push(row)
    if (out.length >= 3) break
  }
  return out
}

/** 在 digest 输入里找 id 对应的可读 label；找不到就用 id 本身。 */
function labelFor(inputs: DigestInputs, kind: string, id: string): string {
  if (kind === 'session') {
    const hit = (inputs.sessions ?? []).find((s) => s.id === id)
    if (hit?.title) return hit.title
  } else if (kind === 'artifact') {
    const hit = (inputs.artifacts ?? []).find((a) => a.id === id)
    if (hit?.title) return hit.title
  } else if (kind === 'run') {
    const hit = (inputs.runs ?? []).find((r) => r.jobId === id)
    if (hit) return `${hit.jobId} ${hit.status}`.trim()
  }
  return id
}

/**
 * 父侧接线用：把注入好的依赖压成 `hostCall('proactiveTick', {})` 需要的零参函数。
 *
 * ```ts
 * // index.ts（父侧独占）
 * provideHostService('proactiveTick', createProactiveTick({
 *   getSettings: () => getMainSettings(),
 *   getDataRoot: () => dataRoot,
 *   getConverse: () => makeConverse(),
 *   getWebTools: () => getWebTools(),
 *   getDeliverDeps: () => createElectronDeliverDeps(() => mainWindow),
 * }))
 * ```
 * 返回值永远是 `ProactiveTickReport`（**不抛**），所以 pack 的 fire-and-forget
 * `hostCall` 拿到的是 `{ status: 'silent' | 'sent' | ... }`。
 */
export function createProactiveTick(
  deps: ProactiveTickDeps,
): (args?: unknown) => Promise<ProactiveTickReport> {
  return async () => proactiveTick(deps)
}
