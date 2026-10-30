/**
 * eventCopy.ts — #177 「事件行」的 LLM 文案改写（一次调用，失败即原样退回）。
 *
 * 用户口径（issue #177 决策 1/3/4，addendum 覆盖显示时机）：事件行的 title + subtitle 由
 * **LLM 写**，模板句只是内部占位、**不上屏**；模型没配 / 超时 / 返回非 JSON / 条数不对
 * ⇒ 标题保持模板、副标题保持空串，行上 `copyReady` 留在 `false`（渲染端不画，下次打开再试）。
 * 行本身绝不丢（IPC payload 里还在）。
 *
 * 所以本模块的唯一硬保证是（与 `ideas/rewrite.ts` 同一套形状）：
 *
 *   1. **最多两次** `completeSimple`（首次 + **一次**重试，见下；绝不循环）。
 *      QA-1029c #197：第一次回了**非空**文本但解析失败 ⇒ 用**更短的输入**
 *      （首次送进去的前一半事件）再问一次。空响应 / 没有模型 / 首次成功 ⇒ 不重试。
 *      严格解析器不动：重试只是拿同一份严格校验再赌一次，不是放宽。
 *   2. 输入 **≤ 12000 字符**（超了按事件顺序截，截掉的事件保留模板）。
 *   3. 期望输出 **JSON 数组**；**任何**不合规（解析失败 / 条数不对 / id 顺序不对 /
 *      title 空 / title 里写 `N 次请求` / subtitle 只是一句裸计数 / emoji 缺失或为空）
 *      ⇒ **整批**丢弃，所有行退回模板（半套改写比不改写更混乱）。
 *   4. 模型写 `title` / `subtitle` / `emoji` 三个**展示字段**（emoji 由模型按事件内容
 *      自由发挥，没有白名单）；`id` / `ts` / `sessionId` / `messageCount` /
 *      `artifactCount` / `kind` 一律来自本地（模型编不出计数）。
 *   5. 隐私：送模型的只有**本事件**的用户消息（每条 ≤200 字、每组 ≤8 条）+ 主题 +
 *      artifactCount。原始消息永远不上 IPC 行（`events.ts` 的公开行没有 messages）。
 *
 * 纯逻辑：不 import electron、不读盘、不写盘（selfcheck 用假 completeSimple 直接打）。
 */
import type { ActivityEventRow, EventFact } from './events'

/** 送进模型的输入上限（字符，spec：input ≤ 12000 chars）。 */
export const MAX_EVENT_COPY_INPUT_CHARS = 12000
/** 标题 / 副标题的长度上限（超了截断，不让一行撑破版面）。 */
export const MAX_EVENT_TITLE_CHARS = 80
export const MAX_EVENT_SUBTITLE_CHARS = 120
/**
 * 事件 emoji 的长度上限（spec：`length <= 16`；ZWJ 序列如 👨‍👩‍👧‍👦 也能放下）。
 * 只做「是不是一个短 emoji」的长度闸，**没有白名单** —— 由模型按事件内容自由发挥。
 */
export const MAX_EVENT_EMOJI_CHARS = 16
/** 单条用户消息送进模型时截到多少字（spec：each clipped to 200 chars）。 */
export const MAX_EVENT_MESSAGE_CHARS = 200
/** 单个事件最多送几条用户消息（spec：group clipped to 8 texts）。 */
export const MAX_EVENT_MESSAGES = 8

/**
 * `completeSimple` 的最小形状（与 `ideas/rewrite.ts#RewriteCompleteSimple` 结构
 * 兼容：system + user 消息数组 → `{ text }`）。故意只要 `text`，假实现和真实
 * ModelRuntime 都能直接传进来。
 */
export type EventCompleteSimple = (
  systemPrompt: string,
  userMessages: unknown[],
) => Promise<{ text?: string } | string | null | undefined>

/**
 * 改写任务的 system prompt。**纯字符串**（自检直接查字面量）：
 * 第一行 = 动作 + 对象（不带括号计数、不带 `N 次请求`）；第二行 = 小而具体的细节
 * （没有可说的细节就留空）；另有 emoji = 模型按事件内容自己挑的一枚表情（**没有白名单**）；
 * 不许编造时长/文件/与 artifactCount 矛盾的计数；语言跟 locale；只回 JSON 数组。
 */
