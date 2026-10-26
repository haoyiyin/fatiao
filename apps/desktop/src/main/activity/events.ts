/**
 * events.ts — 「记录」栏的**事件级**数据源（lane D，spec §4 Lane D-3）。
 *
 * 用户口径（定稿）：记录不是「会话一行」，而是「一个事件一行」——
 *   「这几个消息都是用户要求 agent 在生成和修改幻灯片，这就是一个事件」
 * 所以本模块做的事是：把每个会话的 transcript 里的**用户消息**按时间聚成事件：
 *
 *   同一会话里，相邻的用户消息
 *     · 间隔 ≤ 15 分钟，**并且**
 *     · 共享同一主题（提取出的名词/动词集有交集）
 *   ⇒ 归为同一个事件。
 *
 * 每条事件变成一行：
 *   { id, ts, sessionId, title, summary, subtitle, messageCount, artifactCount, emoji, copyReady, kind }
 * summary 是**第一行**（模板句；#177 起由 LLM 覆盖成自然句），subtitle 是**第二行**
 * （模板 = 空串；#177 起 LLM 可能填一句细节）。计数只以**字段**形式存在，模板句里
 * 不再出现 `（12 次请求，产出 3 份产物）` —— 那是 #177 之前的旧形状。
 * 渲染端只排版、不重新实现一份文案（同 approvalCopy.ts 的分工）。
 *
 * #177 addendum：行上多一个 `copyReady: boolean`。模板行恒为 `false`（渲染端**不画**，
 * 等 LLM 文案就绪），缓存命中 / 改写成功的行是 `true`。行上还有 `emoji: string`：
 * 模板行是 `''`，只有 LLM 会给（渲染端左列 20px 裸 emoji）。
 *
 * 三条硬约束：
 *  1. **只读**：transcript 走 session/store.ts 的索引 + sessionLayout.ts 的目录解析，
 *     只 `readFileSync`，不写任何文件、不动任何 store。
 *  2. **绝不抛**：dataRoot 没初始化 / 索引坏掉 / transcript 半行 JSON / 文件读不了
 *     ⇒ 那一路退化成空；单条坏消息跳过。活动页宁可少一行，也不能白屏。
 *  3. **不 import electron**：纯 node，`events.selfcheck.mjs` 直接打。
 *
 * 已删除的会话（isSessionDeleted）**整条跳过**：墓碑会话的 transcript 即使还在盘上
 * 也不许回到记录里（删除是终局）。
 */
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { isSessionDeleted, listIndexEntries, resolveSessionAbsolutePath } from '../session/store'
import { resolveTranscriptDir } from '../session/sessionLayout'
import { listArtifactMeta } from '../artifact/store'

/** 同一事件内相邻用户消息的最大间隔（spec：≤15 分钟）。 */
export const EVENT_GAP_MS = 15 * 60 * 1000
/** 默认条数（一屏够用）。 */
export const EVENTS_DEFAULT_LIMIT = 100
/** 上限（IPC 那条 zod 也是 200）。 */
export const EVENTS_MAX_LIMIT = 200
/** 最多扫多少个最近会话（transcript 是逐会话一次 IO，不能把上千条全读进来）。 */
export const EVENTS_SCAN_SESSIONS = 60

