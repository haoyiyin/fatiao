/**
 * rules.ts — #169 灵感页的模板规则（纯函数，无 IO、无 electron）。
 *
 * 输入是 sources.ts 摊平出来的**本地事实**，输出是 `RawIdea[]`：每条都带
 * `source` / 非空 `evidence` / 非空 `prompt`，可以直接被 rewrite.ts 交给模型改写，
 * 改写失败时也直接当卡片用（不会空屏）。
 *
 * 三条产品硬约束（§4 Lane C）：
 *  1. **≥8 条模板规则**，覆盖五类来源（session / artifact / plugin / automation / kb）。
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
 * 键搬进 i18n.ts，逐条照抄即可）。模型可用时最终展示的是模型重写后的句子，这张
 * 表只在「没配模型 / 改写失败」时露出来。
 */

import type {
  IdeasSources,
  IdeaArtifactSource,
  IdeaApprovalSource,
  IdeaKbSource,
  IdeaPluginSource,
  IdeaRunSource,
  IdeaSessionSource,
  IdeaSkillSource,
} from './sources'

// ── 形状（§1 的 IdeaCard + 排序用的内部字段）────────────────────────────────

export type IdeaSource = 'session' | 'artifact' | 'plugin' | 'automation' | 'kb' | 'generic'
export type IdeaEvidenceKind = 'session' | 'artifact' | 'run' | 'kb' | 'plugin'

export interface IdeaEvidence {
  kind: IdeaEvidenceKind
  id: string
  label: string
}

