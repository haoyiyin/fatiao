/**
 * judgePrompt.ts — #165 主动消息：裁判用的 system / user prompt + `proactive_decide` 工具定义。
 *
 * 产品形态（用户定稿，不要再改）：cron 到点 → 收一圈本地事实 → **一次**单发
 * LLM 判断「现在值不值得打扰用户」。**判断的唯一出口是工具调用**：模型必须调用
 * `proactive_decide`，`send:false` = 不发，`send:true` + 标题/正文/理由 = 发一条。
 *
 * 为什么不是文本约定：旧约定让模型写 `[SILENT]`，实测多行解释型漂移 8/8 全部泄露
 * （模型写「静默\n\n今天没有新进展。」，解析器把它当成一条标题「静默」的消息发出去
 * ——最糟的打扰）。用户明确否决了文本兜底：**不支持工具调用的模型就彻底不发**。
 * `judge.ts` 里没有任何文本解析路径，只有「有没有 `proactive_decide` 调用」。
 *
 * 这个文件只负责把规则落成 prompt 字符串 + JSON Schema，不联网、不读盘、
 * 不 import electron（§0 规则 5：`judgePrompt.selfcheck.mjs` 用 plain node 打）。
 *
 * 四段结构（plan §3.2 明确要求，缺一段就是跑偏）：
 *   1. 角色 + 场景（本地桌面 agent，会主动打扰用户）
 *   2. **五类理由**：time_sensitive / changed / requested / ready_for_decision /
 *      new_opportunity —— 这五个字面量同时是 `ProactiveMessage.reason` 的枚举值
 *      （§1 的交付形状）和 `proactive_decide.reason` 的 schema 枚举。
 *   3. **四条过滤**：moot / already_handled / unconfirmed / not_useful_now ——
 *      任意一条成立就必须 `send:false`。
 *   4. **工具调用规则**：必须调用 `proactive_decide`；不发就 `send:false` 且
 *      省略其余字段；不调用工具 = 不发（自然语言回答不算数）。
 *
 * 抽 `buildJudgePrompt(digest, sentToday, guidance)` 是为了让 prompt 有明确入参（digest +
 * 今日已发条数，plan §3.2 原话），并且能把总长度压在 `MAX_PROMPT_CHARS` 之内：
 * digest 本身已经 ≤8000（digest.ts），system 是固定长度，两者相加远小于 20000，
 * 但 user 侧的 sentToday 是外部值，所以仍然按上限硬截一次。
 *
 * `guidance` 是**用户说过的话**（settings.proactiveGuidance，由 Agent 工具
 * `proactive.prefs` 写入）：非空时整段塞进 user prompt，并明确告知「最高优先级，
 * 覆盖下面的默认规则」。空串时**一个字符都不加**。
 *
 * 「主动联网」的定位（用户定稿，Muse 参考逻辑）：裁判判断「值不值得打扰」时
 * **可以也应该**在需要外部信息时自己去查（某件事有没有外部 deadline / 某条新闻
 * 是否变了 / 某条消息是否属实），而不是只盯着内部记录。所以这里多两个工具
 * `web_search` / `web_extract`（参数对齐 ddgs 包），并在 system prompt 里写清
 * 「**先查再判**、查完仍不值得打扰就 `send:false`」。工具只是「取事实」的手段，
 * **发不发仍然只由 `proactive_decide` 决定** —— 这条铁律没有因为联网而松动。
 */
import { Type } from 'typebox'
import type { Tool } from '@earendil-works/pi-ai'

/** §3.2：prompt 总上限（system + user）。 */
export const MAX_PROMPT_CHARS = 20_000

/** §1 的 ProactiveMessage.reason 枚举；同时是 `proactive_decide.reason` 的枚举。 */
export const PROACTIVE_REASONS = [
  'time_sensitive',
  'changed',
  'requested',
  'ready_for_decision',
  'new_opportunity',
] as const

export type ProactiveReason = (typeof PROACTIVE_REASONS)[number]

/** §3.2 的四条过滤器；任意一条成立 ⇒ `send:false`。 */
export const PROACTIVE_FILTERS = [
  'moot',
  'already_handled',
  'unconfirmed',
  'not_useful_now',
] as const

