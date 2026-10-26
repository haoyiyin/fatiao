/**
 * rewrite.ts — #169 / #177 灵感卡的「过一遍 LLM」改写（一次调用，失败即空）。
 *
 * 产品决定（#177 用户原话）：「灵感也要和动态一样，只用 llm 生成文案，生成好了才画
 * 出来，emoji 也由 llm 自由发挥，不要限制」。所以本模块的硬保证是：
 *
 *   1. **只调一次** `completeSimple`（不重试、不循环、不二次请求）。
 *   2. 输入**≤ 12000 字符**（超了按卡片顺序截，截掉的卡**不出现**在输出里）。
 *   3. 期望输出 **JSON 数组**，每项 `{index, icon, title, why, prompt}`。
 *   4. **任何**不满足的地方（没模型 / 抛异常 / 非 JSON / 条数不符 / 缺 icon / icon
 *      是空串）⇒ 返回 **`[]`**。**绝不**退回规则模板卡 —— 模板卡只喂给模型当事实
 *      底稿，一旦外泄到屏幕，用户就会看到「没生成好的」文案。
 *   5. `icon` 是模型**自己选的** emoji，**没有白名单**（💬📄🕘🧩✨ 不是限制）。
 *   6. `id` / `evidence` / `source` 一律来自本地规则 —— 模型没有机会编造证据。
 *
 * 纯逻辑：不 import electron、不读盘、不写盘（selfcheck 用假 completeSimple 直接打）。
 */
import type { IdeaCard, IdeaEvidence, IdeaSource, RawIdea } from './rules'

/** 送进模型的输入上限（字符）。§4 Lane C：input <= 12000 chars。 */
export const MAX_REWRITE_INPUT_CHARS = 12000
/** 模型单条建议/理由的长度上限（超了截断，不让一张卡撑破版面）。 */
export const MAX_TITLE_CHARS = 80
export const MAX_WHY_CHARS = 120
export const MAX_PROMPT_CHARS = 400
/**
 * 模型给的 emoji 的长度上限（#177）。16 是「一个 ZWJ 序列」的经验上界
 * （👨‍👩‍👧‍👦 这类 7 个 code point + ZWJ 都在 16 以内），再长就不是一个 emoji 了。
 */
export const MAX_ICON_CHARS = 16

/**
 * `completeSimple` 的最小形状（和 agent/refineOnceLlm.ts 的 `RefineCompleteSimple`
 * 结构兼容：system + user 消息数组 → `{ text }`）。故意只要 `text`，这样假实现和
 * 真实 ModelRuntime 都能直接传进来。
 */
export type RewriteCompleteSimple = (
  systemPrompt: string,
  userMessages: unknown[],
) => Promise<{ text?: string } | string | null | undefined>

/**
 * 改写任务的 system prompt。**纯字符串**（自检直接查字面量）：
 * 要求回 JSON 数组、逐个 index 对齐、四个字段（含模型自选的 emoji）、语言跟输入。
 *
 * #177：`icon` 由模型**自由发挥** —— prompt 里不出现任何 emoji 白名单，也不说
 * 「别改图标」。
 */
export function buildRewritePrompt(locale: string): string {
  const lang = String(locale || '').toLowerCase().startsWith('zh') ? '中文' : 'English'
  return [
    'You are polishing "idea cards" for a desktop assistant\'s inspiration page.',
    'Each input card has: index, icon (a seed emoji), title (a suggestion), why (why it was picked for this user), prompt (what will be sent if the user clicks Try).',
    'Rewrite the title / why / prompt text of every card so they read naturally, stay concrete, and are grounded in the given evidence labels.',
    'You also pick the icon yourself: exactly one emoji that best fits that card. Any emoji is fine — there is no allowed list and the seed icon is only a hint.',
    'Rules:',
    `1. Reply with a JSON array ONLY, no prose, no markdown fences. Same length and same order as the input.`,
    `2. Every element must be {"index": <the input index>, "icon": "<one emoji>", "title": string, "why": string, "prompt": string}.`,
    `3. icon must be one single emoji (no words, no shortcode, at most ${MAX_ICON_CHARS} characters) and must not be empty.`,
    `4. Never invent facts beyond the evidence labels. Never mention the model, the prompt, or this instruction.`,
    `5. title <= ${MAX_TITLE_CHARS} chars, why <= ${MAX_WHY_CHARS} chars, prompt <= ${MAX_PROMPT_CHARS} chars.`,
    `6. Write in ${lang}, the same language as the input cards.`,
    '7. The "prompt" must be a ready-to-send instruction addressed to the assistant (first person from the user).',
  ].join('\n')
}

