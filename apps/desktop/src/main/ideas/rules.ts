/**
 * rules.ts — #169 / #177 灵感页的模板规则（纯函数，无 IO、无 electron）。
 *
 * 输入是 sources.ts 摊平出来的**本地事实**，输出是 `RawIdea[]`：每条都带
 * `source` / 非空 `evidence` / 非空 `prompt`，作用是给模型一份**事实底稿**。
 *
 * #177 起这些模板卡**不再**是「改写失败时的屏幕兜底」：`rewriteIdeas` 的任何失败
 * 路径都返回 `[]`，页面上只画模型真正生成出来的那批卡（详见 rewrite.ts）。
 * 模板仍保留两份用途：① 给模型 fact-grounding 的输入；② 单测/工具手工造卡。
 *
 * 三条产品硬约束（§4 Lane C）：
 *  1. **≥8 条模板规则**，覆盖四类来源（session / artifact / record / plugin）。
 *  2. **空库 → 恰好 3 条通用起点**（对应 Muse 的 onboarding tips）。判断标准是
 *     「一条真实数据规则都没命中」，不是「某一类为空」——所以只要用户有任何一个
 *     真实素材，就不会混进通用起点（空库断言是 `=== 3`）。
 *  3. **确定性**：输出顺序只由显式比较器决定（priority → 时间倒序 → id 升序），
 *     不依赖 Map/Set 迭代序、不依赖对象键顺序、不依赖输入数组的原始顺序。
 *
 * 文案：`IdeaCard.title/why/prompt` 是**生成内容**（模型会按用户语言重写，见
 * rewrite.ts），不是平台 UI 文案；UI 上的按钮/标签（试试、为什么给你、换一批、
 * 读取失败）仍由渲染端 `t(locale,'ideas.*')` 解析。模板句子的 zh/en 两版集中在
 * 下面 `COPY` 里（一个表、一个键风格，主进程不能 import renderer 的 i18n.ts ——
 * tsconfig.node 只 include src/main，且 §1 明确不许多改 i18n.ts；父侧若想把这些
 * 键搬进 i18n.ts，逐条照抄即可）。
 *
 * #177：这张表的句子是**改写输入**（喂给模型当事实底稿），**不是**首屏文案、也
 * 不进缓存 —— 模型没生成好时灵感页是空白的，而不是「先闪一页模板卡」。
 */

import type {
  IdeasSources,
  IdeaArtifactSource,
  IdeaPluginSource,
  IdeaRecordSource,
  IdeaSessionSource,
  IdeaSkillSource,
} from './sources'

// ── 形状（§1 的 IdeaCard + 排序用的内部字段）────────────────────────────────

export type IdeaSource = 'session' | 'artifact' | 'record' | 'plugin' | 'generic'
export type IdeaEvidenceKind = 'session' | 'artifact' | 'record' | 'plugin'

export interface IdeaEvidence {
  kind: IdeaEvidenceKind
  id: string
  label: string
}

/** §1 的交付形状：一条灵感卡。 */
export interface IdeaCard {
  id: string
  /**
   * 标题前的 emoji。
   *
   * #177 起它**由模型自由决定**（`rewrite.ts` 从模型输出里取，无白名单）；
   * `ICON_BY_SOURCE` 只在**模板/底稿**这一侧充当种子（喂给模型当提示）。
   */
  icon: string
  /** 一句建议。 */
  title: string
  /** 一句「为什么给你」。 */
  why: string
  evidence: IdeaEvidence[]
  /** 「试试」直接发出的那句。 */
  prompt: string
  source: IdeaSource
}

/**
 * 来源类别 → **种子** emoji（`deriveIdeas` 产出的模板卡用它打底）。**五类全覆盖**
 * （`Record<IdeaSource, string>` 让 tsc 兜住漏配），且每个值都非空。
 *
 * #177 的产品口径：这些 emoji **不是**对模型的白名单，也不是画面上限 —— 它们只是
 * 「送进模型的那份底稿」的 icon（`rewrite.ts#buildRewriteInput` 会带上它当提示）。
 * 真正画出来的 icon 是模型自己挑的那个（可以是这里五个之外的任何 emoji）。
 * 因此**不要**把 `card.icon === ICON_BY_SOURCE[card.source]` 当作产品保证来断言
 * 改写输出（只有 `deriveIdeas` 的模板输出才成立）。
 */
