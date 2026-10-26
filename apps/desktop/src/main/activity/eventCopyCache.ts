/**
 * eventCopyCache.ts — #177 事件行 LLM 文案的**磁盘缓存**（事件行版本的灵感页缓存）。
 *
 * 用户口径：打开「动态」页时行要立刻出现（模板句一秒都不等），LLM 文案是**后台**
 * 补上去的。所以缓存是这一页的 SoR：命中就覆盖 summary/subtitle，没命中就先给模板、
 * 后台改写、写完再推给渲染端。
 *
 * 落盘形状（spec 原样）：
 *   `<dataRoot>/activity/event-copy.json`
 *   `{ version: 2, at: number, locale: string, items: { id, title, subtitle, emoji, fingerprint }[] }`
 *
 * #177 addendum：版本 1 → 2 —— 缓存行多了 `emoji`（LLM 按事件内容自由发挥的那枚表情）。
 * 老 v1 文件一律当「没有缓存」：旧文案没有 emoji，命中它就没法画行。
 *
 * 三条硬约束：
 *  1. **原子写**：复用 `settings/store.ts#atomicWriteFileSync`（同目录 tmp + rename，
 *     带 Windows EPERM/EBUSY 退避）。半写的 JSON 会让下一次读退化成「没有缓存」，
 *     也就是每次打开都重新问模型 —— 正是这次要避免的浪费。
 *  2. **读绝不抛**：文件不在 / 坏 JSON / 形状不对 / dataRoot 空 ⇒ `null`
 *     （`null` 的语义 = 「这一行没有可用文案」，调用侧用模板句）。
 *  3. **空 items 不落盘**：`writeCache` 直接拒绝写（返回 `null`），上一次的缓存原样
 *     保留 —— 否则一次模型抽风会把好文案清空。
 *
 * 指纹（spec 原样）：
 *   `sha256(id|messageCount|artifactCount|locale|${messages.join('\n')})`
 * 内容变了（消息数 / 产物数 / 语言 / 消息正文）⇒ 那一行的指纹对不上 ⇒ 不覆盖。
 *
 * 纯 node：只 import `node:fs` / `node:path` / `node:crypto` / `settings/store`（后者
 * 只依赖 zod+fs，不 import electron）与 `events.ts` 的**类型**。
 */
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { atomicWriteFileSync } from '../settings/store'

/** 缓存文件版本（形状变了就 +1，老文件一律当「没有缓存」）。 */
export const EVENT_COPY_CACHE_VERSION = 2

/** 缓存里的一行：id + 两行文案 + emoji + 指纹（形状变了这一行就作废）。 */
export interface EventCopyCacheItem {
  id: string
  title: string
  subtitle: string
  /**
   * LLM 给的那枚 emoji（`trim().length > 0`、`length <= 16`）。
   * 没有 emoji 的缓存行 = 不可画 ⇒ `isItemLike` 判死，整份缓存当没有。
   */
  emoji: string
  fingerprint: string
}

/** 落盘的缓存形状（也是 `readEventCopyCache` 的返回类型）。 */
export interface EventCopyCachePayload {
  version: typeof EVENT_COPY_CACHE_VERSION
  /** 这份缓存写盘的时刻（epoch ms）。 */
  at: number
  /** 生成它时的 UI 语言（语言变了指纹就对不上，自然作废）。 */
  locale: string
  /** 非空（空 items 不落盘）。 */
  items: EventCopyCacheItem[]
}

/** 缓存文件的绝对路径：`<dataRoot>/activity/event-copy.json`。 */
export function eventCopyCachePath(dataRoot: string): string {
  return join(dataRoot, 'activity', 'event-copy.json')
}

/** 一行的指纹入参（只有这几个字段参与；原始消息正文参与，所以改一个字就失配）。 */
export interface EventCopyFingerprintInput {
  id: string
  messageCount: number
  artifactCount: number
  locale: string
  messages: readonly string[]
}

/**
 * 一行事件文案的指纹：sha256 hex of
 * `id|messageCount|artifactCount|locale|${messages.join('\n')}`。
 *
 * 脏输入不抛：非字符串字段按空串 / 0 走，`messages` 不是数组就当空。
 */
export function eventCopyFingerprint(input: EventCopyFingerprintInput): string {
  const id = typeof input?.id === 'string' ? input.id : ''
  const messageCount = Number.isFinite(input?.messageCount) ? Math.max(0, Math.floor(input.messageCount)) : 0
  const artifactCount = Number.isFinite(input?.artifactCount) ? Math.max(0, Math.floor(input.artifactCount)) : 0
  const locale = typeof input?.locale === 'string' ? input.locale : ''
  const messages = (Array.isArray(input?.messages) ? input.messages : []).filter(
    (m): m is string => typeof m === 'string',
  )
  const seed = `${id}|${messageCount}|${artifactCount}|${locale}|${messages.join('\n')}`
  return createHash('sha256').update(seed, 'utf8').digest('hex')
}

function isObj(v: unknown): v is Record<string, unknown> {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v)
}

