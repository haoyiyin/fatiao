/**
 * cache.ts — 灵感页的**磁盘缓存**（QA-1026 §3 Lane C）。
 *
 * 用户要求（原话）：「打开秒开（读盘上已有内容），后台增量更新；数据没变就不重算；
 * **1 小时**算过期。」所以缓存是这一页的 SoR：渲染端一进来就能拿到上一次的卡，
 * 主进程在后台判断「素材变没变」，只在真的变了（或超过 1 小时）时才重新问模型。
 *
 * 落盘形状（§3.1 原样，`version` 已因 #177 升到 2）：
 *   `<dataRoot>/ideas/cache.json`
 *   `{ version: 2, at: number, sourcesHash: string, locale: string, items: IdeaCard[] }`
 *
 * 三条硬约束：
 *  1. **原子写**：复用 `settings/store.ts#atomicWriteFileSync`（同目录 tmp + rename，
 *     带 Windows EPERM/EBUSY 退避）。半写的 JSON 会让下一次读退化成「没有缓存」，
 *     也就是每次打开都同步重算 —— 正是这次要修的病。
 *  2. **读绝不抛**：文件不在 / 坏 JSON / 形状不对 / dataRoot 空 ⇒ `null`
 *     （`null` 的语义是「没有可用的缓存」，调用侧会同步生成一页再落盘）。
 *  3. **空结果不落盘**：`items` 为空时 `writeCache` 直接拒绝写（返回 `null`），
 *     上一次的缓存原样保留 —— 否则一页空屏会被缓存一小时。
 *
 * 另外本模块还导出后台重算的**单飞队列** `createRegenerationQueue`：
 * 「同一时刻只允许一次重算；连打的调用合并成一次运行」这条语义和磁盘缓存是同一个
 * 生命周期（重算的产物就是下一次读到的缓存），放在一起、也方便在无 electron 的
 * selfcheck 里直接打。
 *
 * 纯 node：只 import `node:fs` / `node:path` / `settings/store`（后者只依赖 zod+fs，
 * 不 import electron）与 `rules.ts` 的**类型**。不读 `process.env`、不发网络请求。
 */
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { atomicWriteFileSync } from '../settings/store'
import type { IdeaCard } from './rules'

/**
 * 缓存文件版本（形状变了就 +1，老文件一律当「没有缓存」）。
 *
 * #177 → 2：卡片语义从「规则模板卡」变成「模型生成卡」，`icon` 从本地映射变成
 * 模型自选 emoji。v1 文件（规则 emoji、可能还是模板文案）必须整份当 miss 重新生成，
 * 否则用户升级后会先看到一屏模板卡。
 */
export const IDEAS_CACHE_VERSION = 2

/** §3.1：一小时算过期（导出，供 IPC 与自检共用同一个数）。 */
export const IDEAS_CACHE_TTL_MS = 60 * 60 * 1000

/** 落盘的缓存形状（也是 `readCache` 的返回类型）。 */
export interface IdeasCachePayload {
  version: typeof IDEAS_CACHE_VERSION
  /** 这份缓存写盘的时刻（epoch ms）。 */
  at: number
  /** 生成它时素材的指纹（`sources.ts#hashIdeaSources`）。 */
  sourcesHash: string
  /** 生成它时的 UI 语言（语言变了要重算，否则卡片会停在旧语言）。 */
  locale: string
  /** 已经过滤掉 dismissed 的卡片（非空 —— 空结果不落盘）。 */
  items: IdeaCard[]
}

/** 缓存文件的绝对路径。 */
export function ideasCachePath(dataRoot: string): string {
  return join(dataRoot, 'ideas', 'cache.json')
}

function isObj(v: unknown): v is Record<string, unknown> {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v)
}

/**
 * 一张卡是否「够像」缓存里的卡：id/title/prompt 都是非空字符串、evidence 是数组、
 * **icon 是非空字符串**（#177：模型自选 emoji，没有 icon 的卡不许进缓存，否则
 * 渲染端左列会空一格）。不要求字段齐全（toIdeaCard 已兜底），只拦「半个 JSON / 坏行」。
 */
function isCardLike(v: unknown): v is IdeaCard {
  if (!isObj(v)) return false
  const id = v['id']
  const title = v['title']
  const prompt = v['prompt']
  const icon = v['icon']
  return (
    typeof id === 'string' &&
    id.length > 0 &&
    typeof title === 'string' &&
    title.length > 0 &&
    typeof prompt === 'string' &&
    prompt.length > 0 &&
    typeof icon === 'string' &&
    icon.trim().length > 0 &&
    Array.isArray(v['evidence'])
  )
}

/**
 * 把任意 JSON 归一化成 `IdeasCachePayload`；任何一处不合规 ⇒ `null`。
 * 空 `items` 也算不合规（「空结果不进缓存」在读写两侧各钉一次）。
 */
function normalizePayload(raw: unknown): IdeasCachePayload | null {
  if (!isObj(raw)) return null
  if (raw['version'] !== IDEAS_CACHE_VERSION) return null
  const at = raw['at']
  if (typeof at !== 'number' || !Number.isFinite(at) || at <= 0) return null
  const sourcesHash = raw['sourcesHash']
  if (typeof sourcesHash !== 'string') return null
  const locale = typeof raw['locale'] === 'string' ? (raw['locale'] as string) : ''
  const items = raw['items']
  if (!Array.isArray(items) || items.length === 0) return null
  const cards: IdeaCard[] = []
  for (const it of items) {
    if (!isCardLike(it)) return null
    cards.push(it)
  }
  return { version: IDEAS_CACHE_VERSION, at, sourcesHash, locale, items: cards }
}

