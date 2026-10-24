/**
 * judge.ts — #165 主动消息的**裁判**：多轮工具循环（可联网查证）+ 只认工具调用的
 * fail-closed 判定。
 *
 * 输入是 digest.ts 产出的 digest 文本，输出只有两种：
 *   `{ send: false, why }`                               —— 不值得打扰（含「模型没调决定工具」）
 *   `{ send: true, title, body, reason, evidence }`       —— 值得发一条
 *
 * **为什么只认工具调用**（用户定稿）：旧的文本约定让模型写 `[SILENT]`，实测多行
 * 解释型漂移 8/8 全部泄露 ——「静默\n\n今天没有新进展。」被当成标题「静默」+ 正文
 * 发了出去，是最糟的打扰。所以本文件**没有任何文本解析路径**：模型必须调用
 * `proactive_decide`（定义在 judgePrompt.ts），`send:false` 才是「不发」。
 * 不支持工具调用的模型 = 永远不发（用户明确否决文本兜底）。
 *
 * **为什么是多轮**（用户定稿，Muse 参考逻辑："别只盯着内部记录：判断需要外部信息时，
 * 根据你对用户的了解，主动去联网搜索"）：只凭本地 digest 判「值不值得打扰」，遇到
 * 「用户等的事有没有外部 deadline」「某条消息是否属实」这类问题只能瞎猜。所以循环
 * 里除了终点工具 `proactive_decide`，还可以调 `web_search` / `web_extract` 取外部
 * 事实，把结果当 `toolResult` 回给模型，再继续判。**用户明确否决「限制轮数」**：
 * 查几次、查到什么，由模型自己决定。
 *
 * **但工程上必须有兜底**（这一层和上面的产品决定是两件事，不要混）：一次 tick 卡死
 * 会把 15s 的调度节拍拖死。所以有两条**护栏**（不是产品限制）：
 *   · `JUDGE_GUARDRAIL_TICK_BUDGET_MS`(90s) —— 单次 tick 的 wall-clock 预算；
 *   · `JUDGE_GUARDRAIL_MAX_MODEL_CALLS`(8)  —— 单次 tick 的模型调用上限。
 * 撞上任意一条 ⇒ `{send:false, why:'budget'}`（**fail-closed**：当作不发）+ 一条诊断
 * 日志说明为什么没发。常数名带 `GUARDRAIL_` 就是为了让读者一眼看出这不是产品行为：
 * 正常情况模型 1-3 轮就做出决定，8 轮是「跑飞了」的信号，不是「模型不许查第 4 次」。
 *
 * **fail-closed 是硬要求**（plan §3.3）：模型胡说、超时、抛错、返回 null、纯文本、
 * 工具名不对、参数形状不对、搜索工具挂了 —— 全部 `send:false`，一个字节都不发。
 * 宁可漏发，绝不误发：误发是不可撤销的打扰（还带系统通知）。
 *
 * 判定规则（每条都有 `judge.selfcheck.mjs` 的门）：
 *   1. 没有 toolCall（纯文本 / 空 / 闲聊）⇒ `{send:false, why:'no-tool-call'}`；
 *   2. 调了 `proactive_decide`，参数不是对象 / `send` 不是 boolean ⇒ `malformed`；
 *   3. `send === false` ⇒ `{send:false, why:'send-false'}`（多余字段一律忽略）；
 *   4. `send === true` 但 title/body 缺、空白、无实义字符 ⇒ `malformed`；
 *   5. `send === true` 且字段齐 ⇒ 发；`reason` 不在枚举内 ⇒ `'changed'`；
 *      title 截 80、body 截 2000；
 *   6. 模型抛错 / 往返失败 / 返回 null ⇒ `{send:false, why:'no-model'}`，绝不抛；
 *   7. 撞护栏 ⇒ `{send:false, why:'budget'}`，绝不抛。
 *
 * `proactive_decide` 是**终点工具**：它一出现，循环立刻结束（前面查了多少次都不影响）。
 *
 * 纯逻辑：不读盘、不 import electron、不 import 模型运行时（只有 `import type`）。
 * 模型往返由调用方以 `converse({systemPrompt, messages, tools})` 注入，搜索执行由
 * 调用方以 `webTools` 端口注入，所以 `judge.selfcheck.mjs` 能用假函数把每条分支都
 * 打一遍（§0 规则 5）。
 */