/** 一行缓存是否「够像」：id 非空、两行文案都是字符串、emoji 非空且够短、指纹非空。 */
function isItemLike(v: unknown): v is EventCopyCacheItem {
  if (!isObj(v)) return false
  return (
    typeof v['id'] === 'string' &&
    v['id'].length > 0 &&
    typeof v['title'] === 'string' &&
    typeof v['subtitle'] === 'string' &&
    // #177 addendum：emoji 必不可缺（空 / 缺失 / 超过 16 字符 ⇒ 这一行不算命中）。
    typeof v['emoji'] === 'string' &&
    (v['emoji'] as string).trim().length > 0 &&
    (v['emoji'] as string).length <= 16 &&
    typeof v['fingerprint'] === 'string' &&
    v['fingerprint'].length > 0
  )
}

/** 任意 JSON ⇒ `EventCopyCachePayload`；任何一处不合规（含空 items）⇒ null。 */
function normalizePayload(raw: unknown): EventCopyCachePayload | null {
  if (!isObj(raw)) return null
  if (raw['version'] !== EVENT_COPY_CACHE_VERSION) return null
  const at = raw['at']
  if (typeof at !== 'number' || !Number.isFinite(at) || at <= 0) return null
  const locale = typeof raw['locale'] === 'string' ? (raw['locale'] as string) : ''
  const items = raw['items']
  if (!Array.isArray(items) || items.length === 0) return null
  const out: EventCopyCacheItem[] = []
  for (const it of items) {
    if (!isItemLike(it)) return null
    out.push({ id: it.id, title: it.title, subtitle: it.subtitle, emoji: it.emoji, fingerprint: it.fingerprint })
  }
  return { version: EVENT_COPY_CACHE_VERSION, at, locale, items: out }
}

/**
 * 读缓存。**绝不抛**：
 *   - dataRoot 空串 / 不是字符串 ⇒ null（主进程还没初始化，不读盘）；
 *   - 文件不存在 / 权限 / 坏 JSON / 形状不对 / 空 items ⇒ null。
 */
export function readEventCopyCache(dataRoot: string): EventCopyCachePayload | null {
  try {
    if (typeof dataRoot !== 'string' || dataRoot.trim() === '') return null
    const fp = eventCopyCachePath(dataRoot)
    if (!existsSync(fp)) return null
    const text = readFileSync(fp, 'utf8')
    return normalizePayload(JSON.parse(text))
  } catch {
    return null
  }
}

/**
 * 原子写缓存。返回值 = 真正落盘的那份 `payload`；`null` = **没写**（空 items /
 * dataRoot 空 / payload 不合规），磁盘上原有的缓存**原样保留**。
 *
 * 写盘本身失败（磁盘满 / 权限）会把异常抛给调用方 —— IPC 层吞掉它（缓存是旁路，
 * 不能因为写不进盘就让一次读失败）。
 */
export function writeEventCopyCache(
  dataRoot: string,
  payload: EventCopyCachePayload,
): EventCopyCachePayload | null {
  if (typeof dataRoot !== 'string' || dataRoot.trim() === '') return null
  const normalized = normalizePayload({ ...payload, version: EVENT_COPY_CACHE_VERSION })
  if (!normalized) return null
  const fp = eventCopyCachePath(dataRoot)
  const dir = dirname(fp)
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
  atomicWriteFileSync(fp, JSON.stringify(normalized, null, 2))
  return normalized
}

/**
 * 按 id 合并进已有缓存再写盘。一次改写只带**这一页没命中的行**，整份覆盖会把
 * 上一页已经改写过的行冲掉（打开动态页翻页 / 两次 limit 不同的调用都会踩）。
 *
 * 空 incoming.items 仍拒绝写（走 `writeEventCopyCache` 的同一条闸）。
 * 没有旧缓存 ⇒ 等价于直接写。同 id 的新行覆盖旧行，其它旧行原样保留。
 */
export function upsertEventCopyCache(
  dataRoot: string,
  incoming: EventCopyCachePayload,
): EventCopyCachePayload | null {
  const next = normalizePayload({ ...incoming, version: EVENT_COPY_CACHE_VERSION })
  if (!next) return null
  const existing = readEventCopyCache(dataRoot)
  if (!existing) return writeEventCopyCache(dataRoot, next)
  const byId = new Map<string, EventCopyCacheItem>()
  for (const it of existing.items) byId.set(it.id, it)
  for (const it of next.items) byId.set(it.id, it)
  return writeEventCopyCache(dataRoot, {
    version: EVENT_COPY_CACHE_VERSION,
    at: next.at,
    locale: next.locale,
    items: [...byId.values()],
  })
}

/**
 * 缓存里某一行的文案（指纹对得上**且**这一行带非空 emoji 才返回）；否则 ⇒ null。
 * 纯查表，不读盘（调用方先 `readEventCopyCache`）。
 */
export function findEventCopy(
  cache: EventCopyCachePayload | null | undefined,
  id: string,
  fingerprint: string,
): EventCopyCacheItem | null {
  if (!cache || !Array.isArray(cache.items) || typeof id !== 'string' || typeof fingerprint !== 'string') {
    return null
  }
  for (const item of cache.items) {
    if (item.id !== id || item.fingerprint !== fingerprint) continue
    // #177 addendum：没有 emoji 的缓存行画不出来 ⇒ 不算命中（宁可重写一次）。
    if (typeof item.emoji !== 'string' || item.emoji.trim().length === 0) return null
    return item
  }
  return null
}