export const ICON_BY_SOURCE: Record<IdeaSource, string> = {
  session: '💬',
  artifact: '📄',
  record: '🕘',
  plugin: '🧩',
  generic: '✨',
}

/** 某个来源的 emoji（未知来源退回 generic 的 ✨，绝不返回空串）。 */
export function iconForSource(source: unknown): string {
  const key = typeof source === 'string' ? source : ''
  return ICON_BY_SOURCE[key as IdeaSource] || ICON_BY_SOURCE.generic
}

/** 规则产物 = 卡片 + 排序键（排序键不进 IPC，Rewrite 只吃卡片字段）。 */
export interface RawIdea extends IdeaCard {
  /** 模板 id（`session.resume` / `artifact.finalize` / …），也用于 id 前缀。 */
  templateId: string
  /** 来源类别排序位（越小越前）。 */
  priority: number
  /** 该来源的时间戳（越大越前）；通用起点是 0。 */
  sortTs: number
}

/** 一页最多几张卡（再多就不是卡片流了，也压住改写输入体积）。 */
export const MAX_IDEAS = 12
/** 空库的固定通用起点条数（§4：恰好 3 条）。 */
export const GENERIC_STARTER_COUNT = 3
/** 前 N 条会话/产物才值得单独出一条建议。 */
const TOP_SESSIONS = 2
const TOP_ARTIFACTS = 2

/**
 * 全部模板规则 id（≥8 条，覆盖五类来源）。selfcheck 直接钉这张表：
 * 删掉任何一条规则都能被「规则数 ≥ 8 + 五类齐全」的断言抓到。
 */
export const IDEA_RULE_IDS = [
  // session
  'session.resume',
  'session.organize',
  // artifact
  'artifact.finalize',
  'artifact.transform',
  // record（「动态」页的记录：最近聊过什么、产出过什么）
  'record.revisit',
  'record.recap',
  // plugin（已装插件 + 已启用技能）
  'plugin.try',
  'skill.try',
  // 空库兜底（不算「真实数据规则」，由 §4 单独规定恰好 3 条）
  'generic.starter',
] as const

/** 来源类别 → 排序位。顺序 = 卡片流里先出现「你自己的会话」再往外扩。 */
const PRIORITY: Record<IdeaSource, number> = {
  session: 0,
  artifact: 1,
  record: 2,
  plugin: 3,
  generic: 4,
}

// ── 文案表（zh/en；见文件头注释） ───────────────────────────────────────────

type CopyTable = Record<string, { zh: string; en: string }>

