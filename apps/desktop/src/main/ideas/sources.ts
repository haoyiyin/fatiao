/**
 * sources.ts — #169 灵感页的素材采集（只读、绝不抛）。
 *
 * 灵感卡不是凭空造的：每一条都要能指向一个真实的「东西」（会话 / 产物 /
 * 插件技能 / 自动化 run / 审批 / 知识库）。本模块只做一件事 —— 把这些**既有**
 * SoR（source of truth）摊平成 rules.ts 能吃的普通对象，一个字段都不写回。
 *
 * 硬约束（§0 规则 4/5）：
 *  1. **只读**：不写任何文件、不改任何 store、不注册 IPC。
 *  2. **绝不抛**：任何一路取不到（dataRoot 没初始化、文件不在、坏 JSON、目录
 *     权限）都退化成空数组 —— 灵感页宁可少一条建议，也不能白屏。
 *  3. **不 import electron**：纯 node，selfcheck / 单测能在普通 node 里跑。
 *
 * 每一路的出处（都是既有模块，本 lane 一行不改）：
 *  - session/store.ts#listIndexEntries（会话索引；`title` 可能缺 → 空串）
 *  - artifact/store.ts#listArtifactMeta（产物元数据；无内容、只有 head）
 *  - pluginsStore.ts#listPlugins（已装插件；`enabled` 由 disabled.json 决定）
 *  - skillsStore.ts#listSkills（已装技能；`enabled` 同上）
 *  - activity/automationRuns.ts#readAutomationRuns（`<dataRoot>/pluginJobs.json`）
 *  - activity/approvals.ts#readRecentApprovals（`<dataRoot>/logs/approvals.jsonl`）
 *  - 知识库：`<dataRoot>/knowledge/index.json`（knowledge 包 store 的 SoR，
 *    形状 `{version, kbs:[{id,name,createdAt,files}]}`，见
 *    resources/plugins/knowledge/kb-node/store/index.mjs:90-117 与 types.mjs:158-168）。
 *    这里刻意**不**走 hostBridge 的 `knowledge:list` 通道：knowledgeShell.ts 只导出
 *    `registerKnowledgeIpc`（且 import electron），纯模块不能引它；而 index.json
 *    本来就是那份列表的正本，只读它等于读同一个 SoR。
 */
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { listIndexEntries } from '../session/store'
import { listArtifactMeta } from '../artifact/store'
import { listPlugins } from '../pluginsStore'
import { listSkills } from '../skillsStore'
import { readAutomationRuns } from '../activity/automationRuns'
import { readRecentApprovals } from '../activity/approvals'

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
}

export interface IdeaSkillSource {
  slug: string
  name: string
  enabled: boolean
  description?: string
}

export interface IdeaRunSource {
  jobId: string
  ts: number
  status: string
  tool?: string
  sessionId?: string
  message?: string
}

export interface IdeaApprovalSource {
  ts: number
  toolName: string
  allow: boolean
  source: string
  sessionId?: string
}

export interface IdeaKbSource {
  id: string
  name: string
  fileCount: number
}

/** rules.ts 的唯一入参。任何一路为空都合法（空数组 = 这一路没有素材）。 */
export interface IdeasSources {
  sessions: IdeaSessionSource[]
  artifacts: IdeaArtifactSource[]
  plugins: IdeaPluginSource[]
  skills: IdeaSkillSource[]
  runs: IdeaRunSource[]
  approvals: IdeaApprovalSource[]
  knowledgeBases: IdeaKbSource[]
}

/** 每一路最多读多少条（再多的素材也会在 rules 里被裁到个位数）。 */
export const SOURCE_ROW_LIMIT = 40

// ── 注入缝（selfcheck / 未来换 SoR 用） ────────────────────────────────────

export interface IdeaSourceDeps {
  listIndexEntries: () => unknown
  listArtifactMeta: () => unknown
  listPlugins: (dataRoot: string) => unknown
  listSkills: (dataRoot: string) => unknown
  readAutomationRuns: (dataRoot: string, limit: number) => unknown
  readRecentApprovals: (dataRoot: string, limit: number) => unknown
  /** 知识库列表（读 index.json，返回 {kbs:[{id,name,files}]} 形状）。 */
  readKnowledgeIndex: (dataRoot: string) => unknown
}