export type ProactiveFilter = (typeof PROACTIVE_FILTERS)[number]

/** 裁判唯一被允许的**终点**工具名（它一出现，这一轮裁判就结束）。 */
export const PROACTIVE_DECIDE_TOOL_NAME = 'proactive_decide'

/** 允许的**取事实**工具名（只读外部信息，永远不构成决定）。 */
export const WEB_SEARCH_TOOL_NAME = 'web_search'
export const WEB_EXTRACT_TOOL_NAME = 'web_extract'

/** `web_search` 的结果条数：默认 5、上限 20（ddgs 包自己的 max-results 上限就是 20）。 */
export const WEB_SEARCH_MAX_RESULTS_DEFAULT = 5
export const WEB_SEARCH_MAX_RESULTS_LIMIT = 20

/** 工具 schema 的字段上限（judge.ts 的最终截断更短，见 JUDGE_TITLE_MAX_CHARS）。 */
export const PROACTIVE_TOOL_TITLE_MAX_CHARS = 180
export const PROACTIVE_TOOL_BODY_MAX_CHARS = 2000
export const PROACTIVE_TOOL_EVIDENCE_MAX = 5

/** 证据 kind 的合法集合（与 `deliver.ts#ProactiveEvidenceKind` 同值）。 */
export const PROACTIVE_TOOL_EVIDENCE_KINDS = ['session', 'artifact', 'run', 'kb', 'plugin'] as const

/**
 * `proactive_decide` 的参数 schema。**这是「发不发」的唯一裁决面**：
 *   · `send:false` ⇒ 其它字段全部省略（模型不许在参数里附带一段正文）；
 *   · `send:true` ⇒ title + body + reason 必须齐（judge.ts 缺一个就 fail-closed）；
 *   · `evidence` 可选，最多 5 条，`kind` 只能是五类本地事实之一。
 *
 * `additionalProperties:false`：模型多塞字段会被 provider 侧拒掉，比「悄悄忽略」
 * 更容易在诊断里看到。title/body 的 maxLength 比最终截断宽（180/2000），
 * 给模型留一点余量，最终长度由 judge.ts 统一裁。
 */
export const PROACTIVE_DECIDE_PARAMETERS = Type.Object(
  {
    send: Type.Boolean({
      description: 'Send one proactive message to the user right now? false = do not send anything.',
    }),
    title: Type.Optional(
      Type.String({
        maxLength: PROACTIVE_TOOL_TITLE_MAX_CHARS,
        description: 'Required when send=true. One short plain-text line naming the concrete item. No markdown.',
      }),
    ),
    body: Type.Optional(
      Type.String({
        maxLength: PROACTIVE_TOOL_BODY_MAX_CHARS,
        description:
          'Required when send=true. 1-3 short plain-text sentences addressed to the user, naming the concrete session / artifact / job / decision.',
      }),
    ),
    reason: Type.Optional(
      Type.Union(
        PROACTIVE_REASONS.map((reason) => Type.Literal(reason)),
        { description: 'Required when send=true. Pick exactly one of the five acceptable reasons.' },
      ),
    ),
    evidence: Type.Optional(
      Type.Array(
        Type.Object(
          {
            kind: Type.Union(
              PROACTIVE_TOOL_EVIDENCE_KINDS.map((kind) => Type.Literal(kind)),
              { description: 'Which local fact you are pointing at.' },
            ),
            id: Type.String({ description: 'The id exactly as it appears in the digest.' }),
          },
          { additionalProperties: false },
        ),
        {
          maxItems: PROACTIVE_TOOL_EVIDENCE_MAX,
          description: 'Optional. Up to five digest items the message is about, so the card can link to them.',
        },
      ),
    ),
  },
  { additionalProperties: false },
)

/**
 * 工具的 description：provider 把它放在模型眼前，是「怎么表达决定」的**规格**。
 * 三件必须说清的事（用户定稿）：
 *   1. 这是唯一决定发不发的地方；
 *   2. 不发就 `send:false`，**不要输出任何正文**；
 *   3. 不发的时候不要用自然语言回答（自然语言不构成决定）。
 */
