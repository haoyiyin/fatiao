/**
 * sources.ts — #169 灵感页的素材采集（只读、绝不抛）。
 *
 * 灵感卡不是凭空造的：每一条都要能指向一个真实的「东西」。素材只有三类，
 * 全部是宿主的**第一方**数据：
 *
 *  1. 会话（session/store.ts#listIndexEntries）
 *  2. 产物（artifact/store.ts#listArtifactMeta）
 *  3. 「动态」页的记录（activity/usage.ts#buildUsageRows —— 会话 + 产物计数的
 *     复盘视图，用户口径：「新增动态页面下的记录类目的内容」）
 *
 * 知识库 / 审批 / 自动化**故意不读**：它们的数据由外部插件写（knowledge 包的
 * index.json、automation 的 pluginJobs.json、审批的 logs/approvals.jsonl），
 * 插件没装或没开时这些文件不该参与灵感生成。
 *
 * 硬约束（§0 规则 4/5）：
 *  1. **只读**：不写任何文件、不改任何 store、不注册 IPC。
 *  2. **绝不抛**：任何一路取不到（dataRoot 没初始化、文件不在、坏 JSON、目录
 *     权限）都退化成空数组 —— 灵感页宁可少一条建议，也不能白屏。
 *  3. **不 import electron**：纯 node，selfcheck / 单测能在普通 node 里跑。
 */
import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { listIndexEntries } from '../session/store'
import { listArtifactMeta } from '../artifact/store'
import { listPlugins } from '../pluginsStore'
import { listSkills } from '../skillsStore'
import { buildUsageRows } from '../activity/usage'

// ── 输出形状（全部是「已经在磁盘上的事实」，没有一个派生猜测） ──────────────

export interface IdeaSessionSource {
  id: string
  /** 首条用户消息摘要；索引里没有就是空串（渲染端不显示空标题）。 */
  title: string
  /** firstMessageAt ?? createdAt —— 用于「最近」排序。 */
  updatedAt: number
  /** 这个会话里已经有多少份产物（由 artifacts 一路按 sessionId 统计）。 */
  artifactCount: number
}

export interface IdeaArtifactSource {
  id: string
  sessionId: string
  title: string
  /** 'doc' | 'sheet' | 'app' | 'file' …（ArtifactFormat 原样透传） */
  format: string
  /** 'draft' | 'final' */
  status: string
  updatedAt: number
}

export interface IdeaPluginSource {
  slug: string
  name: string
  enabled: boolean
  toolsCount: number
  description?: string
  /**
   * 最近一次使用时间（epoch ms）。**只在来源行真的带这个字段时才存在** ——
   * pluginsStore 现在没有这一列，所以正常情况这里是 undefined；有没有都不影响
   * 生成（rules.ts 只把它当排序信号，缺省 0）。
   */
  lastUsedAt?: number
}

export interface IdeaSkillSource {
  slug: string
  name: string
  enabled: boolean
  description?: string
  /** 同 `IdeaPluginSource.lastUsedAt`（可选的使用信号）。 */
  lastUsedAt?: number
}

/** 「动态」页的一条记录（usage.ts#UsageRow 的只读投影）。 */
export interface IdeaRecordSource {
  id: string
  sessionId: string
  sessionTitle: string
  /** 'chat' = 只是聊过；'artifact' = 这个会话产出过东西。 */
  kind: string
  ts: number
  artifactCount: number
}

/** rules.ts 的唯一入参。任何一路为空都合法（空数组 = 这一路没有素材）。 */
export interface IdeasSources {
  sessions: IdeaSessionSource[]
  artifacts: IdeaArtifactSource[]
  plugins: IdeaPluginSource[]
  skills: IdeaSkillSource[]
  records: IdeaRecordSource[]
}

/** 每一路最多读多少条（再多的素材也会在 rules 里被裁到个位数）。 */
export const SOURCE_ROW_LIMIT = 40

// ── 注入缝（selfcheck / 未来换 SoR 用） ────────────────────────────────────

export interface IdeaSourceDeps {
  listIndexEntries: () => unknown
  listArtifactMeta: () => unknown
  listPlugins: (dataRoot: string) => unknown
  listSkills: (dataRoot: string) => unknown
  /** 「动态」记录（usage.ts#buildUsageRows 的形状）。 */
  buildUsageRows: (dataRoot: string, limit: number) => unknown
}