/** 「记录」栏的一行（spec §4 Lane D-3 的字段，逐条照抄）。 */
export interface ActivityEventRow {
  id: string
  /** 事件的**最后**一条用户消息时刻（排序/显示都用它）。 */
  ts: number
  sessionId: string
  /** 事件的dominant topic（提取出的短语）；拿不到时退回会话标题，再拿不到就是空串。 */
  title: string
  /** 第一行：成品句子（模板 zh/en 由入参 locale 决定；#177 起 LLM 可以覆盖）。 */
  summary: string
  /**
   * 第二行：小而具体的细节。模板句恒为 `''`（渲染端 `subtitle.length > 0` 才画第二行），
   * 只有 #177 的 LLM 改写会填它。
   */
  subtitle: string
  /** 这个事件里用户发了几条消息（只在字段里，模板句不再写「12 次请求」）。 */
  messageCount: number
  /** 这个事件窗口内产出了几份产物（「产出 3 份产物」）。 */
  artifactCount: number
  /**
   * #177 addendum：这一行的 emoji（LLM 按事件内容自己挑的一枚表情，没有白名单）。
   *  - 模板行（`buildEventPage`）= `''`：本地不猜 emoji，等 LLM 给；
   *  - 缓存命中 / 后台改写成功 = 模型给的那枚（非空、≤16 字符）；渲染端只画
   *    `copyReady === true` **且** `emoji` 非空的行（左列 20px 裸 emoji）。
   */
  emoji: string
  /**
   * #177：这一行的 LLM 文案是否已经就绪。
   *  - 模板行（`buildEventPage`）= `false`：渲染端**不画**它；
   *  - 缓存指纹命中（`activityIpc` 覆盖）= `true`；
   *  - 后台改写成功（`eventCopy` / `activity:events-updated` 推送）= `true`。
   * 原生布尔，永远是 `true` / `false`，不是 `'true'` 字符串。
   */
  copyReady: boolean
  kind: 'event'
}

/** transcript 里的一条用户消息（内部形状）。 */
export interface UserMessage {
  ts: number
  text: string
}

/** 一个尚未成句的事件分组。 */
export interface EventGroup {
  startTs: number
  endTs: number
  texts: string[]
}

export type EventLocale = 'zh' | 'en'

// ── 词表（纯数据，不依赖任何 NLP 依赖）────────────────────────────────────────

/** 动作动词：句子里的谓语（「生成并修改」）。顺序 = 句子里出现的顺序。 */
const ZH_VERBS: { word: string; en: string }[] = [
  { word: '生成', en: 'generate' },
  { word: '制作', en: 'make' },
  { word: '创建', en: 'create' },
  { word: '新建', en: 'create' },
  { word: '编写', en: 'write' },
  { word: '写', en: 'write' },
  { word: '修改', en: 'edit' },
  { word: '改', en: 'revise' },
  { word: '润色', en: 'polish' },
  { word: '优化', en: 'improve' },
  { word: '修复', en: 'fix' },
  { word: '排版', en: 'lay out' },
  { word: '整理', en: 'organize' },
  { word: '转换', en: 'convert' },
  { word: '导出', en: 'export' },
  { word: '导入', en: 'import' },
  { word: '上传', en: 'upload' },
  { word: '下载', en: 'download' },
  { word: '合并', en: 'merge' },
  { word: '拆分', en: 'split' },
  { word: '翻译', en: 'translate' },
  { word: '分析', en: 'analyze' },
  { word: '总结', en: 'summarize' },
  { word: '汇总', en: 'summarize' },
  { word: '讲解', en: 'explain' },
  { word: '检查', en: 'check' },
  { word: '测试', en: 'test' },
  { word: '安装', en: 'install' },
  { word: '部署', en: 'deploy' },
  { word: '删除', en: 'delete' },
  { word: '打开', en: 'open' },
  { word: '渲染', en: 'render' },
  { word: '画', en: 'draw' },
  { word: '做', en: 'make' },
]

/** 只做分句/连接、没有信息量的字：任何一个 n-gram 含它就不当关键词。 */
const STOP_CHARS = new Set(
  '的了着过吗呢吧啊呀哦嗯这那你我他她它请帮给对从到把被让要使需要想可以能会就都也还很太更最再又才只否没不要是有在和与及或但而且所以如果然后现在还有一个个页份条点些么怎样什么如何为以于其之地得地是在'.split(
    '',
  ),
)

/** 高频停用词（2 字以上，避免把「我们」「这个」当主题）。 */
const STOP_WORDS = new Set([
  '我们',
  '你们',
  '他们',
  '这个',
  '那个',
  '这些',
  '那些',
  '一下',
  '一点',
  '东西',
  '内容',
  '任务',
  '问题',
  '帮我',
  '请问',
  '麻烦',
  '谢谢',
  '然后',
  '现在',
  '已经',
  '可以',
  '需要',
  '没有',
  '不是',
  '还是',
  '就是',
  '因为',
  '所以',
  '但是',
  '如果',
  '时候',
  '这样',
  '那样',
  '怎么',
  '什么',
  '如何',
  '一个',
  '一些',
])