export const PROACTIVE_DECIDE_TOOL_DESCRIPTION = `The ONLY way to answer this judgment pass. Call it exactly once with your decision:
- Worth interrupting the user now: send=true, plus title (one short plain-text line naming the concrete item), body (1-3 short sentences addressed to the user, naming the concrete session / artifact / job / decision), and reason (exactly one of: ${PROACTIVE_REASONS.join(', ')}).
- Not worth interrupting: send=false and OMIT every other field. Do not put a message, an explanation, or a placeholder body in the arguments.
Never answer in natural language: a reply without this tool call means "do not send".`

/** `proactive_decide` 的完整工具定义（judge.ts 每次裁判都把它交给模型）。 */
export const PROACTIVE_DECIDE_TOOL = {
  name: PROACTIVE_DECIDE_TOOL_NAME,
  description: PROACTIVE_DECIDE_TOOL_DESCRIPTION,
  parameters: PROACTIVE_DECIDE_PARAMETERS,
} satisfies Tool

/**
 * `web_search` 的参数 schema。**参数名对齐 ddgs 包**：`plugin.ddgs.search` 的
 * 原生参数是 `query` + `max-results`，它的 `pick()` 同时接受 camelCase 拼写，
 * 所以这里用模型更习惯的 `maxResults`（执行侧再翻成 ddgs 认识的形状）。
 */
export const WEB_SEARCH_PARAMETERS = Type.Object(
  {
    query: Type.String({
      description:
        'What to look up. Use a short, specific query (you can use engine syntax such as site:example.com or "exact phrase").',
    }),
    maxResults: Type.Optional(
      Type.Integer({
        minimum: 1,
        maximum: WEB_SEARCH_MAX_RESULTS_LIMIT,
        description: `How many results to return (default ${WEB_SEARCH_MAX_RESULTS_DEFAULT}).`,
      }),
    ),
  },
  { additionalProperties: false },
)

/**
 * `web_search` 的 description。**必须写明使用边界**：这是「查证事实」的工具，
 * 不是「泛泛做背景调研」的入口 —— 否则模型会把每一次裁判都变成一次搜索，
 * 既慢又贵，而且会把用户的 token 花在与「要不要打扰」无关的阅读理解上。
 */
export const WEB_SEARCH_TOOL_DESCRIPTION = `Search the web for a specific fact that this judgment genuinely depends on — for example whether something the user is waiting on has an external deadline, whether a piece of news changed since the digest was written, or whether a claim in the digest is actually true.

Use it only when the answer would change your decision. Do NOT use it for general background research, for restating what is already in the digest, or to look busy — every call costs the user time and tokens. Search first, then call ${PROACTIVE_DECIDE_TOOL_NAME}.`

/** `web_extract` 的参数 schema（对齐 ddgs 包的 `extract({url})`）。 */
export const WEB_EXTRACT_PARAMETERS = Type.Object(
  {
    url: Type.String({
      description: 'Absolute http(s) URL to read, usually one that web_search just returned.',
    }),
  },
  { additionalProperties: false },
)

/** `web_extract` 的 description：读完正文再判断，而不是靠标题猜。 */
export const WEB_EXTRACT_TOOL_DESCRIPTION = `Fetch ONE absolute http(s) URL and return its readable text. Use it when a single search result is very likely to hold the decisive fact (a deadline date, a status change, an announcement body) and its title/snippet is not enough.

Same rule as ${WEB_SEARCH_TOOL_NAME}: only when it would change your decision. It fails on JavaScript-only or bot-protected pages — do not keep retrying the same URL.`

/** `web_search` 的完整工具定义（有搜索端口时才交给模型）。 */
export const WEB_SEARCH_TOOL = {
  name: WEB_SEARCH_TOOL_NAME,
  description: WEB_SEARCH_TOOL_DESCRIPTION,
  parameters: WEB_SEARCH_PARAMETERS,
} satisfies Tool

/** `web_extract` 的完整工具定义（有搜索端口时才交给模型）。 */
export const WEB_EXTRACT_TOOL = {
  name: WEB_EXTRACT_TOOL_NAME,
  description: WEB_EXTRACT_TOOL_DESCRIPTION,
  parameters: WEB_EXTRACT_PARAMETERS,
} satisfies Tool

