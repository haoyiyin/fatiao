/**
 * artifacts.ts — 「产物」栏的数据源（lane D，spec §4 Lane D-4）。
 *
 * 产物从「记录」里搬出来单列一类（用户口径）：每一行说清「这是什么」，
 * 点一下在**它所属会话**的右侧面板里打开（`ui/selectArtifact`）。
 *
 * 一行 = 一条产物元数据 + 它所属会话的标题：
 *   { id, artifactId, sessionId, title, format, status, ts, exists }
 *
 * `exists` 是渲染端「能不能点」的唯一依据，两个条件都满足才是 true：
 *   1. 产物本身还加载得出来（`<dataRoot>/artifacts/<id>.json` 还在，而且不是
 *      损坏后被 quarantine 掉的那份 —— 走 store 自己的 `loadArtifact`）；
 *   2. 它所属的会话没被删除（`isSessionDeleted` 墓碑）**且**索引条目还在
 *      （会话被拖走后点进去只会切到一个空白的「会话不存在」）。
 *
 * 硬约束：
 *  1. **只读**：不写文件、不动 store、不注册 IPC。
 *  2. **绝不抛**：store 没初始化 / 索引坏 / 单条 load 抛 ⇒ 那一条 exists=false，
 *     整路最差是空数组。活动页宁可少一行，也不能白屏。
 *  3. **不给渲染端内部路径**：只给 meta 里的字段（标题/格式/状态/时间），
 *     文件路径一个都不外泄（这是 internal 用途的行）。
 */
import { loadArtifact, listArtifactMeta } from '../artifact/store'
import { getSessionEntry, isSessionDeleted } from '../session/store'

/** 「产物」栏的一行（spec §4 Lane D-4 的字段，逐条照抄）。 */
export interface ActivityArtifactRow {
  /** 行 id（`artifact:<artifactId>`；和审批/事件行不撞）。 */
  id: string
  artifactId: string
  sessionId: string
  /** 产物自己的标题（store 的 meta.title，非空）。 */
  title: string
  /** ArtifactFormat 原样透传（'document' | 'word' | 'app' | 'file' …）。 */
  format: string
  /** 'draft' | 'final' 原样透传。 */
  status: string
  /** meta.updatedAt（毫秒）。 */
  ts: number
  /** true = 还能打开（文件/meta 可加载 **且** 会话未删）；false = 死链，渲染成纯文本。 */
  exists: boolean
}

/** 默认条数。 */
export const ARTIFACTS_DEFAULT_LIMIT = 100
/** 上限（IPC zod 也是 200）。 */
export const ARTIFACTS_MAX_LIMIT = 200

function asText(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

function asFinite(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

function resolveLimit(limit: unknown): number {
  if (typeof limit !== 'number' || !Number.isFinite(limit) || limit <= 0) return ARTIFACTS_DEFAULT_LIMIT
  return Math.min(ARTIFACTS_MAX_LIMIT, Math.max(1, Math.floor(limit)))
}

/** 会话还活着吗（没墓碑 + 索引条目还在）。任何异常都当「不在」。 */
function sessionAlive(sessionId: string): boolean {
  if (!sessionId) return false
  try {
    if (isSessionDeleted(sessionId) === true) return false
    return getSessionEntry(sessionId) !== null
  } catch {
    return false
  }
}

/**
 * 产物索引的原始行 ⇒ 已排序、已裁剪的元数据（**纯函数**，不读盘、不探活）。
 *
 * 单独导出是为了让自检能直接喂脏数据：真 `listArtifactMeta()` 遇到 null 行会先在
 * 它自己的 `sort` 上抛，脏行根本到不了这里 —— 那样「脏行过滤」就成了测不到的
 * 防御代码。这里把过滤 + 排序 + 裁剪单独钉住。
 *
 * 规则：非对象 / 数组 / 缺 id / 缺 sessionId / updatedAt 不是有限数字 ⇒ 跳过那一条；
 * 其余字段一律 `asText`（拿不到就是空串）。排序：ts 倒序，同 ts 按 id 升序（确定性）。
 */
export function normalizeArtifactMeta(
  raw: unknown,
  limit: number,
): { id: string; sessionId: string; title: string; format: string; status: string; ts: number }[] {
  if (!Array.isArray(raw)) return []
  const want = resolveLimit(limit)
  const metas: { id: string; sessionId: string; title: string; format: string; status: string; ts: number }[] = []
  for (const row of raw) {
    if (!row || typeof row !== 'object' || Array.isArray(row)) continue
    const r = row as Record<string, unknown>
    const artifactId = asText(r['id'])
    const sessionId = asText(r['sessionId'])
    const ts = asFinite(r['updatedAt'])
    if (!artifactId || !sessionId || ts === null) continue
    metas.push({
      id: artifactId,
      sessionId,
      title: asText(r['title']),
      format: asText(r['format']),
      status: asText(r['status']),
      ts,
    })
  }
  // 最新在前；同 ts 按 id 升序（确定性）。**先裁再 load**：只为要展示的行探活。
  metas.sort((a, b) => b.ts - a.ts || a.id.localeCompare(b.id))
  return metas.length > want ? metas.slice(0, want) : metas
}

/**
 * 产物索引 ⇒ 产物行（最新在前、截到 limit）。
 *
 * `dataRoot` 只用来做「主进程还没初始化」的短路（真读盘走 store 的 dataRoot 状态）；
 * 空串 ⇒ `[]`，一个文件都不读。
 *
 * `loadArtifact` 是 async（store 的公开 API），所以本函数也是 async。所有 load
 * 并行发出，单条失败只影响那一条的 `exists`。
 */
export async function buildArtifactRows(
  dataRoot: string,
  limit = ARTIFACTS_DEFAULT_LIMIT,
): Promise<ActivityArtifactRow[]> {
  try {
    if (typeof dataRoot !== 'string' || dataRoot.trim() === '') return []
    const want = resolveLimit(limit)

    let raw: unknown
    try {
      raw = listArtifactMeta()
    } catch {
      return []
    }
    if (!Array.isArray(raw)) return []

    const page = normalizeArtifactMeta(raw, want)

    const rows = await Promise.all(
      page.map(async (m): Promise<ActivityArtifactRow> => {
        let loadable = false
        try {
          loadable = (await loadArtifact(m.id)) !== null
        } catch {
          loadable = false
        }
        return {
          id: `artifact:${m.id}`,
          artifactId: m.id,
          sessionId: m.sessionId,
          title: m.title,
          format: m.format,
          status: m.status,
          ts: m.ts,
          exists: loadable && sessionAlive(m.sessionId),
        }
      }),
    )
    return rows
  } catch {
    // 「绝不抛」的最后一道闸。
    return []
  }
}