import {
  PROACTIVE_DECIDE_TOOL,
  PROACTIVE_DECIDE_TOOL_NAME,
  PROACTIVE_REASONS,
  PROACTIVE_TOOL_EVIDENCE_KINDS,
  PROACTIVE_TOOL_EVIDENCE_MAX,
  WEB_EXTRACT_TOOL,
  WEB_EXTRACT_TOOL_NAME,
  WEB_SEARCH_MAX_RESULTS_DEFAULT,
  WEB_SEARCH_MAX_RESULTS_LIMIT,
  WEB_SEARCH_TOOL,
  WEB_SEARCH_TOOL_NAME,
  buildJudgePrompt,
  type ProactiveReason,
} from './judgePrompt'
import type { Tool } from '@earendil-works/pi-ai'
// 只是类型：import type 在运行期完全消失，本文件仍然不依赖模型运行时（§0 规则 5）。
import type { Converse, ConverseMessage, ConverseResult } from '../refineOnceLlm'

/**
 * 一次工具调用（provider 中立形状）。`input` 是模型给的参数对象，**未经校验**
 * —— 校验全部在 `decideFromToolCalls` 里，因为它决定发不发。
 */
export type JudgeToolCall = { id?: string; name: string; input: unknown }

/**
 * 单次搜索/抓取的执行结果（模型看到的 `toolResult` 文本）。
 * `ok:false` ⇒ 作为 `isError:true` 的 toolResult 回给模型，让它自己换个查法；
 * **绝不让一次搜索失败打挂这次 tick**。
 */
export interface WebToolOutcome {
  ok: boolean
  text: string
}

/**
 * 搜索执行端口。**由调用方注入**（生产是 ddgs 包，经 `invokePluginTool`）。
 *
 * 为什么不直接 import `pluginRuntime`：judge 必须能在 plain node 里被自检打（§0
 * 规则 5），而 `pluginRuntime.ts` 拖着 electron / 插件宿主的整张图；更重要的是
 * 「怎么执行搜索」是**宿主接线**的事（走哪条 dataRoot、走哪个包、要不要 mutex），
 * judge 只需要「给我一段能回到模型里的事实文本」。端口一注入，judge 的逻辑分支
 * （搜索成功 / 失败 / unknown tool）就全都能用假函数覆盖。
 */
export interface JudgeWebTools {
  search?: (args: { query: string; maxResults?: number }) => Promise<WebToolOutcome> | WebToolOutcome
  extract?: (args: { url: string }) => Promise<WebToolOutcome> | WebToolOutcome
}

/**
 * 工程护栏 ①：单次 tick 的 wall-clock 预算。
 *
 * 90 秒的理由：一次 tick 由 15s 节拍触发，但真正的心跳是 30 分钟的
 * `MIN_JUDGE_GAP_MS`，所以「tick 慢一点」本身不致命；致命的是**永远不返回**。
 * ddgs 自己的超时是 search 45s / extract 60s（pack 常量），正常轮次 1-3 次搜索 +
 * 1 次决定通常在 10-30s 内结束。90s 给「一次慢搜索 + 一次决定」留足余量，同时把
 * 最坏情况压在「一个 tick 最多拖住 90 秒」，不会叠到下一个主 chat 回合上。
 */
export const JUDGE_GUARDRAIL_TICK_BUDGET_MS = 90_000

/**
 * 工程护栏 ②：单次 tick 的模型调用上限。
 *
 * 8 的理由：**没有**产品级轮数上限（用户定稿），这只是「跑飞」的断路器。实测的
 * 正常形状是 search → search → decide（3 次）；一条需要反复换查法的难判断也就
 * 5-6 次。8 留了余量又不至于让一次失控的 tick 烧掉用户的额度：每轮都带完整
 * 历史，调用次数越多 prompt 越贵，8 次是「还解释得通的努力」的上限。
 */
export const JUDGE_GUARDRAIL_MAX_MODEL_CALLS = 8

/**
 * 单个 `toolResult` 回到模型里的字符上限：8000（digest 的上限同数量级）。
 * 为什么必须裁：extract 一次可能回 20k 字符，多轮累积会把 prompt 顶到上下文窗口外，
 * 也把用户的钱花在重复读同一段正文上。裁掉的部分明确告诉模型（不假装完整）。
 */