/**
 * 读缓存。**绝不抛**：
 *   - dataRoot 空串 / 不是字符串 ⇒ null（主进程还没初始化，不读盘）；
 *   - 文件不存在 / 权限 / 坏 JSON / 形状不对 / 空 items ⇒ null。
 */
export function readCache(dataRoot: string): IdeasCachePayload | null {
  try {
    if (typeof dataRoot !== 'string' || dataRoot.trim() === '') return null
    const fp = ideasCachePath(dataRoot)
    if (!existsSync(fp)) return null
    const text = readFileSync(fp, 'utf8')
    return normalizePayload(JSON.parse(text))
  } catch {
    return null
  }
}

/**
 * 原子写缓存。返回值 = 真正落盘的那份 `payload`；`null` = **没写**（空 results /
 * dataRoot 空 / payload 不合规），此时磁盘上原有的缓存**原样保留**。
 *
 * 写盘本身失败（磁盘满 / 权限）会把异常抛给调用方 —— IPC 层吞掉它（缓存是旁路，
 * 不能因为写不进盘就让一次生成失败）；`atomicWriteFileSync` 保证目标文件要么是
 * 旧的完整内容、要么是新的完整内容，不会出现半个 JSON。
 */
export function writeCache(dataRoot: string, payload: IdeasCachePayload): IdeasCachePayload | null {
  if (typeof dataRoot !== 'string' || dataRoot.trim() === '') return null
  const normalized = normalizePayload({ ...payload, version: IDEAS_CACHE_VERSION })
  if (!normalized) return null
  const fp = ideasCachePath(dataRoot)
  const dir = dirname(fp)
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
  atomicWriteFileSync(fp, JSON.stringify(normalized, null, 2))
  return normalized
}

/**
 * 缓存是否「新鲜」：`now - at < ttlMs`。边界（正好等于 TTL）算**过期** —— 用户说的是
 * 「1 小时算过期」，第 60 分钟整就该重新看一眼。
 *
 * `ttlMs` 缺省 = `IDEAS_CACHE_TTL_MS`；非正数/NaN 也退回缺省。`cache` 为空、
 * `at` 不合法、`now` 不是有限数 ⇒ false（当作「不新鲜」，宁可多算一次）。
 */
export function isFresh(
  cache: IdeasCachePayload | null | undefined,
  now: number,
  ttlMs: number = IDEAS_CACHE_TTL_MS,
): boolean {
  if (!cache || !Number.isFinite(cache.at) || cache.at <= 0) return false
  if (typeof now !== 'number' || !Number.isFinite(now)) return false
  const ttl = typeof ttlMs === 'number' && Number.isFinite(ttlMs) && ttlMs > 0 ? ttlMs : IDEAS_CACHE_TTL_MS
  return now - cache.at < ttl
}

// ── 后台重算的单飞队列（§3.3：绝不并发，两次连打合并成一次） ─────────────────

/** 队列的对外表面（`request` 返回「这一轮（含合并进来的后续轮）跑完」的 promise）。 */
export interface RegenerationQueue {
  /** 排一次后台重算。同一 tick 内多次调用只会跑一次；运行中再调 ⇒ 等这次跑完再补一次。 */
  request(): Promise<void>
  /** 等队列彻底空闲（测试 / 退出前排空用）。 */
  drain(): Promise<void>
  /** 有没有正在跑或已排队的一轮。 */
  busy(): boolean
}

export interface RegenerationQueueOpts {
  /** 调度器（缺省 = `queueMicrotask`；自检注入手动调度器就能确定性等它落地）。 */
  schedule?: (fn: () => void) => void
}

/**
 * 单飞重算队列。
 *
 * 语义（§3.3 逐条）：
 *  - **绝不并发**：任何时刻最多一个 `run()` 在飞；
 *  - **合并**：还没开跑之前来的 N 次 `request()` 只算一次（`scheduled` 合并）；
 *  - **dirty 补跑**：跑的过程中又来的请求，用 `again` 记一位 —— 本轮结束后**只补一次**，
 *    连打十次不会排十轮；
 *  - **失败不卡死**：`run()` 抛异常被吞掉（重算失败要保持旧缓存，见 ipc.ts），
 *    队列状态照常回空闲，下一次 `request()` 还能跑。
 */
export function createRegenerationQueue(
  run: () => Promise<void> | void,
  opts: RegenerationQueueOpts = {},
): RegenerationQueue {
  const schedule =
    typeof opts.schedule === 'function'
      ? opts.schedule
      : (fn: () => void): void => {
          queueMicrotask(fn)
        }

  let scheduled = false
  let running = false
  let again = false
  let waiters: Array<() => void> = []

  const release = (): void => {
    const pending = waiters
    waiters = []
    for (const done of pending) done()
  }

  const loop = async (): Promise<void> => {
    scheduled = false
    running = true
    try {
      do {
        again = false
        try {
          await run()
        } catch {
          /* 重算失败：旧缓存原样保留；队列继续可用。 */
        }
      } while (again)
    } finally {
      running = false
      release()
    }
  }

  const drain = (): Promise<void> => {
    if (!running && !scheduled) return Promise.resolve()
    return new Promise<void>((resolve) => {
      waiters.push(resolve)
    })
  }

  return {
    request(): Promise<void> {
      if (running) {
        // 已经在跑：记一位 dirty，跑完再补一次（连打 N 次仍然只补 1 次）。
        again = true
        return drain()
      }
      if (!scheduled) {
        scheduled = true
        const settled = new Promise<void>((resolve) => {
          waiters.push(resolve)
        })
        schedule(() => {
          void loop()
        })
        return settled
      }
      return drain()
    },
    drain,
    busy(): boolean {
      return running || scheduled
    },
  }
}
