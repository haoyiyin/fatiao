/**
 * dismissed.ts — #169 灵感页「删掉这条灵感」（只写这一份小文件，纯 node、不 import electron）。
 *
 * SoR = `<dataRoot>/ideas/dismissed.json`，形状 `{ ids: string[] }`：
 *  - **去重**：同一个 id 只留一条（后写的算"更新"，挪到末尾）；
 *  - **上限 500**：满了丢**最旧**的（数组头），新 id 追加到尾部；
 *  - **读绝不抛**：文件不在 / 坏 JSON / 顶层形状不对 / 不是 string 的元素 ⇒ 一律当空，
 *    灵感页宁可"少记一条删除"也不能白屏（和 sources.ts 同一套容错口径）。
 *
 * 为什么单独一个文件而不是塞进 ipc.ts：ipc.ts 顶部 import electron，只有
 * `node --import tsx` + stub 才能跑；本模块要能在**普通 node** 里直接打往返
 * （dismissed.selfcheck.mjs），所以 fs 也不许出现在 rules.ts（那边必须保持纯函数）。
 *
 * 写失败的语义：`dismissIdea` 会**抛**（mkdir/write 的原始错误）。调用侧
 * （ipc.ts 的 `ideas:dismiss`）把它收敛成 `{ok:false}` 信封，渲染端据此回滚乐观更新。
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

/** 最多记多少条（超了丢最旧的）。 */
export const MAX_DISMISSED_IDS = 500

/** `<dataRoot>/ideas/dismissed.json`（dataRoot 空串时也给出一个可判定的路径）。 */
export function dismissedFilePath(dataRoot: string): string {
  const root = typeof dataRoot === 'string' ? dataRoot : ''
  return join(root, 'ideas', 'dismissed.json')
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v)
}

/**
 * 读已删除的 id 列表。**绝不抛**：坏 JSON / 缺文件 / 非数组 ⇒ `[]`。
 * 输出保持文件里的顺序（旧 → 新），并顺手去重（手改过的文件也不炸）。
 */
export function listDismissed(dataRoot: string): string[] {
  try {
    const root = typeof dataRoot === 'string' ? dataRoot : ''
    if (!root) return []
    const fp = dismissedFilePath(root)
    if (!existsSync(fp)) return []
    const raw = JSON.parse(readFileSync(fp, 'utf8')) as unknown
    if (!isRecord(raw)) return []
    const ids = raw['ids']
    if (!Array.isArray(ids)) return []
    const out: string[] = []
    const seen = new Set<string>()
    for (const v of ids) {
      if (typeof v !== 'string') continue
      const id = v.trim()
      if (!id || seen.has(id)) continue
      seen.add(id)
      out.push(id)
    }
    return out
  } catch {
    return []
  }
}

/**
 * 把 id 记进 dismissed.json（读-改-写）。
 *
 * - 空 dataRoot / 空 id：**什么都不做**（当成 no-op，不抛 —— 参数错是 IPC 层的事）；
 * - 已存在：不重复追加，只把它挪到末尾（"最近删除的"排在最后）；
 * - 超过 `MAX_DISMISSED_IDS`：从数组头丢，保留最近的 500 条；
 * - 目录不存在就 `mkdirSync(recursive)`；写盘失败**抛**，让 IPC 层回 `{ok:false}`。
 */
export function dismissIdea(dataRoot: string, id: string): void {
  const root = typeof dataRoot === 'string' ? dataRoot : ''
  const clean = typeof id === 'string' ? id.trim() : ''
  if (!root || !clean) return

  const next = listDismissed(root).filter((x) => x !== clean)
  next.push(clean)
  const capped = next.length > MAX_DISMISSED_IDS ? next.slice(next.length - MAX_DISMISSED_IDS) : next

  const fp = dismissedFilePath(root)
  mkdirSync(dirname(fp), { recursive: true })
  writeFileSync(fp, JSON.stringify({ ids: capped }, null, 2), 'utf8')
}

/**
 * 过滤掉已删除的 id（保留输入顺序；坏输入 ⇒ 原样返回副本）。
 * 生成卡片的那一步用它 —— 单一实现，ipc.ts 与自检都调这一个函数。
 */
export function filterDismissed<T extends { id: string }>(cards: T[], dismissed: readonly string[]): T[] {
  if (!Array.isArray(cards)) return []
  const gone = new Set<string>()
  for (const id of Array.isArray(dismissed) ? dismissed : []) {
    if (typeof id === 'string' && id) gone.add(id)
  }
  if (gone.size === 0) return [...cards]
  return cards.filter((c) => !gone.has(c?.id))
}