export const JUDGE_TOOL_RESULT_MAX_CHARS = 8000

/** §1 的证据 kind（`deliver.ts#normalizeEvidence` 的白名单同值）。 */
export type JudgeEvidenceKind = (typeof PROACTIVE_TOOL_EVIDENCE_KINDS)[number]

/** 裁判从工具参数里读出的证据（只有 kind/id，label 由投递侧补）。 */
export interface JudgeEvidence {
  kind: JudgeEvidenceKind
  id: string
}

/**
 * 不发的原因：全部是 fail-closed 的分类，诊断与门禁都靠它。
 *
 * `budget` = 撞上工程护栏（时间预算 / 调用上限）。它在产品语义上等于「不发」，
 * 但在诊断上必须与 `no-tool-call`（模型自己决定不说）区分开：一个是模型没主意，
 * 一个是我们的兜底把它叫停了。
 */
export type JudgeNoSendWhy = 'no-tool-call' | 'send-false' | 'malformed' | 'no-model' | 'budget'

export type JudgeResult =
  | { send: false; why: JudgeNoSendWhy }
  | { send: true; title: string; body: string; reason: ProactiveReason; evidence: JudgeEvidence[] }

/** 判定 + 诊断计数（门禁与日志都靠它们看「这次问了模型几次、查了几次」）。 */
export type JudgeOutcome = JudgeResult & {
  promptChars?: number
  /** 本轮实际发生的模型往返次数（含最后那次决定）。 */
  modelCalls?: number
  /** 本轮实际执行的搜索/抓取次数（不含未知工具）。 */
  webCalls?: number
}

export const JUDGE_TITLE_MAX_CHARS = 80
/** 正文上限：ui-event patch 有 64KB 闸，气泡也不该无限长。 */
export const JUDGE_BODY_MAX_CHARS = 2000

/** 有实义字符（字母/数字）才算正文；纯标点/分隔线不算。 */
function hasWordChar(s: string): boolean {
  return /[\p{L}\p{N}]/u.test(s)
}

/** 标题压成一行（模型偶尔把换行塞进 title）。 */
function oneLine(value: string): string {
  return value.replace(/\s+/g, ' ').trim()
}

function clip(value: string, max: number): string {
  return value.length > max ? value.slice(0, max).trim() : value
}

function toReason(raw: unknown): ProactiveReason {
  return (PROACTIVE_REASONS as readonly string[]).includes(String(raw))
    ? (raw as ProactiveReason)
    : 'changed'
}

/**
 * 工具参数里的 evidence → 合法证据数组（**永不抛**）。
 * 白名单 kind、非空 id、按 (kind,id) 去重、最多 `PROACTIVE_TOOL_EVIDENCE_MAX` 条。
 */
export function normalizeJudgeEvidence(raw: unknown): JudgeEvidence[] {
  if (!Array.isArray(raw)) return []
  const out: JudgeEvidence[] = []
  const seen = new Set<string>()
  for (const item of raw) {
    if (out.length >= PROACTIVE_TOOL_EVIDENCE_MAX) break
    if (item === null || typeof item !== 'object' || Array.isArray(item)) continue
    const o = item as Record<string, unknown>
    const kind = String(o.kind ?? '') as JudgeEvidenceKind
    if (!(PROACTIVE_TOOL_EVIDENCE_KINDS as readonly string[]).includes(kind)) continue
    const id = typeof o.id === 'string' ? o.id.trim() : ''
    if (id === '') continue
    const key = `${kind}:${id}`
    if (seen.has(key)) continue
    seen.add(key)
    out.push({ kind, id })
  }
  return out
}

/**
 * 纯函数：从（可能不止一个）工具调用里判定发不发。**永不抛**。
 *
 * 只看**第一个** toolCall：名字不对就 `malformed`，不往后找「也许另一个是对的」
 * —— 一次裁判只允许一个决定，含糊就是不发。单独导出是为了自检能直接喂形状。
 */