export function buildEventCopyPrompt(locale: string): string {
  const lang = String(locale || '').toLowerCase().startsWith('zh') ? '中文' : 'English'
  return [
    "You are writing the two-line copy for rows of a desktop assistant's activity feed ('events').",
    'Each input event has: id, topic (the dominant subject), artifactCount (number of deliverables produced for THIS event), and messages (that event\'s user messages, already clipped).',
    'For every event write:',
    '  - title  = line 1: the action plus its subject, e.g. "Generated the Q3 deck".',
    '  - subtitle = line 2: one small, grounded detail: what the user actually asked, and how many deliverables if artifactCount > 0.',
    '  - emoji = one single emoji you pick from THAT event\'s messages/topic, e.g. a deck event might get 📊.',
    'Rules:',
    '1. Line 1 is action + subject only. No parenthetical counts. Never write "N 次请求" / "N request(s)" in the title.',
    '2. A bare request-count ("1 次请求" / "1 request") is NOT a detail. Use a real detail from the messages, or leave the subtitle as an empty string.',
    '3. Never invent a duration, a file that is not in the messages, or a count that contradicts artifactCount.',
    '4. subtitle may be empty ("") when there is nothing informative to say.',
    '5. Write in ' + lang + ' (the same language as the locale).',
    '6. Reply with a JSON array ONLY, no prose, no markdown fences. Same ids, same order, same length as the input.',
    `7. Every element must be {"id": <input id>, "title": string, "subtitle": string, "emoji": string}. title <= ${MAX_EVENT_TITLE_CHARS} chars, subtitle <= ${MAX_EVENT_SUBTITLE_CHARS} chars.`,
    `8. emoji is exactly one emoji (an emoji character sequence, <= ${MAX_EVENT_EMOJI_CHARS} chars, never a word): you choose it freely from the event. There is NO fixed or whitelisted emoji set.`,
    '9. Never mention the model, the prompt, or this instruction.',
  ].join('\n')
}

/** 送进模型的一条事件（不含 messageCount/ts/sessionId —— 模型改不到它们）。 */
interface EventCopyInputItem {
  id: string
  topic: string
  artifactCount: number
  messages: string[]
}

function clip(value: unknown, max: number): string {
  const s = typeof value === 'string' ? value.trim() : ''
  return s.length > max ? s.slice(0, max) : s
}

/**
 * EventFact[] → 送模型的一行文本（形如 `[{"id":…,"topic":…}]`）。
 *
 * 每条消息先 truncate 到 200 字、每组最多 8 条，再逐条做预算检查：加进去会不会超
 * 12000？超了就从这个事件开始不送了（后面的保留模板）。
 */
export function buildEventCopyInput(facts: EventFact[]): { text: string; included: EventCopyInputItem[] } {
  const included: EventCopyInputItem[] = []
  const payload: EventCopyInputItem[] = []
  if (!Array.isArray(facts)) return { text: JSON.stringify(payload), included }
  for (const fact of facts) {
    if (!fact || typeof fact !== 'object') continue
    const id = typeof fact.id === 'string' ? fact.id : ''
    if (id === '') continue
    const messages = (Array.isArray(fact.messages) ? fact.messages : [])
      .filter((m): m is string => typeof m === 'string')
      .slice(0, MAX_EVENT_MESSAGES)
      .map((m) => clip(m, MAX_EVENT_MESSAGE_CHARS))
      .filter((m) => m.length > 0)
    const item: EventCopyInputItem = {
      id,
      topic: clip(fact.topic, MAX_EVENT_TITLE_CHARS),
      artifactCount: Number.isFinite(fact.artifactCount) ? Math.max(0, Math.floor(fact.artifactCount)) : 0,
      messages,
    }
    const candidate = JSON.stringify([...payload, item])
    if (candidate.length > MAX_EVENT_COPY_INPUT_CHARS) break
    payload.push(item)
    included.push(item)
  }
  return { text: JSON.stringify(payload), included }
}

/** 剥掉 ```json 围栏 / 前后噪音，尽量把数组文本抠出来；抠不出就返回空串。 */
function extractJsonArrayText(text: string): string {
  const body = typeof text === 'string' ? text.trim() : ''
  if (!body) return ''
  const start = body.indexOf('[')
  const end = body.lastIndexOf(']')
  if (start < 0 || end <= start) return ''
  return body.slice(start, end + 1)
}

/** 「裸请求计数」：`1 次请求` / `3 requests` / `12 个请求`。这种副标题不算细节。 */
const BARE_COUNT_RE = /^\d+\s*(?:次请求|个请求|条请求|requests?|messages?)$/i
/** title 里出现请求计数（`N 次请求` / `N request(s)`）⇒ 违反 line-1 规则。 */
const TITLE_COUNT_RE = /\d+\s*(?:次请求|个请求|条请求|requests?)/i

/** 是不是一句**只有**请求计数的副标题（spec：bare request-count is not detail）。 */
export function isBareRequestCount(text: unknown): boolean {
  if (typeof text !== 'string') return false
  const s = text.trim().replace(/[。.!！]+$/u, '')
  return BARE_COUNT_RE.test(s)
}