/** 拉丁词里没信息量的（ISO 语言名 / 常见指令词），不参与主题判定之外的影响很小。 */
const STOP_LATIN = new Set(['the', 'and', 'for', 'with', 'this', 'that', 'you', 'please', 'make', 'use'])

const CJK_RUN_RE = /[\u4e00-\u9fff]+/g
const LATIN_WORD_RE = /[A-Za-z][A-Za-z0-9._-]*/g
/** 「看起来像文件名」的拉丁 token 本体（`report.docx` / `Q3.xlsx`）：扩展名 1..8 个词字符且以字母开头。 */
const FILE_NAME_BODY = '[A-Za-z0-9][A-Za-z0-9._-]*\\.[A-Za-z][A-Za-z0-9]{0,7}'
/**
 * 扫描用：先按「拉丁 token」切（不带尾部约束，所以是线性的），再逐 token 做整串判定。
 * 不用「一次到位的文件名正则」——`[A-Za-z0-9._-]*\.` 在长串无句点的文本上会灾难性回溯
 * （20 万个 x 实测 36 秒，活动页会卡死）。每次现建一个，不共享 lastIndex。
 */
const latinScanRe = (): RegExp => /[A-Za-z0-9][A-Za-z0-9._-]*/g
/** 单个 token 的最大长度：超过它肯定不是文件名，不必跑正则。 */
const FILE_NAME_MAX_LEN = 64
/** 整串判定用（非 global，不给 lastIndex 留状态）。 */
const FILE_NAME_EXACT_RE = new RegExp(`^(?:${FILE_NAME_BODY})$`)
/** 形似文件名、但其实是缩写/噪音的 token（不当主题）。 */
const NOT_FILE_NAMES = new Set(['e.g', 'i.e', 'u.s', 'a.m', 'p.m'])

/**
 * 名词后缀：命中任一段就认为这个候选是「名词短语」，即便首字是动词字也保留。
 * 依据 brief R3 (b) 的后缀表（文件/封面/表格/幻灯/文档/演示/报告/页面/图片…）。
 */
const NOUN_SUFFIXES: readonly string[] = [
  '文件',
  '封面',
  '表格',
  '幻灯',
  '文档',
  '演示',
  '报告',
  '页面',
  '图片',
  '文稿',
  '图表',
  '方案',
  '清单',
  '预算',
  '数据',
  '邮件',
  '代码',
  '视频',
  '音频',
  '网页',
  '网站',
  '目录',
  '草稿',
  '文案',
  '报表',
  '财务',
  '纪要',
  '合同',
]

/**
 * 动词首字：从 ZH_VERBS 的首字派生，再补几个口语里单字就成谓语的（装/跑/弄…）。
 * 用途见 brief R3 (b)：首字是动词字、且不带名词后缀的候选 = 谓语碎片（「装依赖」），丢掉。
 */
const VERB_LEAD_CHARS = new Set<string>([
  ...ZH_VERBS.map((v) => v.word[0]),
  ...'装跑弄搞'.split(''),
])