export function decideFromToolCalls(calls: unknown): JudgeResult {
  const list = Array.isArray(calls) ? calls : []
  const first = list[0] as JudgeToolCall | undefined
  if (!first || typeof first !== 'object') return { send: false, why: 'no-tool-call' }
  if (first.name !== PROACTIVE_DECIDE_TOOL_NAME) return { send: false, why: 'malformed' }

  const input = first.input
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    return { send: false, why: 'malformed' }
  }
  const o = input as Record<string, unknown>
  if (typeof o.send !== 'boolean') return { send: false, why: 'malformed' }
  if (o.send === false) return { send: false, why: 'send-false' }

  const title = typeof o.title === 'string' ? oneLine(o.title) : ''
  if (title === '' || !hasWordChar(title)) return { send: false, why: 'malformed' }
  const body = typeof o.body === 'string' ? o.body.trim() : ''
  if (body === '' || !hasWordChar(body)) return { send: false, why: 'malformed' }

  return {
    send: true,
    title: clip(title, JUDGE_TITLE_MAX_CHARS),
    body: clip(body, JUDGE_BODY_MAX_CHARS),
    reason: toReason(o.reason),
    evidence: normalizeJudgeEvidence(o.evidence),
  }
}

/** 从工具参数里取一个非空字符串（模型偶尔把 query 包成对象/数组）。 */
function readString(input: unknown, key: string): string {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) return ''
  const value = (input as Record<string, unknown>)[key]
  return typeof value === 'string' ? value.trim() : ''
}

/** 从工具参数里取一个整数（越界夹到 ddgs 自己的范围，非法值走默认）。 */
function readInt(input: unknown, key: string, min: number, max: number, fallback: number): number {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) return fallback
  const raw = (input as Record<string, unknown>)[key]
  const n = typeof raw === 'number' ? raw : Number.NaN
  if (!Number.isFinite(n)) return fallback
  return Math.min(max, Math.max(min, Math.round(n)))
}

/** 把 toolResult 文本裁到上限并明确告知（绝不假装完整）。 */
function capToolResult(text: string): string {
  const value = typeof text === 'string' ? text : ''
  if (value.length <= JUDGE_TOOL_RESULT_MAX_CHARS) return value
  return `${value.slice(0, JUDGE_TOOL_RESULT_MAX_CHARS)}\n…[truncated to fit ${JUDGE_TOOL_RESULT_MAX_CHARS} chars]`
}

/**
 * 执行一个搜索类工具调用。**永不抛**：端口抛错 / 返回怪形状 / 工具没暴露
 * 都折成 `{ok:false, text}`，由调用方作为 `isError` 的 toolResult 回给模型
 * —— 模型自己决定要不要换个查法，这次 tick 不受影响。
 *
 * `exposed` 是本次真正交给模型的工具名集合：模型瞎猜一个没暴露的名字时，
 * 回报的是「没有这个工具」（而不是「执行失败」），否则它会一直重试一个根本
 * 不存在的工具。
 */
async function runWebTool(
  call: JudgeToolCall,
  webTools: JudgeWebTools | null | undefined,
  exposed: ReadonlySet<string>,
): Promise<{ executed: boolean; ok: boolean; text: string }> {
  const name = call.name
  if (!exposed.has(name)) {
    // 未知工具名：告诉模型有哪些工具，别让它以为调用成功了。循环继续（可能撞护栏）。
    const available = [...exposed].map((n) => `\`${n}\``).join(', ')
    return {
      executed: false,
      ok: false,
      text: `There is no tool named "${name}". The only tools available are ${available}. Call ${PROACTIVE_DECIDE_TOOL_NAME} to finish this judgment.`,
    }
  }
  const isSearch = name === WEB_SEARCH_TOOL_NAME
  const fn = isSearch ? webTools?.search : webTools?.extract
  if (typeof fn !== 'function') {
    // 防御：名字在 exposed 里但端口没实现（调用方装配不一致）。仍然继续，不打挂 tick。
    return { executed: false, ok: false, text: `${name} is not available right now. Judge with what you already have.` }
  }
  const args =
    isSearch
      ? {
          query: readString(call.input, 'query'),
          maxResults: readInt(
            call.input,
            'maxResults',
            1,
            WEB_SEARCH_MAX_RESULTS_LIMIT,
            WEB_SEARCH_MAX_RESULTS_DEFAULT,
          ),
        }
      : { url: readString(call.input, 'url') }
  if (isSearch && (args as { query: string }).query === '') {
    return { executed: false, ok: false, text: `${name} needs a non-empty "query" string.` }
  }
  if (!isSearch && (args as { url: string }).url === '') {
    return { executed: false, ok: false, text: `${name} needs an absolute http(s) "url" string.` }
  }
  try {
    const outcome = await (isSearch
      ? (fn as NonNullable<JudgeWebTools['search']>)(args as { query: string; maxResults?: number })
      : (fn as NonNullable<JudgeWebTools['extract']>)(args as { url: string }))
    if (outcome === null || typeof outcome !== 'object') {
      return { executed: true, ok: false, text: `${name} returned nothing usable.` }
    }
    const text = typeof outcome.text === 'string' ? outcome.text : ''
    return { executed: true, ok: outcome.ok !== false, text: text === '' ? `${name} returned an empty result.` : text }
  } catch (err) {
    // 搜索执行抛错**绝不能**打挂 tick：把错误原文回给模型，让它自己换策略。
    return {
      executed: true,
      ok: false,
      text: `${name} failed: ${err instanceof Error ? err.message : String(err)}`,
    }
  }
}