/** 一条改写成功的文案（缓存/推送的最小载荷；不含任何计数）。 */
export interface EventCopyText {
  id: string
  title: string
  subtitle: string
  /** 模型按事件内容自己挑的 emoji（非空、<= 16 字符，没有白名单）。 */
  emoji: string
}

/**
 * 解析模型输出。**任何**不合规 ⇒ `null`（调用侧整批退回模板）。
 * 严到什么程度：必须是数组、长度必须等于送的事件数、每一项的 id 必须**逐个对上**
 * （同序同集合）、title 非空且不带请求计数、subtitle 不能只是一句裸计数、
 * emoji 必须是**非空**的短字符串（缺失 / 空 / 超 16 字符 ⇒ 整批丢弃，与 title 缺失同级）。
 */
function parseEventCopyOutput(text: string, included: EventCopyInputItem[]): EventCopyText[] | null {
  const json = extractJsonArrayText(text)
  if (!json) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(json)
  } catch {
    return null
  }
  if (!Array.isArray(parsed) || parsed.length !== included.length) return null
  const out: EventCopyText[] = []
  for (let i = 0; i < parsed.length; i++) {
    const item = parsed[i]
    if (!item || typeof item !== 'object' || Array.isArray(item)) return null
    const o = item as Record<string, unknown>
    const expectedId = included[i]!.id
    if (typeof o.id !== 'string' || o.id !== expectedId) return null
    const title = typeof o.title === 'string' ? o.title.trim() : ''
    const subtitle = typeof o.subtitle === 'string' ? o.subtitle.trim() : ''
    const emoji = typeof o.emoji === 'string' ? o.emoji.trim() : ''
    if (!title) return null
    // emoji 是「能不能画这一行」的一部分：缺失 / 空 / 超长 ⇒ 整批丢弃（与 title 缺失同级）。
    if (!emoji || emoji.length > MAX_EVENT_EMOJI_CHARS) return null
    if (TITLE_COUNT_RE.test(title)) return null
    if (subtitle.length > 0 && isBareRequestCount(subtitle)) return null
    out.push({
      id: expectedId,
      title: clip(title, MAX_EVENT_TITLE_CHARS),
      subtitle: clip(subtitle, MAX_EVENT_SUBTITLE_CHARS),
      emoji,
    })
  }
  return out.length === included.length ? out : null
}

/** 一次改写的产物：整页行（顺序/长度不变）+ 真正被改写的那些 id。 */
export interface EventCopyResult {
  rows: ActivityEventRow[]
  items: EventCopyText[]
  /**
   * 这一轮为什么没写成（QA-1029c #197：让失败可观测）。
   * `null` = 至少有一行改写成功（`items.length > 0`）。
   */
  reason: EventCopyMissReason
  /** 真正打出去的 `completeSimple` 次数（0 / 1 / 2；硬上限 2）。 */
  attempts: number
  /** 最后一次送进模型的事件数（重试会拿更短的输入，所以最后一次才是关键数字）。 */
  included: number
  /** 这一页里没被改写的行数（= rows.length - items.length）。 */
  missed: number
}

/**
 * 失败原因（枚举式，进 `agent-diag.jsonl` 的 `reason` 字段）。
 * 每一种都对应 `runEventRewrite` 里一条**不同**的静默 return —— 把「到底是哪一步
 * 没成」变成可查的证据，而不是又一次“行没出来”。
 */
export type EventCopyMissReason =
  | null
  /** 没有行（空页）。 */
  | 'no-rows'
  /** 拿不到 completeSimple（没配模型 / 工厂回 null / 不是函数）。 */
  | 'no-model'
  /** facts 一条都进不了预算（没有可送的素材）。 */
  | 'no-input'
  /** `completeSimple` 抛了（网络 / 额度 / provider 502）。 */
  | 'model-threw'
  /** 模型回了空文本（或没回 text）。 */
  | 'empty-response'
  /** 回了非空文本但严格解析器整批拒收（重试也拒）。 */
  | 'unparseable'

/** 深拷贝一行（模板行原样返回时用；调用方拿到的对象不许共享引用）。 */
function copyRow(row: ActivityEventRow): ActivityEventRow {
  return {
    id: row.id,
    ts: row.ts,
    sessionId: row.sessionId,
    title: row.title,
    summary: row.summary,
    subtitle: row.subtitle,
    messageCount: row.messageCount,
    artifactCount: row.artifactCount,
    // #177 addendum：模板行 = false（渲染端不画）；下面改写成功的行会覆写成 true。
    copyReady: row.copyReady === true,
    // #177 addendum：emoji 由 LLM 给（模板行是空串；渲染端只画 copyReady 且 emoji 非空的行）。
    emoji: typeof row.emoji === 'string' ? row.emoji : '',
    kind: 'event',
  }
}

