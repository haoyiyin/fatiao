/**
 * usage.ts — 「动态」页旧记录数据源（lane B2-b），lane D 之后**只留给本 lane 之外的
 * 消费者**（`main/ideas/sources.ts#collectIdeaSources` 的 `records` 一路 + `rules.ts`
 * 的「空闲会话 / 有产出的会话」两条规则）。
 *
 * 为什么活动页不再用它：lane D 把「记录」改成了**事件级**（`activity/events.ts`，
 * 一个事件一行），产物也单列成 `activity/artifacts.ts`。活动页与 `activityIpc.ts`
 * 都不再 import 本模块；spec §4 Lane D-5 的「keep the module only if a lane-external
 * consumer needs it」正好命中 —— `ideas/sources.ts` 的 `IdeaSourceDeps.buildUsageRows`
 * 就是这个消费者，它的 `IdeaRecordSource` 按 `{ id, sessionId, sessionTitle, kind,
 * ts, artifactCount }` 读，删掉产物计数会让灵感规则丢掉「哪些会话产出过东西」这条
 * 唯一信号。因此本模块**保留原语义**（会话一行 + 产物计数），一行行为没改。
 *
 * 硬约束（不变）：
 *  1. **只读**：不写任何文件、不改两个 store、不注册 IPC。
 *  2. **绝不抛**：dataRoot 为空 / store 没初始化 / 索引坏掉 ⇒ `[]`。动态页宁可
 *     少一行，也不能白屏。
 *  3. **不 import electron**：纯逻辑，`usage.selfcheck.mjs` 在普通 node 里直接打。
 *
 * 为什么 summary 是中文：主进程侧的文案约定是「zh 兜底，渲染端按 locale 再本地化」
 * （同 sessionIpc 的 uploadErrorText 一族）。渲染端拿得到 `artifactCount`，所以
 * zh/en 由 `activity.usage.artifacts|browsed` 两条 i18n 键出；这里的 summary 是
 * 给自检和非渲染消费者（日志、诊断）的成品句子。
 */
import { listIndexEntries } from '../session/store'
import { listArtifactMeta } from '../artifact/store'

/** 记录里的一行（spec §B2 的 UsageRow，逐字段照抄）。 */
export interface UsageRow {
  id: string
  ts: number
  sessionId: string
  sessionTitle: string
  kind: 'chat' | 'artifact'
  /** 一句话中文（渲染端有 artifactCount，会按 locale 自己出词）。 */
  summary: string
  artifactCount: number
}

/** 默认最多多少行（页面一屏够用，别把上千条会话全灌进渲染进程）。 */
const DEFAULT_LIMIT = 100

/** 「有产物」的句子。 */
function artifactSummary(count: number): string {
  return `做了 ${count} 份产物`
}

/**
 * 「没产物」的句子。
 *
 * 轮数（「聊了 N 轮」）拿不到：本 lane 允许的两个来源里，会话索引只有标题和
 * 时间、产物索引只有元数据，都不带轮数；为了数轮数去解析 transcript 会多开一路
 * IO（而且是每会话一次），不值当 —— 取不到就按 spec 退到「浏览过这个会话」。
 */
const BROWSE_SUMMARY = '浏览过这个会话'

function asText(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

function asFinite(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

/**
 * `listIndexEntries()` 的一行（store 的真实形状，这里只用到 4 个字段）。
 * 写成结构化子集而不是 `Record<string, unknown>`：TS 不会为「把强类型对象当字典」
 * 开一道口子，而下面的读取本来就是防御式的（每个字段都过 typeof）。
 */
type SessionRow = {
  sessionId?: unknown
  title?: unknown
  firstMessageAt?: unknown
  createdAt?: unknown
}

/** `listArtifactMeta()` 的一行；只用 sessionId（其余字段不参与记录）。 */
type ArtifactRow = { sessionId?: unknown }

/** 会话索引；store 没初始化 / 索引坏掉 ⇒ 空（**绝不抛**）。 */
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

/** 产物索引；任何异常 ⇒ 空（这一路挂了也不影响会话行）。 */
function readArtifacts(): ArtifactRow[] {
  try {
    const rows: unknown = listArtifactMeta()
    if (!Array.isArray(rows)) return []
    const out: ArtifactRow[] = []
    for (const row of rows) {
      if (row && typeof row === 'object' && !Array.isArray(row)) out.push(row as ArtifactRow)
    }
    return out
  } catch {
    return []
  }
}

/**
 * 会话 + 产物 ⇒ 记录行，按 ts 倒序（最新在前），最多 `limit` 条。
 *
 * 行的来源**只有会话索引**：产物只用来给会话计数，不单独出行（一份产物没有自己的
 * 「会话」上下文，单列一行会让用户点不到任何东西）。活动页已改用事件行
 * （`activity/events.ts`）；本函数现在的唯一消费者是 `main/ideas/sources.ts`。
 *
 * `dataRoot` 为空串（主进程还没初始化）⇒ `[]`，一个文件都不读。
 */
export function buildUsageRows(dataRoot: string, limit = DEFAULT_LIMIT): UsageRow[] {
  try {
    if (typeof dataRoot !== 'string' || dataRoot.trim() === '') return []
    const want = typeof limit === 'number' && Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : DEFAULT_LIMIT

    const artifacts = readArtifacts()
    const artifactCountBySession = new Map<string, number>()
    for (const a of artifacts) {
      const sessionId = asText(a.sessionId)
      if (!sessionId) continue
      artifactCountBySession.set(sessionId, (artifactCountBySession.get(sessionId) ?? 0) + 1)
    }

    const rows: UsageRow[] = []
    for (const s of readSessions()) {
      const sessionId = asText(s.sessionId)
      if (!sessionId) continue
      // firstMessageAt ?? createdAt（同 ideas/sources.ts#toSessions 的取值口径）。
      const ts = asFinite(s.firstMessageAt) ?? asFinite(s.createdAt)
      if (ts === null) continue // 没有可用的时刻 ⇒ 排不进时间线
      const artifactCount = artifactCountBySession.get(sessionId) ?? 0
      rows.push({
        id: `usage:${sessionId}`,
        ts,
        sessionId,
        sessionTitle: asText(s.title),
        kind: artifactCount > 0 ? 'artifact' : 'chat',
        summary: artifactCount > 0 ? artifactSummary(artifactCount) : BROWSE_SUMMARY,
        artifactCount,
      })
    }

    // 最新在前。ts 相同按 id 升序，保证输出与 index.json 里的行序无关（确定性）。
    rows.sort((a, b) => b.ts - a.ts || a.id.localeCompare(b.id))
    return rows.length > want ? rows.slice(0, want) : rows
  } catch {
    // 「绝不抛」的最后一道闸：任何没预料到的形状/IO 都退化成空列表。
    return []
  }
}