export interface JudgeOptions {
  /** 今天已发条数（进 user prompt，plan §3.2）。 */
  sentToday?: number
  /**
   * 用户对主动消息的额外要求（settings.proactiveGuidance）。原样进 user prompt；
   * 空串/未传 ⇒ 与不传时逐字节相同。
   */
  guidance?: string
  /** 注入的系统/用户 prompt 构造，默认 `buildJudgePrompt`（自检可替换）。 */
  buildPrompt?: typeof buildJudgePrompt
  /** 终点工具定义，默认 `PROACTIVE_DECIDE_TOOL`（自检可查它真的被传给模型）。 */
  tool?: Tool
  /**
   * 搜索执行端口。**不传 = 纯本地判断**：模型连 `web_search` / `web_extract`
   * 两个工具定义都看不到（不给它一个用不了的工具）。
   */
  webTools?: JudgeWebTools | null
  /** 时钟（自检注入以测 wall-clock 护栏；默认 Date.now）。 */
  now?: () => number
  /** 覆盖时间预算（自检用；生产走 `JUDGE_GUARDRAIL_TICK_BUDGET_MS`）。 */
  budgetMs?: number
  /** 覆盖调用上限（自检用；生产走 `JUDGE_GUARDRAIL_MAX_MODEL_CALLS`）。 */
  maxCalls?: number
  /** 诊断日志（默认 console.warn）。撞护栏时用它说明为什么没发。 */
  warn?: (message: string, detail?: unknown) => void
}

/**
 * 裁判入口：`judge(digest, converse, opts?)`。**永不抛**。
 *
 * 没有模型（`converse` 不是函数）、模型抛错/超时、返回 null —— 一律
 * `{send:false, why:'no-model'}`。返回 `send:true` 时 title/body/reason/evidence
 * 已经过校验与截断，调用方可以直接投递。
 */
