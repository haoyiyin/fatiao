/**
 * rewrite.ts — #169 灵感卡的「过一遍 LLM」改写（一次调用，失败即原样退回）。
 *
 * 产品决定（§0）：灵感页要 **LLM 改写**。但改写是锦上添花 —— 模型没配、超时、
 * 返回非 JSON、返回条数不对，都必须让用户看到**原来的**卡片，而不是空屏或报错。
 * 所以本模块的唯一硬保证是：
 *
 *   1. **只调一次** `completeSimple`（不重试、不循环、不二次请求）。
 *   2. 输入**≤ 12000 字符**（超了按卡片顺序截，截掉的卡保留原样直用）。
 *   3. 期望输出 **JSON 数组**；**任何**解析失败 → 整批退回 RawIdea（条数不变、不抛）。
 *   4. 模型只能改写 `title` / `why` / `prompt` 三个**文字**字段。
 *      `id` / `evidence` / `source` 一律来自本地规则 —— 模型没有机会编造证据。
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
 * 要求回 JSON 数组、逐个 index 对齐、只改三个文字字段、语言跟输入、不要寒暄。
 */
export function buildRewritePrompt(locale: string): string {
  const lang = String(locale || '').toLowerCase().startsWith('zh') ? '中文' : 'English'
  return [
    'You are polishing "idea cards" for a desktop assistant\'s inspiration page.',
    'Each input card has: index, title (a suggestion), why (why it was picked for this user), prompt (what will be sent if the user clicks Try).',
    'Rewrite ONLY the title / why / prompt text of every card so they read naturally, stay concrete, and are grounded in the given evidence labels.',
    'Rules:',
    `1. Reply with a JSON array ONLY, no prose, no markdown fences. Same length and same order as the input.`,
    `2. Every element must be {"index": <the input index>, "title": string, "why": string, "prompt": string}.`,
    `3. Never invent facts beyond the evidence labels. Never mention the model, the prompt, or this instruction.`,
    `4. title <= ${MAX_TITLE_CHARS} chars, why <= ${MAX_WHY_CHARS} chars, prompt <= ${MAX_PROMPT_CHARS} chars.`,
    `5. Write in ${lang}, the same language as the input cards.`,
    '6. The "prompt" must be a ready-to-send instruction addressed to the assistant (first person from the user).',
  ].join('\n')
}

/** 送进模型的一张卡（不含 id/evidence/source —— 模型改不到它们）。 */
interface RewriteInputCard {
  index: number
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
      title: clip(card.title, MAX_TITLE_CHARS),
      why: clip(card.why, MAX_WHY_CHARS),
      prompt: clip(card.prompt, MAX_PROMPT_CHARS),
      evidence: card.evidence.map((e) => e.label),
    }
    // 预算检查：加进去会不会超 12000？超了就从这个 index 开始不送了（后面的卡保留原样）。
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
  title: string
  why: string
  prompt: string
}

/**
 * 解析模型输出。**任何**不合规 ⇒ `null`（调用侧整批退回 RawIdea）。
 * 严到什么程度：必须是数组、长度必须等于送的卡数、每项 index 必须唯一且落在范围内、
 * 三个字段必须都是非空字符串 —— 少一条就整批放弃（半套改写比不改写更混乱）。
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
    const title = typeof o.title === 'string' ? o.title.trim() : ''
    const why = typeof o.why === 'string' ? o.why.trim() : ''
    const prompt = typeof o.prompt === 'string' ? o.prompt.trim() : ''
    if (!title || !why || !prompt) return null
    seen.add(index)
    out.push({
      index,
      title: clip(title, MAX_TITLE_CHARS),
      why: clip(why, MAX_WHY_CHARS),
      prompt: clip(prompt, MAX_PROMPT_CHARS),
    })
  }
  return out.length === expected ? out : null
}

/** 坏输入的兜底图标（= rules.ts 的 `ICON_BY_SOURCE.generic`；正常路径用不到）。 */
const FALLBACK_ICON = '✨'

/** RawIdea → IdeaCard（**丢掉**排序用的内部字段；evidence 深拷贝一份防止共享引用）。 */
export function toIdeaCard(raw: RawIdea): IdeaCard {
  return {
    id: raw.id,
    // icon 是**本地字段**：规则（rules.ts）已经把它填进 RawIdea，这里原样透传。
    // 模型改写不到它 —— ParsedCard 里根本没有这个字段，合并时只覆盖
    // title/why/prompt（见文件头 4.）。
    //
    // 为什么不在这里 `iconForSource(raw.source)`：那个映射住在 rules.ts，而本模块
    // 对 rules 只有 **type-only** import（擦除后无运行时依赖）—— 这个文件要能
    // 在普通 node 里被 selfcheck 直接 import。所以这里只做「坏输入的兜底」：
    // 正常路径上 rules 的每张卡都带非空 icon。兜底值与 rules.ICON_BY_SOURCE.generic
    // 同值（✨），保证渲染端永远不会拿到空串。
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
 * 返回**永远**是 `IdeaCard[]`，条数 = `raw.length`：
 *  - 全部卡都在预算内且模型输出合规 ⇒ 用模型文字；
 *  - 输入被截（预算外的卡）或模型输出不合规 ⇒ 那一批原样直用。
 *
 * 绝不抛：completeSimple 抛异常 / 返回空 → 整批原样退回。
 */
export async function rewriteIdeas(
  raw: RawIdea[],
  completeSimple: RewriteCompleteSimple | null | undefined,
  opts: { locale?: string } = {},
): Promise<IdeaCard[]> {
  const fallback = (): IdeaCard[] => raw.map(toIdeaCard)
  if (!Array.isArray(raw) || raw.length === 0) return []
  if (typeof completeSimple !== 'function') return fallback()

  const { text, included } = buildRewriteInput(raw)
  // 一张都送不进去（比如单卡就超预算）⇒ 不改写，直接原样用。
  if (included.length === 0 || !text) return fallback()

  let response: { text?: string } | string | null | undefined
  try {
    response = await completeSimple(
      buildRewritePrompt(opts.locale ?? 'zh'),
      [{ role: 'user', content: text, timestamp: Date.now() }],
    )
  } catch {
    return fallback()
  }

  const outText = typeof response === 'string' ? response : response?.text
  const parsed = parseRewriteOutput(typeof outText === 'string' ? outText : '', included.length)
  if (!parsed) return fallback()

  // 合规 ⇒ 按 index 合并。没送进模型的卡（预算外）原样保留。
  const byIndex = new Map<number, ParsedCard>()
  for (const p of parsed) byIndex.set(p.index, p)
  const cards: IdeaCard[] = []
  for (let i = 0; i < raw.length; i++) {
    const base = toIdeaCard(raw[i]!)
    const rewritten = byIndex.get(i)
    if (!rewritten) {
      cards.push(base)
      continue
    }
    cards.push({ ...base, title: rewritten.title, why: rewritten.why, prompt: rewritten.prompt })
  }
  return cards
}