const DEFAULT_DEPS: IdeaSourceDeps = {
  listIndexEntries: () => listIndexEntries(),
  listArtifactMeta: () => listArtifactMeta(),
  listPlugins: (dataRoot) => listPlugins(dataRoot),
  listSkills: (dataRoot) => listSkills(dataRoot),
  buildUsageRows: (dataRoot, limit) => buildUsageRows(dataRoot, limit),
}

// ── 小工具（全部防御式：类型不对就当没有） ────────────────────────────────

function isObj(v: unknown): v is Record<string, unknown> {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v)
}

function str(v: unknown): string {
  return typeof v === 'string' ? v : ''
}

function num(v: unknown, fallback = 0): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : fallback
}

function rows(v: unknown): Record<string, unknown>[] {
  if (!Array.isArray(v)) return []
  const out: Record<string, unknown>[] = []
  for (const it of v) if (isObj(it)) out.push(it)
  return out
}

/** 跑一个取数器：抛异常 / 返回非数组 ⇒ 空数组。这就是「绝不抛」的实现点。 */
function safeRows(fn: () => unknown): Record<string, unknown>[] {
  try {
    return rows(fn())
  } catch {
    return []
  }
}

function optStr(v: unknown): string | undefined {
  const s = str(v)
  return s.length > 0 ? s : undefined
}

/** 可选的时间戳：非有限数 / <= 0 / 不是数字 ⇒ undefined（不编造使用信号）。 */
function optTs(v: unknown): number | undefined {
  const n = num(v, 0)
  return n > 0 ? n : undefined
}

// ── 各路映射 ──────────────────────────────────────────────────────────────

function toSessions(raw: Record<string, unknown>[], artifacts: IdeaArtifactSource[]): IdeaSessionSource[] {
  const countBySession = new Map<string, number>()
  for (const a of artifacts) {
    countBySession.set(a.sessionId, (countBySession.get(a.sessionId) ?? 0) + 1)
  }
  const out: IdeaSessionSource[] = []
  for (const r of raw) {
    const id = str(r.sessionId)
    if (!id) continue
    out.push({
      id,
      title: str(r.title),
      updatedAt: num(r.firstMessageAt, num(r.createdAt)),
      artifactCount: countBySession.get(id) ?? 0,
    })
  }
  return out
}

function toArtifacts(raw: Record<string, unknown>[]): IdeaArtifactSource[] {
  const out: IdeaArtifactSource[] = []
  for (const r of raw) {
    const id = str(r.id)
    const sessionId = str(r.sessionId)
    if (!id || !sessionId) continue
    out.push({
      id,
      sessionId,
      title: str(r.title),
      format: str(r.format),
      status: str(r.status),
      updatedAt: num(r.updatedAt),
    })
  }
  return out
}

function toPlugins(raw: Record<string, unknown>[]): IdeaPluginSource[] {
  const out: IdeaPluginSource[] = []
  for (const r of raw) {
    const slug = str(r.slug)
    if (!slug) continue
    const row: IdeaPluginSource = {
      slug,
      name: str(r.name) || slug,
      enabled: r.enabled === true,
      toolsCount: num(r.toolsCount),
    }
    const desc = optStr(r.description)
    if (desc) row.description = desc
    const used = optTs(r.lastUsedAt)
    if (used !== undefined) row.lastUsedAt = used
    out.push(row)
  }
  return out
}

function toSkills(raw: Record<string, unknown>[]): IdeaSkillSource[] {
  const out: IdeaSkillSource[] = []
  for (const r of raw) {
    const slug = str(r.slug)
    if (!slug) continue
    const row: IdeaSkillSource = {
      slug,
      name: str(r.name) || slug,
      enabled: r.enabled === true,
    }
    const desc = optStr(r.description)
    if (desc) row.description = desc
    const used = optTs(r.lastUsedAt)
    if (used !== undefined) row.lastUsedAt = used
    out.push(row)
  }
  return out
}

function toRecords(raw: Record<string, unknown>[]): IdeaRecordSource[] {
  const out: IdeaRecordSource[] = []
  for (const r of raw) {
    const id = str(r.id)
    const sessionId = str(r.sessionId)
    const ts = num(r.ts)
    if (!id || !sessionId || !(ts > 0)) continue
    out.push({
      id,
      sessionId,
      sessionTitle: str(r.sessionTitle),
      kind: str(r.kind) || 'chat',
      ts,
      artifactCount: num(r.artifactCount),
    })
  }
  return out
}

// ── 入口 ──────────────────────────────────────────────────────────────────