export async function judge(
  digest: string,
  converse: Converse | null | undefined,
  opts: JudgeOptions = {},
): Promise<JudgeOutcome> {
  if (typeof converse !== 'function') return { send: false, why: 'no-model' }
  const warn = opts.warn ?? ((message: string, detail?: unknown) => console.warn(message, detail ?? ''))
  const buildPrompt = opts.buildPrompt ?? buildJudgePrompt
  let prompt: { system: string; user: string }
  try {
    prompt = buildPrompt(
      typeof digest === 'string' ? digest : '',
      opts.sentToday ?? 0,
      typeof opts.guidance === 'string' ? opts.guidance : '',
    )
  } catch {
    // prompt 都拼不出来 = 这次裁判的输入是坏的，不发。
    return { send: false, why: 'malformed' }
  }
  const promptChars = prompt.system.length + prompt.user.length
  const decideTool = opts.tool ?? PROACTIVE_DECIDE_TOOL
  const webTools = opts.webTools ?? null
  // 只有真能执行搜索时才把搜索工具给模型看（不给它一个用不了的工具）。
  const tools: Tool[] = [decideTool]
  if (webTools) {
    if (typeof webTools.search === 'function') tools.push(WEB_SEARCH_TOOL)
    if (typeof webTools.extract === 'function') tools.push(WEB_EXTRACT_TOOL)
  }
  /** 本次真正交给模型的工具名集合（未知名字的判定要它）。 */
  const exposed = new Set<string>(tools.map((t) => t.name))

  const now = typeof opts.now === 'function' ? opts.now : Date.now
  const budgetMs =
    typeof opts.budgetMs === 'number' && Number.isFinite(opts.budgetMs) && opts.budgetMs > 0
      ? opts.budgetMs
      : JUDGE_GUARDRAIL_TICK_BUDGET_MS
  const maxCalls =
    typeof opts.maxCalls === 'number' && Number.isFinite(opts.maxCalls) && opts.maxCalls > 0
      ? Math.floor(opts.maxCalls)
      : JUDGE_GUARDRAIL_MAX_MODEL_CALLS
  const deadline = now() + budgetMs

  const messages: ConverseMessage[] = [{ role: 'user', content: prompt.user }]
  let modelCalls = 0
  let webCalls = 0

  // ── 循环：每次往返要么终结（proactive_decide / 没调工具），要么把搜索结果
  //    作为 toolResult 追加进历史继续问。**没有产品级轮数上限**，只有下面这两条
  //    工程护栏（撞上 = 当作不发）。 ──
  for (;;) {
    if (modelCalls >= maxCalls || now() > deadline) {
      const reason = modelCalls >= maxCalls ? `maxCalls=${maxCalls}` : `deadline=${budgetMs}ms`
      // fail-closed：兜底叫停时「不发」，但一定留一条诊断 —— 否则「为什么今天一条
      // 都没发」会变成一个查不出来的黑盒。
      warn('[proactive] judge stopped by guardrail (treated as no-send)', {
        reason,
        modelCalls,
        webCalls,
        promptChars,
      })
      return { send: false, why: 'budget', promptChars, modelCalls, webCalls }
    }

    let res: ConverseResult | null | undefined
    try {
      res = await converse({ systemPrompt: prompt.system, messages, tools })
    } catch {
      // 模型/网络挂了（超时也是 reject）：不发。绝不让一次裁判失败变成一次打扰或一次崩溃。
      return { send: false, why: 'no-model', promptChars, modelCalls, webCalls }
    }
    modelCalls += 1
    if (res === null || typeof res !== 'object') {
      return { send: false, why: 'no-model', promptChars, modelCalls, webCalls }
    }

    const rawCalls: unknown[] = Array.isArray(res.toolCalls) ? res.toolCalls : []
    const toolCalls: JudgeToolCall[] = []
    for (const raw of rawCalls) {
      if (raw === null || typeof raw !== 'object') continue
      const c = raw as { id?: unknown; name?: unknown; input?: unknown }
      if (typeof c.name !== 'string' || c.name === '') continue
      toolCalls.push(typeof c.id === 'string' && c.id !== '' ? { id: c.id, name: c.name, input: c.input } : { name: c.name, input: c.input })
    }

    // ── 终点工具：一旦出现就立刻判定，前面查过多少次都不影响。 ──
    const decideCall = toolCalls.find((c) => c.name === PROACTIVE_DECIDE_TOOL_NAME)
    if (decideCall) {
      return { ...decideFromToolCalls([decideCall]), promptChars, modelCalls, webCalls }
    }

    // ── 什么都没调 = 没有决定工具调用 = 不发（自然语言回答不构成决定）。 ──
    if (toolCalls.length === 0) {
      // 往返本身失败（端口把 stopReason 报成 error/aborted）= 没有模型可用，而不是
      // 「模型选择不说话」——诊断上要分开，否则永远查不出是网络还是模型太沉默。
      const why: JudgeNoSendWhy =
        res.stopReason === 'error' || res.stopReason === 'aborted' ? 'no-model' : 'no-tool-call'
      return { send: false, why, promptChars, modelCalls, webCalls }
    }

    // ── 走到这里 = 模型想查东西。先把它的这一轮记进历史（assistant turn），
    //    再把每个调用的结果作为 toolResult 追加，然后继续问。 ──
    messages.push({
      role: 'assistant',
      content: typeof res.text === 'string' ? res.text : '',
      toolCalls: toolCalls.map((c) => (c.id === undefined ? { name: c.name, input: c.input } : { id: c.id, name: c.name, input: c.input })),
    })
    for (const call of toolCalls) {
      const outcome = await runWebTool(call, webTools, exposed)
      if (outcome.executed) webCalls += 1
      messages.push({
        role: 'toolResult',
        ...(call.id === undefined ? {} : { toolCallId: call.id }),
        toolName: call.name,
        content: capToolResult(outcome.text),
        isError: !outcome.ok,
      })
    }
  }
}