function asText(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

/** n-gram 里有没有停用字（有一个就不算关键词）。 */
function hasStopChar(token: string): boolean {
  for (const ch of token) if (STOP_CHARS.has(ch)) return true
  return false
}

/**
 * 抽取「名词/动词集」：拉丁词 + 中文 run 的 2..4-gram。
 * 纯字符串处理、确定性、不抛（脏输入 = 空集）。
 */
export function extractKeywords(text: unknown): string[] {
  const raw = asText(text).toLowerCase()
  if (!raw) return []
  const out = new Set<string>()
  for (const m of raw.matchAll(LATIN_WORD_RE)) {
    const w = m[0]
    if (w.length >= 2 && !STOP_LATIN.has(w)) out.add(w)
  }
  for (const m of raw.matchAll(CJK_RUN_RE)) {
    const run = m[0]
    for (let n = 2; n <= 4; n++) {
      for (let i = 0; i + n <= run.length; i++) {
        const token = run.slice(i, i + n)
        if (hasStopChar(token)) continue
        if (STOP_WORDS.has(token)) continue
        out.add(token)
      }
    }
    // 短 run（2..4 字，如「幻灯片」「周报」）本身就是词，整段也算一个。
    if (run.length >= 2 && run.length <= 4 && !hasStopChar(run) && !STOP_WORDS.has(run)) out.add(run)
  }
  return [...out]
}

/** 语料里出现过的动作动词（按首次出现顺序，最多 3 个）。 */
export function extractVerbs(texts: readonly string[]): { word: string; en: string }[] {
  const joined = texts.join('\n')
  const hits: { word: string; en: string }[] = []
  for (const v of ZH_VERBS) {
    if (!joined.includes(v.word)) continue
    // 「做」是「制作/做一套」的泛化动词：已经有更具体的动词时就不再叠一个。
    if (v.word === '做' && hits.length > 0) continue
    // 已经被某个更长的动词覆盖（编写 ⊃ 写、修改 ⊃ 改）就不再叠一个短词。
    if (hits.some((h) => h.word.includes(v.word))) continue
    if (hits.some((h) => h.word === v.word)) continue
    hits.push(v)
    if (hits.length >= 3) break
  }
  return hits
}

/** 去掉开头的动词：主题里不该出现「修改演示文稿」这种谓语。 */
function trimLeadingVerb(token: string): string {
  let out = token
  for (let guard = 0; guard < 4; guard++) {
    const hit = ZH_VERBS.find((v) => out.startsWith(v.word) && out.length > v.word.length)
    if (!hit) break
    out = out.slice(hit.word.length)
  }
  return out
}

/** 这个 token 是不是「动词字开头 + 没有名词后缀」的谓语碎片（如「装依赖」）。 */
function isVerbFragment(token: string): boolean {
  if (token.length === 0) return false
  if (!VERB_LEAD_CHARS.has(token[0])) return false
  return !NOUN_SUFFIXES.some((suffix) => token.includes(suffix))
}

/** 「看起来像文件名的拉丁 token」判定（`report.docx`、`Q3.xlsx`）。 */
export function looksLikeFileName(token: unknown): boolean {
  const raw = asText(token).trim()
  if (raw.length < 3 || raw.length > FILE_NAME_MAX_LEN) return false
  if (!FILE_NAME_EXACT_RE.test(raw)) return false
  return !NOT_FILE_NAMES.has(raw.toLowerCase())
}

/**
 * 优先主题：文本里出现的「像文件名」的拉丁 token（brief R3 (a)）。
 * 中文句子里的文件名是最具体的「那个东西」，比任何 n-gram 都更能说明在改什么。
 * 计票口径与 n-gram 投票一致：出现次数多优先，同票取更长的，再同票取更早出现的；
 * 输出保留原始大小写（`Q3.xlsx` 不该被写成 `q3.xlsx`）。找不到 ⇒ 空串。
 */
export function extractFileTopic(texts: readonly string[]): string {
  const votes = new Map<string, { display: string; count: number; order: number }>()
  let order = 0
  for (const text of texts) {
    const raw = asText(text)
    const seen = new Set<string>()
    for (const m of raw.matchAll(latinScanRe())) {
      const token = m[0]
      if (!looksLikeFileName(token)) continue
      const key = token.toLowerCase()
      if (seen.has(key)) continue
      seen.add(key)
      const hit = votes.get(key)
      if (hit) hit.count += 1
      else votes.set(key, { display: token, count: 1, order: order++ })
    }
  }
  let best = ''
  let bestCount = 0
  let bestOrder = Number.POSITIVE_INFINITY
  for (const { display, count, order: ord } of votes.values()) {
    if (count > bestCount || (count === bestCount && display.length > best.length) || (count === bestCount && display.length === best.length && ord < bestOrder)) {
      best = display
      bestCount = count
      bestOrder = ord
    }
  }
  return best
}

/**
 * dominant topic：
 *  1. 先看有没有「像文件名」的拉丁 token（brief R3 (a)）——有就它。
 *  2. 否则在整组消息里做中文 n-gram 投票：出现次数最多、同分取更长、再同分取更早；
 *     候选必须不含停用字、去掉开头的动词，且不能是「动词字开头又没有名词后缀」的谓语碎片。
 *  3. 赢家 < 2 字或空 ⇒ 空串，调用侧退回会话标题（brief R3 (c)）。
 */
export function extractTopic(texts: readonly string[]): string {
  if (!Array.isArray(texts) || texts.length === 0) return ''
  const fileTopic = extractFileTopic(texts)
  if (fileTopic.length >= 2) return fileTopic

  const coverage = new Map<string, number>()
  const firstSeen = new Map<string, number>()
  let order = 0
  for (const text of texts) {
    const raw = asText(text)
    const seen = new Set<string>()
    for (const m of raw.matchAll(CJK_RUN_RE)) {
      const run = m[0]
      for (let n = 4; n >= 2; n--) {
        for (let i = 0; i + n <= run.length; i++) {
          const token = trimLeadingVerb(run.slice(i, i + n))
          if (token.length < 2 || hasStopChar(token) || STOP_WORDS.has(token)) continue
          // 谓语碎片（「装依赖」）：动词字开头且没有名词后缀，不当主题。
          if (isVerbFragment(token)) continue
          if (seen.has(token)) continue
          seen.add(token)
          coverage.set(token, (coverage.get(token) ?? 0) + 1)
          if (!firstSeen.has(token)) firstSeen.set(token, order++)
        }
      }
    }
  }
  let best = ''
  let bestCoverage = 0
  for (const [token, count] of coverage) {
    if (count > bestCoverage || (count === bestCoverage && token.length > best.length)) {
      best = token
      bestCoverage = count
    }
  }
  return best.length >= 2 ? best : ''
}

/** 相邻两条消息是否算「同一个主题」：后者和事件当前的前三个关键词有交集。 */
function sharesTopic(groupKeywords: Map<string, number>, keywords: readonly string[]): boolean {
  if (keywords.length === 0) return false
  const top = [...groupKeywords.entries()]
    .sort((a, b) => b[1] - a[1] || b[0].length - a[0].length)
    .slice(0, 3)
    .map(([token]) => token)
  for (const k of keywords) if (top.includes(k)) return true
  return false
}

/**
 * 把一条会话的用户消息聚成事件（纯函数，spec 的 15 分钟 + 主题两条规则）。
 * 入参必须已按 ts 升序（buildEventRows 保证）；这里再排一次以免调用方漏了。
 */
export function groupUserMessages(messages: readonly UserMessage[], gapMs = EVENT_GAP_MS): EventGroup[] {
  const sorted = [...messages]
    .filter((m) => m && typeof m.ts === 'number' && Number.isFinite(m.ts) && asText(m.text).trim() !== '')
    .sort((a, b) => a.ts - b.ts)
  const groups: EventGroup[] = []
  let current: EventGroup | null = null
  let keywords = new Map<string, number>()
  for (const msg of sorted) {
    const own = extractKeywords(msg.text)
    const close = current !== null && msg.ts - current.endTs <= gapMs
    if (current !== null && close && sharesTopic(keywords, own)) {
      current.endTs = msg.ts
      current.texts.push(msg.text)
    } else {
      current = { startTs: msg.ts, endTs: msg.ts, texts: [msg.text] }
      groups.push(current)
      keywords = new Map()
    }
    for (const k of own) keywords.set(k, (keywords.get(k) ?? 0) + 1)
  }
  return groups
}

// ── 成品句子（zh/en；主进程出一份，渲染端不重复实现）────────────────────────

function clip(value: string, max: number): string {
  return value.length > max ? value.slice(0, max) : value
}

/**
 * 事件 ⇒ 第一行模板句（zh 默认，en 供非 zh 界面兜底）。
 *
 * #177 定稿（spec「Template」）：**不带任何计数、不带括号**。
 *   zh: `让 Fatiao ${action}${sep}${topic}`
 *   en: `Asked Fatiao to ${action} ${topic}`
 * messageCount / artifactCount 只以**字段**形式存在；它们不进模板字符串。
 * 这才是「LLM 失败时用户看到的那一句」——所以它必须本身就是完整、体面的句子。
 */
export function eventSentence(
  group: EventGroup,
  title: string,
  messageCount: number,
  artifactCount: number,
  locale: EventLocale,
): string {
  // messageCount / artifactCount 有意留在签名里：调用点还在传，且将来若要换指标
  // 不必改签名；spec 明确它们「不进模板字符串」。
  void messageCount
  void artifactCount
  const verbs = extractVerbs(group.texts)
  const topic = clip(title.trim() || (locale === 'en' ? 'this task' : '这件事'), 24)
  if (locale === 'en') {
    const action = verbs.length > 0 ? verbs.map((v) => v.en).join(' and ') : 'work on'
    return `Asked Fatiao to ${action} ${topic}`
  }
  const action = verbs.length > 0 ? verbs.map((v) => v.word).join('并') : '处理'
  // 主题是拉丁 token（文件名）时补一个空格：中文排版要空格（「改 report.docx」而不是「改report.docx」）。
  const sep = /^[A-Za-z0-9]/.test(topic) ? ' ' : ''
  return `让 Fatiao ${action}${sep}${topic}`
}

// ── 读盘（只读、绝不抛）─────────────────────────────────────────────────────

function asFinite(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

/** 一行 transcript → 一条用户消息（非用户 / 空文本 / 没有时刻 ⇒ null）。 */
function parseUserLine(line: string): UserMessage | null {
  const text = line.trim()
  if (!text) return null
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch {
    return null
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const rec = raw as Record<string, unknown>
  const msg = (rec['message'] && typeof rec['message'] === 'object' ? rec['message'] : rec) as Record<string, unknown>
  if (asText(msg['role']) !== 'user') return null
  const content = msg['content']
  let body = ''
  if (typeof content === 'string') body = content
  else if (Array.isArray(content)) {
    const parts: string[] = []
    for (const part of content) {
      if (!part || typeof part !== 'object') continue
      const p = part as Record<string, unknown>
      if (asText(p['type']) === 'text') parts.push(asText(p['text']))
    }
    body = parts.join(' ')
  }
  if (body.trim() === '') return null
  const ts =
    typeof rec['timestamp'] === 'string'
      ? Date.parse(rec['timestamp'])
      : asFinite(rec['timestamp']) ?? asFinite(msg['timestamp'])
  if (ts === null || !Number.isFinite(ts)) return null
  return { ts, text: body }
}

/** 一个会话的用户消息（所有 transcript 文件合并、按 id 去重）。 */
function readSessionMessages(sessionId: string): UserMessage[] {
  try {
    const dirAbs = resolveSessionAbsolutePath(sessionId)
    if (!dirAbs) return []
    const tDir = resolveTranscriptDir(dirAbs)
    if (!existsSync(tDir)) return []
    const files = readdirSync(tDir).filter((f) => f.endsWith('.jsonl')).sort()
    const out: UserMessage[] = []
    const seen = new Set<string>()
    for (const f of files) {
      let lines: string[]
      try {
        lines = readFileSync(join(tDir, f), 'utf8').split('\n')
      } catch {
        continue
      }
      for (const line of lines) {
        const msg = parseUserLine(line)
        if (!msg) continue
        const key = `${msg.ts}\u0000${msg.text}`
        if (seen.has(key)) continue
        seen.add(key)
        out.push(msg)
      }
    }
    return out.sort((a, b) => a.ts - b.ts)
  } catch {
    return []
  }
}

/** 产物索引（artifact/store）；没初始化 / 坏索引 ⇒ 空。 */
function readArtifacts(): { sessionId: string; updatedAt: number }[] {
  try {
    const rows: unknown = listArtifactMeta()
    if (!Array.isArray(rows)) return []
    const out: { sessionId: string; updatedAt: number }[] = []
    for (const row of rows) {
      if (!row || typeof row !== 'object' || Array.isArray(row)) continue
      const r = row as Record<string, unknown>
      const sessionId = asText(r['sessionId'])
      const updatedAt = asFinite(r['updatedAt'])
      if (!sessionId || updatedAt === null) continue
      out.push({ sessionId, updatedAt })
    }
    return out
  } catch {
    return []
  }
}

/** 会话索引一行（只用到这几个字段）。 */
type SessionRow = {
  sessionId?: unknown
  title?: unknown
  firstMessageAt?: unknown
  createdAt?: unknown
}

function readSessions(): SessionRow[] {
  try {
    const rows: unknown = listIndexEntries()
    if (!Array.isArray(rows)) return []
    const out: SessionRow[] = []
    for (const row of rows) {
      if (row && typeof row === 'object' && !Array.isArray(row)) out.push(row as SessionRow)
    }
    return out
  } catch {
    return []
  }
}

/** 墓碑会话判定；抛（脏 id）也当「已删除」，宁可少一行。 */
function deleted(sessionId: string): boolean {
  try {
    return isSessionDeleted(sessionId) === true
  } catch {
    return true
  }
}

function resolveLimit(limit: unknown): number {
  if (typeof limit !== 'number' || !Number.isFinite(limit) || limit <= 0) return EVENTS_DEFAULT_LIMIT
  return Math.min(EVENTS_MAX_LIMIT, Math.max(1, Math.floor(limit)))
}

/**
 * 一条事件行的**改写用事实**（#177 spec：`collectEventFacts` 的返回元素）。
 *
 * 只在主进程的 LLM 改写路径里用：`messages` 是原始用户文本，**永远不上 IPC 行**
 * （`ActivityEventRow` 里没有这个字段；`events.selfcheck` ④ 也在钉「行里没有原文」）。
 */
export interface EventFact {
  /** 与 `ActivityEventRow.id` 同一个值（缓存/推送靠它对行）。 */
  id: string
  /** 主导主题（= 行上的 `title` 字段；模型只把它当上下文，改的是两行文案）。 */
  topic: string
  /** 这个事件窗口内的产物数（模型不许写出与之矛盾的计数）。 */
  artifactCount: number
  /** 组内用户消息数（指纹成员之一）。 */
  messageCount: number
  /** 组内用户消息的原文（按时间序；指纹成员之一，只有主进程看得到）。 */
  messages: string[]
}

/** 一次扫描的完整产物：给渲染端的行 + 只给改写路径的事实。 */
export interface EventPage {
  rows: ActivityEventRow[]
  facts: EventFact[]
}

/**
 * 会话 transcript ⇒ 事件（行 + 事实），`limit` 截在事件级。
 *
 * 一次读盘同时产出两样东西，`buildEventRows` / `collectEventFacts` /
 * `buildEventPage` 都是它的薄包装 —— 三条路径的事件集合永远一致（改写不会把
 * 「行上第一条、事实里第二条」这种错位带进来）。
 *
 * `dataRoot` 只用来做「主进程还没初始化」的短路（真正的读盘走 store 自己的
 * dataRoot 状态）；空串 ⇒ 空，一个文件都不读。
 */
function scanEventPage(dataRoot: string, limit: unknown, locale: EventLocale): EventPage {
  try {
    if (typeof dataRoot !== 'string' || dataRoot.trim() === '') return { rows: [], facts: [] }
    const want = resolveLimit(limit)
    const loc: EventLocale = locale === 'en' ? 'en' : 'zh'

    const artifacts = readArtifacts()

    // 只扫最近的 EVENTS_SCAN_SESSIONS 个会话：transcript 是逐会话一次 IO。
    const sessions = readSessions()
      .map((s) => ({
        sessionId: asText(s.sessionId),
        title: asText(s.title),
        ts: asFinite(s.firstMessageAt) ?? asFinite(s.createdAt) ?? 0,
      }))
      .filter((s) => s.sessionId !== '')
      .sort((a, b) => b.ts - a.ts || a.sessionId.localeCompare(b.sessionId))
      .slice(0, EVENTS_SCAN_SESSIONS)

    const rows: ActivityEventRow[] = []
    const facts: EventFact[] = []
    for (const session of sessions) {
      if (deleted(session.sessionId)) continue
      const messages = readSessionMessages(session.sessionId)
      if (messages.length === 0) continue
      const groups = groupUserMessages(messages)
      // 产物按窗口归属：事件 i 的窗口 = [startTs, 下一个事件的 startTs)。
      const starts = groups.map((g) => g.startTs)
      for (let i = 0; i < groups.length; i++) {
        const g = groups[i]
        const windowEnd = i + 1 < starts.length ? starts[i + 1] : Number.POSITIVE_INFINITY
        let artifactCount = 0
        for (const a of artifacts) {
          if (a.sessionId !== session.sessionId) continue
          if (a.updatedAt >= g.startTs && a.updatedAt < windowEnd) artifactCount += 1
        }
        const title = extractTopic(g.texts) || clip(session.title.trim(), 24)
        const id = `event:${session.sessionId}:${g.startTs}`
        rows.push({
          id,
          ts: g.endTs,
          sessionId: session.sessionId,
          title,
          summary: eventSentence(g, title, g.texts.length, artifactCount, loc),
          // 模板句的第二行恒为空：渲染端 `subtitle.length > 0` 才画，只有 LLM 会填。
          subtitle: '',
          // 模板行的 emoji 恒为空：本地不猜（emoji 是 LLM 的自由发挥），渲染端也不画这一行。
          emoji: '',
          messageCount: g.texts.length,
          artifactCount,
          // 模板行**不画**：渲染端只画 copyReady === true 的行（不闪模板句）。
          copyReady: false,
          kind: 'event',
        })
        facts.push({
          id,
          topic: title,
          artifactCount,
          messageCount: g.texts.length,
          messages: g.texts.map((t) => asText(t)),
        })
      }
    }

    // 最新在前；同 ts 按 id 升序（确定性，与索引行序无关）。行与事实同步截。
    const order = rows.map((row, i) => ({ row, fact: facts[i]! }))
    order.sort((a, b) => b.row.ts - a.row.ts || a.row.id.localeCompare(b.row.id))
    const kept = order.length > want ? order.slice(0, want) : order
    return { rows: kept.map((e) => e.row), facts: kept.map((e) => e.fact) }
  } catch {
    // 「绝不抛」的最后一道闸。
    return { rows: [], facts: [] }
  }
}

/**
 * 会话 transcript ⇒ 事件行（最新在前、截到 limit）。
 *
 * 行上**没有** `messages`（隐私）；要原文的那条路走 `collectEventFacts`。
 */
export function buildEventRows(
  dataRoot: string,
  limit = EVENTS_DEFAULT_LIMIT,
  locale: EventLocale = 'zh',
): ActivityEventRow[] {
  return scanEventPage(dataRoot, limit, locale).rows
}

/**
 * 同一次扫描的「改写用事实」（#177）：每条事件 = `{ id, topic, artifactCount,
 * messageCount, messages }`，顺序与 `buildEventRows` 完全一致。
 *
 * 只有主进程的 LLM 改写路径可以调它；`messages` 是原始用户文本，绝不上 IPC。
 */
export function collectEventFacts(
  dataRoot: string,
  limit = EVENTS_DEFAULT_LIMIT,
  locale: EventLocale = 'zh',
): EventFact[] {
  return scanEventPage(dataRoot, limit, locale).facts
}

/**
 * 一次扫描同时给行与事实（`activityIpc.ts` 的 `activity:usage` 用这一条，
 * 避免为了同一页事件读两遍盘）。
 */
export function buildEventPage(
  dataRoot: string,
  limit = EVENTS_DEFAULT_LIMIT,
  locale: EventLocale = 'zh',
): EventPage {
  return scanEventPage(dataRoot, limit, locale)
}