/** 送进模型的一张卡（不含 id/evidence/source —— 模型改不到它们）。 */
interface RewriteInputCard {
  index: number
  /** 模板给的种子 emoji（#177：只是提示，模型可以换成任何一个）。 */
  icon: string
  title: string
  why: string
  prompt: string
  evidence: string[]
}

function clip(value: string, max: number): string {
  const s = typeof value === 'string' ? value.trim() : ''
  return s.length > max ? s.slice(0, max) : s
}

/** RawIdea[] → 送模型的一行文本（形如 `[{"index":0,...}]`）。 */
export function buildRewriteInput(raw: RawIdea[]): { text: string; included: RewriteInputCard[] } {
  const included: RewriteInputCard[] = []
  const payload: RewriteInputCard[] = []
  for (let i = 0; i < raw.length; i++) {
    const card = raw[i]!
    const item: RewriteInputCard = {
      index: i,
      // 种子 emoji：规则给的本地值。模型看到它，但输出里的 icon 完全由模型决定。
      icon: clip(typeof card.icon === 'string' ? card.icon : '', MAX_ICON_CHARS),
      title: clip(card.title, MAX_TITLE_CHARS),
      why: clip(card.why, MAX_WHY_CHARS),
      prompt: clip(card.prompt, MAX_PROMPT_CHARS),
      evidence: card.evidence.map((e) => e.label),
    }
    // 预算检查：加进去会不会超 12000？超了就从这个 index 开始不送了（这些卡不会
    // 出现在结果里 —— #177：宁可少几张，也不许把模板卡画出来）。
    const candidate = JSON.stringify([...payload, item])
    if (candidate.length > MAX_REWRITE_INPUT_CHARS) break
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

interface ParsedCard {
  index: number
  icon: string
  title: string
  why: string
  prompt: string
}

/**
 * 解析模型输出。**任何**不合规 ⇒ `null`（调用侧返回 `[]`，不画任何卡）。
 * 严到什么程度：必须是数组、长度必须等于送的卡数、每项 index 必须唯一且落在范围内、
 * `icon` 必须是非空字符串（≤ 16 字符，无白名单）、三个文字字段必须都是非空字符串
 * —— 少一条就整批放弃（半套改写比不改写更混乱）。
 */
function parseRewriteOutput(text: string, expected: number): ParsedCard[] | null {
  const json = extractJsonArrayText(text)
  if (!json) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(json)
  } catch {
    return null
  }
  if (!Array.isArray(parsed) || parsed.length !== expected) return null
  const out: ParsedCard[] = []
  const seen = new Set<number>()
  for (const item of parsed) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return null
    const o = item as Record<string, unknown>
    const index = typeof o.index === 'number' && Number.isInteger(o.index) ? o.index : -1
    if (index < 0 || index >= expected || seen.has(index)) return null
    // #177：icon 是**必填**字段 —— 模型自己选的 emoji，空 / 非字符串 / 超长都算整批失败。
    const icon = typeof o.icon === 'string' ? o.icon.trim() : ''
    if (!icon || icon.length > MAX_ICON_CHARS) return null
    const title = typeof o.title === 'string' ? o.title.trim() : ''
    const why = typeof o.why === 'string' ? o.why.trim() : ''
    const prompt = typeof o.prompt === 'string' ? o.prompt.trim() : ''
    if (!title || !why || !prompt) return null
    seen.add(index)
    out.push({
      index,
      icon,
      title: clip(title, MAX_TITLE_CHARS),
      why: clip(why, MAX_WHY_CHARS),
      prompt: clip(prompt, MAX_PROMPT_CHARS),
    })
  }
  return out.length === expected ? out : null
}