const COPY: CopyTable = {
  // session
  'session.resume.title': { zh: '接着「{title}」往下做', en: 'Pick up "{title}"' },
  'session.resume.why': { zh: '你最近用过的会话（{date}）', en: 'A chat you used recently ({date})' },
  'session.resume.prompt': {
    zh: '接着上一次的进展继续把「{title}」这件事做完，先告诉我你现在的计划再动手。',
    en: 'Continue where we left off on "{title}". Tell me your plan first, then do it.',
  },
  'session.organize.title': { zh: '把「{title}」整理成一份文档', en: 'Turn "{title}" into a document' },
  'session.organize.why': { zh: '这个会话还没有产出任何成果', en: 'This chat has no deliverable yet' },
  'session.organize.prompt': {
    zh: '把我们关于「{title}」的讨论整理成一份带小标题的文档，存成产物。',
    en: 'Organize our discussion about "{title}" into a document with headings and save it as an artifact.',
  },
  // artifact
  'artifact.finalize.title': { zh: '把「{title}」定稿', en: 'Finalize "{title}"' },
  'artifact.finalize.why': { zh: '这份{format}还是草稿（{date}）', en: 'This {format} is still a draft ({date})' },
  'artifact.finalize.prompt': {
    zh: '把产物「{title}」检查一遍并定稿：补上缺失的部分，语气和格式统一，最后标成 final。',
    en: 'Review artifact "{title}" and finalize it: fill the gaps, unify tone and formatting, then mark it final.',
  },
  'artifact.transform.title': { zh: '基于「{title}」做个新东西', en: 'Build something new from "{title}"' },
  'artifact.transform.why': { zh: '你已经有这份{format}了（{date}）', en: 'You already have this {format} ({date})' },
  'artifact.transform.prompt': {
    zh: '读一下产物「{title}」，基于它再做一份新的成果（比如同名演示文稿或汇总表格），并在最后告诉我两者差在哪。',
    en: 'Read artifact "{title}" and produce a new deliverable from it (e.g. a matching deck or summary sheet); at the end explain how the two differ.',
  },
  // plugin / skill
  'plugin.try.title': { zh: '试试插件「{name}」', en: 'Try the "{name}" plugin' },
  'plugin.try.why': { zh: '你装了它（{tools} 个工具），还没怎么用', en: 'Installed ({tools} tools) but barely used' },
  'plugin.try.prompt': {
    zh: '用插件 {slug} 帮我做一个真实的小例子，做完告诉我它最适合处理什么。',
    en: 'Use the {slug} plugin to do one small real task for me, then tell me what it is best at.',
  },
  'skill.try.title': { zh: '用技能「{name}」做一件事', en: 'Use the "{name}" skill for one task' },
  'skill.try.why': { zh: '这个技能已启用，但还没派上用场', en: 'Enabled, but it has not been used yet' },
  'skill.try.prompt': {
    zh: '用技能 {slug} 帮我完成一件具体的小事，做完说明你用了它的哪些步骤。',
    en: 'Use skill {slug} to complete one concrete small task, then explain which of its steps you used.',
  },
  // record（「动态」页的记录）
  'record.revisit.title': { zh: '回到「{title}」接着聊', en: 'Return to "{title}"' },
  'record.revisit.why': { zh: '你 {date} 在这里聊过', en: 'You were here on {date}' },
  'record.revisit.prompt': {
    zh: '我们 {date} 聊过「{title}」，现在接着说：先把上次的结论复述一遍，再给我下一步。',
    en: 'We talked about "{title}" on {date}. Pick it up: restate the conclusions first, then give me the next step.',
  },
  'record.recap.title': { zh: '把「{title}」的经过写成小结', en: 'Write up what happened in "{title}"' },
  'record.recap.why': { zh: '这个会话产出了 {count} 份东西', en: 'This chat produced {count} deliverable(s)' },
  'record.recap.prompt': {
    zh: '把我们关于「{title}」的经过写成一份小结：做了什么、结论是什么、还差什么，存成产物。',
    en: 'Summarize what we did about "{title}": what got done, what the conclusion was, what is still missing. Save it as an artifact.',
  },
  // generic onboarding starters（空库，固定 3 条）
  'generic.starter.1.title': { zh: '让它把一堆文件批量处理成表格', en: 'Batch-process files into a sheet' },
  'generic.starter.1.why': { zh: '这是最省时间的一件事', en: 'The biggest time saver to start with' },
  'generic.starter.1.prompt': {
    zh: '我有一个文件夹，里面是一堆文件（表格/文档都有）。把它们批量处理成一张汇总表，告诉我你按什么规则合并的。',
    en: 'I have a folder of mixed files (sheets and documents). Batch-process them into one summary sheet and tell me your merge rules.',
  },
  'generic.starter.2.title': { zh: '把零散资料整理成一份文档', en: 'Turn scattered material into a document' },
  'generic.starter.2.why': { zh: '整理类任务最适合先跑一遍', en: 'A tidy first task for a fresh workspace' },
  'generic.starter.2.prompt': {
    zh: '我手上有些零散资料。把它们整理成一份带目录和小标题的文档，存成产物，最后列出你替我补了哪些话。',
    en: 'I have some scattered material. Organize it into a document with a table of contents and headings, save it as an artifact, and list what you had to fill in.',
  },
  'generic.starter.3.title': { zh: '生成一份图文并茂的演示文稿', en: 'Create an illustrated presentation' },
  'generic.starter.3.why': { zh: '十分钟就能看到成品', en: 'You will see a finished deliverable in minutes' },
  'generic.starter.3.prompt': {
    zh: '帮我生成一份 8 页左右的演示文稿，主题你来定一个我最近能用上的，做完告诉我每页想说什么。',
    en: 'Create a presentation of about 8 slides on a topic you think I could use right now, then explain what each slide argues.',
  },
}