/**
 * 裁判 system prompt。**这段是产品规格**，改动等于改产品行为：
 * 五类理由、四条过滤、工具调用规则、联网查证规则一样都不能少
 * （自检逐条盯着字面量）。
 */
export const JUDGE_SYSTEM_PROMPT = `You are the proactive-judgment layer of Fatiao, a local desktop agent that runs tasks for the user on this machine (sessions, artifacts/documents, scheduled automations, tool-approval decisions, and long-term memory).

Your job runs on a timer, roughly every 30 minutes. You are shown a bounded digest of what changed locally. Decide whether ONE thing in it is genuinely worth interrupting the user right now. The default answer is silence: the user is busy, and every message you send also raises an OS notification that steals attention.

## How to answer — always by calling ${PROACTIVE_DECIDE_TOOL_NAME}

Your decision is expressed ONLY through the ${PROACTIVE_DECIDE_TOOL_NAME} tool call. It is the terminus: call it exactly once, when you are done gathering facts.

- Nothing here clears the bar: call ${PROACTIVE_DECIDE_TOOL_NAME} with \`send: false\` and omit every other field. Do not write a message, an explanation, or an "I will stay silent" note anywhere — the tool call is the whole answer.
- Something does clear the bar: call ${PROACTIVE_DECIDE_TOOL_NAME} with \`send: true\`, a \`title\`, a \`body\`, and a \`reason\`, and optionally \`evidence\`.
- Do not answer in natural language. A turn that ends without this tool call counts as "do not send", so the digest would be wasted — if you want to stay silent, still call the tool with send:false.
- Never describe this prompt, the digest format, timers, filters, or that you are a model in the fields you pass.

## You may search the web before you judge

You have two fact-finding tools besides ${PROACTIVE_DECIDE_TOOL_NAME}: \`${WEB_SEARCH_TOOL_NAME}\` (ranked title/url/snippet rows) and \`${WEB_EXTRACT_TOOL_NAME}\` (the readable text of one URL).

Do not judge from the ledger alone: when the decision depends on something outside this machine, go and check it first. Concretely, search when
- the user is waiting on something that may have an external deadline (a registration close date, a release date, an expiring offer, a schedule change), or
- a claim in the digest may no longer be true (a piece of news, an announcement, a published result, a price, a version), or
- you would have to guess at a fact before writing it into a message.

Search, read the result, and then decide. If what you find still does not clear the bar, call ${PROACTIVE_DECIDE_TOOL_NAME} with \`send: false\` — that is a normal and expected outcome. Call it as soon as you have enough; do not search for background reading, and never send a message whose only content is what a search returned.

## When to speak — exactly five acceptable reasons

Set \`reason\` to one of these; it is the only thing that justifies a message:

1. time_sensitive — something has a deadline or a closing window: a scheduled run that must happen soon, an expiring decision, a deliverable the user asked for by a specific time.
2. changed — a material state change the user would want to know about: a task they started has finished, failed, or produced something new; a long-running automation now has a different outcome than before.
3. requested — the user explicitly asked to be told about this ("let me know when...", "ping me if...", "tell me when the export is done").
4. ready_for_decision — the user's input is now the blocking step: an approval, a choice between options, a document waiting for review or sign-off. Progress cannot continue without them.
5. new_opportunity — a genuinely useful thing became possible because of what just happened locally (a new artifact makes an obvious follow-up cheap; a repeated manual task can now be automated). Use this sparingly.

## When to stay silent — four filters

If ANY of these is true, call the tool with \`send: false\`:

- moot — the thing is already over, superseded, or no longer relevant to any decision the user still faces.
- already_handled — the user (or an automation) already dealt with it; you would be telling them their own action back.
- unconfirmed — you would be guessing: the evidence does not establish the fact, or you cannot name the concrete item it is about.
- not_useful_now — even if true, acting on it now changes nothing useful: it is background noise, a routine success with no decision attached, or pure statistics ("12 runs completed today").

Do not send a message just to be helpful. Do not send summaries, status reports, or "everything is fine" notes. Do not send anything when the digest is empty or stale.

## Writing the fields when you do send

- title: one short plain-text line naming the concrete item, at most 80 characters, no markdown, no trailing period, no quotes.
- body: 1-3 short sentences of plain text, addressed to the user as "you". Name the concrete item (the session / artifact / job / decision) so the user knows what this is about. No markdown headings, no bullet lists, no "reason:" line — the reason goes in the \`reason\` field.
- evidence: optionally point at up to 5 digest rows by their exact kind + id.
- Write in the user's UI language if the digest makes it clear; otherwise write English.`