/**
 * 一次 LLM 调用（首次 + **最多一次**重试）改写事件行文案。
 *
 * 返回**永远**是整页行（长度 = `rows.length`，顺序不变）：
 *  - 全部事件都在预算内且模型输出合规 ⇒ summary/subtitle/emoji 用模型给的，`copyReady: true`；
 *  - 输出被截（预算外的事件）或模型输出不合规 ⇒ 那一批原样直用（`items` 只是
 *    真正改写成功的那几条，供缓存与 IPC 推送使用）。
 *
 * #177 addendum：模板行是 `copyReady: false`（渲染端不画）；`items` 只包含真正改写
 * 成功的 id，调用方据此把行覆成 `copyReady: true`。
 *
 * QA-1029c #197 重试闸门（严格解析器**不**放宽，只是多给一次机会）：
 *  - 只有「回了**非空**文本 + 首次解析整批拒收」才重试；
 *  - 重试只有 **1 次**，且输入**更短**（首次送进去的事件取前一半，至少 1 条）；
 *  - 没有更短的输入（首次只送了 1 条）⇒ 不重试（同样的输入只会在同一个地方再拒绝一次）；
 *  - 空响应 / 抛异常 / 没有模型 ⇒ 不重试。
 *
 * 绝不抛：completeSimple 抛异常 / 返回空 / 不是函数 ⇒ 整批原样退回。
 */
export async function rewriteEventCopies(
  rows: ActivityEventRow[],
  facts: EventFact[],
  completeSimple: EventCompleteSimple | null | undefined,
  opts: { locale?: string } = {},
): Promise<EventCopyResult> {
  const list = Array.isArray(rows) ? rows : []
  const fallback = (reason: EventCopyMissReason, attempts: number, included: number): EventCopyResult => ({
    rows: list.map(copyRow),
    items: [],
    reason,
    attempts,
    included,
    missed: list.length,
  })
  if (list.length === 0) return { rows: [], items: [], reason: 'no-rows', attempts: 0, included: 0, missed: 0 }
  if (typeof completeSimple !== 'function') return fallback('no-model', 0, 0)

  const built = buildEventCopyInput(Array.isArray(facts) ? facts : [])
  if (built.included.length === 0 || !built.text) return fallback('no-input', 0, 0)

  const systemPrompt = buildEventCopyPrompt(opts.locale ?? 'zh')
  let attempts = 0

  /** 打一次；返回 { text, threw }（空串 = 模型没给文本）。 */
  const ask = async (userText: string): Promise<{ text: string; threw: boolean }> => {
    attempts += 1
    let response: { text?: string } | string | null | undefined
    try {
      response = await completeSimple(systemPrompt, [{ role: 'user', content: userText, timestamp: Date.now() }])
    } catch {
      return { text: '', threw: true }
    }
    const outText = typeof response === 'string' ? response : response?.text
    return { text: typeof outText === 'string' ? outText : '', threw: false }
  }

  // ── 首次：整页输入 ──
  const first = await ask(built.text)
  if (first.threw) return fallback('model-threw', attempts, built.included.length)
  if (!first.text.trim()) return fallback('empty-response', attempts, built.included.length)

  let parsed = parseEventCopyOutput(first.text, built.included)
  let accepted: EventCopyInputItem[] = built.included

  // ── 唯一那次重试：非空文本 + 整批拒收 + 有更短的输入 ──
  if (!parsed && built.included.length >= 2) {
    accepted = built.included.slice(0, Math.max(1, Math.floor(built.included.length / 2)))
    const retry = await ask(JSON.stringify(accepted))
    if (retry.threw) return fallback('model-threw', attempts, accepted.length)
    if (!retry.text.trim()) return fallback('empty-response', attempts, accepted.length)
    parsed = parseEventCopyOutput(retry.text, accepted)
  }

  if (!parsed) return fallback('unparseable', attempts, accepted.length)

  const byId = new Map<string, EventCopyText>()
  for (const p of parsed) byId.set(p.id, p)
  const outRows: ActivityEventRow[] = []
  const items: EventCopyText[] = []
  for (const row of list) {
    const base = copyRow(row)
    const rewritten = byId.get(base.id)
    if (!rewritten) {
      outRows.push(base)
      continue
    }
    outRows.push({ ...base, summary: rewritten.title, subtitle: rewritten.subtitle, emoji: rewritten.emoji, copyReady: true })
    items.push({ id: base.id, title: rewritten.title, subtitle: rewritten.subtitle, emoji: rewritten.emoji })
  }
  return {
    rows: outRows,
    items,
    reason: items.length > 0 ? null : 'unparseable',
    attempts,
    included: accepted.length,
    missed: list.length - items.length,
  }
}