const DEFAULT_LOCALE = 'zh'

/** 纯函数 `t(locale,key,vars)`：未知 key 原样回 key（和渲染端 t() 同语义）。 */
export function ideaCopy(locale: string, key: string, vars?: Record<string, string | number>): string {
  const entry = COPY[key]
  if (!entry) return key
  const dict = String(locale || '').toLowerCase().startsWith('zh') ? entry.zh : entry.en
  if (!vars) return dict
  let out = dict
  for (const [k, v] of Object.entries(vars)) out = out.split(`{${k}}`).join(String(v))
  return out
}

// ── 小工具 ────────────────────────────────────────────────────────────────

/** 本地日期 `YYYY-MM-DD`（跨时区不串日；非有限数字回空串）。 */
export function localDateStamp(ts: number): string {
  if (!Number.isFinite(ts) || ts <= 0) return ''
  const d = new Date(ts)
  const p = (n: number): string => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`
}

function text(v: unknown): string {
  return typeof v === 'string' ? v.trim() : ''
}

/** 有限正数 ⇒ 原值；其余（缺失 / NaN / 负数）⇒ 0（不编造使用信号）。 */
function numOr0(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0
}

/** 确定性字符串比较（不依赖 locale，避免不同机器排序不同）。 */
function cmpStr(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

/**
 * 卡片 id 的稳定净化：只留 `[A-Za-z0-9._:-]`，其余字符一律换成 `-`。
 * 数据里的 jobId / 工具名 / 时间戳都可能带 `@`、空格、中文 —— 那些留在
 * `evidence.id` 里没问题（它本来就是外部 id），但卡片 id 是自己造的，必须干净且
 * 可预测（selfcheck 用正则钉住，渲染端也可能拿它当 React key）。
 */
function safeKey(input: string): string {
  const s = typeof input === 'string' ? input : ''
  return s.replace(/[^A-Za-z0-9._:-]/g, '-').slice(0, 120)
}

/**
 * 已装能力（插件 / 技能）的候选排序（QA-1026 §3.4：「别再永远推荐字母序第一条」）。
 *
 * 排序键依次是：
 *  1. **上一轮已经建议过的排最后**（`recentIds` 里出现的 slug）—— 只要有别的候选，
 *     就换一个（rotation）。这是用户唯一能感知到的「每次都一样」的根因。
 *  2. **最近用过的优先**（`lastUsedAt` 倒序，缺省 0）。来源行带这个字段时才有值；
 *     pluginsStore / skillsStore 现在没有这一列，所以正常情况这一档全是 0（不编造）。
 *  3. **工具更多的优先**（插件：`toolsCount` 倒序；技能没有这个字段，恒 0）。
 *  4. **slug 升序**（最后一级兜底，保证「同样的输入 ⇒ 同样的输出」）。
 *
 * 全部是显式比较器，不读 Map/Set 迭代序、不依赖输入数组顺序 ⇒ 确定性。
 */
interface CapabilityCandidate {
  slug: string
  lastUsedAt: number
  weight: number
}

function pickCapability<T extends CapabilityCandidate>(
  rows: T[],
  recentSlugs: ReadonlySet<string>,
): T | undefined {
  let best: T | undefined
  for (const r of rows) {
    if (best === undefined) {
      best = r
      continue
    }
    const rRecent = recentSlugs.has(r.slug) ? 1 : 0
    const bRecent = recentSlugs.has(best.slug) ? 1 : 0
    if (rRecent !== bRecent) {
      if (rRecent < bRecent) best = r
      continue
    }
    if (r.lastUsedAt !== best.lastUsedAt) {
      if (r.lastUsedAt > best.lastUsedAt) best = r
      continue
    }
    if (r.weight !== best.weight) {
      if (r.weight > best.weight) best = r
      continue
    }
    if (cmpStr(r.slug, best.slug) < 0) best = r
  }
  return best
}

/** 从卡片 id 里还原「上一轮建议过的 slug」（`plugin.try:<slug>` / `skill.try:<slug>`）。 */
function recentSlugsFrom(recentIds: readonly string[] | undefined, templateId: string): Set<string> {
  const out = new Set<string>()
  const prefix = `${templateId}:`
  for (const id of Array.isArray(recentIds) ? recentIds : []) {
    if (typeof id !== 'string' || !id.startsWith(prefix)) continue
    const slug = id.slice(prefix.length)
    if (slug.length > 0) out.add(slug)
  }
  return out
}

function newestBy<T>(rows: T[], ts: (r: T) => number, id: (r: T) => string): T | undefined {
  let best: T | undefined
  for (const r of rows) {
    if (best === undefined) {
      best = r
      continue
    }
    const d = ts(r) - ts(best)
    // ts 相同按 id 升序，保证遍历顺序不同的等价输入产出同一张卡。
    if (d > 0 || (d === 0 && cmpStr(id(r), id(best)) < 0)) best = r
  }
  return best
}

// ── 规则实现（每条只吃「已归一化」的输入，输出 RawIdea 或 null） ──────────────

interface RuleCtx {
  locale: string
  sources: IdeasSources
  /** 上一轮已经出过的卡片 id（用于轮换：建议过的先靠后）。 */
  recentIds: string[]
}

function card(
  ctx: RuleCtx,
  args: {
    templateId: string
    source: IdeaSource
    /** id 后缀（稳定、来自数据）。 */
    key: string
    vars: Record<string, string | number>
    evidence: IdeaEvidence[]
    sortTs: number
  },
): RawIdea {
  const t = (field: 'title' | 'why' | 'prompt'): string =>
    ideaCopy(ctx.locale, `${args.templateId}.${field}`, args.vars)
  return {
    id: `${args.templateId}:${safeKey(args.key)}`,
    // 种子 emoji（模板底稿用；模型可自由替换，见文件头 / ICON_BY_SOURCE 注释）。
    icon: iconForSource(args.source),
    title: t('title'),
    why: t('why'),
    evidence: args.evidence,
    prompt: t('prompt'),
    source: args.source,
    templateId: args.templateId,
    priority: PRIORITY[args.source],
    sortTs: Number.isFinite(args.sortTs) ? args.sortTs : 0,
  }
}

function sessionEvidence(s: IdeaSessionSource): IdeaEvidence {
  return { kind: 'session', id: s.id, label: text(s.title) || s.id }
}

function artifactEvidence(a: IdeaArtifactSource): IdeaEvidence {
  return { kind: 'artifact', id: a.id, label: text(a.title) || a.id }
}

function pluginEvidence(p: IdeaPluginSource): IdeaEvidence {
  return { kind: 'plugin', id: `plugin:${p.slug}`, label: text(p.name) || p.slug }
}

function skillEvidence(s: IdeaSkillSource): IdeaEvidence {
  // §1 的 evidence.kind 只有 session|artifact|run|kb|plugin —— 技能归在 plugin 这一类
  // （同一个「装了什么能力」的语义，id 用 `skill:<slug>` 前缀与插件区分）。
  return { kind: 'plugin', id: `skill:${s.slug}`, label: text(s.name) || s.slug }
}

function recordEvidence(r: IdeaRecordSource): IdeaEvidence {
  // 记录指的就是那个会话（渲染端只对 session/artifact 出跳转，记录按会话跳）。
  return { kind: 'record', id: r.sessionId, label: text(r.sessionTitle) || r.sessionId }
}

/** 会话题材的两条规则。 */
function sessionRules(ctx: RuleCtx): RawIdea[] {
  const out: RawIdea[] = []
  const sessions = [...ctx.sources.sessions]
    .filter((s) => text(s.title).length > 0)
    .sort((a, b) => b.updatedAt - a.updatedAt || cmpStr(a.id, b.id))
  if (sessions.length === 0) return out

  // 规则 1：最近用过的会话 → 接着往下做。
  const recent = sessions[0]
  out.push(
    card(ctx, {
      templateId: 'session.resume',
      source: 'session',
      key: recent.id,
      vars: { title: text(recent.title), date: localDateStamp(recent.updatedAt) },
      evidence: [sessionEvidence(recent)],
      sortTs: recent.updatedAt,
    }),
  )

  // 规则 2：没有任何产物的会话 → 整理成文档（只看前 TOP_SESSIONS 条，避免刷屏）。
  // 优先挑「另一个」空会话；只剩同一个时也允许（「接着做」和「整理成文档」是两件
  // 不同的事，同一份素材出两张卡是有意义的 —— id 前缀是模板 id，不会撞）。
  const barrenPool = sessions.slice(0, TOP_SESSIONS).filter((s) => s.artifactCount === 0)
  const barren = barrenPool.find((s) => s.id !== recent.id) ?? barrenPool[0]
  if (barren) {
    out.push(
      card(ctx, {
        templateId: 'session.organize',
        source: 'session',
        key: barren.id,
        vars: { title: text(barren.title) },
        evidence: [sessionEvidence(barren)],
        sortTs: barren.updatedAt,
      }),
    )
  }
  return out
}

/** 产物题材的两条规则。 */
function artifactRules(ctx: RuleCtx): RawIdea[] {
  const out: RawIdea[] = []
  const artifacts = [...ctx.sources.artifacts]
    .filter((a) => text(a.title).length > 0)
    .sort((a, b) => b.updatedAt - a.updatedAt || cmpStr(a.id, b.id))
  if (artifacts.length === 0) return out

  // 规则 3：草稿 → 定稿。
  const draft = artifacts.find((a) => a.status === 'draft')
  if (draft) {
    out.push(
      card(ctx, {
        templateId: 'artifact.finalize',
        source: 'artifact',
        key: draft.id,
        vars: {
          title: text(draft.title),
          format: text(draft.format) || 'doc',
          date: localDateStamp(draft.updatedAt),
        },
        evidence: [artifactEvidence(draft)],
        sortTs: draft.updatedAt,
      }),
    )
  }

  // 规则 4：已有产物 → 派生一份新成果（跳过和上面同一条）。
  const latest = artifacts.slice(0, TOP_ARTIFACTS).find((a) => a !== draft) ?? undefined
  if (latest) {
    out.push(
      card(ctx, {
        templateId: 'artifact.transform',
        source: 'artifact',
        key: latest.id,
        vars: {
          title: text(latest.title),
          format: text(latest.format) || 'doc',
          date: localDateStamp(latest.updatedAt),
        },
        evidence: [artifactEvidence(latest)],
        sortTs: latest.updatedAt,
      }),
    )
  }
  return out
}

/**
 * 已装能力（插件 + 技能）的两条规则。
 *
 * QA-1026 §3.4：候选**不再是**字母序第一条，而是 `pickCapability` 的确定性排序：
 * 上一轮建议过的靠后（真的有别的候选就换一个）、最近用过的优先、工具多的优先、
 * 最后才按 slug 升序。`recentIds` 为空（第一次生成）时退化成「最近用过 → 工具多 →
 * slug」，同一份素材仍然稳定出同一条。
 */
function pluginRules(ctx: RuleCtx): RawIdea[] {
  const out: RawIdea[] = []

  const pluginRecent = recentSlugsFrom(ctx.recentIds, 'plugin.try')
  const plugins = ctx.sources.plugins
    .filter((p) => p.enabled && p.toolsCount > 0)
    .map((p) => ({ row: p, slug: p.slug, lastUsedAt: numOr0(p.lastUsedAt), weight: p.toolsCount }))
  const picked = pickCapability(plugins, pluginRecent)
  if (picked) {
    const p = picked.row
    out.push(
      card(ctx, {
        templateId: 'plugin.try',
        source: 'plugin',
        key: p.slug,
        vars: { name: text(p.name) || p.slug, slug: p.slug, tools: p.toolsCount },
        evidence: [pluginEvidence(p)],
        // 有使用信号时用它排序（最近用过的卡更靠前），没有就 0（不影响原本的类别内顺序）。
        sortTs: picked.lastUsedAt,
      }),
    )
  }

  const skillRecent = recentSlugsFrom(ctx.recentIds, 'skill.try')
  const skills = ctx.sources.skills
    .filter((s) => s.enabled)
    .map((s) => ({ row: s, slug: s.slug, lastUsedAt: numOr0(s.lastUsedAt), weight: 0 }))
  const pickedSkill = pickCapability(skills, skillRecent)
  if (pickedSkill) {
    const s = pickedSkill.row
    out.push(
      card(ctx, {
        templateId: 'skill.try',
        source: 'plugin',
        key: s.slug,
        vars: { name: text(s.name) || s.slug, slug: s.slug },
        evidence: [skillEvidence(s)],
        sortTs: pickedSkill.lastUsedAt,
      }),
    )
  }
  return out
}

/**
 * 「动态」页记录的两条规则（用户口径：灵感来源里要有动态页的记录类目）。
 *
 * 记录 = 会话 + 产物计数的复盘视图（`activity/usage.ts`）。这里只挑两种最值得
 * 提醒的：最近聊过但没产出的（回去继续），产出过东西的（写小结）。
 */
function recordRules(ctx: RuleCtx): RawIdea[] {
  const out: RawIdea[] = []
  const records = [...ctx.sources.records].sort((a, b) => b.ts - a.ts || cmpStr(a.id, b.id))
  const sessionIds = new Set(ctx.sources.sessions.map((s) => s.id))

  // 规则 7：最近聊过、但什么都没产出 ⇒ 回去接着做。
  const idle = records.find((r) => r.artifactCount === 0 && !sessionIds.has(r.sessionId))
  if (idle && text(idle.sessionTitle).length > 0) {
    out.push(
      card(ctx, {
        templateId: 'record.revisit',
        source: 'record',
        key: idle.id,
        vars: { title: text(idle.sessionTitle), date: localDateStamp(idle.ts) },
        evidence: [recordEvidence(idle)],
        sortTs: idle.ts,
      }),
    )
  }

  // 规则 8：产出过东西的会话 ⇒ 把经过写成小结。
  const productive = records.find((r) => r.artifactCount > 0 && text(r.sessionTitle).length > 0)
  if (productive) {
    out.push(
      card(ctx, {
        templateId: 'record.recap',
        source: 'record',
        key: productive.id,
        vars: {
          title: text(productive.sessionTitle),
          count: String(productive.artifactCount),
          date: localDateStamp(productive.ts),
        },
        evidence: [recordEvidence(productive)],
        sortTs: productive.ts,
      }),
    )
  }
  return out
}

/** 空库兜底：**恰好 3 条**固定通用起点（对应 Muse onboarding tips）。 */
export function genericStarters(locale: string): RawIdea[] {
  const out: RawIdea[] = []
  for (let i = 1; i <= GENERIC_STARTER_COUNT; i++) {
    const prefix = `generic.starter.${i}`
    // evidence 不能为空（§4）：通用起点没有真实素材可指，就指「灵感页本身」这个
    // 固定的 plugin 类目证据 —— 它永远存在、永远可读，且渲染端把它当不可点。
    out.push({
      id: `generic.starter:${i}`,
      icon: iconForSource('generic'),
      title: ideaCopy(locale, `${prefix}.title`),
      why: ideaCopy(locale, `${prefix}.why`),
      evidence: [{ kind: 'plugin', id: 'plugin:ideas', label: 'ideas' }],
      prompt: ideaCopy(locale, `${prefix}.prompt`),
      source: 'generic',
      templateId: 'generic.starter',
      priority: PRIORITY.generic,
      sortTs: 0,
    })
  }
  return out
}

// ── 入口 ──────────────────────────────────────────────────────────────────

export interface DeriveIdeasOptions {
  /** UI 语言（只影响模板句子的 zh/en 选择；模型改写会覆盖它）。 */
  locale?: string
  /** 保留位（不做随机化：输出必须确定性）。 */
  now?: number
  /**
   * 上一轮已经出过的卡片 id（来自磁盘缓存里的 `items[].id`）。
   *
   * 只用于**轮换**：插件 / 技能规则会跳过上一轮建议过的 slug（还有别的候选时），
   * 这样「同样的素材，第二次进来」看到的是另一个插件/技能。同样的
   * `sources + locale + recentIds` ⇒ 同样的输出（不引入任何随机数/时间）。
   */
  recentIds?: string[]
}

/**
 * 把调用方传来的素材再归一化一次。sources.ts 已经归一化过了，但 deriveIdeas 是纯
 * 函数、可能被别的调用方（或自检）用脏数据直接打 —— 这里对每行重做一遍类型卡，
 * 保证后续规则永远看到合法形状（**绝不抛**）。
 */
function normalizeSources(input: unknown): IdeasSources {
  const box = isRecord(input) ? input : {}
  const list = (v: unknown): Record<string, unknown>[] => (Array.isArray(v) ? v.filter(isRecord) : [])
  const s = (v: unknown): string => (typeof v === 'string' ? v : '')
  const n = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0)
  const opt = (v: unknown): string | undefined => (typeof v === 'string' && v.length > 0 ? v : undefined)

  const sessions: IdeaSessionSource[] = []
  for (const r of list(box['sessions'])) {
    const id = s(r['id'])
    if (!id) continue
    sessions.push({ id, title: s(r['title']), updatedAt: n(r['updatedAt']), artifactCount: n(r['artifactCount']) })
  }
  const artifacts: IdeaArtifactSource[] = []
  for (const r of list(box['artifacts'])) {
    const id = s(r['id'])
    const sessionId = s(r['sessionId'])
    if (!id || !sessionId) continue
    artifacts.push({
      id,
      sessionId,
      title: s(r['title']),
      format: s(r['format']),
      status: s(r['status']),
      updatedAt: n(r['updatedAt']),
    })
  }
  const plugins: IdeaPluginSource[] = []
  for (const r of list(box['plugins'])) {
    const slug = s(r['slug'])
    if (!slug) continue
    const row: IdeaPluginSource = {
      slug,
      name: s(r['name']) || slug,
      enabled: r['enabled'] === true,
      toolsCount: n(r['toolsCount']),
    }
    const d = opt(r['description'])
    if (d) row.description = d
    const used = n(r['lastUsedAt'])
    if (used > 0) row.lastUsedAt = used
    plugins.push(row)
  }
  const skills: IdeaSkillSource[] = []
  for (const r of list(box['skills'])) {
    const slug = s(r['slug'])
    if (!slug) continue
    const row: IdeaSkillSource = { slug, name: s(r['name']) || slug, enabled: r['enabled'] === true }
    const d = opt(r['description'])
    if (d) row.description = d
    const used = n(r['lastUsedAt'])
    if (used > 0) row.lastUsedAt = used
    skills.push(row)
  }
  const records: IdeaRecordSource[] = []
  for (const r of list(box['records'])) {
    const id = s(r['id'])
    const sessionId = s(r['sessionId'])
    const ts = n(r['ts'])
    if (!id || !sessionId || !(ts > 0)) continue
    records.push({
      id,
      sessionId,
      sessionTitle: s(r['sessionTitle']),
      kind: s(r['kind']) || 'chat',
      ts,
      artifactCount: n(r['artifactCount']),
    })
  }
  return { sessions, artifacts, plugins, skills, records }
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v)
}

/**
 * 纯函数：本地事实 → 灵感卡。
 *
 * 空库（一条真实规则都没命中）⇒ **恰好 3 条**通用起点。有真实素材 ⇒ 只出真实规则，
 * 通用起点一条都不混进来（所以「空库 = 3」这条断言是真的 3，不是「至少 3」）。
 */
export function deriveIdeas(sources: IdeasSources, opts: DeriveIdeasOptions = {}): RawIdea[] {
  const locale = text(opts.locale) || DEFAULT_LOCALE
  const recentIds: string[] = Array.isArray(opts.recentIds)
    ? opts.recentIds.filter((x): x is string => typeof x === 'string' && x.length > 0)
    : []
  const ctx: RuleCtx = { locale, sources: normalizeSources(sources), recentIds }

  const all: RawIdea[] = [
    ...sessionRules(ctx),
    ...artifactRules(ctx),
    ...recordRules(ctx),
    ...pluginRules(ctx),
  ]

  // 归一化闸：prompt / evidence 空的卡一律丢掉（宁可少一条，不许出空卡）。
  const usable = all.filter((c) => text(c.title).length > 0 && text(c.prompt).length > 0 && c.evidence.length > 0)

  if (usable.length === 0) return genericStarters(locale)

  // 确定性排序：类别优先级 → 时间倒序 → id 升序。不读任何 Map/Set 的迭代序。
  usable.sort((a, b) => a.priority - b.priority || b.sortTs - a.sortTs || cmpStr(a.id, b.id))
  return usable.slice(0, MAX_IDEAS)
}