/**
 * UI 语言（主进程侧的镜像）：`<dataRoot>/ui-locale` 是 tray.ts 一直在写的那份
 * （tray.ts:122-141，sandboxed seat 也靠它）；退到 `FATIAO_UI_LOCALE`，再退到 'zh'。
 * 取不到/坏内容 ⇒ 'zh'，**不抛**（只影响模板句子的 zh/en 选择）。
 *
 * 不直接 import tray.ts：那个模块 import electron，而本文件要能在普通 node 里跑。
 */
export function readUiLocale(dataRoot: string): string {
  try {
    if (typeof dataRoot === 'string' && dataRoot) {
      const fp = join(dataRoot, 'ui-locale')
      if (existsSync(fp)) {
        const raw = readFileSync(fp, 'utf8').trim()
        if (raw) return raw
      }
    }
  } catch {
    /* 读不到就往下退 */
  }
  const env = typeof process !== 'undefined' ? process.env['FATIAO_UI_LOCALE'] : undefined
  return typeof env === 'string' && env ? env : 'zh'
}

/**
 * 采集全部素材。**永不抛**：任何一路炸了都只让那一路为空。
 *
 * `dataRoot` 传空串（主进程还没初始化）时，需要磁盘的那几路直接当空 —— 会话索引
 * 那两路读的是 store 自己的 dataRoot 状态，它们内部也会抛，由 safeRows 兜住。
 */
export function collectIdeaSources(
  dataRoot: string,
  deps: Partial<IdeaSourceDeps> = {},
): IdeasSources {
  const d: IdeaSourceDeps = { ...DEFAULT_DEPS, ...deps }
  const root = typeof dataRoot === 'string' ? dataRoot : ''

  const artifactRows = safeRows(() => d.listArtifactMeta())
  const artifacts = toArtifacts(artifactRows)

  const sessions = toSessions(safeRows(() => d.listIndexEntries()), artifacts)

  const plugins = root ? toPlugins(safeRows(() => d.listPlugins(root))) : []
  const skills = root ? toSkills(safeRows(() => d.listSkills(root))) : []
  const records = root ? toRecords(safeRows(() => d.buildUsageRows(root, SOURCE_ROW_LIMIT))) : []

  // 每一路都裁到上限：rules 只吃最近的那几条，读再多也没用。
  return {
    sessions: sessions.slice(0, SOURCE_ROW_LIMIT),
    artifacts: artifacts.slice(0, SOURCE_ROW_LIMIT),
    plugins: plugins.slice(0, SOURCE_ROW_LIMIT),
    skills: skills.slice(0, SOURCE_ROW_LIMIT),
    records: records.slice(0, SOURCE_ROW_LIMIT),
  }
}

// ── 素材指纹（§3.2：数据没变就不重算） ────────────────────────────────────

/**
 * 「稳定字符串化」：对象键按字典序输出（不依赖插入顺序），数组保持原有顺序
 * （数组顺序本身是素材的一部分；采集侧已经按 store 的确定性顺序给出）。
 * 非有限数字统一写成 `null`（`JSON.stringify(NaN)` 本来就是 `null`，这里显式化），
 * `undefined` 的对象键直接跳过 —— 同一个逻辑值不会因为「有没有这个键」而算出两个 hash。
 */
function stableStringify(value: unknown): string {
  if (value === null || typeof value === 'number' || typeof value === 'boolean') return JSON.stringify(value)
  if (typeof value === 'string') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map((v) => stableStringify(v === undefined ? null : v)).join(',')}]`
  if (value && typeof value === 'object') {
    const obj = value as Record<string, unknown>
    const keys = Object.keys(obj)
      .filter((k) => obj[k] !== undefined)
      .sort()
    return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(obj[k])}`).join(',')}}`
  }
  return 'null'
}

/**
 * 素材指纹（§3.2）：稳定字符串化 → sha1（`node:crypto`，不引依赖）。
 *
 * 用途：`ideas:cards` 的 `refresh:false` 先采一次素材算指纹，和磁盘缓存里的
 * `sourcesHash` 比 —— 一样就**一次模型都不问**，直接回缓存；不一样才在后台重算。
 *
 * 契约：**同样的输入 ⇒ 同样的 hash**（对象键顺序、进程、机器都无关）。
 * 任何脏输入都不抛：`undefined` / 循环引用之外的怪值只会变成不同的字符串。
 */
export function hashIdeaSources(sources: unknown): string {
  let text: string
  try {
    text = stableStringify(sources)
  } catch {
    text = 'null'
  }
  return createHash('sha1').update(text, 'utf8').digest('hex')
}

/** 空素材（selfcheck / 兜底用）。 */
export function emptyIdeaSources(): IdeasSources {
  return { sessions: [], artifacts: [], plugins: [], skills: [], records: [] }
}