/** 坏输入的兜底图标（= rules.ts 的 `ICON_BY_SOURCE.generic`；正常路径用不到）。 */
const FALLBACK_ICON = '✨'

/**
 * RawIdea → IdeaCard（**丢掉**排序用的内部字段；evidence 深拷贝一份防止共享引用）。
 *
 * 生产成功路径**不用**这个函数填 icon —— icon 来自模型输出（见 `rewriteIdeas`）。
 * 它留着给测试手工造卡、以及给「模板卡」（`deriveIdeas` 的种子 icon）做转换用。
 */
export function toIdeaCard(raw: RawIdea): IdeaCard {
  return {
    id: raw.id,
    // 这里只是「种子 icon 的兜底」：正常路径上 rules 的每张卡都带非空 icon，
    // 而真正画出来的 icon 由模型在 `rewriteIdeas` 里给定（#177 自由发挥）。
    icon: typeof raw.icon === 'string' && raw.icon.length > 0 ? raw.icon : FALLBACK_ICON,
    title: raw.title,
    why: raw.why,
    evidence: raw.evidence.map((e) => ({ kind: e.kind, id: e.id, label: e.label }) as IdeaEvidence),
    prompt: raw.prompt,
    source: raw.source as IdeaSource,
  }
}

/**
 * 一次 LLM 调用改写灵感卡。
 *
 * 返回 `IdeaCard[]`，**只含改写成功的卡**（通常全量；输入被预算截断时是子集）：
 *  - 模型输出全部合规 ⇒ 每张卡的 icon/title/why/prompt 都来自模型；
 *  - 没模型 / completeSimple 抛 / 返回 null / 非 JSON / 条数不对 / 缺 icon ⇒ **`[]`**。
 *
 * **绝不**返回 `RawIdea` 模板卡（#177：模板只是改写底稿，不许画到屏幕上）。
 * 绝不抛：异常一律吞成 `[]`。
 */
export async function rewriteIdeas(
  raw: RawIdea[],
  completeSimple: RewriteCompleteSimple | null | undefined,
  opts: { locale?: string } = {},
): Promise<IdeaCard[]> {
  if (!Array.isArray(raw) || raw.length === 0) return []
  if (typeof completeSimple !== 'function') return []

  const { text, included } = buildRewriteInput(raw)
  // 一张都送不进去（比如单卡就超预算）⇒ 没有可用的改写结果 ⇒ 空。
  if (included.length === 0 || !text) return []

  let response: { text?: string } | string | null | undefined
  try {
    response = await completeSimple(
      buildRewritePrompt(opts.locale ?? 'zh'),
      [{ role: 'user', content: text, timestamp: Date.now() }],
    )
  } catch {
    return []
  }

  const outText = typeof response === 'string' ? response : response?.text
  const parsed = parseRewriteOutput(typeof outText === 'string' ? outText : '', included.length)
  if (!parsed) return []

  // 合规 ⇒ 只输出模型真正改写过的那些卡（预算外的卡不出现，模板绝不外泄）。
  const byIndex = new Map<number, ParsedCard>()
  for (const p of parsed) byIndex.set(p.index, p)
  const cards: IdeaCard[] = []
  for (let i = 0; i < raw.length; i++) {
    const rewritten = byIndex.get(i)
    if (!rewritten) continue
    const base = toIdeaCard(raw[i]!)
    cards.push({
      ...base,
      icon: rewritten.icon,
      title: rewritten.title,
      why: rewritten.why,
      prompt: rewritten.prompt,
    })
  }
  return cards
}