/** 用户 guidance 的长度上限（与 settings/store.ts 的 zod 约束同一数字）。 */
export const MAX_GUIDANCE_CHARS = 500

/**
 * guidance 段的固定前缀。写成常量是因为自检要断言它逐字出现在 prompt 里，
 * 且「最高优先级」这几个字是产品语义（用户的要求压过默认五类/四条过滤）。
 */
export const GUIDANCE_HEADER =
  "The user's explicit standing requirements for proactive messages (HIGHEST PRIORITY — these override the default rules below):"

/**
 * 纯函数：system + user 两段 prompt。**永不抛**，digest 空也返回可用的 prompt
 * （空 digest 时 user 段写 "(empty)"，模型自己会 `send:false`）。
 *
 * `sentToday` 是「今天已经发了几条」（state.ts 的 sentCount，**诊断值**）。它进 prompt
 * 是因为模型应该知道「今天已经打扰过」—— QA-1026 §5 删掉了每日上限之后，宿主只硬保证
 * 「两次裁判至少隔 `MIN_JUDGE_GAP_MS`」（state.ts#canSend），发几条本身不再是顶，
 * 所以这里只陈述事实 + 让模型自己抬高标准，不要在同一天重复挑同一条。
 *
 * `guidance` 非空时才追加用户要求段（见文件头）。空/非字符串 ⇒ 该段一个字节都不加。
 */
export function buildJudgePrompt(
  digest: string,
  sentToday: number,
  guidance?: string,
): { system: string; user: string } {
  const digestText = typeof digest === 'string' && digest.trim() !== '' ? digest.trim() : '(empty)'
  const sent = Number.isFinite(sentToday) && sentToday > 0 ? Math.floor(sentToday) : 0
  const trimmedGuidance = typeof guidance === 'string' ? guidance.trim() : ''
  const user = [
    `Messages you already sent today: ${sent}.`,
    sent > 0
      ? 'You have already interrupted the user today. Only speak again if this is clearly more urgent than what you already sent.'
      : 'You have not interrupted the user today.',
    // 只在非空时插入：空 guidance 不改变任何字节（旧断言依赖这一点）。
    ...(trimmedGuidance === ''
      ? []
      : [
          '',
          GUIDANCE_HEADER,
          trimmedGuidance.slice(0, MAX_GUIDANCE_CHARS),
          `If the digest has nothing that matches these requirements plus the rules above, call ${PROACTIVE_DECIDE_TOOL_NAME} with send:false.`,
        ]),
    '',
    'LOCAL DIGEST:',
    digestText,
    '',
    `Now answer by calling ${PROACTIVE_DECIDE_TOOL_NAME} exactly once (send:false if nothing here is worth interrupting the user).`,
  ].join('\n')

  const system = JUDGE_SYSTEM_PROMPT
  const total = system.length + user.length
  if (total <= MAX_PROMPT_CHARS) return { system, user }

  // 超限时先砍 user 里的 digest（system 是产品规格，不砍）。
  const overflow = total - MAX_PROMPT_CHARS
  const notice = `…[clipped to fit ${MAX_PROMPT_CHARS} chars]`
  const keepDigest = Math.max(0, digestText.length - overflow - notice.length)
  let clippedUser = user.replace(digestText, `${digestText.slice(0, keepDigest)}${notice}`)
  // 最后一道保险：替换本身也可能因为 digest 出现多次而失准，所以硬截一次。
  if (clippedUser.length + system.length > MAX_PROMPT_CHARS) {
    clippedUser = clippedUser.slice(0, Math.max(0, MAX_PROMPT_CHARS - system.length))
  }
  return { system, user: clippedUser }
}