const DEFAULT_DEPS: IdeaSourceDeps = {
  listIndexEntries: () => listIndexEntries(),
  listArtifactMeta: () => listArtifactMeta(),
  listPlugins: (dataRoot) => listPlugins(dataRoot),
  listSkills: (dataRoot) => listSkills(dataRoot),
  readAutomationRuns: (dataRoot, limit) => readAutomationRuns(dataRoot, limit),
  readRecentApprovals: (dataRoot, limit) => readRecentApprovals(dataRoot, limit),
  readKnowledgeIndex: (dataRoot) => readKnowledgeIndexFile(dataRoot),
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
    out.push(row)
  }
  return out
}

function toRuns(raw: Record<string, unknown>[]): IdeaRunSource[] {
  const out: IdeaRunSource[] = []
  for (const r of raw) {
    const jobId = str(r.jobId)
    const ts = num(r.ts)
    if (!jobId || !(ts > 0)) continue
    const row: IdeaRunSource = { jobId, ts, status: str(r.status) || 'fail' }
    const tool = optStr(r.tool)
    if (tool) row.tool = tool
    const sid = optStr(r.sessionId)
    if (sid) row.sessionId = sid
    const msg = optStr(r.message)
    if (msg) row.message = msg
    out.push(row)
  }
  return out
}

function toApprovals(raw: Record<string, unknown>[]): IdeaApprovalSource[] {
  const out: IdeaApprovalSource[] = []
  for (const r of raw) {
    const toolName = str(r.toolName)
    const ts = num(r.ts)
    if (!toolName || !(ts > 0)) continue
    const row: IdeaApprovalSource = { ts, toolName, allow: r.allow === true, source: str(r.source) }
    const sid = optStr(r.sessionId)
    if (sid) row.sessionId = sid
    out.push(row)
  }
  return out
}

function toKbs(raw: Record<string, unknown>[]): IdeaKbSource[] {
  const out: IdeaKbSource[] = []
  for (const r of raw) {
    const id = str(r.id)
    if (!id) continue
    out.push({ id, name: str(r.name) || id, fileCount: Array.isArray(r.files) ? r.files.length : 0 })
  }
  return out
}

/**
 * `<dataRoot>/knowledge/index.json` → `{kbs:[…]}`。缺文件 / 坏 JSON / 顶层形状不对
 * ⇒ 空数组（和 knowledge 包自己的 `loadIndex()` 同一套容错）。
 *
 * 只读：本函数绝不 rename 坏文件（包那边会 `.bak` 归档，那是它的 SoR，不归我们）。
 */
export function readKnowledgeIndexFile(dataRoot: string): { kbs: Record<string, unknown>[] } {
  try {
    const fp = join(dataRoot, 'knowledge', 'index.json')
    if (!existsSync(fp)) return { kbs: [] }
    const raw = JSON.parse(readFileSync(fp, 'utf8')) as unknown
    if (!isObj(raw) || !Array.isArray(raw.kbs)) return { kbs: [] }
    return { kbs: rows(raw.kbs) }
  } catch {
    return { kbs: [] }
  }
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
  const runs = root ? toRuns(safeRows(() => d.readAutomationRuns(root, SOURCE_ROW_LIMIT))) : []
  const approvals = root ? toApprovals(safeRows(() => d.readRecentApprovals(root, SOURCE_ROW_LIMIT))) : []
  const kbIndex = root ? safeKnowledge(d, root) : []

  // 每一路都裁到上限：rules 只吃最近的那几条，读再多也没用。
  return {
    sessions: sessions.slice(0, SOURCE_ROW_LIMIT),
    artifacts: artifacts.slice(0, SOURCE_ROW_LIMIT),
    plugins: plugins.slice(0, SOURCE_ROW_LIMIT),
    skills: skills.slice(0, SOURCE_ROW_LIMIT),
    runs: runs.slice(0, SOURCE_ROW_LIMIT),
    approvals: approvals.slice(0, SOURCE_ROW_LIMIT),
    knowledgeBases: kbIndex.slice(0, SOURCE_ROW_LIMIT),
  }
}

function safeKnowledge(d: IdeaSourceDeps, root: string): IdeaKbSource[] {
  try {
    const raw = d.readKnowledgeIndex(root)
    if (!isObj(raw)) return []
    return toKbs(rows(raw.kbs))
  } catch {
    return []
  }
}

/** 空素材（selfcheck / 兜底用）。 */
export function emptyIdeaSources(): IdeasSources {
  return { sessions: [], artifacts: [], plugins: [], skills: [], runs: [], approvals: [], knowledgeBases: [] }
}