/** §1 的交付形状：一条灵感卡。 */
export interface IdeaCard {
  id: string
  /** 标题前的 emoji（本地字段，来自 `ICON_BY_SOURCE`；模型改写不到它）。 */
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
 * 来源类别 → 标题前的 emoji。**六类全覆盖**（`Record<IdeaSource, string>` 让 tsc 兜住
 * 漏配），且每个值都非空。这是**纯本地视觉字段**：不进 rewrite 的 prompt / 输入
 * （rewrite.ts 的 RewriteInputCard 没有 icon，模型没机会改它）。
 */
export const ICON_BY_SOURCE: Record<IdeaSource, string> = {
  session: '💬',
  artifact: '📄',
  plugin: '🧩',
  automation: '⚙️',
  kb: '📚',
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
  // plugin（已装插件 + 已启用技能）
  'plugin.try',
  'skill.try',
  // automation（自动化 run + 审批）
  'automation.troubleshoot',
  'automation.schedule',
  'approval.rethink',
  // kb
  'kb.ask',
  'kb.review',
  // 空库兜底（不算「真实数据规则」，由 §4 单独规定恰好 3 条）
  'generic.starter',
] as const

/** 来源类别 → 排序位。顺序 = 卡片流里先出现「你自己的会话」再往外扩。 */
const PRIORITY: Record<IdeaSource, number> = {
  session: 0,
  artifact: 1,
  plugin: 2,
  automation: 3,
  kb: 4,
  generic: 5,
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
  // automation / approval
  'automation.troubleshoot.title': { zh: '查一下「{job}」为什么失败', en: 'Find out why "{job}" failed' },
  'automation.troubleshoot.why': { zh: '最近一次自动化在 {date} 失败了', en: 'The latest automation run failed on {date}' },
  'automation.troubleshoot.prompt': {
    zh: '自动化任务 {job} 最近一次运行失败了（{detail}）。帮我定位原因，给出改法，然后按改法重跑一次。',
    en: 'Automation job {job} failed on its latest run ({detail}). Find the cause, propose a fix, then re-run it that way.',
  },
  'automation.schedule.title': { zh: '把「{job}」变成定时任务', en: 'Turn "{job}" into a scheduled job' },
  'automation.schedule.why': { zh: '它在 {date} 跑成功过', en: 'It ran successfully on {date}' },
  'automation.schedule.prompt': {
    zh: '自动化任务 {job} 上次跑成功了。帮我把它改成每天定时运行，并告诉我它在什么时间跑最合适。',
    en: 'Automation job {job} succeeded last time. Turn it into a daily scheduled run and tell me what time of day fits best.',
  },
  'approval.rethink.title': { zh: '换个做法，别再用「{tool}」', en: 'Do it another way, without "{tool}"' },
  'approval.rethink.why': { zh: '你在 {date} 拒绝过这个工具', en: 'You denied this tool on {date}' },
  'approval.rethink.prompt': {
    zh: '上次用 {tool} 被我拒了。这次换成不需要它的做法，做完告诉我你避开了哪些风险。',
    en: 'I denied {tool} last time. Do it another way that does not need it, and tell me which risks you avoided.',
  },
  // kb
  'kb.ask.title': { zh: '问「{name}」一个问题', en: 'Ask "{name}" a question' },
  'kb.ask.why': { zh: '知识库「{name}」里有 {files} 份资料', en: 'Knowledge base "{name}" holds {files} files' },
  'kb.ask.prompt': {
    zh: '在我的知识库「{name}」里查一下最常见的三个问题，并给出带出处的答案。',
    en: 'Search my knowledge base "{name}" for the three most common questions and answer them with sources.',
  },
  'kb.review.title': { zh: '让「{name}」出一份综述', en: 'Have "{name}" write a review' },
  'kb.review.why': { zh: '这个知识库已经收了 {files} 份文件', en: 'This knowledge base already holds {files} files' },
  'kb.review.prompt': {
    zh: '通读知识库「{name}」，写一份两页以内的综述：主要结论、彼此矛盾的地方、还缺什么材料。',
    en: 'Read knowledge base "{name}" and write a review of at most two pages: main findings, contradictions, and what material is missing.',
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

/** 按 key 取最小的一条（确定性：同 key 再按 id 升序）。 */
function minBy<T>(rows: T[], key: (r: T) => string): T | undefined {
  let best: T | undefined
  let bestKey = ''
  for (const r of rows) {
    const k = key(r)
    if (best === undefined || cmpStr(k, bestKey) < 0) {
      best = r
      bestKey = k
    }
  }
  return best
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

function kbEvidence(k: IdeaKbSource): IdeaEvidence {
  return { kind: 'kb', id: k.id, label: text(k.name) || k.id }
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

/** 已装能力（插件 + 技能）的两条规则。 */
function pluginRules(ctx: RuleCtx): RawIdea[] {
  const out: RawIdea[] = []
  const plugins = ctx.sources.plugins.filter((p) => p.enabled && p.toolsCount > 0)
  const p = minBy(plugins, (x) => x.slug)
  if (p) {
    out.push(
      card(ctx, {
        templateId: 'plugin.try',
        source: 'plugin',
        key: p.slug,
        vars: { name: text(p.name) || p.slug, slug: p.slug, tools: p.toolsCount },
        evidence: [pluginEvidence(p)],
        sortTs: 0,
      }),
    )
  }
  const skills = ctx.sources.skills.filter((s) => s.enabled)
  const s = minBy(skills, (x) => x.slug)
  if (s) {
    out.push(
      card(ctx, {
        templateId: 'skill.try',
        source: 'plugin',
        key: s.slug,
        vars: { name: text(s.name) || s.slug, slug: s.slug },
        evidence: [skillEvidence(s)],
        sortTs: 0,
      }),
    )
  }
  return out
}

/** 自动化（run + 审批）的三条规则。 */
function automationRules(ctx: RuleCtx): RawIdea[] {
  const out: RawIdea[] = []

  // 规则 7：最近失败的 run → 排障。
  const failed = newestBy(
    ctx.sources.runs.filter((r) => r.status !== 'ok'),
    (r) => r.ts,
    (r) => `${r.jobId}@${r.ts}`,
  )
  if (failed) {
    out.push(
      card(ctx, {
        templateId: 'automation.troubleshoot',
        source: 'automation',
        key: `${failed.jobId}@${failed.ts}`,
        vars: {
          job: failed.jobId,
          date: localDateStamp(failed.ts),
          detail: text(failed.message) || text(failed.tool) || failed.status,
        },
        evidence: [{ kind: 'run', id: `${failed.jobId}@${failed.ts}`, label: text(failed.tool) || failed.jobId }],
        sortTs: failed.ts,
      }),
    )
  }

  // 规则 8：最近成功的 run → 变成定时任务。
  const ok = newestBy(
    ctx.sources.runs.filter((r) => r.status === 'ok'),
    (r) => r.ts,
    (r) => `${r.jobId}@${r.ts}`,
  )
  if (ok && ok !== failed) {
    out.push(
      card(ctx, {
        templateId: 'automation.schedule',
        source: 'automation',
        key: `${ok.jobId}@${ok.ts}`,
        vars: { job: ok.jobId, date: localDateStamp(ok.ts) },
        evidence: [{ kind: 'run', id: `${ok.jobId}@${ok.ts}`, label: text(ok.tool) || ok.jobId }],
        sortTs: ok.ts,
      }),
    )
  }

  // 规则 9：被拒过的审批 → 换个做法（审批没有 runId，evidence 用 run 这一类，
  // id 带 `approval:` 前缀，和真 run id 区分得开）。
  const denied = newestBy(
    ctx.sources.approvals.filter((a) => !a.allow),
    (a) => a.ts,
    (a) => `${a.toolName}@${a.ts}`,
  )
  if (denied) {
    out.push(
      card(ctx, {
        templateId: 'approval.rethink',
        source: 'automation',
        key: `${denied.toolName}@${denied.ts}`,
        vars: { tool: denied.toolName, date: localDateStamp(denied.ts) },
        evidence: [
          { kind: 'run', id: `approval:${denied.ts}:${denied.toolName}`, label: denied.toolName },
        ],
        sortTs: denied.ts,
      }),
    )
  }
  return out
}

/** 知识库的两条规则。 */
function kbRules(ctx: RuleCtx): RawIdea[] {
  const out: RawIdea[] = []
  const kbs = [...ctx.sources.knowledgeBases].sort((a, b) => cmpStr(a.id, b.id))
  const first = kbs[0]
  if (first) {
    out.push(
      card(ctx, {
        templateId: 'kb.ask',
        source: 'kb',
        key: first.id,
        vars: { name: text(first.name) || first.id, files: first.fileCount },
        evidence: [kbEvidence(first)],
        sortTs: 0,
      }),
    )
  }
  // 规则 11：有文件的知识库 → 出一份综述。选题与上面不同，所以同一个库也可以再出
  // 一条（id 前缀是模板 id，两张卡不会撞）。
  const stocked = kbs.find((k) => k.fileCount > 0)
  if (stocked) {
    out.push(
      card(ctx, {
        templateId: 'kb.review',
        source: 'kb',
        key: stocked.id,
        vars: { name: text(stocked.name) || stocked.id, files: stocked.fileCount },
        evidence: [kbEvidence(stocked)],
        sortTs: 0,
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
    plugins.push(row)
  }
  const skills: IdeaSkillSource[] = []
  for (const r of list(box['skills'])) {
    const slug = s(r['slug'])
    if (!slug) continue
    const row: IdeaSkillSource = { slug, name: s(r['name']) || slug, enabled: r['enabled'] === true }
    const d = opt(r['description'])
    if (d) row.description = d
    skills.push(row)
  }
  const runs: IdeaRunSource[] = []
  for (const r of list(box['runs'])) {
    const jobId = s(r['jobId'])
    const ts = n(r['ts'])
    if (!jobId || !(ts > 0)) continue
    const row: IdeaRunSource = { jobId, ts, status: s(r['status']) || 'fail' }
    const tool = opt(r['tool'])
    if (tool) row.tool = tool
    const sid = opt(r['sessionId'])
    if (sid) row.sessionId = sid
    const msg = opt(r['message'])
    if (msg) row.message = msg
    runs.push(row)
  }
  const approvals: IdeaApprovalSource[] = []
  for (const r of list(box['approvals'])) {
    const toolName = s(r['toolName'])
    const ts = n(r['ts'])
    if (!toolName || !(ts > 0)) continue
    const row: IdeaApprovalSource = { ts, toolName, allow: r['allow'] === true, source: s(r['source']) }
    const sid = opt(r['sessionId'])
    if (sid) row.sessionId = sid
    approvals.push(row)
  }
  const knowledgeBases: IdeaKbSource[] = []
  for (const r of list(box['knowledgeBases'])) {
    const id = s(r['id'])
    if (!id) continue
    knowledgeBases.push({ id, name: s(r['name']) || id, fileCount: n(r['fileCount']) })
  }
  return { sessions, artifacts, plugins, skills, runs, approvals, knowledgeBases }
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
  const ctx: RuleCtx = { locale, sources: normalizeSources(sources) }

  const all: RawIdea[] = [
    ...sessionRules(ctx),
    ...artifactRules(ctx),
    ...pluginRules(ctx),
    ...automationRules(ctx),
    ...kbRules(ctx),
  ]

  // 归一化闸：prompt / evidence 空的卡一律丢掉（宁可少一条，不许出空卡）。
  const usable = all.filter((c) => text(c.title).length > 0 && text(c.prompt).length > 0 && c.evidence.length > 0)

  if (usable.length === 0) return genericStarters(locale)

  // 确定性排序：类别优先级 → 时间倒序 → id 升序。不读任何 Map/Set 的迭代序。
  usable.sort((a, b) => a.priority - b.priority || b.sortTs - a.sortTs || cmpStr(a.id, b.id))
  return usable.slice(0, MAX_IDEAS)
}
